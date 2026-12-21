import { z } from "zod";
import { CentsSchema, CurrencyCodeSchema, PositiveCentsSchema } from "../validation/currency";

// A checkout id identifies an attempt. It is never proof that the requester
// owns it, or that any money was received.
export const walletCheckoutIdSchema = z.string().max(255).regex(/^cs_[A-Za-z0-9_]+$/);
export const walletDepositAttemptSchema = z.object({
  providerSessionId: walletCheckoutIdSchema,
  rail: z.enum(["stripe_card", "stripe_ach"]),
  amountCents: PositiveCentsSchema,
  cardFeeCents: CentsSchema,
  chargedCents: PositiveCentsSchema,
  currency: CurrencyCodeSchema,
}).strict().refine((attempt) =>
  attempt.amountCents + attempt.cardFeeCents === attempt.chargedCents
  && (attempt.rail === "stripe_card" || attempt.cardFeeCents === 0),
"The deposit, processing fee and charge must reconcile.");

export const walletDepositStatusSchema = z.object({
  attempt: walletDepositAttemptSchema,
  status: z.enum(["pending", "processing", "settled", "cancelled", "failed", "reversed"]),
}).strict();

export type WalletDepositAttempt = z.infer<typeof walletDepositAttemptSchema>;
export type WalletDepositStatus = z.infer<typeof walletDepositStatusSchema>;
