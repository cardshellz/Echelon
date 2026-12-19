import { z } from "zod";

export const CANCELLATION_AUTHORIZATION_REQUIRED = "DROPSHIP_ORDER_CANCELLATION_AUTHORIZATION_REQUIRED";

const authorizationSchema = z.object({
  reason: z.enum(["payment_hold_expired", "order_intake_rejected"]),
  rejectionReason: z.string().refine(reason => reason.trim().length > 0),
});
export type CancellationAuthorization = z.infer<typeof authorizationSchema>;

const eventSchema = z.object({
  eventType: z.string(),
  actorType: z.string(),
  payload: z.object({
    externalOrderId: z.string().min(1),
    cancellationStatus: z.string(),
  }).passthrough(),
});

interface CancellationEvidence {
  externalOrderId: string;
  cancellationStatus: string;
  rejectionReason: string | null;
  priorAttempts: number;
  event: unknown;
  paymentHoldExpiresAt: Date | null;
  now: Date;
}

/**
 * A claim is permission to inspect the work. Only the decision that queued it
 * can authorize submission. Free text, legacy failures and replay events never
 * substitute for a decision. Each retry must carry the last attempt's proof.
 */
export function cancellationAuthorization(input: CancellationEvidence): CancellationAuthorization | null {
  if (!Number.isSafeInteger(input.priorAttempts) || input.priorAttempts < 0) return null;
  const event = eventSchema.safeParse(input.event);
  if (!event.success) return null;
  const { eventType, actorType, payload } = event.data;
  if (payload.externalOrderId !== input.externalOrderId || payload.cancellationStatus !== input.cancellationStatus) return null;
  if (!input.rejectionReason?.trim()) return null;

  const expired = input.paymentHoldExpiresAt instanceof Date && input.paymentHoldExpiresAt <= input.now;
  if (input.cancellationStatus === "marketplace_cancellation_retrying") {
    const scheduled = eventType === "order_marketplace_cancellation_retry_scheduled" && actorType === "job";
    const requested = eventType === "order_marketplace_cancellation_retry_requested" && (actorType === "admin" || actorType === "system");
    if (scheduled && (payload.safeToResubmit !== true || payload.externalCancellationId !== null)) return null;
    if ((!scheduled && !requested) || input.priorAttempts < 1 || payload.attemptCount !== input.priorAttempts) return null;
    const proof = authorizationSchema.safeParse(payload.authorization);
    if (!proof.success || proof.data.rejectionReason !== input.rejectionReason) return null;
    return proof.data.reason === "payment_hold_expired" && !expired ? null : proof.data;
  }

  if (input.priorAttempts !== 0) return null;
  if (input.cancellationStatus === "payment_hold_expired" && eventType === "order_payment_hold_expired"
    && actorType === "job" && payload.reason === input.rejectionReason
    && expired && payload.paymentHoldExpiresAt === input.paymentHoldExpiresAt?.toISOString()) {
    return { reason: "payment_hold_expired", rejectionReason: input.rejectionReason };
  }
  if (input.cancellationStatus !== "order_intake_rejected") return null;
  const vendorRejected = eventType === "order_vendor_rejected" && actorType === "vendor"
    && payload.rejectionReason === input.rejectionReason;
  const suspended = eventType === "order_payment_hold_rejected_on_suspension" && actorType === "admin"
    && payload.reason === input.rejectionReason;
  const admissionRejected = eventType === "order_intake_rejected" && actorType === "system"
    && (payload.rejectionBasis === "vendor_status" || payload.rejectionBasis === "entitlement")
    && payload.rejectionReason === input.rejectionReason;
  return vendorRejected || suspended || admissionRejected
    ? { reason: "order_intake_rejected", rejectionReason: input.rejectionReason }
    : null;
}

export function manualRetryAuthorization(input: {
  failure: Record<string, unknown> | null;
  externalOrderId: string;
  attemptCount: number;
}): CancellationAuthorization | null {
  const { failure } = input;
  if (!Number.isSafeInteger(input.attemptCount)) return null;
  if (!failure || failure.externalOrderId !== input.externalOrderId || input.attemptCount < 1
    || failure.attemptCount !== input.attemptCount || failure.externalCancellationId !== null
    || failure.cancellationStatus !== "marketplace_cancellation_failed"
    || failure.safeToResubmit !== true || typeof failure.errorCode !== "string"
    || !canResubmitCancellationFailure(failure.errorCode, failure.httpStatus)) return null;
  const proof = authorizationSchema.safeParse(failure.authorization);
  return proof.success ? proof.data : null;
}

// Only definite refusals or validation failures before sending are safe to retry.
// Token, connection and unknown failures need a fresh assessment.
export function canResubmitCancellationFailure(errorCode: string, httpStatus: unknown): boolean {
  if (errorCode === "DROPSHIP_EBAY_ORDER_CANCELLATION_CONFIG_REQUIRED"
    || errorCode === "DROPSHIP_EBAY_ORDER_CANCELLATION_PAID_DATE_REQUIRED") return true;
  return httpStatus === 429 && (errorCode === "DROPSHIP_EBAY_ORDER_CANCELLATION_HTTP_ERROR"
    || errorCode === "DROPSHIP_SHOPIFY_ORDER_CANCELLATION_HTTP_ERROR");
}
