import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { WMS_WAREHOUSE_STATUS_VALUES } from "@shared/enums/order-status";
import { NotFoundError } from "@shared/errors";
import { holdId } from "@shared/types/warehouse-holds";
import {
  orderSchema,
  itemSchema,
  shipmentSchema,
  eventSchema,
  auditSchema,
  type Evidence,
} from "../domain/warehouse-hold-evidence";

type Reader = { execute(statement: SQL): Promise<{ rows: unknown[] }> };
const activeStatuses = WMS_WAREHOUSE_STATUS_VALUES.filter((s) => s !== "shipped" && s !== "cancelled");
const eventTypes = sql`'order_held','order_unhold','line_item_held','line_item_released','hold_extended','hold_assigned'`;

// Narrow projections only. The work list is independent of picker visibility and pagination.
// Use the warehouse status index before touching order lines or log history.
async function readEvidence(tx: Reader, id?: number, lock = false): Promise<Evidence[]> {
  const orders = z.array(orderSchema).parse(
    (
      await tx.execute(sql`
    SELECT o.id, o.order_number AS number, o.warehouse_status AS status,
      o.order_edit_operation_id::text AS edit, o.on_hold = 1 AS held, o.held_at AT TIME ZONE 'UTC' AS placed,
      o.cancelled_at IS NOT NULL AS cancelled, o.exception_notes AS exception, o.exception_at AT TIME ZONE 'UTC' AS "exceptionAt",
      o.priority, o.sla_due_at AT TIME ZONE 'UTC' AS sla, o.order_placed_at AT TIME ZONE 'UTC' AS ordered,
      o.assigned_picker_id AS assigned, o.combined_group_id AS "groupId"
    FROM wms.orders o WHERE ${
      id !== undefined
        ? sql`o.id = ${id}`
        : sql`
      o.warehouse_status = ANY(${sql.param(activeStatuses)}::text[]) AND o.cancelled_at IS NULL AND (
        o.on_hold = 1 OR o.order_edit_operation_id IS NOT NULL OR o.warehouse_status IN ('on_hold','exception')
        OR EXISTS (SELECT 1 FROM wms.order_items i WHERE i.order_id=o.id AND i.on_hold AND i.status <> 'cancelled')
        OR EXISTS (SELECT 1 FROM wms.outbound_shipments s WHERE s.order_id=o.id AND (s.held OR s.requires_review)
          AND s.status IN ('planned','queued','labeled','on_hold'))
        OR EXISTS (SELECT 1 FROM wms.picking_logs l WHERE l.order_id=o.id
          AND l.action_type IN ('order_unhold','line_item_released') AND l.metadata->>'workflow'='warehouse_hold_v1'
          AND l.metadata->'jobs' <> '[]'::jsonb)) `
    }
    ORDER BY o.id ${lock ? sql`FOR UPDATE OF o` : sql``}`)
    ).rows,
  );
  if (!orders.length) return [];
  const ids = sql`${sql.param(orders.map((o) => o.id))}::integer[]`;
  const items = z.array(itemSchema.extend({ orderId: holdId })).parse(
    (
      await tx.execute(sql`
    SELECT i.id, i.order_id AS "orderId", i.sku, i.quantity, i.status, i.on_hold AS held,
      i.hold_reason AS reason, i.picked_quantity AS picked, i.fulfilled_quantity AS fulfilled
    FROM wms.order_items i WHERE i.order_id = ANY(${ids}) AND i.requires_shipping = 1 AND i.status <> 'cancelled' ${id === undefined ? sql`AND i.on_hold` : sql``}
    ORDER BY i.order_id, i.id ${lock ? sql`FOR UPDATE OF i` : sql``}`)
    ).rows,
  );
  // Queue reads need only held or quarantined packages and held lines. Resolve
  // provider ownership and remaining quantities afresh when opening the decision.
  const shipments = z
    .array(shipmentSchema.omit({ contents: true }))
    .parse(
      (
        await tx.execute(sql`
    SELECT s.id,s.order_id AS "orderId", s.status::text AS status, s.source, s.held, s.requires_review AS review,
      COALESCE(s.on_hold_reason,s.review_reason) AS reason, s.held_at AT TIME ZONE 'UTC' AS at,
      COALESCE(s.engine_order_ref,s.shipstation_order_id::text) AS ref,
      ${
        id === undefined
          ? sql`false`
          : sql`EXISTS (SELECT 1 FROM wms.outbound_shipments other WHERE other.id <> s.id
        AND other.status IN ('planned','queued','labeled','on_hold')
        AND ((s.shipstation_order_id IS NOT NULL AND other.shipstation_order_id = s.shipstation_order_id)
          OR (s.engine_order_ref IS NOT NULL AND other.shipping_engine = s.shipping_engine AND other.engine_order_ref = s.engine_order_ref)))`
      } AS shared
    FROM wms.outbound_shipments s WHERE s.order_id = ANY(${ids}) AND s.status IN ('planned','queued','labeled','on_hold')
    ${id === undefined ? sql`AND (s.held OR s.requires_review)` : sql``}
    ORDER BY s.order_id,s.id ${lock ? sql`FOR UPDATE OF s` : sql``}`)
      ).rows,
    )
    .map((shipment) => ({ ...shipment, contents: [] as Evidence["shipments"][number]["contents"] }));
  if (shipments.length) {
    // Lock package membership as well as the parent before comparing the reviewed version.
    // The read-only review uses this same projection at repeatable read.
    const members = await tx.execute(sql`
      SELECT si.shipment_id AS "shipmentId",si.id,si.order_item_id AS "lineId",
        si.replacement_for_order_item_id AS "replacementFor",si.qty AS quantity,
        si.commercial_requested_qty AS requested,si.shipment_item_purpose AS purpose,si.provider_membership_state AS membership
      FROM wms.outbound_shipment_items si WHERE si.shipment_id=ANY(${sql.param(shipments.map((s) => s.id))}::int[])
      ORDER BY si.shipment_id,si.id ${lock ? sql`FOR UPDATE OF si` : sql``}`);
    const lines = z
      .array(shipmentSchema.shape.contents.element.extend({ shipmentId: holdId }))
      .parse(members.rows);
    const packages = new Map(shipments.map((s) => [s.id, s]));
    for (const { shipmentId, ...line } of lines) packages.get(shipmentId)!.contents.push(line);
  }
  const events = z.array(eventSchema.extend({ orderId: holdId })).parse(
    (
      await tx.execute(sql`
    SELECT DISTINCT ON (l.order_id,l.order_item_id) l.id,l.order_id AS "orderId",l.order_item_id AS "itemId",
      l.picker_name AS by,l.reason,l.timestamp AT TIME ZONE 'UTC' AS at,l.action_type AS action,l.metadata
    FROM wms.picking_logs l WHERE l.order_id = ANY(${ids}) AND l.action_type IN (${eventTypes})
      AND (l.order_item_id IS NOT NULL OR l.action_type NOT IN ('line_item_held','line_item_released'))
    ORDER BY l.order_id,l.order_item_id,l.id DESC`)
    ).rows,
  );
  const rows = new Map<number, Evidence>(
    orders.map((order) => [order.id, { order, items: [], shipments: [], events: [] }]),
  );
  for (const line of items) rows.get(line.orderId)!.items.push(line);
  for (const shipment of shipments) rows.get(shipment.orderId)!.shipments.push(shipment);
  for (const event of events) rows.get(event.orderId)!.events.push(event);
  return [...rows.values()];
}

export async function readHoldEvidence(tx: Reader, orderId: number, lock = false) {
  const [evidence] = await readEvidence(tx, orderId, lock);
  if (!evidence) throw new NotFoundError("Warehouse order not found.");
  return evidence;
}

export async function readHoldJobs(tx: Reader, rows: Evidence[]) {
  const ids = new Set<number>();
  for (const { events } of rows)
    for (const event of events) {
      const audit = auditSchema.safeParse(event.metadata);
      if (audit.success) for (const id of audit.data.jobs) ids.add(id);
    }
  const jobs = new Map<number, string>();
  if (ids.size) {
    const result = await tx.execute(sql`SELECT id,status FROM oms.webhook_retry_queue
      WHERE id=ANY(${sql.param([...ids])}::int[]) AND provider='internal'`);
    for (const job of z.array(z.object({ id: holdId, status: z.string() })).parse(result.rows))
      jobs.set(job.id, job.status);
  }
  return jobs;
}

export async function listWarehouseHoldEvidence(tx: Reader) {
  const rows = await readEvidence(tx);
  const jobs = await readHoldJobs(tx, rows);
  return { rows, jobs };
}

export async function readHoldReplay(tx: Reader, operationKey: string) {
  const result = await tx.execute(sql`SELECT metadata FROM wms.picking_logs WHERE operation_key=${operationKey}`);
  return result.rows.length
    ? auditSchema.parse(z.object({ metadata: z.unknown() }).parse(result.rows[0]).metadata)
    : null;
}
