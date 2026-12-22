import { z } from "zod";
import { dockId } from "@shared/procurement/dock-posting";
import { shipmentReceiptCreateRequestSchema, type ShipmentReceiptUnitSelection } from "@shared/procurement/shipment-receipt-plan";
import { receiptAssignmentConflict } from "@shared/procurement/receipt-close";
import { shipmentWorkListPageSchema } from "@shared/procurement/shipment-work-list";
import { workspaceCommandKey } from "@shared/procurement/workspace";
import { createPersistentFinancialIntentStore } from "./persistent-financial-intent";
import { parsePoDirectReceiveOption } from "./shipment-receipt-units";
import { shipmentOptionsSchema } from "./receiving-next-step";

const source = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("purchase"), purchaseOrderId: dockId }).strict(),
  z.object({ kind: z.literal("shipment"), shipmentId: dockId, payload: shipmentReceiptCreateRequestSchema
    .refine(value => !!value.purchaseOrderId || !!value.purchaseOrderIds) }).strict(),
]);
export type DeliverySource = z.infer<typeof source>;
const savedStart = z.object({ version: z.literal(1), userId: z.string().min(1), key: workspaceCommandKey, body: source }).strict();
const result = z.object({
  id: dockId, receiptNumber: z.string().trim().min(1), purchaseOrderId: dockId.nullable(),
  inboundShipmentId: dockId.nullable(), reusedExisting: z.boolean().optional(),
});

export class AssignedDeliveryError extends Error {
  constructor(readonly purchaseOrderId: number, readonly shipmentIds: readonly number[]) {
    super("These pieces are assigned to shipments. Open a shipment to receive them.");
  }
}

export function shipmentSource(shipmentId: number, orders: number[], selections: ShipmentReceiptUnitSelection[] = []): DeliverySource {
  return source.parse({ kind: "shipment", shipmentId, payload: {
    ...(orders.length === 1 ? { purchaseOrderId: orders[0] } : { purchaseOrderIds: [...orders].sort((a, b) => a - b) }),
    ...(selections.length ? { receiptUnitSelections: selections } : {}),
  } });
}

/** PO, shipment and receiving screens use the same source owner and replay
 * key. A session recovery is scoped to the operator and physical selection,
 * so an ambiguous response cannot silently rotate the original key. */
export async function startDelivery(request: DeliverySource, actorId: string,
  storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">, generateKey: () => string) {
  const input = source.parse(request);
  const shipmentId = input.kind === "shipment" ? input.shipmentId : null;
  const purchaseId = input.kind === "purchase" ? input.purchaseOrderId : input.payload.purchaseOrderId ?? null;
  const scope = input.kind === "purchase" ? "po:" + purchaseId :
    "shipment:" + shipmentId + ":" + (input.payload.purchaseOrderIds?.join(",") ?? purchaseId);
  const intent = createPersistentFinancialIntentStore<DeliverySource, z.infer<typeof savedStart>>({
    userId: actorId, storage, storageKey: `echelon:delivery:v1:${encodeURIComponent(actorId)}:${scope}`,
    parse: raw => savedStart.parse(raw),
    messages: {
      read: "Restore browser storage to check your saved delivery request.",
      corrupt: "The saved delivery request could not be verified. Check the original receipt.",
      unresolved: "A different request for this delivery is unresolved. Check the original receipt and selected units.",
      save: "Restore browser storage to save the request before starting a receipt.",
      clear: "The receipt was confirmed but its saved request could not be cleared. Reopen the same receipt.",
    },
  });
  const { key } = intent.acquire(input, generateKey);
  const url = input.kind === "shipment" ? `/api/inbound-shipments/${input.shipmentId}/create-receipt`
    : `/api/purchase-orders/${input.purchaseOrderId}/create-receipt`;
  const unconfirmed = "Receipt creation was not confirmed. Check for an open receipt or repeat this selection to reuse the saved request.";
  let response: Response;
  let raw: unknown;
  try {
    response = await fetch(url, {
      method: "POST", credentials: "include", redirect: "error",
      headers: { "Idempotency-Key": key, ...(input.kind === "shipment" ? { "Content-Type": "application/json" } : {}) },
      body: input.kind === "shipment" ? JSON.stringify(input.payload) : undefined,
    });
    raw = await response.json();
  } catch (cause) { throw new Error(unconfirmed, { cause }); }

  if (!response.ok) {
    const failure = z.object({ error: z.string().optional(), details: z.unknown().optional() }).safeParse(raw);
    if (!failure.success) throw new Error(unconfirmed);
    const conflict = receiptAssignmentConflict.safeParse(failure.data.details);
    if (response.status === 409 && conflict.success && conflict.data.purchaseOrderId === purchaseId) {
      intent.complete(key);
      throw new AssignedDeliveryError(conflict.data.purchaseOrderId, conflict.data.shipmentIds);
    }
    const message = failure.data.error;
    if (![400, 409, 422].includes(response.status) || !message || message.includes("Idempotency-Key")) throw new Error(unconfirmed);
    intent.complete(key);
    throw new Error(message);
  }
  const parsed = result.safeParse(raw);
  if (!parsed.success || parsed.data.inboundShipmentId !== shipmentId || parsed.data.purchaseOrderId !== purchaseId &&
    !(shipmentId && parsed.data.reusedExisting && parsed.data.purchaseOrderId === null)) throw new Error(unconfirmed);
  intent.complete(key);
  return parsed.data;
}

const purchaseOptions = z.object({
  purchaseOrderId: dockId, poNumber: z.string().trim().min(1),
  shipmentOptions: z.array(z.object({
    shipmentId: dockId, shipmentNumber: z.string().nullable(), purchaseOrderId: dockId,
    receivable: z.boolean(), action: z.string(), reason: z.string().nullable(), existingReceiptId: dockId.nullable(),
  })),
  poDirect: z.unknown().transform(parsePoDirectReceiveOption),
});
const purchaseResults = z.object({
  purchaseOrders: z.array(z.object({ id: dockId, poNumber: z.string().min(1), vendor: z.object({ name: z.string() }).nullish() })),
  total: z.number().int().nonnegative().safe(),
});
export const deliveryPageSize = 25;
async function load(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(path, { cache: "no-store", redirect: "error", signal });
  if (!response.ok) throw new Error("This delivery is unavailable. Check your access or try again.");
  return response.json();
}

export async function searchDeliveries(kind: "po" | "shipment", term: string, offset: number, signal: AbortSignal) {
  const params = new URLSearchParams({
    status: kind === "po" ? "placed,sent,acknowledged,partially_received" : "all",
    limit: String(deliveryPageSize), offset: String(offset),
  });
  if (term.trim()) params.set("search", term.trim());
  if (kind === "po") {
    const parsed = purchaseResults.safeParse(await load("/api/purchase-orders?" + params, signal));
    if (!parsed.success) throw new Error("Purchase orders could not be verified.");
    return { total: parsed.data.total, items: parsed.data.purchaseOrders.map(po => ({ id: po.id, label: po.poNumber, detail: po.vendor?.name })) };
  }
  const parsed = shipmentWorkListPageSchema.safeParse(await load("/api/inbound-shipments?" + params, signal));
  if (!parsed.success || parsed.data.offset !== offset) throw new Error("Shipments could not be verified.");
  return { total: parsed.data.total, items: parsed.data.shipments.map(shipment => ({
    id: shipment.id, label: shipment.shipmentNumber, detail: shipment.containerNumber || shipment.status.replaceAll("_", " "),
  })) };
}

export async function deliveryOptions(kind: "po" | "shipment", id: number, signal: AbortSignal) {
  dockId.parse(id);
  if (kind === "po") {
    const parsed = purchaseOptions.safeParse(await load(`/api/purchase-orders/${id}/receive-options`, signal));
    if (!parsed.success || parsed.data.purchaseOrderId !== id || parsed.data.shipmentOptions.some(item => item.purchaseOrderId !== id)) {
      throw new Error("Receiving options do not match this purchase order.");
    }
    return { kind, ...parsed.data };
  }
  const parsed = shipmentOptionsSchema.safeParse(await load(`/api/inbound-shipments/${id}/po-receive-options`, signal));
  if (!parsed.success || parsed.data.shipmentId !== id || parsed.data.purchaseOrders.some(item => item.shipmentId !== id) ||
      new Set(parsed.data.purchaseOrders.map(item => item.purchaseOrderId)).size !== parsed.data.purchaseOrders.length) {
    throw new Error("Receiving options could not be verified for this shipment. Check the linked orders.");
  }
  return { kind, ...parsed.data };
}
