import type { PoLandedCostRecord } from "@shared/procurement/po-landed-cost";
import {
  directChargeInvoicePreviewSchema, type DirectChargeInvoiceOptions, type DirectChargeInvoicePreviewInput,
} from "@shared/procurement/direct-charge-invoice";
import { costFingerprint } from "../../inventory/cost-evidence-values.api";
import { chargeIdentityConflicts, normalizedChargeReference } from "./charge-identity";
import { checkInvoice } from "./ap-completion-settlement";
import type { CompletionInvoice, CompletionPayment } from "./ap-completion-evidence";

export class DirectChargeInvoiceError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 409) {
    super(message);
    this.name = "DirectChargeInvoiceError";
  }
}

export type ChargeBill = {
  option: DirectChargeInvoiceOptions["invoices"][number];
  document: CompletionInvoice;
  payments: CompletionPayment[];
  version: string;
};

/** A PO deposit cannot fund a standalone liability. Include all applications
 * of each wire to verify it has not been spent twice on a different bill. */
export function isStandaloneSettlement(invoice: CompletionInvoice, payments: readonly CompletionPayment[]): boolean {
  if (!["approved", "partially_paid", "paid"].includes(invoice.status)
    || ![invoice.invoicedAmountCents, invoice.paidAmountCents, invoice.creditedAmountCents, invoice.balanceCents]
      .every(amount => Number.isSafeInteger(amount) && amount >= 0)
    || invoice.claims.length || invoice.inboundShipmentId !== null || invoice.invoicedAmountCents <= 0
    || invoice.lines.some(line => line.freightCostId !== null || !Number.isSafeInteger(line.lineTotalCents))
    || invoice.match.lines.some(line => line.purchaseOrderLineId !== null || line.basis !== "manual")) return false;
  if (invoice.lines.length && invoice.lines.reduce((total, line) =>
    total + BigInt(line.lineTotalCents), BigInt(0)) !== BigInt(invoice.invoicedAmountCents)) return false;
  let applied = BigInt(0);
  for (const payment of payments) {
    if (payment.balance.issue) return false;
    if (payment.balance.state === "voided") continue;
    if (payment.advanceOrderId !== null || payment.vendorId !== invoice.vendorId || payment.currency !== invoice.currency) return false;
    for (const row of payment.applications) {
      if (!Number.isSafeInteger(row.appliedAmountCents) || row.appliedAmountCents <= 0) return false;
      if (row.invoiceId === invoice.id) applied += BigInt(row.appliedAmountCents);
    }
  }
  let valid = true;
  checkInvoice(invoice, applied, state => { if (state === "review_required") valid = false; });
  return valid;
}

export function reviewChargeBill(
  order: { id: number; poNumber: string; version: string }, records: readonly PoLandedCostRecord[],
  input: DirectChargeInvoicePreviewInput, bill: ChargeBill, actorId: string,
) {
  const selected = new Set(input.chargeIds);
  const charges = records.filter(row => selected.has(row.id));
  const { vendorId, vendorName, invoiceNumber, invoiceId, amountCents, status } = bill.option;
  if (charges.length !== selected.size || order.id !== input.purchaseOrderId
    || charges.some(row => row.purchaseOrderId !== order.id || row.vendorInvoiceId !== null
      || row.amountCents <= 0 || row.currency !== "USD" || (row.vendorId !== null && row.vendorId !== vendorId))) {
    throw new DirectChargeInvoiceError("DIRECT_CHARGE_UNAVAILABLE", "Select unlinked positive charges for this order and supplier.");
  }
  const reference = normalizedChargeReference(invoiceNumber);
  if (charges.some(row => normalizedChargeReference(row.invoiceNumber) && normalizedChargeReference(row.invoiceNumber) !== reference)
    || records.some(row => !selected.has(row.id) && (row.vendorId === vendorId || row.vendorId === null)
      && normalizedChargeReference(row.invoiceNumber) === reference)
    || charges.some(row => records.some(other => other.id !== row.id && chargeIdentityConflicts(
      { ...row, vendorId, reference: row.invoiceNumber }, { ...other, reference: other.invoiceNumber })))) {
    throw new DirectChargeInvoiceError("DIRECT_CHARGE_REFERENCE_CONFLICT", "Review conflicting bill references or possible duplicate charges.");
  }
  const sum = charges.reduce((total, row) => total + BigInt(row.amountCents), BigInt(0));
  if (sum !== BigInt(amountCents)) {
    throw new DirectChargeInvoiceError("DIRECT_CHARGE_TOTAL_MISMATCH", "Selected charges must equal the full invoice amount.");
  }
  const previewVersion = costFingerprint({ contract: 1, order, records, selected: charges.map(row => row.id), bill, actorId });
  return directChargeInvoicePreviewSchema.parse({
    purchaseOrderId: order.id, poNumber: order.poNumber, invoiceId, invoiceNumber, vendorId, vendorName,
    currency: "USD", invoiceStatus: status, amountCents, paidCents: bill.document.paidAmountCents,
    creditedCents: bill.document.creditedAmountCents, balanceCents: bill.document.balanceCents,
    charges: charges.map(row => ({ id: row.id, costType: row.costType, vendorId: row.vendorId,
      amountCents: row.amountCents, invoiceNumber: row.invoiceNumber })),
    previewVersion,
  });
}
