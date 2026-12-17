import { eq, inArray, sql } from "drizzle-orm";
import { apPaymentAllocations, apPayments, poDeposits, vendorInvoices } from "@shared/schema";
import type { PaymentCapture } from "@shared/procurement/payment-correction";
import type { ApLedgerDbClient } from "../application/ap-ledger.service";
import { PaymentCorrectionError, type PaymentCorrectionEvidence } from "../domain/payment-correction";
import { readPaymentBalances } from "./ap-payment-balance.repository";
import { hasInvoiceCreditHistory } from "./supplier-credit-settlement.repository";

/** Under the AP graph lock, retain the full history (including voids) in the
 * preview fingerprint. Only active applications appear as replaceable cash. */
export async function readPaymentCorrectionEvidence(
  tx: ApLedgerDbClient, invoiceId: number, lock = true,
): Promise<PaymentCorrectionEvidence> {
  const invoiceQuery = tx.select().from(vendorInvoices).where(eq(vendorInvoices.id, invoiceId));
  const [invoice] = await (lock ? invoiceQuery.for("update") : invoiceQuery);
  if (!invoice) throw new PaymentCorrectionError("AP_CORRECTION_BILL_MISSING", "This bill is unavailable.", 404);
  const hasCredits = await hasInvoiceCreditHistory(tx, invoiceId);
  const targetsQuery = tx.select().from(apPaymentAllocations)
    .where(eq(apPaymentAllocations.vendorInvoiceId, invoiceId))
    .orderBy(apPaymentAllocations.apPaymentId, apPaymentAllocations.id);
  const targets = await (lock ? targetsQuery.for("update") : targetsQuery);
  const grouped = new Map<number, typeof targets>();
  for (const allocation of targets) {
    const applications = grouped.get(allocation.apPaymentId) ?? [];
    applications.push(allocation);
    grouped.set(allocation.apPaymentId, applications);
  }
  if (!grouped.size) return { invoice, hasCredits, rows: [] };
  const paymentIds = [...grouped.keys()];
  // payment_date is timestamp without time zone. Preserve its stated day
  // when there is no verified calendar date, independent of server timezone.
  const paymentsQuery = tx.select({
    payment: apPayments, statedDate: sql<string>`to_char(${apPayments.paymentDate}, 'YYYY-MM-DD')`,
  }).from(apPayments)
    .where(inArray(apPayments.id, paymentIds)).orderBy(apPayments.id);
  const payments = await (lock ? paymentsQuery.for("update") : paymentsQuery);
  if (payments.length !== grouped.size) {
    throw new PaymentCorrectionError("AP_CORRECTION_PAYMENT_MISSING", "This bill references a missing payment. Review its history first.");
  }
  // A payment can also fund other invoices. Always compute the full balance
  // before deciding that the application to this one is its entire value.
  const balances = await readPaymentBalances(tx, payments.map(row => row.payment), { lockAllocations: lock });
  const depositsQuery = tx.select({ id: poDeposits.apPaymentId }).from(poDeposits)
    .where(inArray(poDeposits.apPaymentId, paymentIds)).orderBy(poDeposits.apPaymentId);
  const deposits = await (lock ? depositsQuery.for("share") : depositsQuery);
  const advances = new Set(deposits.map(row => row.id));
  return {
    invoice, hasCredits,
    rows: payments.map(({ payment, statedDate }) => ({
      payment, statedDate, balance: balances.get(payment.id)!, advance: advances.has(payment.id),
      applications: grouped.get(payment.id)!,
    })),
  };
}

/** The ordinary writer compares overlapping invoices and POs. A missing
 * capture can also be sitting on another bill or entirely unapplied.
 * Exclude only the original being retired for this exact successor. */
export async function hasConflictingCapture(
  tx: ApLedgerDbClient, vendorId: number, capture: PaymentCapture, replacedId?: number,
): Promise<boolean> {
  const result = await tx.execute(sql`
    SELECT p.id FROM procurement.ap_payments p
    WHERE p.vendor_id=${vendorId} AND p.status='completed'
      AND p.id IS DISTINCT FROM ${replacedId ?? null}::integer
      AND (
        LOWER(REGEXP_REPLACE(p.reference_number, '^[[:space:]]+|[[:space:]]+$', '', 'g'))=LOWER(${capture.referenceNumber})
        OR LOWER(REGEXP_REPLACE(p.check_number, '^[[:space:]]+|[[:space:]]+$', '', 'g'))=LOWER(${capture.referenceNumber})
        OR (NULLIF(btrim(p.reference_number),'') IS NULL AND NULLIF(btrim(p.check_number),'') IS NULL
          AND p.total_amount_cents=${capture.totalAmountCents} AND p.payment_method=${capture.paymentMethod}
          AND COALESCE(p.payment_calendar_date,p.payment_date::date)=${capture.paymentDate}::date)
      )
    ORDER BY p.id LIMIT 1 FOR UPDATE`);
  return result.rows.length > 0;
}
