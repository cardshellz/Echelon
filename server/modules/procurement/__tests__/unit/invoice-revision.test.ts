import { describe, expect, it } from "vitest";
import { invoiceRevisionApprovalSchema, invoiceRevisionInputSchema, type InvoiceRevisionInput } from "@shared/procurement/invoice-revision";
import type { ShipmentRevisionCharge, ShipmentRevisionOption } from "@shared/procurement/shipment-charge-revision";
import type { PaymentCorrectionReview } from "../../domain/payment-correction";
import { chargeBlock, invoiceUnitMills, reviewInvoiceRevision, type RevisionBill } from "../../domain/invoice-revision";

const at = new Date("2026-01-05T00:00:00Z");
const source: RevisionBill = {
  activeVendor: true, vendorName: "Test supplier", hasTaxOrOrderSource: false,
  invoice: {
    id: 8, vendorId: 1, invoiceNumber: "UAT", inboundShipmentId: 2, status: "paid", invoicedAmountCents: 200,
    creditedAmountCents: 0, paidAmountCents: 200, balanceCents: 0, currency: "USD", approvedAt: at, approvedBy: null,
    invoiceDate: at, receivedDate: at, dueDate: null, paymentTermsDays: null, paymentTermsType: null, replacesInvoiceId: null,
    ourReference: null, internalNotes: null, disputeReason: null, notes: null, createdBy: null, updatedBy: null, createdAt: at, updatedAt: at,
  },
  lines: [{
    id: 3, vendorInvoiceId: 8, purchaseOrderLineId: null, freightCostId: null, productVariantId: null, lineNumber: 1,
    sku: null, productName: "freight", description: "Freight", qtyInvoiced: 1, qtyOrdered: null, qtyReceived: null,
    unitCostCents: 200, unitCostMills: null, costComponentEvidence: null, lineTotalCents: 200, matchStatus: "matched",
    notes: null, createdAt: at, updatedAt: at,
  }],
};
const original: ShipmentRevisionCharge = {
  chargeId: 5, invoiceLineId: 3, costType: "freight", amountCents: 200, description: "Freight",
  performedByName: "Carrier", invoiceDate: "2026-01-05", allocationMethod: null,
};
const option: ShipmentRevisionOption = { ...original, chargeId: 5, invoiceLineId: null, linked: true, vendorId: 4, vendorName: "Carrier" };
const input: InvoiceRevisionInput = { sourceVersion: "a".repeat(64), charges: [original], paymentPlan: { payments: [] },
  reason: "Updated bill", evidenceReference: "UAT evidence" };
const payments: PaymentCorrectionReview = { actorId: "approver", invoiceId: 8, vendorId: 1, before: [], plan: input.paymentPlan,
  projectedPaidCents: 200, retainedPaidCents: 200, applications: [], version: "a", sourceVersion: "b", retainedVersion: "c" };

describe("invoice revision rules", () => {
  it("keeps the original document and projects signed lines and previously settled cash exactly", () => {
    const updated = { ...original, amountCents: 301 };
    const adjustment = { ...original, chargeId: null, invoiceLineId: null, amountCents: -100 };
    const proposal = { ...input, charges: [updated, adjustment] };
    const untouched = structuredClone({ source, option, proposal });
    const review = reviewInvoiceRevision(source, [option], proposal, payments);
    expect(review.after).toEqual({ amountCents: 201, paidCents: 200, balanceCents: 1, overpaidCents: 0, status: "partially_paid" });
    expect({ source, option, proposal }).toEqual(untouched);
    expect(review.changes.join(" ")).toContain("Change biller from Carrier to Test supplier");
  });
  it("requires the old type and amount independently of the requested changes", () => {
    expect(chargeBlock(source, [option])).toBeNull();
    expect(chargeBlock(source, [{ ...option, amountCents: 201 }])).toBeTruthy();
    expect(chargeBlock(source, [{ ...option, costType: "duty" }])).toBeTruthy();
    expect(chargeBlock({ ...source, hasTaxOrOrderSource: true }, [option])).toBeTruthy();
    expect(chargeBlock({ ...source, lines: [{ ...source.lines[0], unitCostMills: 20_001 }] }, [option])).toBeTruthy();
    expect(chargeBlock({ ...source, lines: [{ ...source.lines[0], qtyInvoiced: 2 }] }, [option])).toBeTruthy();
    expect(chargeBlock({ ...source, lines: [{ ...source.lines[0], freightCostId: 99 }] }, [option])).toBeTruthy();
    expect(chargeBlock({ ...source, invoice: { ...source.invoice, replacesInvoiceId: 4 } }, [option])).toBeTruthy();
  });
  it("rejects a no-op revision on an already mapped bill", () => {
    const linked = { ...source, lines: [{ ...source.lines[0], freightCostId: 5 }] };
    expect(() => reviewInvoiceRevision(linked, [{ ...option, invoiceLineId: 3, vendorId: 1 }], input, payments))
      .toThrow("Choose a charge change");
  });
  it.each([-201, -200, -1])("blocks nonpositive or overpaid totals for a %i reduction", amountCents => {
    const reduction = { ...original, invoiceLineId: null, chargeId: null, amountCents };
    expect(() => reviewInvoiceRevision(source, [option], { ...input, charges: [original, reduction] }, payments))
      .toThrow(amountCents === -1 ? /payments exceed/ : /positive total/);
  });
  it.each([0, -0, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid charge %s", amountCents => {
    expect(invoiceRevisionInputSchema.safeParse({ ...input, charges: [{ ...original, amountCents }] }).success).toBe(false);
  });
  it("guards both directions of the four-decimal range", () => {
    expect(invoiceUnitMills(90_071_992_547_409)).toBe(9_007_199_254_740_900);
    expect(invoiceUnitMills(-90_071_992_547_409)).toBe(-9_007_199_254_740_900);
    for (const value of [90_071_992_547_410, -90_071_992_547_410, Number.NaN]) expect(() => invoiceUnitMills(value)).toThrow(/range/);
  });
  it("rejects empty, duplicated, unknown, unapproved and malformed requests", () => {
    for (const overrides of [{ charges: [] }, { charges: null }, { actorId: "client" }, { sourceVersion: "x" },
      { reason: " " }, { evidenceReference: "a\nb" }, { charges: [original, { ...original, invoiceLineId: 88 }] },
      { charges: [original, { ...original, chargeId: 99 }] }]) {
      expect(invoiceRevisionInputSchema.safeParse({ ...input, ...overrides }).success).toBe(false);
    }
    const approved = { ...input, previewVersion: "b".repeat(64), approvalConfirmed: true };
    expect(invoiceRevisionApprovalSchema.parse(approved)).toEqual(approved);
    expect(invoiceRevisionApprovalSchema.safeParse({ ...approved, approvalConfirmed: false }).success).toBe(false);
  });
});
