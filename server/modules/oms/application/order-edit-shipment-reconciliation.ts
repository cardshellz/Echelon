import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { centsToJsonDollars, parseDecimalCents, readIntegerCents } from "@shared/money-read";
import { OrderEditError } from "../../order-edits/oms-coordination.api";
import {
  OrderEditShipmentPlanError,
  planOrderEditShipmentItems,
  type OrderEditShipmentItemPlan,
} from "../../wms/shipment-execution-and-projection.api";
import {
  commitVerifiedOrderEditShipmentItemInWms,
  hasLinkedShipmentWorkInWms,
} from "../../wms/outbound-shipment-mutations.api";
import { appendOrderEditShippingAudit } from "./order-edit-held-partitions";

type Transaction = { execute(query: SQL): Promise<{ rows: Record<string, unknown>[] }> };
// A missing projection field must never be coerced to zero before release.
const cents = z.union([z.string(), z.number(), z.bigint()]).transform(value => readIntegerCents(value));
const product = z.object({
  name: z.string().min(1),
  unit_price_cents: cents,
});

export interface EditedProviderItem {
  lineItemKey: string;
  sku: string;
  quantity: number;
  name: string;
  unitPriceCents: number;
}

const paidHeader = z.object({ paid: cents, tax: cents, shipping: cents });
type PaidHeader = z.infer<typeof paidHeader>;
export interface EditedShipment {
  payment?: PaidHeader;
  placements: readonly OrderEditShipmentItemPlan[];
  items: readonly EditedProviderItem[];
}

type RemoteItem = { lineItemKey: string; sku?: string | null; quantity: number };

/** The caller holds the OMS and warehouse headers and the provider push lock.
 * Read every active placement so a split cannot receive the full order twice. */
export async function readEditedShipment(
  tx: Transaction,
  input: { orderId: number; shipmentId: number; releasing: boolean; localOnly: boolean },
): Promise<EditedShipment> {
  const shipments = await tx.execute(sql`SELECT os.id, os.order_id, os.status, os.held,
    os.shipment_purpose, os.replaces_shipment_id, os.tracking_number, os.shipped_at
    FROM wms.outbound_shipments os WHERE os.order_id=${input.orderId}
      AND os.status NOT IN ('cancelled','voided') ORDER BY os.id FOR UPDATE`);
  const orderItems = await tx.execute(sql`SELECT oi.id,oi.order_id,oi.sku,oi.quantity,oi.status,oi.on_hold,
    oi.requires_shipping,oi.picked_quantity,oi.fulfilled_quantity,oi.product_id,oi.name,
    COALESCE(oi.paid_price_cents,oi.unit_price_cents) AS unit_price_cents
    FROM wms.order_items oi WHERE oi.order_id=${input.orderId} ORDER BY oi.id FOR UPDATE`);
  const shipmentItems = await tx.execute(sql`SELECT osi.id,osi.shipment_id,osi.order_item_id,osi.qty,
    osi.commercial_requested_qty,osi.provider_membership_state,osi.shipment_item_purpose,osi.tracking_id,osi.product_variant_id,
    osi.split_root_shipment_item_id,osi.replacement_for_order_item_id,osi.correction_for_shipment_item_id
    FROM wms.outbound_shipment_items osi JOIN wms.outbound_shipments os ON os.id=osi.shipment_id
    WHERE os.order_id=${input.orderId} AND os.status NOT IN ('cancelled','voided')
    ORDER BY osi.id FOR UPDATE OF osi`);
  let plan: readonly OrderEditShipmentItemPlan[];
  try {
    plan = planOrderEditShipmentItems({
      orderItems: orderItems.rows,
      shipments: shipments.rows,
      shipmentItems: shipmentItems.rows,
    });
  } catch (error) {
    if (error instanceof OrderEditShipmentPlanError) throw new OrderEditError(error.code, error.message);
    throw error;
  }
  if (input.releasing && plan.some(item => item.requiresUpdate)) {
    throw new OrderEditError("ORDER_EDIT_SHIPMENT_PENDING", "The edited shipment quantities still need verification.");
  }
  const placements = plan.filter(item => item.shipmentId === input.shipmentId);
  const products = new Map(orderItems.rows.map(row => [row.id, row]));
  if (shipmentItems.rows.some(row => row.tracking_id != null ||
      row.product_variant_id !== products.get(row.order_item_id)?.product_id) ||
      await hasLinkedShipmentWorkInWms(tx, plan.filter(item => item.requiresUpdate).map(item => item.shipmentItemId))) {
    throw new OrderEditError("ORDER_EDIT_SHIPMENT_IN_USE", "Shipment items have conflicting identities or existing shipping activity.");
  }
  const items = placements.filter(item => item.quantity > 0).map(({ lineItemKey, sku, quantity, orderItemId }) => {
    const detail = product.parse(products.get(orderItemId));
    return { lineItemKey, sku, quantity, name: detail.name, unitPriceCents: detail.unit_price_cents };
  });
  if (!input.localOnly && !items.length) {
    throw new OrderEditError("ORDER_EDIT_PROVIDER_EMPTY", "An empty provider shipment requires verified cancellation before release.");
  }
  // Only the single job representing the entire paid order can inherit
  // order-level money. Never put the full amount on every split job.
  if (!input.localOnly && shipments.rows.length === 1) {
    const projection = await tx.execute(sql`SELECT paid.snapshot->>'netPaidCents' AS paid,
      paid.snapshot->>'taxCents' AS tax, paid.snapshot->>'shippingCents' AS shipping
      FROM wms.orders wo JOIN oms.order_edit_paid_projections paid ON paid.operation_id=wo.order_edit_operation_id
      WHERE wo.id=${input.orderId}
        AND NOT EXISTS(SELECT 1 FROM wms.orders other WHERE other.order_edit_operation_id=wo.order_edit_operation_id
          AND other.id<>wo.id)`);
    if (projection.rows.length) {
      const [payment] = z.tuple([paidHeader]).parse(projection.rows);
      return { placements, items, payment };
    }
  }
  return { placements, items };
}

export function providerEditAmounts(plan: EditedShipment) {
  if (!plan.payment) return {};
  return { amountPaid: centsToJsonDollars(plan.payment.paid), taxAmount: centsToJsonDollars(plan.payment.tax),
    shippingAmount: centsToJsonDollars(plan.payment.shipping) };
}

export function matchesEditAmounts(live: Record<string, unknown>, plan: EditedShipment): boolean {
  if (!plan.payment) return true;
  return live.amountPaid != null && live.taxAmount != null && live.shippingAmount != null &&
    parseDecimalCents(live.amountPaid) === plan.payment.paid &&
    parseDecimalCents(live.taxAmount) === plan.payment.tax &&
    parseDecimalCents(live.shippingAmount) === plan.payment.shipping;
}

export function verifyEditAmounts(live: Record<string, unknown>, plan: EditedShipment): void {
  if (!matchesEditAmounts(live, plan)) {
    throw new OrderEditError("ORDER_EDIT_PROVIDER_TOTAL_MISMATCH", "ShipStation does not reflect the verified paid and shipping amounts.");
  }
}

/** Never overwrite an unrecognized provider line or repurpose a stable key. */
export function assertKnownEditItems(live: readonly RemoteItem[], plan: EditedShipment): void {
  const known = new Map(plan.placements.map(row => [row.lineItemKey, row.sku]));
  if (new Set(live.map(row => row.lineItemKey)).size !== live.length ||
    live.some(row => !known.has(row.lineItemKey) || row.sku !== known.get(row.lineItemKey))) {
    throw new OrderEditError("ORDER_EDIT_PROVIDER_ITEM_UNKNOWN", "ShipStation contains a duplicate or unrecognized item. The order remains held.");
  }
}

export function matchesEditedShipment(live: readonly RemoteItem[], plan: EditedShipment): boolean {
  const actual = new Map(live.map(item => [item.lineItemKey, item]));
  return actual.size === live.length && actual.size === plan.items.length &&
    plan.items.every(item => {
      const found = actual.get(item.lineItemKey);
      return found?.quantity === item.quantity && found.sku === item.sku;
    });
}

export function verifyEditedShipment(live: readonly RemoteItem[], plan: EditedShipment): void {
  if (!matchesEditedShipment(live, plan)) {
    throw new OrderEditError("ORDER_EDIT_PROVIDER_QUANTITY_MISMATCH", "ShipStation items and quantities do not exactly match the edited shipment.");
  }
}

/** Called only after a fresh held readback, or proof a local held partition
 * has no remote membership. No inventory, payment or fulfillment posting. */
export async function acceptEditedShipment(
  tx: Transaction,
  plan: EditedShipment,
  input: { operationId: string; shipmentId: number; providerOrderId: number | null; now: Date },
): Promise<void> {
  const changed = plan.placements.filter(item => item.requiresUpdate);
  if (!changed.length) return;
  for (const item of changed) {
    if (!await commitVerifiedOrderEditShipmentItemInWms(tx, item)) {
      throw new OrderEditError("ORDER_EDIT_SHIPMENT_CHANGED", "A shipment changed during verification. Recheck the held order.");
    }
  }
  await appendOrderEditShippingAudit(tx, {
    operationId: input.operationId,
    action: "shipment_items_reconciled",
    before: { shipmentId: input.shipmentId, items: changed },
    after: { shipmentId: input.shipmentId, providerOrderId: input.providerOrderId,
      items: plan.items.map(({ lineItemKey, sku, quantity }) => ({ lineItemKey, sku, quantity })) },
    now: input.now,
  });
}
