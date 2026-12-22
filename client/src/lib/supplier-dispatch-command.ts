import { z } from "zod";
import {
  supplierDispatchCommand, supplierDispatchHistory, supplierDispatchReceipt, supplierDispatchReview, supplierDispatchedCopy,
  type SupplierDispatchCommand, type SupplierDispatchEntry,
} from "@shared/procurement/po-dispatch";

export type DispatchMode = "email" | "external" | "history" | "skip_sending";
export const dispatchLabels = {
  queued: "Queued", sent: "Sent", delivered: "Delivery confirmed", failed: "Failed", unknown: "Provider outcome uncertain",
} as const;
export const dispatchUrl = (poId: number) => `/api/purchase-orders/${poId}/dispatches`;

// A failed email may still be held for review. Only the server can authorize
// placement, and this preliminary history check can only hide an unsafe choice.
export function canReviewSkip(history: z.infer<typeof supplierDispatchHistory>): boolean {
  return !history.sendingSkipped && history.entries.every(item =>
    item.channel === "email" && item.state === "failed" && !item.sentAt && !item.deliveredAt);
}

async function read(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Dispatch information unavailable.");
  return response.json();
}

export async function readDispatchHistory(poId: number, signal: AbortSignal) {
  const value = supplierDispatchHistory.safeParse(await read(dispatchUrl(poId) + "/history", signal));
  if (!value.success || value.data.purchaseOrderId !== poId) throw new Error("Dispatch history could not be verified.");
  return value.data;
}
export async function readDispatchReview(poId: number, signal: AbortSignal) {
  const value = supplierDispatchReview.safeParse(await read(dispatchUrl(poId), signal));
  if (!value.success || value.data.purchaseOrderId !== poId) throw new Error("Dispatch review could not be verified.");
  return value.data;
}
export async function readDispatchCopy(poId: number, item: SupplierDispatchEntry, signal: AbortSignal) {
  const value = supplierDispatchedCopy.safeParse(await read(`${dispatchUrl(poId)}/${item.channel}/${item.id}/document`, signal));
  if (!value.success || value.data.revision !== item.sourceRevision) throw new Error("Saved supplier copy unavailable.");
  return value.data;
}

export type DispatchRequest = { poId: number; key: string; command: SupplierDispatchCommand };
const resultSchema = z.object({ receipt: supplierDispatchReceipt, replayed: z.boolean() }).strict();
export class DispatchRejected extends Error {}

export async function executeDispatch({ poId, key, command }: DispatchRequest) {
  const response = await fetch(dispatchUrl(poId), {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify(supplierDispatchCommand.parse(command)),
  });
  const payload: unknown = await response.json().catch(() => null);
  const rejection = z.object({ error: z.string().min(1) }).safeParse(payload);
  if ([400, 401, 403, 404, 409, 422].includes(response.status) && rejection.success) {
    throw new DispatchRejected(rejection.data.error);
  }
  const result = resultSchema.safeParse(payload);
  const receipt = result.success ? result.data.receipt : null;
  if (response.status !== (command.kind === "email" ? 202 : 200)
    || !receipt || receipt.commandKey !== key || receipt.kind !== command.kind || receipt.purchaseOrderId !== poId
    || ("documentId" in command && receipt.documentId !== command.documentId)
    || (command.kind === "approve_copy" && !receipt.documentId)
    || (command.kind === "email" && !receipt.emailId)
    || ("dispatchId" in command && command.channel === "email" && receipt.emailId !== command.dispatchId)) {
    throw new Error("Dispatch result could not be verified. Check history or retry the same request.");
  }
  return receipt;
}
