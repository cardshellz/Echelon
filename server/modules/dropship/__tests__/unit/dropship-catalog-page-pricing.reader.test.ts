import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import type { DropshipProductCost } from "../../application/dropship-product-cost";
import { createPgCatalogPagePricingReader } from "../../infrastructure/dropship-catalog-page-pricing.reader";

const fixedCost: DropshipProductCost = {
  status: "available", unitCostCents: 750, planId: "a", source: "variant_fixed_price", overrideId: "override",
  issue: null, retailPriceCents: null, discountBps: null,
};
const input = { vendorId: 10, productVariantIds: [10] };

function fixture() {
  const query = vi.fn().mockResolvedValue({ rows: [{ id: 10, retail_cents: 1000 }] });
  const loadProductCosts = vi.fn().mockResolvedValue(new Map([[10, fixedCost]]));
  const warn = vi.fn();
  const reader = createPgCatalogPagePricingReader({ query } as unknown as Pool, { loadProductCosts }, { warn });
  return { reader, query, loadProductCosts, warn };
}

describe("vendor catalog page pricing", () => {
  it("skips both reads for an empty page", async () => {
    const { reader, query, loadProductCosts } = fixture();
    expect(await reader.loadPagePricing({ vendorId: 10, productVariantIds: [] })).toEqual(new Map());
    expect(query).not.toHaveBeenCalled();
    expect(loadProductCosts).not.toHaveBeenCalled();
  });

  it("keeps fixed costs vendor-specific and does not overwrite the cost basis", async () => {
    const { reader, loadProductCosts, warn } = fixture();
    const alternate: DropshipProductCost = { ...fixedCost, planId: "b", unitCostCents: 800,
      source: "plan_percent", overrideId: null, retailPriceCents: 1600, discountBps: 5000 };
    loadProductCosts.mockImplementation(async ({ vendorId }: { vendorId: number }) =>
      new Map([[10, vendorId === 10 ? fixedCost : alternate]]));
    const [first, second] = await Promise.all([
      reader.loadPagePricing(input), reader.loadPagePricing({ ...input, vendorId: 11 }),
    ]);
    expect(first.get(10)).toEqual({ unitCostCents: 750, retailPriceCents: 1000 });
    expect(second.get(10)).toEqual({ unitCostCents: 800, retailPriceCents: 1600 });
    expect(fixedCost.retailPriceCents).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["cost", "retail", "both"])("preserves available pricing on %s failure", async source => {
    const { reader, query, loadProductCosts, warn } = fixture();
    if (source !== "retail") loadProductCosts.mockRejectedValueOnce(new Error("cost unavailable"));
    if (source !== "cost") query.mockRejectedValueOnce(new Error("retail unavailable"));
    expect((await reader.loadPagePricing(input)).get(10)).toEqual({
      unitCostCents: source === "retail" ? 750 : null,
      retailPriceCents: source === "cost" ? 1000 : null,
    });
    expect(warn).toHaveBeenCalledTimes(source === "both" ? 2 : 1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/cost unavailable|retail unavailable/);
    for (const failed of source === "both" ? ["cost", "retail"] : [source]) {
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({
        code: "DROPSHIP_CATALOG_PAGE_PRICING_UNAVAILABLE",
        context: expect.objectContaining({ vendorId: 10, source: failed }),
      }));
    }
  });
});
