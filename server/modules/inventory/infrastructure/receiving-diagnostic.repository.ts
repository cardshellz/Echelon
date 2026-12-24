import { z } from "zod";
import type { PoolClient } from "pg";
import { positiveWorkflowId } from "@shared/types/workflow-observability";

const cap = 100;
const movement = z.object({
  id:positiveWorkflowId,receiving_line_id:positiveWorkflowId,
  product_variant_id:positiveWorkflowId.nullable(),inventory_lot_id:positiveWorkflowId.nullable(),
  from_location_id:positiveWorkflowId.nullable(),to_location_id:positiveWorkflowId.nullable(),
  variant_qty_delta:z.number().int().min(-2147483648).max(2147483647),
  units_per_variant_snapshot:positiveWorkflowId.nullable(),
  transaction_type:z.string().regex(/^[a-z_]{1,30}$/),created_at:z.date(),voided_at:z.date().nullable(),
});

/** Inventory-owned exact receipt-linked movement evidence. An unlinked
 * legacy movement is explicitly not attributed to a receiving line. */
export async function readReceivingMovementEvidence(client:Pick<PoolClient,"query">,receiptId:number,lineIds:number[],linesTruncated:boolean) {
  positiveWorkflowId.parse(receiptId);
  z.array(positiveWorkflowId).max(cap).parse(lineIds);
  const raw=(await client.query(`
    SELECT id,receiving_line_id,product_variant_id,inventory_lot_id,from_location_id,to_location_id,variant_qty_delta,
      units_per_variant_snapshot,transaction_type,created_at,voided_at
    FROM inventory.inventory_transactions
    WHERE receiving_order_id=$1 AND receiving_line_id=ANY($2::int[]) ORDER BY id LIMIT $3`,
    [receiptId,lineIds,cap+1])).rows;
  const rows=z.array(movement).parse(raw);
  const unlinked=z.object({present:z.boolean()}).parse((await client.query(`
    SELECT EXISTS(SELECT 1 FROM inventory.inventory_transactions
      WHERE receiving_order_id=$1 AND receiving_line_id IS NULL) AS present`,[receiptId])).rows[0]);
  // A line belonging to another receipt, or a receipt ID conflicting with an
  // exact selected line, is contradictory evidence. Do not attribute it to one
  // side by inference. For a truncated line set only the second direction is
  // provable: an omitted but valid line must not be mislabeled.
  const inconsistent=z.object({present:z.boolean()}).parse((await client.query(`
    SELECT EXISTS(SELECT 1 FROM inventory.inventory_transactions
      WHERE ($3::boolean=false AND receiving_order_id=$1 AND receiving_line_id IS NOT NULL
        AND NOT (receiving_line_id=ANY($2::int[])))
        OR (receiving_line_id=ANY($2::int[]) AND receiving_order_id IS DISTINCT FROM $1)) AS present`,
    [receiptId,lineIds,linesTruncated])).rows[0]);
  return {truncated:rows.length>cap,unlinkedMovementObserved:unlinked.present,inconsistentMovementLinkObserved:inconsistent.present,
    movements:rows.slice(0,cap).map(row=>({transactionId:row.id,lineId:row.receiving_line_id,variantId:row.product_variant_id,
      lotId:row.inventory_lot_id,fromLocationId:row.from_location_id,toLocationId:row.to_location_id,
      kind:row.transaction_type,variantQuantityDelta:row.variant_qty_delta,unitsPerVariant:row.units_per_variant_snapshot,
      recordedBasePieceDelta:row.units_per_variant_snapshot===null?null:(BigInt(row.variant_qty_delta)*BigInt(row.units_per_variant_snapshot)).toString(),
      recordedAt:row.created_at.toISOString(),voided:row.voided_at!==null})) };
}
