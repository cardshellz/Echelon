import { describe, expect, it } from "vitest";
import { changeAmendmentBasis } from "../../amendment-price";

const saved = { totalProductCostCents: 1_250_000, unitCostMills: 5000,
  pricing: { basis: "per_piece" as const, quantityPieces: 25000, unitCostMills: 5000 } };

describe("changing the price basis in approved edits", () => {
  it("keeps the saved product amount when explicitly chosen for a quantity correction", () => {
    expect(changeAmendmentBasis(saved, "26000", "extended_total")).toEqual({ basis: "extended_total", price: "12500.00" });
  });
  it("uses the typed quote instead of reverting to the saved price when changing basis", () => {
    expect(changeAmendmentBasis(saved, "25000", "extended_total", { basis: "per_piece", price: "0.5355" }).price).toBe("13387.50");
    expect(changeAmendmentBasis(saved, "25000", "per_piece", { basis: "extended_total", price: "13387.50" }).price).toBe("0.5355");
  });
  it("does not save a rounded product rate in place of the exact total", () => {
    const typed = { basis: "extended_total" as const, price: "12500.01" };
    expect(changeAmendmentBasis(saved, "25000", "per_piece", typed).price).toBe("");
    expect(changeAmendmentBasis(saved, "25000", "extended_total", typed)).toEqual(typed);
  });
  it("will only convert a whole number of purchase units", () => {
    const cases = { ...saved, pricing: { basis: "per_purchase_uom" as const, uomQuantity: 5, purchaseUom: "case",
      piecesPerUom: 5000, quotedCostMillsPerUom: 25000000 } };
    const price = { basis: "per_piece" as const, price: "0.5355" };
    expect(changeAmendmentBasis(cases, "25000", "per_purchase_uom", price).price).toBe("2677.5000");
    expect(changeAmendmentBasis(cases, "25001", "per_purchase_uom", price).price).toBe("");
  });
});
