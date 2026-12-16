import type { WorkspaceException } from "@shared/procurement/workspace";
import { ReceivingUnitSnapshotError, resolveReceivingUnitSnapshot } from "../../application/receiving-unit-snapshot";
import { custodyQuantities, ReceivingQuarantineError } from "../../domain/receiving-quarantine";
import { groupById, issue, quantity } from "./read";
import type { ReceiptEvidence } from "./receiving";
import type { Assignment } from "./shipping";

type Line = ReceiptEvidence["lines"][number];
export type DockLine = Pick<Line, "id" | "receivingOrderId" | "productVariantId" | "putawayLocationId"
  | "receivedQty" | "reversedQty" | "moved" | "unmatchedAudit"> & { units: number };
export type ReceiptCostScope = { receiptId: number; purchaseOrderLineId: number };

function postedUnit(
  line: Line, orderId: number, postings: ReceiptEvidence["postings"], reversals: ReceiptEvidence["reversals"],
): number | null {
  if (postings.length !== 1 || line.reversedQty > line.receivedQty) return null;
  try {
    const units = resolveReceivingUnitSnapshot({
      receivingLineId: line.id, receivingOrderId: line.receivingOrderId, purchaseOrderId: orderId,
      purchaseOrderLineId: line.purchaseOrderLineId, receiptStatus: "closed", receivedQty: line.receivedQty,
      unitsPerVariantSnapshot: line.unitsPerVariantSnapshot, postedReceipts: postings,
    });
    let reversed = 0;
    for (const reversal of reversals) {
      reversed += reversal.qty;
      if (reversed > line.reversedQty || reversal.receivingOrderId !== line.receivingOrderId ||
          reversal.qty * units !== reversal.baseUnitsReversed) return null;
    }
    return reversed === line.reversedQty ? units : null;
  } catch (error) {
    if (error instanceof ReceivingUnitSnapshotError) return null;
    throw error;
  }
}

/** Credits require the closed count, its original PO posting and every reversal.
 * No current catalog conversion and no receipt header quantity can replace them. */
export function projectReceipts(
  orderId: number, products: readonly { id: number; productId: number | null }[],
  assignments: readonly Assignment[], evidence: ReceiptEvidence,
) {
  const headers = new Map(evidence.receipts.map(row => [row.id, row]));
  const productsById = new Map(products.map(row => [row.id, row.productId]));
  const posted = groupById(evidence.postings, row => row.receivingLineId);
  const reversals = groupById(evidence.reversals, row => row.receivingLineId);
  const lineIds = new Set(evidence.lines.map(line => line.id));
  const credits = new Map<number, number>();
  const sources = new Map(assignments.map(row => [row.id, { ...row, receivedPieces: 0, custodyPieces: 0, releasedPieces: 0 }]));
  const byShipment = new Map<string, Assignment[]>();
  for (const row of assignments) {
    const key = `${row.inboundShipmentId}:${row.purchaseOrderLineId}`;
    const list = byShipment.get(key) ?? [];
    list.push(row);
    byShipment.set(key, list);
  }
  const exceptions: WorkspaceException[] = [];
  const dock: DockLine[] = [];
  const costs: ReceiptCostScope[] = [];
  let movementConflict = false;
  const invalidReceipts = new Set<number>();
  const invalid = (receiptId: number) => {
    if (invalidReceipts.has(receiptId)) return;
    invalidReceipts.add(receiptId);
    const header = headers.get(receiptId);
    const visible = header && (header.purchaseOrderId === null || header.purchaseOrderId === orderId);
    exceptions.push(issue("receiving", "RECEIPT_EVIDENCE_REVIEW", "Check the receipt, its posted units and any reversals.",
      visible ? receiptId : undefined));
  };
  for (const row of evidence.postings) if (!lineIds.has(row.receivingLineId)) invalid(row.receivingOrderId);
  for (const line of evidence.lines) {
    const { purchaseOrderLineId: owner, receivingOrderId, inboundShipmentLineId } = line;
    const receipt = headers.get(receivingOrderId);
    if (!receipt || (receipt.purchaseOrderId !== null && receipt.purchaseOrderId !== orderId)) {
      invalid(receivingOrderId);
      continue;
    }
    const records = posted.get(line.id) ?? [];
    const corrections = reversals.get(line.id) ?? [];
    if (receipt.status !== "closed" || line.receivedQty === 0) {
      if (records.length || corrections.length || line.reversedQty || line.moved) invalid(receivingOrderId);
      continue;
    }
    const units = postedUnit(line, orderId, records, corrections);
    if (!units || !owner || !productsById.has(owner) || (line.productId !== null && productsById.get(owner) !== line.productId)
        || (line.custodyAcceptance && (!line.acceptanceValid || !line.putawayComplete))) {
      invalid(receivingOrderId);
      continue;
    }
    const net = (line.receivedQty - line.reversedQty) * units - line.replacementPieces;
    if (net < 0) {
      invalid(receivingOrderId);
      continue;
    }
    credits.set(owner, (credits.get(owner) ?? 0) + net);
    costs.push({ receiptId: receivingOrderId, purchaseOrderLineId: owner });
    if (line.putawayComplete === 0 && net > 0) dock.push({ ...line, units });
    else if (line.unmatchedAudit || (line.moved > 0 && line.moved !== line.receivedQty - line.reversedQty)) movementConflict = true;

    if (receipt.inboundShipmentId === null && inboundShipmentLineId === null) continue;
    // Historical postings lacking a shipment line are usable only if this
    // exact shipment and PO line identify a single possible source.
    const matches = byShipment.get(`${receipt.inboundShipmentId}:${owner}`);
    const sourceId = inboundShipmentLineId ?? (matches?.length === 1 ? matches[0].id : null);
    const source = sourceId && sources.get(sourceId);
    if (!source || source.inboundShipmentId !== receipt.inboundShipmentId || source.purchaseOrderLineId !== owner) {
      invalid(receivingOrderId);
      continue;
    }
    source.receivedPieces += net;
  }
  const held = new Set<number>();
  for (const row of evidence.observations) {
    const receipt = headers.get(row.receivingOrderId);
    if (!receipt || (receipt.purchaseOrderId !== null && receipt.purchaseOrderId !== orderId)
        || row.receivedEvidence !== row.receivedQty || row.awaitingEvidence !== row.awaitingReceiptQty) {
      invalid(row.receivingOrderId);
      continue;
    }
    try {
      if (custodyQuantities(row).physicalHeldQty > 0) held.add(receipt.id);
    } catch (error) {
      if (!(error instanceof ReceivingQuarantineError)) throw error;
      invalid(receipt.id);
      continue;
    }
    if (row.inboundShipmentLineId === null) continue;
    const source = sources.get(row.inboundShipmentLineId);
    if (!source || !row.units || source.inboundShipmentId !== receipt.inboundShipmentId ||
        source.purchaseOrderLineId !== row.purchaseOrderLineId) {
      invalid(receipt.id);
      continue;
    }
    // Custody protects against duplicate intake. It is never posted PO credit.
    // Legacy unclassified returns continue to reserve their assignment.
    const custody = quantity.safeParse(source.custodyPieces +
      (row.observedQty - row.receivedQty - row.replacementQty - row.releasedQty) * row.units);
    const released = quantity.safeParse(source.releasedPieces + row.releasedQty * row.units);
    if (!custody.success || !released.success || row.releasedQty + row.replacementQty > row.returnedQty) {
      invalid(receipt.id);
      continue;
    }
    source.custodyPieces = custody.data;
    source.releasedPieces = released.data;
  }
  const conflict = exceptions.length > 0;
  for (const id of held) exceptions.push(issue("receiving", "CUSTODY_REVIEW", "Resolve the remaining quarantined goods.", id));
  return {
    credits: conflict ? null : credits, assignments: conflict ? null : [...sources.values()],
    dock: conflict || movementConflict ? null : dock, costs: conflict ? null : costs, exceptions,
  };
}
