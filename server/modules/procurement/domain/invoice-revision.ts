import { formatCentsExact } from "@shared/money-read";
import type { VendorInvoice, VendorInvoiceLine } from "@shared/schema";
import type { InvoiceRevisionInput, InvoiceRevisionPreview } from "@shared/procurement/invoice-revision";
import type { ShipmentRevisionCharge, ShipmentRevisionOption } from "@shared/procurement/shipment-charge-revision";
import type { PaymentCorrectionReview } from "./payment-correction";
import { deriveInvoiceFinancialState } from "./invoice-financial-state";

export class InvoiceRevisionError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 409) {
    super(message);
    this.name = "InvoiceRevisionError";
  }
}

export interface RevisionBill {
  invoice: VendorInvoice;
  lines: VendorInvoiceLine[];
  vendorName: string;
  activeVendor: boolean;
  hasTaxOrOrderSource: boolean;
}

type Totals = InvoiceRevisionPreview["before"];

export function billTotals(invoice: VendorInvoice): Totals {
  const { invoicedAmountCents: amountCents, paidAmountCents: paidCents, status, balanceCents } = invoice;
  return { amountCents, paidCents, status, balanceCents, overpaidCents: Math.max(0, paidCents - amountCents) };
}

const millsPerCent = BigInt(100); // Echelon stores four decimal places per invoice unit.
export function invoiceUnitMills(cents: number): number {
  if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(Number(BigInt(cents) * millsPerCent))) {
    throw new InvoiceRevisionError("REVISION_AMOUNT_RANGE", "A charge exceeds the supported unit cost range.");
  }
  return Number(BigInt(cents) * millsPerCent);
}

function sum(values: number[]): number {
  if (!values.every(Number.isSafeInteger)) throw new InvoiceRevisionError("REVISION_AMOUNT_RANGE", "Check the recorded line amounts.");
  const amount = values.reduce((total, value) => total + BigInt(value), BigInt(0));
  if (amount <= BigInt(0) || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new InvoiceRevisionError("REVISION_BILL_TOTAL", "The bill must have a positive total within the supported range.");
  }
  return Number(amount);
}

function matchesOriginal(line: VendorInvoiceLine, option: ShipmentRevisionOption): boolean {
  if (!option.linked || option.amountCents !== line.lineTotalCents) return false;
  if (line.freightCostId !== null) return option.invoiceLineId === line.id && line.freightCostId === option.chargeId;
  // Old bills often contain only a forward pointer. An explicit pairing is
  // still mandatory, and must agree with both original type and amount.
  return option.invoiceLineId === null && line.productName?.toLowerCase().trim().replaceAll("_", " ") === option.costType.replaceAll("_", " ");
}

export function chargeBlock(bill: RevisionBill, options: ShipmentRevisionOption[]): string | null {
  const { invoice, lines } = bill;
  if (!invoice.inboundShipmentId) return "Only the original shipment bill can revise shipment charges.";
  if (invoice.replacesInvoiceId || bill.hasTaxOrOrderSource || !lines.length || lines.some(line =>
    line.purchaseOrderLineId !== null || line.productVariantId !== null || line.costComponentEvidence !== null
    || line.qtyInvoiced !== 1 || line.unitCostCents !== line.lineTotalCents
    || (line.unitCostMills !== null && line.unitCostMills !== invoiceUnitMills(line.unitCostCents))
    || line.matchStatus !== "matched")) {
    return "Review mixed, replaced, taxed or unmatched bills in their original workflow.";
  }
  if (sum(lines.map(line => line.lineTotalCents)) !== invoice.invoicedAmountCents
      || new Set(lines.map(line => line.lineNumber)).size !== lines.length
      || options.filter(item => item.linked).length !== lines.length
      || lines.some(line => !options.some(item => matchesOriginal(line, item)))) {
    return "Reconcile the original bill lines and shipment charges before revising them.";
  }
  return null;
}

const money = (cents: number) => "USD " + formatCentsExact(cents);
function referenceHint(value: string | null): string {
  if (!value) return "no reference";
  return value.length > 4 ? "reference ending " + value.slice(-4) : "reference recorded";
}

const label = (value: string | null) => value?.replaceAll("_", " ") ?? "unspecified";

function describeCharge(row: ShipmentRevisionCharge, prior: ShipmentRevisionOption | undefined, bill: RevisionBill): string[] {
  if (!prior) return [`Add ${row.description} (${label(row.costType)}) for ${money(row.amountCents)}.`];
  const changes: string[] = [];
  if (prior.invoiceLineId === null) {
    changes.push(row.invoiceLineId === null ? `Include the existing charge for ${money(prior.amountCents)}`
      : `Confirm bill line ${bill.lines.find(line => line.id === row.invoiceLineId)?.lineNumber}`);
  }
  if (prior.vendorId !== bill.invoice.vendorId) changes.push(`Change biller from ${prior.vendorName ?? "unspecified"} to ${bill.vendorName}`);
  if (row.amountCents !== prior.amountCents) changes.push(`Change ${money(prior.amountCents)} to ${money(row.amountCents)}`);
  for (const [field, name] of [
    ["costType", "type"], ["description", "description"], ["performedByName", "performer"],
    ["invoiceDate", "date"], ["allocationMethod", "allocation"],
  ] as const) {
    if (row[field] !== prior[field]) changes.push(`Change ${name} from ${label(prior[field])} to ${label(row[field])}`);
  }
  return changes.map(change => `${row.description} — ${change}.`);
}

function reviewCharges(bill: RevisionBill, options: ShipmentRevisionOption[], charges: ShipmentRevisionCharge[]) {
  const blocked = chargeBlock(bill, options);
  if (blocked) throw new InvoiceRevisionError("REVISION_BILL_SOURCE", blocked);
  const changes: string[] = [];
  const remaining = new Map(bill.lines.map(line => [line.id, line]));
  for (const row of charges) {
    const original = options.find(item => item.chargeId === row.chargeId);
    const line = row.invoiceLineId === null ? undefined : remaining.get(row.invoiceLineId);
    if ((row.chargeId !== null && !original) || (row.invoiceLineId !== null && !line)
      || (line ? !original || !matchesOriginal(line, original) : original?.linked)) {
      throw new InvoiceRevisionError("REVISION_BILL_MAPPING", "Match each original bill line to its own shipment charge, using the original type and amount.");
    }
    if (line) remaining.delete(line.id);
    invoiceUnitMills(row.amountCents);
    changes.push(...describeCharge(row, original, bill));
  }
  if (remaining.size) throw new InvoiceRevisionError("REVISION_BILL_INCOMPLETE", "Review every original bill line once.");
  if (!changes.length) throw new InvoiceRevisionError("REVISION_BILL_UNCHANGED", "Choose a charge change or review payments only.");
  return { changes, amountCents: sum(charges.map(charge => charge.amountCents)) };
}

export function reviewInvoiceRevision(bill: RevisionBill, options: ShipmentRevisionOption[], input: InvoiceRevisionInput,
  payments: PaymentCorrectionReview): { before: Totals; after: Totals; changes: string[] } {
  const before = billTotals(bill.invoice);
  const { changes, amountCents } = input.charges ? reviewCharges(bill, options, input.charges)
    : { changes: [] as string[], amountCents: before.amountCents };
  const paidCents = payments.projectedPaidCents;
  if (paidCents > amountCents) throw new InvoiceRevisionError("REVISION_OVERPAID", "The revised payments exceed the invoice. Check the charges and captured amounts.");
  const retired = payments.before.find(row => row.paymentId === payments.plan.replacePaymentId);
  if (retired) changes.push(`Void the record for ${retired.paymentNumber} (${label(retired.paymentMethod)}, ${money(retired.totalAmountCents)}, ${retired.paymentDate ?? "undated"}, ${referenceHint(retired.referenceNumber)}).`);
  for (const [index, payment] of payments.plan.payments.entries()) {
    const action = index === 0 && retired ? "Replace with" : "Record";
    changes.push(`${action} ${label(payment.paymentMethod)} for ${money(payment.totalAmountCents)} on ${payment.paymentDate} (${referenceHint(payment.referenceNumber)}).`);
  }
  const projected = deriveInvoiceFinancialState({ status: before.status, invoiceAmountCents: amountCents, paidAmountCents: paidCents });
  return { before, changes, after: { amountCents, paidCents, overpaidCents: 0, ...projected } };
}
