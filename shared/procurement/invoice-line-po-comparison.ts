import { z } from "zod";
import { invoiceCostComponentEvidenceSchema } from "./invoice-cost-evidence";

const amount = z.number().int().nonnegative().safe().nullable();

/** The PO is a comparison document. Suggestions never replace recorded invoice evidence. */
export const invoiceLinePoComparisonSchema = z.object({
  sku: z.string().trim().min(1).max(100).nullable(),
  unitCostMills: amount,
  lineTotalCents: amount,
  productCents: amount,
  packagingCents: amount,
  suggestedCosts: invoiceCostComponentEvidenceSchema.nullable(),
}).strict().refine(row => {
  const draft = row.suggestedCosts;
  if (!draft) return true;
  if (![row.lineTotalCents, row.productCents, row.packagingCents, draft.productMills, draft.packagingMills].every(Number.isSafeInteger)) return false;
  return draft.source === "purchase_order_import" && draft.packagingTreatment === "separate"
    && draft.adjustmentMills === 0 && draft.adjustments === undefined
    && row.productCents !== null && row.productCents > 0 && row.packagingCents !== null && row.packagingCents > 0
    && row.lineTotalCents !== null && row.unitCostMills !== null
    && BigInt(draft.productMills) === BigInt(row.productCents) * BigInt(100)
    && BigInt(draft.packagingMills) === BigInt(row.packagingCents) * BigInt(100)
    && BigInt(row.lineTotalCents) === BigInt(row.productCents) + BigInt(row.packagingCents);
}, "The suggested split must contain only the linked PO's exact product and packaging amounts.");

export type InvoiceLinePoComparison = z.infer<typeof invoiceLinePoComparisonSchema>;
