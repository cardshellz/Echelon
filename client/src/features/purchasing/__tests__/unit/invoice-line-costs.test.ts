import { describe, expect, it } from "vitest";
import { invoiceCostReviewForm } from "@/lib/invoice-cost-review-form";
import { calculatedLineCosts, displayMills, initialLineCosts, invoiceRateVariance, lineCostComparison, lineCostSource } from "../../invoice-line-costs";

const holder = { valid: true, changed: false, quantityPieces: 25000, unitCostMills: 5023, lineTotalCents: 1338750 } as const;
const proposal = {
  sku: "SAMPLE-2", unitCostMills: 580, lineTotalCents: 638500, productCents: 580000, packagingCents: 58500,
  suggestedCosts: { contractVersion: 1, source: "purchase_order_import", packagingTreatment: "separate",
    productMills: 58000000, packagingMills: 5850000, adjustmentMills: 0 },
} as const;

describe("invoice editor amount sources", () => {
  it("uses a PO suggestion only when there is no saved breakdown", () => {
    const source = { current: {}, poComparison: proposal };
    expect(initialLineCosts(source)).toMatchObject({ product: "5800.0000", packaging: "585.0000", adjustment: "0.0000" });
    expect(lineCostSource(source)).toBe("Suggested from PO · Unconfirmed");
    const saved = { ...proposal.suggestedCosts, source: "operator_review" as const, productMills: 63850000, packagingMills: 0, packagingTreatment: "combined" as const };
    const withEvidence = { ...source, current: { beforeCostComponents: saved } };
    expect(initialLineCosts(withEvidence)).toMatchObject({ product: "6385.0000", packaging: "0.0000", packagingTreatment: "combined" });
    expect(lineCostSource(withEvidence)).toBe("Saved invoice breakdown");
    expect(lineCostSource({ current: { beforeCostComponents: proposal.suggestedCosts } })).toBe("Imported from PO");
  });

  it("keeps the holder's unexplained amount distinct from the full PO variance", () => {
    const form = initialLineCosts({ current: {}, poComparison: null });
    const calculated = calculatedLineCosts(holder, []);
    expect(calculated).toMatchObject({ product: "12557.5000", packaging: "", adjustment: "", packagingTreatment: "" });
    expect(calculatedLineCosts(holder, [{ amountMills: 125 }, { amountMills: 705 }])).toMatchObject({ adjustment: "0.0830", packaging: "" });
    const result = lineCostComparison(holder, calculated);
    expect(result).toEqual({ atRate: BigInt(125575000), remaining: BigInt(8300000), complete: false });
    expect(displayMills(result!.atRate, "USD")).toBe("$12,557.50");
    expect(displayMills(result!.remaining, "USD")).toBe("$830.00");
    expect(form).toEqual(invoiceCostReviewForm(null));
  });

  it("attributes only proven rate differences on comparable full lines", () => {
    const order = { ...proposal, suggestedCosts: null, unitCostMills: 5000, lineTotalCents: 1250000, productCents: 1250000, packagingCents: 0 };
    const current = { orderedQuantity: 25000, otherInvoicedQuantity: 0 };
    expect(invoiceRateVariance(holder, order, current)).toEqual({ byRate: BigInt(575000), variance: BigInt(8875000) });
    expect(invoiceRateVariance({ ...holder, unitCostMills: 4977, lineTotalCents: 1161250 }, order, current))
      .toEqual({ byRate: BigInt(575000), variance: BigInt(8875000) });
    expect(invoiceRateVariance({ ...holder, changed: true }, order, current)).toBeNull();
    expect(invoiceRateVariance(holder, order, { ...current, otherInvoicedQuantity: 1 })).toBeNull();
    expect(invoiceRateVariance(holder, { ...order, packagingCents: 100 }, current)).toBeNull();
    expect(invoiceRateVariance(holder, { ...order, unitCostMills: 5001 }, current)).toBeNull();
    expect(invoiceRateVariance(holder, { ...order, unitCostMills: null }, current)).toBeNull();
    expect(invoiceRateVariance({ ...holder, unitCostMills: 5000 }, order, current)).toBeNull();
  });

  it("distinguishes missing amounts, zeroes and signed adjustments without rounding fractions", () => {
    const form = invoiceCostReviewForm(null);
    expect(lineCostComparison({ ...holder, unitCostMills: 5355 }, form)).toMatchObject({ complete: false, remaining: BigInt(0) });
    expect(lineCostComparison(holder, { ...form, product: "13388", packaging: "0", packagingTreatment: "included_in_product", adjustment: "-0.50" }))
      .toMatchObject({ complete: true, remaining: BigInt(0) });
    expect(displayMills(BigInt(-1), "CAD")).toBe("−0.0001 CAD");
    expect(lineCostComparison({ ...holder, quantityPieces: 3, unitCostMills: 33, lineTotalCents: 1 }, form)?.remaining).toBe(BigInt(1));
  });

  it("supports large products and suppresses comparisons on invalid drafts", () => {
    const form = invoiceCostReviewForm(null);
    const large = lineCostComparison({ ...holder, quantityPieces: 2147483647, unitCostMills: 2147483647 }, form);
    expect(calculatedLineCosts({ ...holder, quantityPieces: 2147483647, unitCostMills: 2147483647 }, []).product).toBe("");
    expect(large?.atRate).toBe(BigInt("4611686014132420609"));
    expect(lineCostComparison({ valid: false, message: "Invalid quantity" }, form)).toBeNull();
    for (const product of ["1.23456", "NaN", "-1", "no amount"]) {
      expect(lineCostComparison(holder, { ...form, product })).toBeNull();
    }
  });
});
