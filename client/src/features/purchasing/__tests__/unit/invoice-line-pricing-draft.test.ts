import { describe, expect, it } from "vitest";
import { invoiceAmountPerPiece, invoiceQuantityContextSchema, type InvoiceQuantityContext } from "@shared/procurement/invoice-quantity-correction";
import type { InvoiceCostComponentEvidence } from "@shared/procurement/invoice-cost-evidence";
import { invoiceCostComponentsFromForm } from "@/lib/invoice-cost-review-form";
import { invoiceLineDraft } from "../../invoice-line-editor";
import {
  editInvoicePricing, initialInvoicePricing, invoicePricingIssue, savedProductConflict,
  type InvoicePricing, type PricingEdit,
} from "../../invoice-line-pricing-draft";

const included: InvoiceCostComponentEvidence = {
  contractVersion: 1, source: "operator_review", packagingTreatment: "included_in_product",
  productMills: 125000000, packagingMills: 0, adjustmentMills: 0,
};
const separate: InvoiceCostComponentEvidence = { ...included, packagingTreatment: "separate" };

function context(options: {
  qty?: number; rate?: number; billed?: number; components?: InvoiceCostComponentEvidence | null;
  tax?: InvoiceQuantityContext["tax"];
} = {}): InvoiceQuantityContext {
  const { qty = 25000, rate = 5000, billed = 1250000, components = included, tax } = options;
  const ids = { invoiceId: 90, invoiceLineId: 208, purchaseOrderId: 30, sourceVersion: "a".repeat(64) };
  const average = invoiceAmountPerPiece(billed, qty);
  return invoiceQuantityContextSchema.parse({
    ...ids, lineNumber: 8, name: "35pt holder with sleeve", currency: "USD", canApprove: true, blockedReason: null,
    suggestedQuantity: null, suggestionReason: "", suggested: null, tax,
    current: {
      ...ids, beforeQuantity: qty, afterQuantity: qty, orderedQuantity: qty, receivedQuantity: qty, otherInvoicedQuantity: 0,
      invoiceLineAmountCents: billed, invoiceAmountCents: billed, paidAmountCents: 0, balanceCents: billed,
      recordedUnitCostMills: rate, beforeAmountPerPiece: average, afterAmountPerPiece: average,
      beforeCostComponents: components, afterCostComponents: components,
      beforeMatch: "pending", afterMatch: "pending", remainingIssues: [], warnings: [],
    },
  });
}

function change(source: InvoiceQuantityContext, ...edits: PricingEdit[]): InvoicePricing {
  return edits.reduce((state, edit) => editInvoicePricing(source, state, edit), initialInvoicePricing(source));
}

function issue(source: InvoiceQuantityContext, state: InvoicePricing): string | null {
  return invoicePricingIssue(source, state, invoiceLineDraft(state, source.current));
}

describe("linked product price and supplier amounts", () => {
  it("keeps line 8's stale rate visible until an explicit choice repairs it without changing the bill", () => {
    const source = context({ rate: 5023 });
    const saved = initialInvoicePricing(source);
    expect(savedProductConflict(source)).toBe(true);
    expect(saved).toMatchObject({ unitPrice: "0.5023", form: { product: "12500.0000" }, includeCosts: false });
    expect(issue(source, change(source, { field: "include", value: true }))).toBeTruthy();
    const repaired = change(source, { field: "product", value: saved.form.product });
    expect(repaired).toMatchObject({ unitPrice: "0.5000", quantity: "25000", lineAmount: "12500.00", includeCosts: true });
    expect(invoiceCostComponentsFromForm(repaired.form, 1250000)).toEqual({
      productMills: 125000000, packagingMills: 0, adjustmentMills: 0, packagingTreatment: "included_in_product",
    });
    expect(issue(source, repaired)).toBeNull();
    expect(editInvoicePricing(source, repaired, { field: "include", value: false })).toEqual(saved);
    expect(source.current.recordedUnitCostMills).toBe(5023);
  });

  it("recalculates in both directions and rejects an inconsistent draft at the review boundary", () => {
    const source = context();
    const byRate = change(source, { field: "unitPrice", value: "0.5023" });
    expect(byRate).toMatchObject({ lineAmount: "12557.50", form: { product: "12557.5000" } });
    expect(issue(source, byRate)).toBeNull();
    const byTotal = editInvoicePricing(source, byRate, { field: "product", value: "12500" });
    expect(byTotal).toMatchObject({ lineAmount: "12500.00", unitPrice: "0.5000" });
    expect(issue(source, byTotal)).toBeNull();
    expect(issue(source, { ...byTotal, unitPrice: "0.5023" })).toBeTruthy();
    expect(issue(source, { ...byTotal, lineAmount: "12557.50" })).toBeTruthy();
  });

  it("keeps packaging, recorded tax and a signed supplier discount separate from the unit price", () => {
    // 10 × $2 + $5 packaging + $1 tax − $2 discount = $24.
    const source = context({ qty: 10, rate: 20000, billed: 2400, components: {
      ...separate, productMills: 200000, packagingMills: 50000, adjustmentMills: -10000,
      adjustments: [{ key: "D", label: "Discount", category: "discount", amountMills: -20000, destination: "product" }],
    }, tax: { configuredTypeCount: 1, entries: [{ taxTypeId: 1, code: "VAT", name: "Tax", treatment: "inventory", amountMills: 10000 }] } });
    const byRate = change(source, { field: "unitPrice", value: "2.50" });
    expect(byRate).toMatchObject({ lineAmount: "29.00", form: { product: "25.0000", packaging: "5.0000", adjustment: "-1.0000" } });
    const byInvoice = editInvoicePricing(source, byRate, { field: "lineAmount", value: "34.00" });
    expect(byInvoice).toMatchObject({ unitPrice: "3.0000", form: { product: "30.0000", adjustments: [{ key: "D", amount: "-2.0000" }] } });
    expect(issue(source, byInvoice)).toBeNull();
    expect(issue(source, change(source, { field: "lineAmount", value: "3.99" }))).toBeTruthy();
  });

  it("preserves the product amount when changing quantity unless a unit price was explicitly entered", () => {
    const source = context();
    const qty = { field: "quantity", value: "10000" } as const;
    expect(change(source, qty)).toMatchObject({ unitPrice: "1.2500", lineAmount: "12500.00" });
    expect(change(source, { field: "unitPrice", value: "0.6000" }, qty))
      .toMatchObject({ form: { product: "6000.0000" }, lineAmount: "6000.00" });
    expect(change(source, { field: "unitPrice", value: "0.6000" }, { field: "product", value: "13000" }, qty))
      .toMatchObject({ unitPrice: "1.3000", lineAmount: "13000.00" });
  });

  it.each(["12500.00", "12500.0000"])("retains a typed product total of %s when the user confirms packaging is included", value => {
    const source = context({ rate: 5023, billed: 1338750, components: null });
    const pending = change(source, { field: "product", value });
    expect(pending.unitPrice).toBe("0.5000");
    expect(issue(source, pending)).toBeTruthy();
    const classified = editInvoicePricing(source, pending, {
      field: "form", value: { ...pending.form, packagingTreatment: "included_in_product", packaging: "0", adjustment: "0" },
    });
    expect(classified).toMatchObject({ form: { product: value }, unitPrice: "0.5000", lineAmount: "12500.00" });
    expect(issue(source, classified)).toBeNull();
  });

  it("does not infer packaging from the original unclassified line or invent a separate rate for combined goods", () => {
    const source = context({ rate: 5023, billed: 1338750, components: null });
    const changed = change(source, { field: "unitPrice", value: "0.5000" });
    expect(changed).toMatchObject({ lineAmount: "13387.50", form: { product: "12500.0000", packaging: "" } });
    expect(issue(source, changed)).toBeTruthy();
    const combined = context({ components: { ...included, packagingTreatment: "combined" } });
    expect(issue(combined, change(combined, { field: "unitPrice", value: "0.5001" }))).toBeTruthy();
  });
});

describe("rounding and recovery while typing", () => {
  it("preserves the active input while entering the invoice amount digit by digit", () => {
    const source = context();
    let draft = initialInvoicePricing(source);
    for (const value of ["", "1", "12", "125", "1250", "12502", "12502.", "12502.5", "12502.50"]) {
      draft = editInvoicePricing(source, draft, { field: "lineAmount", value });
      expect(draft.lineAmount).toBe(value);
    }
    expect(draft).toMatchObject({ unitPrice: "0.5001", form: { product: "12502.5000" } });
    expect(issue(source, draft)).toBeNull();
  });

  it("restores the original verified amounts when retyping a rounded rate or extension", () => {
    const large = context({ qty: 2000000, rate: 48, billed: 969900, components: { ...included, productMills: 96990000 } });
    const rate = change(large, { field: "unitPrice", value: ".004" }, { field: "unitPrice", value: ".0048" });
    expect(rate).toMatchObject({ lineAmount: "9699.00", form: { product: "9699.0000" } });
    const plain = context({ qty: 2000000, rate: 48, billed: 969900, components: null });
    expect(change(plain, { field: "unitPrice", value: "0.0048" }).lineAmount).toBe("9699.00");
    const small = context({ qty: 3, rate: 49, billed: 1, components: { ...included, productMills: 100 } });
    expect(change(small, { field: "product", value: "0" }, { field: "product", value: "0.01" }).unitPrice).toBe("0.0049");
    expect(change(small, { field: "lineAmount", value: "0.01" }).unitPrice).toBe("0.0049");
  });

  it.each(["combined", "included_in_product"] as const)("keeps unexplained charges visible when classifying as %s", treatment => {
    const source = context({ rate: 5023, billed: 1338750, components: null });
    const current = initialInvoicePricing(source);
    const pending = editInvoicePricing(source, current, {
      field: "form", value: { ...current.form, packagingTreatment: treatment, packaging: "0", adjustment: "0" },
    });
    expect(pending.lineAmount).toBe("13387.50");
    expect(issue(source, pending)).toContain("must equal the line amount");
    const checked = editInvoicePricing(source, pending, { field: "product", value: "12500.00" });
    expect(checked.lineAmount).toBe("12500.00");
    expect(issue(source, checked)).toBeNull();
  });

  it.each(["combined", "included_in_product"] as const)("keeps packaging dollars when switching to %s", treatment => {
    const source = context({ qty: 25, rate: 8000, billed: 2500,
      components: { ...separate, productMills: 200000, packagingMills: 50000 } });
    const current = initialInvoicePricing(source);
    const revised = editInvoicePricing(source, current, {
      field: "form", value: { ...current.form, packagingTreatment: treatment, packaging: "0" },
    });
    expect(revised).toMatchObject({ lineAmount: "25.00", unitPrice: treatment === "combined" ? "0.8000" : "1.0000",
      form: { product: "25.0000", packaging: "0" } });
    expect(issue(source, revised)).toBeNull();
  });

  it("respects a verified purchase-unit quote only for its original pieces, rate and amount", () => {
    // A $0.0494 pack of 110 is billed at $0.05 with a rounded piece rate of $0.0004.
    const unverified = context({ qty: 110, rate: 4, billed: 5, components: { ...included, productMills: 500 } });
    const source = { ...unverified, purchaseUomPrice: { quantityPieces: 110, unitCostMills: 4, productMills: 500 } };
    expect(savedProductConflict(unverified)).toBe(true);
    expect(savedProductConflict(source)).toBe(false);
    const complete = change(source, { field: "include", value: true });
    expect(issue(source, complete)).toBeNull();
    expect(issue(source, { ...complete, unitPrice: "0.0003" })).toBeTruthy();
    expect(issue(source, { ...complete, quantity: "109" })).toBeTruthy();
  });

  it("does not reprice a rounded extension when only packaging treatment changes", () => {
    const source = context({ qty: 3, rate: 49, billed: 1, components: { ...separate, productMills: 100 } });
    expect(savedProductConflict(source)).toBe(false);
    const state = initialInvoicePricing(source);
    const changed = editInvoicePricing(source, state, {
      field: "form", value: { ...state.form, packagingTreatment: "included_in_product", packaging: "0" },
    });
    expect(changed).toMatchObject({ unitPrice: "0.0049", form: { product: "0.0100" }, lineAmount: "0.01" });
    expect(issue(source, changed)).toBeNull();
  });

  it("retains an exact extended product when its display rate has a rounding remainder", () => {
    const source = context({ qty: 3, rate: 3333, billed: 100, components: { ...included, productMills: 10000 } });
    const changed = change(source, { field: "product", value: "2.00" });
    expect(changed).toMatchObject({ unitPrice: "0.6667", form: { product: "2.00" }, lineAmount: "2.00" });
    expect(issue(source, changed)).toBeNull();
    expect(change(source, { field: "unitPrice", value: "0.0050" })).toMatchObject({ lineAmount: "0.02" });
  });

  it("recomputes a fractional extension after an offset restores a whole-cent line", () => {
    const source = context({ qty: 3, rate: 33, billed: 1, components: { ...separate, productMills: 99, packagingMills: 1 } });
    const pending = change(source, { field: "unitPrice", value: "0.0066" });
    expect(issue(source, pending)).toBeTruthy();
    const fixed = editInvoicePricing(source, pending, { field: "form", value: { ...pending.form, packaging: "0.0002" } });
    expect(fixed).toMatchObject({ unitPrice: "0.0066", form: { product: "0.0198" }, lineAmount: "0.02" });
    expect(issue(source, fixed)).toBeNull();
  });

  it("recovers the user's explicit rate when packaging or quantity was temporarily incomplete", () => {
    const source = context({ components: separate });
    const rate = { field: "unitPrice", value: "0.5100" } as const;
    const pending = change(source, { field: "form", value: { ...initialInvoicePricing(source).form, packaging: "1." } }, rate);
    expect(issue(source, pending)).toBeTruthy();
    const fixed = editInvoicePricing(source, pending, { field: "form", value: { ...pending.form, packaging: "1.00" } });
    expect(fixed).toMatchObject({ unitPrice: "0.5100", form: { product: "12750.0000" }, lineAmount: "12751.00" });
    expect(issue(source, fixed)).toBeNull();
    const resumed = change(source, { field: "quantity", value: "" }, rate, { field: "quantity", value: "10000" });
    expect(resumed).toMatchObject({ unitPrice: "0.5100", form: { product: "5100.0000" }, lineAmount: "5100.00" });
    expect(issue(source, resumed)).toBeNull();
  });

  it.each(["", "-", "-0.5000", "1.", "0.12345", "NaN", "900719925474.0992"])("keeps invalid unit input %j blocked after a quantity edit", value => {
    const source = context();
    const pending = change(source, { field: "unitPrice", value }, { field: "quantity", value: "20000" });
    expect(pending.unitPrice).toBe(value);
    expect(issue(source, pending)).toBeTruthy();
    const fixed = editInvoicePricing(source, pending, { field: "unitPrice", value: "0.5000" });
    expect(fixed.lineAmount).toBe("10000.00");
    expect(issue(source, fixed)).toBeNull();
  });

  it.each([
    { field: "product", value: "1." }, { field: "product", value: "-1" },
    { field: "lineAmount", value: "12." }, { field: "lineAmount", value: "12.001" },
  ] as const)("blocks an unfinished or invalid $field of $value until corrected", ({ field, value }) => {
    const source = context();
    const pending = change(source, { field, value }, { field: "quantity", value: "20000" });
    expect(issue(source, pending)).toBeTruthy();
    const fixed = editInvoicePricing(source, pending, { field, value: "10000.00" });
    expect(fixed).toMatchObject({ lineAmount: "10000.00", unitPrice: "0.5000" });
    expect(issue(source, fixed)).toBeNull();
  });

  it.each(["", "0", "-1", "1.5", "2147483648"])("blocks invalid quantity %j and recovers", value => {
    const source = context();
    const pending = change(source, { field: "quantity", value });
    expect(issue(source, pending)).toBeTruthy();
    expect(issue(source, editInvoicePricing(source, pending, { field: "quantity", value: "25000" }))).toBeNull();
  });

  it("accepts zero, handles the maximum piece count, and blocks multiplication overflow", () => {
    const source = context();
    const count = { field: "quantity", value: "2147483647" } as const;
    const free = change(source, { field: "unitPrice", value: "0" }, count);
    expect(free).toMatchObject({ form: { product: "0.0000" }, lineAmount: "0.00" });
    expect(issue(source, free)).toBeNull();
    const overflow = change(source, count, { field: "unitPrice", value: "900719925474.0991" });
    expect(issue(source, overflow)).toBeTruthy();
    const recovered = editInvoicePricing(source, overflow, { field: "unitPrice", value: "0.0100" });
    expect(recovered.lineAmount).toBe("21474836.47");
    expect(issue(source, recovered)).toBeNull();
  });
});
