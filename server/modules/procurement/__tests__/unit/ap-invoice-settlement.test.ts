import { describe, expect, it } from "vitest";
import { matchInvoiceSettlements, type MatchSource, type SettlementInvoice } from "../../domain/ap-invoice-settlement";
import { confirmedVariance } from "../../domain/procurement-variance-policy";

const invoice: SettlementInvoice = { id: 71, status: "approved", invoicedAmountCents: 200000, paidAmountCents: 0, creditedAmountCents: 0 };
const line: MatchSource = {
  invoiceId: 71, invoiceLineId: 72, lineNumber: 1, purchaseOrderId: 11, purchaseOrderLineId: 51,
  invoicedQty: 1000, acceptedQty: 980, orderedQty: 1000, invoiceUnitMills: 20000, orderUnitMills: 20000, lineCents: 200000,
  lineType: "product", linked: true, hasOrders: true, freight: false, approved: true, approvalOrder: "2026-09-10", voided: false,
};
function evaluate(document: Partial<SettlementInvoice> = {}, items: MatchSource[] = [line]) {
  return matchInvoiceSettlements([{ ...invoice, ...document }], items).get(invoice.id)!;
}

describe("invoice settlement projection", () => {
  it("keeps quantity, price and payment facts separate at the smallest unit", () => {
    const result = evaluate({ status: "partially_paid", paidAmountCents: 60000, creditedAmountCents: 123 },
      [{ ...line, invoiceUnitMills: 20001 }]);
    expect(result).toMatchObject({
      approvedCents: 196000, payableCents: 135877, heldCents: 4000, hasPriceVariance: true,
      lines: [{ matchedQty: 980, heldQty: 20, differenceMills: 1 }],
    });
  });

  it("partitions a rounded line exactly and cannot overpay the final cent", () => {
    const third = { ...line, invoicedQty: 3, acceptedQty: 2, lineCents: 101 };
    expect(evaluate({ invoicedAmountCents: 101 }, [third])).toMatchObject({ payableCents: 67, heldCents: 34 });
    const maximum = Number.MAX_SAFE_INTEGER;
    const partial = evaluate({ invoicedAmountCents: maximum }, [{ ...third, lineCents: maximum }]);
    expect(partial.payableCents).toBe(Number(BigInt(maximum) * BigInt(2) / BigInt(3)));
    expect(partial.payableCents + partial.heldCents).toBe(maximum);
  });

  it("keeps a manual dispute closed as later quantities arrive", () => {
    expect(evaluate({ status: "disputed", paidAmountCents: 10000 }, [{ ...line, acceptedQty: 1000 }]))
      .toMatchObject({ payableCents: 0, heldCents: 190000 });
    expect(evaluate({ status: "received" })).toMatchObject({ payableCents: 0, approvedCents: 196000 });
    expect(evaluate({ status: "paid", paidAmountCents: 200000 })).toMatchObject({ payableCents: 0, heldCents: 0 });
    expect(evaluate({ status: "voided", invoicedAmountCents: -1 })).toMatchObject({ payableCents: 0, heldCents: 0 });
  });

  it("uses each accepted piece only once across paid, open and split bills, independent of read order", () => {
    const paid = { ...line, invoiceLineId: 90, invoiceId: 73, invoicedQty: 600, lineCents: 120000, approvalOrder: "2026-09-01" };
    const first = { ...line, invoicedQty: 300, lineCents: 60000 };
    const second = { ...line, invoiceLineId: 82, lineNumber: 2, invoicedQty: 100, lineCents: 20000 };
    const draft = { ...paid, invoiceId: 42, invoiceLineId: 43, approved: false, approvalOrder: null };
    const items = [first, second, draft, paid];
    const result = evaluate({ invoicedAmountCents: 80000 }, items);
    expect(result).toEqual(evaluate({ invoicedAmountCents: 80000 }, [...items].reverse()));
    expect(result).toMatchObject({ approvedCents: 76000, heldCents: 4000,
      lines: [{ matchedQty: 300, heldQty: 0 }, { matchedQty: 80, heldQty: 20 }] });
    expect(evaluate({ invoicedAmountCents: 80000 }, [first, second, draft, { ...paid, voided: true }]).payableCents).toBe(80000);
  });

  it("separates orders and honors signed commercial adjustments without requiring physical receipt", () => {
    const fee = { ...line, invoiceLineId: 73, lineNumber: 2, purchaseOrderId: 12, purchaseOrderLineId: 52,
      acceptedQty: 0, lineType: "fee" as const, invoicedQty: 1, orderedQty: 1, lineCents: 500 };
    const discount = { ...fee, invoiceLineId: 74, lineNumber: 3, purchaseOrderLineId: 53,
      lineType: "discount" as const, invoiceUnitMills: -10000, orderUnitMills: -10000, lineCents: -100 };
    expect(evaluate({ invoicedAmountCents: 200400 }, [line, fee, discount])).toMatchObject({
      payableCents: 196400, heldCents: 4000, lines: [{ purchaseOrderId: 11 }, { purchaseOrderId: 12,
        heldCents: 0, basis: "commercial" }, { purchaseOrderId: 12, approvedCents: -100 }],
    });
  });

  it("distinguishes standalone supplier services and detached order evidence", () => {
    const manual = { ...line, purchaseOrderId: null, purchaseOrderLineId: null, orderUnitMills: null,
      lineType: null, linked: false, hasOrders: false };
    expect(evaluate({}, [manual])).toMatchObject({ payableCents: 200000, lines: [{ basis: "manual" }] });
    expect(evaluate({}, [{ ...manual, hasOrders: true }])).toMatchObject({ payableCents: 0, lines: [{ basis: "missing_link" }] });
    expect(evaluate({}, [{ ...manual, hasOrders: true, freight: true }])).toMatchObject({ payableCents: 200000, lines: [{ basis: "commercial" }] });
    expect(evaluate({}, [{ ...line, linked: false }]).payableCents).toBe(0);
    expect(evaluate({}, [{ ...line, acceptedQty: 0 }]).payableCents).toBe(0);
    expect(evaluate({ invoicedAmountCents: 0 }, [{ ...line, lineCents: 0 }]).payableCents).toBe(0);
  });

  it("distinguishes missing PO lines from a standalone header even after a partial payment", () => {
    const partial = { ...invoice, status: "partially_paid", paidAmountCents: 120000 };
    const linked = matchInvoiceSettlements([partial], [], { linkedWithoutLines: new Set([71]), reviewedShares: [] }).get(71)!;
    const standalone = evaluate(partial, []);
    expect(linked).toMatchObject({ sourceIssue: "missing_order_lines", payableCents: 0, heldCents: 80000 });
    expect(standalone).toMatchObject({ payableCents: 80000, heldCents: 0 });
    expect(standalone.sourceIssue).toBeUndefined();
    expect(linked.version).not.toBe(standalone.version);
  });

  it.each([10000, -10000])("requires exact reviewed shares before matching a signed header difference of %i cents", cents => {
    const bill = { ...invoice, invoicedAmountCents: invoice.invoicedAmountCents + cents };
    expect(evaluate(bill)).toMatchObject({ sourceIssue: "unverified_header", payableCents: 0, heldCents: bill.invoicedAmountCents });
    const withShare = (amountMills: number) => matchInvoiceSettlements([bill], [line], {
      linkedWithoutLines: new Set(), reviewedShares: [{ lineId: line.invoiceLineId, amountMills }],
    }).get(71)!;
    expect(withShare(cents * 100 - 100).sourceIssue).toBe("unverified_header");
    expect(() => withShare(cents * 100 + 1)).toThrow("whole cents");
    const current = withShare(cents * 100);
    expect(current.sourceIssue).toBeUndefined();
    expect(current.payableCents).toBe(cents > 0 ? 205800 : 186200);
    expect(current.payableCents + current.heldCents).toBe(bill.invoicedAmountCents);
    expect(current.lines[0].invoiceUnitMills).toBe(line.invoiceUnitMills);
  });

  it("rejects invalid financial inputs", () => {
    expect(() => evaluate({ paidAmountCents: 0.1 })).toThrow();
    expect(() => evaluate({ invoicedAmountCents: Number.MAX_SAFE_INTEGER + 1 })).toThrow();
    expect(() => evaluate({}, [{ ...line, acceptedQty: -1 }])).toThrow();
  });

  it("requires explicit decisions for every variance without a tolerance threshold", () => {
    for (const kind of ["excessReceipt", "invoicePrice"] as const) {
      expect(confirmedVariance(kind, false)).toBe(false);
      expect(confirmedVariance(kind, "yes")).toBe(false);
      expect(confirmedVariance(kind, true)).toBe(true);
    }
    expect(confirmedVariance("shortClose", true)).toBe(false);
    expect(confirmedVariance("shortClose", "  ")).toBe(false);
    expect(confirmedVariance("shortClose", "Supplier closed the balance")).toBe(true);
  });
});
