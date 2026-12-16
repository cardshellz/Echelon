import { z } from "zod";
import { poAmendmentIdSchema as id } from "@shared/procurement/po-quantity-amendment";

const timestamp = z.string().datetime({ offset: true });
const orderVersion = z.object({ id, updatedAt: timestamp });
const cancelled = orderVersion.extend({ status: z.literal("cancelled") });
const failure = z.object({
  error: z.string().min(1),
  details: z.object({ code: z.string(), documentId: id.nullish() }).nullish(),
});
const nextStep = new Map<string, string>([
  ["PO_CANCEL_RECEIVING_PENDING", "Finish the open receiving work first. If goods were posted, review Close Short."],
  ["PO_CANCEL_FULFILLED", "Use Close Short for undelivered pieces. Use a supplier return for goods going back."],
  ["PO_CANCEL_SHIPMENT_PENDING", "Review the active inbound shipment with Shipping."],
  ["PO_CANCEL_INVOICE_PENDING", "Review the supplier invoice in Accounts Payable."],
  ["PO_CANCEL_PAYMENT_PENDING", "Review the payment or advance in Accounts Payable."],
  ["PO_CANCEL_STALE", "Go back and review the updated purchase order before trying again."],
  ["PO_DRAFT_EDIT_STALE", "Go back and review the updated purchase order before trying again."],
]);
const uncertain = "The cancellation result could not be confirmed. Check the latest order status before trying again.";
export const staleCancellation = "The order or your access changed. Go back and review the current purchase order.";

export function cancellationReview(order: unknown, purchaseOrderId: number | null, actor: string | undefined) {
  const source = orderVersion.safeParse(order);
  return source.success && source.data.id === purchaseOrderId && actor
    ? { purchaseOrderId, expectedUpdatedAt: source.data.updatedAt, actor }
    : null;
}

export type CancellationReview = NonNullable<ReturnType<typeof cancellationReview>>;
export function sameCancellation(review: CancellationReview | null, current: CancellationReview | null) {
  return !!review && !!current && review.purchaseOrderId === current.purchaseOrderId &&
    review.actor === current.actor && review.expectedUpdatedAt === current.expectedUpdatedAt;
}

export async function cancelReviewedOrder(review: CancellationReview, reason: string) {
  const { purchaseOrderId, expectedUpdatedAt } = review;
  if (!reason.trim()) throw new Error("Give a reason for cancelling the order.");
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(`/api/purchase-orders/${purchaseOrderId}/cancel`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      credentials: "include", redirect: "error",
      body: JSON.stringify({ reason: reason.trim(), expectedUpdatedAt }),
    });
    body = await response.json();
  } catch {
    throw new Error(uncertain);
  }
  if (!response.ok) {
    const rejected = failure.safeParse(body);
    if (!rejected.success || response.status >= 500) throw new Error(uncertain);
    const { error, details } = rejected.data;
    const guidance = details && nextStep.get(details.code);
    const reference = details?.documentId ? ` Document #${details.documentId}.` : "";
    throw new Error(guidance ? `${error} ${guidance}${reference}` : error);
  }
  const receipt = cancelled.safeParse(body);
  if (!receipt.success || receipt.data.id !== purchaseOrderId) throw new Error(uncertain);
  return receipt.data;
}
