import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

type Reader = { execute(query: SQL): Promise<{ rows: unknown[] }> };
const id = z.number().int().positive();
const quantity = z.number().int().nonnegative();
const snapshot = z.object({
  lineId: id, lotId: id, variantId: id, locationId: id.nullable(),
  onHand: quantity, reserved: quantity, picked: quantity, packed: quantity, consumed: quantity,
  costMills: z.string().regex(/^\d+$/).nullable(),
}).strict();

/** Shared by the preview and writer. UNION deduplicates (line,lot) even
 * when a transfer chain cycles or has more than eight hops. */
export function receiptLotLineage(lineIds: readonly number[]): SQL {
  const requested = z.array(id).min(1).parse(lineIds);
  return sql`WITH RECURSIVE traced_lots(line_id,lot_id) AS (
      SELECT t.receiving_line_id,t.inventory_lot_id FROM inventory.inventory_transactions t
      WHERE t.receiving_line_id=ANY(${sql.param(requested)}::int[])
        AND t.transaction_type='receipt' AND t.voided_at IS NULL AND t.inventory_lot_id IS NOT NULL
      UNION
      SELECT t.line_id,c.output_lot_id FROM traced_lots t
      JOIN inventory.lot_cost_contributions c ON c.source_lot_id=t.lot_id AND c.operation_kind='transfer'
    )`;
}

export async function readReceiptCorrectionStock(tx: Reader, lineIds: readonly number[], lock: boolean) {
  const rows = (await tx.execute(sql`
    ${receiptLotLineage(lineIds)}
    SELECT lineage.line_id AS "lineId",l.id AS "lotId",l.product_variant_id AS "variantId",
      l.warehouse_location_id AS "locationId",l.qty_on_hand AS "onHand",l.qty_reserved AS reserved,
      l.qty_picked AS picked,l.qty_packed AS packed,COALESCE(l.qty_consumed,0) AS consumed,
      l.unit_cost_mills::text AS "costMills"
    FROM traced_lots lineage
    JOIN inventory.inventory_lots l ON l.id=lineage.lot_id
    ORDER BY l.id,lineage.line_id ${lock ? sql`FOR UPDATE OF l` : sql``}`)).rows;
  const lots = z.array(snapshot).parse(rows);
  if (new Set(lots.map(row => row.lotId)).size !== lots.length) {
    throw new Error("Receipt correction requires unambiguous lot ownership");
  }
  return lots;
}
