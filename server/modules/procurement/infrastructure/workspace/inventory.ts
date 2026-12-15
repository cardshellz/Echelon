import { readReceiptDockStock, type ReceiptDockTask } from "../../../inventory/receipt-dock-stock.api";
import type { DockLine } from "./receiving-balances";
import { issue, type WorkspaceReader } from "./read";

export async function readInventory(reader: WorkspaceReader, dock: readonly DockLine[] | null) {
  const review = (receiptId?: number) => ({
    pendingPutawayPieces: null, evidence: null,
    exceptions: [issue("inventory", "PUTAWAY_REVIEW", "Reconcile the original dock lot and its recorded moves.", receiptId)],
  });
  if (!dock) return review();
  const tasks: ReceiptDockTask[] = [];
  for (const line of dock) {
    if (line.unmatchedAudit || !line.productVariantId || !line.putawayLocationId) return review(line.receivingOrderId);
    tasks.push({ lineId: line.id, receiptId: line.receivingOrderId, variantId: line.productVariantId,
      locationId: line.putawayLocationId, receivedQty: line.receivedQty });
  }
  const evidence = await readReceiptDockStock(reader, tasks);
  const stock = new Map(evidence.map(row => [row.lineId, row]));
  let pendingPutawayPieces = 0;
  for (const line of dock) {
    const remaining = line.receivedQty - line.reversedQty - line.moved;
    const lot = stock.get(line.id);
    if (remaining <= 0 || !lot?.lotId || lot.lotQty !== remaining) return review(line.receivingOrderId);
    pendingPutawayPieces += remaining * line.units;
  }
  return { pendingPutawayPieces, evidence, exceptions: [] };
}
