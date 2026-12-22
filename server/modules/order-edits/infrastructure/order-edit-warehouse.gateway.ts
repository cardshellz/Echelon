import type { Pool, PoolClient } from "pg";
import { PgDialect } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { presentCustomerOrderFulfillment, type CustomerOrderFulfillment } from "@shared/customer-account/order-fulfillment";
import { createHash } from "node:crypto";
import {
  getOmsLineMaterializableQuantity,
  retireOrderEditProviderHolds,
  wmsOmsOrderIdSql,
} from "../../oms/order-edit-coordination.api";
import { OrderEditError } from "../domain/order-edit-error";
import { matchesOrderCancellationSettlement } from "../domain/order-edit-financials";
import type { OrderEditSnapshot } from "../application/order-edit-provider";
import { orderEditSnapshotSchema } from "../application/order-edit-provider.schema";
import type { OrderEditRecord, OrderEditReleaseProof, OrderEditShipmentReviewProof } from "../application/order-edit-store";
import { readShipmentReviewReceipts } from "./order-edit-shipment-review";
import { restoreStoppedRefundEditOrder } from "../../orders/order-lifecycle-and-cancellation.api";
import { proveStoppedRefundEditRecovery } from "./order-edit-refund-warehouse-evidence";
import { appendOrderEditAudit } from "./order-edit-audit.writer";
import { readDeferredRefundShipmentIds } from "./order-edit-deferred-shipment";
import {
  assertOrderEditWarehouseItemIdentities,
  readOrderEditWarehouseItems,
} from "./order-edit-warehouse-items";
import {
  acquireOrderEditWarehouseHold,
  releaseOrderEditWarehouseHold,
} from "../../wms/pick-corrections-and-holds.api";

const positiveId = z.number().int().positive().safe();
const operationIdSchema = z.string().uuid();
const orderSchema = z.object({
  id: positiveId,
  channel_id: positiveId.nullable(),
  warehouse_status: z.string(),
  on_hold: z.number().int(),
  order_edit_operation_id: z.string().uuid().nullable(),
  assigned_picker_id: z.string().nullable(),
  started_at: z.unknown().nullable(),
  picked_count: z.number().int().nonnegative(),
  combined_group_id: positiveId.nullable(),
  cancelled: z.boolean(),
  cancelled_at: z.unknown().nullable().optional(),
  updated_at: z.unknown().nullable().optional(),
  has_pick_work: z.boolean(),
  has_label: z.boolean(),
  has_provider_shipment: z.boolean().default(false),
  has_unshipped_partition: z.boolean().default(false),
});
type WarehouseOrder = z.infer<typeof orderSchema>;
const shipmentSchema = z.object({
  id: positiveId,
  order_id: positiveId,
  provider_order_id: positiveId.nullable(),
  shipping_engine: z.string().nullable(),
  status: z.string(),
  held: z.boolean(),
  requires_review: z.boolean(),
  review_reason: z.string().nullish(),
});
type Shipment = z.infer<typeof shipmentSchema>;
const dialect = new PgDialect();
const binding = dialect.sqlToQuery(
  wmsOmsOrderIdSql({
    source: sql.raw("wo.source"),
    omsFulfillmentOrderId: sql.raw("wo.oms_fulfillment_order_id"),
    legacySourceTableId: sql.raw("wo.source_table_id"),
  }),
).sql;

export interface OrderEditWarehouseProvider {
  isConfigured(): boolean;
  /** Owns the existing per-shipment push lock and verifies provider readback. */
  synchronizeOrderEditShipment(input: {
    shipmentId: number;
    operationId: string;
    mode:
      | "hold"
      | "verify"
      | "verify_edit_retry"
      | "synchronize"
      | "release"
      | "verify_shipped"
      | "verify_cancelled"
      | "verify_retired"
      | "release_unsubmitted";
  }): Promise<void | { retiredShipmentIds: number[] }>;
}
export interface OrderEditWarehouseInspection {
  editable: boolean;
  reasons: string[];
  cancellationReasons: string[];
  status: string;
  wmsOrderIds: number[];
  fulfillment: CustomerOrderFulfillment;
}

function cancellationProviderId(shipment: { shipping_engine: string | null; shipstation_order_id: unknown; engine_order_ref: string | null }): number | null {
  // Match the provider adapter's legacy numeric reference handling, including
  // leading zeroes, before comparing it with the separately saved ID.
  const rawReference = shipment.engine_order_ref;
  if (rawReference !== null && rawReference !== "" && !/^\d+$/.test(rawReference))
    throw new OrderEditError("ORDER_CANCELLATION_PROVIDER_UNVERIFIED", "A cancelled shipment has an invalid provider reference.");
  const reference = rawReference ? z.coerce.number().int().positive().safe().safeParse(rawReference) : null;
  if (reference && !reference.success)
    throw new OrderEditError("ORDER_CANCELLATION_PROVIDER_UNVERIFIED", "A cancelled shipment has an invalid provider identity.");
  const referenceId = reference?.success ? reference.data : null;
  if (shipment.shipstation_order_id != null && referenceId !== null && Number(shipment.shipstation_order_id) !== referenceId)
    throw new OrderEditError("ORDER_CANCELLATION_PROVIDER_UNVERIFIED", "The cancelled shipment has conflicting provider identities.");
  const raw = shipment.shipstation_order_id ?? (shipment.shipping_engine === "shipstation" ? referenceId : null);
  if (raw === null) return null;
  const parsed = z.coerce.number().int().positive().safe().safeParse(raw);
  if (!parsed.success) throw new OrderEditError("ORDER_CANCELLATION_PROVIDER_UNVERIFIED", "A cancelled shipment has an invalid provider identity.");
  return parsed.data;
}

async function readReleaseProof(
  client: PoolClient,
  omsOrderId: number,
  operationId: string,
  ownership: "owned" | "none" = "owned",
  allocationRequired = false,
  fulfilledCancellation = false,
  cancelledOrder = false,
): Promise<OrderEditReleaseProof> {
  const source = await client.query(
    "SELECT id,channel_id,external_order_id,status,financial_status,updated_at,cancelled_at FROM oms.oms_orders WHERE id=$1 FOR UPDATE",
    [omsOrderId],
  );
  if (source.rows.length !== 1)
    throw new OrderEditError(
      "ORDER_EDIT_ORDER_MISSING",
      "The source order is unavailable.",
    );
  // Match store.save: OMS -> shared runtime authority -> WMS -> claims.
  // Canonical claim writers do not acquire OMS; they acquire authority before WMS.
  const authority = allocationRequired
    ? (
        await client.query(`SELECT authority,activation_run_id,revision
    FROM inventory.availability_runtime_authority WHERE singleton_key=true FOR SHARE`)
      ).rows
    : [];
  if (
    allocationRequired &&
    (authority.length !== 1 ||
      authority[0].authority !== "canonical" ||
      authority[0].activation_run_id == null)
  ) {
    throw new OrderEditError(
      "ORDER_EDIT_INVENTORY_PENDING",
      "Canonical inventory allocation is unavailable.",
    );
  }
  if (ownership === "none") {
    // Only an operation that never attempted a commit or external hold can be
    // abandoned without changing warehouse state, even if picking has started.
    const operation = await client.query(
      `SELECT document->>'commitStartedAt' AS commit_started_at,
      document ? 'commitStartedAt' AS has_commit_intent FROM oms.order_edit_operations
      WHERE id=$1 AND oms_order_id=$2 AND status NOT IN ('completed','recovered','failed','expired') FOR UPDATE`,
      [operationId, omsOrderId],
    );
    const provider = await client.query(
      "SELECT shipment_id FROM oms.order_edit_provider_holds WHERE operation_id=$1 ORDER BY shipment_id FOR UPDATE",
      [operationId],
    );
    if (
      operation.rows.length !== 1 ||
      operation.rows[0].has_commit_intent !== true ||
      operation.rows[0].commit_started_at !== null ||
      provider.rows.length !== 0
    ) {
      throw new OrderEditError(
        "ORDER_EDIT_RELEASE_NOT_UNCHANGED",
        "This edit may have changed provider state and requires hold reconciliation.",
      );
    }
  }
  const orders = await client.query(
    `SELECT wo.id,wo.channel_id,wo.order_edit_operation_id,wo.warehouse_status,wo.on_hold,
    wo.started_at,wo.assigned_picker_id,wo.picked_count,wo.cancelled_at FROM wms.orders wo
    WHERE ${binding}=$1 ORDER BY wo.id FOR UPDATE OF wo`,
    [omsOrderId],
  );
  if (
    (ownership === "owned" && !orders.rows.length) ||
    orders.rows.some(
      (row) =>
        row.order_edit_operation_id !==
        (ownership === "none" ? null : operationId),
    )
  ) {
    throw new OrderEditError(
      "ORDER_EDIT_RELEASE_OWNER_CHANGED",
      "Every warehouse partition must remain owned by this edit.",
    );
  }
  const wmsOrderIds = orders.rows.map((row) => positiveId.parse(row.id));
  const shipments = await client.query(
    `SELECT id,order_id,shipping_engine,status,held,requires_review,shipstation_order_id,engine_order_ref,
    tracking_number,shipped_at FROM wms.outbound_shipments WHERE order_id=ANY($1::int[]) ORDER BY id FOR UPDATE`,
    [wmsOrderIds],
  );
  const items = await readOrderEditWarehouseItems(client, omsOrderId, true);
  const lines = await client.query(
    `SELECT id,external_line_item_id,product_variant_id,quantity,paid_quantity,authority_fulfillable_quantity
    FROM oms.oms_order_lines WHERE order_id=$1 ORDER BY id FOR UPDATE`,
    [omsOrderId],
  );
  const shipmentIds = shipments.rows.map((row) => positiveId.parse(row.id));
  const providerHolds = fulfilledCancellation || cancelledOrder
    ? (
        await client.query(
          "SELECT shipment_id,provider_order_id,was_held,released_at FROM oms.order_edit_provider_holds WHERE operation_id=$1 ORDER BY shipment_id FOR UPDATE",
          [operationId],
        )
      ).rows
    : [];
  const cancellationClaims = cancelledOrder ? (await client.query(
    "SELECT id,order_id,status FROM inventory.availability_claims WHERE order_id=ANY($1::int[]) AND status='active' ORDER BY id FOR UPDATE", [wmsOrderIds],
  )).rows : [];
  if (cancelledOrder) {
    const operation = (await client.query("SELECT document FROM oms.order_edit_operations WHERE id=$1 AND oms_order_id=$2 FOR UPDATE", [operationId, omsOrderId])).rows[0]?.document;
    const snapshot = orderEditSnapshotSchema.parse(operation?.lastSnapshot);
    if (operation?.kind !== "cancel_order" || operation?.cancellation?.rewards?.settled !== true || !snapshot.cancelled || snapshot.netPaidCents !== 0
      || !matchesOrderCancellationSettlement(orderEditSnapshotSchema.parse(operation.baseline), snapshot, operation.cancellation.refundCents)
      || snapshot.outstandingCents !== 0 || snapshot.capturableCents !== 0
      || [...snapshot.transactions, ...snapshot.refunds.flatMap(refund => refund.transactions)].some(transaction => !["SUCCESS", "FAILURE", "ERROR"].includes(transaction.status))
      || snapshot.channelId !== source.rows[0].channel_id
      || snapshot.orderId.replace(/^gid:\/\/shopify\/Order\//, "") !== String(source.rows[0].external_order_id).replace(/^gid:\/\/shopify\/Order\//, "")
      || !["cancelled", "refunded"].includes(source.rows[0].status)
      || orders.rows.some(row => row.warehouse_status !== "cancelled" || !row.cancelled_at)
      || shipments.rows.some(row => !["cancelled", "voided"].includes(row.status) || row.shipped_at !== null)
      || cancellationClaims.length)
      throw new OrderEditError("ORDER_CANCELLATION_WAREHOUSE_PENDING", "Your cancellation is saved. We’re finishing the warehouse update.");
    // cancelOrderCascade preserves purchased-line history. Its disposition is
    // the cancelled order/partitions and released canonical claims, not a zero
    // purchased quantity. The native snapshot above proves full cancellation.
    if (providerHolds.some(hold => !shipmentIds.includes(hold.shipment_id)))
      throw new OrderEditError("ORDER_CANCELLATION_PROVIDER_UNVERIFIED", "A provider receipt does not belong to this cancellation's warehouse shipments.");
    for (const shipment of shipments.rows) {
      const providerId = cancellationProviderId(shipment);
      const receipt = providerHolds.find(hold => hold.shipment_id === shipment.id);
      if ((shipment.shipping_engine !== null && shipment.shipping_engine !== "shipstation")
        || (receipt && (providerId === null || receipt.released_at !== null || String(receipt.provider_order_id) !== String(providerId))))
        throw new OrderEditError("ORDER_CANCELLATION_PROVIDER_UNVERIFIED", "The cancelled warehouse shipment still needs provider verification.");
    }
  }
  if (fulfilledCancellation) {
    if (ownership !== "owned" || allocationRequired)
      throw new OrderEditError(
        "ORDER_EDIT_FULFILLED_CANCEL_INVALID",
        "Completed-order cleanup requires this unsubmitted edit's own hold.",
      );
    const operation = (
      await client.query(
        `SELECT
      document ?& ARRAY['commitStartedAt','commitKey','refundIntent','refundStartedAt','recoveryStartedAt'] AS has_intent_fields,
      document->>'commitStartedAt' AS commit_started_at, document->>'commitKey' AS commit_key,
      document->>'refundIntent' AS refund_intent, document->>'refundStartedAt' AS refund_started_at,
      document->>'recoveryStartedAt' AS recovery_started_at,
      document->'baseline' AS baseline FROM oms.order_edit_operations
      WHERE id=$1 AND oms_order_id=$2 AND status NOT IN ('completed','recovered','failed','expired') FOR UPDATE`,
        [operationId, omsOrderId],
      )
    ).rows;
    if (
      operation.length !== 1 ||
      operation[0].has_intent_fields !== true ||
      [
        operation[0].commit_started_at,
        operation[0].commit_key,
        operation[0].refund_intent,
        operation[0].refund_started_at,
        operation[0].recovery_started_at,
      ].some((intent) => intent !== null)
    )
      throw new OrderEditError(
        "ORDER_EDIT_ALREADY_SUBMITTED",
        "A submitted or financially uncertain edit cannot use completed-order cleanup.",
      );
    const baseline = orderEditSnapshotSchema.parse(operation[0].baseline);
    if (
      source.rows[0].status !== "shipped" ||
      source.rows[0].financial_status !== "paid" ||
      baseline.orderId.replace(/^gid:\/\/shopify\/Order\//, "") !==
        String(source.rows[0].external_order_id).replace(
          /^gid:\/\/shopify\/Order\//,
          "",
        ) ||
      baseline.channelId !== source.rows[0].channel_id ||
      orders.rows.some(
        (row) =>
          row.warehouse_status !== "shipped" ||
          row.channel_id !== source.rows[0].channel_id,
      )
    )
      throw new OrderEditError(
        "ORDER_EDIT_FULFILLMENT_NOT_COMPLETE",
        "Every warehouse partition and the source order must be shipped and paid.",
      );
    assertOrderEditWarehouseItemIdentities(items);
    const physical = new Map<string, bigint>();
    for (const item of items.filter(
      (entry) => entry.status !== "cancelled" && entry.quantity > 0,
    )) {
      if (
        item.status !== "completed" ||
        item.fulfilled_quantity !== item.quantity ||
        item.oms_order_line_id === null
      )
        throw new OrderEditError(
          "ORDER_EDIT_FULFILLMENT_NOT_COMPLETE",
          "All physical items must be fully fulfilled before completed-order cleanup.",
        );
      const key = String(item.oms_order_line_id);
      physical.set(
        key,
        (physical.get(key) ?? BigInt(0)) + BigInt(item.quantity),
      );
    }
    if (!physical.size)
      throw new OrderEditError(
        "ORDER_EDIT_FULFILLMENT_NOT_COMPLETE",
        "Completed physical items are required to verify completed-order cleanup.",
      );
    const purchased = new Map(
      baseline.lines.map((line) => [
        line.id.replace(/^gid:\/\/shopify\/LineItem\//, ""),
        line.quantity,
      ]),
    );
    if (purchased.size !== baseline.lines.length)
      throw new OrderEditError(
        "ORDER_EDIT_SOURCE_CHANGED",
        "The original order has ambiguous purchased-line identities.",
      );
    const integer = z.coerce.number().int().safe().nonnegative().nullable();
    for (const line of lines.rows) {
      const paid = integer.safeParse(line.paid_quantity);
      const remaining = integer.safeParse(line.authority_fulfillable_quantity);
      const key = String(line.external_line_item_id).replace(
        /^gid:\/\/shopify\/LineItem\//,
        "",
      );
      if (
        !paid.success ||
        paid.data === null ||
        !remaining.success ||
        remaining.data !== 0 ||
        purchased.get(key) !== paid.data ||
        (physical.get(String(line.id)) ?? BigInt(0)) !== BigInt(paid.data)
      )
        throw new OrderEditError(
          "ORDER_EDIT_FULFILLMENT_NOT_COMPLETE",
          "Paid source quantities and completed physical quantities do not reconcile.",
        );
      physical.delete(String(line.id));
      purchased.delete(key);
    }
    if (physical.size || purchased.size)
      throw new OrderEditError(
        "ORDER_EDIT_FULFILLMENT_NOT_COMPLETE",
        "The original purchased lines, paid source lines and completed warehouse items do not reconcile.",
      );
    const heldIdentities = new Map(
      providerHolds.map((row) => [row.shipment_id, row.provider_order_id]),
    );
    for (const shipment of shipments.rows.filter(
      (row) => !["cancelled", "voided"].includes(row.status),
    )) {
      const heldProviderId = heldIdentities.get(shipment.id);
      const providerId =
        shipment.shipstation_order_id ??
        (shipment.shipping_engine === "shipstation" &&
        /^[1-9][0-9]*$/.test(shipment.engine_order_ref ?? "")
          ? Number(shipment.engine_order_ref)
          : null);
      if (
        shipment.requires_review ||
        shipment.shipping_engine !== "shipstation" ||
        providerId === null ||
        !Number.isSafeInteger(providerId) ||
        heldProviderId === undefined ||
        Number(heldProviderId) !== providerId
      )
        throw new OrderEditError(
          "ORDER_EDIT_PROVIDER_IDENTITY_UNVERIFIED",
          "Every completed-order shipment must retain its verified provider hold identity.",
        );
    }
  }
  const shipmentItems = await client.query(
    `SELECT id,shipment_id,order_item_id,qty,commercial_requested_qty,provider_membership_state,
      shipment_item_purpose,split_root_shipment_item_id FROM wms.outbound_shipment_items
    WHERE shipment_id=ANY($1::int[]) ORDER BY id FOR UPDATE`,
    [shipmentIds],
  );
  if (allocationRequired) assertOrderEditWarehouseItemIdentities(items);
  const allocation = allocationRequired
    ? await readAllocationProof(client, wmsOrderIds, items)
    : null;
  return {
    wmsOrderIds,
    shipmentIds,
    ...(ownership === "none" ? { ownership } : {}),
    ...(allocationRequired ? { allocationRequired: true } : {}),
    ...(fulfilledCancellation ? { fulfilledCancellation: true } : {}),
    ...(cancelledOrder ? { cancelledOrder: true } : {}),
    contentFingerprint: createHash("sha256")
      .update(
        JSON.stringify({
          source: source.rows,
          orders: orders.rows,
          shipments: shipments.rows,
          items,
          lines: lines.rows,
          shipmentItems: shipmentItems.rows,
          authority,
          allocation,
          ...(fulfilledCancellation || cancelledOrder ? { providerHolds } : {}),
          ...(cancelledOrder ? { cancellationClaims } : {}),
        }),
      )
      .digest("hex"),
  };
}

/** A missing historical hold is not proof of cancellation. Every currently
 * linked shipment must instead be observed cancelled by the provider owner. */
async function cancellationProviderShipments(client: PoolClient, wmsOrderIds: number[]): Promise<Array<{ id: number; provider_order_id: number | null }>> {
  const rows = (await client.query(`SELECT id,shipping_engine,shipstation_order_id,engine_order_ref
    FROM wms.outbound_shipments WHERE order_id=ANY($1::int[]) ORDER BY id FOR UPDATE`, [wmsOrderIds])).rows;
  const shipments: Array<{ id: number; provider_order_id: number | null }> = [];
  for (const row of rows) {
    const providerId = cancellationProviderId(row);
    // No local ID (or even no engine) does not prove an earlier push was not
    // accepted. Every shipment crosses the provider lock; an unresolved ID is
    // rejected there instead of silently authorizing completion.
    shipments.push({ id: positiveId.parse(row.id), provider_order_id: providerId });
  }
  return shipments;
}

async function readAllocationProof(
  client: PoolClient,
  orderIds: number[],
  items: Array<Record<string, unknown>>,
) {
  // Every canonical replacement, pick and release locks its WMS header first.
  // Keep the claim lineage in the proof so a later reallocation cannot silently
  // consume provider verification from an earlier inventory plan.
  const claims = (
    await client.query(
      `SELECT id,order_id,status,revision,plan_status,runtime_authority_revision,activation_run_id,plan_hash
    FROM inventory.availability_claims WHERE order_id=ANY($1::int[]) AND status='active' ORDER BY id FOR UPDATE`,
      [orderIds],
    )
  ).rows;
  const ids = claims.map((claim) => String(claim.id));
  const claimLines = (
    await client.query(
      `SELECT id,claim_id,order_item_id,target_variant_id,requested_qty,planned_qty,shortfall_qty,
    released_target_qty,consumed_target_qty,picked_target_qty FROM inventory.availability_claim_lines
    WHERE claim_id=ANY($1::bigint[]) ORDER BY id FOR UPDATE`,
      [ids],
    )
  ).rows;
  const resources = (
    await client.query(
      `SELECT * FROM inventory.availability_claim_resources
    WHERE claim_id=ANY($1::bigint[]) ORDER BY id FOR UPDATE`,
      [ids],
    )
  ).rows;
  const lots = (
    await client.query(
      `SELECT * FROM inventory.availability_claim_lot_allocations
    WHERE claim_id=ANY($1::bigint[]) ORDER BY id FOR UPDATE`,
      [ids],
    )
  ).rows;
  const openItems = items.filter(
    (item) => item.status !== "cancelled" && Number(item.quantity) > 0,
  );
  const quantities = new Map(
    openItems.map((item) => [
      positiveId.parse(item.id),
      BigInt(z.number().int().positive().safe().parse(item.quantity)),
    ]),
  );
  const claimById = new Map(claims.map((claim) => [String(claim.id), claim]));
  if (
    new Set(claims.map((claim) => claim.order_id)).size !== claims.length ||
    openItems.some(
      (item) =>
        !claims.some(
          (claim) =>
            claim.order_id === item.order_id &&
            claim.plan_status === "satisfied",
        ),
    )
  ) {
    throw new OrderEditError(
      "ORDER_EDIT_INVENTORY_PENDING",
      "Every edited item must have a satisfied inventory allocation.",
    );
  }
  const units = z
    .union([z.string().regex(/^\d+$/), z.number().int().nonnegative().safe()])
    .transform((value) => BigInt(value));
  for (const line of claimLines) {
    const id = positiveId.parse(line.order_item_id);
    const quantity = quantities.get(id);
    const claim = claimById.get(String(line.claim_id));
    if (
      quantity === undefined ||
      !openItems.some(
        (item) =>
          item.id === id &&
          item.order_id === claim?.order_id &&
          item.product_variant_id === line.target_variant_id,
      ) ||
      units.parse(line.requested_qty) !== quantity ||
      units.parse(line.planned_qty) !== quantity ||
      [
        line.shortfall_qty,
        line.released_target_qty,
        line.consumed_target_qty,
        line.picked_target_qty,
      ].some((value) => units.parse(value) !== BigInt(0))
    ) {
      throw new OrderEditError(
        "ORDER_EDIT_INVENTORY_PENDING",
        "Inventory allocation no longer matches the edited items.",
      );
    }
    quantities.delete(id);
  }
  if (quantities.size)
    throw new OrderEditError(
      "ORDER_EDIT_INVENTORY_PENDING",
      "An edited item has no inventory allocation.",
    );
  return { claims, claimLines, resources, lots };
}

/** Read only ownership evidence: an unsubmitted draft has no authority over quantities or picking. */
async function readUnsubmittedReleaseProof(
  client: PoolClient,
  omsOrderId: number,
  operationId: string,
): Promise<OrderEditReleaseProof> {
  await client.query("SELECT id FROM oms.oms_orders WHERE id=$1 FOR UPDATE", [
    omsOrderId,
  ]);
  const operation = await client.query(
    `SELECT
    document ?& ARRAY['commitStartedAt','commitKey','refundIntent','refundStartedAt','recoveryStartedAt'] AS has_intent_fields,
    document->>'commitStartedAt' AS commit_started_at, document->>'commitKey' AS commit_key,
    document->>'refundIntent' AS refund_intent, document->>'refundStartedAt' AS refund_started_at,
    document->>'recoveryStartedAt' AS recovery_started_at
    FROM oms.order_edit_operations WHERE id=$1 AND oms_order_id=$2
    AND status NOT IN ('completed','recovered','failed','expired')
    AND NOT EXISTS (SELECT 1 FROM oms.order_edit_paid_projections WHERE operation_id=$1) FOR UPDATE`,
    [operationId, omsOrderId],
  );
  const row = operation.rows[0];
  if (
    operation.rows.length !== 1 ||
    row.has_intent_fields !== true ||
    [
      row.commit_started_at,
      row.commit_key,
      row.refund_intent,
      row.refund_started_at,
      row.recovery_started_at,
    ].some((value) => value !== null)
  )
    throw new OrderEditError(
      "ORDER_EDIT_ALREADY_SUBMITTED",
      "A submitted or uncertain edit cannot release an unsubmitted hold.",
    );
  const orders = await client.query(
    `SELECT wo.id,wo.channel_id,wo.external_order_id,wo.order_edit_operation_id
    FROM wms.orders wo WHERE ${binding}=$1 ORDER BY wo.id FOR UPDATE OF wo`,
    [omsOrderId],
  );
  if (
    orders.rows.some(
      (order) =>
        order.order_edit_operation_id !== null &&
        order.order_edit_operation_id !== operationId,
    )
  )
    throw new OrderEditError(
      "ORDER_EDIT_RELEASE_OWNER_CHANGED",
      "Warehouse hold ownership changed.",
    );
  const owned = orders.rows.filter(
    (order) => order.order_edit_operation_id === operationId,
  );
  const ids = owned.map((order) => positiveId.parse(order.id));
  const holds = await client.query(
    `SELECT h.shipment_id,h.provider_order_id,h.was_held,os.order_id
    FROM oms.order_edit_provider_holds h JOIN wms.outbound_shipments os ON os.id=h.shipment_id
    WHERE h.operation_id=$1 AND h.released_at IS NULL ORDER BY h.shipment_id FOR UPDATE OF h,os`,
    [operationId],
  );
  if (holds.rows.some((hold) => !ids.includes(hold.order_id)))
    throw new OrderEditError(
      "ORDER_EDIT_RELEASE_OWNER_CHANGED",
      "Provider hold ownership changed.",
    );
  return {
    unsubmitted: true,
    ownership: ids.length ? "owned" : "none",
    wmsOrderIds: ids,
    shipmentIds: holds.rows.map((hold) => positiveId.parse(hold.shipment_id)),
    contentFingerprint: createHash("sha256")
      .update(
        JSON.stringify({
          omsOrderId,
          operationId,
          orders: owned,
          holds: holds.rows,
        }),
      )
      .digest("hex"),
  };
}

/** Caller must update operation state + audit in THIS SAME transaction. */
export async function finalizeOrderEditWarehouseRelease(
  client: PoolClient,
  omsOrderId: number,
  operationId: string,
  proof: OrderEditReleaseProof,
  releasedAt: string,
): Promise<void> {
  positiveId.parse(omsOrderId);
  operationIdSchema.parse(operationId);
  z.object({
    wmsOrderIds: z.array(positiveId),
    shipmentIds: z.array(positiveId),
    contentFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    ownership: z.enum(["owned", "none"]).optional(),
    allocationRequired: z.boolean().optional(),
    fulfilledCancellation: z.boolean().optional(),
    cancelledOrder: z.boolean().optional(),
    verifiedCancellationShipments: z.array(z.object({ shipmentId: positiveId, providerOrderId: positiveId }).strict()).optional(),
    unsubmitted: z.boolean().optional(),
  })
    .strict()
    .parse(proof);
  if (
    proof.unsubmitted &&
    (proof.allocationRequired || proof.fulfilledCancellation || proof.cancelledOrder)
  )
    throw new OrderEditError(
      "ORDER_EDIT_RELEASE_STATE_INVALID",
      "Unsubmitted cleanup cannot certify changed order contents.",
    );
  const current = proof.unsubmitted
    ? await readUnsubmittedReleaseProof(client, omsOrderId, operationId)
    : await readReleaseProof(
        client,
        omsOrderId,
        operationId,
        proof.ownership ?? "owned",
        proof.allocationRequired ?? false,
        proof.fulfilledCancellation ?? false,
        proof.cancelledOrder ?? false,
      );
  if (
    current.contentFingerprint !== proof.contentFingerprint ||
    current.wmsOrderIds.join(",") !== proof.wmsOrderIds.join(",") ||
    current.shipmentIds.join(",") !== proof.shipmentIds.join(",")
  )
    throw new OrderEditError(
      "ORDER_EDIT_RELEASE_CHANGED",
      "Warehouse state changed after provider verification; verify the edit again.",
    );
  if (proof.cancelledOrder) {
    const shipments = await cancellationProviderShipments(client, current.wmsOrderIds);
    const required = shipments.map(shipment => ({ shipmentId: shipment.id, providerOrderId: shipment.provider_order_id }));
    if (shipments.some(shipment => shipment.provider_order_id === null)
      || !proof.verifiedCancellationShipments || proof.verifiedCancellationShipments.length !== required.length
      || required.some((shipment, index) => proof.verifiedCancellationShipments?.[index]?.shipmentId !== shipment.shipmentId
        || proof.verifiedCancellationShipments?.[index]?.providerOrderId !== shipment.providerOrderId))
      throw new OrderEditError("ORDER_CANCELLATION_PROVIDER_UNVERIFIED", "Every linked cancelled shipment requires fresh provider verification.");
  } else if (proof.verifiedCancellationShipments !== undefined) {
    throw new OrderEditError("ORDER_EDIT_RELEASE_STATE_INVALID", "Cancellation verification cannot authorize another release.");
  }
  // Provider cleanup was verified before this proof was issued. Retire its
  // receipt with completion and audit, including when an independent manual
  // hold must remain physically in place. A failed transaction retains both.
  const retirementTime = z.string().datetime().parse(releasedAt);
  const deferredShipments = await readDeferredRefundShipmentIds(client, operationId);
  await retireOrderEditProviderHolds(client, {
    operationId,
    now: new Date(retirementTime),
  });
  if (proof.ownership === "none") return;
  const released = await releaseOrderEditWarehouseHold(client, {
    operationId,
    wmsOrderIds: current.wmsOrderIds,
  });
  if (released !== current.wmsOrderIds.length)
    throw new OrderEditError(
      "ORDER_EDIT_RELEASE_OWNER_CHANGED",
      "Warehouse hold ownership changed.",
    );
  if (deferredShipments.length > 0) {
    const { enqueueShipStationShipmentPushRetry } = await import("../../oms/webhook-retry.api");
    for (const shipmentId of deferredShipments)
      await enqueueShipStationShipmentPushRetry(drizzle(client), shipmentId, "settled refund edit released for ordinary provider dispatch");
  }
}

/** Pure pre-picking cutoff. A prior pick/unpick still has started_at and stays blocked. */
export function orderEditWarehouseBlockers(
  rows: readonly WarehouseOrder[],
  operationId?: string,
): string[] {
  const reasons = new Set<string>();
  if (!rows.length) reasons.add("Warehouse order is not available.");
  for (const row of rows) {
    if (
      row.cancelled ||
      !["pending", "ready", "on_hold"].includes(row.warehouse_status)
    )
      reasons.add("The order is no longer waiting to be picked.");
    if (
      row.started_at !== null ||
      row.assigned_picker_id !== null ||
      row.picked_count !== 0 ||
      row.has_pick_work
    )
      reasons.add("Picking has already started.");
    if (row.has_label)
      reasons.add("A shipping label or shipment already exists.");
    if (row.has_provider_shipment)
      reasons.add("Your order has already shipped and can no longer be changed online.");
    if (row.combined_group_id !== null)
      reasons.add("Combined warehouse orders require staff review.");
    if (
      row.order_edit_operation_id !== null &&
      row.order_edit_operation_id !== operationId
    )
      reasons.add("Another order edit holds this order.");
  }
  return [...reasons];
}

/**
 * The operation record is the durable retry owner; provider uncertainty never
 * clears this dedicated hold. Manual order/shipment holds are never changed.
 * Lock order is OMS header -> bound WMS headers -> shipment headers.
 */
export class OrderEditWarehouseGateway {
  constructor(
    private readonly pool: Pick<Pool, "connect">,
    private readonly provider: OrderEditWarehouseProvider,
    private readonly synchronize: (
      omsOrderId: number,
      snapshot: OrderEditSnapshot,
      operationId: string,
    ) => Promise<void>,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private async transaction<T>(
    work: (client: PoolClient) => Promise<T>,
    mode: "write" | "read" = "write",
  ): Promise<T> {
    const client = await this.pool.connect();
    let destroyClient = false;
    try {
      await client.query(
        mode === "read"
          ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
          : "BEGIN",
      );
      await client.query("SET LOCAL lock_timeout='5000ms'");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        destroyClient = true;
      }
      throw error;
    } finally {
      client.release(destroyClient);
    }
  }

  private static async evidence(
    client: PoolClient,
    omsOrderId: number,
    lockMode: "update" | "none" | "review" = "update",
  ): Promise<{ orders: WarehouseOrder[]; shipments: Shipment[] }> {
    positiveId.parse(omsOrderId);
    const lock = lockMode === "none" ? "" : " FOR UPDATE";
    const source = await client.query(
      `SELECT id,channel_id FROM oms.oms_orders WHERE id=$1${lock}`,
      [omsOrderId],
    );
    if (source.rows.length !== 1)
      throw new OrderEditError(
        "ORDER_EDIT_ORDER_MISSING",
        "The source order is unavailable.",
      );
    const result = await client.query(
      `SELECT wo.id, wo.channel_id, wo.warehouse_status, wo.on_hold,
      wo.order_edit_operation_id, wo.assigned_picker_id, wo.started_at, wo.picked_count, wo.combined_group_id,
      wo.cancelled_at,wo.updated_at,
      (wo.cancelled_at IS NOT NULL) AS cancelled,
      EXISTS(SELECT 1 FROM wms.outbound_shipments linked
        JOIN wms.shipping_engine_orders engine ON engine.provider='shipstation'
          AND engine.provider_order_id=COALESCE(linked.shipstation_order_id::text,
            CASE WHEN linked.shipping_engine='shipstation' THEN linked.engine_order_ref END)
        WHERE linked.order_id=wo.id AND engine.provider_status='shipped') AS has_provider_shipment,
      EXISTS(SELECT 1 FROM wms.outbound_shipments pending
        LEFT JOIN wms.shipping_engine_orders engine ON engine.provider='shipstation'
          AND engine.provider_order_id=COALESCE(pending.shipstation_order_id::text,
            CASE WHEN pending.shipping_engine='shipstation' THEN pending.engine_order_ref END)
        WHERE pending.order_id=wo.id AND pending.status NOT IN ('shipped','returned','lost','cancelled','voided')
          AND engine.provider_status IS DISTINCT FROM 'shipped'
          AND EXISTS(SELECT 1 FROM wms.outbound_shipment_items osi JOIN wms.order_items oi ON oi.id=osi.order_item_id
            WHERE osi.shipment_id=pending.id AND osi.qty>0 AND oi.status<>'cancelled')) AS has_unshipped_partition,
      EXISTS(SELECT 1 FROM wms.order_items oi WHERE oi.order_id=wo.id
        AND (oi.picked_quantity<>0 OR oi.fulfilled_quantity<>0 OR oi.status NOT IN ('pending','cancelled'))) AS has_pick_work,
      EXISTS(SELECT 1 FROM wms.outbound_shipments os WHERE os.order_id=wo.id
        AND (os.status NOT IN ('planned','queued','on_hold','cancelled','voided') OR os.tracking_number IS NOT NULL OR os.shipped_at IS NOT NULL)) AS has_label
      FROM wms.orders wo WHERE ${binding}=$1 ORDER BY wo.id${lock ? " FOR UPDATE OF wo" : ""}`,
      [omsOrderId],
    );
    const orders = z.array(orderSchema).parse(result.rows);
    if (orders.some((order) => order.channel_id !== source.rows[0].channel_id))
      throw new OrderEditError(
        "ORDER_EDIT_CHANNEL_MISMATCH",
        "Warehouse and source channel identities differ.",
      );
    const shipments = z.array(shipmentSchema).parse(
      (
        await client.query(
          `SELECT id, order_id,
      COALESCE(shipstation_order_id, CASE WHEN shipping_engine='shipstation' AND engine_order_ref ~ '^[0-9]+$'
        AND length(engine_order_ref)<10 THEN engine_order_ref::integer END) AS provider_order_id,
      shipping_engine, status, held, requires_review, review_reason FROM wms.outbound_shipments
      WHERE order_id=ANY($1::int[]) AND status NOT IN ('cancelled','voided') ORDER BY id${lock}`,
          [orders.map((order) => order.id)],
        )
      ).rows,
    );
    if (
      lockMode !== "none" &&
      shipments.some(
        (shipment) =>
          (shipment.requires_review && !(lockMode === "review" && shipment.review_reason === "shipstation_push_retry_exhausted")) ||
          !["planned", "queued", "on_hold"].includes(shipment.status) ||
          (shipment.shipping_engine !== null &&
            shipment.shipping_engine !== "shipstation"),
      )
    ) {
      throw new OrderEditError(
        "ORDER_EDIT_SHIPMENT_NOT_EDITABLE",
        "A warehouse shipment requires review or is no longer editable.",
      );
    }
    return { orders, shipments };
  }

  private requireEditable(
    orders: WarehouseOrder[],
    operationId?: string,
  ): void {
    const reasons = orderEditWarehouseBlockers(orders, operationId);
    if (reasons.length)
      throw new OrderEditError("ORDER_EDIT_PICKING_CUTOFF", reasons.join(" "));
  }

  async inspect(
    omsOrderId: number,
    operationId?: string,
  ): Promise<OrderEditWarehouseInspection> {
    if (operationId !== undefined) operationIdSchema.parse(operationId);
    // Availability is advisory. Use one consistent committed snapshot without
    // competing with cancellation/picking; commands recheck under update locks.
    return this.transaction(async (client) => {
      const { orders, shipments } = await OrderEditWarehouseGateway.evidence(
        client,
        omsOrderId,
        "none",
      );
      const reasons = orderEditWarehouseBlockers(orders, operationId);
      if (
        shipments.some(
          (shipment) =>
            shipment.requires_review ||
            !["planned", "queued", "on_hold"].includes(shipment.status) ||
            (shipment.shipping_engine !== null &&
              shipment.shipping_engine !== "shipstation"),
        )
      )
        reasons.push(
          "This shipment can no longer be changed online. Contact us for help.",
        );
      return {
        editable: reasons.length === 0,
        reasons,
        // The canonical cancellation cascade only accepts canonical warehouse
        // states. Legacy pending rows need staff normalization, not a new writer.
        cancellationReasons: orders.some(
          (order) => order.warehouse_status === "pending",
        )
          ? [...reasons, "Contact us to cancel this order."]
          : reasons,
        status: orders.map((order) => order.warehouse_status).join(", "),
        wmsOrderIds: orders.map((order) => order.id),
        fulfillment: presentCustomerOrderFulfillment(
          orders.map((order) => order.has_provider_shipment
            ? order.has_unshipped_partition ? "partially_shipped" : "shipped"
            : order.warehouse_status),
          {
            held: orders.some(
              (order) =>
                order.on_hold !== 0 || order.order_edit_operation_id !== null,
            ),
          },
        ),
      };
    }, "read");
  }

  private async heldEvidence(
    omsOrderId: number,
    operationId: string,
    acquire = false,
  ): Promise<Shipment[]> {
    operationIdSchema.parse(operationId);
    return this.transaction(async (client) => {
      const { orders, shipments } = await OrderEditWarehouseGateway.evidence(client, omsOrderId);
      this.requireEditable(orders, operationId);
      const operation = await client.query(
        `SELECT id FROM oms.order_edit_operations WHERE id=$1 AND oms_order_id=$2
        AND status NOT IN ('completed','recovered','failed','expired')
        AND ($3::boolean=false OR status='committing' OR document->>'commitStartedAt' IS NOT NULL) FOR UPDATE`,
        [operationId, omsOrderId, acquire],
      );
      if (operation.rows.length !== 1)
        throw new OrderEditError(
          "ORDER_EDIT_HOLD_OWNER_INVALID",
          "The active edit no longer owns this order.",
        );
      if (acquire) {
        const acquired = await acquireOrderEditWarehouseHold(client, {
          operationId,
          wmsOrderIds: orders.map((order) => order.id),
        });
        if (acquired !== orders.length)
          throw new OrderEditError(
            "ORDER_EDIT_HOLD_OWNER_INVALID",
            "The active edit no longer owns every warehouse order.",
          );
      } else if (
        orders.some((order) => order.order_edit_operation_id !== operationId)
      ) {
        throw new OrderEditError(
          "ORDER_EDIT_HOLD_MISSING",
          "Every warehouse order must remain held by this edit.",
        );
      }
      return shipments;
    });
  }

  private async providerPhase(
    shipments: Array<Pick<Shipment, "id" | "provider_order_id">>,
    operationId: string,
    mode:
      | "hold"
      | "verify"
      | "verify_edit_retry"
      | "synchronize"
      | "release"
      | "verify_shipped"
      | "verify_cancelled"
      | "verify_retired"
      | "release_unsubmitted",
  ): Promise<void> {
    const deferred =
      shipments.some((shipment) => shipment.provider_order_id === null) &&
      ["hold", "verify", "synchronize", "release"].includes(mode)
        ? await this.transaction((client) =>
            readDeferredRefundShipmentIds(client, operationId),
          )
        : [];
    const retired = new Set<number>();
    // Real jobs are held/reconciled before verifying deferred manual plans.
    // A whole-held legacy split may be consolidated by that shipping owner.
    for (const shipment of [...shipments].sort((a, b) => Number(a.provider_order_id === null) - Number(b.provider_order_id === null) || a.id - b.id)) {
      if (retired.has(shipment.id)) continue;
      if (shipment.provider_order_id === null && deferred.includes(shipment.id))
        continue;
      // Even an unlinked shipment must pass the provider's push lock: a push
      // may have started before acquisition and not persisted its identity yet.
      if (shipment.provider_order_id !== null && !this.provider.isConfigured())
        throw new OrderEditError(
          "ORDER_EDIT_SHIPPING_UNAVAILABLE",
          "Shipping verification is unavailable; the order remains held.",
        );
      const result = await this.provider.synchronizeOrderEditShipment({
        shipmentId: shipment.id,
        operationId,
        mode,
      });
      result?.retiredShipmentIds.forEach(id => retired.add(id));
    }
  }

  async acquire(omsOrderId: number, operationId: string): Promise<void> {
    const shipments = await this.heldEvidence(omsOrderId, operationId, true);
    await this.providerPhase(shipments, operationId, "hold");
    // Each shipping owner just verified its provider readback under the push
    // fence. Recheck local ownership, without repeating every remote GET.
    await this.heldEvidence(omsOrderId, operationId);
  }

  /** Read both before provider GETs and inside the transaction admitting
   * synchronization. Ordinary queue exhaustion is never permission to ship. */
  static async shipmentReviewEvidence(client: PoolClient, record: OrderEditRecord) {
    const { orders, shipments } = await OrderEditWarehouseGateway.evidence(
      client, record.omsOrderId, "review",
    );
    const reviewed = shipments.filter(shipment => shipment.requires_review);
    if (!reviewed.length) return null;
    const blockers = orderEditWarehouseBlockers(orders, record.id);
    if (blockers.length || orders.some(order => order.order_edit_operation_id !== record.id))
      throw new OrderEditError("ORDER_EDIT_PICKING_CUTOFF", blockers.join(" ") || "Warehouse hold ownership changed.");
    const receipts = await readShipmentReviewReceipts(client, record, reviewed.map(row => row.id));
    const local = await readReleaseProof(client, record.omsOrderId, record.id);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ local, orders, shipments, receipts, version: record.version }))
      .digest("hex");
    return { shipments, proof: { fingerprint, reviewedShipments: receipts } };
  }

  async verifyShipmentReview(record: OrderEditRecord): Promise<OrderEditShipmentReviewProof | null> {
    const evidence = await this.transaction(client =>
      OrderEditWarehouseGateway.shipmentReviewEvidence(client, record),
    );
    if (!evidence) return null;
    for (const shipment of evidence.shipments) {
      await this.providerPhase([shipment], record.id, shipment.requires_review ? "verify_edit_retry" : "verify");
    }
    return evidence.proof;
  }

  private async stoppedRefundEvidence(
    client: PoolClient,
    omsOrderId: number,
    operationId: string,
    expected: OrderEditSnapshot,
  ) {
    const { orders } = await OrderEditWarehouseGateway.evidence(client, omsOrderId);
    const stopped = orders.filter(
      (order) => order.warehouse_status === "cancelled",
    );
    const retired = z
      .array(
        shipmentSchema.extend({
          receipt_provider_id: z.coerce
            .number()
            .int()
            .positive()
            .safe()
            .nullable(),
          tracking_number: z.string().nullable(),
          shipped_at: z.unknown().nullable(),
        }),
      )
      .parse(
        (
          await client.query(
            `SELECT os.id,os.order_id,os.shipping_engine,os.status,os.held,os.requires_review,
        COALESCE(os.shipstation_order_id,CASE WHEN os.shipping_engine='shipstation' AND os.engine_order_ref ~ '^[0-9]+$'
          AND length(os.engine_order_ref)<10 THEN os.engine_order_ref::integer END) AS provider_order_id,
        h.provider_order_id AS receipt_provider_id,os.tracking_number,os.shipped_at
        FROM wms.outbound_shipments os LEFT JOIN oms.order_edit_provider_holds h
          ON h.shipment_id=os.id AND h.operation_id=$1 AND h.released_at IS NULL
        WHERE os.order_id=ANY($2::int[]) AND os.status IN ('cancelled','voided')
          AND (os.order_id=ANY($3::int[]) OR h.shipment_id IS NOT NULL)
        ORDER BY os.id FOR UPDATE OF os`,
            [
              operationId,
              orders.map((order) => order.id),
              stopped.map((order) => order.id),
            ],
          )
        ).rows,
      );
    if (
      retired.some(
        (shipment) =>
          shipment.shipping_engine !== "shipstation" ||
          shipment.provider_order_id === null ||
          shipment.receipt_provider_id !== shipment.provider_order_id ||
          shipment.requires_review ||
          shipment.tracking_number !== null ||
          shipment.shipped_at !== null,
      )
    )
      throw new OrderEditError(
        "ORDER_EDIT_RETIRED_PROVIDER_UNPROVEN",
        "A stopped shipment's provider identity or cancellation still requires verification.",
      );
    if (stopped.length === 0)
      return {
        orders,
        stopped,
        retired,
        proof: null,
        fingerprint: JSON.stringify({ orders, retired }),
      };
    const source = (
      await client.query(
        "SELECT channel_id,external_order_id FROM oms.oms_orders WHERE id=$1",
        [omsOrderId],
      )
    ).rows[0];
    if (
      source.channel_id !== expected.channelId ||
      String(source.external_order_id).replace(
        /^gid:\/\/shopify\/Order\//,
        "",
      ) !== expected.orderId.replace(/^gid:\/\/shopify\/Order\//, "")
    )
      throw new OrderEditError(
        "ORDER_EDIT_SOURCE_CHANGED",
        "The settled refund does not belong to this channel order.",
      );
    const operation = await client.query(
      `SELECT document FROM oms.order_edit_operations
        WHERE id=$1 AND oms_order_id=$2 AND status='synchronizing' FOR UPDATE`,
      [operationId, omsOrderId],
    );
    if (operation.rows.length !== 1)
      throw new OrderEditError(
        "ORDER_EDIT_STOPPED_RECOVERY_UNPROVEN",
        "The stopped warehouse work requires a settled refund edit.",
      );
    const proof = proveStoppedRefundEditRecovery({
      operationId,
      omsOrderId,
      document: operation.rows[0].document,
      snapshot: expected,
    });
    // Validate every physical cutoff as usual; only the stopped header state
    // can be corrected. Every partition must still belong to this operation.
    const blockers = orderEditWarehouseBlockers(
      orders.map((order) =>
        order.warehouse_status === "cancelled"
          ? { ...order, warehouse_status: "ready", cancelled: false }
          : order,
      ),
      operationId,
    );
    if (
      blockers.length ||
      orders.some((order) => order.order_edit_operation_id !== operationId)
    )
      throw new OrderEditError(
        "ORDER_EDIT_PICKING_CUTOFF",
        blockers.join(" ") || "Warehouse hold ownership changed.",
      );
    return {
      orders,
      stopped,
      retired,
      proof,
      fingerprint: JSON.stringify({
        orders,
        retired,
        document: operation.rows[0].document,
      }),
    };
  }

  private async recoverStoppedRefundWork(
    omsOrderId: number,
    operationId: string,
    expected: OrderEditSnapshot,
  ): Promise<void> {
    const before = await this.transaction((client) =>
      this.stoppedRefundEvidence(client, omsOrderId, operationId, expected),
    );
    // Provider GETs run outside the header transaction. Their own push lock
    // prevents a concurrent push from turning an uncertain job into proof.
    await this.providerPhase(before.retired, operationId, "verify_retired");
    await this.transaction(async (client) => {
      const after = await this.stoppedRefundEvidence(
        client,
        omsOrderId,
        operationId,
        expected,
      );
      if (after.fingerprint !== before.fingerprint)
        throw new OrderEditError(
          "ORDER_EDIT_STOPPED_RECOVERY_CHANGED",
          "Stopped warehouse evidence changed during provider verification. Please try again.",
        );
      if (!after.proof) return;
      const { orders, stopped, proof } = after;
      const now = z.date().parse(this.clock());
      for (const order of stopped) {
        if (
          !(await restoreStoppedRefundEditOrder(client, {
            orderId: order.id,
            omsOrderId,
            operationId,
            now,
          }))
        )
          throw new OrderEditError(
            "ORDER_EDIT_STOPPED_RECOVERY_UNPROVEN",
            "Stopped warehouse work contains physical activity or its ownership changed.",
          );
      }
      await appendOrderEditAudit(client, {
        operationId,
        connectionId: proof.connectionId,
        actorId: proof.actorId,
        action: "stopped_refund_warehouse_restored",
        before: { orders },
        after: {
          orders: (await OrderEditWarehouseGateway.evidence(client, omsOrderId)).orders,
          restoredOrderIds: stopped.map((order) => order.id),
          sourceFingerprint: expected.fingerprint,
          verifiedRetiredShipmentIds: after.retired.map(
            (shipment) => shipment.id,
          ),
          refundId: proof.refundId,
          editHoldRetained: true,
          manualHoldsPreserved: true,
        },
        occurredAt: now,
      });
    });
  }

  async assertHeld(
    omsOrderId: number,
    operationId: string,
    settledRefund?: OrderEditSnapshot,
  ): Promise<void> {
    if (settledRefund)
      await this.recoverStoppedRefundWork(
        omsOrderId,
        operationId,
        settledRefund,
      );
    await this.providerPhase(
      await this.heldEvidence(omsOrderId, operationId),
      operationId,
      "verify",
    );
  }

  async releaseUnsubmitted(
    omsOrderId: number,
    operationId: string,
  ): Promise<OrderEditReleaseProof> {
    positiveId.parse(omsOrderId);
    operationIdSchema.parse(operationId);
    const before = await this.transaction((client) =>
      readUnsubmittedReleaseProof(client, omsOrderId, operationId),
    );
    // Only receipts persisted before an attempted remote hold require provider
    // cleanup. Never acquire a new hold, link a shipment, or amend its contents.
    await this.providerPhase(
      before.shipmentIds.map((id) => ({ id, provider_order_id: null })),
      operationId,
      "release_unsubmitted",
    );
    const after = await this.transaction((client) =>
      readUnsubmittedReleaseProof(client, omsOrderId, operationId),
    );
    if (before.contentFingerprint !== after.contentFingerprint)
      throw new OrderEditError(
        "ORDER_EDIT_RELEASE_CHANGED",
        "Warehouse hold ownership changed during cleanup. Please try again.",
      );
    return after;
  }

  private async assertContents(
    client: PoolClient,
    omsOrderId: number,
    expected: OrderEditSnapshot,
  ): Promise<void> {
    const source = (
      await client.query(
        "SELECT channel_id,external_order_id FROM oms.oms_orders WHERE id=$1",
        [omsOrderId],
      )
    ).rows[0];
    if (
      source?.channel_id !== expected.channelId ||
      String(source.external_order_id).replace(
        /^gid:\/\/shopify\/Order\//,
        "",
      ) !== expected.orderId.replace(/^gid:\/\/shopify\/Order\//, "")
    ) {
      throw new OrderEditError(
        "ORDER_EDIT_SOURCE_CHANGED",
        "The source order identity changed.",
      );
    }
    const actual = (
      await client.query(
        `SELECT ol.external_line_item_id, ol.authority_fulfillable_quantity,
      COALESCE(SUM(CASE WHEN oi.status<>'cancelled' THEN oi.quantity ELSE 0 END),0)::integer AS warehouse_quantity
      FROM oms.oms_order_lines ol LEFT JOIN wms.order_items oi ON oi.oms_order_line_id=ol.id
      WHERE ol.order_id=$1 GROUP BY ol.id,ol.external_line_item_id,ol.authority_fulfillable_quantity`,
        [omsOrderId],
      )
    ).rows;
    const quantities = new Map(
      expected.lines.map((line) => [
        line.id.replace(/^gid:\/\/shopify\/LineItem\//, ""),
        line.quantity,
      ]),
    );
    const seen = new Set<string>();
    for (const row of actual) {
      const key = String(row.external_line_item_id).replace(
        /^gid:\/\/shopify\/LineItem\//,
        "",
      );
      // OMS quantity records purchased history, including subsequently removed
      // units. Only explicit paid fulfillment authority can release current work.
      const authority = z
        .number()
        .int()
        .nonnegative()
        .safe()
        .safeParse(row.authority_fulfillable_quantity);
      const materializable = authority.success
        ? getOmsLineMaterializableQuantity({
            authorityFulfillableQuantity: authority.data,
          })
        : null;
      if (
        seen.has(key) ||
        materializable === null ||
        (quantities.get(key) ?? 0) !== materializable ||
        materializable !== Number(row.warehouse_quantity)
      ) {
        throw new OrderEditError(
          "ORDER_EDIT_CONTENTS_NOT_RECONCILED",
          "Order quantities have not reconciled across Shopify, OMS and the warehouse.",
        );
      }
      seen.add(key);
      quantities.delete(key);
    }
    if ([...quantities.values()].some((quantity) => quantity !== 0))
      throw new OrderEditError(
        "ORDER_EDIT_CONTENTS_NOT_RECONCILED",
        "An edited line is missing from the warehouse.",
      );
  }

  async reconcileAndRelease(
    omsOrderId: number,
    operationId: string,
    expected: OrderEditSnapshot,
  ): Promise<OrderEditReleaseProof> {
    if (!expected.fullyPaid || expected.outstandingCents !== 0)
      throw new OrderEditError(
        "ORDER_EDIT_PAYMENT_REQUIRED",
        "Payment must be fully reconciled before fulfillment resumes.",
      );
    await this.assertHeld(omsOrderId, operationId, expected);
    // A prior release may have reached the provider before the local terminal
    // transaction failed. Reassert our saved hold ownership before retrying.
    await this.providerPhase(
      await this.heldEvidence(omsOrderId, operationId),
      operationId,
      "hold",
    );
    await this.assertHeld(omsOrderId, operationId);
    await this.synchronize(omsOrderId, expected, operationId);
    await this.transaction(async (client) => {
      await OrderEditWarehouseGateway.evidence(client, omsOrderId);
      await this.assertContents(client, omsOrderId, expected);
    });
    const shipments = await this.heldEvidence(omsOrderId, operationId);
    await this.providerPhase(shipments, operationId, "synchronize");
    return this.releaseOwned(omsOrderId, operationId, expected);
  }

  async releaseUnchanged(
    omsOrderId: number,
    operationId: string,
  ): Promise<OrderEditReleaseProof> {
    positiveId.parse(omsOrderId);
    operationIdSchema.parse(operationId);
    const neverHeld = await this.transaction(async (client) => {
      await client.query(
        "SELECT id FROM oms.oms_orders WHERE id=$1 FOR UPDATE",
        [omsOrderId],
      );
      const rows = await client.query(
        `SELECT wo.order_edit_operation_id FROM wms.orders wo
        WHERE ${binding}=$1 ORDER BY wo.id FOR UPDATE OF wo`,
        [omsOrderId],
      );
      if (rows.rows.some((row) => row.order_edit_operation_id !== null))
        return null;
      return readReleaseProof(client, omsOrderId, operationId, "none");
    });
    if (neverHeld) return neverHeld;
    await this.providerPhase(
      await this.heldEvidence(omsOrderId, operationId),
      operationId,
      "hold",
    );
    await this.assertHeld(omsOrderId, operationId);
    return this.releaseOwned(omsOrderId, operationId);
  }

  async releaseFulfilledUnsubmitted(
    omsOrderId: number,
    operationId: string,
  ): Promise<OrderEditReleaseProof> {
    positiveId.parse(omsOrderId);
    operationIdSchema.parse(operationId);
    const { before, shipments } = await this.transaction(async (client) => {
      const before = await readReleaseProof(
        client,
        omsOrderId,
        operationId,
        "owned",
        false,
        true,
      );
      const shipments = z
        .array(
          z.object({
            id: positiveId,
            provider_order_id: z.coerce.number().int().positive().safe(),
          }),
        )
        .parse(
          (
            await client.query(
              `SELECT h.shipment_id AS id,h.provider_order_id FROM oms.order_edit_provider_holds h
          JOIN wms.outbound_shipments os ON os.id=h.shipment_id WHERE h.operation_id=$1
          AND os.order_id=ANY($2::int[]) AND os.status NOT IN ('cancelled','voided') ORDER BY h.shipment_id FOR UPDATE OF h,os`,
              [operationId, before.wmsOrderIds],
            )
          ).rows,
        );
      return { before, shipments };
    });
    // GET-only terminal verification. Never restore an already shipped provider order from hold.
    await this.providerPhase(shipments, operationId, "verify_shipped");
    const after = await this.transaction((client) =>
      readReleaseProof(client, omsOrderId, operationId, "owned", false, true),
    );
    if (before.contentFingerprint !== after.contentFingerprint)
      throw new OrderEditError(
        "ORDER_EDIT_RELEASE_CHANGED",
        "Completed order state changed during provider verification.",
      );
    return after;
  }

  async cancellationReleaseProof(
    omsOrderId: number,
    operationId: string,
  ): Promise<OrderEditReleaseProof> {
    const { before, shipments } = await this.transaction(async (client) => {
      const before = await readReleaseProof(
        client,
        omsOrderId,
        operationId,
        "owned",
        false,
        false,
        true,
      );
      const shipments = await cancellationProviderShipments(client, before.wmsOrderIds);
      return { before, shipments };
    });
    await this.providerPhase(shipments, operationId, "verify_cancelled");
    const after = await this.transaction((client) =>
      readReleaseProof(
        client,
        omsOrderId,
        operationId,
        "owned",
        false,
        false,
        true,
      ),
    );
    if (before.contentFingerprint !== after.contentFingerprint)
      throw new OrderEditError(
        "ORDER_CANCELLATION_RELEASE_CHANGED",
        "The warehouse cancellation changed during verification.",
      );
    if (shipments.some(shipment => shipment.provider_order_id === null))
      throw new OrderEditError("ORDER_CANCELLATION_PROVIDER_UNVERIFIED", "A cancelled shipment has no verified provider identity.");
    return { ...after, verifiedCancellationShipments: shipments.map(shipment => ({
      shipmentId: shipment.id, providerOrderId: positiveId.parse(shipment.provider_order_id),
    })) };
  }

  private async releaseOwned(
    omsOrderId: number,
    operationId: string,
    expected?: OrderEditSnapshot,
  ): Promise<OrderEditReleaseProof> {
    const shipments = await this.heldEvidence(omsOrderId, operationId);
    const before = await this.transaction((client) =>
      readReleaseProof(
        client,
        omsOrderId,
        operationId,
        "owned",
        expected !== undefined,
      ),
    );
    await this.providerPhase(shipments, operationId, "release");
    return this.transaction(async (client) => {
      const proof = await readReleaseProof(
        client,
        omsOrderId,
        operationId,
        "owned",
        expected !== undefined,
      );
      if (proof.contentFingerprint !== before.contentFingerprint)
        throw new OrderEditError(
          "ORDER_EDIT_RELEASE_CHANGED",
          "Order or inventory allocation changed during provider release.",
        );
      const current = await OrderEditWarehouseGateway.evidence(client, omsOrderId);
      this.requireEditable(current.orders, operationId);
      if (
        current.orders.some(
          (order) => order.order_edit_operation_id !== operationId,
        ) ||
        current.shipments.map((item) => item.id).join(",") !==
          shipments.map((item) => item.id).join(",")
      ) {
        throw new OrderEditError(
          "ORDER_EDIT_RELEASE_CHANGED",
          "Warehouse ownership changed during release; reconciliation is required.",
        );
      }
      if (expected) await this.assertContents(client, omsOrderId, expected);
      // Keep the dedicated hold until the operation owner atomically stores its
      // terminal state and consumes this exact proof in the same transaction.
      return proof;
    });
  }
}
