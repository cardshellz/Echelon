import { z } from "zod";
import { invoiceCostComponentEvidenceSchema, invoiceCostComponentFields, validateInvoiceCostPackaging } from "./invoice-cost-evidence";
import { invoiceCorrectionCostImpactSchema } from "./invoice-correction-cost-impact";
import { invoiceLinePoComparisonSchema } from "./invoice-line-po-comparison";
import { invoiceLineTaxSummarySchema } from "./purchase-tax";
export type { InvoiceLineTaxSummary } from "./purchase-tax";

export const invoiceQuantityIdSchema = z.number().int().positive().max(2_147_483_647);
const count = z.number().int().nonnegative().safe();
const money = z.number().int().nonnegative().safe();
const version = z.string().regex(/^[a-f0-9]{64}$/);
const match = z.enum(["pending", "matched", "po_line_missing", "price_discrepancy", "qty_discrepancy", "over_billed"]);
const amountPerPiece = z.string().regex(/^\d+\.\d{6}$/);
export const invoiceCorrectionCostComponentsSchema = z.object(invoiceCostComponentFields).strict().superRefine(validateInvoiceCostPackaging);
export type InvoiceCorrectionCostComponents = z.infer<typeof invoiceCorrectionCostComponentsSchema>;

const invoiceCorrectionFields = z.object({
  sourceVersion: version, quantityPieces: invoiceQuantityIdSchema,
  // Explicit economics opt into a reviewed line amendment. Legacy saved
  // quantity-only requests preserve their amounts and remain replayable.
  unitCostMills: money.optional(), lineTotalCents: money.optional(),
  costComponents: invoiceCorrectionCostComponentsSchema.optional(),
  closedPurchaseOrderConfirmed: z.literal(true).optional(),
}).strict();
function validateCorrectionFields(request: z.infer<typeof invoiceCorrectionFields>, ctx: z.RefinementCtx): void {
  if ((request.unitCostMills === undefined) !== (request.lineTotalCents === undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Review both the unit price and invoice line amount." });
  if (request.closedPurchaseOrderConfirmed && request.lineTotalCents === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "A closed-PO correction requires explicit invoice economics." });
}
export const invoiceQuantityPreviewRequestSchema = invoiceCorrectionFields.superRefine(validateCorrectionFields);
export const invoiceQuantityApprovalRequestSchema = invoiceCorrectionFields.extend({
  reason: z.string().trim().min(10).max(2000), approvalConfirmed: z.literal(true),
  // Optional for decoding committed legacy receipts. Every new approval must
  // supply the measured preview version; the owning service enforces that.
  previewVersion: version.optional(),
}).strict().superRefine(validateCorrectionFields);
export const invoiceQuantityPreviewSchema = z.object({
  invoiceId: invoiceQuantityIdSchema,
  invoiceLineId: invoiceQuantityIdSchema,
  purchaseOrderId: invoiceQuantityIdSchema,
  sourceVersion: version,
  beforeQuantity: invoiceQuantityIdSchema,
  afterQuantity: invoiceQuantityIdSchema,
  orderedQuantity: count,
  receivedQuantity: count,
  otherInvoicedQuantity: count,
  invoiceLineAmountCents: money,
  invoiceAmountCents: money,
  paidAmountCents: money,
  balanceCents: money,
  recordedUnitCostMills: money,
  beforeAmountPerPiece: amountPerPiece,
  afterAmountPerPiece: amountPerPiece,
  // Optional only when decoding an already-committed legacy receipt.
  afterLineAmountCents: money.optional(),
  afterInvoiceAmountCents: money.optional(),
  afterBalanceCents: money.optional(),
  afterUnitCostMills: money.optional(),
  beforeAllocatedToPoCents: money.nullable().optional(),
  afterAllocatedToPoCents: money.nullable().optional(),
  beforeInvoiceStatus: z.enum(["received", "approved", "partially_paid", "paid", "disputed", "voided"]).optional(),
  afterInvoiceStatus: z.enum(["received", "approved", "partially_paid", "paid", "disputed", "voided"]).optional(),
  closedPurchaseOrder: z.boolean().optional(),
  beforeMatch: match,
  afterMatch: match,
  remainingIssues: z.array(z.object({ invoiceId: invoiceQuantityIdSchema, lineId: invoiceQuantityIdSchema, status: match }).strict()),
  warnings: z.array(z.string()),
  beforeCostComponents: invoiceCostComponentEvidenceSchema.nullable().optional(),
  afterCostComponents: invoiceCostComponentEvidenceSchema.nullable().optional(),
  costComponentsReviewed: z.boolean().optional(),
  costing: invoiceCorrectionCostImpactSchema.optional(),
  previewVersion: version.optional(),
}).strict();
export const invoiceQuantityContextSchema = z.object({
  invoiceId: invoiceQuantityIdSchema,
  invoiceLineId: invoiceQuantityIdSchema,
  purchaseOrderId: invoiceQuantityIdSchema,
  lineNumber: invoiceQuantityIdSchema,
  name: z.string(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  sourceVersion: version,
  canApprove: z.boolean(),
  blockedReason: z.string().nullable(),
  suggestedQuantity: invoiceQuantityIdSchema.nullable(),
  suggestionReason: z.string(),
  current: invoiceQuantityPreviewSchema,
  suggested: invoiceQuantityPreviewSchema.nullable(),
  poUnitCostMills: money.optional(),
  poLineAmountCents: money.optional(),
  poComparison: invoiceLinePoComparisonSchema.nullable().optional(),
  // Read-only proof for independent rounding of a supplier's case quote.
  // The server reconstructs it from locked PO facts for every command.
  purchaseUomPrice: z.object({ quantityPieces: invoiceQuantityIdSchema, unitCostMills: money, productMills: money }).strict().optional(),
  tax: invoiceLineTaxSummarySchema.optional(),
  closedPurchaseOrder: z.boolean().optional(),
}).strict();
export const invoiceQuantityResultSchema = z.object({
  invoiceLineId: invoiceQuantityIdSchema,
  auditEventId: z.number().int().positive().safe(),
  preview: invoiceQuantityPreviewSchema,
}).strict();
export type InvoiceQuantityPreviewRequest = z.infer<typeof invoiceQuantityPreviewRequestSchema>;
export type InvoiceQuantityApprovalRequest = z.infer<typeof invoiceQuantityApprovalRequestSchema>;
export type InvoiceQuantityPreview = z.infer<typeof invoiceQuantityPreviewSchema>;
export type InvoiceQuantityContext = z.infer<typeof invoiceQuantityContextSchema>;
export type InvoiceQuantityResult = z.infer<typeof invoiceQuantityResultSchema>;

/** Display-only average of the complete line amount, not an asserted product price.
 * Six decimal places use integer half-up rounding; no ledger price is rewritten. */
export function invoiceAmountPerPiece(amountCents: number, quantity: number): string {
  money.parse(amountCents);
  invoiceQuantityIdSchema.parse(quantity);
  const divisor = BigInt(quantity);
  const micros = (BigInt(amountCents) * BigInt(10000) + divisor / BigInt(2)) / divisor;
  return `${micros / BigInt(1000000)}.${String(micros % BigInt(1000000)).padStart(6, "0")}`;
}
