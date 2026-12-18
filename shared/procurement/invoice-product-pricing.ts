import type { InvoiceCostComponentEvidence } from "./invoice-cost-evidence";
import { readIntegerCents, readIntegerMills } from "../money-read";
import { MILLS_PER_CENT, normalizePoLinePricing } from "../utils/po-line-pricing";

const millsPerCent = BigInt(MILLS_PER_CENT);
const maxQuantity = 2_147_483_647; // PostgreSQL integer invoice piece count.
type Product = Pick<InvoiceCostComponentEvidence, "productMills" | "packagingTreatment">;
export interface InvoicePurchaseUomPrice {
  quantityPieces: number;
  unitCostMills: number;
  productMills: number;
}
interface PurchaseUomQuote {
  pricingBasis: string;
  purchaseUom: string | null;
  purchaseUomQuantity: number | null;
  piecesPerPurchaseUom: number | null;
  quotedUnitCostMills: number | null;
}

export const invoiceProductPriceMismatch = {
  code: "INVOICE_PRODUCT_PRICE_MISMATCH",
  message: "The product total does not match the quantity and product unit price. Review the invoice line and its breakdown.",
} as const;

function pieces(value: number): bigint {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maxQuantity)
    throw new RangeError("Enter a positive whole invoice quantity within the supported range.");
  return BigInt(value);
}
function amount(value: number, signed = false): bigint {
  if (!Number.isSafeInteger(value) || (!signed && value < 0)) throw new RangeError("Invalid invoice amount.");
  return BigInt(value);
}
// Inputs are non-negative and divisors strictly positive. Do not round a
// product to cents before calculating its four-decimal per-piece rate.
function halfUp(value: bigint, divisor: bigint): bigint {
  return (value + divisor / BigInt(2)) / divisor;
}

export function invoiceUnitCostMills(productMills: number, quantityPieces: number): number {
  return readIntegerMills(halfUp(amount(productMills), pieces(quantityPieces)), "Product unit price");
}

export function invoiceProductMills(unitCostMills: number, quantityPieces: number): number {
  return readIntegerMills(amount(unitCostMills) * pieces(quantityPieces), "Product total");
}

export function invoiceProductCents(unitCostMills: number, quantityPieces: number): number {
  return readIntegerCents(halfUp(amount(unitCostMills) * pieces(quantityPieces), millsPerCent), "Product total");
}

export function invoiceLineTotalCents(productMills: number, packagingMills: number, adjustmentMills: number): number {
  const total = amount(productMills) + amount(packagingMills) + amount(adjustmentMills, true);
  if (total % millsPerCent !== BigInt(0)) throw new RangeError("The invoice line amount must add up to whole cents.");
  return readIntegerCents(total / millsPerCent, "Invoice line total");
}

/** A quoted case price can round independently to its product cents and
 * per-piece mills. Require both to trace to the exact linked PO quote. */
export function invoicePurchaseUomPriceMatches(quantityPieces: number, unitCostMills: number, productMills: number, quote: PurchaseUomQuote): boolean {
  if (quote.pricingBasis !== "per_purchase_uom" || !quote.purchaseUom || quote.purchaseUomQuantity == null
    || quote.piecesPerPurchaseUom == null || quote.quotedUnitCostMills == null) return false;
  try {
    const price = normalizePoLinePricing({ basis: "per_purchase_uom", purchaseUom: quote.purchaseUom,
      uomQuantity: quote.purchaseUomQuantity, piecesPerUom: quote.piecesPerPurchaseUom, quotedCostMillsPerUom: quote.quotedUnitCostMills });
    return price.orderQty === quantityPieces && quantityPieces <= maxQuantity && price.unitCostMills === unitCostMills
      && Number.isSafeInteger(productMills) && BigInt(price.totalProductCostCents) * millsPerCent === BigInt(productMills);
  } catch (error) {
    // Incomplete, corrupt or overflowing legacy quotes cannot prove an exception.
    if (error instanceof RangeError) return false;
    throw error;
  }
}

// Two legitimate quote directions. A supplier's exact product total can
// have a remainder after division. A quoted rate can extend to a fraction
// of a cent on the printed bill. Only that second case permits cent rounding.
function matchesPrice(quantity: bigint, rate: bigint, product: bigint, quote?: InvoicePurchaseUomPrice): boolean {
  return halfUp(product, quantity) === rate
    || halfUp(rate * quantity, millsPerCent) * millsPerCent === product
    || (!!quote && pieces(quote.quantityPieces) === quantity && amount(quote.unitCostMills) === rate && amount(quote.productMills) === product);
}

export function invoiceProductPriceMatches(quantityPieces: number, unitCostMills: number, product: Product, quote?: InvoicePurchaseUomPrice): boolean {
  const quantity = pieces(quantityPieces);
  const rate = amount(unitCostMills);
  const total = amount(product.productMills);
  // With combined goods, a separate product amount is unknown. The owner of a
  // rate edit must require an itemized or included-in-product breakdown first.
  if (product.packagingTreatment === "combined") return true;
  if (product.packagingTreatment !== "included_in_product" && product.packagingTreatment !== "separate")
    throw new RangeError("Unknown packaging treatment.");
  return matchesPrice(quantity, rate, total, quote);
}

/** Only for a price edit with no recorded breakdown. The invoice line is
 * stored in cents and can exceed the supported range of a JS mills mirror. */
export function invoiceLinePriceMatches(quantityPieces: number, unitCostMills: number, lineTotalCents: number, quote?: InvoicePurchaseUomPrice): boolean {
  return matchesPrice(pieces(quantityPieces), amount(unitCostMills), amount(lineTotalCents) * millsPerCent, quote);
}
