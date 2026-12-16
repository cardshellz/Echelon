import { eq, inArray, or, sql } from "drizzle-orm";
import { apInvoiceTransitionPreviewSchema } from "@shared/procurement/ap-invoice-transition";
import { costInteger } from "../../inventory/cost-evidence-values.api";
import {
  apPaymentAllocations, apPayments, poDeposits, supplierCredits, supplierCreditLines, supplierCreditApplications,
  supplierCreditApplicationReversals, vendorInvoiceLines, vendorInvoices,
} from "@shared/schema";
import type { ApLedgerDbClient } from "../application/ap-ledger.service";
import { invoiceClaimSchema, sortedIds, type CompletionCredit, type CompletionInvoice, type CompletionPayment } from "../domain/ap-completion-evidence";
import { projectPaymentBalance } from "../domain/ap-payment-balance";
import { readInvoiceSettlements } from "./ap-invoice-settlement.repository";
import { readInvoiceCreditEvidence } from "./supplier-credit-settlement.repository";

export function rowsById<T>(rows: readonly T[], key: (row: T) => number) {
  const result = new Map<number, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = result.get(id) ?? [];
    group.push(row);
    result.set(id, group);
  }
  return result;
}

const supplierDocument = {
  id: vendorInvoices.id, vendorId: vendorInvoices.vendorId, currency: vendorInvoices.currency, status: vendorInvoices.status,
};

/** A paid bill may be claimed outside this page of POs. Read every forward
 * reference to it independently of invoice lines and shipment memberships. */
async function readInvoiceClaims(tx: ApLedgerDbClient, invoiceIds: number[]) {
  const ids = sql.param(invoiceIds);
  const claims = await tx.execute(sql`
    SELECT vendor_invoice_id AS "invoiceId", id AS "sourceId", 'order' AS kind, purchase_order_id AS "ownerId"
    FROM procurement.vendor_invoice_po_links WHERE vendor_invoice_id=ANY(${ids}::int[])
    UNION ALL
    SELECT vendor_invoice_id, id, 'direct', purchase_order_id
    FROM procurement.po_landed_costs WHERE vendor_invoice_id=ANY(${ids}::int[])
    UNION ALL
    SELECT vendor_invoice_id, id, 'shipment', inbound_shipment_id
    FROM procurement.inbound_freight_costs WHERE vendor_invoice_id=ANY(${ids}::int[])
    ORDER BY "invoiceId", kind, "sourceId"`);
  return rowsById(invoiceClaimSchema.array().parse(claims.rows), row => row.invoiceId);
}

export async function readCompletionInvoices(tx: ApLedgerDbClient, ids: number[], shipmentIds: number[]): Promise<CompletionInvoice[]> {
  if (!ids.length && !shipmentIds.length) return [];
  const headers = await tx.select({
    ...supplierDocument, inboundShipmentId: vendorInvoices.inboundShipmentId,
    invoicedAmountCents: vendorInvoices.invoicedAmountCents, paidAmountCents: vendorInvoices.paidAmountCents,
    creditedAmountCents: vendorInvoices.creditedAmountCents, balanceCents: vendorInvoices.balanceCents,
  }).from(vendorInvoices)
    .where(or(inArray(vendorInvoices.id, ids), inArray(vendorInvoices.inboundShipmentId, shipmentIds)))
    .orderBy(vendorInvoices.id);
  const invoiceIds = headers.map(row => row.id);
  if (!invoiceIds.length) return [];
  const claims = await readInvoiceClaims(tx, invoiceIds);
  const lines = await tx.select({
    id: vendorInvoiceLines.id, invoiceId: vendorInvoiceLines.vendorInvoiceId,
    freightCostId: vendorInvoiceLines.freightCostId, lineTotalCents: vendorInvoiceLines.lineTotalCents,
  }).from(vendorInvoiceLines).where(inArray(vendorInvoiceLines.vendorInvoiceId, invoiceIds)).orderBy(vendorInvoiceLines.id);
  const byInvoice = rowsById(lines, row => row.invoiceId);
  const matches = await readInvoiceSettlements(tx, headers);
  const credits = await readInvoiceCreditEvidence(tx, invoiceIds);
  const varianceIds = headers.filter(row => matches.get(row.id)?.hasPriceVariance
    && ["paid", "partially_paid", "approved"].includes(row.status)).map(row => row.id);
  const priceReviews = new Map<number, CompletionInvoice["priceReview"]>();
  if (varianceIds.length) {
    const approvals = await tx.execute(sql`SELECT DISTINCT ON (invoice_id) id,invoice_id,preview
      FROM procurement.ap_invoice_transition_reviews
      WHERE action='approve' AND invoice_id=ANY(${sql.param(varianceIds)}::int[]) ORDER BY invoice_id,id DESC`);
    for (const row of approvals.rows) {
      const id = costInteger(row.invoice_id, "reviewed invoice", 1);
      const preview = apInvoiceTransitionPreviewSchema.parse(row.preview);
      priceReviews.set(id, {
        id: costInteger(row.id, "approval ID", 1),
        accepted: preview.invoiceId === id && preview.action === "approve" && preview.priceVarianceAccepted === true,
        lines: preview.match?.lines ?? [],
      });
    }
  }
  return headers.map(row => ({
    ...row, lines: byInvoice.get(row.id) ?? [], match: matches.get(row.id)!, credits: credits.get(row.id) ?? [],
    claims: claims.get(row.id) ?? [],
    priceReview: priceReviews.get(row.id) ?? null,
  }));
}

/** Include funds linked only by a deposit and all applications of a shared
 * payment. Limiting the allocation query to the requested orders hides overspend. */
export async function readCompletionPayments(tx: ApLedgerDbClient, orderIds: number[], invoiceIds: number[]): Promise<CompletionPayment[]> {
  const headers = await tx.select({
    id: apPayments.id, vendorId: apPayments.vendorId, currency: apPayments.currency, status: apPayments.status,
    totalAmountCents: apPayments.totalAmountCents, advanceOrderId: poDeposits.purchaseOrderId,
  }).from(apPayments).leftJoin(poDeposits, eq(poDeposits.apPaymentId, apPayments.id))
    .where(or(inArray(poDeposits.purchaseOrderId, orderIds), inArray(apPayments.id, tx.select({ id: apPaymentAllocations.apPaymentId })
      .from(apPaymentAllocations).where(inArray(apPaymentAllocations.vendorInvoiceId, invoiceIds)))))
    .orderBy(apPayments.id);
  if (!headers.length) return [];
  const allocations = await tx.select({
    id: apPaymentAllocations.id, apPaymentId: apPaymentAllocations.apPaymentId,
    vendorInvoiceId: apPaymentAllocations.vendorInvoiceId, appliedAmountCents: apPaymentAllocations.appliedAmountCents,
    invoiceVendorId: vendorInvoices.vendorId, invoiceCurrency: vendorInvoices.currency, invoiceStatus: vendorInvoices.status,
  }).from(apPaymentAllocations).leftJoin(vendorInvoices, eq(vendorInvoices.id, apPaymentAllocations.vendorInvoiceId))
    .where(inArray(apPaymentAllocations.apPaymentId, headers.map(row => row.id))).orderBy(apPaymentAllocations.id);
  const byPayment = rowsById(allocations, row => row.apPaymentId);
  return headers.map(row => {
    const applications = byPayment.get(row.id) ?? [];
    return {
      ...row, balance: projectPaymentBalance(row, applications),
      applications: applications.map(({ id, vendorInvoiceId, appliedAmountCents }) => ({ id, invoiceId: vendorInvoiceId, appliedAmountCents })),
    };
  });
}

/** Discover credits from both directions. A draft or unapplied credit has no
 * live application and would be invisible in the target invoice's balance. */
export async function readCompletionCredits(tx: ApLedgerDbClient, invoices: CompletionInvoice[], returnCreditIds: number[]): Promise<CompletionCredit[]> {
  const targets = sortedIds([...returnCreditIds, ...invoices.flatMap(row => row.credits.map(credit => credit.creditId))]);
  if (!invoices.length && !targets.length) return [];
  const headers = await tx.select({
    id: supplierCredits.id, vendorId: supplierCredits.vendorId, currency: supplierCredits.currency,
    status: supplierCredits.status, sourceInvoiceId: supplierCredits.sourceInvoiceId,
    source: supplierDocument, totalAmountCents: supplierCredits.totalAmountCents,
  }).from(supplierCredits).leftJoin(vendorInvoices, eq(vendorInvoices.id, supplierCredits.sourceInvoiceId))
    .where(or(inArray(supplierCredits.sourceInvoiceId, invoices.map(row => row.id)), inArray(supplierCredits.id, targets)))
    .orderBy(supplierCredits.id);
  if (!headers.length) return [];
  const ids = headers.map(row => row.id);
  const lines = await tx.select({
    creditId: supplierCreditLines.supplierCreditId,
    line: { id: supplierCreditLines.id, invoiceLineId: supplierCreditLines.invoiceLineId,
      amountCents: supplierCreditLines.amountCents, disposition: supplierCreditLines.disposition, sourceEvidence: supplierCreditLines.sourceEvidence },
    source: { vendorInvoiceId: vendorInvoiceLines.vendorInvoiceId, purchaseOrderLineId: vendorInvoiceLines.purchaseOrderLineId },
  }).from(supplierCreditLines).leftJoin(vendorInvoiceLines, eq(vendorInvoiceLines.id, supplierCreditLines.invoiceLineId))
    .where(inArray(supplierCreditLines.supplierCreditId, ids)).orderBy(supplierCreditLines.id);
  const applications = await tx.select({
    creditId: supplierCreditApplications.supplierCreditId,
    application: { id: supplierCreditApplications.id, vendorInvoiceId: supplierCreditApplications.vendorInvoiceId,
      appliedAmountCents: supplierCreditApplications.appliedAmountCents },
    reversal: { id: supplierCreditApplicationReversals.id }, invoice: supplierDocument,
  }).from(supplierCreditApplications)
    .leftJoin(supplierCreditApplicationReversals, eq(supplierCreditApplicationReversals.applicationId, supplierCreditApplications.id))
    .leftJoin(vendorInvoices, eq(vendorInvoices.id, supplierCreditApplications.vendorInvoiceId))
    .where(inArray(supplierCreditApplications.supplierCreditId, ids)).orderBy(supplierCreditApplications.id);
  const linesByCredit = rowsById(lines, row => row.creditId);
  const applicationsByCredit = rowsById(applications, row => row.creditId);
  return headers.map(row => ({ ...row, lines: linesByCredit.get(row.id) ?? [], applications: applicationsByCredit.get(row.id) ?? [] }));
}
