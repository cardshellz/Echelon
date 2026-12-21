import { describe, expect, it } from "vitest";
import type { PoLinePricingBasis } from "@shared/utils/po-line-pricing";
import {
  inlineQuotePatch, orderedPieces, priceInputValue, priceView, purchasePack, quoteAmounts, withOrderQuantity, withPriceInput,
  type PurchasePack,
} from "../../inline-pricing";
import {
  createEmptyPoLinePricingDraft, evaluatePoLinePricingDraft, type PoLinePricingEditorDraft,
} from "../../PoLinePricingEditor";

const now = new Date("2026-11-27T15:00:00.000Z");
const catalogLine = { catalogWrite: { mode: "upsert" as const }, quotedAt: null };
const sleeveCase = { label: "Case of 100 packs", pieces: 5000 };
const sleeves = createEmptyPoLinePricingDraft({ quantityPieces: "125000", unitPriceDollars: "0.0050" });

function view(source: PoLinePricingEditorDraft, basis: PoLinePricingBasis, pack: PurchasePack | null = null) {
  const result = priceView(source, basis, pack);
  if (!result) throw new Error(`Expected a ${basis} view for ${source.basis}`);
  return result;
}

describe("Inline PO product prices", () => {
  it("represents 125,000 sleeves as $0.0050 each, 25 cases at $25, or a $625 product total", () => {
    const byCase = view(sleeves, "per_purchase_uom", sleeveCase);
    const byTotal = view(byCase.draft, "extended_total");
    const byPiece = view(byTotal.draft, "per_piece");
    expect(byCase.draft).toMatchObject({ purchaseUom: sleeveCase.label, uomQuantity: "25", piecesPerUom: "5000" });
    expect([byPiece, byCase, byTotal].map(item => priceInputValue(item.draft))).toEqual(["0.0050", "25.0000", "625.00"]);
    for (const item of [byPiece, byCase, byTotal]) {
      expect(item.needsNewPrice).toBe(false);
      expect(inlineQuotePatch(item.draft, { quotedAt: null }, now)).toMatchObject({
        orderQty: 125000, unitCostMills: 50, totalProductCostCents: 62500, pricingSource: "manual",
      });
    }
    expect(byPiece.draft).toEqual(sleeves);
  });

  it("preserves raw unit-price input, extends the typed quantity, and dates only an undated catalog upsert", () => {
    const empty = createEmptyPoLinePricingDraft({ quantityPieces: "1000" });
    const priced = withPriceInput(empty, ".0250");
    expect(priceInputValue(empty)).toBe("");
    expect(priceInputValue(priced)).toBe(".0250");
    expect(inlineQuotePatch(priced, catalogLine, now)).toMatchObject({
      hasExplicitPricing: true, preserveLegacyPricing: false, pricingSource: "manual",
      orderQty: 1000, unitCostMills: 250, totalProductCostCents: 2500, quotedAt: "2026-11-27T00:00:00.000Z",
    });
    const resized = withOrderQuantity(priced, view(priced, "per_piece"), "2500");
    const patch = inlineQuotePatch(resized, { ...catalogLine, quotedAt: "2026-05-04T00:00:00.000Z" }, now);
    expect(patch).toMatchObject({ orderQty: 2500, unitCostMills: 250, totalProductCostCents: 6250 });
    expect(patch).not.toHaveProperty("quotedAt");
    expect(inlineQuotePatch(priced, { quotedAt: null }, now)).not.toHaveProperty("quotedAt");
    expect(priceView(resized, "per_purchase_uom", { label: "Case", pieces: 1000 })).toBeNull();
    expect(orderedPieces(resized)).toBe(2500);
  });

  it("keeps the purchase pack and rate independent from a different receiving configuration", () => {
    const quoted = view(sleeves, "per_purchase_uom", sleeveCase);
    expect(purchasePack(quoted.draft, { label: "Pack", pieces: 50 })).toEqual(sleeveCase);
    const resized = withOrderQuantity(quoted.draft, quoted, "26");
    const revised = withPriceInput(resized, "25.5000");
    expect(evaluatePoLinePricingDraft(revised).pricing).toEqual({
      basis: "per_purchase_uom", uomQuantity: 26, piecesPerUom: 5000,
      purchaseUom: sleeveCase.label, quotedCostMillsPerUom: 255000,
    });
    expect(inlineQuotePatch(revised, catalogLine, now)).toMatchObject({
      orderQty: 130000, unitCostMills: 51, totalProductCostCents: 66300,
    });
    expect(priceInputValue(quoted.draft)).toBe("25.0000");
  });

  it("resizes a supplier quote without changing its basis, rate or provenance", () => {
    const byCase = view(sleeves, "per_purchase_uom", sleeveCase);
    const byPiece = view(byCase.draft, "per_piece");
    const incomplete = withOrderQuantity(byCase.draft, byPiece, "12");
    expect(evaluatePoLinePricingDraft(incomplete).normalized).toBeNull();
    const resized = withOrderQuantity(incomplete, byPiece, "120000");
    expect(evaluatePoLinePricingDraft(resized).pricing).toMatchObject({
      basis: "per_purchase_uom", uomQuantity: 24, piecesPerUom: 5000, quotedCostMillsPerUom: 250000,
    });
    expect(withOrderQuantity(sleeves, byCase, "24")).toEqual({ ...sleeves, quantityPieces: "120000" });
    expect(withOrderQuantity(sleeves, view(sleeves, "extended_total"), "120000"))
      .toEqual({ ...sleeves, quantityPieces: "120000" });
    expect(quoteAmounts(resized)).not.toHaveProperty("pricingSource");
    const replacement = inlineQuotePatch(byPiece.draft, { ...catalogLine, pricingDraft: byCase.draft }, now);
    expect(replacement).toHaveProperty("catalogWrite", undefined);
  });

  it("requires a replacement rate when an exact total cannot be expressed per piece", () => {
    const source = withPriceInput(view(sleeves, "extended_total").draft, "625.01");
    const patch = inlineQuotePatch(source, catalogLine, now);
    expect(patch).toHaveProperty("catalogWrite", undefined);
    expect(patch).not.toHaveProperty("quotedAt");
    expect(patch).toMatchObject({ unitCostMills: 50, totalProductCostCents: 62501 });
    expect(evaluatePoLinePricingDraft(source).pricing).toEqual({
      basis: "extended_total", quantityPieces: 125000, quotedTotalCents: 62501,
    });
    const piece = view(source, "per_piece");
    expect(piece.needsNewPrice).toBe(true);
    expect(priceInputValue(piece.draft)).toBe("");
    expect(evaluatePoLinePricingDraft(piece.draft).pricing).toBeNull();
    expect(priceInputValue(source)).toBe("625.01");
  });

  it("does not treat an extension rounded to the nearest cent as an exact total quote", () => {
    const fractional = createEmptyPoLinePricingDraft({ quantityPieces: "3", unitPriceDollars: "0.0049" });
    expect(evaluatePoLinePricingDraft(fractional).normalized?.totalProductCostCents).toBe(1);
    expect(view(fractional, "extended_total")).toMatchObject({
      draft: { quotedTotalDollars: "" }, needsNewPrice: true,
    });
  });

  it.each([
    ["extended_total", "120000"], ["per_piece", "120000"], ["per_purchase_uom", "24"],
  ] as const)("clears a quantity-specific total when resizing in %s", (basis, quantity) => {
    const source = view(sleeves, "extended_total").draft;
    const resized = withOrderQuantity(source, view(source, basis, sleeveCase), quantity);
    expect(orderedPieces(resized)).toBe(120000);
    expect(priceInputValue(resized)).toBe("");
    expect(evaluatePoLinePricingDraft(resized).pricing).toBeNull();
    expect(priceInputValue(source)).toBe("625.00");
  });

  it("allows switching empty drafts and entering free goods without inventing a quote", () => {
    const empty = withPriceInput(sleeves, "");
    const total = view(empty, "extended_total");
    expect(priceInputValue(total.draft)).toBe("");
    expect(inlineQuotePatch(empty, catalogLine, now)).not.toHaveProperty("quotedAt");
    const free = withPriceInput(total.draft, "0.00");
    expect(view(free, "per_piece")).toMatchObject({ needsNewPrice: false, draft: { unitPriceDollars: "0.0000" } });
    expect(purchasePack(empty, sleeveCase)).toEqual(sleeveCase);
    expect(purchasePack(empty, { label: "Each", pieces: 1 })).toBeNull();
    expect(priceView(empty, "per_purchase_uom", null)).toBeNull();
  });

  it.each(["", "0", "-1", "1.2", "2e4", "2147483648"])("blocks invalid ordered pieces %j", quantityPieces => {
    const bad = { ...sleeves, quantityPieces };
    expect(orderedPieces(bad)).toBeNull();
    expect(priceView(bad, "extended_total", null)).toBeNull();
  });

  it("checks the database quantity limit after multiplying packs by pieces", () => {
    expect(orderedPieces({ ...sleeves, quantityPieces: "2147483647" })).toBe(2147483647);
    const byCase = view(sleeves, "per_purchase_uom", sleeveCase);
    expect(orderedPieces({ ...byCase.draft, uomQuantity: "429497" })).toBeNull();
  });

  it.each(["-0.01", "0.12345", "1e3", ".", "900719925474.0992"])("does not convert an invalid price %j", value => {
    const invalid = withPriceInput(sleeves, value);
    expect(priceInputValue(invalid)).toBe(value);
    expect(priceView(invalid, "extended_total", null)).toBeNull();
    expect(inlineQuotePatch(invalid, catalogLine, now)).not.toHaveProperty("quotedAt");
  });
});
