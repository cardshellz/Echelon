/**
 * Historical picked-custody repair. Read-only by default; execute requires one
 * explicit source, the exact reviewed hash, actor and reason. No provider IO,
 * WMS status changes, direct inventory counter writes or bulk execution.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { canonicalJson } from "../shared/utils/canonical-json";
import { WmsCanonicalClaimDispatchSourceOwner } from "../server/modules/wms/cutover-and-dispatch.api";
import { PostgresCanonicalClaimInventoryRepository } from "../server/modules/inventory/canonical-claim-inventory.repository.api";
import { PostgresCanonicalClaimDispatchRepository, type ReviewedCanonicalDispatchProof } from "../server/modules/inventory-planning/infrastructure/inventory-availability-dispatch.repository";
import { PostgresCanonicalClaimDispatchSourceCommandResolver } from "../server/modules/inventory-planning/infrastructure/inventory-availability-dispatch-source-command.repository";
import { publishCanonicalDispatchInsideTransaction } from "../server/modules/inventory-planning/infrastructure/inventory-availability-dispatch-publication";
import type { CanonicalClaimDispatchBeforeCommit } from "../server/modules/inventory-planning/inventory-availability-dispatch.port.api";
import { canonicalClaimDispatchSourceRequestSchema } from "../server/modules/inventory-planning/inventory-availability-dispatch-source-command.api";

function fail(code: string, message: string): never { throw Object.assign(new Error(message), { code }); }
function requireFact(condition: boolean, code: string, message: string): asserts condition {
  if (!condition) fail(code, message);
}

export interface Flags {
  help: boolean; mode: "dry-run" | "execute"; sourceItemId: number | null;
  actor: string | null; reason: string | null; reviewHash: string | null; limit: number;
}
export function parseFlags(argv: string[]): Flags {
  const allowed = new Set(["--help", "--dry-run", "--execute"]);
  const keys = new Set<string>();
  for (const flag of argv) {
    const key = flag.split("=")[0];
    if (keys.has(key)) fail("INVALID_ARGUMENT", "Duplicate argument");
    keys.add(key);
    if (!allowed.has(flag) && !/^--(?:source-item-id|actor|reason|review-hash|limit)=.+$/.test(flag)) fail("INVALID_ARGUMENT", "Unknown or blank argument");
  }
  if (keys.has("--execute") && keys.has("--dry-run")) fail("INVALID_ARGUMENT", "Choose a single mode");
  const text = (key: string) => argv.find((flag) => flag.startsWith(key + "="))?.slice(key.length + 1).trim() || null;
  function integer(key: string, maximum: number): number | null {
    const value = text(key);
    if (value === null) return null;
    if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > maximum) fail("INVALID_ARGUMENT", "Invalid bounded integer");
    return Number(value);
  }
  const flags: Flags = { help: keys.has("--help"), mode: keys.has("--execute") ? "execute" : "dry-run",
    sourceItemId: integer("--source-item-id", 2_147_483_647), limit: integer("--limit", 200) ?? 50,
    actor: text("--actor"), reason: text("--reason"), reviewHash: text("--review-hash") };
  if (flags.mode === "execute" && (!flags.sourceItemId || !flags.actor || !flags.reason || !flags.reviewHash || !/^[a-f0-9]{64}$/.test(flags.reviewHash))) {
    fail("INVALID_ARGUMENT", "Execute requires one source-item-id, actor, reason and the exact previously reviewed hash");
  }
  if (flags.mode === "dry-run" && flags.reviewHash) fail("INVALID_ARGUMENT", "Review hash is only used for execution");
  if (flags.sourceItemId && (!flags.actor || !flags.reason)) fail("INVALID_ARGUMENT", "Source preview requires the same actor and reason as any later execution");
  if (!flags.sourceItemId && (flags.actor || flags.reason)) fail("INVALID_ARGUMENT", "Actor and reason require a single exact source");
  return flags;
}

export async function readSourceRequest(client: PoolClient, flags: Flags) {
  const result = await client.query(`SELECT source.id AS "sourceShipmentItemId", source.shipment_id AS "outboundShipmentId",
      source.order_item_id AS "orderItemId", source.product_variant_id AS "productVariantId",
      shipment.order_id AS "orderId", source.qty::text AS quantity
    FROM wms.outbound_shipment_items source JOIN wms.outbound_shipments shipment ON shipment.id=source.shipment_id
    WHERE source.id=$1`, [flags.sourceItemId]);
  requireFact(result.rows.length === 1, "HISTORICAL_DISPATCH_SOURCE_MISSING", "Exact source item not found");
  return canonicalClaimDispatchSourceRequestSchema.parse({ ...result.rows[0], actor: flags.actor, reason: flags.reason });
}

/**
 * Cross-system read-only review checks, distinct from the owner mutation. The
 * apply callback takes the same OMS row locks after WMS/claim locks and
 * revalidates all predicates and the hash inside the owner's serializable
 * transaction. No new provider actions or correction replays are authorized.
 */
export function createHistoricalDispatchProof(owner: WmsCanonicalClaimDispatchSourceOwner,
  inventory: PostgresCanonicalClaimInventoryRepository): ReviewedCanonicalDispatchProof {
  return async (client, plan, locked) => {
    const { command } = plan;
    requireFact(plan.pickedTargetQtyBefore === command.quantity,
      "HISTORICAL_DISPATCH_PARTIAL_PICKED_SCOPE", "One reviewed source must exhaust the exact remaining picked owner");
    const wmsProof = await owner.historicalProof(client, command, locked);
    const commercial = (await client.query(`SELECT line.id::text AS line_id, orders.id::text AS oms_order_id,
        orders.status, orders.financial_status, orders.fulfillment_status AS order_fulfillment_status,
        line.fulfillment_status AS line_fulfillment_status, line.authority_fulfillable_quantity,
        line.cancelled_quantity, line.refunded_quantity, orders.cancelled_at, orders.refunded_at, item.quantity, item.picked_quantity, item.fulfilled_quantity
      FROM wms.order_items item
      JOIN wms.orders warehouse_order ON warehouse_order.id=item.order_id
      JOIN oms.oms_order_lines line ON line.id=item.oms_order_line_id
      JOIN oms.oms_orders orders ON orders.id=line.order_id
      WHERE item.id=$1 AND item.order_id=$2 AND line.product_variant_id=$3
        AND (warehouse_order.oms_fulfillment_order_id=orders.id::text OR
          (warehouse_order.oms_fulfillment_order_id IS NULL AND warehouse_order.source='shopify'
           AND warehouse_order.source_table_id=orders.id::text))
      ${locked ? "FOR SHARE OF orders,line" : ""}`, [command.orderItemId, command.orderId, command.productVariantId])).rows[0];
    requireFact(!!commercial && commercial.order_fulfillment_status === "fulfilled"
      && commercial.line_fulfillment_status === "fulfilled" && !["cancelled","refunded"].includes(commercial.status)
      && !["refunded","voided"].includes(commercial.financial_status) && !commercial.cancelled_at && !commercial.refunded_at
      && commercial.cancelled_quantity === 0 && commercial.refunded_quantity === 0
      && commercial.quantity > 0 && commercial.fulfilled_quantity === commercial.quantity
      && commercial.picked_quantity === commercial.quantity && commercial.quantity >= commercial.authority_fulfillable_quantity,
    "HISTORICAL_DISPATCH_COMMERCIAL_CONFLICT", "Exact OMS and WMS line must agree on complete non-refunded fulfillment");

    // All remaining physical source rows for the line must be accounted for.
    // Ordinary historical customer sources with reversals, split lineage or
    // previous legacy shipment debit are review-only, including voided debits.
    const physical = (await client.query(`SELECT item.id::text, item.quantity_shipped,
        package.id::text AS physical_id, package.status, item.shipment_item_purpose, item.replacement_for_order_item_id,
        item.correction_for_physical_shipment_item_id::text,
        COALESCE(item.legacy_wms_shipment_item_id, item.label_replacement_source_item_id, src.source_wms_shipment_item_id) AS source_id,
        item.label_replacement_source_item_id,
        EXISTS(SELECT 1 FROM wms.physical_shipment_item_quantity_adjustments adj WHERE adj.physical_shipment_item_id=item.id) AS adjusted,
        EXISTS(SELECT 1 FROM oms.shopify_label_void_work void_work WHERE void_work.physical_shipment_id=package.id
          AND void_work.oms_order_id=$2::bigint) AS void_work,
        EXISTS(SELECT 1 FROM wms.shipping_provider_labels label WHERE label.provider=package.provider
          AND label.provider_label_id=package.provider_physical_shipment_id AND label.label_status IN ('voided','superseded')) AS retired_label,
        (SELECT count(*)::integer FROM inventory.availability_claim_dispatch_receipts receipt
          WHERE receipt.physical_shipment_item_id=item.id OR receipt.source_shipment_item_id=
            COALESCE(item.legacy_wms_shipment_item_id,item.label_replacement_source_item_id,src.source_wms_shipment_item_id)
        ) AS receipt_count,
        (SELECT count(*)::integer FROM inventory.availability_claim_dispatch_receipts receipt
          JOIN inventory.inventory_transactions txn ON txn.id=receipt.inventory_transaction_id
          WHERE receipt.source_shipment_item_id=
            COALESCE(item.legacy_wms_shipment_item_id,item.label_replacement_source_item_id,src.source_wms_shipment_item_id)
          AND (receipt.physical_shipment_item_id IS NULL OR receipt.physical_shipment_item_id=item.id)
          AND receipt.order_item_id=$1 AND receipt.quantity=item.quantity_shipped AND txn.voided_at IS NULL
          AND txn.transaction_type='ship' AND txn.reference_type='availability_claim_dispatch'
          AND txn.variant_qty_delta=0 AND txn.reserved_qty_delta=0
        ) AS verified_receipt_count
      FROM wms.physical_shipment_items item
      JOIN wms.physical_shipments package ON package.id=item.physical_shipment_id
      LEFT JOIN wms.package_allocation_entries entry ON entry.id=item.package_allocation_entry_id
      LEFT JOIN wms.package_allocation_source_lines src ON src.id=entry.package_allocation_source_line_id
      WHERE item.wms_order_item_id=$1 ORDER BY item.id LIMIT 1001`, [command.orderItemId, commercial.oms_order_id])).rows;
    requireFact(physical.length > 0 && physical.length <= 1000
      && physical.every((item) => item.status === "shipped" && !item.adjusted && !item.void_work && !item.retired_label
        && item.shipment_item_purpose === "customer_fulfillment" && item.source_id !== null
        && item.label_replacement_source_item_id === null && item.replacement_for_order_item_id === null
        && item.correction_for_physical_shipment_item_id === null && item.quantity_shipped > 0)
      && new Set(physical.map((item) => item.source_id)).size === physical.length
      && physical.reduce((total, item) => total + item.quantity_shipped, 0) === commercial.fulfilled_quantity,
      "HISTORICAL_DISPATCH_LINE_PHYSICAL_CONFLICT", "Full effective physical line is incomplete, adjusted, split, replaced or differs from current fulfilled quantity");
    requireFact(physical.every((item) => item.id === command.physicalShipmentItemId
      ? item.receipt_count === 0 && item.source_id === command.sourceShipmentItemId && String(item.quantity_shipped) === command.quantity
      : item.receipt_count === 1 && item.verified_receipt_count === 1)
      && physical.filter((item) => item.id === command.physicalShipmentItemId).length === 1,
    "HISTORICAL_DISPATCH_LINE_POSTING_CONFLICT", "The reviewed source must be the only unposted physical item on the exact line");

    const legacy = await client.query(`SELECT txn.id FROM inventory.inventory_transactions txn
      WHERE txn.transaction_type='ship' AND (txn.order_item_id=$1 OR txn.shipment_item_id=$2
        OR (txn.shipment_id=$3 AND txn.order_item_id IS NULL AND txn.shipment_item_id IS NULL)
        OR (txn.order_id=$4 AND txn.product_variant_id=$5 AND txn.order_item_id IS NULL AND txn.shipment_item_id IS NULL))
        AND NOT EXISTS (SELECT 1 FROM inventory.availability_claim_dispatch_receipts receipt
          WHERE receipt.inventory_transaction_id=txn.id)
      LIMIT 1`, [command.orderItemId, command.sourceShipmentItemId, command.outboundShipmentId, command.orderId, command.productVariantId]);
    const operational = await client.query(`SELECT id FROM inventory.operational_shipment_dispatch_receipts
      WHERE source_shipment_item_id=$1 OR physical_shipment_item_id=$2 LIMIT 1`,
    [command.sourceShipmentItemId, command.physicalShipmentItemId]);
    requireFact(legacy.rows.length === 0 && operational.rows.length === 0,
      "HISTORICAL_DISPATCH_PRIOR_SHIPMENT_POSTING", "Legacy, operational or unproved prior ship posting requires explicit reconciliation, including voids");

    // Current package allocation plan must own the exact commercially activated
    // item. Carrier evidence above remains independent of this commercial fact.
    const activated = wmsProof.allocation === null ? [] : (await client.query(`SELECT activation.id::text, push.id::text AS push_id
      FROM oms.package_allocation_commercial_fulfillment_activations activation
      JOIN oms.channel_fulfillment_pushes push ON push.id=activation.channel_fulfillment_push_id
      JOIN oms.channel_fulfillment_push_items item ON item.channel_fulfillment_push_id=push.id
      WHERE activation.package_allocation_plan_id=$1 AND item.physical_shipment_item_id=$2
        AND push.oms_order_id=$3 AND item.oms_order_line_id=$4 AND item.quantity_pushed=$5
        AND push.push_status IN ('success','ignored')
      ORDER BY activation.id LIMIT 2${locked ? " FOR SHARE OF push" : ""}`,
      [wmsProof.allocation.plan_id, command.physicalShipmentItemId, commercial.oms_order_id, commercial.line_id, command.quantity])).rows;
    requireFact(wmsProof.allocation === null || activated.length === 1,
      "HISTORICAL_DISPATCH_ACTIVATION_MISSING", "Exact current package-allocation commercial activation and posting proof is required");

    const costs = await inventory.loadDispatchCosts({ client, costIds: plan.resources.flatMap((resource) =>
      resource.lots.flatMap((lot) => lot.picks.map((pick) => pick.orderItemCostId))) });
    return { wmsProof, commercial, physical, activated, costs };
  };
}

export function createHistoricalDispatchTool(pool: Pick<Pool, "connect">,
  beforeCommit: CanonicalClaimDispatchBeforeCommit = publishCanonicalDispatchInsideTransaction) {
  const owner = new WmsCanonicalClaimDispatchSourceOwner(true);
  const resolver = new PostgresCanonicalClaimDispatchSourceCommandResolver(owner);
  const inventory = new PostgresCanonicalClaimInventoryRepository();
  const repository = new PostgresCanonicalClaimDispatchRepository(pool, owner, inventory, beforeCommit, () => new Date());
  const proof = createHistoricalDispatchProof(owner, inventory);
  return {
    async run(flags: Flags) {
      if (!flags.sourceItemId) {
        if (flags.mode === "execute") fail("INVALID_ARGUMENT", "Bulk execute is forbidden");
        return readDiscovery(pool, flags.limit);
      }
      if (flags.mode === "dry-run") return repository.previewPrepared(async (client) =>
        resolver.preview(client, await readSourceRequest(client, flags)), proof);
      if (!flags.reviewHash || !/^[a-f0-9]{64}$/.test(flags.reviewHash)) fail("INVALID_ARGUMENT", "A reviewed hash is required");
      return repository.dispatchPrepared(async (client) => resolver.resolve(client, await readSourceRequest(client, flags)),
        { expectedHash: flags.reviewHash, proof });
    },
  };
}

/** Discovery only: one snapshot, no customer information and no write authority. */
async function readDiscovery(pool: Pick<Pool, "connect">, limit: number) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SET LOCAL lock_timeout = '500ms'");
    const result = (await client.query(`WITH picked AS (
        SELECT line.order_item_id, sum(line.picked_target_qty)::text AS picked_qty
        FROM inventory.availability_claim_lines line WHERE line.picked_target_qty>0 GROUP BY line.order_item_id
      ), evidence AS (
        SELECT picked.order_item_id, picked.picked_qty, item.id::text AS physical_id,
          item.quantity_shipped, source.id AS source_shipment_item_id,
          CASE
            WHEN orders.warehouse_status NOT IN ('shipped','completed') THEN 'current_warehouse_work'
            WHEN item.id IS NULL THEN 'no_physical_item'
            WHEN package.status<>'shipped' OR item.shipment_item_purpose<>'customer_fulfillment'
              OR item.label_replacement_source_item_id IS NOT NULL OR item.correction_for_physical_shipment_item_id IS NOT NULL
              OR EXISTS(SELECT 1 FROM wms.physical_shipment_item_quantity_adjustments a WHERE a.physical_shipment_item_id=item.id)
              THEN 'retired_adjusted_or_operational'
            WHEN EXISTS(SELECT 1 FROM inventory.availability_claim_dispatch_receipts receipt
              WHERE receipt.physical_shipment_item_id=item.id OR receipt.source_shipment_item_id=source.id)
              THEN 'existing_dispatch_receipt'
            WHEN EXISTS(SELECT 1 FROM wms.pick_corrections correction WHERE correction.order_item_id=picked.order_item_id AND correction.state<>'resolved')
              THEN 'open_correction'
            WHEN source.id IS NULL OR header.status<>'shipped' OR header.voided_at IS NOT NULL OR header.cancelled_at IS NOT NULL THEN 'missing_or_nonshipped_legacy_source'
            WHEN source.qty<>item.quantity_shipped THEN 'split_or_partial_source'
            WHEN NOT EXISTS(SELECT 1 FROM wms.shipping_provider_labels label
              JOIN wms.carrier_dispatch_commands command ON command.shipping_provider_label_id=label.id
              JOIN wms.carrier_tracking_events evt ON evt.id=command.carrier_tracking_event_id
              JOIN wms.carrier_tracking_event_matches match ON match.carrier_tracking_event_id=evt.id AND match.shipping_provider_label_id=label.id
                AND match.match_status='matched'
              WHERE label.provider=package.provider AND label.provider_label_id=package.provider_physical_shipment_id
                AND label.tracking_number=package.tracking_number AND label.label_status='active'
                AND label.voided_at IS NULL AND label.label_direction='outbound' AND evt.dispatch_evidence='confirmed'
                AND command.status='succeeded' AND evt.normalized_tracking_number=label.normalized_tracking_number
                AND match.id=(SELECT latest.id FROM wms.carrier_tracking_event_matches latest
                  WHERE latest.carrier_tracking_event_id=evt.id ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1))
              THEN 'no_current_carrier_proof'
            ELSE 'requires_exact_source_preview'
          END AS cohort
        FROM picked
        JOIN wms.order_items wms_item ON wms_item.id=picked.order_item_id
        JOIN wms.orders orders ON orders.id=wms_item.order_id
        LEFT JOIN wms.physical_shipment_items item ON item.wms_order_item_id=wms_item.id
        LEFT JOIN wms.physical_shipments package ON package.id=item.physical_shipment_id
        LEFT JOIN wms.package_allocation_entries entry ON entry.id=item.package_allocation_entry_id
        LEFT JOIN wms.package_allocation_source_lines alloc ON alloc.id=entry.package_allocation_source_line_id
        LEFT JOIN wms.outbound_shipment_items source ON source.id=COALESCE(item.legacy_wms_shipment_item_id,
          item.label_replacement_source_item_id,alloc.source_wms_shipment_item_id)
        LEFT JOIN wms.outbound_shipments header ON header.id=source.shipment_id
      )
      SELECT (SELECT COALESCE(sum(picked_qty::bigint),0)::text FROM picked) AS total_picked_units,
        (SELECT COALESCE(jsonb_agg(summary ORDER BY cohort),'[]'::jsonb) FROM (
          SELECT cohort,count(*)::integer AS rows,count(DISTINCT order_item_id)::integer AS lines,
            COALESCE(sum(quantity_shipped),0)::text AS physical_units FROM evidence GROUP BY cohort) summary) AS cohorts,
        (SELECT COALESCE(jsonb_agg(sample),'[]'::jsonb) FROM (
          SELECT * FROM evidence ORDER BY (cohort<>'requires_exact_source_preview'),order_item_id,physical_id LIMIT $1) sample) AS samples`, [limit])).rows[0];
    return { status: "discovery_only", ...result, note: "Physical units are not picked units; lines may occur in multiple cohorts. Exact source preview is mandatory." };
  } finally {
    try { await client.query("ROLLBACK"); } finally { client.release(); }
  }
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.help) { console.log([
    "Usage: npx tsx scripts/repair-historical-picked-dispatch.ts --dry-run [--limit=50]",
    "       npx tsx scripts/repair-historical-picked-dispatch.ts --dry-run --source-item-id=N --actor=IDENTITY --reason=TEXT",
    "       npx tsx scripts/repair-historical-picked-dispatch.ts --execute --source-item-id=N --actor=IDENTITY --reason=TEXT --review-hash=HASH",
    "Execute uses the exact reviewed source, actor, reason and hash. No bulk execution or provider replay.",
  ].join("\n")); return; }
  const { pool } = await import("../server/db");
  try { console.log(canonicalJson(await createHistoricalDispatchTool(pool).run(flags))); }
  finally { await pool.end(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error: unknown) => {
    // Safe code/message only. Never log credentials, raw payloads or customer records.
    console.error(error && typeof error === "object" && "code" in error ? String(error.code) : "HISTORICAL_DISPATCH_FAILED");
    process.exitCode = 1;
  });
}
