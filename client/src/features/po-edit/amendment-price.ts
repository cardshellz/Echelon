import type { PoQuantityAmendmentContext } from "@shared/procurement/po-quantity-amendment";
import type { PoLinePricingBasis } from "@shared/utils/po-line-pricing";
import { exactMoneyAsInput } from "@/lib/exact-money-input";
import { createEmptyPoLinePricingDraft } from "./PoLinePricingEditor";
import { priceInputValue, priceView, withPriceInput } from "./inline-pricing";

type Line = Pick<PoQuantityAmendmentContext["lines"][number], "pricing" | "unitCostMills" | "totalProductCostCents">;
export type AmendmentPrice = { basis: PoLinePricingBasis; price: string };

export function savedAmendmentPrice(line: Line): AmendmentPrice {
  const pricing = line.pricing;
  if (pricing?.basis === "extended_total") return { basis: pricing.basis, price: exactMoneyAsInput(pricing.quotedTotalCents, 2) };
  if (pricing?.basis === "per_purchase_uom") return { basis: pricing.basis, price: exactMoneyAsInput(pricing.quotedCostMillsPerUom, 4) };
  return { basis: "per_piece", price: exactMoneyAsInput(line.unitCostMills, 4) };
}

/** Before an explicit price edit, choosing total preserves the existing product
 * amount across a quantity correction. Once typed, the supplier quote is the
 * source, and a non-representable conversion requires a fresh explicit price. */
export function changeAmendmentBasis(line: Line, quantity: string, basis: PoLinePricingBasis, typed?: AmendmentPrice): AmendmentPrice {
  if (!typed && basis === "extended_total") return { basis, price: exactMoneyAsInput(line.totalProductCostCents, 2) };
  const source = typed ?? savedAmendmentPrice(line);
  if (source.basis === basis) return source;
  const pack = line.pricing?.basis === "per_purchase_uom"
    ? { label: line.pricing.purchaseUom, pieces: line.pricing.piecesPerUom } : null;
  const count = Number(quantity);
  if (!/^[1-9]\d*$/.test(quantity) || !Number.isSafeInteger(count)
      || (source.basis === "per_purchase_uom" && (!pack || count % pack.pieces !== 0))) return { basis, price: "" };
  const draft = withPriceInput(createEmptyPoLinePricingDraft({
    basis: source.basis, quantityPieces: quantity,
    ...(pack ? { purchaseUom: pack.label, piecesPerUom: String(pack.pieces), uomQuantity: String(count / pack.pieces) } : {}),
  }), source.price);
  const view = priceView(draft, basis, pack);
  return { basis, price: view && !view.needsNewPrice ? priceInputValue(view.draft) : "" };
}
