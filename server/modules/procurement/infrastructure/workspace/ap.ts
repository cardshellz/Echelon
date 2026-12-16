import { sql } from "drizzle-orm";
import { z } from "zod";
import { readIntegerCents } from "@shared/money-read";
import type { WorkspaceException, WorkspaceSource } from "@shared/procurement/workspace";
import { projectPaymentBalance } from "../../domain/ap-payment-balance";
import { buildPoFinancialWorkflow } from "../../domain/po-financial-workflow";
import type { WorkspaceApEvidence } from "../../application/ap-completion";
import { readPoFinancialEvidenceSourcesWithClient } from "../../infrastructure/po-financial-evidence.repository";
import { databaseId, groupById, issue, label, readEvidence, type OrderScope, type WorkspaceReader } from "./read";

const document = z.object({ id: databaseId, number: label, status: label });
const payment = document.extend({
  vendorId: databaseId, currency: label, totalAmountCents: z.string(), advanceOrderId: databaseId.nullable(),
});
const allocation = z.object({
  id: databaseId, apPaymentId: databaseId, vendorInvoiceId: databaseId, appliedAmountCents: z.string(),
  invoiceVendorId: databaseId.nullable(), invoiceCurrency: label.nullable(), invoiceStatus: label.nullable(),
});

function reference(row: z.infer<typeof document>): WorkspaceSource {
  return { id: String(row.id), number: row.number, status: row.status };
}

async function readCash(
  reader: WorkspaceReader, scope: OrderScope, paymentIds: readonly number[], linkedBills: ReadonlySet<number>,
) {
  // Never infer a PO advance from a supplier match. A bill payment may
  // serve multiple POs, and a genuine advance may have no allocations yet.
  const payments = await readEvidence(reader, sql`
    SELECT p.id, p.payment_number AS number, p.status, p.vendor_id AS "vendorId", p.currency,
      p.total_amount_cents::text AS "totalAmountCents", d.purchase_order_id AS "advanceOrderId"
    FROM procurement.ap_payments p
    LEFT JOIN procurement.po_deposits d ON d.ap_payment_id = p.id
    WHERE d.purchase_order_id = ${scope.orderId} OR p.id = ANY(${sql.param(paymentIds)}::int[])
    ORDER BY p.id`, payment);
  const allocations = await readEvidence(reader, sql`
    SELECT a.id, a.ap_payment_id AS "apPaymentId", a.vendor_invoice_id AS "vendorInvoiceId",
      a.applied_amount_cents::text AS "appliedAmountCents", i.vendor_id AS "invoiceVendorId",
      i.currency AS "invoiceCurrency", i.status AS "invoiceStatus"
    FROM procurement.ap_payment_allocations a
    LEFT JOIN procurement.vendor_invoices i ON i.id = a.vendor_invoice_id
    WHERE a.ap_payment_id = ANY(${sql.param(payments.map(row => row.id))}::int[]) ORDER BY a.id`, allocation);
  const byPayment = groupById(allocations, row => row.apPaymentId);
  const missing = new Set(paymentIds);
  const exceptions: WorkspaceException[] = [];
  const sources: WorkspaceSource[] = [];
  let advances = BigInt(0);
  let unapplied = BigInt(0);
  for (const row of payments) {
    missing.delete(row.id);
    const applications = byPayment.get(row.id) ?? [];
    const balance = projectPaymentBalance(row, applications);
    const advance = row.advanceOrderId === scope.orderId;
    if (row.vendorId !== scope.vendorId || row.currency !== scope.currency || balance.state === "review_required" ||
        (advance && applications.some(item => !linkedBills.has(item.vendorInvoiceId)))) {
      exceptions.push(issue("ap", "PAYMENT_EVIDENCE_REVIEW", "Review this payment and all its invoice applications.",
        row.vendorId === scope.vendorId ? row.id : undefined));
      continue;
    }
    sources.push(reference(row));
    if (advance && balance.state !== "voided") {
      advances += BigInt(readIntegerCents(row.totalAmountCents, "advance"));
      unapplied += BigInt(readIntegerCents(balance.unappliedAmountCents, "unapplied advance"));
    }
  }
  if (missing.size) exceptions.push(issue("ap", "MISSING_PAYMENT", "Review missing payment records.", scope.orderId));
  return {
    exceptions, sources, evidence: { payments, allocations },
    advanceCents: exceptions.length ? null : readIntegerCents(advances, "advance total"),
    unappliedAdvanceCents: exceptions.length ? null : readIntegerCents(unapplied, "unapplied advance total"),
  };
}

export async function readAp(reader: WorkspaceReader, scope: OrderScope, owner?: WorkspaceApEvidence) {
  const input = owner?.source ?? (await readPoFinancialEvidenceSourcesWithClient(reader, [scope.orderId])).get(scope.orderId);
  if (!input || input.purchaseOrderId !== scope.orderId || input.currency !== scope.currency || input.vendorId !== scope.vendorId
    || (owner && owner.completion.purchaseOrderId !== scope.orderId)) {
    throw new Error("Order and payable identity differ");
  }
  // Reuse AP's complete line attribution, credit reversals and shared invoice
  // policy. Whole-document totals on the legacy PO cache are not evidence.
  // A reviewed supplier header changes the attributed extension. Rebuilding
  // from raw invoice lines would reject the exact shares already verified by AP.
  const workflow = owner?.completion.workflow ?? buildPoFinancialWorkflow(input);
  const totals = workflow.evidence;
  const own = input.invoices.filter(row => row.vendorId === scope.vendorId && row.currency === scope.currency);
  const ids = [...new Set(own.map(row => row.id))];
  const invoices = await readEvidence(reader, sql`
    SELECT id, invoice_number AS number, status FROM procurement.vendor_invoices
    WHERE id = ANY(${sql.param(ids)}::int[]) ORDER BY id`, document);
  if (invoices.length !== ids.length) throw new Error("A linked invoice is missing");
  const paymentIds = [...new Set(own.flatMap(row => row.payments.map(payment => payment.paymentId)))];
  const linkedBills = new Set(own.filter(row => row.links.some(link => link.purchaseOrderId === scope.orderId)).map(row => row.id));
  const cash = await readCash(reader, scope, paymentIds, linkedBills);
  const visible = new Set(ids);
  const exceptions = totals.reviewReasons.map(reason => issue("ap", reason.code, reason.message,
    reason.invoiceId && visible.has(reason.invoiceId) ? reason.invoiceId : undefined));
  if (workflow.state === "review_required" && !exceptions.length) {
    exceptions.push(issue("ap", "AP_WORKFLOW_REVIEW", "Review outstanding invoice approvals and disputes.", scope.orderId));
  }
  const validCash = !cash.exceptions.length;
  const balances = {
    billedCents: totals.invoicedAmountCents,
    paidCents: validCash ? totals.paidAmountCents : null,
    creditedCents: totals.creditedAmountCents ?? null,
    outstandingCents: validCash ? totals.outstandingAmountCents : null,
    advanceCents: cash.advanceCents, unappliedAdvanceCents: cash.unappliedAdvanceCents,
  };
  return {
    balances, financialStatus: validCash ? workflow.state : "review_required",
    invoices: invoices.map(reference), payments: cash.sources, exceptions: [...exceptions, ...cash.exceptions],
    evidence: { input, cash: cash.evidence },
  };
}
