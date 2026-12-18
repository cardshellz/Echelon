import { readIntegerCents, sumCents } from "@shared/money-read";
import { DropshipError } from "./errors";
import type { MarketplaceCancelRefundPlan } from "./marketplace-order-cancel";

export interface OrderCreditEvidence {
  intakeId: number;
  paid: MarketplaceCancelRefundPlan;
  priorCashCents: number;
  priorRewardsCents: number;
  priorShippingCents: number;
  priorGrossCents: number;
  stopped: boolean;
  economics: {
    totalDebitCents: number;
    wholesaleCents: number;
    shippingCents: number;
  } | null;
}

export interface ReturnCreditRequest {
  creditCents: number;
  shippingCents: number;
  allowRewards: boolean;
}

export interface ReturnCreditSplit {
  cashCents: number;
  rewardsCents: number;
  rewardsSpentLedgerEntryId: number | null;
}

// Use the inspection policy for both carrier workflows. Partial credits
// round down to cents. The existing fault matrix permits shipping-only credits.
export function allocateOriginalShipping(productCents: number, wholesaleCents: number, shippingCents: number): number {
  const product = readIntegerCents(productCents, "accepted product");
  const wholesale = readIntegerCents(wholesaleCents, "wholesale subtotal");
  const shipping = readIntegerCents(shippingCents, "original shipping");
  if (product === 0 || wholesale === 0) return shipping;
  return Number((BigInt(shipping) * BigInt(Math.min(product, wholesale))) / BigInt(wholesale));
}

export function creditConflict(intakeId: number | null, message: string, facts: Record<string, unknown> = {}): DropshipError {
  return new DropshipError("DROPSHIP_RETURN_CREDIT_EXCEEDS_ORDER_DEBIT", message, {
    intakeId, ...facts, classification: "permanent", retryable: false,
  });
}

// Only cancellation can reverse an advance fee. A return's own fees are
// separate charges and never replenish the gross entitlement.
export function remainingOrderCredit(evidence: OrderCreditEvidence): MarketplaceCancelRefundPlan {
  const { intakeId, paid, economics } = evidence;
  const paidCents = sumCents([paid.orderDebitRefundCents, paid.rewardsCents], "order principal");
  const priorCents = sumCents([evidence.priorCashCents, evidence.priorRewardsCents], "prior credits");
  if (paidCents === 0 || (economics && economics.totalDebitCents !== paidCents)) {
    throw creditConflict(intakeId, "The settled wallet debit is missing or disagrees with the order snapshot.", {
      paidCents, totalDebitCents: economics?.totalDebitCents,
    });
  }
  if (priorCents !== evidence.priorGrossCents ||
      evidence.priorCashCents > paid.orderDebitRefundCents || evidence.priorRewardsCents > paid.rewardsCents) {
    throw creditConflict(intakeId, "Prior settlements and wallet credits do not reconcile to the original payment.", {
      priorCents, priorGrossCents: evidence.priorGrossCents, paidCents,
    });
  }
  const orderDebitRefundCents = paid.orderDebitRefundCents - evidence.priorCashCents;
  return {
    cashCents: sumCents([orderDebitRefundCents, paid.advanceFeeRefundCents], "remaining cash and fee"),
    orderDebitRefundCents,
    advanceFeeRefundCents: paid.advanceFeeRefundCents,
    rewardsCents: paid.rewardsCents - evidence.priorRewardsCents,
  };
}

export function planOrderReturnCredit(evidence: OrderCreditEvidence, request: ReturnCreditRequest): {
  cashCents: number;
  rewardsCents: number;
} {
  const { intakeId, economics } = evidence;
  if (evidence.stopped || !economics) {
    throw creditConflict(intakeId, "A stopped order or an order without pricing evidence cannot receive return credit.");
  }
  const remaining = remainingOrderCredit(evidence);
  const requested = readIntegerCents(request.creditCents, "return credit");
  const shipping = readIntegerCents(request.shippingCents, "return shipping credit");
  const maxOrderCreditCents = sumCents([economics.wholesaleCents, economics.shippingCents], "returnable order value");
  const cashCents = Math.min(requested, remaining.orderDebitRefundCents);
  const rewardsCents = requested - cashCents;
  if (shipping > requested || shipping > economics.shippingCents - evidence.priorShippingCents ||
      requested > maxOrderCreditCents - evidence.priorGrossCents ||
      rewardsCents > remaining.rewardsCents || (rewardsCents > 0 && !request.allowRewards)) {
    throw creditConflict(intakeId, "Return exceeds available order, shipping or payment-source credit.", {
      requestedCreditCents: requested, requestedShippingCreditCents: shipping, maxOrderCreditCents,
      alreadyCreditedTotalCents: evidence.priorGrossCents, alreadyCreditedShippingCents: evidence.priorShippingCents,
      remainingCashCents: remaining.orderDebitRefundCents, remainingRewardsCents: remaining.rewardsCents,
    });
  }
  return { cashCents, rewardsCents };
}
