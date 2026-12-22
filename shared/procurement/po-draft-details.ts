import { z } from "zod";

export const INCOTERMS_LIST = ["EXW", "FCA", "FOB", "CFR", "CIF", "CPT", "CIP", "DAP", "DPU", "DDP"] as const;
export const INCOTERMS_CHARGES: Record<string, { shipping: boolean; tax: boolean }> = {
  EXW: { shipping: false, tax: false },
  FCA: { shipping: false, tax: false },
  FOB: { shipping: false, tax: false },
  CFR: { shipping: true,  tax: false },
  CIF: { shipping: true,  tax: false },
  CPT: { shipping: true,  tax: false },
  CIP: { shipping: true,  tax: false },
  DAP: { shipping: true,  tax: false },
  DPU: { shipping: true,  tax: false },
  DDP: { shipping: true,  tax: true  },
};

const cents = z.number().int().safe().nonnegative();
export const paymentTerms = ["net", "cod", "prepaid", "cia", "credit_card"] as const;

/** Omitted fields retain their saved values. Clearing a nullable field must be explicit.
 * The caller must also supply the reviewed total for reconciliation after line pricing. */
export const draftDetailsSchema = z.object({
  shipToAddress: z.string().trim().min(1).max(10000).nullable().optional(),
  referenceNumber: z.string().trim().min(1).max(100).nullable().optional(),
  paymentTermsType: z.enum(paymentTerms).nullable().optional(),
  paymentTermsDays: z.number().int().min(0).max(3650).nullable().optional(),
  discountCents: cents.optional(),
  taxCents: cents.optional(),
  shippingCostCents: cents.optional(),
  expectedTotalCents: cents,
}).strict();
export type DraftDetails = z.infer<typeof draftDetailsSchema>;

export function chargeRestriction(details: Pick<DraftDetails, "shippingCostCents" | "taxCents">, incoterms?: string | null) {
  if (!incoterms) return null;
  const rules = INCOTERMS_CHARGES[incoterms];
  if (details.shippingCostCents && !rules?.shipping)
    return "Review Incoterms before adding supplier freight. Record carrier costs on the shipment.";
  if (details.taxCents && !rules?.tax)
    return "Review Incoterms before adding supplier tax. Record import charges on the shipment.";
  return null;
}
