import { sql } from "drizzle-orm";
import { z } from "zod";
import type { WorkspaceException, WorkspaceSource } from "@shared/procurement/workspace";
import { SHIPMENT_STATUSES } from "../../domain/receipt-admission";
import { databaseId, issue, label, readEvidence, type OrderScope, type WorkspaceReader } from "./read";

const shipmentLine = z.object({
  id: databaseId, inboundShipmentId: databaseId, purchaseOrderId: databaseId.nullable(),
  purchaseOrderLineId: databaseId.nullable(), qtyShipped: z.number().int(),
  number: label.nullable(), status: label.nullable(),
});

export interface Assignment {
  id: number;
  inboundShipmentId: number;
  purchaseOrderLineId: number;
  qtyShipped: number;
}

export async function readShipping(reader: WorkspaceReader, scope: OrderScope) {
  const evidence = await readEvidence(reader, sql`
    SELECT sl.id, sl.inbound_shipment_id AS "inboundShipmentId", sl.purchase_order_id AS "purchaseOrderId",
      sl.purchase_order_line_id AS "purchaseOrderLineId", sl.qty_shipped AS "qtyShipped",
      s.shipment_number AS number, s.status
    FROM procurement.inbound_shipment_lines sl
    LEFT JOIN procurement.inbound_shipments s ON s.id = sl.inbound_shipment_id
    WHERE sl.purchase_order_id = ${scope.orderId} OR sl.purchase_order_line_id = ANY(${sql.param(scope.lineIds)}::int[])
    ORDER BY sl.inbound_shipment_id, sl.id`, shipmentLine);

  const sources = new Map<number, WorkspaceSource>();
  const assignments: Assignment[] = [];
  const exceptions: WorkspaceException[] = [];
  const owned = new Set(scope.lineIds);
  for (const row of evidence) {
    const { id, inboundShipmentId, purchaseOrderLineId, qtyShipped, number, status } = row;
    if (!number || !status || !SHIPMENT_STATUSES.has(status) || qtyShipped < 0 ||
        row.purchaseOrderId !== scope.orderId || !purchaseOrderLineId || !owned.has(purchaseOrderLineId)) {
      exceptions.push(issue("shipping", "ASSIGNMENT_REVIEW", "Check this shipment’s order line and assigned quantity.",
        row.purchaseOrderId === scope.orderId ? inboundShipmentId : undefined));
      continue;
    }
    sources.set(inboundShipmentId, { id: String(inboundShipmentId), number, status });
    // Draft bookings reserve pieces too. Shipment quantities are already in
    // purchase pieces, not counts of receiving packs.
    if (status !== "cancelled" && qtyShipped > 0) {
      assignments.push({ id, inboundShipmentId, purchaseOrderLineId, qtyShipped });
    }
  }
  return { evidence, sources: [...sources.values()], assignments, exceptions };
}
