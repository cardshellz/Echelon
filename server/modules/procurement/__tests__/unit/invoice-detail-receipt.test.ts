import { describe, expect, it } from "vitest";
import { makeLines } from "../../../../../test/fixtures/jin-ou-order-status";
import { matchInvoiceSettlements, type MatchSource } from "../../domain/ap-invoice-settlement";
import { awaitingReceiptLines, type InvoiceReceiptEvidence } from "../../domain/invoice-detail-receipt";

const purchase: InvoiceReceiptEvidence = {
  orderStatus: "approved", physicalStatus: "draft", lineStatus: "open",
  ordered: 100, received: 0, cancelled: 0, returned: 0,
  invoiceLineTotalCents: 10000, poLineTotalCents: 10000,
};
const line: MatchSource = {
  invoiceId: 71, invoiceLineId: 72, lineNumber: 1, purchaseOrderId: 11, purchaseOrderLineId: 51,
  invoicedQty: 100, acceptedQty: 0, orderedQty: 100, invoiceUnitMills: 10000, orderUnitMills: 10000, lineCents: 10000,
  lineType: "product", linked: true, hasOrders: true, freight: false, approved: true, approvalOrder: null, voided: false,
};

function waiting(evidence: Partial<InvoiceReceiptEvidence> = {}, items: MatchSource[] = [line], status = "partially_paid") {
  const invoice = { id: 71, status, invoicedAmountCents: 10000, paidAmountCents: 3000, creditedAmountCents: 0 };
  const settlement = matchInvoiceSettlements([invoice], items).get(invoice.id)!;
  const result = awaitingReceiptLines(status, settlement, items, [{
    id: line.invoiceLineId, purchaseOrderLineId: line.purchaseOrderLineId, receiptEvidence: { ...purchase, ...evidence },
  }]);
  return [...result];
}

describe("invoice detail receipt progress", () => {
  it("classifies all 12 JIN OU lines as awaiting receipt while preserving the entire unpaid hold", () => {
    const invoice = { id: 71, status: "partially_paid", invoicedAmountCents: 3567580, paidAmountCents: 1070274, creditedAmountCents: 0 };
    const items = makeLines("before");
    const sources = items.map(item => ({
      ...line, invoiceLineId: item.id, lineNumber: item.lineNumber, purchaseOrderLineId: item.id,
      invoicedQty: item.orderQty, acceptedQty: item.receivedQty, orderedQty: item.orderQty,
      invoiceUnitMills: item.unitCostMills, orderUnitMills: item.unitCostMills, lineCents: item.lineTotalCents,
    }));
    const details = items.map(item => ({
      id: item.id, purchaseOrderLineId: item.id,
      receiptEvidence: { ...purchase, ordered: item.orderQty, received: item.receivedQty,
        invoiceLineTotalCents: item.lineTotalCents, poLineTotalCents: item.lineTotalCents },
    }));
    const settlement = matchInvoiceSettlements([invoice], sources).get(invoice.id)!;
    expect(awaitingReceiptLines(invoice.status, settlement, sources, details).size).toBe(12);
    expect(settlement.lines.reduce((sum, row) => sum + row.heldQty, 0)).toBe(632900);
    expect(settlement).toMatchObject({ payableCents: 0, heldCents: 2497306, hasPriceVariance: false });
  });

  it("distinguishes ordinary billing before delivery and remaining pieces on an open order", () => {
    expect(waiting()).toEqual([72]);
    expect(waiting({ orderStatus: "placed", physicalStatus: "placed" })).toEqual([72]);
    expect(waiting({ lineStatus: "partially_received", received: 40 }, [{ ...line, acceptedQty: 40 }])).toEqual([72]);
    expect(waiting({ received: 100 }, [{ ...line, acceptedQty: 100 }])).toEqual([]);
  });

  it.each([
    { orderStatus: "closed" }, { orderStatus: "draft" }, { physicalStatus: "cancelled" },
    { physicalStatus: "short_closed" }, { physicalStatus: "unknown" }, { lineStatus: "closed" },
    { cancelled: 1 }, { cancelled: null }, { received: null }, { received: 1 }, { returned: 1 },
    { poLineTotalCents: 9999 }, { poLineTotalCents: null },
  ])("requires an open, verified commitment for %j", evidence => {
    expect(waiting(evidence)).toEqual([]);
  });

  it("preserves disputes, price and source issues, and rejects unverified or excessive competing claims", () => {
    for (const status of ["disputed", "voided"]) expect(waiting({}, [line], status)).toEqual([]);
    expect(waiting({}, [{ ...line, invoiceUnitMills: 10001 }])).toEqual([]);
    expect(waiting({}, [{ ...line, lineCents: 9000 }])).toEqual([]);
    expect(waiting({}, [{ ...line, linked: false }])).toEqual([]);
    const sibling = { ...line, invoiceId: 75, invoiceLineId: 76, invoicedQty: 1 };
    expect(waiting({}, [line, sibling])).toEqual([]);
    expect(waiting({}, [line, { ...sibling, voided: true }])).toEqual([72]);
    expect(waiting({}, [line, { ...sibling, linked: false, invoicedQty: 0 }])).toEqual([]);
    expect(waiting({}, [line, { ...sibling, invoicedQty: Number.MAX_SAFE_INTEGER }])).toEqual([]);
  });
});
