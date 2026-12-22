import { z } from "zod";
import { paymentApplicationInputSchema, paymentCalendarDateSchema } from "./ap-payment-contract";

const approvedOrderStatuses = ["approved", "placed", "sent", "acknowledged", "partially_received", "received"];

/** Closing or cancelling physical work leaves AP responsible for outstanding
 * liabilities. AP must independently verify the bill's approval and balance. */
export function canPayPoBill(status: string): boolean {
  return approvedOrderStatuses.includes(status) || status === "closed" || status === "cancelled";
}

/** Approval is a PO decision. Physical progress alone cannot authorize cash. */
export function canRecordPoAdvance(status: string, physicalStatus?: string | null): boolean {
  return approvedOrderStatuses.includes(status) && physicalStatus !== "cancelled" && physicalStatus !== "short_closed";
}

export const PO_DEPOSIT_PRESET_PERCENTS = [30, 50, 70, 100] as const;
export type PoDepositPresetPercent = (typeof PO_DEPOSIT_PRESET_PERCENTS)[number];

export const poDepositPaymentMethodSchema = z.enum([
  "wire",
  "ach",
  "check",
  "credit_card",
  "other",
]);
export type PoDepositPaymentMethod = z.infer<typeof poDepositPaymentMethodSchema>;

export const recordPoDepositRequestSchema = z
  .object({
    expectedVendorId: z.number().int().positive().max(2_147_483_647).optional(),
    amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    depositPercent: z.number().int().min(1).max(100).nullable().optional(),
    paymentDate: paymentCalendarDateSchema,
    paymentMethod: poDepositPaymentMethodSchema.default("wire"),
    referenceNumber: z.string().trim().max(100).nullable().optional(),
    bankAccountLabel: z.string().trim().max(100).nullable().optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
    // Accepted for compatibility only. Recording cash never implies bill approval or application.
    settleAgainstPo: z.boolean().optional(),
  })
  .strict();
export type RecordPoDepositRequest = z.infer<typeof recordPoDepositRequestSchema>;

/** The nested legacy URL must continue parsing historic recovery requests. */
export const recordPoAdvanceRequestSchema = recordPoDepositRequestSchema.omit({ settleAgainstPo: true }).extend({
  purchaseOrderId: z.number().int().positive().max(2_147_483_647),
  expectedVendorId: recordPoDepositRequestSchema.shape.expectedVendorId.unwrap(),
  referenceNumber: z.string().trim().min(1).max(100),
}).strict();

export const applyPoDepositAllocationSchema = z
  .object({
    vendorInvoiceId: z.number().int().positive().max(2_147_483_647),
    appliedAmountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export const applyPoDepositRequestSchema = z
  .object({
    expectedVersion: z.string().min(1),
    allocations: z.array(applyPoDepositAllocationSchema).min(1),
    reason: z
      .string()
      .trim()
      .min(3)
      .max(2000)
      .default("Apply recorded PO deposit to vendor bill"),
  })
  .strict()
  .pipe(paymentApplicationInputSchema);
export type ApplyPoDepositRequest = z.infer<typeof applyPoDepositRequestSchema>;

export const poDepositItemSchema = z
  .object({
    id: z.number().int().positive(),
    purchaseOrderId: z.number().int().positive(),
    apPaymentId: z.number().int().positive(),
    paymentNumber: z.string(),
    vendorId: z.number().int().positive(),
    currency: z.string(),
    paymentDate: z.string(),
    paymentCalendarDate: z.string().nullable(),
    paymentMethod: z.string(),
    referenceNumber: z.string().nullable(),
    bankAccountLabel: z.string().nullable(),
    status: z.string(),
    totalAmountCents: z.number().int().nonnegative(),
    depositPercent: z.number().int().min(1).max(100).nullable(),
    notes: z.string().nullable(),
    createdBy: z.string().nullable(),
    createdAt: z.string(),
    balanceState: z.enum(["available", "fully_applied", "voided", "review_required"]),
    appliedAmountCents: z.number().int().nonnegative().nullable(),
    unappliedAmountCents: z.number().int().nonnegative().nullable(),
    balanceVersion: z.string(),
  })
  .strict();
export type PoDepositItem = z.infer<typeof poDepositItemSchema>;

export const poDepositsResponseSchema = z
  .object({
    purchaseOrderId: z.number().int().positive(),
    currency: z.string(),
    poTotalCents: z.number().int().nonnegative(),
    totalDepositCents: z.number().int().nonnegative(),
    appliedDepositCents: z.number().int().nonnegative(),
    unappliedDepositCents: z.number().int().nonnegative(),
    deposits: z.array(poDepositItemSchema),
  })
  .strict();
export type PoDepositsResponse = z.infer<typeof poDepositsResponseSchema>;

/**
 * Exact half-up integer cent calculation for percentage deposits (e.g. 30%, 50%, 70%, 100%).
 */
export function computeDepositAmountFromPercent(totalCents: number, percent: number): number {
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0) return 0;
  if (!Number.isSafeInteger(percent) || percent <= 0) return 0;
  if (percent >= 100) return totalCents;
  const rounded = (BigInt(totalCents) * BigInt(percent) + BigInt(50)) / BigInt(100);
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("Computed deposit amount exceeds safe integer cents");
  }
  return Number(rounded);
}

/**
 * Exact remaining PO balance after existing non-voided deposits and direct invoice payments,
 * preventing 1-cent split rounding drift on 30% / 70% schedules.
 */
export function computeRemainingPoDepositBalanceCents(
  poTotalCents: number,
  committedCashCents: number,
): number {
  if (!Number.isSafeInteger(poTotalCents) || poTotalCents <= 0) return 0;
  const committed = Number.isSafeInteger(committedCashCents) && committedCashCents > 0 ? committedCashCents : 0;
  return Math.max(0, poTotalCents - committed);
}
