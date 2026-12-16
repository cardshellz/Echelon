import { z } from "zod";
import { PO_LINE_TYPES } from "@shared/procurement/po-line-type";
import type { SupplierHeaderShare } from "@shared/procurement/supplier-header-costs";
import { invoiceSettlementSchema, type InvoiceSettlement, type InvoiceSettlementLine } from "@shared/procurement/ap-invoice-settlement";
import { costFingerprint, costInteger } from "../../inventory/cost-evidence-values.api";

const signed = z.number().int().safe();
const count = signed.nonnegative();
const id = count.positive();
const documentSchema = z.object({
  id, status: z.enum(["draft", "received", "approved", "partially_paid", "paid", "disputed", "voided"]),
  invoicedAmountCents: signed, paidAmountCents: count, creditedAmountCents: count,
}).refine(value => value.invoicedAmountCents >= 0 || value.status === "voided", "Negative open invoice amount");
export type SettlementInvoice = {
  id: number; status: string; invoicedAmountCents: number; paidAmountCents: number; creditedAmountCents: number;
};
export const matchSourceSchema = z.object({
  invoiceId: id, invoiceLineId: id, lineNumber: id, invoicedQty: count, lineCents: signed,
  invoiceUnitMills: signed, purchaseOrderLineId: id.nullable(), purchaseOrderId: id.nullable(),
  orderUnitMills: signed.nullable(), acceptedQty: count.nullable(), orderedQty: count.nullable(),
  lineType: z.enum(PO_LINE_TYPES).nullable(), linked: z.boolean(), hasOrders: z.boolean(),
  freight: z.boolean(), approved: z.boolean(), approvalOrder: z.string().nullable(),
  voided: z.boolean(),
}).strict();
export type MatchSource = z.infer<typeof matchSourceSchema>;

export function currentInvoiceLineStatus(line: InvoiceSettlementLine | undefined) {
  if (!line || line.basis === "manual") return "pending";
  if (line.basis === "missing_link") return "po_line_missing";
  if (line.differenceMills) return "price_discrepancy";
  if (line.heldQty || line.heldCents) return "over_billed";
  return "matched";
}

function basisFor(row: MatchSource): InvoiceSettlementLine["basis"] {
  if (row.purchaseOrderLineId === null) {
    if (row.freight) return "commercial";
    return row.hasOrders ? "missing_link" : "manual";
  }
  if (!row.linked || !row.purchaseOrderId || !row.lineType || row.orderUnitMills === null) return "missing_link";
  return row.lineType === "product" ? "accepted" : "commercial";
}

// Approved documents keep priority when an earlier draft is later approved.
// The ID is a stable tie breaker for imports with the same approval time.
function priority(a: MatchSource, b: MatchSource): number {
  if (a.approved !== b.approved) return a.approved ? -1 : 1;
  const left = a.approvalOrder ?? "", right = b.approvalOrder ?? "";
  if (left !== right) return left < right ? -1 : 1;
  return a.invoiceId - b.invoiceId || a.invoiceLineId - b.invoiceLineId;
}

function matchLine(row: MatchSource, consumed: Map<number, bigint>): InvoiceSettlementLine {
  const basis = basisFor(row);
  let matchedQty = basis === "missing_link" || row.voided ? 0 : row.invoicedQty;
  if (row.purchaseOrderLineId !== null && basis !== "missing_link" && !row.voided) {
    const capacity = basis === "accepted" ? row.acceptedQty : row.orderedQty;
    const alreadyUsed = consumed.get(row.purchaseOrderLineId) ?? BigInt(0);
    const available = BigInt(capacity ?? 0) - alreadyUsed;
    matchedQty = available <= BigInt(0) ? 0 : Math.min(Number(available), row.invoicedQty);
    consumed.set(row.purchaseOrderLineId, alreadyUsed + BigInt(matchedQty));
  }
  // The invoice extension includes its own rounding, taxes and discounts.
  // Round a partial positive entitlement down and hold the remaining penny.
  // A signed discount always reduces the amount available for payment.
  const approvedCents = row.lineCents <= 0 ? row.lineCents
    : basis === "missing_link" || row.voided ? 0
    : row.invoicedQty === 0 ? (basis === "accepted" ? 0 : row.lineCents)
    : costInteger((BigInt(row.lineCents) * BigInt(matchedQty) / BigInt(row.invoicedQty)).toString(), "approvedCents", -Number.MAX_SAFE_INTEGER);
  const differenceMills = row.orderUnitMills === null ? null
    : costInteger((BigInt(row.invoiceUnitMills) - BigInt(row.orderUnitMills)).toString(), "differenceMills", -Number.MAX_SAFE_INTEGER);
  return {
    invoiceLineId: row.invoiceLineId, lineNumber: row.lineNumber,
    purchaseOrderId: row.purchaseOrderId, purchaseOrderLineId: row.purchaseOrderLineId,
    basis, invoicedQty: row.invoicedQty, acceptedQty: basis === "accepted" ? row.acceptedQty : null,
    matchedQty, heldQty: row.invoicedQty - matchedQty, approvedCents, heldCents: row.lineCents - approvedCents,
    invoiceUnitMills: row.invoiceUnitMills, orderUnitMills: row.orderUnitMills, differenceMills,
  };
}

/** An invoice-level adjustment can enter the matched amount only through the
 * reviewed supplier-header owner. Never treat a positive gap as received goods. */
export function invoiceHeaderReviewTargets(documents: readonly SettlementInvoice[], sources: readonly MatchSource[]) {
  const totals = new Map<number, bigint>();
  for (const row of sources) {
    if (row.hasOrders) totals.set(row.invoiceId, (totals.get(row.invoiceId) ?? BigInt(0)) + BigInt(row.lineCents));
  }
  return documents.filter(doc => doc.status !== "voided" && totals.has(doc.id)
    && totals.get(doc.id) !== BigInt(documentSchema.parse(doc).invoicedAmountCents))
    .map(doc => ({ kind: "invoice" as const, id: doc.id }));
}

type OrderEvidence = {
  linkedWithoutLines: ReadonlySet<number>;
  reviewedShares: readonly Pick<SupplierHeaderShare, "lineId" | "amountMills">[];
};

/** Derive the live limit from AP documents and accepted PO pieces. Snapshot fields
 * such as vendor_invoice_lines.qty_received never convey spending authority. */
export function matchInvoiceSettlements(documents: readonly SettlementInvoice[], sources: readonly MatchSource[], evidence?: OrderEvidence) {
  const consumed = new Map<number, bigint>();
  const byInvoice = new Map<number, InvoiceSettlementLine[]>();
  const linkedOrders = new Set(evidence?.linkedWithoutLines);
  const headerCents = new Map<number, bigint>();
  for (const share of evidence?.reviewedShares ?? []) {
    const mills = BigInt(costInteger(share.amountMills, "header share", -Number.MAX_SAFE_INTEGER));
    if (mills % BigInt(100) !== BigInt(0)) throw new RangeError("A supplier header share must use whole cents.");
    headerCents.set(share.lineId, (headerCents.get(share.lineId) ?? BigInt(0)) + mills / BigInt(100));
  }
  for (const row of sources.map(source => matchSourceSchema.parse(source)).sort(priority)) {
    if (row.hasOrders || row.purchaseOrderLineId !== null) linkedOrders.add(row.invoiceId);
    const adjusted = BigInt(row.lineCents) + (headerCents.get(row.invoiceLineId) ?? BigInt(0));
    const line = matchLine({ ...row, lineCents: costInteger(adjusted.toString(), "invoice line with header", -Number.MAX_SAFE_INTEGER) }, consumed);
    const lines = byInvoice.get(row.invoiceId) ?? [];
    lines.push(line);
    byInvoice.set(row.invoiceId, lines);
  }
  const output = new Map<number, InvoiceSettlement>();
  for (const document of documents) {
    const invoice = documentSchema.parse(document);
    const lines = (byInvoice.get(invoice.id) ?? []).sort((a, b) => a.lineNumber - b.lineNumber || a.invoiceLineId - b.invoiceLineId);
    const held = lines.reduce((sum, line) => sum + BigInt(line.heldCents), BigInt(0));
    const amount = BigInt(Math.max(0, invoice.invoicedAmountCents));
    const settled = BigInt(invoice.paidAmountCents) + BigInt(invoice.creditedAmountCents);
    const balance = settled < amount ? amount - settled : BigInt(0);
    const covered = lines.reduce((sum, line) => sum + BigInt(line.approvedCents) + BigInt(line.heldCents), BigInt(0));
    const sourceIssue = !linkedOrders.has(invoice.id) || invoice.status === "voided" || covered === amount ? undefined
      : lines.length ? "unverified_header" : "missing_order_lines";
    const blocked = invoice.status === "disputed" || invoice.status === "voided" || !!sourceIssue;
    const approved = blocked || held > amount ? BigInt(0) : amount - held;
    const payable = ["approved", "partially_paid"].includes(invoice.status) && approved > settled ? approved - settled : BigInt(0);
    const heldCents = blocked ? balance : held < balance ? held : balance;
    output.set(invoice.id, invoiceSettlementSchema.parse({
      lines, approvedCents: costInteger(approved.toString(), "approvedCents"),
      heldCents: costInteger(heldCents.toString(), "heldCents"),
      payableCents: costInteger(payable.toString(), "payableCents"),
      hasPriceVariance: lines.some(line => line.differenceMills !== null && line.differenceMills !== 0),
      ...(sourceIssue ? { sourceIssue } : {}),
      version: costFingerprint({ contract: 1, invoice, lines, ...(sourceIssue ? { sourceIssue } : {}) }),
    }));
  }
  return output;
}
