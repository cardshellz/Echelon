import { z } from "zod";

const orderTime = z.string().datetime({ offset: true });

function inRecoveryWindow(value: unknown, recoveredAt: Date, receivedAt: Date): boolean {
  const timestamp = orderTime.safeParse(value);
  if (!timestamp.success) return false;
  const orderedAt = Date.parse(timestamp.data);
  return orderedAt > recoveredAt.getTime() && orderedAt <= receivedAt.getTime();
}

// Delivery time is not sale time. A delayed import can arrive after the
// seller reconnects or finishes onboarding, even on a healthy store.
export function requiresOrderRecoveryReview(input: {
  vendorStatus: string;
  lastRecoveryAt: Date | null;
  orderedAt: string | null | undefined;
  shopifyCreatedAt?: unknown;
  receivedAt: Date;
}): boolean {
  if (input.vendorStatus === "onboarding") return true;
  // Legacy stores have no recovery boundary. Preserve normal intake there.
  if (input.lastRecoveryAt === null) return false;
  if (!inRecoveryWindow(input.orderedAt, input.lastRecoveryAt, input.receivedAt)) return true;
  // Shopify normalizes processed_at first. Processing after recovery cannot
  // establish eligibility when the order was created before recovery.
  return input.shopifyCreatedAt !== undefined
    && !inRecoveryWindow(input.shopifyCreatedAt, input.lastRecoveryAt, input.receivedAt);
}
