import { describe, expect, it } from "vitest";
import type { WorkspaceCostComponents } from "@shared/procurement/workspace";
import { summarizeComponents } from "@/features/procurement/unit-cost-components";
import { orderSectionHref } from "@/features/procurement/OrderWorkspaceLinks";
import { procurementTabHref, procurementChildHref, procurementBackHref } from "../../procurement-navigation";

const order: WorkspaceCostComponents = {
  status: "estimate", source: "order", pieces: 250000, productCents: 247500, packagingCents: 14400,
  inboundCents: 25000, adjustmentCents: 0, landedCents: 286900,
};
const included: WorkspaceCostComponents = {
  ...order, packagingCents: 0, packagingIncluded: true, landedCents: 272500,
};
describe("summarizeComponents", () => {
  it("totals whole cents across price bases and keeps an explicit adjustment", () => {
    const credit = { ...included, adjustmentCents: -100, landedCents: 272400 };
    expect(summarizeComponents([order, credit])).toMatchObject({
      columns: ["productCents", "packagingCents", "adjustmentCents", "inboundCents", "landedCents"],
      totals: [495000, 14400, -100, 50000, 559300], pending: false, review: false, included: false,
    });
  });
  it("distinguishes included, zero, pending and missing", () => {
    expect(summarizeComponents([included]).included).toBe(true);
    expect(summarizeComponents([{ ...included, packagingIncluded: undefined }]).included).toBe(false);
    expect(summarizeComponents([order, { ...order, status: "shipping_pending", inboundCents: null, landedCents: null }]))
      .toMatchObject({ totals: [495000, 28800, null, null], pending: true, review: false });
    expect(summarizeComponents([order, undefined])).toMatchObject({ totals: [null, null, null, null], review: true });
    expect(summarizeComponents([{ ...order, status: "review_required", landedCents: null }]).review).toBe(true);
  });
  it("excludes cancelled lines and fails closed on overflow", () => {
    const cancelled: WorkspaceCostComponents = { status: "cancelled", source: "order", pieces: null, productCents: null,
      packagingCents: null, inboundCents: null, adjustmentCents: null, landedCents: null };
    expect(summarizeComponents([cancelled]).hasLiveLines).toBe(false);
    expect(summarizeComponents([cancelled, order]).totals).toEqual([247500, 14400, 25000, 286900]);
    const max = { ...included, productCents: Number.MAX_SAFE_INTEGER, landedCents: Number.MAX_SAFE_INTEGER, inboundCents: 0 };
    expect(summarizeComponents([max, order])).toMatchObject({ totals: [null, 14400, 25000, null], review: true });
  });
});

describe("order section links", () => {
  const path = "/procurement/orders/17";
  it("changes only this order, clearing one-time focus and keeping expanded rows", () => {
    expect(orderSectionHref("17", path, "expanded=1&focus=old", "/purchase-orders/17?tab=payments"))
      .toBe(path + "?expanded=1&tab=invoices");
    expect(orderSectionHref("17", path, "", "/purchase-orders/17?tab=lifecycle&review=costing"))
      .toBe(path + "?tab=costs&review=costing");
    expect(procurementTabHref(path, "tab=costs&review=costing&focus=old", "lines")).toBe(path + "?tab=lines");
    for (const href of ["/purchase-orders/18?tab=payments", "/purchase-orders/17/edit", "/ap-invoices/17", "/purchase-orders/17?tab=unknown"]) {
      expect(orderSectionHref("17", path, "", href)).toBeNull();
    }
  });
  it("returns from a shipment to the unit cost tab", () => {
    const destination = procurementChildHref(path, "tab=costs&expanded=1", "/shipments/42?tab=lines");
    const query = destination.split("?")[1];
    expect(new URL(procurementBackHref(query, "/purchase-orders"), "https://example.test").searchParams.get("tab")).toBe("costs");
  });
});
