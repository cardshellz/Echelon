import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { InvoiceCostComponentEvidence } from "@shared/procurement/invoice-cost-evidence";
import { InvoiceSupplierBreakdown } from "../../InvoiceSupplierBreakdown";

const split: InvoiceCostComponentEvidence = {
  contractVersion: 1, source: "operator_review", packagingTreatment: "separate",
  productMills: 58_000_000, packagingMills: 5_850_000, adjustmentMills: 0,
};

function render(before: InvoiceCostComponentEvidence | null, after: InvoiceCostComponentEvidence, reviewed = true) {
  return renderToStaticMarkup(createElement(InvoiceSupplierBreakdown, {
    currency: "USD",
    preview: { beforeCostComponents: before, afterCostComponents: after, costComponentsReviewed: reviewed },
  })).replace(/<[^>]+>/g, "");
}

describe("supplier amounts in the invoice correction review", () => {
  it("leaves a quantity-only correction free of unreviewed costs", () => {
    expect(render(split, split, false)).toBe("");
  });

  it("distinguishes missing evidence from a reviewed zero on the $6,385 line", () => {
    const text = render(null, split);
    expect(text).toContain("ProductBefore UnknownAfter $5,800.00");
    expect(text).toContain("PackagingBefore UnknownAfter $585.00 separate");
    expect(text).toContain("Adjustments incl. taxBefore UnknownAfter $0.00");
  });

  it("distinguishes an unknown split, included packaging and separate zero packaging", () => {
    const combined = { ...split, packagingTreatment: "combined" as const, productMills: 63_850_000, packagingMills: 0 };
    const included = { ...combined, packagingTreatment: "included_in_product" as const };
    expect(render(combined, included)).toContain("PackagingBefore Split unknownAfter Included in product");
    expect(render(included, { ...included, packagingTreatment: "separate" }))
      .toContain("PackagingBefore Included in productAfter $0.00 separate");
  });

  it("keeps supplier amounts gross and matches signed adjustments by reference across edits", () => {
    const discount = { key: "a", label: "Volume", amountMills: -1, category: "discount" as const, destination: "product" as const };
    const charge = { key: "b", label: "Delivery", amountMills: 10_000, category: "supplier_freight" as const, destination: "excluded" as const };
    const text = render(
      { ...split, adjustmentMills: 9_999, adjustments: [discount, charge] },
      { ...split, adjustmentMills: 9_999, adjustments: [{ ...charge, key: "c", label: "Shipping" }, { ...discount, destination: "packaging" }] },
    );
    expect(text).toContain("ProductBefore $5,800.00After $5,800.00");
    expect(text).toContain("Adjustments incl. taxBefore $0.9999After $0.9999");
    expect(text).toContain("Before Volume · Discount · −$0.0001 · Product costAfter Volume · Discount · −$0.0001 · Packaging cost");
    expect(text).toContain("Before Delivery · Supplier freight · $1.00 · Outside inventoryAfter —");
    expect(text).toContain("Before —After Shipping · Supplier freight · $1.00 · Outside inventory");
  });
});
