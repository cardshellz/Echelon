import {
  paymentCorrectionPlanSchema, revisionPaymentSchema, type PaymentCorrectionPlan, type RevisionPayment,
} from "@shared/procurement/payment-correction";
import type { PaymentBalance } from "@shared/procurement/ap-payment-contract";
import { costFingerprint } from "../../inventory/cost-evidence-values.api";
import { deriveInvoiceFinancialState } from "./invoice-financial-state";

export class PaymentCorrectionError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 409) {
    super(message);
    this.name = "PaymentCorrectionError";
  }
}

export interface PaymentCorrectionEvidence {
  invoice: {
    id: number; vendorId: number; currency: string; status: string;
    invoicedAmountCents: number; paidAmountCents: number; creditedAmountCents: number; balanceCents: number;
  };
  hasCredits: boolean;
  rows: {
    payment: {
      id: number; paymentNumber: string; vendorId: number; currency: string; status: string;
      paymentMethod: string; paymentCalendarDate: string | null; referenceNumber: string | null;
      totalAmountCents: number; voidedAt: Date | null;
    };
    statedDate: string;
    balance: PaymentBalance;
    advance: boolean;
    applications: { id: number; vendorInvoiceId: number; apPaymentId: number; appliedAmountCents: number }[];
  }[];
}

export interface PaymentCorrectionReview {
  invoiceId: number;
  vendorId: number;
  actorId: string;
  version: string;
  sourceVersion: string;
  applications: { allocationId: number; paymentId: number; invoiceId: number; appliedAmountCents: number }[];
  plan: PaymentCorrectionPlan;
  before: RevisionPayment[];
  retainedPaidCents: number;
  projectedPaidCents: number;
  retainedVersion: string;
}

function invalidSource(): never {
  throw new PaymentCorrectionError("AP_CORRECTION_PAYMENT_EVIDENCE", "Reconcile the original payments and bill before making this correction.");
}

function safeTotal(values: number[]): number {
  if (values.some(value => !Number.isSafeInteger(value) || value < 0)) invalidSource();
  const sum = values.reduce((total, amount) => total + BigInt(amount), BigInt(0));
  if (sum > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PaymentCorrectionError("AP_CORRECTION_PAYMENT_RANGE", "The total of these payments exceeds the supported range.");
  }
  return Number(sum);
}

function reviewHistory({ invoice, rows }: PaymentCorrectionEvidence): Pick<PaymentCorrectionReview, "before" | "applications"> {
  const before: RevisionPayment[] = [];
  const history: PaymentCorrectionReview["applications"] = [];
  const seen = new Set<number>();
  const allocations = new Set<number>();
  for (const { payment, statedDate, balance, advance, applications } of rows) {
    if (payment.vendorId !== invoice.vendorId || payment.currency !== invoice.currency || seen.has(payment.id)
      || (payment.paymentCalendarDate !== null && payment.paymentCalendarDate !== statedDate)
      || balance.issue || !applications.length) invalidSource();
    seen.add(payment.id);
    // Voiding retires the payment, never its historical invoice allocations.
    for (const row of applications) {
      if (row.apPaymentId !== payment.id || row.vendorInvoiceId !== invoice.id
        || !Number.isSafeInteger(row.id) || row.id <= 0 || allocations.has(row.id)
        || !Number.isSafeInteger(row.appliedAmountCents) || row.appliedAmountCents <= 0) invalidSource();
      allocations.add(row.id);
      history.push({ allocationId: row.id, paymentId: payment.id, invoiceId: invoice.id, appliedAmountCents: row.appliedAmountCents });
    }
    if (payment.status === "voided" && balance.state === "voided") continue;
    const applied = safeTotal(applications.map(row => row.appliedAmountCents));
    if (payment.status !== "completed" || payment.voidedAt !== null || balance.appliedAmountCents === null
      || applied > balance.appliedAmountCents || !["available", "fully_applied"].includes(balance.state)) invalidSource();

    const reason = advance ? "Review this advance on the purchase order."
      : applications.length !== 1 || applied !== payment.totalAmountCents || balance.state !== "fully_applied"
      ? "Only a whole payment applied once to this bill can be replaced." : null;
    // A legacy timestamp does not establish a verified external calendar date.
    const result = revisionPaymentSchema.safeParse({
      paymentId: payment.id, paymentNumber: payment.paymentNumber, paymentDate: payment.paymentCalendarDate ?? statedDate,
      paymentDateSource: payment.paymentCalendarDate === null ? "legacy_timestamp" : "recorded_calendar_date",
      referenceNumber: payment.referenceNumber, paymentMethod: payment.paymentMethod,
      totalAmountCents: payment.totalAmountCents, appliedAmountCents: applied, canReplace: !reason, reason,
    });
    if (!result.success) invalidSource();
    before.push(result.data);
  }
  return { before, applications: history.sort((a, b) => a.allocationId - b.allocationId) };
}

/** A reviewed combined revision can start with more cash than the old
 * document. The existing cash must still agree with every recorded amount.
 * The payment writer checks the NEW bill ceiling before recording anything. */
export function reviewPaymentCorrection(
  source: PaymentCorrectionEvidence, input: PaymentCorrectionPlan, actorId: string, at: Date,
): PaymentCorrectionReview {
  const { invoice } = source;
  if (!["approved", "partially_paid", "paid"].includes(invoice.status) || invoice.currency !== "USD"
    || !Number.isSafeInteger(invoice.invoicedAmountCents) || invoice.invoicedAmountCents <= 0) {
    throw new PaymentCorrectionError("AP_CORRECTION_BILL_UNAVAILABLE", "Select an approved USD invoice without an unresolved dispute.");
  }
  if (source.hasCredits || invoice.creditedAmountCents !== 0) {
    throw new PaymentCorrectionError("AP_CORRECTION_CREDIT_HISTORY", "Review this bill's supplier credit history before correcting its payments.");
  }
  const parsed = paymentCorrectionPlanSchema.safeParse(input);
  if (!parsed.success) throw new PaymentCorrectionError("AP_CORRECTION_PAYMENT_INVALID", "Check the selected payment and external payment details.", 400);
  const plan = parsed.data;
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) {
    throw new PaymentCorrectionError("AP_CORRECTION_CLOCK", "The payment correction clock is invalid.", 500);
  }
  if (plan.payments.some(payment => payment.paymentDate > at.toISOString().slice(0, 10))) {
    throw new PaymentCorrectionError("AP_CORRECTION_FUTURE_CAPTURE", "Use a completed payment date, no later than today.", 422);
  }

  const { before, applications } = reviewHistory(source);
  const paidAmountCents = safeTotal(before.map(payment => payment.appliedAmountCents));
  const state = deriveInvoiceFinancialState({ status: invoice.status, invoiceAmountCents: invoice.invoicedAmountCents, paidAmountCents });
  if (paidAmountCents !== invoice.paidAmountCents || state.status !== invoice.status || state.balanceCents !== invoice.balanceCents) invalidSource();
  if (plan.replacePaymentId !== undefined) {
    const previous = before.find(payment => payment.paymentId === plan.replacePaymentId);
    if (!previous?.canReplace) {
      throw new PaymentCorrectionError("AP_CORRECTION_PAYMENT_UNAVAILABLE", previous?.reason ?? "The selected payment is no longer available on this bill.");
    }
    const replacement = plan.payments[0];
    if (previous.paymentDateSource === "recorded_calendar_date"
      && previous.totalAmountCents === replacement.totalAmountCents && previous.paymentDate === replacement.paymentDate
      && previous.paymentMethod === replacement.paymentMethod
      && previous.referenceNumber?.trim().toLowerCase() === replacement.referenceNumber.toLowerCase()) {
      throw new PaymentCorrectionError("AP_CORRECTION_PAYMENT_UNCHANGED", "Keep the original payment if its details are unchanged.");
    }
  }
  const retained = before.filter(payment => payment.paymentId !== plan.replacePaymentId);
  const retainedPaidCents = safeTotal(retained.map(payment => payment.appliedAmountCents));
  const projectedPaidCents = safeTotal([retainedPaidCents, ...plan.payments.map(payment => payment.totalAmountCents)]);
  const review = {
    invoiceId: invoice.id, vendorId: invoice.vendorId, actorId, before, applications, plan, retainedPaidCents, projectedPaidCents,
    retainedVersion: costFingerprint(retained), sourceVersion: costFingerprint({ contract: 1, source }),
  };
  return { ...review, version: costFingerprint(review) };
}
