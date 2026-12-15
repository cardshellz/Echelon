import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { putawayReceiptEvidence } from "./infrastructure/putaway-receipt.repository";

const id = z.number().int().positive().max(2_147_483_647);
const task = z.object({
  lineId: id, receiptId: id, variantId: id, locationId: id, receivedQty: id,
}).strict();
const dockStock = z.object({
  lineId: id, lotId: id.nullable(), lotQty: z.number().int().nullable(),
}).strict();

export type ReceiptDockTask = z.infer<typeof task>;

/** Quantity evidence only. A pending count does not authorize a move or
 * imply that the lot is available, unreserved or in an unfrozen location. */
export async function readReceiptDockStock(
  reader: { execute(query: SQL): Promise<{ rows: unknown[] }> }, tasks: readonly ReceiptDockTask[],
) {
  const batch = z.array(task).max(10_000).parse(tasks);
  if (!batch.length) return [];
  const evidence = putawayReceiptEvidence({
    lineId: sql`t."lineId"`, orderId: sql`t."receiptId"`, variantId: sql`t."variantId"`,
    locationId: sql`t."locationId"`, receivedQty: sql`t."receivedQty"`,
  });
  const result = await reader.execute(sql`
    SELECT t."lineId", stock.lot_id AS "lotId", stock.lot_qty AS "lotQty"
    FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
      AS t("lineId" int, "receiptId" int, "variantId" int, "locationId" int, "receivedQty" int)
    LEFT JOIN LATERAL (${evidence}) stock ON true
    ORDER BY t."lineId" LIMIT ${batch.length + 1}`);
  const rows = z.array(dockStock).length(batch.length).parse(result.rows);
  const ids = new Set(rows.map(row => row.lineId));
  if (ids.size !== batch.length || batch.some(row => !ids.has(row.lineId))) {
    throw new Error("Dock receipt identities are incomplete or duplicated");
  }
  return rows;
}
