import { ReceivingCloseIntegrityError } from "./receiving-close-integrity.domain";

export const SHIPMENT_STATUSES: ReadonlySet<string> = new Set([
  "draft", "booked", "in_transit", "at_port", "customs_clearance", "delivered", "costing", "closed", "cancelled",
]);

export interface PurchaseBalance {
  id: number;
  orderQty: number;
  receivedQty: number | null;
  cancelledQty: number | null;
}

export interface ReceiptAssignment {
  id: number;
  inboundShipmentId: number;
  shipmentStatus?: string;
  purchaseOrderLineId: number;
  qtyShipped: number;
  receivedPieces: number;
  custodyPieces: number;
  /** Closed without receipt via an explicit supplier return or loss. */
  releasedPieces?: number;
}

interface ResolvedCount {
  id: number;
  sku: string | null;
  purchaseOrderLineId: number | null;
  inboundShipmentLineId: number | null;
  receivedQty: number;
  unitsPerVariantSnapshot: number | null;
}

export interface ReceiptExcess {
  lineId: number;
  sku: string | null;
  expectedQty: number;
  receivedQty: number;
  purchaseOrderLineId: number;
  inboundShipmentLineId: number | null;
}

const MAX_PIECES = 2_147_483_647;

/** A documented short close may settle a delivered shortage. It cannot
 * cancel a still-reserved delivery or goods awaiting final disposition. */
export function pendingShortCloseShipments(assignments: readonly ReceiptAssignment[]): number[] {
  const pending = new Set<number>();
  for (const row of assignments) {
    if (row.shipmentStatus && ["delivered", "costing", "closed", "cancelled"].includes(row.shipmentStatus)) continue;
    if (pieces(row.qtyShipped) > pieces(row.receivedPieces) + pieces(row.releasedPieces ?? 0)) {
      pending.add(row.inboundShipmentId);
    }
  }
  return [...pending].sort((a, b) => a - b);
}

function pieces(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_PIECES) {
    throw new RangeError("Invalid piece quantity in receiving evidence");
  }
  return value;
}

/** The same balance is consumed by shipment planning and by direct intake.
 * Shipment credits satisfy their own assignment, even if another shipment
 * arrived short or over. All inputs are verified base-piece quantities. */
export function purchaseCommitmentBalance(
  ordered: number, cancelled: number, committed: number, directReceived: number,
): number {
  return ordered - cancelled - committed - directReceived;
}

export function purchaseReceiptCapacity(line: PurchaseBalance, assignments: readonly ReceiptAssignment[]) {
  let outstandingAssignments = 0;
  let assigned = 0;
  let shipmentCredits = 0;
  for (const source of assignments) {
    if (source.purchaseOrderLineId !== line.id) continue;
    const committed = pieces(pieces(source.qtyShipped) - pieces(source.releasedPieces ?? 0));
    pieces(source.custodyPieces);
    assigned = pieces(assigned + committed);
    shipmentCredits = pieces(shipmentCredits + pieces(source.receivedPieces));
    outstandingAssignments = pieces(outstandingAssignments + Math.max(0, committed - source.receivedPieces));
  }
  const ordered = pieces(line.orderQty);
  const cancelled = pieces(line.cancelledQty ?? 0);
  const directCredits = pieces(line.receivedQty ?? 0) - shipmentCredits;
  const available = purchaseCommitmentBalance(ordered, cancelled, assigned, directCredits);
  // Direct delivery may itself have a confirmed overage. An overlap is
  // possible only when a second, still-outstanding assignment exists.
  const conflictingCredits = directCredits < 0 || cancelled > ordered || assigned > ordered - cancelled ||
    (directCredits > 0 && available < 0 && outstandingAssignments > 0);
  return {
    directPieces: conflictingCredits ? 0 : Math.max(0, available),
    assigned,
    outstandingAssignments,
    conflictingCredits,
  };
}

/** Only resolved, locked rows are compared. A source conflict cannot be
 * turned into a legitimate excess by using another request key. */
export function reviewReceiptCounts(input: {
  receivingOrderId: number;
  inboundShipmentId: number | null;
  lines: readonly ResolvedCount[];
  balances: readonly PurchaseBalance[];
  assignments: readonly ReceiptAssignment[];
  acceptanceLineIds: ReadonlySet<number>;
  heldByPurchaseLine?: ReadonlyMap<number, number>;
}): ReceiptExcess[] {
  const reject = (line: ResolvedCount, message: string): never => {
    throw new ReceivingCloseIntegrityError(input.receivingOrderId, [{
      code: "RECEIVING_SOURCE_CONFLICT", receivingLineId: line.id, message,
    }]);
  };
  const groups = new Map<number, ReceiptExcess>();
  const incoming = new Map<number, number>();
  const balances = new Map(input.balances.map(line => [line.id, line]));
  const assignments = new Map(input.assignments.map(source => [source.id, source]));
  for (const line of input.lines) {
    // Custody dispositions have their own exact admission and cannot be
    // overridden by this review. Do not count those pieces a second time.
    if (line.receivedQty === 0 || input.acceptanceLineIds.has(line.id)) continue;
    const balance = line.purchaseOrderLineId && balances.get(line.purchaseOrderLineId);
    if (!balance || !line.unitsPerVariantSnapshot) return reject(line, "Review the exact purchase line and receiving unit.");
    const capacity = purchaseReceiptCapacity(balance, input.assignments);
    if (input.inboundShipmentId === null && line.inboundShipmentLineId != null) {
      return reject(line, "Open the assigned shipment to receive these pieces.");
    }
    if (capacity.conflictingCredits) {
      return reject(line, "Purchase credits conflict with the saved shipment assignments. Review the original receipts before posting.");
    }
    const held = pieces(input.heldByPurchaseLine?.get(balance.id) ?? 0);
    let expectedQty = Math.max(0, capacity.directPieces - held);
    if (input.inboundShipmentId === null && expectedQty === 0) {
      return reject(line, "No unassigned pieces remain. Check held goods and existing receipts for this purchase line.");
    }
    if (input.inboundShipmentId !== null) {
      const source = line.inboundShipmentLineId && assignments.get(line.inboundShipmentLineId);
      if (!source || source.inboundShipmentId !== input.inboundShipmentId ||
          source.purchaseOrderLineId !== balance.id) {
        return reject(line, "This shipment overlaps another receipt or has lost its assignment. Review the original receipt before posting.");
      }
      expectedQty = Math.max(0, source.qtyShipped - source.receivedPieces - source.custodyPieces - (source.releasedPieces ?? 0));
      if (expectedQty === 0) return reject(line, "These shipment pieces were already accounted for. Review the original receipt.");
    }
    const key = line.inboundShipmentLineId ?? balance.id;
    const group = groups.get(key) ?? {
      lineId: line.id, sku: line.sku, purchaseOrderLineId: balance.id,
      inboundShipmentLineId: line.inboundShipmentLineId ?? null, expectedQty, receivedQty: 0,
    };
    const linePieces = pieces(line.receivedQty) * pieces(line.unitsPerVariantSnapshot);
    const total = (incoming.get(balance.id) ?? 0) + linePieces;
    if (!Number.isSafeInteger(total) || total > MAX_PIECES - (balance.receivedQty ?? 0)) {
      return reject(line, "The combined quantity exceeds the supported piece count.");
    }
    incoming.set(balance.id, total);
    const count = group.receivedQty + linePieces;
    if (input.inboundShipmentId === null && count > expectedQty &&
        (capacity.outstandingAssignments > 0 || held > 0)) {
      return reject(line, `Only ${expectedQty} unassigned pieces remain on this purchase line. Receive assigned goods through their shipment.`);
    }
    groups.set(key, { ...group, receivedQty: count });
  }
  return [...groups.values()].filter(group => group.receivedQty > group.expectedQty);
}

/** Satisfy each assignment independently. An overdelivery cannot retire
 * another assignment or consume the unassigned balance. */
export function outstandingAfterReceipt(
  balances: readonly PurchaseBalance[], assignments: readonly ReceiptAssignment[], lines: readonly ResolvedCount[],
): Map<number, number> {
  const accepted = new Map<number, number>();
  const posted = new Map<number, number>();
  for (const line of lines) {
    if (!line.receivedQty || !line.purchaseOrderLineId || !line.unitsPerVariantSnapshot) continue;
    const count = pieces(line.receivedQty * line.unitsPerVariantSnapshot);
    accepted.set(line.purchaseOrderLineId, pieces((accepted.get(line.purchaseOrderLineId) ?? 0) + count));
    if (line.inboundShipmentLineId) {
      posted.set(line.inboundShipmentLineId, pieces((posted.get(line.inboundShipmentLineId) ?? 0) + count));
    }
  }
  const next = assignments.map(source => ({
    ...source, receivedPieces: pieces(source.receivedPieces + (posted.get(source.id) ?? 0)),
  }));
  const result = new Map<number, number>();
  for (const line of balances) {
    if (!accepted.has(line.id)) continue;
    const capacity = purchaseReceiptCapacity({
      ...line, receivedQty: pieces((line.receivedQty ?? 0) + accepted.get(line.id)!),
    }, next);
    result.set(line.id, pieces(capacity.outstandingAssignments + capacity.directPieces));
  }
  return result;
}
