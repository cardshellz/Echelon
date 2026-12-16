import { sql } from "drizzle-orm";
import { z } from "zod";
import { SHIPMENT_STATUSES, type ReceiptAssignment } from "../domain/receipt-admission";
import { ShipmentReceiptCoverageError } from "../application/receiving-shipment-coverage";
import type { ReceivingIntegrityTransaction } from "./receiving-close-integrity.repository";
import { readShipmentReceiptCustodyCoverage } from "./shipment-receipt-custody.repository";

const id = z.number().int().positive().max(2_147_483_647);
const assignment = z.object({
  id, inboundShipmentId: id, purchaseOrderLineId: id, purchaseOrderId: id, ownerId: id, qtyShipped: id,
  status: z.string().refine(value => SHIPMENT_STATUSES.has(value)),
});
const MAX_LINES = 10_000;

/** Mutation callers hold the graph and PO row locks. Use the shipment
 * owner's exact posted quantities and reversal history, including split packs. */
export async function readPurchaseAssignments(
  tx: ReceivingIntegrityTransaction, purchaseOrderId: number, lock: boolean,
): Promise<ReceiptAssignment[]> {
  const rows = await tx.execute(sql`
    SELECT sl.id, s.status, sl.inbound_shipment_id AS "inboundShipmentId", sl.purchase_order_line_id AS "purchaseOrderLineId",
      sl.purchase_order_id AS "purchaseOrderId", pol.purchase_order_id AS "ownerId", sl.qty_shipped AS "qtyShipped"
    FROM procurement.inbound_shipment_lines sl
    JOIN procurement.inbound_shipments s ON s.id=sl.inbound_shipment_id
    LEFT JOIN procurement.purchase_order_lines pol ON pol.id=sl.purchase_order_line_id
    WHERE (sl.purchase_order_id=${purchaseOrderId} OR pol.purchase_order_id=${purchaseOrderId})
      AND s.status <> 'cancelled' AND sl.qty_shipped <> 0
    ORDER BY sl.inbound_shipment_id, sl.id LIMIT ${MAX_LINES + 1}
    ${lock ? sql`FOR SHARE OF sl, s` : sql``}`);
  const parsed = z.array(assignment).max(MAX_LINES).safeParse(rows.rows);
  if (!parsed.success || parsed.data.some(row => row.ownerId !== purchaseOrderId || row.purchaseOrderId !== purchaseOrderId)) {
    throw new ShipmentReceiptCoverageError("the purchase has inconsistent or incomplete shipment assignments", { purchaseOrderId });
  }
  const shipments = new Map<number, z.infer<typeof assignment>[]>();
  for (const row of parsed.data) {
    const lines = shipments.get(row.inboundShipmentId) ?? [];
    lines.push(row);
    shipments.set(row.inboundShipmentId, lines);
  }
  const result: ReceiptAssignment[] = [];
  for (const [inboundShipmentId, shipmentLines] of shipments) {
    const coverage = await readShipmentReceiptCustodyCoverage(tx, { purchaseOrderId, inboundShipmentId, shipmentLines });
    for (const row of shipmentLines) {
      const posted = coverage.lines.get(row.id);
      if (!posted) throw new ShipmentReceiptCoverageError("missing assignment coverage", { purchaseOrderId, inboundShipmentId });
      result.push({ id: row.id, inboundShipmentId, shipmentStatus: row.status, purchaseOrderLineId: row.purchaseOrderLineId, qtyShipped: row.qtyShipped,
        receivedPieces: posted.receivedBaseQty, custodyPieces: posted.custodyBaseQty, releasedPieces: posted.releasedBaseQty });
    }
  }
  return result;
}

/** The graph and custody fence hold all receipt and disposition writers
 * through close. Scope consolidated receipts by their exact child lines. */
export async function readOpenReceivingWork(tx: ReceivingIntegrityTransaction, purchaseOrderId: number) {
  const receiptRows = await tx.execute(sql`
    SELECT ro.id AS "activeReceiptId" FROM procurement.receiving_orders ro
    WHERE ro.status NOT IN ('closed','cancelled') AND (
      ro.purchase_order_id=${purchaseOrderId} OR EXISTS (
        SELECT 1 FROM procurement.receiving_lines rl
        JOIN procurement.purchase_order_lines pol ON pol.id=rl.purchase_order_line_id
        WHERE rl.receiving_order_id=ro.id AND pol.purchase_order_id=${purchaseOrderId}
      )
    ) ORDER BY ro.id LIMIT 1`);
  const observationRows = await tx.execute(sql`
    SELECT q.id AS "unresolvedObservationId" FROM procurement.receiving_quarantine_observations q
    LEFT JOIN procurement.purchase_order_lines pol ON pol.id=q.purchase_order_line_id
    JOIN procurement.receiving_orders ro ON ro.id=q.receiving_order_id
    WHERE (pol.purchase_order_id=${purchaseOrderId} OR ro.purchase_order_id=${purchaseOrderId})
      AND q.observed_qty::bigint > q.received_qty::bigint + q.returned_qty::bigint
    ORDER BY q.id LIMIT 1`);
  return {
    activeReceiptId: z.array(z.object({ activeReceiptId: id })).max(1).parse(receiptRows.rows)[0]?.activeReceiptId ?? null,
    observationId: z.array(z.object({ unresolvedObservationId: id })).max(1).parse(observationRows.rows)[0]?.unresolvedObservationId ?? null,
  };
}
