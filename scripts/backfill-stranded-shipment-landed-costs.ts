import dotenv from "dotenv";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import { readIntegerCents, readIntegerMills } from "../shared/money-read";

for (const candidate of [resolve(process.cwd(), ".env"), resolve(process.cwd(), "../../.env")]) {
  if (existsSync(candidate)) {
    dotenv.config({ path: candidate });
  }
}

class DryRunShipmentRollbackSignal extends Error {
  constructor(
    public readonly shipmentResult: unknown,
    public readonly beforeLots: LotSnapshotRow[],
    public readonly afterLots: LotSnapshotRow[],
  ) {
    super("DRY_RUN_SHIPMENT_ROLLBACK");
    this.name = "DryRunShipmentRollbackSignal";
  }
}

interface LotSnapshotRow {
  lotId: number;
  lotNumber: string;
  sku: string;
  baseSku: string;
  unitsPerVariant: number;
  qtyOnHand: number;
  poUnitCostMills: number;
  landedCostMills: number;
  totalUnitCostMills: number;
  costProvisional: number;
  costSource: string | null;
  inboundShipmentId: number | null;
  shipmentNumber: string | null;
}

interface BackfillRunReport {
  mode: "dry_run" | "executed";
  shipmentResults: unknown[];
  beforeTargetSkuLots: LotSnapshotRow[];
  afterTargetSkuLots: LotSnapshotRow[];
  totalLotsChanged: number;
}

const DEFAULT_STRANDED_SHIPMENT_IDS = [77, 78, 79, 90, 95, 96, 98, 99] as const;

function parseArgs(argv: readonly string[]) {
  const execute = argv.includes("--execute");
  let switchBlockedDimensionalTo: "by_value" | "by_quantity" | "by_line_count" | undefined;
  let shipmentIds: number[] = [...DEFAULT_STRANDED_SHIPMENT_IDS];

  for (const arg of argv) {
    if (arg.startsWith("--dimensional-fallback=")) {
      const val = arg.slice("--dimensional-fallback=".length);
      if (val === "by_value" || val === "by_quantity" || val === "by_line_count") {
        switchBlockedDimensionalTo = val;
      } else {
        throw new Error(`Unsupported --dimensional-fallback value: ${val}`);
      }
    } else if (arg.startsWith("--shipments=")) {
      shipmentIds = arg
        .slice("--shipments=".length)
        .split(",")
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isInteger(n) && n > 0);
    }
  }
  return { execute, switchBlockedDimensionalTo, shipmentIds };
}

async function readLotSnapshotsInTx(tx: any, shipmentIds: readonly number[]): Promise<LotSnapshotRow[]> {
  const res = await tx.execute(sql`
    WITH RECURSIVE root_lots AS (
      SELECT il.id
      FROM inventory.inventory_lots il
      WHERE il.inbound_shipment_id = ANY(${sql.param([...shipmentIds])}::int[])
    ),
    graph_lots(id) AS (
      SELECT id FROM root_lots
      UNION
      SELECT edge.output_lot_id
      FROM inventory.lot_cost_contributions edge
      JOIN graph_lots g ON g.id = edge.source_lot_id
    )
    SELECT
      il.id AS lot_id,
      il.lot_number,
      pv.sku,
      COALESCE(p.sku, pv.sku) AS base_sku,
      GREATEST(COALESCE(pv.units_per_variant, 1), 1) AS units_per_variant,
      il.qty_on_hand,
      COALESCE(il.po_unit_cost_mills, 0) AS po_mills,
      COALESCE(il.landed_cost_mills, 0) AS landed_mills,
      COALESCE(il.total_unit_cost_mills, il.unit_cost_mills, 0) AS total_mills,
      COALESCE(il.cost_provisional, 0) AS cost_provisional,
      il.cost_source,
      il.inbound_shipment_id,
      ish.shipment_number
    FROM inventory.inventory_lots il
    JOIN graph_lots g ON g.id = il.id
    JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
    JOIN catalog.products p ON p.id = pv.product_id
    LEFT JOIN procurement.inbound_shipments ish ON ish.id = il.inbound_shipment_id
    WHERE il.status = 'active' AND il.qty_on_hand > 0
    ORDER BY p.sku ASC, il.received_at ASC, il.id ASC
  `);

  return (res.rows ?? []).map((r: any) => ({
    lotId: Number(r.lot_id),
    lotNumber: String(r.lot_number ?? ""),
    sku: String(r.sku ?? ""),
    baseSku: String(r.base_sku ?? ""),
    unitsPerVariant: Math.max(1, Number(r.units_per_variant ?? 1)),
    qtyOnHand: Math.max(0, Number(r.qty_on_hand ?? 0)),
    poUnitCostMills: readIntegerMills(r.po_mills, "po_mills", true),
    landedCostMills: readIntegerMills(r.landed_mills, "landed_mills", true),
    totalUnitCostMills: readIntegerMills(r.total_mills, "total_mills", true),
    costProvisional: Number(r.cost_provisional ?? 0),
    costSource: r.cost_source ? String(r.cost_source) : null,
    inboundShipmentId: r.inbound_shipment_id != null ? Number(r.inbound_shipment_id) : null,
    shipmentNumber: r.shipment_number ? String(r.shipment_number) : null,
  }));
}

function formatPerPieceDollars(lotUnitMills: number, upv: number): string {
  const perPieceMills = Math.round(lotUnitMills / Math.max(1, upv));
  const whole = Math.floor(perPieceMills / 10_000);
  const frac = String(Math.abs(perPieceMills % 10_000)).padStart(4, "0");
  return `$${whole}.${frac}`;
}

async function main() {
  const { execute, switchBlockedDimensionalTo, shipmentIds } = parseArgs(process.argv.slice(2));
  const [{ db, pool }, { catalogStorage }, { createShipmentTrackingService, procurementStorage }] =
    await Promise.all([
      import("../server/db"),
      import("../server/modules/catalog"),
      import("../server/modules/procurement"),
    ]);
  const shipmentTracking = createShipmentTrackingService(db as any, {
    ...procurementStorage,
    ...catalogStorage,
  });

  const shipmentResults: unknown[] = [];
  const beforeTargetSkuLots: LotSnapshotRow[] = [];
  const afterTargetSkuLots: LotSnapshotRow[] = [];
  let totalLotsChanged = 0;

  try {
    for (const shipmentId of shipmentIds) {
      const startedMs = Date.now();
      process.stdout.write(`Running shipment #${shipmentId}... `);
      let itemResult: unknown = null;
      let beforeLots: LotSnapshotRow[] = [];
      let afterLots: LotSnapshotRow[] = [];

      try {
        const committed = await db.transaction(async (tx: any) => {
          const bLots = await readLotSnapshotsInTx(tx, [shipmentId]);
          const res = await shipmentTracking.backfillStrandedShipmentLandedCostsInTransaction(
            tx,
            shipmentId,
            {
              actorId: "system:stranded-landed-backfill",
              switchBlockedDimensionalTo,
              recordedAt: new Date(),
            },
          );
          const aLots = await readLotSnapshotsInTx(tx, [shipmentId]);
          if (!execute) {
            throw new DryRunShipmentRollbackSignal(res, bLots, aLots);
          }
          return { res, bLots, aLots };
        });
        itemResult = committed.res;
        beforeLots = committed.bLots;
        afterLots = committed.aLots;
      } catch (err) {
        if (err instanceof DryRunShipmentRollbackSignal) {
          itemResult = err.shipmentResult;
          beforeLots = err.beforeLots;
          afterLots = err.afterLots;
        } else {
          throw err;
        }
      }

      shipmentResults.push(itemResult);
      const beforeById = new Map(beforeLots.map((l) => [l.lotId, l]));
      for (const after of afterLots) {
        const before = beforeById.get(after.lotId);
        if (
          !before ||
          before.landedCostMills !== after.landedCostMills ||
          before.totalUnitCostMills !== after.totalUnitCostMills ||
          before.costProvisional !== after.costProvisional
        ) {
          totalLotsChanged += 1;
        }
      }
      beforeTargetSkuLots.push(...beforeLots.filter((l) => l.baseSku === "SHLZ-BNDR-TOP-9PCK-BLK"));
      afterTargetSkuLots.push(...afterLots.filter((l) => l.baseSku === "SHLZ-BNDR-TOP-9PCK-BLK"));
      process.stdout.write(`done in ${((Date.now() - startedMs) / 1000).toFixed(1)}s\n`);
    }
  } finally {
    await pool?.end();
  }

  const report: BackfillRunReport = {
    mode: execute ? "executed" : "dry_run",
    shipmentResults,
    beforeTargetSkuLots,
    afterTargetSkuLots,
    totalLotsChanged,
  };

  process.stdout.write(
    `\n=== STRANDED SHIPMENT LANDED COST BACKFILL (${report.mode.toUpperCase()}) ===\n`,
  );
  process.stdout.write(`Active FIFO / Child Lots Updated: ${report.totalLotsChanged}\n\n`);

  for (const item of report.shipmentResults as any[]) {
    if (item.kind === "closed_legacy_backfill") {
      const deltaDollars = (
        readIntegerCents(item.totalCogsDeltaCents ?? 0, "deltaCents", true) / 100
      ).toFixed(2);
      process.stdout.write(
        `[Shipment #${item.shipmentId} ${item.shipmentNumber}] (${item.status}) -> ` +
          `rootLots=${item.rootLotsUpdated}, childLots=${item.childLotsUpdated}, ` +
          `orderCogsRows=${item.cogsRowsUpdated} (COGS delta $${deltaDollars})\n`,
      );
    } else {
      const costDollars = (
        readIntegerCents(item.effectiveCostCents ?? 0, "effectiveCents", true) / 100
      ).toFixed(2);
      process.stdout.write(
        `[Shipment #${item.shipmentId} ${item.shipmentNumber}] -> status=${item.status}, ` +
          `synced=${item.synced}, freight=$${costDollars}, lotsUpdated=${item.lotsUpdated}, ` +
          `blockers=${item.blockerCount}` +
          (item.switchedAllocationMethod ? ` (switched to ${item.switchedAllocationMethod})` : "") +
          `\n`,
      );
    }
  }

  process.stdout.write(`\n--- SHLZ-BNDR-TOP-9PCK-BLK Active Lots Before -> After ---\n`);
  const beforeMap = new Map(report.beforeTargetSkuLots.map((l) => [l.lotId, l]));
  for (const after of report.afterTargetSkuLots) {
    const before = beforeMap.get(after.lotId);
    process.stdout.write(
      `  ${after.lotNumber} (${after.sku} x${after.unitsPerVariant}, qty=${after.qtyOnHand}) | ` +
        `Quote=${formatPerPieceDollars(after.poUnitCostMills, after.unitsPerVariant)}/u | ` +
        `Freight: ${formatPerPieceDollars(before?.landedCostMills ?? 0, after.unitsPerVariant)} -> ${formatPerPieceDollars(after.landedCostMills, after.unitsPerVariant)}/u | ` +
        `Landed: ${formatPerPieceDollars(before?.totalUnitCostMills ?? 0, after.unitsPerVariant)} -> ${formatPerPieceDollars(after.totalUnitCostMills, after.unitsPerVariant)}/u | ` +
        `provisional=${after.costProvisional} source=${after.costSource}\n`,
    );
  }
}

main().catch((err) => {
  process.stderr.write(`Backfill failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
