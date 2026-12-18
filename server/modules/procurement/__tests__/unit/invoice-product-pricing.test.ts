import { describe, expect, it } from "vitest";
import {
  invoiceLinePriceMatches, invoiceLineTotalCents, invoiceProductCents, invoiceProductMills,
  invoiceProductPriceMatches, invoicePurchaseUomPriceMatches, invoiceUnitCostMills,
} from "@shared/procurement/invoice-product-pricing";

describe("exact supplier product prices", () => {
  const product = (productMills: number) => ({ packagingTreatment: "separate" as const, productMills });

  it("reconciles the 25,000-piece item in either direction without averaging in the unexplained charge", () => {
    expect(invoiceUnitCostMills(125_000_000, 25_000)).toBe(5000);
    expect(invoiceProductMills(5000, 25_000)).toBe(125_000_000);
    expect(invoiceProductCents(5000, 25_000)).toBe(1_250_000);
    expect(invoiceProductMills(5023, 25_000)).toBe(125_575_000);
    expect(invoiceProductPriceMatches(25_000, 5023, product(125_000_000))).toBe(false);
    expect(invoiceProductPriceMatches(25_000, 5000, product(125_000_000))).toBe(true);
    expect(invoiceLinePriceMatches(25_000, 5023, 1_250_000)).toBe(false);
    expect(invoiceLinePriceMatches(25_000, 5000, 1_250_000)).toBe(true);
  });

  it("retains exact extended totals when the normalized per-piece price has a remainder", () => {
    expect(invoiceUnitCostMills(101, 100)).toBe(1);
    expect(invoiceProductPriceMatches(100, 1, product(101))).toBe(true);
    expect(invoiceProductPriceMatches(100, 1, product(149))).toBe(true);
    expect(invoiceProductPriceMatches(100, 1, product(150))).toBe(false);
    expect(invoiceProductPriceMatches(100, 2, product(150))).toBe(true);
    expect(invoiceLineTotalCents(101, 99, 0)).toBe(2);
  });

  it("allows a quoted rate to extend to half-up whole cents only on a whole-cent product", () => {
    expect(invoiceProductCents(49, 1)).toBe(0);
    expect(invoiceProductCents(50, 1)).toBe(1);
    expect(invoiceProductCents(51, 1)).toBe(1);
    expect(invoiceProductPriceMatches(1, 50, product(100))).toBe(true);
    expect(invoiceProductPriceMatches(1, 50, product(99))).toBe(false);
    expect(invoiceProductPriceMatches(1, 49, product(100))).toBe(false);
    expect(invoiceLinePriceMatches(1, 50, 1)).toBe(true);
    expect(invoiceLinePriceMatches(1, 49, 1)).toBe(false);
  });

  it("requires an independently verified purchase quote when both the rate and the product cents were rounded", () => {
    const quote = { pricingBasis: "per_purchase_uom", purchaseUom: "case", purchaseUomQuantity: 1,
      piecesPerPurchaseUom: 110, quotedUnitCostMills: 494 };
    const normalized = { quantityPieces: 110, unitCostMills: 4, productMills: 500 };
    expect(invoiceProductPriceMatches(110, 4, product(500))).toBe(false);
    expect(invoiceLinePriceMatches(110, 4, 5)).toBe(false);
    expect(invoicePurchaseUomPriceMatches(110, 4, 500, quote)).toBe(true);
    expect(invoiceProductPriceMatches(110, 4, product(500), normalized)).toBe(true);
    expect(invoiceLinePriceMatches(110, 4, 5, normalized)).toBe(true);
    expect(invoiceProductPriceMatches(109, 4, product(500), normalized)).toBe(false);
    expect(invoiceProductPriceMatches(110, 4, product(499), normalized)).toBe(false);
    expect(invoicePurchaseUomPriceMatches(110, 4, 499, quote)).toBe(false);
    expect(invoicePurchaseUomPriceMatches(110, 5, 500, quote)).toBe(false);
    expect(invoicePurchaseUomPriceMatches(109, 4, 500, quote)).toBe(false);
    for (const invalid of [{ pricingBasis: "legacy_unknown" }, { purchaseUom: " " }, { purchaseUomQuantity: 0 },
      { piecesPerPurchaseUom: null }, { quotedUnitCostMills: null }, { quotedUnitCostMills: 495 }]) {
      expect(invoicePurchaseUomPriceMatches(110, 4, 500, { ...quote, ...invalid })).toBe(false);
    }
  });

  it("distinguishes unknown combined goods from confirmed product with packaging included", () => {
    expect(invoiceProductPriceMatches(100, 1, { packagingTreatment: "combined", productMills: 1000 })).toBe(true);
    expect(invoiceProductPriceMatches(100, 1, { packagingTreatment: "included_in_product", productMills: 1000 })).toBe(false);
  });

  it("adds packaging and signed adjustments exactly and rejects unsupported totals", () => {
    expect(invoiceLineTotalCents(58_000_000, 5_850_000, 0)).toBe(638_500);
    expect(invoiceLineTotalCents(10_000, 100, -100)).toBe(100);
    expect(invoiceLineTotalCents(0, 0, 0)).toBe(0);
    expect(() => invoiceLineTotalCents(101, 0, 0)).toThrow(/whole cents/);
    expect(() => invoiceLineTotalCents(0, 0, -100)).toThrow(RangeError);
    expect(() => invoiceLineTotalCents(0, -100, 100)).toThrow(RangeError);
  });

  it("keeps intermediate values exact and checks each final amount against its storage limit", () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(invoiceUnitCostMills(max, 2)).toBe(4_503_599_627_370_496);
    expect(invoiceProductMills(0, 2_147_483_647)).toBe(0);
    expect(invoiceUnitCostMills(0, 2_147_483_647)).toBe(0);
    expect(invoiceProductCents(max, 100)).toBe(max);
    expect(invoiceLinePriceMatches(100, max, max)).toBe(true);
    expect(invoiceProductPriceMatches(2_147_483_647, max, product(0))).toBe(false);
    expect(() => invoiceProductMills(max, 2)).toThrow(RangeError);
    expect(() => invoiceProductCents(max, 101)).toThrow(RangeError);
  });

  it.each([-1, 0, 1.5, NaN, Infinity, 2_147_483_648])("rejects invalid piece counts %s", value => {
    expect(() => invoiceUnitCostMills(0, value)).toThrow(RangeError);
    expect(() => invoiceProductMills(0, value)).toThrow(RangeError);
    expect(() => invoiceProductCents(0, value)).toThrow(RangeError);
    expect(() => invoiceProductPriceMatches(value, 1, product(0))).toThrow(RangeError);
    expect(() => invoiceLinePriceMatches(value, 1, 0)).toThrow(RangeError);
  });

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects malformed prices and totals %s", value => {
    expect(() => invoiceUnitCostMills(value, 1)).toThrow(RangeError);
    expect(() => invoiceProductMills(value, 1)).toThrow(RangeError);
    expect(() => invoiceProductCents(value, 1)).toThrow(RangeError);
    expect(() => invoiceProductPriceMatches(1, 1, product(value))).toThrow(RangeError);
    expect(() => invoiceLinePriceMatches(1, 1, value)).toThrow(RangeError);
  });
});
