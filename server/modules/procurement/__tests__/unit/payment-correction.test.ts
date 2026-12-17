import { describe, expect, it } from "vitest";
import { paymentCorrectionPlanSchema, type PaymentCorrectionPlan } from "@shared/procurement/payment-correction";
import { reviewPaymentCorrection, type PaymentCorrectionEvidence } from "../../domain/payment-correction";

const actor = "purchasing-approver";
const at = new Date("2026-09-11T00:00:00Z");
const replacement = { totalAmountCents: 95, paymentDate: "2026-09-01", paymentMethod: "wire", referenceNumber: "ORIGINAL" } as const;
const card = { totalAmountCents: 5, paymentDate: "2026-09-11", paymentMethod: "credit_card", referenceNumber: "CAPTURE-2" } as const;
const plan: PaymentCorrectionPlan = { replacePaymentId: 7, payments: [replacement, card] };

function payment(id: number, amount: number): PaymentCorrectionEvidence["rows"][number] {
  return {
    payment: { id, vendorId: 3, currency: "USD", paymentNumber: "WIRE-" + id, status: "completed",
      paymentCalendarDate: null, paymentMethod: "wire", referenceNumber: id === 7 ? "ORIGINAL" : null,
      totalAmountCents: amount, voidedAt: null },
    balance: { version: "a".repeat(64), state: "fully_applied", appliedAmountCents: amount, unappliedAmountCents: 0, issue: null },
    statedDate: "2026-09-01", advance: false,
    applications: [{ id, vendorInvoiceId: 8, apPaymentId: id, appliedAmountCents: amount }],
  };
}

function evidence(): PaymentCorrectionEvidence {
  return {
    invoice: { id: 8, vendorId: 3, status: "paid", currency: "USD", invoicedAmountCents: 100,
      paidAmountCents: 300, creditedAmountCents: 0, balanceCents: 0 },
    hasCredits: false, rows: [payment(7, 101), payment(10, 199)],
  };
}

function reviewed(source: PaymentCorrectionEvidence, request: PaymentCorrectionPlan = plan) {
  return reviewPaymentCorrection(source, request, actor, at);
}

describe("Payment correction authority", () => {
  it("keeps the unexplained excess visible during review and binds the replacement to the other retained wire", () => {
    const source = evidence();
    const original = structuredClone(source);
    expect(reviewed(source, { payments: [] })).toMatchObject({ retainedPaidCents: 300, projectedPaidCents: 300 });
    const review = reviewed(source);
    expect(review).toMatchObject({ retainedPaidCents: 199, projectedPaidCents: 299,
      before: [{ paymentId: 7, paymentDate: "2026-09-01", paymentDateSource: "legacy_timestamp" }, { paymentId: 10, referenceNumber: null }] });
    expect(source).toEqual(original);
    expect(reviewed(source)).toEqual(review);
    const alternate = reviewPaymentCorrection(source, plan, "another", at);
    expect(alternate.version).not.toBe(review.version);
    expect(alternate.sourceVersion).toBe(review.sourceVersion);
    expect(reviewed(source, { payments: [] }).sourceVersion).toBe(review.sourceVersion);
    expect(reviewed(source, { ...plan, payments: [card, replacement] }).version).not.toBe(review.version);
    source.rows[1].payment.referenceNumber = "LATE";
    expect(reviewed(source).version).not.toBe(review.version);
    expect(reviewed(source).sourceVersion).not.toBe(review.sourceVersion);
  });

  it("retains voided applications in the source fingerprint without adding them to current cash", () => {
    const source = evidence();
    const original = reviewed(source);
    const retired = payment(3, 15);
    retired.payment.status = "voided";
    retired.payment.voidedAt = at;
    retired.balance.state = "voided";
    retired.balance.appliedAmountCents = 0;
    source.rows.push(retired);
    const revision = reviewed(source);
    expect(revision.before).toEqual(original.before);
    expect(revision.projectedPaidCents).toEqual(original.projectedPaidCents);
    expect(revision.applications).toEqual([
      { allocationId: 3, invoiceId: 8, paymentId: 3, appliedAmountCents: 15 }, ...original.applications,
    ]);
    expect(revision.sourceVersion).not.toBe(original.sourceVersion);
  });

  it.each([
    { label: "advance", amend(row: PaymentCorrectionEvidence["rows"][number]) { row.advance = true; } },
    { label: "split", amend(row: PaymentCorrectionEvidence["rows"][number]) {
      row.payment.totalAmountCents++;
      row.balance.appliedAmountCents = row.payment.totalAmountCents;
    } },
    { label: "unapplied funds", amend(row: PaymentCorrectionEvidence["rows"][number]) {
      row.payment.totalAmountCents++;
      row.balance.state = "available";
      row.balance.unappliedAmountCents = 1;
    } },
    { label: "repeat applications", amend(row: PaymentCorrectionEvidence["rows"][number]) {
      row.applications = [50, 51].map((amount, id) => ({ ...row.applications[0], id: id + 1, appliedAmountCents: amount }));
    } },
  ])("explains but never retires a payment with $label", ({ amend }) => {
    const source = evidence();
    amend(source.rows[0]);
    expect(reviewed(source, { payments: [] }).before[0]).toMatchObject({ canReplace: false, reason: expect.any(String) });
    expect(() => reviewed(source)).toThrowError(expect.objectContaining({ code: "AP_CORRECTION_PAYMENT_UNAVAILABLE" }));
  });

  it("rejects missing, disputed, mismatched, credited and stale settlement evidence", () => {
    const cases: Array<(source: PaymentCorrectionEvidence) => void> = [
      s => { s.invoice.status = "disputed"; }, s => { s.invoice.currency = "CAD"; },
      s => { s.rows[1].payment.vendorId++; }, s => { s.rows[0].payment.currency = "CAD"; },
      s => { s.rows[0].payment.status = "unknown"; }, s => { s.rows[0].payment.voidedAt = at; },
      s => { s.invoice.creditedAmountCents = 1; }, s => { s.hasCredits = true; },
      s => { s.invoice.paidAmountCents--; }, s => { s.invoice.balanceCents++; },
      s => { s.rows.pop(); }, s => { s.rows.push(s.rows[0]); },
      s => { s.rows[0].applications[0].apPaymentId++; }, s => { s.rows[0].applications[0].vendorInvoiceId++; },
      s => { s.rows[0].applications[0].appliedAmountCents = 0; },
      s => { s.rows[0].applications[0].id = s.rows[1].applications[0].id; },
      s => { s.rows[1].statedDate = "invalid"; }, s => { s.rows[0].payment.paymentCalendarDate = "2026-09-02"; },
    ];
    for (const mutate of cases) {
      const source = evidence();
      mutate(source);
      expect(() => reviewed(source)).toThrowError(expect.objectContaining({ name: "PaymentCorrectionError" }));
    }
  });

  it("prevents void-only, invalid external references, malformed days, zero and duplicate or excessive payments", () => {
    const invalid = [
      { ...plan, payments: [] }, { ...plan, replacePaymentId: 0 }, { payments: [card, card, card] },
      { payments: [card, { ...replacement, referenceNumber: " capture-2 " }] },
      { payments: [card, { ...replacement, totalAmountCents: Number.MAX_SAFE_INTEGER }] },
      ...[{ paymentDate: "2026-02-29" }, { referenceNumber: "   " }, { referenceNumber: "ref\nvalue" },
        { paymentMethod: "invalid" }, { totalAmountCents: 0 }, { totalAmountCents: -5 }, { totalAmountCents: 0.9 },
        { totalAmountCents: Number.MAX_SAFE_INTEGER + 1 }, { vendorId: 4 }, { invoiceId: 9 }].map(override => ({ payments: [{ ...card, ...override }] })),
    ];
    for (const request of invalid) expect(paymentCorrectionPlanSchema.safeParse(request).success).toBe(false);
    expect(() => reviewed(evidence(), { payments: [{ ...card, paymentDate: "2026-09-12" }] }))
      .toThrowError(expect.objectContaining({ code: "AP_CORRECTION_FUTURE_CAPTURE" }));
  });

  it("rejects an unchanged successor and checks the exact sum including retained cash", () => {
    const source = evidence();
    source.rows[0].payment.paymentCalendarDate = replacement.paymentDate;
    expect(() => reviewed(source, { replacePaymentId: 7, payments: [{ ...replacement, totalAmountCents: 101 }] }))
      .toThrowError(expect.objectContaining({ code: "AP_CORRECTION_PAYMENT_UNCHANGED" }));
    const maximum = { payments: [{ ...replacement, totalAmountCents: Number.MAX_SAFE_INTEGER - 300 }] };
    expect(reviewed(source, maximum).projectedPaidCents).toBe(Number.MAX_SAFE_INTEGER);
    maximum.payments[0].totalAmountCents++;
    expect(() => reviewed(source, maximum)).toThrowError(expect.objectContaining({ code: "AP_CORRECTION_PAYMENT_RANGE" }));
  });
});
