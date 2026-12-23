import type { PoolClient } from "pg";
import { z } from "zod";
import { positiveWorkflowId, pickingOperationKey } from "@shared/types/workflow-observability";

const taskSchema = z.object({
  taskId: positiveWorkflowId,
  orderItemId: positiveWorkflowId.nullable(),
  // Keep only a recognized pick command association. Legacy and non-pick tasks
  // are order-linked but not asserted to be caused by a particular command.
  operationId: z.string().regex(/^wms-(pick|unpick):[a-f0-9-]{36}$/).nullable(),
  plannedSourceLocationId: positiveWorkflowId,
  targetLocationId: positiveWorkflowId,
  sourceVariantId: positiveWorkflowId.nullable(),
  targetVariantId: positiveWorkflowId.nullable(),
  targetQuantity: z.number().int().nonnegative(),
  taskCompletedQuantity: z.number().int().nonnegative(),
  status: z.enum(["pending","assigned","in_progress","completed","cancelled","blocked","unknown"]),
  createdAt: z.coerce.date().transform(value => value.toISOString()),
}).strict();
const creditSchema = z.object({
  taskId: positiveWorkflowId,
  transferId: positiveWorkflowId,
  actualSourceLocationId: positiveWorkflowId.nullable(),
  actualTargetLocationId: positiveWorkflowId.nullable(),
  actualVariantId: positiveWorkflowId.nullable(),
  creditedVariantQuantity: z.number().int().positive(),
  creditedBaseQuantity: z.number().int().positive(),
  voided: z.boolean(),
  occurredAt: z.coerce.date().transform(value => value.toISOString()),
}).strict();
export type ReplenishmentTaskEvidence = z.infer<typeof taskSchema>;
export type ReplenishmentCreditEvidence = z.infer<typeof creditSchema>;
const triggerSchema = z.object({
  operationId: pickingOperationKey,
  kind: z.enum(["replen", "pre-replen", "short-replen"]),
  taskId: positiveWorkflowId.nullable(),
  recordedAt: z.coerce.date().transform(value => value.toISOString()),
}).strict();
export async function readReplenishmentPickingEvidence(
  client: Pick<PoolClient, "query">, orderId: number, operationIds: readonly string[],
) {
  positiveWorkflowId.parse(orderId);
  z.array(pickingOperationKey).max(100).parse(operationIds);
  const keys = operationIds.flatMap(key => [key + ":replen", key + ":pre-replen", key + ":short-replen"]);
  const triggerRows = await client.query(`
    SELECT split_part(operation_key, ':', 1) || ':' || split_part(operation_key, ':', 2) AS "operationId",
      split_part(operation_key, ':', 3) AS kind, task_id AS "taskId", created_at AS "recordedAt"
    FROM inventory.replen_trigger_receipts
    WHERE operation_key=ANY($1::text[]) ORDER BY created_at, operation_key`, [keys]);
  const triggers = z.array(triggerSchema).parse(triggerRows.rows);
  const sharedTaskIds = triggers.flatMap(trigger => trigger.taskId === null ? [] : [trigger.taskId]);
  const tasks = await client.query(`
    SELECT id AS "taskId", CASE WHEN order_id=$1 THEN order_item_id ELSE NULL END AS "orderItemId",
      CASE WHEN operation_key = ANY($2::text[])
        THEN split_part(operation_key, ':', 1) || ':' || split_part(operation_key, ':', 2)
        ELSE NULL END AS "operationId",
      from_location_id AS "plannedSourceLocationId", to_location_id AS "targetLocationId",
      source_product_variant_id AS "sourceVariantId", pick_product_variant_id AS "targetVariantId",
      qty_target_units AS "targetQuantity", qty_completed AS "taskCompletedQuantity",
      CASE WHEN status IN ('pending','assigned','in_progress','completed','cancelled','blocked') THEN status ELSE 'unknown' END AS status,
      created_at AS "createdAt"
    FROM inventory.replen_tasks WHERE order_id=$1 OR id=ANY($3::int[])
    ORDER BY created_at DESC, id DESC LIMIT 101`, [orderId, keys, sharedTaskIds]);
  const selected = z.array(taskSchema).parse(tasks.rows.slice(0, 100));
  if (!selected.length) return { triggers, tasks: selected, credits: [] as ReplenishmentCreditEvidence[], truncated: false };
  const credits = await client.query(`
    SELECT c.task_id AS "taskId", c.transfer_id AS "transferId",
      t.from_location_id AS "actualSourceLocationId", t.to_location_id AS "actualTargetLocationId",
      t.product_variant_id AS "actualVariantId", c.variant_quantity AS "creditedVariantQuantity",
      c.base_quantity AS "creditedBaseQuantity", t.voided_at IS NOT NULL AS voided, c.occurred_at AS "occurredAt"
    FROM inventory.replen_transfer_credits c
    JOIN inventory.inventory_transactions t ON t.id=c.transfer_id
    WHERE c.task_id=ANY($1::int[])
    ORDER BY c.occurred_at, c.transfer_id, c.task_id LIMIT 501`, [selected.map(t => t.taskId)]);
  return { triggers, tasks: selected, credits: z.array(creditSchema).parse(credits.rows.slice(0, 500)),
    truncated: tasks.rows.length > 100 || credits.rows.length > 500 };
}


const foundStockSchema=z.object({
  operationId:pickingOperationKey,transactionId:positiveWorkflowId,orderItemId:positiveWorkflowId,
  variantId:positiveWorkflowId,locationId:positiveWorkflowId,
  quantityDelta:z.number().int().positive(),quantityBefore:z.number().int().nonnegative(),
  quantityAfter:z.number().int().nonnegative(),quantityReceiptLinked:z.boolean(),
  voided:z.boolean(),occurredAt:z.coerce.date().transform(value=>value.toISOString()),
}).strict();
export type FoundStockPickingEvidence=z.infer<typeof foundStockSchema>;

/** Only explicitly linked new-writer transactions, not historical free-text
 * counts. A separately committed observation is not a committed pick. */
export async function readFoundStockPickingEvidence(client:Pick<PoolClient,"query">,orderId:number,operationIds:readonly string[]) {
  positiveWorkflowId.parse(orderId);
  z.array(pickingOperationKey).max(100).parse(operationIds);
  const rows=await client.query(`
    SELECT t.reference_id AS "operationId",t.id AS "transactionId",t.order_item_id AS "orderItemId",
      t.product_variant_id AS "variantId",t.to_location_id AS "locationId",t.variant_qty_delta AS "quantityDelta",
      t.variant_qty_before AS "quantityBefore",t.variant_qty_after AS "quantityAfter",
      COALESCE(r.quantity_command_id IS NOT NULL AND r.result->>'adjustmentTransactionId'=t.id::text,false) AS "quantityReceiptLinked",
      t.voided_at IS NOT NULL AS voided,t.created_at AS "occurredAt"
    FROM inventory.inventory_transactions t
    LEFT JOIN inventory.quantity_operation_receipts r ON r.idempotency_key=t.reference_id||':found-on-shelf-adjustment'
    WHERE t.order_id=$1 AND t.reference_type='wms_picking_command'
      AND t.transaction_type='adjustment' AND t.reference_id=ANY($2::text[])
    ORDER BY t.created_at DESC,t.id DESC LIMIT 101`,[orderId,operationIds]);
  return {adjustments:z.array(foundStockSchema).parse(rows.rows.slice(0,100)),truncated:rows.rows.length>100};
}
