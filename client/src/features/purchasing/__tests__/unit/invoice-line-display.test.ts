import { describe, expect, it } from "vitest";
import type { InvoiceSettlement } from "@shared/procurement/ap-invoice-settlement";
import { invoiceLineDisplay, invoiceLineSummary, invoiceMatchSummary, type InvoiceTableLine } from "../../invoice-line-display";

const line: InvoiceTableLine = {
  id: 1, lineNumber: 2, sku: null, productName: "Clear holder", description: null,
  qtyInvoiced: 100000, qtyOrdered: 100000, qtyReceived: 100000, unitCostMills: 580,
  unitCostCents: 6, lineTotalCents: 638500, purchaseOrderLineId: 15, freightCostId: null,
  matchStatus: "matched", costComponentEvidence: null,
  poQuantities: { status: "current", purchaseOrderId: 7, purchaseOrderLineId: 15, orderedQty: 100000, receivedQty: 100000 },
  poComparison: { sku: "ORDER-SKU", unitCostMills: 580, lineTotalCents: 638500, productCents: 580000, packagingCents: 58500, suggestedCosts: null },
};

describe("invoice line comparison", () => {
  const waiting: InvoiceTableLine = {
    ...line, currentMatchStatus: "over_billed", awaitingReceipt: true,
    poQuantities: { status: "current", purchaseOrderId: 7, purchaseOrderLineId: 15, orderedQty: 100000, receivedQty: 0 },
  };
  const delivery: InvoiceSettlement = {
    approvedCents: 0, payableCents: 0, heldCents: 638500, hasPriceVariance: false, version: "a".repeat(64),
    lines: [{ invoiceLineId: 1, lineNumber: 2, purchaseOrderId: 7, purchaseOrderLineId: 15, basis: "accepted",
      invoicedQty: 100000, acceptedQty: 0, matchedQty: 0, heldQty: 100000, approvedCents: 0, heldCents: 638500,
      invoiceUnitMills: 580, orderUnitMills: 580, differenceMills: 0 }],
  };

  it("condenses only current AP-confirmed waits and keeps unrelated discrepancies visible", () => {
    expect(invoiceLineDisplay(waiting, "USD")).toMatchObject({ issue: null, needsCorrection: false });
    expect(invoiceMatchSummary(delivery, [waiting])).toEqual({ waiting: true, issues: [] });
    const changed = { ...delivery.lines[0], invoiceLineId: 2, differenceMills: 1 };
    expect(invoiceMatchSummary({ ...delivery, lines: [...delivery.lines, changed] }, [waiting]))
      .toEqual({ waiting: true, issues: [changed] });
    expect(invoiceLineDisplay({ ...waiting, currentMatchStatus: "price_discrepancy" }, "USD")).toMatchObject({
      issue: "Price Mismatch", needsCorrection: true,
    });
    expect(invoiceMatchSummary({ ...delivery, sourceIssue: "unverified_header" }, [waiting]).issues).toEqual(delivery.lines);
  });

  it("does not suppress a hold based on old, missing or contradictory receipt evidence", () => {
    for (const stale of [
      { ...waiting, awaitingReceipt: undefined }, { ...waiting, awaitingReceipt: false },
      { ...waiting, poQuantities: { status: "unavailable" as const } }, { ...waiting, purchaseOrderLineId: 100 },
    ]) {
      expect(invoiceLineDisplay(stale, "USD")).toMatchObject({ issue: "Over-billed", needsCorrection: true });
      expect(invoiceMatchSummary(delivery, [stale])).toEqual({ waiting: false, issues: delivery.lines });
    }
    expect(invoiceMatchSummary(delivery, [{ ...waiting, qtyInvoiced: 1 }]).issues).toEqual(delivery.lines);
    expect(invoiceMatchSummary(delivery, []).issues).toEqual(delivery.lines);
  });

  it("shows the full per-piece amount and fallback PO identifier without a matched warning", () => {
    expect(invoiceLineDisplay(line, "USD")).toMatchObject({
      sku: "ORDER-SKU", unit: "$0.063850", amount: "$6,385.00", quantity: "100,000", issue: null, variance: null,
    });
    expect(invoiceLineDisplay({ ...line, sku: "BILLED" }, "USD").sku).toBe("BILLED");
  });

  it("retains a significant sixth decimal on the bill when the PO view rounds to five", () => {
    const billed = { ...line, qtyInvoiced: 250000, lineTotalCents: 261900 };
    expect(invoiceLineDisplay(billed, "USD")).toMatchObject({
      unit: "$0.010476", amount: "$2,619.00", quantity: "250,000",
    });
  });

  it("labels a comparable holder variance once, using the full line instead of the recorded product rate", () => {
    const holder = {
      ...line, qtyInvoiced: 25000, unitCostMills: 5023, lineTotalCents: 1338750, currentMatchStatus: "price_discrepancy",
      poQuantities: { status: "current" as const, purchaseOrderId: 7, purchaseOrderLineId: 15, orderedQty: 25000, receivedQty: 25000 },
      poComparison: { sku: "HOLDER", unitCostMills: 5000, productCents: 1250000, packagingCents: 0, lineTotalCents: 1250000, suggestedCosts: null },
    };
    expect(invoiceLineDisplay(holder, "USD")).toMatchObject({
      sku: "HOLDER", unit: "$0.5355", amount: "$13,387.50", variance: "+$887.50 vs PO", needsCorrection: true, issue: null,
    });
    expect(invoiceLineDisplay({ ...holder, lineTotalCents: 1250000 }, "USD")).toMatchObject({
      unit: "$0.5000", variance: null, issue: "Product price $0.5023 vs PO $0.5000",
    });
    expect(invoiceLineDisplay({ ...holder, lineTotalCents: 1249999 }, "USD").variance).toBe("-$0.01 vs PO");
    expect(invoiceLineDisplay({ ...holder, qtyInvoiced: 12500 }, "USD")).toMatchObject({ variance: null, issue: "Price Mismatch" });
  });

  it("avoids amount or SKU claims on a broken or stale PO link", () => {
    for (const poQuantities of [
      undefined, { status: "unavailable" as const },
      { status: "current" as const, purchaseOrderId: 7, purchaseOrderLineId: 50, orderedQty: 100000, receivedQty: 100000 },
    ]) {
      const display = invoiceLineDisplay({ ...line, poQuantities, lineTotalCents: 638501 }, "USD");
      expect(display).toMatchObject({ variance: null, sku: null });
      expect(display.quantities?.status).not.toBe("current");
    }
  });

  it("uses invoice currency and preserves signed standalone charges without floating-point scaling", () => {
    const credit = { ...line, purchaseOrderLineId: null, unitCostCents: -55, unitCostMills: null, lineTotalCents: -55 };
    expect(invoiceLineDisplay(credit, "USD")).toMatchObject({ amount: "-$0.55", unit: "-$0.5500", variance: null, sku: null });
    expect(invoiceLineDisplay(credit, "EUR")).toMatchObject({ amount: "-0.55 EUR", unit: "-0.5500 EUR" });
    expect(invoiceLineDisplay({ ...credit, unitCostCents: Number.MIN_SAFE_INTEGER }, "USD").unit).toBe("-$90,071,992,547,409.9100");
  });

  it("distinguishes missing, zero, and excessive totals without misleading unit prices", () => {
    expect(invoiceLineDisplay({ ...line, qtyInvoiced: 0 }, "USD").unit).toBe("—");
    expect(invoiceLineSummary([{ ...line, lineTotalCents: 0 }], "USD").amount).toBe("$0.00");
    expect(invoiceLineSummary([line, { ...line, lineTotalCents: Number.MAX_SAFE_INTEGER }], "USD").amount).toBe("Not recorded");
    expect(invoiceLineSummary([{ ...line, qtyInvoiced: Number.NaN, lineTotalCents: Number.NaN }], "USD"))
      .toEqual({ quantity: "Unavailable", amount: "Not recorded" });
    expect(invoiceLineSummary([line, line], "USD")).toEqual({ quantity: "200,000", amount: "$12,770.00" });
  });
});
