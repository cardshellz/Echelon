import { OrderEditError } from "../domain/order-edit-error";
import { matchesOrderEditQuote, unchangedOrderEditRefundPayments } from "./order-edit-evidence";
import type { OrderEditQuote, OrderEditSnapshot } from "./order-edit-provider";
import type { OrderEditRecord } from "./order-edit-store";

export function isSubmittedShipmentReview(
  record: OrderEditRecord,
): record is OrderEditRecord & { quote: OrderEditQuote; commitStartedAt: string } {
  return record.kind !== "cancel_order" &&
    record.status === "review_required" &&
    record.error?.code === "ORDER_EDIT_SHIPMENT_NOT_EDITABLE" &&
    record.commitStartedAt !== null && record.commitKey !== null &&
    record.quote !== null && record.recoveryStartedAt === null;
}

/** A failed ordinary push can never authorize a new financial command. The
 * fresh order must independently prove the approved contents and settlement. */
export function assertSettledShipmentReview(
  record: OrderEditRecord,
  snapshot: OrderEditSnapshot,
  observedRefundId: string | undefined,
): void {
  if (!isSubmittedShipmentReview(record) ||
      record.connectionId !== snapshot.connectionId ||
      record.baseline.channelId !== snapshot.channelId ||
      record.baseline.orderId !== snapshot.orderId ||
      record.baseline.currency !== snapshot.currency ||
      record.quote.operationId !== record.id ||
      record.quote.baselineFingerprint !== record.baseline.fingerprint ||
      record.quote.baseline.fingerprint !== record.baseline.fingerprint ||
      record.quote.deltaCents !== snapshot.totalCents - record.baseline.totalCents ||
      !matchesOrderEditQuote(snapshot, record.quote) ||
      !snapshot.fullyPaid || snapshot.netPaidCents !== snapshot.totalCents ||
      snapshot.outstandingCents !== 0 || snapshot.capturableCents !== 0 ||
      !snapshot.lines.some(line => line.quantity > 0) ||
      snapshot.lines.some(line => line.quantity !== line.unfulfilledQuantity || (line.quantity > 0 && line.unsupported)) ||
      [...snapshot.transactions, ...snapshot.refunds.flatMap(refund => refund.transactions)]
        .some(transaction => !["SUCCESS", "FAILURE", "ERROR"].includes(transaction.status))) {
    throw new OrderEditError("ORDER_EDIT_PAYMENT_UNVERIFIED",
      "The approved edit must be fully settled and unfulfilled before shipment review can resume.");
  }
  const intent = record.refundIntent;
  const due = record.baseline.netPaidCents - snapshot.totalCents;
  const verified = intent && observedRefundId
    ? snapshot.refunds.find(refund => refund.id === observedRefundId && refund.note === intent.note)
    : undefined;
  const otherRefunds = snapshot.refunds.filter(refund => refund !== verified);
  if ((due > 0
      ? !intent || !record.refundStartedAt || !verified || verified.amountCents !== due ||
        intent.operationId !== record.id || intent.connectionId !== record.connectionId ||
        intent.orderId !== snapshot.orderId || intent.channelId !== snapshot.channelId ||
        intent.currency !== snapshot.currency || intent.amountCents !== -record.quote.deltaCents ||
        intent.contentFingerprint !== snapshot.contentFingerprint || intent.amountCents !== due
      : intent !== null || record.refundStartedAt !== null || observedRefundId !== undefined) ||
      !unchangedOrderEditRefundPayments(otherRefunds, record.baseline.refunds)) {
    throw new OrderEditError("ORDER_EDIT_REFUND_UNVERIFIED",
      "The saved refund and current Shopify order do not reconcile. The shipment remains held.");
  }
}
