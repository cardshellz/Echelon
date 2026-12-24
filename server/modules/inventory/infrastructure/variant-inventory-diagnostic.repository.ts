import { z } from "zod";
import type { PoolClient } from "pg";
import { positiveWorkflowId as id } from "@shared/types/workflow-observability";

const count = z.number().int().min(-2147483648).max(2147483647);
const code = z.string().regex(/^[a-z_]{1,30}$/);
const flag = z.union([z.literal(0), z.literal(1)]).transform(value => value === 1);
const cap = 100;
const level = z.object({
  id, warehouse_location_id:id, location_type:code, is_pickable:flag, count_frozen:z.boolean(),
  variant_qty:count, reserved_qty:count, picked_qty:count, packed_qty:count, backorder_qty:count,
});
const lot = z.object({
  id, warehouse_location_id:id, status:code.nullable(), qty_on_hand:count, qty_reserved:count, qty_picked:count, qty_packed:count,
  cost_provisional:flag, cost_precision_version:z.number().int().nonnegative(),
});
const movement = z.object({
  id, transaction_type:code, from_location_id:id.nullable(), to_location_id:id.nullable(), inventory_lot_id:id.nullable(),
  variant_qty_delta:count, reserved_qty_delta:count.nullable(), voided_at:z.date().nullable(), created_at:z.date(),
});

/** Current materialized custody and most recent transaction observations.
 * Counts may be negative if corrupt; this reader does not hide or normalize
 * that evidence, calculate ATP, or convert it using a present-day pack factor. */
export async function readVariantInventoryEvidence(client:Pick<PoolClient,"query">,variantId:number,warehouseId:number) {
  id.parse(variantId); id.parse(warehouseId);
  const levels=z.array(level).parse((await client.query(`
    SELECT v.id,v.warehouse_location_id,l.location_type,l.is_pickable,(l.cycle_count_freeze_id IS NOT NULL) AS count_frozen,
      v.variant_qty,v.reserved_qty,v.picked_qty,v.packed_qty,v.backorder_qty
    FROM inventory.inventory_levels v JOIN warehouse.warehouse_locations l ON l.id=v.warehouse_location_id
    WHERE v.product_variant_id=$1 AND l.warehouse_id=$2 ORDER BY v.id LIMIT $3`,[variantId,warehouseId,cap+1])).rows);
  const lots=z.array(lot).parse((await client.query(`
    SELECT v.id,v.warehouse_location_id,v.status,v.qty_on_hand,v.qty_reserved,v.qty_picked,v.qty_packed,
      v.cost_provisional,v.cost_precision_version
    FROM inventory.inventory_lots v JOIN warehouse.warehouse_locations l ON l.id=v.warehouse_location_id
    WHERE v.product_variant_id=$1 AND l.warehouse_id=$2
      AND (v.qty_on_hand<>0 OR v.qty_reserved<>0 OR v.qty_picked<>0 OR v.qty_packed<>0)
    ORDER BY v.id LIMIT $3`,[variantId,warehouseId,cap+1])).rows);
  const movements=z.array(movement).parse((await client.query(`
    SELECT t.id,t.transaction_type,t.from_location_id,t.to_location_id,t.inventory_lot_id,
      t.variant_qty_delta,t.reserved_qty_delta,t.voided_at,t.created_at
    FROM inventory.inventory_transactions t
    WHERE t.product_variant_id=$1 AND EXISTS
      (SELECT 1 FROM warehouse.warehouse_locations l WHERE l.warehouse_id=$2 AND l.id IN(t.from_location_id,t.to_location_id))
    ORDER BY t.id DESC LIMIT 50`,[variantId,warehouseId])).rows);
  return {
    levelsTruncated:levels.length>cap,lotsTruncated:lots.length>cap,
    levels:levels.slice(0,cap).map(r=>({levelId:r.id,locationId:r.warehouse_location_id,locationType:r.location_type,
      pickable:r.is_pickable,countFrozen:r.count_frozen,onHand:r.variant_qty,reserved:r.reserved_qty,picked:r.picked_qty,packed:r.packed_qty,backorder:r.backorder_qty})),
    lots:lots.slice(0,cap).map(r=>({lotId:r.id,locationId:r.warehouse_location_id,status:r.status,onHand:r.qty_on_hand,
      reserved:r.qty_reserved,picked:r.qty_picked,packed:r.qty_packed,costProvisional:r.cost_provisional,costPrecisionVersion:r.cost_precision_version})),
    recentMovements:movements.map(r=>({transactionId:r.id,kind:r.transaction_type,fromLocationId:r.from_location_id,toLocationId:r.to_location_id,
      lotId:r.inventory_lot_id,variantDelta:r.variant_qty_delta,reservedDelta:r.reserved_qty_delta,voided:r.voided_at!==null,recordedAt:r.created_at.toISOString()})),
  };
}
