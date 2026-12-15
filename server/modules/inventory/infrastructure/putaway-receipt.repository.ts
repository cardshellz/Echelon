import type { db } from "../../../db";
import { sql, type SQL } from "drizzle-orm";

/**
 * One quantity-bearing receipt owns a task. Ambiguous or missing history
 * deliberately yields no match. Bin totals cannot prove which lot is movable.
 */
export function putawayReceiptEvidence(input: {
  orderId: SQL;
  lineId: SQL;
  variantId: SQL;
  locationId: SQL;
  receivedQty: SQL;
}): SQL {
  return sql`
    SELECT lot.id AS lot_id, lot.qty_on_hand AS lot_qty,
      greatest(0, least(lot.qty_on_hand - lot.qty_reserved, level.variant_qty - level.reserved_qty)) AS available_qty
    FROM (
      SELECT min(inventory_lot_id) AS lot_id
      FROM inventory.inventory_transactions
      WHERE receiving_line_id = ${input.lineId}
        AND transaction_type = 'receipt' AND voided_at IS NULL
      HAVING count(*) = 1 AND min(receiving_order_id) = ${input.orderId}
        AND min(product_variant_id) = ${input.variantId} AND min(to_location_id) = ${input.locationId}
        AND min(variant_qty_delta) = ${input.receivedQty}
    ) receipt
    JOIN inventory.inventory_lots lot ON lot.id = receipt.lot_id
    JOIN inventory.inventory_levels level ON level.product_variant_id = lot.product_variant_id
      AND level.warehouse_location_id = lot.warehouse_location_id
    WHERE lot.warehouse_location_id = ${input.locationId}
      AND lot.product_variant_id = ${input.variantId}
      AND lot.qty_reserved >= 0 AND level.reserved_qty >= 0
  `;
}

type PutawayReader = Pick<typeof db, "execute">;
type PutawayBinSearch = {
  warehouseId: number;
  productId: number | null;
  productVariantId: number;
  excludeLocationId: number;
};
type PutawayBin = { id: number; code: string; locationType: string };
type PutawayPrimaryPick = PutawayBin & { currentQty: number; minTrigger: number | null; maxQty: number | null };

export async function readPutawayPrimaryPick(reader: PutawayReader, input: PutawayBinSearch): Promise<PutawayPrimaryPick | undefined> {
  const result = await reader.execute<PutawayPrimaryPick>(sql`
    SELECT
      wl.id,
      wl.code,
      wl.location_type AS "locationType",
      wl.zone,
      COALESCE(il.variant_qty, 0) AS "currentQty",
      rr.trigger_value AS "minTrigger",
      rr.max_qty AS "maxQty"
    FROM warehouse.product_locations pl
    JOIN warehouse.warehouse_locations wl ON wl.id = pl.warehouse_location_id
    LEFT JOIN inventory.inventory_levels il
      ON il.warehouse_location_id = wl.id
     AND il.product_variant_id = ${input.productVariantId}
    LEFT JOIN inventory.replen_rules rr
      ON rr.pick_product_variant_id = ${input.productVariantId}
     AND rr.is_active = 1
    WHERE pl.product_variant_id = ${input.productVariantId}
      AND pl.is_primary = 1
      AND pl.status = 'active'
      AND wl.warehouse_id = ${input.warehouseId}
      AND wl.is_active = 1
      AND wl.is_pickable = 1
      AND wl.location_type = 'pick'
      AND wl.cycle_count_freeze_id IS NULL
      AND wl.id <> ${input.excludeLocationId}
    ORDER BY wl.id ASC, rr.id ASC
    LIMIT 1
  `);
  return result.rows[0];
}

export async function readPutawayConsolidation(reader: PutawayReader, input: PutawayBinSearch): Promise<PutawayBin | undefined> {
  const result = await reader.execute<PutawayBin>(sql`
    SELECT
      wl.id,
      wl.code,
      wl.location_type AS "locationType"
    FROM inventory.inventory_levels il
    JOIN warehouse.warehouse_locations wl ON wl.id = il.warehouse_location_id
    JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
    WHERE wl.warehouse_id = ${input.warehouseId}
      AND wl.is_active = 1
      AND wl.location_type = 'reserve'
      AND wl.cycle_count_freeze_id IS NULL
      AND wl.id <> ${input.excludeLocationId}
      AND il.variant_qty > 0
      AND (
        il.product_variant_id = ${input.productVariantId}
        ${input.productId ? sql`OR pv.product_id = ${input.productId}` : sql``}
      )
    ORDER BY
      CASE WHEN il.product_variant_id = ${input.productVariantId} THEN 0 ELSE 1 END,
      wl.zone ASC NULLS LAST,
      wl.aisle ASC NULLS LAST,
      wl.bay ASC NULLS LAST,
      wl.level ASC NULLS LAST,
      wl.bin ASC NULLS LAST,
      wl.code ASC
    LIMIT 1
  `);
  return result.rows[0];
}

export async function readPutawayEmptyReserve(reader: PutawayReader, input: PutawayBinSearch): Promise<PutawayBin | undefined> {
  const result = await reader.execute<PutawayBin>(sql`
    SELECT
      wl.id,
      wl.code,
      wl.location_type AS "locationType"
    FROM warehouse.warehouse_locations wl
    WHERE wl.warehouse_id = ${input.warehouseId}
      AND wl.is_active = 1
      AND wl.location_type = 'reserve'
      AND wl.cycle_count_freeze_id IS NULL
      AND wl.id <> ${input.excludeLocationId}
      AND NOT EXISTS (
        SELECT 1
        FROM inventory.inventory_levels il
        WHERE il.warehouse_location_id = wl.id
          AND il.variant_qty > 0
      )
    ORDER BY
      wl.zone ASC NULLS LAST,
      wl.aisle ASC NULLS LAST,
      wl.bay ASC NULLS LAST,
      wl.level ASC NULLS LAST,
      wl.bin ASC NULLS LAST,
      wl.code ASC
    LIMIT 1
  `);
  return result.rows[0];
}
