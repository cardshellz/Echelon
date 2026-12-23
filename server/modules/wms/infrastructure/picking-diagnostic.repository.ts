import type { PoolClient } from "pg";
import { z } from "zod";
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
