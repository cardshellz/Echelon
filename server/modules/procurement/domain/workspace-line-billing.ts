import type { InvoiceSettlement, InvoiceSettlementLine } from "@shared/procurement/ap-invoice-settlement";
import type { WorkspaceLineBilling, WorkspaceSnapshot } from "@shared/procurement/workspace";
import type { ApProgressEvidence, ApReceiptHold } from "./ap-completion";
import { sortedIds, type ApCompletion } from "./ap-completion-evidence";
import { hasOpenReceiptCommitment, invoiceReceiptState, type InvoiceReceiptState } from "./invoice-receipt-state";
import { isFinancialException } from "./order-completion";
import { waitingReceiptAlerts, type InspectedAlerts } from "./workspace-receipt-alerts";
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

function receiptState(
  bill: WorkspaceLineBilling, line: WorkspaceSnapshot["order"]["lines"][number], open: boolean,
  hold: ApReceiptHold | null | undefined,
): InvoiceReceiptState {
  if (hold === null || (hold?.heldPieces ?? BigInt(0)) !== BigInt(bill.unmatchedPieces)) return "review";
  const covered = exact(hold?.creditedPieces ?? BigInt(0));
  if (covered === null || covered < 0 || covered > bill.unmatchedPieces) return "review";
  // Preserve AP's gross quantities in the response. Only AP's exact
  // line-specific credit coverage reduces the unexplained quantity.
  return invoiceReceiptState({
    orderedPieces: line.orderedPieces, cancelledPieces: line.cancelledPieces,
    billedPieces: bill.billedPieces - covered, unmatchedPieces: bill.unmatchedPieces - covered,
    receivedPieces: line.receivedPieces, openPieces: open ? line.openPieces : 0,
  });
}

/** A hold is routine only when every affected line has a verified, open
 * commitment and no other AP review reason. Never infer this from a PO total. */
export function classifyWorkspaceBilling(
  snapshot: WorkspaceSnapshot, completion: ApCompletion, progress: ApProgressEvidence,
  billing: ReadonlyMap<number, WorkspaceLineBilling>,
  inspection?: InspectedAlerts,
) {
  const { order } = snapshot;
  const open = hasOpenReceiptCommitment(order.status, order.physicalStatus);
  const lines = new Map<number, WorkspaceLineBilling>();
  let waiting = false;
  let review = false;
  for (const line of order.lines) {
    const id = Number(line.id);
    const bill = billing.get(id);
    if (!bill) continue;
    const state = receiptState(bill, line, open, progress.holds.get(id));
    if (state === "waiting") waiting = true;
    if (state === "review") review = true;
    lines.set(id, { ...bill, receiptState: state });
  }
  const held = completion.issues.find(issue => issue.code === "AP_UNMATCHED_INVOICE");
  // A pending credit can explain the shortage instead of a future delivery.
  // Until AP verifies the specific credit, retain the reconciliation reason.
  const pendingReturn = held && completion.issues.find(issue =>
    issue.code === "AP_RETURN_CREDIT_PENDING" || issue.code === "AP_QUARANTINE_CREDIT_PENDING");
  const covered = !!held && waiting && !review && !progress.review && !pendingReturn
    && [...progress.holds.keys()].every(id => lines.has(id));
  const awaitingExceptions = covered && inspection ? waitingReceiptAlerts(snapshot, lines, inspection) : [];
  const routine = new Set(awaitingExceptions.map(row => row.index));
  const issue = progress.review ?? snapshot.exceptions.find((row, index) => !routine.has(index) && isFinancialException(row))
    ?? pendingReturn;
  const awaitingReceipts = covered && !issue;
  const reason = issue ?? (awaitingReceipts ? null : held);
  const billingReview = reason ? { code: reason.code, message: reason.message } : null;
  return { lines, awaitingReceipts, billingReview, awaitingExceptions };
}
