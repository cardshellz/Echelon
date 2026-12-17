import { describe, expect, it } from "vitest";
import type { PoLandedCostRecord } from "@shared/procurement/po-landed-cost";
import { directChargeInvoiceApprovalInputSchema, directChargeInvoicePreviewInputSchema } from "@shared/procurement/direct-charge-invoice";
import { isStandaloneSettlement, reviewChargeBill, type ChargeBill } from "../../domain/direct-charge-invoice";
import { matchInvoiceSettlements } from "../../domain/ap-invoice-settlement";
import { projectPaymentBalance } from "../../domain/ap-payment-balance";
import type { CompletionPayment } from "../../domain/ap-completion-evidence";

function evidence(amount: number) {
  const header = { id: 10, vendorId: 6, currency: "USD", status: "approved",
    invoicedAmountCents: amount, paidAmountCents: 0, creditedAmountCents: 0, balanceCents: amount };
  const bill: ChargeBill = {
    option: { invoiceId: 10, invoiceNumber: "F-10", vendorId: 6, vendorName: "Carrier", amountCents: amount, status: "approved" },
    document: { ...header, claims: [], inboundShipmentId: null, priceReview: null, credits: [], lines: [],
      match: matchInvoiceSettlements([header], []).get(10)! },
    version: "original", payments: [],
  };
  const order = { id: 20, poNumber: "Order-20", version: "initial" };
  const charge: PoLandedCostRecord = {
    id: 21, purchaseOrderId: 20, costType: "freight", amountCents: amount, allocationMethod: "by_value", currency: "USD",
    vendorId: null, vendorName: null, vendorInvoiceId: null, invoiceNumber: " f-10 ", description: null, notes: null,
    costDate: null, createdAt: "2026-01-01", createdBy: null, updatedAt: "2026-01-01",
  };
  return { order, charge, bill };
}

const request = { purchaseOrderId: 20, chargeIds: [21] };

describe("Direct purchase charges use AP's verified whole-bill authority", () => {
  it.each([1, Number.MAX_SAFE_INTEGER])("binds %d exact cents to the bill, actor, order and charge versions", amount => {
    const { order, charge, bill } = evidence(amount);
    const before = structuredClone({ order, charge, bill });
    const preview = reviewChargeBill(order, [charge], request, bill, "approver");
    expect(preview.amountCents).toBe(amount);
    expect(preview.charges[0].vendorId).toBeNull();
    const changed = [
      reviewChargeBill(order, [charge], request, bill, "another"),
      reviewChargeBill({ ...order, version: "amended" }, [charge], request, bill, "approver"),
      reviewChargeBill(order, [{ ...charge, updatedAt: "2026-01-02" }], request, bill, "approver"),
      reviewChargeBill(order, [charge], request, { ...bill, version: "corrected" }, "approver"),
    ];
    expect(new Set(changed.map(row => row.previewVersion).concat(preview.previewVersion)).size).toBe(5);
    expect({ order, charge, bill }).toEqual(before);
  });

  it("rejects missing, stale or invalid settlement authority and every conflicting claim", () => {
    const { bill } = evidence(100);
    expect(isStandaloneSettlement(bill.document, [])).toBe(true);
    for (const status of ["received", "disputed", "voided", "paid", "partially_paid"]) {
      expect(isStandaloneSettlement({ ...bill.document, status }, [])).toBe(false);
    }
    for (const amount of [0, -1, Number.MAX_SAFE_INTEGER + 1]) {
      expect(isStandaloneSettlement({ ...bill.document, invoicedAmountCents: amount }, [])).toBe(false);
    }
    for (const kind of ["order", "direct", "shipment"] as const) {
      expect(isStandaloneSettlement({ ...bill.document, claims: [{ invoiceId: 10, sourceId: 21, ownerId: 20, kind }] }, [])).toBe(false);
    }
    expect(isStandaloneSettlement({ ...bill.document, inboundShipmentId: 70 }, [])).toBe(false);
    expect(isStandaloneSettlement({ ...bill.document, lines: [{ id: 1, lineTotalCents: 100, freightCostId: 2 }] }, [])).toBe(false);
  });

  it("reconciles partial cash but never grants an unrelated PO advance or another vendor's spend", () => {
    const { bill } = evidence(100);
    const invoice = { ...bill.document, status: "partially_paid", paidAmountCents: 20, balanceCents: 80 };
    const header = { id: 15, vendorId: 6, currency: "USD", status: "completed", totalAmountCents: 20 };
    const balance = projectPaymentBalance(header, [{
      id: 16, apPaymentId: 15, vendorInvoiceId: 10, appliedAmountCents: 20,
      invoiceVendorId: 6, invoiceCurrency: "USD", invoiceStatus: "partially_paid",
    }]);
    const payment: CompletionPayment = { ...header, balance, advanceOrderId: null,
      applications: [{ id: 16, invoiceId: 10, appliedAmountCents: 20 }] };
    expect(isStandaloneSettlement(invoice, [payment])).toBe(true);
    expect(isStandaloneSettlement(invoice, [{ ...payment, advanceOrderId: 20 }])).toBe(false);
    expect(isStandaloneSettlement(invoice, [{ ...payment, vendorId: 4 }])).toBe(false);
    expect(isStandaloneSettlement(invoice, [payment, payment])).toBe(false);
  });

  it("never accepts duplicate IDs, unconfirmed actions or client-supplied payment amounts", () => {
    expect(directChargeInvoicePreviewInputSchema.safeParse({ ...request, chargeIds: [21, 21] }).success).toBe(false);
    expect(directChargeInvoicePreviewInputSchema.safeParse({ ...request, amountCents: 100 }).success).toBe(false);
    expect(directChargeInvoiceApprovalInputSchema.safeParse({
      ...request, approvalConfirmed: false, previewVersion: "a".repeat(64), reason: "Supplier advised",
    }).success).toBe(false);
  });
});
