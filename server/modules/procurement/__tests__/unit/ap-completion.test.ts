import { describe, expect, it } from "vitest";
import { assessApCompletion, assessApCompletionWithProgress, unresolvedApCompletion } from "../../domain/ap-completion";
import type { ApCompletionEvidence } from "../../domain/ap-completion-evidence";
import { matchInvoiceSettlements } from "../../domain/ap-invoice-settlement";
import { projectPaymentBalance } from "../../domain/ap-payment-balance";
import { attributedPoFinancialEvidence, headerSettlementTargets } from "../../domain/po-reviewed-financial-evidence";

function fixture(amount = 20000, qty = 100, accepted = 100): ApCompletionEvidence {
  const invoice = { id: 71, status: "paid", vendorId: 5, currency: "USD", invoicedAmountCents: amount,
    paidAmountCents: amount, creditedAmountCents: 0, balanceCents: 0 };
  const line = { id: 72, purchaseOrderId: 10, purchaseOrderLineId: 21, freightCostId: null, lineTotalCents: amount };
  const match = matchInvoiceSettlements([invoice], [{
    invoiceId: 71, invoiceLineId: 72, lineNumber: 1, invoicedQty: qty, lineCents: amount, invoiceUnitMills: 20000,
    purchaseOrderLineId: 21, purchaseOrderId: 10, orderUnitMills: 20000, acceptedQty: accepted,
    orderedQty: 100, lineType: "product", linked: true, hasOrders: true, freight: false, approved: true,
    approvalOrder: null, voided: false,
  }]).get(71)!;
  const payment = { id: 91, vendorId: 5, currency: "USD", status: "completed", totalAmountCents: amount };
  const allocation = { id: 92, apPaymentId: 91, vendorInvoiceId: 71, appliedAmountCents: amount,
    invoiceVendorId: 5, invoiceCurrency: "USD", invoiceStatus: "paid" };
  const paymentProof = { allocationId: 92, paymentId: 91, paymentVendorId: 5,
    paymentCurrency: "USD", paymentStatus: "completed", appliedAmountCents: amount };
  return {
    source: { purchaseOrderId: 10, vendorId: 5, currency: "USD", invoices: [{ ...invoice, lines: [line],
      links: [{ purchaseOrderId: 10, purchaseOrderVendorId: 5, purchaseOrderCurrency: "USD" }],
      payments: amount ? [paymentProof] : [] }] },
    invoices: [{ ...invoice, match, lines: [line], priceReview: null, inboundShipmentId: null, credits: [],
      claims: [{ invoiceId: 71, sourceId: 1, ownerId: 10, kind: "order" }] }],
    lines: [{ id: 21, orderQty: 100, receivedQty: accepted, lineType: "product", cancelledQty: 0,
      status: "received", closeShortReason: null, lineTotalCents: amount }],
    payments: amount ? [{ ...payment, advanceOrderId: null, balance: projectPaymentBalance(payment, [allocation]),
      applications: [{ id: 92, invoiceId: 71, appliedAmountCents: amount }] }] : [],
    credits: [], departures: [], charges: [], ambiguousShipment: false, returns: [],
  };
}

const codes = (input: ApCompletionEvidence) => assessApCompletion(input).issues.map(row => row.code);

describe("AP completion requires complete retained settlement evidence", () => {
  it("requires exclusive ownership even when a charge points at a fully settled goods bill", () => {
    for (const kind of ["shipment", "direct"] as const) {
      const input = fixture();
      input.invoices[0].claims.push({ invoiceId: 71, sourceId: 11, kind, ownerId: 20 });
      expect(codes(input)).toContain("AP_INVOICE_CLAIM_CONFLICT");
    }
  });

  it("deduplicates shared bills, holds stale shares and attributes only current whole cents", () => {
    const { source, invoices } = fixture(20001);
    const raw = source.invoices[0];
    const differences = { ...source, invoices: [{ ...raw, lines: [{ ...raw.lines[0], lineTotalCents: 20000 }] }] };
    const before = structuredClone(differences);
    const targets = headerSettlementTargets([differences, { ...differences, purchaseOrderId: 20 }]);
    expect(targets).toEqual([{ id: 71, status: "paid", invoicedAmountCents: 20001, paidAmountCents: 20001, creditedAmountCents: 0 }]);
    expect(headerSettlementTargets([source])).toEqual([]);
    for (const lineTotalCents of [null, "1.5", Number.MAX_SAFE_INTEGER + 1]) {
      const broken = { ...source, invoices: [{ ...raw, lines: [{ ...raw.lines[0], lineTotalCents }] }] };
      expect(headerSettlementTargets([broken])).toEqual([]);
    }
    const stale = { ...invoices[0].match, sourceIssue: "unverified_header" as const };
    expect(attributedPoFinancialEvidence(differences, new Map([[71, stale]]))).toEqual(before);
    expect(attributedPoFinancialEvidence(differences, new Map([[71, invoices[0].match]]))).toEqual(source);
    expect(differences).toEqual(before);
  });

  it.each([0, 1, Number.MAX_SAFE_INTEGER])("conserves exact approved minor units including %s", amount => {
    const input = fixture(amount);
    const before = structuredClone(input);
    expect(assessApCompletion(input)).toMatchObject({ state: "complete", workflow: { evidence: { paidAmountCents: amount } } });
    expect(input).toEqual(before);
  });
  it("does not accept a zero remaining balance as evidence for held pieces, even on a free line", () => {
    expect(codes(fixture(20000, 100, 98))).toContain("AP_UNMATCHED_INVOICE");
    expect(codes(fixture(0, 100, 98))).toContain("AP_UNMATCHED_INVOICE");
    expect(codes(fixture(10000, 50, 100))).toContain("AP_UNBILLED_GOODS");
  });
  it("requires explicit approval bound to the current supplier and order prices", () => {
    const input = fixture();
    const invoice = input.invoices[0];
    invoice.match = { ...invoice.match, hasPriceVariance: true,
      lines: invoice.match.lines.map(line => ({ ...line, invoiceUnitMills: 21000, differenceMills: 1000 })) };
    expect(codes(input)).toContain("AP_PRICE_REVIEW_REQUIRED");
    invoice.priceReview = { id: 11, accepted: true, lines: structuredClone(invoice.match.lines) };
    expect(assessApCompletion(input).state).toBe("complete");
    invoice.match.lines[0].invoiceUnitMills = 22000;
    expect(codes(input)).toContain("AP_PRICE_REVIEW_REQUIRED");
  });
  it("leaves physical replacements to purchasing and blocks unmatched or disputed return credits", () => {
    const input = fixture();
    input.returns.push({ id: 9, resolution: "replacement", creditState: null, creditIds: [] });
    expect(assessApCompletion(input).state).toBe("complete");
    input.returns.push({ id: 10, resolution: "credit", creditState: "partially_matched", creditIds: [] });
    expect(assessApCompletion(input).state).toBe("open");
    input.returns[1].creditState = "review_required";
    expect(assessApCompletion(input).state).toBe("review_required");
  });
  it("ties an approved quarantine credit to the exact units and cents still on hold", () => {
    const input = fixture(20000, 100, 98);
    input.departures.push({ id: 14, lineId: 21, quantity: 1, unitsPerVariant: 2, reference: "RETURN-14",
      observationId: 6, receivingLineId: 8, productId: 100, productVariantId: 200, orderedProductId: 100 });
    expect(codes(input)).toContain("AP_QUARANTINE_CREDIT_PENDING");
    const doc = { id: 71, vendorId: 5, currency: "USD", status: "paid" };
    const disposition = { kind: "quarantine_return", returnDispositionId: 14, quantity: 1, evidenceReference: "RETURN-14" };
    input.credits.push({ id: 12, vendorId: 5, status: "approved", currency: "USD", source: doc, sourceInvoiceId: 71,
      totalAmountCents: 400, applications: [{ invoice: { ...doc, id: 77 }, application: { id: 15, vendorInvoiceId: 77, appliedAmountCents: 400 }, reversal: null }],
      lines: [{ source: { vendorInvoiceId: 71, purchaseOrderLineId: 21 }, line: { id: 13, invoiceLineId: 72, disposition, amountCents: 400,
        sourceEvidence: { contractVersion: 1, invoiceId: 71, invoiceLineId: 72, invoiceSourceFingerprint: "b".repeat(64),
          purchaseOrderLineId: 21, freightCostId: null, issues: [],
          reduction: { productMills: 40000, packagingMills: 0, landedMills: 0, basePieces: 2 },
          returnSource: { dispositionId: 14, observationId: 6, receivingLineId: 8, purchaseOrderLineId: 21,
            productId: 100, productVariantId: 200, unitsPerVariant: 2, observationQuantity: 1, evidenceReference: "RETURN-14" },
        } } }] });
    expect(assessApCompletion(input).state).toBe("complete");
    const settled = assessApCompletionWithProgress(input);
    expect(settled.progress.holds.get(21)).toEqual({ heldPieces: BigInt(2), creditedPieces: BigInt(2) });
    expect(settled.progress.review).toBeNull();
    for (const field of ["unitsPerVariant", "observationId", "receivingLineId", "productId", "orderedProductId", "productVariantId"] as const) {
      const changed = structuredClone(input);
      changed.departures[0][field] += 1;
      expect(codes(changed)).toContain("AP_RETURN_CREDIT_UNVERIFIED");
      expect(assessApCompletionWithProgress(changed).progress.review?.code).toBe("AP_RETURN_CREDIT_UNVERIFIED");
    }
  });
  it("distinguishes unbilled goods, a documented short close without goods and malformed legacy history", () => {
    const input = fixture(0, 0, 0);
    input.invoices = [];
    input.source = { ...input.source, invoices: [] };
    expect(assessApCompletion(input).state).toBe("open");
    input.lines[0].status = "closed";
    input.lines[0].closeShortReason = "Production cancelled";
    expect(assessApCompletion(input).state).toBe("complete");
    expect(unresolvedApCompletion(10, "AP_TEST_INVALID")).toMatchObject({
      state: "review_required", workflow: { evidence: { outstandingAmountCents: null, paidAmountCents: null } },
    });
  });
});
