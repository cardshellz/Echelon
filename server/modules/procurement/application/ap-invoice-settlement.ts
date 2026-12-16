import { eq } from "drizzle-orm";
import { vendorInvoices } from "@shared/schema";
import { disputedPaymentOverrideSchema, type DisputedPaymentOverride, type InvoiceSettlement } from "@shared/procurement/ap-invoice-settlement";
import { readCommandAuthorityActor } from "../../identity/command-authority.api";
import { readInvoiceSettlements } from "../infrastructure/ap-invoice-settlement.repository";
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

/** A held amount has no reusable approval. An exception must match this exact
 * allocation, current settlement and actor, inside the payment transaction. */
export async function validateDisputedPayment(tx: ApLedgerDbClient, actorId: string | undefined,
  allocation: { vendorInvoiceId: number; appliedAmountCents: number; disputeOverride?: DisputedPaymentOverride },
  settlement: InvoiceSettlement): Promise<DisputeOverrideEvidence | null> {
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
  if (!authority.active || !authority.permissions.includes("purchasing:approve") || !authority.permissions.includes("purchasing:override_disputed_payment")) {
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
