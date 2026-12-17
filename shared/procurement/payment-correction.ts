import { z } from "zod";
import { paymentCalendarDateSchema, paymentDateSourceSchema } from "./ap-payment-contract";

const id = z.number().int().positive().max(2_147_483_647);
const amount = z.number().int().positive().safe();
export const PAYMENT_CORRECTION_METHODS = ["ach", "wire", "check", "credit_card", "other"] as const;

export const paymentCaptureSchema = z.object({
  paymentDate: paymentCalendarDateSchema,
  paymentMethod: z.enum(PAYMENT_CORRECTION_METHODS),
  referenceNumber: z.string().trim().min(1).max(100).regex(/^[^\u0000-\u001f\u007f]+$/),
  totalAmountCents: amount,
}).strict();

/** The first capture replaces the selected record. The optional second
 * capture records separate external evidence. An empty plan is for review
 * or a bill-only revision. There is no void-only payment correction. */
export const paymentCorrectionPlanSchema = z.object({
  replacePaymentId: id.optional(),
  payments: z.array(paymentCaptureSchema).max(2),
}).strict().superRefine(({ replacePaymentId, payments }, context) => {
  if (replacePaymentId !== undefined && payments.length === 0) {
    context.addIssue({ code: "custom", path: ["payments"], message: "Provide a replacement for the selected payment." });
  }
  if (new Set(payments.map(row => row.referenceNumber.toLowerCase())).size !== payments.length) {
    context.addIssue({ code: "custom", path: ["payments"], message: "Provide distinct references for separate payments." });
  }
  if (payments.every(row => Number.isSafeInteger(row.totalAmountCents))
      && payments.reduce((total, row) => total + BigInt(row.totalAmountCents), BigInt(0)) > BigInt(Number.MAX_SAFE_INTEGER)) {
    context.addIssue({ code: "custom", path: ["payments"], message: "Payment total exceeds the supported range." });
  }
});

export const revisionPaymentSchema = z.object({
  paymentId: id,
  paymentNumber: z.string().min(1).max(30),
  paymentDate: paymentCalendarDateSchema.nullable(),
  paymentDateSource: paymentDateSourceSchema,
  paymentMethod: z.string().min(1).max(20),
  referenceNumber: z.string().max(100).nullable(),
  totalAmountCents: amount,
  appliedAmountCents: amount,
  canReplace: z.boolean(),
  reason: z.string().min(1).nullable(),
}).strict().refine(row => row.appliedAmountCents <= row.totalAmountCents
  && row.canReplace === (row.reason === null)
  && (!row.canReplace || row.appliedAmountCents === row.totalAmountCents));

export type PaymentCapture = z.infer<typeof paymentCaptureSchema>;
export type PaymentCorrectionPlan = z.infer<typeof paymentCorrectionPlanSchema>;
export type RevisionPayment = z.infer<typeof revisionPaymentSchema>;
