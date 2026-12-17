import type { InvoiceSettlement, InvoiceSettlementLine } from "@shared/procurement/ap-invoice-settlement";
import type { WorkspaceLineBilling } from "@shared/procurement/workspace";
import { sortedIds, type ApCompletion } from "./ap-completion-evidence";
import type { PoFinancialEvidenceInput } from "./po-financial-evidence";

export type BillingOrderLine = {
  id: number;
  orderQty: number;
  lineTotalCents: number | null;
  unitCostMills: number | null;
};

type BillPart = { invoiceId: number; line: InvoiceSettlementLine };
const limit = BigInt(Number.MAX_SAFE_INTEGER);
const exact = (value: bigint) => value >= -limit && value <= limit ? Number(value) : null;

function summarize(order: BillingOrderLine, parts: readonly BillPart[]): WorkspaceLineBilling | null {
  if (!Number.isSafeInteger(order.orderQty) || order.orderQty < 0
    || (order.lineTotalCents !== null && !Number.isSafeInteger(order.lineTotalCents))
    || (order.unitCostMills !== null && !Number.isSafeInteger(order.unitCostMills))) return null;
  let pieces = BigInt(0);
  let unmatched = BigInt(0);
  let cents = BigInt(0);
  let unitMills: number | null = parts[0].line.invoiceUnitMills;
  let differentRate = false;
  for (const { line } of parts) {
    // A hold changes what can be paid, not what the supplier billed. The
    // matched extension includes reviewed header shares and line rounding.
    pieces += BigInt(line.invoicedQty);
    unmatched += BigInt(line.heldQty);
    cents += BigInt(line.approvedCents) + BigInt(line.heldCents);
    if (unitMills !== line.invoiceUnitMills) unitMills = null;
    if (order.orderQty > 0 && line.invoicedQty > 0 && order.unitCostMills !== null
      && line.invoiceUnitMills !== order.unitCostMills) differentRate = true;
  }
  const billedPieces = exact(pieces);
  const unmatchedPieces = exact(unmatched);
  const billedCents = exact(cents);
  if (billedPieces === null || unmatchedPieces === null || billedCents === null) return null;
  const difference = billedPieces > 0 && billedPieces === order.orderQty && order.lineTotalCents !== null
    ? cents - BigInt(order.lineTotalCents) : null;
  return {
    invoiceIds: sortedIds(parts.map(part => part.invoiceId)).map(String),
    billedPieces, unmatchedPieces, billedCents, unitMills, differenceCents: difference === null ? null : exact(difference),
    priceVariance: differentRate || (difference !== null && difference !== BigInt(0)),
  };
}

/** The AP assessment has already verified ownership and whole-invoice totals.
 * A shared bill may lack a cash split while still having exact product lines.
 * Only merchandise sources participate, never standalone freight or charges. */
export function buildWorkspaceLineBilling(
  orderId: number, source: PoFinancialEvidenceInput, completion: ApCompletion,
  matches: ReadonlyMap<number, InvoiceSettlement>, orderLines: readonly BillingOrderLine[],
): Map<number, WorkspaceLineBilling> {
  const result = new Map<number, WorkspaceLineBilling>();
  if (orderId !== source.purchaseOrderId || orderId !== completion.purchaseOrderId
    || completion.workflow.evidence.invoicedAmountCents === null) return result;

  const conflicts = new Set(completion.issues.filter(issue => issue.code === "AP_INVOICE_CLAIM_CONFLICT")
    .map(issue => issue.invoiceId));
  const byLine = new Map<number, BillPart[]>();
  const incomplete = new Set<number>();
  for (const invoice of source.invoices) {
    if (invoice.status === "voided") continue;
    const match = matches.get(invoice.id);
    const lines = new Map(match?.lines.map(line => [line.invoiceLineId, line]));
    const verified = match && !match.sourceIssue && !conflicts.has(invoice.id)
      && match.lines.length === lines.size && lines.size === invoice.lines.length;
    for (const member of invoice.lines) {
      if (member.purchaseOrderId !== orderId || member.purchaseOrderLineId === null) continue;
      const id = member.purchaseOrderLineId;
      const line = lines.get(member.id);
      if (!verified || line?.basis !== "accepted" || line.purchaseOrderId !== orderId || line.purchaseOrderLineId !== id) {
        // Omitting a single unverified part would understate a split bill.
        incomplete.add(id);
        continue;
      }
      const parts = byLine.get(id) ?? [];
      parts.push({ invoiceId: invoice.id, line });
      byLine.set(id, parts);
    }
  }
  for (const order of orderLines) {
    const parts = byLine.get(order.id);
    if (!parts?.length || incomplete.has(order.id)) continue;
    const billing = summarize(order, parts);
    if (billing) result.set(order.id, billing);
  }
  return result;
}
