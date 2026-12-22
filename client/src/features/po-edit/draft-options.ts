import { chargeRestriction, draftDetailsSchema, type DraftDetails } from "@shared/procurement/po-draft-details";
import { exactMoneyAsInput, parseExactMoneyInput } from "@/lib/exact-money-input";

interface Source {
  shipToAddress?: string | null;
  referenceNumber?: string | null;
  paymentTermsDays?: number | null;
  paymentTermsType?: string | null;
  discountCents?: number | null;
  taxCents?: number | null;
  shippingCostCents?: number | null;
}
export function draftOptions(source: Source = {}) {
  return {
    shipToAddress: source.shipToAddress ?? "",
    referenceNumber: source.referenceNumber ?? "",
    paymentTermsType: source.paymentTermsType ?? "",
    paymentTermsDays: source.paymentTermsDays == null ? "" : String(source.paymentTermsDays),
    discountCents: exactMoneyAsInput(source.discountCents ?? 0, 2),
    taxCents: exactMoneyAsInput(source.taxCents ?? 0, 2),
    shippingCostCents: exactMoneyAsInput(source.shippingCostCents ?? 0, 2),
  };
}
export type DraftOptions = ReturnType<typeof draftOptions>;
type Change = Omit<DraftDetails, "expectedTotalCents">;
const fields = draftDetailsSchema.omit({ expectedTotalCents: true });
const money = ["discountCents", "taxCents", "shippingCostCents"] as const;

// Only explicit changes enter the replacement envelope. An unrelated note
// must not silently reset legacy amounts or a supplier's negotiated terms.
export function evaluateDraftOptions(values: DraftOptions, before: DraftOptions, incoterms: string): {
  patch: Change; error: string | null;
} {
  const changes: Record<string, unknown> = {};
  try {
    for (const key of money) {
      if (before[key] === values[key]) continue;
      const amount = parseExactMoneyInput(values[key], 2);
      if (amount !== parseExactMoneyInput(before[key], 2)) changes[key] = amount;
    }
  } catch (error) {
    return { patch: {}, error: error instanceof Error ? error.message : "Check the order amounts." };
  }
  for (const key of ["shipToAddress", "referenceNumber", "paymentTermsType"] as const) {
    if (before[key] !== values[key]) changes[key] = values[key].trim() || null;
  }
  if (before.paymentTermsDays !== values.paymentTermsDays) {
    const days = values.paymentTermsDays.trim();
    if (days && !/^\d{1,4}$/.test(days)) return { patch: {}, error: "Enter payment terms in whole days." };
    changes.paymentTermsDays = days ? Number(days) : null;
  }
  const parsed = fields.safeParse(changes);
  if (!parsed.success) return { patch: {}, error: "Check the destination, reference and payment terms (0–3,650 days)." };
  return { patch: parsed.data, error: chargeRestriction(parsed.data, incoterms) };
}
