import { sql, type SQL } from "drizzle-orm";
import type { ShipmentLinkedReceipt } from "@shared/procurement/shipment-operational-state";
import type { ShipmentReceivingEvidenceInput } from "../domain/shipment-operational-state.domain";
import { readShipmentCancellationEvidence } from "./shipment-cancellation.repository";
import type { ShipmentCancellationEvidence } from "../domain/shipment-cancellation";

export interface ShipmentOperationalStateReader {
  execute(query: SQL): Promise<{ rows: unknown[] }>;
}

function parseNonNegativeSafeInt(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(0, Math.trunc(raw));
  }
  if (typeof raw === "bigint") {
    return Number(raw < BigInt(0) ? BigInt(0) : raw);
  }
  if (typeof raw === "string" && /^-?\d+$/.test(raw.trim())) {
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isSafeInteger(n) ? Math.max(0, n) : 0;
  }
  return 0;
}

function toIsoOrNull(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  if (typeof val === "string") {
    const parsed = new Date(val);
    return Number.isNaN(parsed.getTime()) ? val : parsed.toISOString();
  }
  return null;
}

export async function readShipmentReceivingEvidenceBatch(
  tx: ShipmentOperationalStateReader,
  shipments: readonly { id: number; status: string }[],
): Promise<Map<number, ShipmentReceivingEvidenceInput>> {
  const result = new Map<number, ShipmentReceivingEvidenceInput>();
  if (shipments.length === 0) return result;

  const ids = shipments.map((s) => s.id);
  for (const s of shipments) {
    result.set(s.id, {
      shipmentStatus: s.status,
      expectedBaseUnits: 0,
      positiveLineCount: 0,
      distinctPoCount: 0,
      receipts: [],
    });
  }

  const lineAggRes = await tx.execute(sql`
    SELECT
      isl.inbound_shipment_id AS shipment_id,
      COALESCE(SUM(GREATEST(COALESCE(isl.qty_shipped, 0), 0)), 0)::text AS expected_base_units,
      COUNT(*) FILTER (WHERE COALESCE(isl.qty_shipped, 0) > 0)::int AS positive_line_count,
      COUNT(DISTINCT isl.purchase_order_id) FILTER (
        WHERE COALESCE(isl.qty_shipped, 0) > 0 AND isl.purchase_order_id IS NOT NULL
      )::int AS distinct_po_count
    FROM procurement.inbound_shipment_lines isl
    WHERE isl.inbound_shipment_id = ANY(${sql.param(ids)}::int[])
    GROUP BY isl.inbound_shipment_id
  `);

  for (const raw of lineAggRes.rows as Record<string, unknown>[]) {
    const shipmentId = parseNonNegativeSafeInt(raw.shipment_id);
    const entry = result.get(shipmentId);
    if (!entry) continue;
    entry.expectedBaseUnits = parseNonNegativeSafeInt(raw.expected_base_units);
    entry.positiveLineCount = parseNonNegativeSafeInt(raw.positive_line_count);
    entry.distinctPoCount = parseNonNegativeSafeInt(raw.distinct_po_count);
  }

  const regRes = await tx.execute(sql`
    SELECT
      to_regclass('procurement.receiving_orders') AS ro_rel,
      to_regclass('procurement.receiving_lines') AS rl_rel,
      to_regclass('catalog.product_variants') AS pv_rel
  `);
  const regRow = (regRes.rows[0] ?? {}) as Record<string, unknown>;
  if (!regRow.ro_rel || !regRow.rl_rel) {
    return result;
  }

  const hasVariantsTable = Boolean(regRow.pv_rel);
  const receiptRes = hasVariantsTable
    ? await tx.execute(sql`
        WITH matched_receipts AS (
          SELECT DISTINCT
            COALESCE(ro.inbound_shipment_id, isl_link.inbound_shipment_id) AS shipment_id,
            ro.id AS receipt_id
          FROM procurement.receiving_orders ro
          LEFT JOIN procurement.receiving_lines rl_link ON rl_link.receiving_order_id = ro.id
          LEFT JOIN procurement.inbound_shipment_lines isl_link ON isl_link.id = rl_link.inbound_shipment_line_id
          WHERE ro.status <> 'cancelled'
            AND (
              ro.inbound_shipment_id = ANY(${sql.param(ids)}::int[])
              OR isl_link.inbound_shipment_id = ANY(${sql.param(ids)}::int[])
            )
        )
        SELECT
          mr.shipment_id,
          ro.id AS receipt_id,
          ro.receipt_number,
          ro.purchase_order_id,
          po.po_number,
          ro.status,
          ro.closed_date,
          ro.created_at,
          COUNT(rl.id)::int AS line_count,
          COALESCE(
            SUM(
              GREATEST(COALESCE(rl.expected_qty, 0), 0)::bigint
              * GREATEST(COALESCE(rl.units_per_variant_snapshot, pv.units_per_variant, 1), 1)::bigint
            ),
            0
          )::text AS expected_base_units,
          COALESCE(
            SUM(
              GREATEST(COALESCE(rl.received_qty, 0) - COALESCE(rl.reversed_qty, 0), 0)::bigint
              * GREATEST(COALESCE(rl.units_per_variant_snapshot, pv.units_per_variant, 1), 1)::bigint
              - rl.replacement_pieces
            ),
            0
          )::text AS received_base_units,
          (
            ro.status = 'closed'
            AND COUNT(rl.id) > 0
            AND COALESCE(
              BOOL_AND(COALESCE(rl.putaway_complete, 0) = 1 OR COALESCE(rl.received_qty, 0) <= COALESCE(rl.reversed_qty, 0)),
              false
            )
          ) AS putaway_complete
        FROM matched_receipts mr
        JOIN procurement.receiving_orders ro ON ro.id = mr.receipt_id
        LEFT JOIN procurement.purchase_orders po ON po.id = ro.purchase_order_id
        LEFT JOIN procurement.receiving_lines rl ON rl.receiving_order_id = ro.id
        LEFT JOIN catalog.product_variants pv ON pv.id = rl.product_variant_id
        GROUP BY
          mr.shipment_id,
          ro.id,
          ro.receipt_number,
          ro.purchase_order_id,
          po.po_number,
          ro.status,
          ro.closed_date,
          ro.created_at
        ORDER BY ro.created_at DESC NULLS LAST, ro.id DESC
      `)
    : await tx.execute(sql`
        WITH matched_receipts AS (
          SELECT DISTINCT
            COALESCE(ro.inbound_shipment_id, isl_link.inbound_shipment_id) AS shipment_id,
            ro.id AS receipt_id
          FROM procurement.receiving_orders ro
          LEFT JOIN procurement.receiving_lines rl_link ON rl_link.receiving_order_id = ro.id
          LEFT JOIN procurement.inbound_shipment_lines isl_link ON isl_link.id = rl_link.inbound_shipment_line_id
          WHERE ro.status <> 'cancelled'
            AND (
              ro.inbound_shipment_id = ANY(${sql.param(ids)}::int[])
              OR isl_link.inbound_shipment_id = ANY(${sql.param(ids)}::int[])
            )
        )
        SELECT
          mr.shipment_id,
          ro.id AS receipt_id,
          ro.receipt_number,
          ro.purchase_order_id,
          po.po_number,
          ro.status,
          ro.closed_date,
          ro.created_at,
          COUNT(rl.id)::int AS line_count,
          COALESCE(
            SUM(
              GREATEST(COALESCE(rl.expected_qty, 0), 0)::bigint
              * GREATEST(COALESCE(rl.units_per_variant_snapshot, 1), 1)::bigint
            ),
            0
          )::text AS expected_base_units,
          COALESCE(
            SUM(
              GREATEST(COALESCE(rl.received_qty, 0) - COALESCE(rl.reversed_qty, 0), 0)::bigint
              * GREATEST(COALESCE(rl.units_per_variant_snapshot, 1), 1)::bigint
              - rl.replacement_pieces
            ),
            0
          )::text AS received_base_units,
          (
            ro.status = 'closed'
            AND COUNT(rl.id) > 0
            AND COALESCE(
              BOOL_AND(COALESCE(rl.putaway_complete, 0) = 1 OR COALESCE(rl.received_qty, 0) <= 0),
              false
            )
          ) AS putaway_complete
        FROM matched_receipts mr
        JOIN procurement.receiving_orders ro ON ro.id = mr.receipt_id
        LEFT JOIN procurement.purchase_orders po ON po.id = ro.purchase_order_id
        LEFT JOIN procurement.receiving_lines rl ON rl.receiving_order_id = ro.id
        GROUP BY
          mr.shipment_id,
          ro.id,
          ro.receipt_number,
          ro.purchase_order_id,
          po.po_number,
          ro.status,
          ro.closed_date,
          ro.created_at
        ORDER BY ro.created_at DESC NULLS LAST, ro.id DESC
      `);

  const receiptsByShipment = new Map<number, ShipmentLinkedReceipt[]>();
  for (const raw of receiptRes.rows as Record<string, unknown>[]) {
    const shipmentId = parseNonNegativeSafeInt(raw.shipment_id);
    const receiptId = parseNonNegativeSafeInt(raw.receipt_id);
    if (!shipmentId || !receiptId || !result.has(shipmentId)) continue;
    const poId = parseNonNegativeSafeInt(raw.purchase_order_id);
    const item: ShipmentLinkedReceipt = {
      id: receiptId,
      receiptNumber: String(raw.receipt_number || `RCV-${receiptId}`),
      purchaseOrderId: poId > 0 ? poId : null,
      poNumber: raw.po_number ? String(raw.po_number) : null,
      status: String(raw.status || "open"),
      expectedBaseUnits: parseNonNegativeSafeInt(raw.expected_base_units),
      receivedBaseUnits: parseNonNegativeSafeInt(raw.received_base_units),
      lineCount: parseNonNegativeSafeInt(raw.line_count),
      putawayComplete: raw.putaway_complete === true,
      closedDate: toIsoOrNull(raw.closed_date),
      createdAt: toIsoOrNull(raw.created_at),
    };
    const list = receiptsByShipment.get(shipmentId) ?? [];
    list.push(item);
    receiptsByShipment.set(shipmentId, list);
  }

  for (const [shipmentId, receipts] of receiptsByShipment) {
    const entry = result.get(shipmentId);
    if (entry) {
      result.set(shipmentId, { ...entry, receipts });
    }
  }

  return result;
}

export async function readSingleShipmentOperationalCounts(
  tx: ShipmentOperationalStateReader,
  shipmentId: number,
  shipmentStatus: string,
): Promise<{
  receivingInput: ShipmentReceivingEvidenceInput;
  cancellationEvidence: ShipmentCancellationEvidence;
  hasProtectedLineHistory: boolean;
  provisionalLotsCount: number;
  appliedCostCount: number;
}> {
  const receivingMap = await readShipmentReceivingEvidenceBatch(tx, [
    { id: shipmentId, status: shipmentStatus },
  ]);
  const receivingInput = receivingMap.get(shipmentId) ?? {
    shipmentStatus,
    expectedBaseUnits: 0,
    positiveLineCount: 0,
    distinctPoCount: 0,
    receipts: [],
  };

  let cancellationEvidence: ShipmentCancellationEvidence = {
    receivingHistory: receivingInput.receipts.length > 0,
    inventoryHistory: false,
    finalizedCostHistory: false,
    invoiceHistory: false,
  };
  let hasProtectedLineHistory = receivingInput.receipts.length > 0;
  let provisionalLotsCount = 0;
  let appliedCostCount = 0;

  const relRes = await tx.execute(sql`
    SELECT
      to_regclass('procurement.receiving_orders') AS ro_rel,
      to_regclass('procurement.receiving_lines') AS rl_rel,
      to_regclass('inventory.inventory_lots') AS lots_rel,
      to_regclass('procurement.landed_cost_snapshots') AS lcs_rel,
      to_regclass('procurement.landed_cost_adjustments') AS lca_rel,
      to_regclass('procurement.cost_applications') AS ca_rel,
      to_regclass('procurement.vendor_invoices') AS vi_rel
  `);
  const relRow = (relRes.rows[0] ?? {}) as Record<string, unknown>;

  if (relRow.lots_rel && relRow.vi_rel) {
    cancellationEvidence = await readShipmentCancellationEvidence(tx, shipmentId);
  }

  if (relRow.ro_rel && relRow.rl_rel && relRow.lots_rel && relRow.lcs_rel && relRow.lca_rel) {
    const protectedRes = await tx.execute(sql`
      SELECT EXISTS (SELECT 1 FROM procurement.receiving_orders WHERE inbound_shipment_id = ${shipmentId})
        OR EXISTS (SELECT 1 FROM procurement.receiving_lines r
          JOIN procurement.inbound_shipment_lines l ON l.id = r.inbound_shipment_line_id
          WHERE l.inbound_shipment_id = ${shipmentId})
        OR EXISTS (SELECT 1 FROM inventory.inventory_lots WHERE inbound_shipment_id = ${shipmentId})
        OR EXISTS (SELECT 1 FROM procurement.landed_cost_snapshots s
          JOIN procurement.inbound_shipment_lines l ON l.id = s.inbound_shipment_line_id
          WHERE l.inbound_shipment_id = ${shipmentId})
        OR EXISTS (SELECT 1 FROM procurement.landed_cost_adjustments a
          JOIN procurement.inbound_shipment_lines l ON l.id = a.inbound_shipment_line_id
          WHERE l.inbound_shipment_id = ${shipmentId}) AS protected
    `);
    hasProtectedLineHistory =
      (protectedRes.rows[0] as { protected?: boolean } | undefined)?.protected === true;
  } else {
    hasProtectedLineHistory =
      receivingInput.receipts.length > 0 ||
      cancellationEvidence.receivingHistory ||
      cancellationEvidence.inventoryHistory;
  }

  if (relRow.lots_rel) {
    const lotRes = await tx.execute(sql`
      SELECT
        COUNT(*) FILTER (WHERE COALESCE(cost_provisional, 0) = 1)::int AS cnt,
        COUNT(*) FILTER (WHERE COALESCE(landed_cost_mills, 0) > 0)::int AS landed_cnt
      FROM inventory.inventory_lots
      WHERE inbound_shipment_id = ${shipmentId}
    `);
    const lotRow = (lotRes.rows[0] as Record<string, unknown> | undefined) ?? {};
    provisionalLotsCount = parseNonNegativeSafeInt(lotRow.cnt);
    appliedCostCount = parseNonNegativeSafeInt(lotRow.landed_cnt);
  }

  if (appliedCostCount === 0 && relRow.ca_rel) {
    const appRes = await tx.execute(sql`
      SELECT COUNT(*)::int AS cnt
      FROM procurement.cost_applications ca
      JOIN procurement.cost_source_revisions csr ON csr.id = ca.source_revision_id
      JOIN procurement.inbound_shipment_lines isl ON isl.id = csr.inbound_shipment_line_id
      WHERE isl.inbound_shipment_id = ${shipmentId}
        AND ca.status IN ('applied', 'posted')
    `);
    appliedCostCount = parseNonNegativeSafeInt(
      (appRes.rows[0] as Record<string, unknown> | undefined)?.cnt,
    );
  }

  return {
    receivingInput,
    cancellationEvidence,
    hasProtectedLineHistory,
    provisionalLotsCount,
    appliedCostCount,
  };
}
