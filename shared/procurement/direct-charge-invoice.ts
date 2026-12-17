import { z } from "zod";
import { PO_LANDED_COST_TYPES } from "./po-landed-cost";

export const directChargeInvoiceIdSchema = z.number().int().positive().max(2_147_483_647);
const id = directChargeInvoiceIdSchema;
const chargeIds = z.array(id).min(1).max(100).refine(ids => new Set(ids).size === ids.length, "Select each charge once.");
const previewVersion = z.string().regex(/^[a-f0-9]{64}$/);
const amount = z.number().int().nonnegative().safe();
const status = z.enum(["approved", "partially_paid", "paid"]);
const supplier = { vendorId: id, vendorName: z.string().trim().min(1) };
const document = {
  invoiceId: id, invoiceNumber: z.string().trim().min(1).max(100), ...supplier, amountCents: amount.positive(),
};

export const directChargeInvoicePreviewInputSchema = z.object({ purchaseOrderId: id, chargeIds }).strict();
export const directChargeInvoiceApprovalInputSchema = directChargeInvoicePreviewInputSchema.extend({
  previewVersion, reason: z.string().trim().min(3).max(500), approvalConfirmed: z.literal(true),
});
export const directChargeInvoiceSearchSchema = z.object({
  vendorId: id.optional(), search: z.string().trim().max(100).optional(),
}).strict();
export const directChargeInvoiceOptionsSchema = z.object({
  invoices: z.array(z.object({ ...document, status }).strict()).max(50), hasMore: z.boolean(),
}).strict();
export const directChargeInvoicePreviewSchema = z.object({
  purchaseOrderId: id, poNumber: z.string().min(1), ...document, currency: z.literal("USD"), invoiceStatus: status,
  paidCents: amount, creditedCents: amount, balanceCents: amount,
  charges: z.array(z.object({
    id, costType: z.enum(PO_LANDED_COST_TYPES), vendorId: id.nullable(), amountCents: amount.positive(),
    invoiceNumber: z.string().nullable(),
  }).strict()).min(1).max(100),
  previewVersion,
}).strict().refine(row => {
  const total = BigInt(row.amountCents);
  return new Set(row.charges.map(charge => charge.id)).size === row.charges.length
    && row.charges.every(charge => charge.vendorId === null || charge.vendorId === row.vendorId)
    && row.charges.reduce((sum, charge) => sum + BigInt(charge.amountCents), BigInt(0)) === total
    && BigInt(row.paidCents) + BigInt(row.creditedCents) + BigInt(row.balanceCents) === total;
});
export const directChargeInvoiceResultSchema = z.object({
  preview: directChargeInvoicePreviewSchema, linked: z.literal(true),
}).strict();

export type DirectChargeInvoiceSearch = z.infer<typeof directChargeInvoiceSearchSchema>;
export type DirectChargeInvoiceOptions = z.infer<typeof directChargeInvoiceOptionsSchema>;
export type DirectChargeInvoicePreviewInput = z.infer<typeof directChargeInvoicePreviewInputSchema>;
export type DirectChargeInvoiceApprovalInput = z.infer<typeof directChargeInvoiceApprovalInputSchema>;
export type DirectChargeInvoicePreview = z.infer<typeof directChargeInvoicePreviewSchema>;
export type DirectChargeInvoiceResult = z.infer<typeof directChargeInvoiceResultSchema>;
