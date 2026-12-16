import { z } from "zod";

const id = z.number().int().positive().max(2_147_483_647);
const signed = z.number().int().safe();
const cents = signed.nonnegative();
const version = z.string().regex(/^[a-f0-9]{64}$/);

export const disputedPaymentOverrideSchema = z.object({
  amountCents: cents.positive(),
  reason: z.string().trim().min(1).max(2000),
  settlementVersion: version,
}).strict();
export type DisputedPaymentOverride = z.infer<typeof disputedPaymentOverrideSchema>;

export const disputeOverrideHistorySchema = z.array(z.object({
  paymentId: id,
  paymentNumber: z.string().min(1),
  amountCents: disputedPaymentOverrideSchema.shape.amountCents,
  reason: disputedPaymentOverrideSchema.shape.reason,
  actorId: z.string().min(1),
  recordedAt: z.string().datetime(),
}).strict());

export const invoicePayableSchema = z.object({
  approvedCents: cents,
  heldCents: cents,
  payableCents: cents,
  sourceIssue: z.enum(["missing_order_lines", "unverified_header"]).optional(),
  hasPriceVariance: z.boolean(),
  version,
}).strict();

export const invoiceSettlementSchema = invoicePayableSchema.extend({
  lines: z.array(z.object({
    invoiceLineId: id, lineNumber: id,
    purchaseOrderId: id.nullable(), purchaseOrderLineId: id.nullable(),
    basis: z.enum(["accepted", "commercial", "manual", "missing_link"]),
    invoicedQty: cents, acceptedQty: cents.nullable(), matchedQty: cents, heldQty: cents,
    approvedCents: signed, heldCents: cents,
    invoiceUnitMills: signed, orderUnitMills: signed.nullable(), differenceMills: signed.nullable(),
  }).strict()),
}).strict();
export type InvoiceSettlement = z.infer<typeof invoiceSettlementSchema>;
export type InvoiceSettlementLine = InvoiceSettlement["lines"][number];
