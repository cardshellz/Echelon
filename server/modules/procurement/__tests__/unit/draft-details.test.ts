import { describe, expect, it } from "vitest";
import { draftCommercialUpdate } from "../../domain/draft-details";

describe("purchase draft header and exact reconciliation", () => {
  it("retains unchanged historical freight even when today's Incoterms would not allow it", () => {
    expect(draftCommercialUpdate(400, undefined, "FOB", { shippingCostCents: 50, discountCents: 30 }))
      .toEqual({ patch: {}, totalCents: 420 });
  });
  it("clears a saved supplier charge and nullable fields without dropping other terms", () => {
    const changes = { shippingCostCents: 0, referenceNumber: null, shipToAddress: " Dock 2 " };
    expect(draftCommercialUpdate(400, { ...changes, expectedTotalCents: 425 }, "FOB", { shippingCostCents: 50, taxCents: 25 }))
      .toEqual({ patch: { ...changes, shipToAddress: "Dock 2" }, totalCents: 425 });
  });
  it.each([
    { shippingCostCents: 10, expectedTotalCents: 410 },
    { taxCents: 10, expectedTotalCents: 410 },
  ])("blocks incompatible charges", details => {
    expect(() => draftCommercialUpdate(400, details, "FOB")).toThrow(/Incoterms/);
  });
  it.each([
    { discountCents: 10, expectedTotalCents: 400 },
    { shippingCostCents: 10, expectedTotalCents: 400 },
    { taxCents: 10, expectedTotalCents: 400 },
  ])("requires an exact reviewed total", details => {
    expect(() => draftCommercialUpdate(400, details, "DDP")).toThrow(/differs/);
  });
  it.each([
    { discountCents: 401, expectedTotalCents: 0 },
    { taxCents: 1.4, expectedTotalCents: 401 },
    { shippingCostCents: -5, expectedTotalCents: 395 },
    { expectedTotalCents: 400, vendorId: 1 },
    { paymentTermsDays: 3651, expectedTotalCents: 400 },
  ])("rejects invalid or out-of-scope data", details => {
    expect(() => draftCommercialUpdate(400, details, "DDP")).toThrow();
  });
  it("supports a fully discounted order and refuses unsafe arithmetic", () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(draftCommercialUpdate(max, { discountCents: max, expectedTotalCents: 0 }, null).totalCents).toBe(0);
    expect(() => draftCommercialUpdate(max, { taxCents: 1, expectedTotalCents: max }, null)).toThrow(/integer range/);
    expect(() => draftCommercialUpdate(max + 1, undefined, null)).toThrow(/safe integer/);
  });
});
