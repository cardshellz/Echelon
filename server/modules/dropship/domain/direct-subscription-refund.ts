import type Stripe from "stripe";

export const DUPLICATE_REFUND_REASON = "duplicate_dropship_subscription";

type RefundLifecycleEvent = Extract<Stripe.Event, {
  type: "refund.updated" | "refund.failed" | "charge.refund.updated";
}>;

export function isDuplicateSubscriptionRefundEvent(event: Stripe.Event): event is RefundLifecycleEvent {
  return (event.type === "refund.updated" || event.type === "refund.failed" ||
    event.type === "charge.refund.updated") &&
    event.data.object.metadata?.reason === DUPLICATE_REFUND_REASON;
}
