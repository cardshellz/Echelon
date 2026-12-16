import { eq } from "drizzle-orm";
import { vendorInvoices } from "@shared/schema";
import { disputeOverrideHistorySchema, disputedPaymentOverrideSchema, type DisputedPaymentOverride, type InvoiceSettlement } from "@shared/procurement/ap-invoice-settlement";
import { costInteger } from "../../inventory/cost-evidence-values.api";
import { readCommandAuthorityActor } from "../../identity/command-authority.api";
import { readDisputeOverrideEvents, readInvoiceSettlements } from "../infrastructure/ap-invoice-settlement.repository";
import { ApLedgerError, type ApLedgerDbClient } from "./ap-ledger.service";

export async function readInvoiceSettlementInTransaction(tx: ApLedgerDbClient, invoiceId: number): Promise<InvoiceSettlement> {
  const [invoice] = await tx.select().from(vendorInvoices).where(eq(vendorInvoices.id, invoiceId)).for("update");
  if (!invoice) throw new ApLedgerError("Invoice not found", 404, { code: "AP_INVOICE_NOT_FOUND" });
  return (await readInvoiceSettlements(tx, [invoice], true)).get(invoiceId)!;
}

export type DisputeOverrideEvidence = {
  invoiceId: number;
  actorId: string;
  reason: string;
  approvedOverrideCents: number;
  before: InvoiceSettlement;
  appliedAmountCents: number;
};

function hasOverrideAuthority(authority: Awaited<ReturnType<typeof readCommandAuthorityActor>>) {
  return authority.active && authority.permissions.includes("purchasing:approve")
    && authority.permissions.includes("purchasing:override_disputed_payment");
}

/** This is a read-only snapshot. Payment commands independently lock and verify
 * current grants, even if the user could view the decision a moment earlier. */
export async function readDisputeOverrideHistory(tx: ApLedgerDbClient, actorId: string | undefined, invoiceId: number,
  payments: readonly { apPaymentId: number; paymentNumber: string }[]) {
  if (!actorId || !payments.length) return undefined;
  const authority = await readCommandAuthorityActor(tx, actorId, { lock: false });
  if (!hasOverrideAuthority(authority) || !authority.permissions.includes("purchasing:view")) return undefined;
  const numbers = new Map(payments.map(row => [row.apPaymentId, row.paymentNumber]));
  const events = await readDisputeOverrideEvents(tx, invoiceId, [...numbers.keys()]);
  return disputeOverrideHistorySchema.parse(events.map(event => {
    const paymentId = costInteger(event.payment_id, "override payment ID", 1);
    // Raw PostgreSQL rows can carry timestamptz as an offset-bearing string.
    const recordedAt = typeof event.timestamp === "string" ? new Date(event.timestamp) : event.timestamp;
    if (event.target !== `payment:${paymentId}` || !numbers.has(paymentId) || !(recordedAt instanceof Date) || !Number.isFinite(recordedAt.getTime()))
      throw new ApLedgerError("The payment override history could not be verified.", 500, { code: "AP_PAYMENT_OVERRIDE_HISTORY_INVALID" });
    return { paymentId, paymentNumber: numbers.get(paymentId), amountCents: event.amount_cents,
      reason: event.reason, actorId: event.actor, recordedAt: recordedAt.toISOString() };
  }));
}

/** A held amount has no reusable approval. An exception must match this exact
 * allocation, current settlement and actor, inside the payment transaction. */
export async function validateDisputedPayment(tx: ApLedgerDbClient, actorId: string | undefined,
  allocation: { vendorInvoiceId: number; appliedAmountCents: number; disputeOverride?: DisputedPaymentOverride },
  settlement: InvoiceSettlement): Promise<DisputeOverrideEvidence | null> {
  // Overrides settle identified held goods. They cannot invent the source
  // of an unallocated invoice amount or reconstruct a missing order line.
  if (settlement.sourceIssue) throw new ApLedgerError(
    settlement.sourceIssue === "missing_order_lines"
      ? "Restore the order lines on this invoice before paying."
      : "Review the invoice total and any amounts outside its lines before paying.",
    409, { code: "AP_PAYMENT_INVOICE_SOURCE_REQUIRED", invoiceId: allocation.vendorInvoiceId, sourceIssue: settlement.sourceIssue });
  const excess = allocation.appliedAmountCents - settlement.payableCents;
  if (allocation.disputeOverride === undefined) {
    if (excess <= 0) return null;
    throw new ApLedgerError("This amount includes held goods. Pay the matched portion or review a separate override.", 409,
      { code: "AP_PAYMENT_DISPUTED_AMOUNT", invoiceId: allocation.vendorInvoiceId, payableCents: settlement.payableCents });
  }
  const parsed = disputedPaymentOverrideSchema.safeParse(allocation.disputeOverride);
  if (!parsed.success) throw new ApLedgerError("Provide the exact held amount, review version and a reason.", 400,
    { code: "AP_PAYMENT_OVERRIDE_INVALID" });
  if (!actorId) throw new ApLedgerError("Sign in to authorize a disputed payment.", 403, { code: "AP_PAYMENT_OVERRIDE_FORBIDDEN" });
  const authority = await readCommandAuthorityActor(tx, actorId);
  if (!hasOverrideAuthority(authority)) {
    throw new ApLedgerError("Separate permission is required to pay disputed amounts.", 403, { code: "AP_PAYMENT_OVERRIDE_FORBIDDEN" });
  }
  if (parsed.data.amountCents !== excess || excess > settlement.heldCents || parsed.data.settlementVersion !== settlement.version
    || settlement.lines.some(line => line.basis === "missing_link")) {
    throw new ApLedgerError("The held amount or invoice evidence changed. Review the invoice before overriding.", 409,
      { code: "AP_PAYMENT_OVERRIDE_STALE" });
  }
  return { invoiceId: allocation.vendorInvoiceId, actorId, reason: parsed.data.reason,
    approvedOverrideCents: excess, appliedAmountCents: allocation.appliedAmountCents, before: settlement };
}
