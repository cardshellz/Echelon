import { z } from "zod";
import type { PoolClient } from "pg";
import { positiveWorkflowId } from "@shared/types/workflow-observability";

const limit = 100;
const count = z.number().int().nonnegative().max(2147483647);
const code = z.string().regex(/^[a-z_]{1,30}$/);
const header = z.object({
  id: positiveWorkflowId, status: code, source_type: code,
  warehouse_id: positiveWorkflowId.nullable(), purchase_order_id: positiveWorkflowId.nullable(),
  inbound_shipment_id: positiveWorkflowId.nullable(), closed_date: z.date().nullable(),
});
const line = z.object({
  id: positiveWorkflowId, product_variant_id: positiveWorkflowId.nullable(), putaway_location_id: positiveWorkflowId.nullable(),
  purchase_order_line_id: positiveWorkflowId.nullable(), status: code, expected_qty: count, received_qty: count,
  damaged_qty: count, reversed_qty: count, units_per_variant_snapshot: positiveWorkflowId.nullable(),
});
// PostgreSQL bigint IDs are strings; never coerce a historical identifier through a JS number.
const durableId = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value=>BigInt(value)<=BigInt("9223372036854775807"));
const cost = z.object({
  id: durableId, purchase_order_line_id: positiveWorkflowId,
  attempt_id: durableId.nullable(), state: z.enum(["applied","review_required","retry_required"]).nullable(),
}).refine(row => (row.attempt_id===null)===(row.state===null), "Inconsistent cost attempt evidence");
const pieces = (quantity: number, factor: number|null) => factor===null ? null : (BigInt(quantity)*BigInt(factor)).toString();

/** Procurement-owned, exact receipt evidence. Only known fields are selected;
 * no supplier, operator, pricing, raw audit/issue payload or notes. */
export async function readReceivingReceiptEvidence(client:Pick<PoolClient,"query">,receiptId:number) {
  positiveWorkflowId.parse(receiptId);
  const receiptRows=(await client.query(`
    SELECT id,status,source_type,warehouse_id,purchase_order_id,inbound_shipment_id,closed_date
    FROM procurement.receiving_orders WHERE id=$1`,[receiptId])).rows;
  if (!receiptRows.length) return null;
  const receipt=header.parse(receiptRows[0]);
  const rawLines=(await client.query(`
    SELECT id,product_variant_id,putaway_location_id,purchase_order_line_id,status,
      expected_qty,received_qty,damaged_qty,reversed_qty,units_per_variant_snapshot
    FROM procurement.receiving_lines WHERE receiving_order_id=$1 ORDER BY id LIMIT $2`,[receiptId,limit+1])).rows;
  const lines=z.array(line).parse(rawLines);
  const rawCosts=(await client.query(`
    SELECT r.id,r.purchase_order_line_id,a.id AS attempt_id,a.state
    FROM procurement.receipt_cost_requests r
    LEFT JOIN LATERAL (
      SELECT id,state FROM procurement.receipt_cost_attempts WHERE request_id=r.id ORDER BY id DESC LIMIT 1
    ) a ON true WHERE r.receiving_order_id=$1 ORDER BY r.id LIMIT $2`,[receiptId,limit+1])).rows;
  const costs=z.array(cost).parse(rawCosts);
  return {
    receipt:{id:receipt.id,status:receipt.status,sourceType:receipt.source_type,warehouseId:receipt.warehouse_id,
      purchaseOrderId:receipt.purchase_order_id,inboundShipmentId:receipt.inbound_shipment_id,closedAt:receipt.closed_date?.toISOString()??null},
    linesTruncated:lines.length>limit,costRequestsTruncated:costs.length>limit,
    lines:lines.slice(0,limit).map(row=>({lineId:row.id,variantId:row.product_variant_id,locationId:row.putaway_location_id,
      purchaseOrderLineId:row.purchase_order_line_id,status:row.status,expectedVariantQuantity:row.expected_qty,receivedVariantQuantity:row.received_qty,
      damagedVariantQuantity:row.damaged_qty,reversedVariantQuantity:row.reversed_qty,unitsPerVariant:row.units_per_variant_snapshot,
      receivedBasePieces:pieces(row.received_qty,row.units_per_variant_snapshot),
      reversedBasePieces:pieces(row.reversed_qty,row.units_per_variant_snapshot)})),
    costRequests:costs.slice(0,limit).map(row=>({requestId:row.id,purchaseOrderLineId:row.purchase_order_line_id,
      latestAttemptId:row.attempt_id,recordedState:row.state??"not_attempted" as const})),
  };
}
