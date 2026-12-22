import { chargeRestriction, draftDetailsSchema, type DraftDetails } from "@shared/procurement/po-draft-details";
import { PurchasingError, safeIntegerMoney, storedMoneyAsBigInt } from "../purchasing/purchasing.types";

type SavedCharges = {
  discountCents?: number | null;
  taxCents?: number | null;
  shippingCostCents?: number | null;
};

/** A replacement command may change explicitly reviewed fields only. The server
 * recomputes the total from normalized lines, never from the proposed total. */
export function draftCommercialUpdate(
  subtotalCents: number, requested: DraftDetails | undefined,
  incoterms: string | null | undefined, saved: SavedCharges = {},
) {
  const parsed = draftDetailsSchema.optional().safeParse(requested);
  if (!parsed.success) {
    throw new PurchasingError("Review the supplier terms, destination and order charges.", 400, { code: "PO_DRAFT_DETAILS_INVALID" });
  }
  const details: Partial<DraftDetails> = parsed.data ?? {};
  const { expectedTotalCents, ...patch } = details;
  const restriction = chargeRestriction(patch, incoterms);
  if (restriction) throw new PurchasingError(restriction, 400, { code: "PO_DRAFT_CHARGE_INAPPLICABLE" });
  const discount = storedMoneyAsBigInt(patch.discountCents ?? saved.discountCents, "discount_cents");
  const tax = storedMoneyAsBigInt(patch.taxCents ?? saved.taxCents, "tax_cents");
  const shipping = storedMoneyAsBigInt(patch.shippingCostCents ?? saved.shippingCostCents, "shipping_cost_cents");
  const subtotal = storedMoneyAsBigInt(subtotalCents, "subtotal_cents");
  const totalCents = safeIntegerMoney(subtotal - discount + tax + shipping, "total_cents");
  if (totalCents < 0) throw new PurchasingError("A purchase order total cannot be negative.", 400, { code: "PO_TOTAL_NEGATIVE" });
  if (expectedTotalCents !== undefined && expectedTotalCents !== totalCents) {
    throw new PurchasingError("The recalculated purchase total differs from the reviewed total. Check amounts before saving.",
      409, { code: "PO_DRAFT_TOTAL_CHANGED" });
  }
  return { patch, totalCents };
}
