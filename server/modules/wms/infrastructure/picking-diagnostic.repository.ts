import type { PoolClient } from "pg";
import { z } from "zod";
import { shortPickReviewEvidenceSchema } from "@shared/types/short-pick-review-evidence";
import { pickingOperationKey, positiveWorkflowId } from "@shared/types/workflow-observability";

const dateString = z.coerce.date().transform(value => value.toISOString());
const commandSchema = z.object({
  operationId: pickingOperationKey,
  orderItemId: positiveWorkflowId,
  createdAt: dateString,
  committedAt: dateString.nullable(),
  completedAt: dateString.nullable(),
  canonicalReceipt: z.boolean(),
  attempts: z.number().int().nonnegative(),
  deadLettered: z.boolean(),
  lastErrorRecorded: z.boolean(),
}).strict();
export type PickingCommandEvidence = z.infer<typeof commandSchema>;

// Deliberately select no request payload, receipt, follow-up JSON, actor or error text.
export async function readPickingCommandEvidence(client: Pick<PoolClient, "query">, orderId: number) {
  positiveWorkflowId.parse(orderId);
  const order = await client.query("SELECT id FROM wms.orders WHERE id = $1", [orderId]);
  if (!order.rows.length) return null;
  const { rows } = await client.query(`
    SELECT command_key AS "operationId", order_item_id AS "orderItemId",
      created_at AS "createdAt", committed_at AS "committedAt", completed_at AS "completedAt",
      COALESCE(physical_receipt ? 'canonicalRequest', false) AS "canonicalReceipt",
      attempt_count AS attempts,
      COALESCE(left(last_error, 13) = '[DEAD_LETTER ', false) AS "deadLettered",
      last_error IS NOT NULL AS "lastErrorRecorded"
    FROM wms.picking_commands
    WHERE order_id = $1
    ORDER BY created_at DESC, command_key DESC
    LIMIT 101`, [orderId]);
  return { truncated: rows.length > 100, commands: z.array(commandSchema).parse(rows.slice(0, 100)) };
}

/** Only project WMS-owned review logs linked to an exact committed pick
 * command and its order line. No free-text reason, actor, or raw metadata. */
export async function readShortPickReviewEvidence(client: Pick<PoolClient,"query">,orderId:number,operationIds:readonly string[]) {
  positiveWorkflowId.parse(orderId);
  const keys=z.array(pickingOperationKey).max(100).parse(operationIds);
  if (!keys.length) return {truncated:false,reviews:[]};
  const {rows}=await client.query(`
    SELECT l.id AS "logId", c.command_key AS "operationId", l.order_item_id AS "orderItemId",
      l.metadata->'productVariantId' AS "variantId", l.metadata->'warehouseLocationId' AS "locationId",
      l.metadata->'systemQty' AS "systemQtyAtReview", l.metadata->>'observation' AS observation,
      l.metadata->'stockAdjustmentApplied' AS "stockAdjustmentApplied",
      l.metadata->>'countStatus' AS "countRequestStatusAtReview", l.metadata->'cycleCountId' AS "cycleCountId",
      l.metadata->'countDeduplicated' AS "countDeduplicated", l.timestamp AS "recordedAt"
    FROM wms.picking_logs l
    JOIN wms.picking_commands c ON c.order_id=l.order_id AND c.order_item_id=l.order_item_id
      AND c.command_key=l.metadata->>'pickingCommandKey'
      AND l.operation_key=c.command_key || ':short-count-review:' || (l.metadata->>'countStatus')
    WHERE l.order_id=$1 AND c.command_key=ANY($2::text[]) AND c.committed_at IS NOT NULL
      AND c.physical_receipt IS NOT NULL AND l.action_type='short_pick_bin_count_review'
    ORDER BY l.timestamp DESC, l.id DESC LIMIT 101`,[orderId,keys]);
  return {truncated:rows.length>100,reviews:rows.slice(0,100).map(row=>shortPickReviewEvidenceSchema.parse({
    ...row,recordedAt:dateString.parse(row.recordedAt),
  }))};
}
