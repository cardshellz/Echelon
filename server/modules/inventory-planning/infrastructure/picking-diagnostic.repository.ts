import type { PoolClient } from "pg";
import { z } from "zod";
import { sql, type SQL } from "drizzle-orm";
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


/**
 * A correction owns target units but a reservation owns source units (which
 * may be cases, packs or components). This bounded, read-only projection is
 * for Control Tower; it never claims physical history or authorizes release.
 * Caller supplies one exact order-item SQL expression inside a bounded sample.
 */
export function correctionReservationEvidenceSql(orderItemId: SQL) {
  return sql`WITH owned_resources AS MATERIALIZED (
    SELECT c.id AS claim_id, c.revision AS claim_revision, r.id AS resource_id,
      r.source_variant_id, variant.sku AS source_sku, r.warehouse_id, r.warehouse_location_id, loc.code AS source_location_code, r.inventory_level_id, r.consumer_operation_key,
      r.claimed_qty-r.released_qty-r.consumed_qty-r.picked_qty AS reserved_source_qty,
      op.id AS conversion_operation_id, op.operation_type, op.status AS operation_status
    FROM inventory.availability_claim_lines line
    JOIN inventory.availability_claims c ON c.id=line.claim_id AND c.status='active'
    JOIN inventory.availability_claim_resources r ON r.claim_id=c.id AND r.claim_line_id=line.id
    LEFT JOIN catalog.product_variants variant ON variant.id=r.source_variant_id
    LEFT JOIN warehouse.warehouse_locations loc ON loc.id=r.warehouse_location_id
    LEFT JOIN inventory.availability_claim_operations op ON op.claim_id=c.id
      AND op.operation_key=r.consumer_operation_key
    WHERE line.order_item_id=${orderItemId}
      AND r.claimed_qty>r.released_qty+r.consumed_qty+r.picked_qty
    ORDER BY r.id
  ), bounded_resources AS (
    SELECT * FROM owned_resources LIMIT 50
  )
  SELECT COALESCE((SELECT sum(reserved_source_qty)::text FROM owned_resources),'0') AS reserved_source_qty,
    (SELECT count(*)>50 FROM owned_resources) AS resources_truncated,
    EXISTS (SELECT 1 FROM owned_resources WHERE consumer_operation_key IS NOT NULL) AS has_conversion_reservation,
    COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'claimId',b.claim_id::text,'claimRevision',b.claim_revision,'resourceId',b.resource_id::text,
      'sourceVariantId',b.source_variant_id,'sourceSku',b.source_sku,'warehouseId',b.warehouse_id,
      'locationId',b.warehouse_location_id,'sourceLocationCode',b.source_location_code,'levelId',b.inventory_level_id,
      'reservedSourceQty',b.reserved_source_qty::text,
      'consumerOperationKey',b.consumer_operation_key,'conversionOperationId',b.conversion_operation_id::text,'operationType',b.operation_type,
      'operationStatus',b.operation_status,'lotAllocations',lots.allocations,
      'lotsTruncated',lots.truncated) ORDER BY b.resource_id)
      FROM bounded_resources b CROSS JOIN LATERAL (
        SELECT COALESCE(jsonb_agg(to_jsonb(a)-'n' ORDER BY a.n) FILTER (WHERE a.n<=100),'[]'::jsonb) AS allocations,
          count(*)>100 AS truncated
        FROM (
          SELECT al.id::text AS "allocationId", al.inventory_lot_id AS "lotId",
            (al.claimed_qty-al.released_qty-al.consumed_qty-al.picked_qty)::text AS "reservedSourceQty",
            row_number() OVER (ORDER BY al.id) AS n
          FROM inventory.availability_claim_lot_allocations al
          WHERE al.claim_id=b.claim_id AND al.claim_resource_id=b.resource_id
            AND al.claimed_qty>al.released_qty+al.consumed_qty+al.picked_qty
          ORDER BY al.id LIMIT 101
        ) a
      ) lots),'[]'::jsonb) AS reservation_evidence`;
}
