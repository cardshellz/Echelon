import { readIntegerMills } from "@shared/money-read";
import type { vendorProducts } from "@shared/schema";
import { normalizePoLinePricing, type PoLinePricingInput } from "@shared/utils/po-line-pricing";
import { vendorCatalogPricingMatches, vendorCatalogQuoteUsability } from "./purchase-order-line-commands";

export function catalogPricingForQuantity(
  vendorProduct: typeof vendorProducts.$inferSelect,
  orderQty: number,
  evaluatedAt: Date,
): PoLinePricingInput | null {
  if (Number(vendorProduct?.isActive) !== 1) return null;
  if (!vendorCatalogQuoteUsability(vendorProduct, evaluatedAt).usable) return null;

  let pricing: PoLinePricingInput | null = null;
  if (vendorProduct.pricingBasis === "per_piece") {
    if (vendorProduct.quotedUnitCostMills == null) return null;
    pricing = {
      basis: "per_piece",
      quantityPieces: orderQty,
      unitCostMills: readIntegerMills(vendorProduct.quotedUnitCostMills, "unit cost", true),
    };
  } else if (vendorProduct.pricingBasis === "per_purchase_uom") {
    if (vendorProduct.quotedUnitCostMills == null) return null;
    const piecesPerUom = Number(vendorProduct.piecesPerPurchaseUom);
    if (
      !Number.isSafeInteger(piecesPerUom) ||
      piecesPerUom <= 0 ||
      orderQty % piecesPerUom !== 0
    ) {
      return null;
    }
    pricing = {
      basis: "per_purchase_uom",
      purchaseUom: String(vendorProduct.purchaseUom ?? ""),
      uomQuantity: orderQty / piecesPerUom,
      piecesPerUom,
      quotedCostMillsPerUom: readIntegerMills(vendorProduct.quotedUnitCostMills, "quoted cost mills per uom", true),
    };
  } else {
    return null;
  }

  try {
    const normalized = normalizePoLinePricing(pricing);
    return normalized.orderQty === orderQty &&
      vendorCatalogPricingMatches(vendorProduct, pricing)
      ? pricing
      : null;
  } catch {
    return null;
  }
}
