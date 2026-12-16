import { sql } from "drizzle-orm";
import { z } from "zod";
import type { WorkspaceSource } from "@shared/procurement/workspace";
import { PURCHASE_WORKSPACE_RECORD_LIMIT } from "../../application/purchase-workspace-read";
import { databaseId, label, quantity, readEvidence, type OrderScope, type WorkspaceReader } from "./read";
import { projectReceipts } from "./receiving-balances";
import type { Assignment } from "./shipping";

const receipt = z.object({
  id: databaseId, number: label, status: z.enum(["draft", "open", "receiving", "verified", "closed", "cancelled"]),
  purchaseOrderId: databaseId.nullable(), inboundShipmentId: databaseId.nullable(), revision: label,
});
const line = z.object({
  id: databaseId, receivingOrderId: databaseId, purchaseOrderLineId: databaseId.nullable(),
  inboundShipmentLineId: databaseId.nullable(), productId: databaseId.nullable(), productVariantId: databaseId.nullable(),
  receivedQty: quantity, reversedQty: quantity, replacementPieces: quantity, unitsPerVariantSnapshot: databaseId.nullable(), revision: label,
  putawayComplete: z.union([z.literal(0), z.literal(1)]), putawayLocationId: databaseId.nullable(),
  moved: quantity, unmatchedAudit: z.boolean(), custodyAcceptance: z.boolean(), acceptanceValid: z.boolean(),
});
const posting = z.object({
  id: databaseId, receivingLineId: databaseId, receivingOrderId: databaseId, purchaseOrderLineId: databaseId,
  purchaseOrderId: databaseId, qtyReceived: quantity,
});
const reversal = z.object({
  id: databaseId, receivingLineId: databaseId, receivingOrderId: databaseId, qty: databaseId, baseUnitsReversed: databaseId.nullable(),
});
const observation = z.object({
  id: databaseId, receivingOrderId: databaseId, purchaseOrderLineId: databaseId.nullable(),
  inboundShipmentLineId: databaseId.nullable(), units: databaseId.nullable(), observedQty: databaseId,
  awaitingReceiptQty: quantity, receivedQty: quantity, returnedQty: quantity, releasedQty: quantity, replacementQty: quantity, version: quantity,
  awaitingEvidence: quantity, receivedEvidence: quantity,
});

async function readReceiptEvidence(reader: WorkspaceReader, scope: OrderScope, assignments: readonly Assignment[]) {
  const ordered = sql`${sql.param(scope.lineIds)}::int[]`;
  const assigned = sql`${sql.param(assignments.map(row => row.id))}::int[]`;
  const receipts = await readEvidence(reader, sql`
    SELECT ro.id, ro.receipt_number AS number, ro.status, ro.purchase_order_id AS "purchaseOrderId",
      ro.inbound_shipment_id AS "inboundShipmentId", ro.updated_at::text AS revision
    FROM procurement.receiving_orders ro
    WHERE ro.purchase_order_id = ${scope.orderId}
      OR EXISTS (SELECT 1 FROM procurement.receiving_lines rl WHERE rl.receiving_order_id = ro.id
        AND (rl.purchase_order_line_id = ANY(${ordered}) OR rl.inbound_shipment_line_id = ANY(${assigned})))
      OR EXISTS (SELECT 1 FROM procurement.po_receipts pr WHERE pr.receiving_order_id = ro.id
        AND pr.purchase_order_id = ${scope.orderId})
    ORDER BY ro.id`, receipt, PURCHASE_WORKSPACE_RECORD_LIMIT);

  // Read only this PO's lines on a mixed receipt. Keep unmatched rows on
  // single-PO receipts so an ambiguous posting cannot silently disappear.
  const singleOrder = sql`${sql.param(receipts.filter(row => row.purchaseOrderId === scope.orderId).map(row => row.id))}::int[]`;
  const lines = await readEvidence(reader, sql`
    SELECT rl.id, rl.receiving_order_id AS "receivingOrderId", rl.purchase_order_line_id AS "purchaseOrderLineId",
      rl.inbound_shipment_line_id AS "inboundShipmentLineId", rl.product_id AS "productId",
      rl.product_variant_id AS "productVariantId", rl.units_per_variant_snapshot AS "unitsPerVariantSnapshot",
      rl.received_qty AS "receivedQty", rl.reversed_qty AS "reversedQty", rl.replacement_pieces AS "replacementPieces", rl.updated_at::text AS revision,
      rl.putaway_location_id AS "putawayLocationId", rl.putaway_complete AS "putawayComplete",
      COALESCE((SELECT sum(a.variant_quantity) FROM procurement.putaway_movement_allocations a
        WHERE a.receiving_line_id = rl.id), 0)::int AS moved,
      EXISTS (SELECT 1 FROM public.audit_events e WHERE e.action = 'procurement.receiving.putaway_moved'
        AND e.target = ('receiving-line:' || rl.id::text) AND NOT EXISTS (
          SELECT 1 FROM procurement.putaway_movement_allocations a
          WHERE a.receiving_line_id = rl.id AND a.audit_id = e.id)) AS "unmatchedAudit",
      EXISTS (SELECT 1 FROM procurement.receiving_quarantine_acceptances a WHERE a.receiving_line_id = rl.id) AS "custodyAcceptance",
      EXISTS (SELECT 1 FROM procurement.receiving_quarantine_acceptances a
        WHERE a.receiving_line_id = rl.id AND a.status = 'received' AND a.receiving_order_id = rl.receiving_order_id
          AND a.product_id = rl.product_id AND a.product_variant_id = rl.product_variant_id
          AND a.units_per_variant_snapshot = rl.units_per_variant_snapshot AND a.accepted_variant_qty = rl.received_qty
      ) AS "acceptanceValid"
    FROM procurement.receiving_lines rl
    WHERE rl.receiving_order_id = ANY(${singleOrder}) OR rl.purchase_order_line_id = ANY(${ordered})
      OR rl.inbound_shipment_line_id = ANY(${assigned})
    ORDER BY rl.id`, line);

  const ids = sql`${sql.param(lines.map(row => row.id))}::int[]`;
  const postings = await readEvidence(reader, sql`
    SELECT id, receiving_line_id AS "receivingLineId", receiving_order_id AS "receivingOrderId",
      purchase_order_line_id AS "purchaseOrderLineId", purchase_order_id AS "purchaseOrderId", qty_received AS "qtyReceived"
    FROM procurement.po_receipts
    WHERE purchase_order_id = ${scope.orderId} OR purchase_order_line_id = ANY(${ordered}) OR receiving_line_id = ANY(${ids})
    ORDER BY id`, posting);
  const reversals = await readEvidence(reader, sql`
    SELECT id, receiving_line_id AS "receivingLineId", receiving_order_id AS "receivingOrderId",
      qty, base_units_reversed AS "baseUnitsReversed"
    FROM procurement.receipt_reversals WHERE receiving_line_id = ANY(${ids}) ORDER BY id`, reversal);
  const observations = await readEvidence(reader, sql`
    SELECT q.id, q.receiving_order_id AS "receivingOrderId", q.purchase_order_line_id AS "purchaseOrderLineId",
      q.inbound_shipment_line_id AS "inboundShipmentLineId", q.units_per_variant_snapshot AS units, q.version,
      q.observed_qty AS "observedQty", q.awaiting_receipt_qty AS "awaitingReceiptQty",
      q.received_qty AS "receivedQty", q.returned_qty AS "returnedQty",
      COALESCE((SELECT sum(d.observation_qty) FROM procurement.receiving_quarantine_dispositions d
        WHERE d.observation_id=q.id AND d.kind IN ('return_credit','scrap_credit','scrap_loss')),0)::int AS "releasedQty",
      COALESCE((SELECT sum(d.observation_qty) FROM procurement.receiving_quarantine_dispositions d
        WHERE d.observation_id=q.id AND d.kind='return_replacement'),0)::int AS "replacementQty",
      COALESCE((SELECT sum(a.observation_qty) FROM procurement.receiving_quarantine_acceptances a
        WHERE a.observation_id = q.id AND a.status = 'received'), 0)::int AS "receivedEvidence",
      COALESCE((SELECT sum(a.observation_qty) FROM procurement.receiving_quarantine_acceptances a
        WHERE a.observation_id = q.id AND a.status = 'awaiting_receipt'), 0)::int AS "awaitingEvidence"
    FROM procurement.receiving_quarantine_observations q
    WHERE receiving_order_id = ANY(${singleOrder}) OR purchase_order_line_id = ANY(${ordered})
      OR inbound_shipment_line_id = ANY(${assigned})
    ORDER BY id`, observation);
  return { receipts, lines, postings, reversals, observations };
}

export type ReceiptEvidence = Awaited<ReturnType<typeof readReceiptEvidence>>;

export async function readReceiving(
  reader: WorkspaceReader, scope: OrderScope, products: readonly { id: number; productId: number | null }[],
  assignments: readonly Assignment[],
) {
  const evidence = await readReceiptEvidence(reader, scope, assignments);
  const projection = projectReceipts(scope.orderId, products, assignments, evidence);
  const sources: WorkspaceSource[] = evidence.receipts.filter(row => row.purchaseOrderId === null || row.purchaseOrderId === scope.orderId)
    .map(row => ({ id: String(row.id), number: row.number, status: row.status }));
  return { ...projection, evidence, sources };
}
