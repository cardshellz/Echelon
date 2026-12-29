import { z } from "zod";
import { holdId, holdResultSchema, type HoldRecord } from "@shared/types/warehouse-holds";
import {
  holdStateSchema,
  legacyHold,
  summarizeHold,
  lineEligible,
  blockedReason,
  versionOf,
} from "./warehouse-holds";

const iso = z.coerce
  .date()
  .transform((d) => d.toISOString())
  .nullable();
export const orderSchema = z.object({
  id: holdId,
  number: z.string(),
  status: z.string(),
  edit: z.string().nullable(),
  held: z.boolean(),
  placed: iso,
  cancelled: z.boolean(),
  exception: z.string().nullable(),
  exceptionAt: iso,
  priority: z.number().int(),
  sla: iso,
  ordered: iso,
  assigned: z.string().nullable(),
  groupId: holdId.nullable(),
});
export const itemSchema = z.object({
  id: holdId,
  sku: z.string(),
  quantity: z.number().int().nonnegative(),
  status: z.string(),
  held: z.boolean(),
  reason: z.string().nullable(),
  picked: z.number().int().nonnegative(),
  fulfilled: z.number().int().nonnegative(),
});
export const shipmentSchema = z.object({
  id: holdId,
  orderId: holdId,
  status: z.string(),
  source: z.string(),
  held: z.boolean(),
  review: z.boolean(),
  reason: z.string().nullable(),
  at: iso,
  ref: z.string().nullable(),
  shared: z.boolean(),
  contents: z.array(
    z.object({
      id: holdId,
      lineId: holdId.nullable(),
      replacementFor: holdId.nullable(),
      quantity: z.number().int(),
      requested: z.number().int().nullable(),
      purpose: z.string(),
      membership: z.string(),
    }),
  ),
});
export const eventSchema = z.object({
  id: holdId,
  itemId: holdId.nullable(),
  by: z.string().nullable(),
  reason: z.string().nullable(),
  at: iso,
  action: z.string(),
  metadata: z.unknown(),
});
export const auditSchema = z.object({
  workflow: z.literal("warehouse_hold_v1"),
  fingerprint: z.string(),
  result: holdResultSchema,
  after: holdStateSchema.nullable(),
  jobs: z.array(holdId),
});
type OrderRow = z.infer<typeof orderSchema>;
type Item = z.infer<typeof itemSchema>;
type Shipment = z.infer<typeof shipmentSchema>;
type Event = z.infer<typeof eventSchema>;
export type Evidence = { order: OrderRow; items: Item[]; shipments: Shipment[]; events: Event[] };

export function matchesWholeLine(shipment: Shipment, item: Pick<Item, "id" | "quantity">): boolean {
  const contents = shipment.contents.filter((c) => c.lineId === item.id || c.replacementFor === item.id);
  return (
    contents.length > 0 &&
    contents.every(
      (c) =>
        c.lineId === item.id &&
        c.replacementFor === null &&
        c.purpose === "customer_fulfillment" &&
        c.membership === "authoritative" &&
        c.quantity > 0 &&
        (c.requested === null || c.requested === c.quantity),
    ) &&
    contents.reduce((sum, c) => sum + c.quantity, 0) === item.quantity
  );
}

function syncStatus(ids: number[], jobs: Map<number, string>, fallback: HoldRecord["sync"]): HoldRecord["sync"] {
  if (!ids.length) return fallback;
  const statuses = ids.map((id) => jobs.get(id));
  if (statuses.includes("dead")) return "failed";
  if (statuses.includes("pending")) return "queued";
  return statuses.every((s) => s === "success") ? "processed" : "unknown";
}

export function describeEvidence(data: Evidence, jobs: Map<number, string>, now: Date, queueOnly = false) {
  const { order, shipments, events } = data;
  const holds: HoldRecord[] = [];
  const orderRef = { orderId: order.id, orderNumber: order.number };
  function system(reason: string, at: string | null, line?: Item) {
    holds.push({
      ...orderRef,
      itemId: line?.id ?? null,
      sku: line?.sku ?? null,
      kind: "system",
      reason,
      note: null,
      owner: null,
      placedAt: at,
      placedBy: null,
      reviewAt: null,
      overdue: false,
      lastDecision: null,
      sync: "unknown",
    });
  }
  function manual(line?: Item, shipment?: Shipment) {
    const itemId = line?.id ?? null;
    const event = events.find((e) => e.itemId === itemId);
    const audit = auditSchema.safeParse(event?.metadata);
    const placed = line ? (shipment?.at ?? null) : order.placed;
    const tracked =
      audit.success && audit.data.after && (!placed || placed === audit.data.after.placedAt) ? audit.data : null;
    const legacyEvent = event?.action === (line ? "line_item_held" : "order_held") ? event : undefined;
    const state =
      tracked?.after ??
      legacyHold(
        line?.reason ?? legacyEvent?.reason ?? null,
        legacyEvent?.by ?? null,
        placed ?? legacyEvent?.at ?? null,
      );
    const sync = tracked ? syncStatus(tracked.jobs, jobs, tracked.result.sync) : "unknown";
    holds.push({ ...orderRef, itemId, sku: line?.sku ?? null, ...summarizeHold(state, now), sync });
  }
  // A saved release is not proof that shipping resumed. Keep unfinished work
  // visible even after the manual flag is gone, without offering a second release.
  for (const event of events) {
    const audit = auditSchema.safeParse(event.metadata);
    if (!audit.success || audit.data.after || !audit.data.jobs.length) continue;
    const sync = syncStatus(audit.data.jobs, jobs, "none");
    if (sync === "processed") continue;
    holds.push({
      ...orderRef,
      itemId: event.itemId,
      sku: null,
      kind: "system",
      sync,
      reason: "Release saved · shipping " + (sync === "queued" ? "pending" : "needs review"),
      note: null,
      owner: "management",
      placedBy: event.by,
      placedAt: event.at,
      reviewAt: null,
      overdue: sync !== "queued",
      lastDecision: null,
    });
  }
  if (order.edit) system("Order edit in progress", null);
  if (order.status === "exception") system(order.exception || "Picking exception", order.exceptionAt);
  if (order.status === "on_hold") system("Legacy warehouse status — review required", order.placed);
  if (order.held) {
    if (order.placed) manual();
    else system("System hold — missing manual ownership", null);
  }
  const items = data.items.map((item) => {
    const packages = shipments.filter((s) =>
      s.contents.some((c) => c.lineId === item.id || c.replacementFor === item.id),
    );
    if (item.held) {
      const held = packages.find((s) => s.held && s.source === "line_item_hold");
      if (item.reason?.startsWith("recipe_build_required:")) system("Recipe build required", null, item);
      else if (
        held ||
        (item.reason &&
          events.some(
            (e) => e.itemId === item.id && auditSchema.safeParse(e.metadata).data?.after?.reason === item.reason,
          ))
      )
        manual(item, held);
      else system("Legacy hold — review required. Line ownership unknown.", null, item);
    }
    return {
      id: item.id,
      sku: item.sku,
      quantity: item.quantity,
      eligible: lineEligible({
        ...item,
        packageCount: packages.length,
        protectedPackage:
          order.status === "exception" ||
          packages.some(
            (s) =>
              s.held ||
              s.review ||
              (s.status === "planned" && !!s.ref) ||
              (s.status === "queued" && !s.ref) ||
              !["planned", "queued"].includes(s.status) ||
              !matchesWholeLine(s, item),
          ),
      }),
    };
  });
  for (const s of shipments) {
    if (
      (s.held || s.review) &&
      !(
        s.held &&
        !s.review &&
        s.source === "line_item_hold" &&
        data.items.some((i) => i.held && s.contents.some((c) => c.lineId === i.id))
      )
    ) {
      system("Shipment " + s.id + " · " + (s.reason || "Shipping review required"), s.at);
    }
  }
  return {
    ...orderRef,
    version: queueOnly ? "" : versionOf(data),
    blocked: blockedReason({ ...order, sharedPackage: shipments.some((s) => s.shared) }),
    wholeHeld: order.held,
    items,
    holds,
  };
}
