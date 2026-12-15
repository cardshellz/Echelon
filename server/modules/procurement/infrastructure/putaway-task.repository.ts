import { sql, type SQL } from "drizzle-orm";
import { putawayReceiptEvidence } from "../../inventory/transfer-stock.api";

type TaskWriter = { execute(statement: SQL): Promise<{ rows: Record<string, unknown>[] }> };

// Reversal and transfer hold the receipt line and cost graph until commit.
// A correction completing the task is not a new physical movement.
export async function finishDockTask(tx: TaskWriter, input: {
  receivingLineId: number; dockLocationId: number; destinationId: number; recordedAt: Date;
}): Promise<void> {
  const result = await tx.execute(sql`
    UPDATE procurement.receiving_lines
    SET putaway_complete = 1, putaway_location_id = ${input.destinationId}, updated_at = ${input.recordedAt}
    WHERE id = ${input.receivingLineId} AND putaway_complete = 0 AND putaway_location_id = ${input.dockLocationId}
    RETURNING putaway_complete, putaway_location_id`);
  if (result.rows.length !== 1 || result.rows[0].putaway_complete !== 1 ||
      result.rows[0].putaway_location_id !== input.destinationId) {
    throw new Error("Putaway completion did not match the locked task");
  }
}

export async function readCorrectedDockTask(tx: TaskWriter, lineId: number): Promise<PutawayTask | null> {
  // Every allocation has an immutable audit FK. This also finds legacy
  // movement evidence, which must never grant automatic completion.
  const history = await tx.execute(sql`
    SELECT id FROM public.audit_events WHERE action = 'procurement.receiving.putaway_moved'
      AND target = ${"receiving-line:" + lineId} LIMIT 1`);
  if (!history.rows.length) return null;
  const tasks = await tx.execute(putawayTasks(sql`AND rl.id = ${lineId}`));
  return (tasks.rows[0] as PutawayTask | undefined) ?? null;
}

export type PutawayTask = {
  receivingLineId: number;
  receivingOrderId: number;
  receiptNumber: string;
  poNumber: string | null;
  warehouseId: number;
  closedDate: Date | string | null;
  productId: number | null;
  productVariantId: number;
  sku: string | null;
  barcode: string | null;
  productName: string | null;
  unitsPerVariant: number | null;
  currentUnits: number;
  receivedQty: number;
  reversedQty: number;
  dockLocationId: number;
  dockLocationCode: string;
  dockLocationType: string;
  activeDock: boolean;
  receiptLotId: number | null;
  lotQty: number | null;
  availableOnDockQty: number;
  alreadyPutAwayQty: number;
  unverifiedHistory: boolean;
}

// Both the queue and the locked command must see the same task and evidence.
// Never convert historical audit text into credit. A legacy or otherwise
// unpaired event requires reconciliation against the physical movement.
export function putawayTasks(filter: SQL): SQL {
  const source = putawayReceiptEvidence({
    orderId: sql`rl.receiving_order_id`, lineId: sql`rl.id`, variantId: sql`rl.product_variant_id`,
    locationId: sql`rl.putaway_location_id`, receivedQty: sql`rl.received_qty`,
  });
  return sql`
    SELECT rl.id AS "receivingLineId", rl.receiving_order_id AS "receivingOrderId",
      ro.receipt_number AS "receiptNumber", ro.po_number AS "poNumber",
      ro.warehouse_id AS "warehouseId", ro.closed_date AS "closedDate",
      COALESCE(rl.product_id, pv.product_id) AS "productId", rl.product_variant_id AS "productVariantId",
      COALESCE(rl.sku, pv.sku) AS "sku", COALESCE(rl.barcode, pv.barcode) AS "barcode",
      COALESCE(rl.product_name, pv.name) AS "productName",
      rl.units_per_variant_snapshot AS "unitsPerVariant", pv.units_per_variant AS "currentUnits",
      rl.received_qty AS "receivedQty", COALESCE(rl.reversed_qty, 0) AS "reversedQty",
      rl.putaway_location_id AS "dockLocationId", wl.code AS "dockLocationCode",
      wl.location_type AS "dockLocationType",
      (wl.is_active = 1 AND wl.warehouse_id = ro.warehouse_id AND wl.cycle_count_freeze_id IS NULL) AS "activeDock",
      stock.lot_id AS "receiptLotId", stock.lot_qty AS "lotQty",
      COALESCE(stock.available_qty, 0) AS "availableOnDockQty",
      COALESCE((SELECT sum(a.variant_quantity) FROM procurement.putaway_movement_allocations a
        WHERE a.receiving_line_id = rl.id), 0)::int AS "alreadyPutAwayQty",
      EXISTS (SELECT 1 FROM public.audit_events e WHERE e.action = 'procurement.receiving.putaway_moved'
        AND e.target = ('receiving-line:' || rl.id::text)
        AND NOT EXISTS (SELECT 1 FROM procurement.putaway_movement_allocations a
          WHERE a.receiving_line_id = rl.id AND a.audit_id = e.id)) AS "unverifiedHistory"
    FROM procurement.receiving_lines rl
    JOIN procurement.receiving_orders ro ON ro.id = rl.receiving_order_id
    JOIN catalog.product_variants pv ON pv.id = rl.product_variant_id
    JOIN warehouse.warehouse_locations wl ON wl.id = rl.putaway_location_id
    LEFT JOIN LATERAL (${source}) stock ON true
    WHERE ro.status = 'closed' AND rl.putaway_complete = 0
      AND (rl.received_qty - COALESCE(rl.reversed_qty, 0)) > 0
      AND NOT EXISTS (SELECT 1 FROM procurement.receiving_quarantine_acceptances qa WHERE qa.receiving_line_id = rl.id)
      ${filter}
    ORDER BY ro.closed_date ASC NULLS LAST, rl.id ASC
    LIMIT 500
  `;
}
