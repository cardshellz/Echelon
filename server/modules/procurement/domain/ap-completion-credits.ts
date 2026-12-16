import { supplierCreditDispositionSchema } from "@shared/procurement/supplier-credit";
import { supplierCreditBalance } from "./supplier-credit-balance";
import { supplierCreditDispositionMatches, supplierCreditSourceEvidenceSchema } from "./supplier-credit-source";
import type { ApCompletionEvidence, Report } from "./ap-completion-evidence";

export type ReturnedCredit = { pieces: bigint; cents: bigint };

/** Cash overrides never release an unmatched quantity. An approved credit may
 * explain the difference only via its retained departure and invoice line. */
export function assessCompletionCredits(input: ApCompletionEvidence, report: Report) {
  const covered = new Map<number, ReturnedCredit>();
  const returned = new Map<number, bigint>();
  const departures = new Map(input.departures.map(row => [row.id, row]));
  const sourceOrders = new Set(input.invoices.map(row => row.id));
  const creditedByLine = new Map<number, bigint>();
  for (const credit of input.credits) {
    const invoiceId = credit.sourceInvoiceId;
    const { total, applied, issues } = supplierCreditBalance(credit, credit.lines, credit.applications);
    for (const issue of issues) report("review_required", issue.code, issue.message, invoiceId);
    if (!credit.source || credit.source.vendorId !== credit.vendorId || credit.currency !== "USD"
      || credit.source.currency !== credit.currency || !["approved", "voided", "draft"].includes(credit.status)
      || (credit.status !== "voided" && !["approved", "partially_paid", "paid", "disputed"].includes(credit.source.status))
      || credit.applications.some(row => !row.reversal && !["approved", "partially_paid", "paid", "disputed"].includes(row.invoice?.status ?? ""))) {
      report("review_required", "AP_CREDIT_SOURCE_INVALID", "Review the supplier and invoice behind this credit.", invoiceId);
    }
    if (credit.status === "voided" || issues.length) continue;
    if (credit.status === "draft") {
      report("open", "AP_CREDIT_DRAFT", "Review the draft supplier credit.", invoiceId);
      continue;
    }
    if (sourceOrders.has(invoiceId) && applied < BigInt(total)) {
      report("open", "AP_CREDIT_AVAILABLE", "Apply the remaining supplier credit.", invoiceId);
    }
    for (const { line, source } of credit.lines) {
      const disposition = supplierCreditDispositionSchema.parse(line.disposition);
      creditedByLine.set(line.invoiceLineId, (creditedByLine.get(line.invoiceLineId) ?? BigInt(0)) + BigInt(line.amountCents));
      const departureId = disposition.kind === "quarantine_return" ? disposition.returnDispositionId
        : disposition.kind === "tax_reduction" ? disposition.quarantineAllocation?.returnDispositionId : undefined;
      if (departureId === undefined || !source || !input.lines.some(row => row.id === source.purchaseOrderLineId)) continue;
      const departure = departures.get(departureId);
      const evidence = supplierCreditSourceEvidenceSchema.safeParse(line.sourceEvidence);
      const retained = evidence.data?.returnSource;
      if (!departure || !evidence.success || !retained || evidence.data.issues.length || evidence.data.invoiceLineId !== line.invoiceLineId
        || evidence.data.invoiceId !== invoiceId || departure.lineId !== source.purchaseOrderLineId
        || departure.lineId !== evidence.data.purchaseOrderLineId || departure.lineId !== retained.purchaseOrderLineId
        || departure.observationId !== retained.observationId || departure.receivingLineId !== retained.receivingLineId
        || departure.productId !== departure.orderedProductId || departure.productId !== retained.productId
        || departure.productVariantId !== retained.productVariantId || departure.unitsPerVariant !== retained.unitsPerVariant
        || departure.reference !== retained.evidenceReference
        || !supplierCreditDispositionMatches({
          id: line.id, supplier_credit_id: credit.id, invoice_line_id: line.invoiceLineId, amount_cents: line.amountCents,
          disposition, source_evidence: line.sourceEvidence, status: credit.status,
        }, evidence.data)) {
        report("review_required", "AP_RETURN_CREDIT_UNVERIFIED", "Verify the returned units and the original invoice credit.", invoiceId);
        continue;
      }
      const quantity = BigInt(disposition.kind === "quarantine_return" ? disposition.quantity : 0);
      returned.set(departure.id, (returned.get(departure.id) ?? BigInt(0)) + quantity);
      const prior = covered.get(line.invoiceLineId);
      covered.set(line.invoiceLineId, {
        pieces: (prior?.pieces ?? BigInt(0)) + quantity * BigInt(departure.unitsPerVariant),
        cents: (prior?.cents ?? BigInt(0)) + BigInt(line.amountCents),
      });
    }
  }
  for (const invoice of input.invoices) {
    for (const line of invoice.match.lines) {
      const credited = creditedByLine.get(line.invoiceLineId);
      if (credited !== undefined && credited > BigInt(line.approvedCents) + BigInt(line.heldCents))
        report("review_required", "AP_CREDIT_EXCEEDS_SOURCE", "Credits exceed the original invoice line.", invoice.id);
    }
  }
  for (const departure of input.departures) {
    const quantity = returned.get(departure.id) ?? BigInt(0);
    if (quantity !== BigInt(departure.quantity)) {
      report(quantity > BigInt(departure.quantity) ? "review_required" : "open",
        "AP_QUARANTINE_CREDIT_PENDING", "Reconcile the supplier credit for returned or scrapped goods.");
    }
  }
  for (const row of input.returns) {
    if (row.resolution === "replacement") continue;
    if (row.creditState !== "matched" || row.resolution !== "credit") {
      report(row.creditState === "unmatched" || row.creditState === "partially_matched" ? "open" : "review_required",
        "AP_RETURN_CREDIT_PENDING", "Reconcile the supplier return with its approved credit.");
    }
  }
  return covered;
}
