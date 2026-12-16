import { readIntegerCents } from "@shared/money-read";
import type { InvoiceAdvancePlan } from "@shared/procurement/ap-invoice-advance";
import type { InvoiceSettlement } from "@shared/procurement/ap-invoice-settlement";
import { canPayPoBill } from "@shared/procurement/po-deposit";
import { advanceCapacity, planInvoiceAdvances } from "../domain/ap-invoice-advance";
import type { PoFinancialEvidenceInput } from "../domain/po-financial-evidence";
import { findOverlappingPayment, lockInvoiceAdvances } from "../infrastructure/po-deposit.repository";
import { readInvoiceSettlementInTransaction } from "./ap-invoice-settlement";
import { ApLedgerError, executeApPaymentCommandInTransaction, type ApLedgerDbClient } from "./ap-ledger.service";
import { PoDepositError } from "./po-advance";

/** Preview uses the invoice owner's rollback-only savepoint. On commit the
 * owner verifies the fingerprint, including this exact plan, before saving. */
export async function reviewInvoiceAdvances(
  tx: ApLedgerDbClient,
  invoiceId: number,
  actorId: string,
  at: Date,
  choice: "apply" | "skip" | undefined,
  committing: boolean,
  sources: ReadonlyMap<number, PoFinancialEvidenceInput>,
  match?: InvoiceSettlement,
): Promise<InvoiceAdvancePlan | undefined> {
  const rows = (await lockInvoiceAdvances(tx, invoiceId)).filter(row =>
    row.balance.state === "available" || row.balance.state === "review_required");
  if (!rows.length) return undefined;
  const settlement = match ?? await readInvoiceSettlementInTransaction(tx, invoiceId);
  const capacity = new Map<number, number>();
  const candidates: Omit<InvoiceAdvancePlan["choices"][number], "appliedCents">[] = [];
  let unavailableReason: string | undefined;
  for (const row of rows) {
    const { payment, balance, purchaseOrderId } = row;
    if (balance.state !== "available" || !canPayPoBill(row.orderStatus)
      || payment.currency !== row.orderCurrency || payment.currency !== row.invoiceCurrency
      || payment.vendorId !== row.orderVendorId || payment.vendorId !== row.invoiceVendorId) {
      unavailableReason = "Review the advance history and supplier on the order. No advance will be applied.";
      break;
    }
    if (!capacity.has(purchaseOrderId)) {
      const source = sources.get(purchaseOrderId);
      const maximum = source && advanceCapacity(source, invoiceId, settlement);
      if (maximum == null) {
        unavailableReason = "The order's share of this bill could not be verified. Review its lines and payment history before applying an advance.";
        break;
      }
      capacity.set(purchaseOrderId, maximum);
    }
    // Historical duplicates must never force an application or prevent
    // approving the invoice without moving any cash.
    const reference = payment.referenceNumber?.trim() || payment.checkNumber?.trim();
    if (reference && await findOverlappingPayment(tx, {
      vendorId: payment.vendorId, invoiceIds: [], advancePoId: purchaseOrderId, excludePaymentId: payment.id,
    }, reference, payment.checkNumber?.trim())) {
      unavailableReason = "Several payments use the same reference. Review the payment history before applying an advance.";
      break;
    }
    candidates.push({
      paymentId: payment.id, paymentNumber: payment.paymentNumber, purchaseOrderId,
      poNumber: row.poNumber, balanceVersion: balance.version,
      availableCents: readIntegerCents(balance.unappliedAmountCents, "available advance"),
    });
  }
  const plan = planInvoiceAdvances({ candidates, capacity, choice, unavailableReason,
    payableCents: settlement.payableCents, invoiceBalanceCents: rows[0].invoiceBalanceCents });
  if (!plan) return undefined;
  if (committing && !plan.unavailableReason && choice === undefined) {
    throw new ApLedgerError("Confirm whether to apply the listed supplier advances.", 409,
      { code: "AP_ADVANCE_CONFIRMATION_REQUIRED" });
  }
  for (const row of plan.choices) {
    if (!row.appliedCents) continue;
    // Keep one writer for manual applications and approval-time applications.
    // Its audit and allocations share the outer invoice command's receipt.
    try {
      await executeApPaymentCommandInTransaction("apply_payment", {
        now: at, userId: actorId, paymentId: row.paymentId, depositPurchaseOrderId: row.purchaseOrderId,
        application: { expectedVersion: row.balanceVersion, reason: "Apply supplier advance at invoice approval",
          allocations: [{ vendorInvoiceId: invoiceId, appliedAmountCents: row.appliedCents }] },
      }, tx);
    } catch (error) {
      if (error instanceof PoDepositError)
        throw new ApLedgerError(error.message, error.statusCode, { code: error.code, ...error.details });
      throw error;
    }
  }
  return plan;
}
