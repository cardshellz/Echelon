import type { WalletDepositAttempt, WalletDepositStatus } from "../../../../shared/dropship/wallet-deposit";
import { DropshipError } from "./errors";

export interface WalletCheckout {
  attempt: WalletDepositAttempt;
  vendorId: number;
  providerPaymentIntentId: string | null;
  status: "open" | "complete" | "expired";
  intentCancelled: boolean;
  paid: boolean;
}

export interface WalletDepositCredit {
  referenceId: string;
  status: "pending" | "settled" | "failed" | "voided";
  amountCents: number;
  currency: string;
  rail: unknown;
  cardFeeCents: unknown;
  chargedCents: unknown;
  reversedAfterFailure: boolean;
  disputes: ReadonlyArray<{ reinstated: boolean }>;
}

/** The checkout identifies one intent. Only its posted wallet credit can confirm a deposit. */
export function resolveWalletDeposit(checkout: WalletCheckout, credit: WalletDepositCredit | null): WalletDepositStatus {
  const { attempt } = checkout;
  if (!credit) {
    // A paid session can precede the webhook. A cancel URL can also be
    // visited while the checkout is still payable in another tab.
    const cancelled = (checkout.status === "expired" || checkout.intentCancelled) && !checkout.paid;
    return { attempt, status: cancelled ? "cancelled" : "pending" };
  }
  if (credit.referenceId !== checkout.providerPaymentIntentId
    || credit.amountCents !== attempt.amountCents || credit.currency !== attempt.currency
    || credit.rail !== attempt.rail || credit.cardFeeCents !== attempt.cardFeeCents
    || credit.chargedCents !== attempt.chargedCents) {
    throw new DropshipError("DROPSHIP_DEPOSIT_INCONSISTENT", "The wallet credit does not match this checkout.");
  }
  if (credit.reversedAfterFailure || credit.disputes.some((dispute) => !dispute.reinstated)) {
    return { attempt, status: "reversed" };
  }
  if (credit.status === "failed" || credit.status === "voided") return { attempt, status: "failed" };
  if (credit.status === "pending") return { attempt, status: "processing" };
  return {
    attempt,
    status: credit.status === "settled" && checkout.status === "complete" && checkout.paid && !checkout.intentCancelled
      ? "settled" : "pending",
  };
}
