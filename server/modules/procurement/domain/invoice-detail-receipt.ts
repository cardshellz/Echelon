import type { InvoiceSettlement } from "@shared/procurement/ap-invoice-settlement";
import type { MatchSource } from "./ap-invoice-settlement";
import { hasOpenReceiptCommitment, invoiceReceiptState } from "./invoice-receipt-state";

export type InvoiceReceiptEvidence = {
  orderStatus: string;
  physicalStatus: string;
  lineStatus: string;
  ordered: number;
  received: number | null;
  cancelled: number | null;
  returned: number | null;
  invoiceLineTotalCents: number;
  poLineTotalCents: number | null;
};

/** A split bill competes with all non-void siblings on its PO line. A broken
 * link or a non-product sibling cannot establish an ordinary receipt wait. */
function totalBilledByLine(sources: readonly MatchSource[]) {
  const totals = new Map<number, bigint | null>();
  for (const row of sources) {
    const id = row.purchaseOrderLineId;
    if (id === null || row.voided) continue;
    const prior = totals.get(id);
    if (prior === null || !row.linked || row.freight || row.lineType !== "product" || row.orderUnitMills === null) {
      totals.set(id, null);
    } else {
      totals.set(id, (prior ?? BigInt(0)) + BigInt(row.invoicedQty));
    }
  }
  return totals;
}

/** Presentation only. Keep the authoritative settlement, including every
 * held quantity and cent, unchanged for approval, payment, and correction. */
export function awaitingReceiptLines(
  status: string,
  settlement: InvoiceSettlement,
  sources: readonly MatchSource[],
  details: readonly { id: number; purchaseOrderLineId: number | null; receiptEvidence: InvoiceReceiptEvidence | null }[],
): ReadonlySet<number> {
  const waiting = new Set<number>();
  if (settlement.sourceIssue || status === "disputed" || status === "voided") return waiting;
  const totals = totalBilledByLine(sources);
  const rows = new Map(details.map(row => [row.id, row]));
  for (const line of settlement.lines) {
    const id = line.purchaseOrderLineId;
    if (line.basis !== "accepted" || id === null || !line.heldQty || line.differenceMills !== 0) continue;
    const row = rows.get(line.invoiceLineId);
    const evidence = row?.receiptEvidence;
    const total = totals.get(id);
    if (!row || !evidence || row.purchaseOrderLineId !== id || total == null || total > BigInt(Number.MAX_SAFE_INTEGER)) continue;
    const { orderStatus, physicalStatus, lineStatus, ordered, received, cancelled, returned } = evidence;
    if (!hasOpenReceiptCommitment(orderStatus, physicalStatus) || !["open", "partially_received"].includes(lineStatus)
      || received === null || received !== line.acceptedQty || cancelled === null || returned !== 0) continue;
    // The product rate can agree even when a full line's packaging or other
    // charges differ. A partial invoice cannot be compared to the whole PO.
    if (line.invoicedQty === ordered && evidence.invoiceLineTotalCents !== evidence.poLineTotalCents) continue;
    const billedPieces = Number(total);
    const state = invoiceReceiptState({
      orderedPieces: ordered, receivedPieces: received, cancelledPieces: cancelled,
      openPieces: Math.max(0, ordered - cancelled - received),
      billedPieces, unmatchedPieces: Math.max(0, billedPieces - received),
    });
    if (state === "waiting") waiting.add(line.invoiceLineId);
  }
  return waiting;
}
