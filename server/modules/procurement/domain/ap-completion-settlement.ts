import { sumInvoiceCredits } from "./invoice-credit-evidence";
import type { ApCompletionEvidence, CompletionInvoice, Report } from "./ap-completion-evidence";

function assessPayments(input: ApCompletionEvidence, report: Report) {
  const invoiceIds = new Set(input.source.invoices.map(invoice => invoice.id));
  const standaloneBills = new Set(input.invoices.filter(invoice => !invoiceIds.has(invoice.id)).map(invoice => invoice.id));
  const cash = new Map<number, bigint>();
  for (const payment of input.payments) {
    const advance = payment.advanceOrderId === input.source.purchaseOrderId;
    if (payment.balance.issue) {
      report("review_required", payment.balance.issue.code, payment.balance.issue.message);
      continue;
    }
    if (payment.balance.state === "voided") continue;
    // A PO advance may settle only a verified share of that PO's bill.
    // Shipment and direct-charge links alone never establish such a share,
    // including when the deposit originated on another order.
    const unlinkedCharge = payment.advanceOrderId !== null
      && payment.applications.some(row => standaloneBills.has(row.invoiceId));
    const invalidAdvance = advance && (payment.vendorId !== input.source.vendorId || payment.currency !== input.source.currency
      || payment.applications.some(row => !invoiceIds.has(row.invoiceId)));
    if (unlinkedCharge || invalidAdvance) {
      report("review_required", "AP_ADVANCE_SOURCE_INVALID", "Verify the supplier and purchase order for this advance.");
    }
    if (payment.balance.state === "available" && (advance || payment.advanceOrderId === null)) {
      report("open", advance ? "AP_ADVANCE_AVAILABLE" : "AP_PAYMENT_AVAILABLE",
        advance ? "Apply the remaining purchase order advance." : "Reconcile the unapplied payment balance.");
    }
    for (const row of payment.applications) {
      cash.set(row.invoiceId, (cash.get(row.invoiceId) ?? BigInt(0)) + BigInt(row.appliedAmountCents));
    }
  }
  return cash;
}

/** Merchandise can be attributed across POs by line. Freight belongs to a
 * single shipment (possibly serving many POs). Direct charges reconcile to
 * the entire invoice for one PO. No bill can satisfy two of these contracts. */
function conflictingInvoiceClaims(invoice: CompletionInvoice) {
  const directOrders = new Set<number>();
  let merchandise = invoice.match.lines.some(line => line.purchaseOrderLineId !== null);
  const freight = invoice.inboundShipmentId !== null || invoice.lines.some(line => line.freightCostId !== null);
  for (const claim of invoice.claims) {
    if (claim.invoiceId !== invoice.id) return true;
    if (claim.kind === "order") merchandise = true;
    if (claim.kind === "shipment" && claim.ownerId !== invoice.inboundShipmentId) return true;
    if (claim.kind === "direct") directOrders.add(claim.ownerId);
  }
  return directOrders.size > 1 || (merchandise && freight) || (directOrders.size > 0 && (merchandise || freight));
}

export function checkInvoice(invoice: CompletionInvoice, cash: bigint, report: Report) {
  const { status, id, match } = invoice;
  const credit = sumInvoiceCredits(invoice.credits, invoice.vendorId, invoice.currency);
  if (status === "voided") {
    if (cash || credit !== 0 || invoice.paidAmountCents !== 0 || invoice.creditedAmountCents !== 0)
      report("review_required", "AP_VOID_SETTLEMENT", "Review settlement still linked to a voided invoice.", id);
    return;
  }
  if (conflictingInvoiceClaims(invoice)) {
    report("review_required", "AP_INVOICE_CLAIM_CONFLICT", "Resolve competing claims on this supplier invoice.", id);
  }
  if (invoice.currency !== "USD" || credit === null || credit !== invoice.creditedAmountCents
    || cash !== BigInt(invoice.paidAmountCents) || !Number.isSafeInteger(invoice.balanceCents) || invoice.balanceCents < 0
    || cash + BigInt(credit) + BigInt(invoice.balanceCents) !== BigInt(invoice.invoicedAmountCents)
    || (status === "paid" && invoice.balanceCents !== 0)
    || (["received", "approved"].includes(status) && invoice.balanceCents !== invoice.invoicedAmountCents)
    || (status === "partially_paid" && (!invoice.balanceCents || invoice.balanceCents === invoice.invoicedAmountCents))) {
    report("review_required", "AP_SETTLEMENT_MISMATCH", "Reconcile the invoice to its completed payments and active credits.", id);
  }
  if (status === "disputed") report("review_required", "AP_DISPUTED", "Resolve the supplier invoice dispute.", id);
  else if (status === "received" || status === "draft") report("open", "AP_APPROVAL_PENDING", "Approve the supplier invoice.", id);
  else if (status !== "paid") report("open", "AP_INVOICE_OPEN", "Settle the supplier invoice.", id);
  if (match.sourceIssue || match.lines.some(line => line.basis === "missing_link")) {
    report("review_required", "AP_INVOICE_SOURCE_REVIEW", "Verify invoice line links and header amounts.", id);
  }
  if (match.hasPriceVariance && ["approved", "partially_paid", "paid"].includes(status)) {
    const approved = new Map(invoice.priceReview?.lines.map(line => [line.invoiceLineId, line]));
    if (!invoice.priceReview?.accepted || match.lines.some(line => {
      if (!line.differenceMills) return false;
      const prior = approved.get(line.invoiceLineId);
      return !prior || prior.invoiceUnitMills !== line.invoiceUnitMills || prior.orderUnitMills !== line.orderUnitMills
        || prior.purchaseOrderLineId !== line.purchaseOrderLineId;
    })) report("review_required", "AP_PRICE_REVIEW_REQUIRED", "Verify approval of the current supplier price difference.", id);
  }
}

/** A shipment can serve several POs. Its bill must reconcile in full, but its
 * gross amount is never added to every PO's attributed merchandise balance. */
function assessCharges(input: ApCompletionEvidence, report: Report) {
  const documents = new Map(input.invoices.map(doc => [doc.id, doc]));
  const goods = new Set(input.source.invoices.map(doc => doc.id));
  const costInvoices = new Set<number>();
  const directAmounts = new Map<number, bigint>();
  if (input.ambiguousShipment)
    report("review_required", "AP_SHIPMENT_OWNERSHIP_INVALID", "Review the purchase order associated with the shipment.");
  for (const charge of input.charges) {
    const { billing, invoiceId: id, amountCents } = charge;
    if (billing?.state === "review_required") {
      report("review_required", billing.issueCode ?? "AP_FREIGHT_OWNERSHIP_INVALID", billing.message, id);
      continue;
    }
    if (amountCents === null || !Number.isSafeInteger(amountCents) || amountCents < 0 || charge.currency !== "USD") {
      report("review_required", "AP_CHARGE_REVIEW", "Verify the amount and currency of the charge.", id);
      continue;
    }
    if (id === null || billing?.state === "voided") {
      if (amountCents > 0) report("open", "AP_CHARGE_UNBILLED", "Reconcile the outstanding freight or direct charge.", id);
      continue;
    }
    costInvoices.add(id);
    const invoice = documents.get(id);
    if (!invoice || invoice.status === "voided" || charge.vendorId !== invoice.vendorId || goods.has(id)
      || (billing && (billing.state !== "billed" || billing.activeInvoiceId !== id))) {
      report("review_required", "AP_CHARGE_SOURCE_REVIEW", "Verify charge ownership against the supplier invoice.", id);
      continue;
    }
    if (billing) {
      const billed = invoice.lines.filter(line => line.freightCostId === charge.id)
        .reduce((sum, line) => sum + BigInt(line.lineTotalCents), BigInt(0));
      if (billed !== BigInt(amountCents))
        report("review_required", "AP_CHARGE_DIFFERENCE", "Reconcile the freight charge to the billed amount.", id);
    } else {
      directAmounts.set(id, (directAmounts.get(id) ?? BigInt(0)) + BigInt(amountCents));
    }
  }
  for (const invoice of input.invoices) {
    if (invoice.status === "voided") continue;
    const direct = directAmounts.get(invoice.id);
    if (direct !== undefined && direct !== BigInt(invoice.invoicedAmountCents))
      report("review_required", "AP_DIRECT_CHARGE_DIFFERENCE", "Verify the direct charge and its invoice amount.", invoice.id);
    if (invoice.inboundShipmentId === null) continue;
    const amount = invoice.lines.reduce((sum, line) => sum + BigInt(line.lineTotalCents), BigInt(0));
    if (!costInvoices.has(invoice.id) || !invoice.lines.length || amount !== BigInt(invoice.invoicedAmountCents)
      || invoice.lines.some(line => !input.charges.some(charge => charge.shipmentId === invoice.inboundShipmentId
        && charge.id === line.freightCostId && charge.invoiceId === invoice.id))) {
      report("review_required", "AP_FREIGHT_INVOICE_UNASSIGNED", "Verify each freight invoice line against its shipment charge.", invoice.id);
    }
  }
}

export function assessSettlement(input: ApCompletionEvidence, report: Report) {
  const cash = assessPayments(input, report);
  for (const invoice of input.invoices) checkInvoice(invoice, cash.get(invoice.id) ?? BigInt(0), report);
  assessCharges(input, report);
}
