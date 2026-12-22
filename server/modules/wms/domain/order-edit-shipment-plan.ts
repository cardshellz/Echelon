import { z } from "zod";

const POSTGRES_INTEGER_MAX = 2_147_483_647;
const units = z.number().int().nonnegative().max(POSTGRES_INTEGER_MAX);
const positive = units.positive();

const orderItem = z.object({
  id: positive,
  order_id: positive,
  sku: z.string().nullable(),
  quantity: units,
  status: z.string().min(1),
  on_hold: z.boolean(),
  requires_shipping: z.number().int().min(0).max(1),
  picked_quantity: units.optional(),
  fulfilled_quantity: units.optional(),
});
const shipment = z.object({
  id: positive,
  order_id: positive,
  status: z.string().refine(status => ["planned", "queued", "on_hold"].includes(status)),
  held: z.boolean(),
  shipment_purpose: z.literal("customer_fulfillment").optional(),
  replaces_shipment_id: z.null().optional(),
  tracking_number: z.null().optional(),
  shipped_at: z.null().optional(),
});
const shipmentItem = z.object({
  id: positive,
  shipment_id: positive,
  order_item_id: positive,
  qty: positive,
  commercial_requested_qty: units.nullable(),
  provider_membership_state: z.enum(["authoritative", "pending_append"]),
  // A provider-created physical split can reuse another row's key. It cannot
  // be rewritten as a new, independently keyed pre-pick package.
  split_root_shipment_item_id: z.null().optional(),
  shipment_item_purpose: z.literal("customer_fulfillment").optional(),
  replacement_for_order_item_id: z.null().optional(),
  correction_for_shipment_item_id: z.null().optional(),
}).refine(row => row.commercial_requested_qty === null || row.commercial_requested_qty <= row.qty);
const evidence = z.object({
  orderItems: z.array(orderItem),
  shipments: z.array(shipment),
  shipmentItems: z.array(shipmentItem),
});

export interface OrderEditShipmentPlanInput {
  readonly orderItems: readonly z.input<typeof orderItem>[];
  readonly shipments: readonly z.input<typeof shipment>[];
  readonly shipmentItems: readonly z.input<typeof shipmentItem>[];
}

type Placement = z.infer<typeof shipmentItem>;

export interface OrderEditShipmentItemPlan {
  readonly shipmentId: number;
  readonly shipmentItemId: number;
  readonly orderItemId: number;
  readonly lineItemKey: string;
  readonly sku: string;
  readonly physicalQuantity: number;
  readonly commercialRequestedQuantity: number | null;
  readonly currentQuantity: number;
  /** Zero retires the pre-pick placement after provider absence is verified. */
  readonly quantity: number;
  readonly providerMembershipState: Placement["provider_membership_state"];
  readonly requiresUpdate: boolean;
}

const messages = {
  ORDER_EDIT_SHIPMENT_EVIDENCE_INVALID: "The warehouse shipment records could not be verified.",
  ORDER_EDIT_SHIPMENT_DUPLICATE: "The warehouse shipment records contain duplicate identities.",
  ORDER_EDIT_SHIPMENT_MEMBERSHIP_UNVERIFIED: "A shipment item does not belong to the expected warehouse order.",
  ORDER_EDIT_SHIPMENT_COVERAGE_MISSING: "An edited item has no active shipment.",
  ORDER_EDIT_SHIPMENT_SPLIT_AMBIGUOUS: "A change to a split item needs a verified shipment allocation.",
  ORDER_EDIT_HELD_PARTITION_UNVERIFIED: "A manually held item cannot be included in a released shipment.",
  ORDER_EDIT_PICKING_CUTOFF: "Warehouse work has started and the shipment can no longer be edited.",
} as const;

export class OrderEditShipmentPlanError extends Error {
  constructor(public readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "OrderEditShipmentPlanError";
  }
}

function indexById<T extends { id: number }>(rows: readonly T[]): Map<number, T> {
  const indexed = new Map(rows.map(row => [row.id, row]));
  if (indexed.size !== rows.length) throw new OrderEditShipmentPlanError("ORDER_EDIT_SHIPMENT_DUPLICATE");
  return indexed;
}

/**
 * The caller supplies all active packages and their rows under the edit lock.
 * WMS demand must be reconciled to the paid edit before applying changes.
 * A release-only caller must reject any plan that still requires an update.
 */
export function planOrderEditShipmentItems(
  input: unknown,
): readonly OrderEditShipmentItemPlan[] {
  const parsed = evidence.safeParse(input);
  if (!parsed.success) throw new OrderEditShipmentPlanError("ORDER_EDIT_SHIPMENT_EVIDENCE_INVALID");
  const orderItems = indexById(parsed.data.orderItems);
  const shipments = indexById(parsed.data.shipments);
  const rows = indexById(parsed.data.shipmentItems);
  const byItem = new Map<number, Map<number, Placement>>();
  for (const row of rows.values()) {
    const item = orderItems.get(row.order_item_id);
    const header = shipments.get(row.shipment_id);
    if (!item || !header || item.order_id !== header.order_id) {
      throw new OrderEditShipmentPlanError("ORDER_EDIT_SHIPMENT_MEMBERSHIP_UNVERIFIED");
    }
    const placements = byItem.get(item.id) ?? new Map<number, Placement>();
    if (placements.has(header.id)) throw new OrderEditShipmentPlanError("ORDER_EDIT_SHIPMENT_DUPLICATE");
    placements.set(header.id, row);
    byItem.set(item.id, placements);
  }

  const result: OrderEditShipmentItemPlan[] = [];
  for (const item of orderItems.values()) {
    if (item.requires_shipping === 0) continue;
    if (!["pending", "cancelled"].includes(item.status) || item.picked_quantity || item.fulfilled_quantity) {
      throw new OrderEditShipmentPlanError("ORDER_EDIT_PICKING_CUTOFF");
    }
    const demand = item.status === "cancelled" ? 0 : item.quantity;
    if (demand > 0 && !item.sku?.trim()) {
      throw new OrderEditShipmentPlanError("ORDER_EDIT_SHIPMENT_EVIDENCE_INVALID");
    }
    const placements = byItem.get(item.id);
    if (!placements) {
      if (demand > 0) throw new OrderEditShipmentPlanError("ORDER_EDIT_SHIPMENT_COVERAGE_MISSING");
      continue;
    }

    // One exact placement may grow again after a previous commercial reduction.
    // For a split there is no authority to choose which package absorbs a
    // change. Preserve the existing allocation, or retire all rows at zero.
    let remaining = demand;
    for (const row of placements.values()) {
      const currentQuantity = row.commercial_requested_qty ?? row.qty;
      const quantity = placements.size === 1 || demand === 0 ? demand : currentQuantity;
      if (quantity > remaining) throw new OrderEditShipmentPlanError("ORDER_EDIT_SHIPMENT_SPLIT_AMBIGUOUS");
      remaining -= quantity;
      if (quantity > 0 && item.on_hold && !shipments.get(row.shipment_id)?.held) {
        throw new OrderEditShipmentPlanError("ORDER_EDIT_HELD_PARTITION_UNVERIFIED");
      }
      result.push({
        shipmentId: row.shipment_id,
        shipmentItemId: row.id,
        orderItemId: item.id,
        lineItemKey: `wms-item-${row.id}`,
        sku: item.sku ?? "",
        physicalQuantity: row.qty,
        commercialRequestedQuantity: row.commercial_requested_qty,
        currentQuantity,
        quantity,
        providerMembershipState: row.provider_membership_state,
        // Canonical dispatch consumes the full positive source quantity.
        // A zero-cap row still has a physical identity and requires retirement.
        requiresUpdate: quantity !== currentQuantity || quantity !== row.qty ||
          row.provider_membership_state === "pending_append",
      });
    }
    if (remaining !== 0) throw new OrderEditShipmentPlanError("ORDER_EDIT_SHIPMENT_SPLIT_AMBIGUOUS");
  }
  return result.sort((a, b) => a.shipmentId - b.shipmentId || a.shipmentItemId - b.shipmentItemId);
}
