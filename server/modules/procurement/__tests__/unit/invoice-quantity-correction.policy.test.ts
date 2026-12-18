import { describe, expect, it } from "vitest";
import { invoiceAmountPerPiece, invoiceQuantityApprovalRequestSchema, invoiceQuantityPreviewRequestSchema } from "@shared/procurement/invoice-quantity-correction";
import { invoiceQuantityContext, planInvoiceQuantityCorrection, assertInvoiceQuantityAuthority } from "../../domain/invoice-quantity-correction.policy";
import type { InvoiceCorrectionFacts } from "../../domain/invoice-quantity-correction.policy";
import type { AmendmentFacts } from "../../domain/po-quantity-amendment.policy";
import type { PurchaseApprovalActor } from "../../../identity/domain/purchase-approval-authority";
import { invoiceComparisonLines } from "@shared/procurement/__tests__/invoice-line-comparison.fixture";
import { invoiceLinePoComparisonSchema } from "@shared/procurement/invoice-line-po-comparison";
import { millsToCents } from "@shared/utils/money";

const version = "a".repeat(64);
const admin: PurchaseApprovalActor = { userId: "admin-user", active: true, roles: [{ id: 1, name: "Administrator", isSystem: true }], approvalGrantIds: [1], hasScopedApprovalGrant: false };
function facts(): AmendmentFacts {
  return {
    header: { id: 17, physicalStatus: "received", status: "received", closedAt: null, cancelledAt: null },
    lines: [{ id: 18, lineNumber: 1, lineType: "product", productId: 1, status: "received", orderQty: 25000, receivedQty: 25000, unitCostMills: 5023, unitCostCents: 50, cancelledQty: 0, returnedQty: 0 }],
    invoices: [{ id: 71, status: "paid", currency: "USD", invoicedAmountCents: 669375, paidAmountCents: 669375, balanceCents: 0 }],
    invoiceLines: [{ id: 72, vendorInvoiceId: 71, purchaseOrderLineId: 18, lineNumber: 1, qtyInvoiced: 12500, unitCostMills: 5023, unitCostCents: 50, lineTotalCents: 669375, productName: "Synthetic product", costComponentEvidence: null }],
    recommendationOwned: false,
  } as unknown as AmendmentFacts;
}
const request = (quantityPieces = 25000) => invoiceQuantityPreviewRequestSchema.parse({ sourceVersion: version, quantityPieces });
describe("invoice quantity correction defaults and exact impact", () => {
  it("suggests the agreed received quantity, shows exact averages and preserves all money and input facts", () => {
    const source = facts(), original = structuredClone(source);
    const context = invoiceQuantityContext(source, 72, admin, version);
    expect(context).toMatchObject({ canApprove: true, suggestedQuantity: 25000, suggested: {
      beforeQuantity: 12500, afterQuantity: 25000, invoiceLineAmountCents: 669375, invoiceAmountCents: 669375,
      paidAmountCents: 669375, balanceCents: 0, recordedUnitCostMills: 5023,
      beforeAmountPerPiece: "0.535500", afterAmountPerPiece: "0.267750", beforeMatch: "qty_discrepancy", afterMatch: "matched", remainingIssues: [],
    } });
    expect(planInvoiceQuantityCorrection(source, 72, request())).toEqual(context.suggested);
    expect(source).toEqual(original);
  });
  it("subtracts other invoice coverage instead of defaulting each split line to the entire PO", () => {
    const source = facts(); source.invoiceLines.push({ ...source.invoiceLines[0], id: 73, qtyInvoiced: 5000 });
    expect(invoiceQuantityContext(source, 72, admin, version)).toMatchObject({ suggestedQuantity: 20000, suggested: { otherInvoicedQuantity: 5000, afterMatch: "matched" } });
  });
  it("does not invent a default when the PO and receipt disagree", () => {
    const source = facts(); source.lines[0].receivedQty = 20000;
    expect(invoiceQuantityContext(source, 72, admin, version)).toMatchObject({ suggestedQuantity: null, suggested: null });
    expect(planInvoiceQuantityCorrection(source, 72, request())).toMatchObject({ afterMatch: "over_billed", warnings: expect.arrayContaining([expect.stringContaining("will not clear")]) });
  });
  it("does not mislabel zero counts as an agreed suggested quantity", () => {
    const source = facts(); source.lines[0].orderQty = 0; source.lines[0].receivedQty = 0;
    expect(invoiceQuantityContext(source, 72, admin, version)).toMatchObject({ suggestedQuantity: null, suggestionReason: expect.stringContaining("without a positive PO") });
  });
  it.each([0, 25000, 30000])("does not suggest invalid remaining coverage after %s other pieces", (quantity) => {
    const source = facts(); source.invoiceLines.push({ ...source.invoiceLines[0], id: 73, qtyInvoiced: quantity });
    const context = invoiceQuantityContext(source, 72, admin, version);
    expect(context.suggestedQuantity).toBe(quantity === 0 ? 25000 : null);
  });
  it("allows an explicit override while displaying the unresolved match and unchanged money", () => {
    expect(planInvoiceQuantityCorrection(facts(), 72, request(10000))).toMatchObject({ afterQuantity: 10000, afterMatch: "qty_discrepancy", invoiceLineAmountCents: 669375 });
  });
  it("shows other unmapped invoices that will still block the PO", () => {
    const source = facts(); source.invoices.push({ ...source.invoices[0], id: 73 });
    expect(planInvoiceQuantityCorrection(source, 72, request())).toMatchObject({ afterMatch: "matched", warnings: expect.arrayContaining([expect.stringContaining("no mapped lines")]) });
  });
  it("rejects unchanged quantity", () => { expect(() => planInvoiceQuantityCorrection(facts(), 72, request(12500))).toThrow(/different/); });
  it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648, Number.MAX_SAFE_INTEGER])("rejects invalid piece quantity %s", (quantityPieces) => {
    expect(invoiceQuantityPreviewRequestSchema.safeParse({ sourceVersion: version, quantityPieces }).success).toBe(false);
  });
  it("supports the maximum PostgreSQL quantity without changing money", () => { expect(planInvoiceQuantityCorrection(facts(), 72, request(2_147_483_647)).afterQuantity).toBe(2_147_483_647); });
  it.each(["closed", "cancelled", "short_closed"])("blocks a %s PO", (status) => {
    const source = facts(); source.header.physicalStatus = status;
    expect(() => planInvoiceQuantityCorrection(source, 72, request())).toThrow(expect.objectContaining({ code: "INVOICE_QUANTITY_BLOCKED" }));
  });
  it("blocks closed legacy header status even without a closure timestamp", () => {
    const source = facts(); source.header.status = "closed";
    expect(() => planInvoiceQuantityCorrection(source, 72, request())).toThrow(/Reopen/);
  });
  it("blocks a voided invoice", () => {
    const source = facts(); source.invoices[0].status = "voided";
    expect(() => planInvoiceQuantityCorrection(source, 72, request())).toThrow(/voided/);
  });
  it("blocks returns and non-product lines", () => {
    const source = facts(); source.lines[0].returnedQty = 1;
    expect(() => planInvoiceQuantityCorrection(source, 72, request())).toThrow(/return/);
    source.lines[0].returnedQty = 0; source.lines[0].lineType = "service";
    expect(() => planInvoiceQuantityCorrection(source, 72, request())).toThrow(/product/);
  });
  it("requires current system administrator authority and an unrestricted grant", () => {
    expect(() => assertInvoiceQuantityAuthority(admin)).not.toThrow();
    for (const actor of [{ ...admin, active: false }, { ...admin, approvalGrantIds: [] }, { ...admin, roles: [{ id: 1, name: "Administrator", isSystem: false }] }, { ...admin, roles: [{ id: 1, name: "Team Lead", isSystem: true }] }]) {
      expect(() => assertInvoiceQuantityAuthority(actor)).toThrow(/Administrator/);
    }
  });
  it("rejects invalid recorded amounts and missing links", () => {
    const source = facts(); source.invoiceLines[0].lineTotalCents = -1;
    expect(() => planInvoiceQuantityCorrection(source, 72, request())).toThrow(/amount/);
    expect(() => planInvoiceQuantityCorrection(facts(), 999, request())).toThrow(/linked/);
  });
  it("classifies malformed canonical match facts as source errors rather than retryable writes", () => {
    const source = facts(); source.lines[0].receivedQty = -1;
    expect(() => planInvoiceQuantityCorrection(source, 72, request())).toThrow(expect.objectContaining({ code: "INVOICE_QUANTITY_SOURCE_INVALID" }));
  });
  it("requires explicit confirmation, a reason and a strict source version", () => {
    const value = { ...request(), reason: "Supplier quantity correction", approvalConfirmed: true };
    expect(invoiceQuantityApprovalRequestSchema.safeParse(value).success).toBe(true);
    for (const invalid of [{ ...value, reason: "" }, { ...value, approvalConfirmed: false }, { ...value, sourceVersion: "old" }, { ...value, amount: 100 }]) expect(invoiceQuantityApprovalRequestSchema.safeParse(invalid).success).toBe(false);
  });
  it("calculates display averages with integer rounding at zero and safe money limits", () => {
    expect(invoiceAmountPerPiece(0, 25000)).toBe("0.000000");
    expect(invoiceAmountPerPiece(1, 3)).toBe("0.003333");
    expect(invoiceAmountPerPiece(1, 6)).toBe("0.001667");
    expect(invoiceAmountPerPiece(Number.MAX_SAFE_INTEGER, 1)).toBe("90071992547409.910000");
  });
});

function billingFacts(): InvoiceCorrectionFacts {
  const source = facts();
  return { ...source, billing: { hasCreditHistory: false, invoiceId: 71, purchaseOrderIds: [17], purchaseAllocations: [{ purchaseOrderId: 17, amountCents: null }], allInvoiceLines: structuredClone(source.invoiceLines),
    allocations: [{ invoiceId: 71, amountCents: 669375, paymentStatus: "completed", currency: "USD" }] } };
}

describe("invoice editor's PO prefill", () => {
  function lineFacts(index: number) {
    const source = billingFacts();
    const item = invoiceComparisonLines[index];
    const line = { ...source.invoiceLines[0], sku: null, freightCostId: null, productVariantId: null, qtyInvoiced: item.qty,
      unitCostMills: item.billedRateMills, unitCostCents: millsToCents(item.billedRateMills), lineTotalCents: item.billedCents };
    return {
      ...source,
      header: { ...source.header, vendorId: 5, currency: "USD", status: "closed", discountCents: 0, taxCents: 0 },
      lines: [{ ...source.lines[0], purchaseOrderId: source.header.id, sku: item.sku, productVariantId: null, expectedReceiveVariantId: null,
        orderQty: item.qty, receivedQty: item.qty, unitCostMills: item.rateMills, unitCostCents: millsToCents(item.rateMills),
        lineTotalCents: item.totalCents, totalProductCostCents: item.productCents, packagingCostCents: item.packagingCents, discountCents: 0, taxCents: 0 }],
      invoices: [{ ...source.invoices[0], vendorId: 5, inboundShipmentId: null, invoicedAmountCents: item.billedCents, paidAmountCents: item.billedCents }],
      invoiceLines: [line],
      billing: { ...source.billing!, allInvoiceLines: [line], hasLineTaxes: false, tax: { entries: [], configuredTypeCount: 0 } },
    } satisfies InvoiceCorrectionFacts;
  }
  it("reconstructs independently rounded case prices from the linked order and ignores unverified prices", () => {
    const source: InvoiceCorrectionFacts = lineFacts(1);
    const quote = { pricingBasis: "per_purchase_uom", purchaseUom: "case", purchaseUomQuantity: 1,
      piecesPerPurchaseUom: 110, quotedUnitCostMills: 494, pricingRemainderMills: 54 };
    source.lines[0] = { ...source.lines[0], ...quote, orderQty: 110, receivedQty: 110, unitCostMills: 4, unitCostCents: 0,
      lineTotalCents: 5, totalProductCostCents: 5, packagingCostCents: 0 };
    source.invoiceLines[0] = { ...source.invoiceLines[0], qtyInvoiced: 110, unitCostMills: 5, unitCostCents: 0, lineTotalCents: 5 };
    source.invoices[0] = { ...source.invoices[0], invoicedAmountCents: 5, paidAmountCents: 5 };
    source.billing!.allInvoiceLines = [source.invoiceLines[0]];
    source.billing!.allocations[0].amountCents = 5;
    const change = { sourceVersion: version, quantityPieces: 110, unitCostMills: 4, lineTotalCents: 5, closedPurchaseOrderConfirmed: true as const };
    const context = invoiceQuantityContext(source, 72, admin, version);
    expect(context.purchaseUomPrice).toEqual({ quantityPieces: 110, unitCostMills: 4, productMills: 500 });
    expect(invoiceQuantityPreviewRequestSchema.safeParse({ ...change, purchaseUomPrice: context.purchaseUomPrice }).success).toBe(false);
    expect(planInvoiceQuantityCorrection(source, 72, change)).toMatchObject({ afterMatch: "matched", afterUnitCostMills: 4 });
    const withCosts = { ...change, costComponents: { packagingTreatment: "included_in_product" as const, productMills: 500, packagingMills: 0, adjustmentMills: 0 } };
    expect(planInvoiceQuantityCorrection(source, 72, withCosts)).toMatchObject({ afterMatch: "matched", afterCostComponents: { productMills: 500 } });
    source.lines[0].quotedUnitCostMills = 495;
    expect(invoiceQuantityContext(source, 72, admin, version).purchaseUomPrice).toBeUndefined();
    expect(() => planInvoiceQuantityCorrection(source, 72, withCosts)).toThrow(expect.objectContaining({ code: "INVOICE_PRODUCT_PRICE_MISMATCH" }));
    source.lines[0].quotedUnitCostMills = 494;
    source.billing!.purchaseOrderIds = [999];
    expect(invoiceQuantityContext(source, 72, admin, version).purchaseUomPrice).toBeUndefined();
    expect(() => planInvoiceQuantityCorrection(source, 72, change)).toThrow(expect.objectContaining({ code: "INVOICE_PRODUCT_PRICE_MISMATCH" }));
  });
  it("keeps the second line's PO proposal out of confirmed amounts, financial previews and saved input", () => {
    const source = lineFacts(1);
    const before = structuredClone(source);
    const context = invoiceQuantityContext(source, 72, admin, version);
    expect(context.poComparison?.suggestedCosts).toEqual({
      contractVersion: 1, source: "purchase_order_import", packagingTreatment: "separate",
      productMills: 58000000, packagingMills: 5850000, adjustmentMills: 0,
    });
    expect(context.current).toMatchObject({ beforeCostComponents: null, afterCostComponents: null, costComponentsReviewed: false });
    expect(context.suggested?.afterCostComponents).toBeNull();
    expect(context.tax).toEqual({ configuredTypeCount: 0, entries: [] });
    expect(source).toEqual(before);
  });
  it("does not classify the eighth line's unexplained residual", () => {
    const context = invoiceQuantityContext(lineFacts(7), 72, admin, version);
    expect(context.poComparison).toMatchObject({ sku: "SAMPLE-8", unitCostMills: 5000, lineTotalCents: 1250000, suggestedCosts: null });
    expect(context.current).toMatchObject({ invoiceLineAmountCents: 1338750, recordedUnitCostMills: 5023, beforeMatch: "price_discrepancy" });
  });
  it("preserves saved supplier evidence even when its breakdown differs from an equally priced PO", () => {
    const source = lineFacts(1);
    const reviewed = { contractVersion: 1, source: "operator_review", packagingTreatment: "combined",
      productMills: 63850000, packagingMills: 0, adjustmentMills: 0 };
    source.invoiceLines[0].costComponentEvidence = reviewed;
    const context = invoiceQuantityContext(source, 72, admin, version);
    expect(context.current.beforeCostComponents).toEqual(reviewed);
    expect(context.poComparison?.suggestedCosts).toBeNull();
  });
  it("withholds suggestions when tax rows are present or could not be verified", () => {
    for (const hasLineTaxes of [true, undefined]) {
      const source = lineFacts(1);
      const context = invoiceQuantityContext({ ...source, billing: { ...source.billing, hasLineTaxes } }, 72, admin, version);
      expect(context.poComparison?.suggestedCosts).toBeNull();
    }
  });
  it("withholds the PO split when any amount, quantity or source is uncertain", () => {
    const source = lineFacts(1);
    const original = structuredClone(source);
    const read = (value: InvoiceCorrectionFacts) => invoiceQuantityContext(value, 72, admin, version).poComparison;
    for (const changes of [
      { unitCostMills: 581 }, { lineTotalCents: 638499 }, { totalProductCostCents: 579999, packagingCostCents: 58501 },
      { taxCents: 1 }, { discountCents: 1 }, { receivedQty: 99999 }, { orderQty: 100001 }, { returnedQty: 1 },
      { packagingCostCents: 0 }, { packagingCostCents: Number.MAX_SAFE_INTEGER }, { status: "cancelled" },
    ]) expect(read({ ...source, lines: [{ ...source.lines[0], ...changes }] })?.suggestedCosts).toBeNull();
    const invalid = { ...source.invoiceLines[0], costComponentEvidence: { contractVersion: 99 } };
    expect(read({ ...source, invoiceLines: [invalid] })?.suggestedCosts).toBeNull();
    expect(read({ ...source, billing: { ...source.billing, hasShipmentCharges: true } })?.suggestedCosts).toBeNull();
    expect(read({ ...source, billing: { ...source.billing, hasCreditHistory: true } })?.suggestedCosts).toBeNull();
    expect(read({ ...source, header: { ...source.header, vendorId: 900 } })).toBeNull();
    expect(read({ ...source, header: { ...source.header, currency: "CAD" } })).toBeNull();
    expect(read({ ...source, invoiceLines: [{ ...source.invoiceLines[0], sku: "OTHER-SKU" }] })).toBeNull();
    expect(source).toEqual(original);
  });
  it("rejects untrusted PO suggestions with fractional, mismatched or mislabelled amounts", () => {
    const comparison = invoiceQuantityContext(lineFacts(1), 72, admin, version).poComparison!;
    for (const patch of [{ productCents: 1.5 }, { packagingCents: 12 }, { lineTotalCents: Number.MAX_SAFE_INTEGER + 1 },
      { suggestedCosts: { ...comparison.suggestedCosts, source: "operator_review" } }]) {
      expect(invoiceLinePoComparisonSchema.safeParse({ ...comparison, ...patch }).success).toBe(false);
    }
  });
});
const financialRequest = (fields = {}) => invoiceQuantityPreviewRequestSchema.parse({ sourceVersion: version, quantityPieces: 25000, unitCostMills: 5355, lineTotalCents: 1338750, ...fields });
describe("reviewed invoice line economics", () => {
  it("preserves the supplier piece price, doubles the bill and exposes the resulting unpaid balance without mutating facts", () => {
    const source = billingFacts(), before = structuredClone(source);
    const preview = planInvoiceQuantityCorrection(source, 72, financialRequest());
    expect(preview).toMatchObject({ beforeQuantity: 12500, afterQuantity: 25000, afterUnitCostMills: 5355,
      invoiceLineAmountCents: 669375, afterLineAmountCents: 1338750, invoiceAmountCents: 669375, afterInvoiceAmountCents: 1338750,
      paidAmountCents: 669375, afterBalanceCents: 669375, beforeInvoiceStatus: "paid", afterInvoiceStatus: "partially_paid", afterAmountPerPiece: "0.535500",
      afterMatch: "price_discrepancy" });
    expect(source).toEqual(before);
  });
  it("allows a price and amount change without changing the piece count", () => {
    expect(planInvoiceQuantityCorrection(billingFacts(), 72, financialRequest({ quantityPieces: 12500, unitCostMills: 10710 }))).toMatchObject({ afterQuantity: 12500, afterLineAmountCents: 1338750 });
  });
  it("requires explicit billing approval for closed purchases while retaining the goods closure", () => {
    const source = billingFacts(); source.header.status = "closed"; source.header.closedAt = new Date("2026-10-01");
    expect(() => planInvoiceQuantityCorrection(source, 72, financialRequest())).toThrow(expect.objectContaining({ code: "INVOICE_QUANTITY_BLOCKED" }));
    expect(planInvoiceQuantityCorrection(source, 72, financialRequest({ closedPurchaseOrderConfirmed: true }))).toMatchObject({ closedPurchaseOrder: true, afterBalanceCents: 669375 });
    expect(source.header.status).toBe("closed");
  });
  it("does not let the explicit closed-PO flag override cancellations or returns", () => {
    const source = billingFacts(); source.header.cancelledAt = new Date();
    expect(() => planInvoiceQuantityCorrection(source, 72, financialRequest({ closedPurchaseOrderConfirmed: true }))).toThrow(expect.objectContaining({ code: "INVOICE_QUANTITY_BLOCKED" }));
  });
  it("requires complete reconciled invoice and payment evidence", () => {
    expect(() => planInvoiceQuantityCorrection(facts(), 72, financialRequest())).toThrow(expect.objectContaining({ code: "INVOICE_CORRECTION_BILLING_REQUIRED" }));
    for (const field of ["invoicedAmountCents", "paidAmountCents", "balanceCents"] as const) {
      const source = billingFacts(); source.invoices[0][field] += 1;
      expect(() => planInvoiceQuantityCorrection(source, 72, financialRequest())).toThrow(expect.objectContaining({ code: "INVOICE_QUANTITY_SOURCE_INVALID" }));
    }
  });
  it("rejects payment currency and invoice scope mismatches", () => {
    const source = billingFacts(); source.billing!.allocations[0].currency = "EUR";
    expect(() => planInvoiceQuantityCorrection(source, 72, financialRequest())).toThrow(expect.objectContaining({ code: "INVOICE_QUANTITY_SOURCE_INVALID" }));
    source.billing!.allocations[0].currency = "USD"; source.billing!.allInvoiceLines[0].vendorInvoiceId = 99;
    expect(() => planInvoiceQuantityCorrection(source, 72, financialRequest())).toThrow(expect.objectContaining({ code: "INVOICE_QUANTITY_SOURCE_INVALID" }));
  });
  it.each(["scheduled", "returned", "unknown"])("requires review of historical payment status %s before changing invoice economics", (paymentStatus) => {
    const source = billingFacts(); source.billing!.allocations[0].paymentStatus = paymentStatus;
    const before = structuredClone(source);
    expect(() => planInvoiceQuantityCorrection(source, 72, financialRequest())).toThrow(expect.objectContaining({ code: "AP_PAYMENT_STATUS_REVIEW_REQUIRED" }));
    expect(source).toEqual(before);
  });
  it("requires the allocation owner when changing amounts on a multi-PO bill", () => {
    const source = billingFacts(); source.billing!.purchaseOrderIds.push(99);
    expect(() => planInvoiceQuantityCorrection(source, 72, financialRequest())).toThrow(expect.objectContaining({ code: "INVOICE_CORRECTION_ALLOCATION_REVIEW_REQUIRED" }));
  });
  it("rejects reducing the bill below recorded payments", () => {
    expect(() => planInvoiceQuantityCorrection(billingFacts(), 72, financialRequest({ lineTotalCents: 0 }))).toThrow(expect.objectContaining({ code: "INVOICE_CORRECTION_PAYMENT_REVIEW_REQUIRED" }));
  });
  it("preserves existing credit lines when reviewing the net invoice amount", () => {
    const source = billingFacts();
    const discount = { ...source.lines[0], id: 19, lineNumber: 2, lineType: "discount", orderQty: 1, receivedQty: 0, unitCostMills: -10000, unitCostCents: -100 };
    source.lines.push(discount);
    const credit = { ...source.invoiceLines[0], id: 73, purchaseOrderLineId: 19, qtyInvoiced: 1, unitCostMills: -10000, unitCostCents: -100, lineTotalCents: -100 };
    source.invoiceLines.push(credit); source.billing!.allInvoiceLines.push(credit);
    source.invoices[0].invoicedAmountCents -= 100; source.invoices[0].paidAmountCents -= 100; source.billing!.allocations[0].amountCents -= 100;
    expect(planInvoiceQuantityCorrection(source, 72, financialRequest())).toMatchObject({ afterInvoiceAmountCents: 1338650, paidAmountCents: 669275, afterBalanceCents: 669375 });
    expect(credit.lineTotalCents).toBe(-100);
  });
  it("updates a full single-PO allocation in the preview and rejects partial allocations", () => {
    const source = billingFacts(); source.billing!.purchaseAllocations[0].amountCents = 669375;
    expect(planInvoiceQuantityCorrection(source, 72, financialRequest())).toMatchObject({ beforeAllocatedToPoCents: 669375, afterAllocatedToPoCents: 1338750 });
    source.billing!.purchaseAllocations[0].amountCents = 100;
    expect(() => planInvoiceQuantityCorrection(source, 72, financialRequest())).toThrow(expect.objectContaining({ code: "INVOICE_CORRECTION_ALLOCATION_REVIEW_REQUIRED" }));
  });
  it("ignores voided allocations in the same way as the AP ledger owner", () => {
    const source = billingFacts(); source.billing!.allocations.push({ invoiceId: 71, amountCents: 99, currency: "USD", paymentStatus: "voided" });
    expect(planInvoiceQuantityCorrection(source, 72, financialRequest()).afterBalanceCents).toBe(669375);
  });
  it("supports zero-price and zero-amount corrections on an unpaid bill", () => {
    const source = billingFacts(); source.invoices[0].paidAmountCents = 0; source.invoices[0].balanceCents = 669375; source.invoices[0].status = "approved"; source.billing!.allocations = [];
    expect(planInvoiceQuantityCorrection(source, 72, financialRequest({ unitCostMills: 0, lineTotalCents: 0 }))).toMatchObject({ afterInvoiceAmountCents: 0, afterBalanceCents: 0, afterInvoiceStatus: "paid" });
  });
  it.each(["unitCostMills", "lineTotalCents"])("rejects malformed or partial %s fields", field => {
    for (const invalid of [-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(invoiceQuantityPreviewRequestSchema.safeParse({ ...financialRequest(), [field]: invalid }).success).toBe(false);
    const partial = { ...financialRequest() }; delete partial[field as "unitCostMills" | "lineTotalCents"];
    expect(invoiceQuantityPreviewRequestSchema.safeParse(partial).success).toBe(false);
  });
  it("accepts safe integer limits and rejects a total that exceeds them", () => {
    expect(planInvoiceQuantityCorrection(billingFacts(), 72, financialRequest({ quantityPieces: 100, unitCostMills: Number.MAX_SAFE_INTEGER, lineTotalCents: Number.MAX_SAFE_INTEGER })).afterInvoiceAmountCents).toBe(Number.MAX_SAFE_INTEGER);
    const source = billingFacts(); source.invoiceLines.push({ ...source.invoiceLines[0], id: 73, lineTotalCents: 1 }); source.billing!.allInvoiceLines.push(source.invoiceLines[1]); source.invoices[0].invoicedAmountCents++; source.invoices[0].balanceCents = 1;
    expect(() => planInvoiceQuantityCorrection(source, 72, financialRequest({ lineTotalCents: Number.MAX_SAFE_INTEGER }))).toThrow(expect.objectContaining({ code: "INVOICE_CORRECTION_AMOUNT_INVALID" }));
  });
});


describe("supplier credit source preservation during invoice correction", () => {
  it("shows the blocked correction reason and rejects both quantity-only and billing changes", () => {
    const source: InvoiceCorrectionFacts = { ...facts(), billing: { hasCreditHistory: true, invoiceId: 71,
      purchaseOrderIds: [17], purchaseAllocations: [{ purchaseOrderId: 17, amountCents: null }],
      allInvoiceLines: facts().invoiceLines, allocations: [] } };
    const before = structuredClone(source);
    expect(invoiceQuantityContext(source, 72, admin, version).blockedReason).toMatch(/supplier credit history/);
    expect(() => planInvoiceQuantityCorrection(source, 72, request())).toThrow(/supplier credit history/);
    expect(() => planInvoiceQuantityCorrection(source, 72, { ...request(), lineTotalCents: 600000, unitCostMills: 2400 })).toThrow(/supplier credit history/);
    expect(source).toEqual(before);
  });
});

describe("supplier amounts included in one invoice correction", () => {
  const current = { contractVersion: 1 as const, packagingTreatment: "separate" as const,
    productMills: 60_000_000, packagingMills: 6_937_500, adjustmentMills: 0, source: "operator_review" as const };
  const corrected = { packagingTreatment: "separate" as const, productMills: 120_000_000, packagingMills: 13_875_000, adjustmentMills: 0 };
  it("keeps the saved supplier amounts on a quantity-only correction without changing its source facts", () => {
    const source = facts(); source.invoiceLines[0].costComponentEvidence = current;
    source.invoiceLines[0].unitCostMills = 2400;
    const before = structuredClone(source);
    expect(planInvoiceQuantityCorrection(source, 72, request())).toMatchObject({
      beforeCostComponents: current, afterCostComponents: current, costComponentsReviewed: false,
    });
    expect(source).toEqual(before);
  });
  it("accepts explicit reconciled supplier amounts with a billed-amount correction", () => {
    const source = billingFacts(); source.invoiceLines[0].costComponentEvidence = current;
    const before = structuredClone(source);
    expect(planInvoiceQuantityCorrection(source, 72, financialRequest({ unitCostMills: 4800, costComponents: corrected }))).toMatchObject({
      beforeCostComponents: current, afterCostComponents: { ...corrected, contractVersion: 1, source: "operator_review" }, costComponentsReviewed: true,
    });
    expect(source).toEqual(before);
  });
  it("cannot erase a saved breakdown by omitting the components during a monetary correction", () => {
    const source = billingFacts(); source.invoiceLines[0].costComponentEvidence = current;
    expect(() => planInvoiceQuantityCorrection(source, 72, financialRequest()))
      .toThrow(expect.objectContaining({ code: "INVOICE_PRODUCT_BREAKDOWN_REQUIRED", statusCode: 422 }));
  });
  it("leaves a missing split unknown on a price edit only if the rate and bill reconcile", () => {
    expect(planInvoiceQuantityCorrection(billingFacts(), 72, financialRequest())).toMatchObject({ afterCostComponents: null,
      warnings: expect.arrayContaining([expect.stringContaining("not confirmed")]) });
    expect(() => planInvoiceQuantityCorrection(billingFacts(), 72, financialRequest({ unitCostMills: 5023, lineTotalCents: 1250000 })))
      .toThrow(expect.objectContaining({ code: "INVOICE_PRODUCT_PRICE_MISMATCH", statusCode: 422 }));
  });
  it("does not create a price conflict by changing only the quantity of a reconciled unsplit line", () => {
    const source = billingFacts();
    source.invoiceLines[0].unitCostMills = 5355;
    const before = structuredClone(source);
    for (const change of [request(), financialRequest({ lineTotalCents: 669375 })]) {
      expect(() => planInvoiceQuantityCorrection(source, 72, change))
        .toThrow(expect.objectContaining({ code: "INVOICE_PRODUCT_PRICE_MISMATCH", statusCode: 422 }));
    }
    expect(source).toEqual(before);
    expect(planInvoiceQuantityCorrection(source, 72, financialRequest())).toMatchObject({ afterQuantity: 25000, afterLineAmountCents: 1338750 });
  });
  it("requires retained quantity-only evidence to agree with both the extension and the bill", () => {
    const source = facts(); source.invoiceLines[0].costComponentEvidence = current;
    expect(() => planInvoiceQuantityCorrection(source, 72, request()))
      .toThrow(expect.objectContaining({ code: "INVOICE_PRODUCT_PRICE_MISMATCH" }));
    source.invoiceLines[0].costComponentEvidence = { ...current, adjustmentMills: 1 };
    expect(() => planInvoiceQuantityCorrection(source, 72, request()))
      .toThrow(expect.objectContaining({ code: "INVOICE_CORRECTION_COST_TOTAL_MISMATCH" }));
    source.invoiceLines[0].costComponentEvidence = { missing: true };
    expect(() => planInvoiceQuantityCorrection(source, 72, request()))
      .toThrow(expect.objectContaining({ code: "INVOICE_PRODUCT_BREAKDOWN_REQUIRED" }));
  });
  it("does not equate a separate packaging charge to the product unit price", () => {
    expect(() => planInvoiceQuantityCorrection(billingFacts(), 72, financialRequest({ costComponents: corrected })))
      .toThrow(expect.objectContaining({ code: "INVOICE_PRODUCT_PRICE_MISMATCH", statusCode: 422 }));
  });
  it("an unknown goods split cannot authorize an independent rate change", () => {
    const costComponents = { packagingTreatment: "combined", productMills: 133875000, packagingMills: 0, adjustmentMills: 0 };
    expect(() => planInvoiceQuantityCorrection(billingFacts(), 72, financialRequest({ costComponents })))
      .toThrow(expect.objectContaining({ code: "INVOICE_PRODUCT_BREAKDOWN_REQUIRED", statusCode: 422 }));
    expect(planInvoiceQuantityCorrection(billingFacts(), 72, financialRequest({ unitCostMills: 5023, costComponents })))
      .toMatchObject({ afterCostComponents: { packagingTreatment: "combined", productMills: 133875000 } });
  });
  it("rejects costs that do not equal the corrected line amount exactly", () => {
    expect(() => planInvoiceQuantityCorrection(billingFacts(), 72, financialRequest({ costComponents: { ...corrected, productMills: 1 } })))
      .toThrow(expect.objectContaining({ code: "INVOICE_CORRECTION_COST_TOTAL_MISMATCH", statusCode: 422 }));
  });
  it("allows an explicit supplier-cost correction without editing otherwise correct invoice amounts", () => {
    const source = billingFacts(); source.invoiceLines[0].costComponentEvidence = current;
    source.invoiceLines[0].unitCostMills = 4800;
    const costComponents = { packagingTreatment: "separate", productMills: 59_999_900, packagingMills: 6_937_600, adjustmentMills: 0 };
    expect(planInvoiceQuantityCorrection(source, 72, financialRequest({ quantityPieces: 12500, unitCostMills: 4800, lineTotalCents: 669375, costComponents })))
      .toMatchObject({ beforeQuantity: 12500, afterQuantity: 12500, afterLineAmountCents: 669375, costComponentsReviewed: true });
    const { packagingTreatment, productMills, packagingMills, adjustmentMills } = current;
    expect(() => planInvoiceQuantityCorrection(source, 72, financialRequest({ quantityPieces: 12500, unitCostMills: 4800, lineTotalCents: 669375,
      costComponents: { packagingTreatment, productMills, packagingMills, adjustmentMills } })))
      .toThrow(expect.objectContaining({ code: "INVOICE_QUANTITY_NO_CHANGE" }));
  });
  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "0"])("rejects invalid supplier amount %s", value => {
    expect(invoiceQuantityPreviewRequestSchema.safeParse({ ...financialRequest(), costComponents: { ...corrected, productMills: value } }).success).toBe(false);
  });
  it("rejects separately priced packaging when the operator says it is included", () => {
    expect(invoiceQuantityPreviewRequestSchema.safeParse({ ...financialRequest(), costComponents: { ...corrected, packagingTreatment: "included_in_product" } }).success).toBe(false);
  });
  it("decodes committed legacy approvals while validating the new reviewed version", () => {
    const legacy = { ...request(), reason: "Supplier invoice correction", approvalConfirmed: true };
    expect(invoiceQuantityApprovalRequestSchema.safeParse(legacy).success).toBe(true);
    expect(invoiceQuantityApprovalRequestSchema.safeParse({ ...legacy, previewVersion: "b".repeat(64) }).success).toBe(true);
    expect(invoiceQuantityApprovalRequestSchema.safeParse({ ...legacy, previewVersion: "old" }).success).toBe(false);
  });
});
