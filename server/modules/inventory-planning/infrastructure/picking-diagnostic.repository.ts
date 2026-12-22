import type { PoolClient } from "pg";
import { z } from "zod";
import { pickingOperationKey, positiveWorkflowId } from "@shared/types/workflow-observability";

const movementSchema = z.object({
  operationId: pickingOperationKey,
  movementId: z.string().regex(/^[1-9][0-9]*$/),
  type: z.enum(["pick", "unpick"]),
  quantity: z.string().regex(/^[1-9][0-9]*$/),
  locationId: positiveWorkflowId,
  variantId: positiveWorkflowId,
  warehouseId: positiveWorkflowId,
  lotId: positiveWorkflowId,
  occurredAt: z.coerce.date().transform(value => value.toISOString()),
}).strict();
export type CanonicalPickMovementEvidence = z.infer<typeof movementSchema>;

// The claim owner exposes only evidence columns: no costs or raw result payloads.
export async function readCanonicalPickingMovementEvidence(
  client: Pick<PoolClient, "query">, orderId: number, operationIds: readonly string[],
) {
  positiveWorkflowId.parse(orderId);
  z.array(pickingOperationKey).max(100).parse(operationIds);
  if (!operationIds.length) return { truncated: false, movements: [] as CanonicalPickMovementEvidence[] };
  const { rows } = await client.query(`
    SELECT c.idempotency_key AS "operationId", m.id::text AS "movementId",
      m.movement_type AS type, m.quantity::text AS quantity,
      r.warehouse_location_id AS "locationId", r.source_variant_id AS "variantId",
      r.warehouse_id AS "warehouseId", m.inventory_lot_id AS "lotId", m.occurred_at AS "occurredAt"
    FROM inventory.availability_claim_commands c
    JOIN inventory.availability_claim_pick_movements m ON m.command_id = c.id AND m.claim_id = c.claim_id
    JOIN inventory.availability_claim_resources r ON r.id = m.claim_resource_id AND r.claim_id = m.claim_id
    WHERE c.order_id = $1 AND c.idempotency_key = ANY($2::text[])
    ORDER BY m.occurred_at, m.id
    LIMIT 501`, [orderId, operationIds]);
  return { truncated: rows.length > 500, movements: z.array(movementSchema).parse(rows.slice(0, 500)) };
}
