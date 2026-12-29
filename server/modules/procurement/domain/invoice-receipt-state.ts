import { OPEN_COMMITTED_PO_STATUSES } from "@shared/procurement/purchase-order-status";
import type { PoPhysicalStatus } from "@shared/schema/procurement.schema";

export type InvoiceReceiptState = "waiting" | "matched" | "review";

// An approved PO can be billed while its physical track is still at draft.
const OPEN_PHYSICAL_STATUSES: readonly string[] = [
  "draft", "placed", "sent", "acknowledged", "shipped", "in_transit", "arrived", "receiving",
] satisfies PoPhysicalStatus[];

export function hasOpenReceiptCommitment(status: string, physicalStatus: string): boolean {
  return OPEN_COMMITTED_PO_STATUSES.includes(status) && OPEN_PHYSICAL_STATUSES.includes(physicalStatus);
}

interface ReceiptCoverage {
  billedPieces: number | null;
  unmatchedPieces: number | null;
  orderedPieces: number | null;
  cancelledPieces: number | null;
  receivedPieces: number | null;
  openPieces: number | null;
}

function isQuantity(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

/** Display classification only. Compare all active bills for one PO line to
 * accepted pieces and the still-open commitment. A split shipment can leave
 * more pieces in transit than the PO originally authorized. It cannot expand
 * the billing allowance. Payment and closure still use the full AP evidence. */
export function invoiceReceiptState(coverage: ReceiptCoverage): InvoiceReceiptState {
  const { billedPieces, unmatchedPieces, orderedPieces, cancelledPieces, receivedPieces, openPieces } = coverage;
  if (!isQuantity(billedPieces) || !isQuantity(unmatchedPieces) || !isQuantity(orderedPieces)
    || !isQuantity(cancelledPieces) || !isQuantity(receivedPieces) || !isQuantity(openPieces)
    || cancelledPieces > orderedPieces || unmatchedPieces !== Math.max(0, billedPieces - receivedPieces)) {
    return "review";
  }
  if (unmatchedPieces === 0) return "matched";
  if (billedPieces > orderedPieces - cancelledPieces || unmatchedPieces > openPieces) return "review";
  return "waiting";
}
