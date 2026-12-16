import { sql } from "drizzle-orm";
import { z } from "zod";
import type { SupplierReturnStockPreview } from "@shared/procurement/supplier-return";
import { insertAuditEventSql } from "../../../infrastructure/transactional-audit";
import { purchaseReceiptCapacity, type ReceiptAssignment } from "../domain/receipt-admission";
import { SupplierReturnError } from "../domain/supplier-return.errors";
import { flagInvoicesForReceiptChange } from "../application/ap-receipt-rematch";
import { readPurchaseAssignments } from "../infrastructure/purchase-receipt-assignments.repository";
import type { SupplierReturnTransaction } from "../infrastructure/supplier-return.repository";

const count = z.number().int().min(0).max(2147483647);
const id = count.min(1);
const header = z.object({ id, vendorId: id, status: z.string(), physicalStatus: z.string().nullable() });
const line = z.object({ id, orderQty: count, receivedQty: count, cancelledQty: count, status: z.string() });
type Line = z.infer<typeof line>;
function conflict(): never {
  throw new SupplierReturnError("SUPPLIER_REPLACEMENT_SOURCE_CHANGED",
    "The purchase no longer supports this replacement quantity. Check the original receipt and open commitments.");
}
function due(row: Line, assignments: readonly ReceiptAssignment[]) {
  const balance = purchaseReceiptCapacity(row, assignments);
  if (balance.conflictingCredits) return conflict();
  return balance.directPieces + balance.outstandingAssignments;
}

/** A replacement is a new delivery obligation against the same source, never
 * a reversal, a second order or a credit note. Inventory owns the graph lock.
 * Require every dispatched piece to reopen exactly one piece on its source. */
export async function reopenReplacementPieces(tx: SupplierReturnTransaction, preview: SupplierReturnStockPreview,
  evidence: { returnId: number; actorId: string; at: Date; reason: string }) {
  const sources = preview.lines.map(item => ({ ...item.sourceProof.origin, pieces: item.basePieces }));
  const orderIds = [...new Set(sources.map(source => source.purchaseOrderId))].sort((a, b) => a - b);
  for (const orderId of orderIds) {
    const order = header.optional().parse((await tx.execute(sql`SELECT id,vendor_id AS "vendorId",status,physical_status AS "physicalStatus"
      FROM procurement.purchase_orders WHERE id=${orderId} FOR UPDATE`)).rows[0]);
    if (!order || order.vendorId !== preview.vendorId || !["received","partially_received"].includes(order.status)
      || ["short_closed","cancelled"].includes(order.physicalStatus ?? "")) return conflict();
    const rows = sources.filter(source => source.purchaseOrderId === orderId);
    const ids = [...new Set(rows.map(row => row.purchaseOrderLineId))].sort((a, b) => a - b);
    const lines = z.array(line).parse((await tx.execute(sql`SELECT id,order_qty AS "orderQty", received_qty AS "receivedQty",
      cancelled_qty AS "cancelledQty",status FROM procurement.purchase_order_lines
      WHERE purchase_order_id=${orderId} AND line_type='product' AND id=ANY(${sql.param(ids)}::int[])
      ORDER BY id FOR UPDATE`)).rows);
    if (lines.length !== ids.length) return conflict();
    const before = await readPurchaseAssignments(tx, orderId, true);
    for (const source of rows.sort((a,b) => a.receivingLineId-b.receivingLineId)) {
      if (!id.safeParse(source.pieces).success) return conflict();
      const update = await tx.execute(sql`UPDATE procurement.receiving_lines l
        SET replacement_pieces=l.replacement_pieces+${source.pieces}, updated_at=${evidence.at}
        FROM procurement.receiving_orders r WHERE r.id=l.receiving_order_id AND r.status='closed'
          AND l.id=${source.receivingLineId} AND r.id=${source.receivingOrderId}
          AND l.purchase_order_line_id=${source.purchaseOrderLineId}
          AND l.inbound_shipment_line_id IS NOT DISTINCT FROM ${source.inboundShipmentLineId}::int
          AND l.units_per_variant_snapshot=${source.unitsPerVariant} AND l.received_qty=${source.receivedVariantQuantity}
          AND l.reversed_qty=0 AND l.replacement_pieces::bigint+${source.pieces} <= l.received_qty::bigint*l.units_per_variant_snapshot
        RETURNING l.id`);
      if (update.rows.length !== 1) return conflict();
    }
    const after = await readPurchaseAssignments(tx, orderId, true);
    const updated: Line[] = [];
    for (const original of lines) {
      if (!["received","partially_received"].includes(original.status)) return conflict();
      const pieces = rows.filter(row => row.purchaseOrderLineId === original.id).reduce((sum, row) => sum + row.pieces, 0);
      if (!id.safeParse(pieces).success || pieces > original.receivedQty) return conflict();
      const receivedQty = original.receivedQty - pieces;
      const next = { ...original, receivedQty, status: receivedQty === 0 ? "open" : "partially_received" };
      if (due(next, after) !== due(original, before) + pieces) return conflict();
      await tx.execute(sql`UPDATE procurement.purchase_order_lines SET received_qty=${receivedQty},status=${next.status},
        fully_received_date=NULL,updated_at=${evidence.at} WHERE id=${original.id}`);
      await flagInvoicesForReceiptChange(tx, original.id, receivedQty, evidence.at);
      updated.push(next);
    }
    await tx.execute(sql`UPDATE procurement.purchase_orders SET status='partially_received', physical_status='receiving',
      actual_delivery_date=NULL, updated_at=${evidence.at} WHERE id=${orderId}`);
    await tx.execute(sql`INSERT INTO procurement.po_status_history
      (purchase_order_id,from_status,to_status,changed_by,changed_at,notes) VALUES
      (${orderId},${order.status},'partially_received',${evidence.actorId},${evidence.at},
       ${"Replacement dispatched on supplier return #" + evidence.returnId + ". " + evidence.reason})`);
    await insertAuditEventSql(tx, {
      timestamp: evidence.at, actor: evidence.actorId, action: "procurement.purchasing.replacement_dispatched",
      target: "purchase-order:" + orderId, changesJson: JSON.stringify({ before: { order, lines },
        after: { order: { ...order, status: "partially_received", physicalStatus: "receiving" }, lines: updated } }),
      contextJson: JSON.stringify({ supplierReturnId: evidence.returnId, reason: evidence.reason, sources: rows }),
    });
  }
}
