import { sql } from "drizzle-orm";
import { costInteger, type CostEvidenceTransaction } from "./cost-evidence.repository";

export interface ValuationLotEvidence {
  hasLots: boolean;
  unproven: boolean;
  origins: Record<string, unknown>[];
}

/** Read the same receipt roots and shared transformation inputs as the
 * approval snapshot. Retain their lot order so a correction to an offset,
 * unit snapshot or receipt changes the approved identity. No graph locks. */
export async function readValuationLotEvidence(tx: CostEvidenceTransaction, purchaseLineIds: readonly number[]) {
  const ids = [...new Set(purchaseLineIds.map(id => costInteger(id, "purchase order line", 1)))];
  const result = new Map<number, ValuationLotEvidence>(ids.map(id => [id, { hasLots: false, unproven: false, origins: [] }]));
  if (!ids.length) return result;
  const rows = await tx.execute(sql`
    WITH RECURSIVE descendants(line_id,id) AS (
      SELECT po_line_id,id FROM inventory.inventory_lots WHERE po_line_id=ANY(${sql.param(ids)}::int[])
      UNION SELECT d.line_id,edge.output_lot_id FROM inventory.lot_cost_contributions edge
        JOIN descendants d ON edge.source_lot_id=d.id
    ), scoped AS (
      SELECT line_id,id FROM descendants
      UNION SELECT d.line_id,edge.source_lot_id FROM inventory.lot_cost_contributions edge
        JOIN descendants d ON edge.output_lot_id=d.id
      UNION SELECT purchase_order_line_id,inventory_lot_id FROM inventory.effective_lot_cost_origins
        WHERE purchase_order_line_id=ANY(${sql.param(ids)}::int[])
    )
    SELECT scoped.line_id AS graph_line_id,lot.po_line_id AS lot_line_id,lot.cost_provisional,
      EXISTS(SELECT 1 FROM inventory.lot_cost_contributions edge WHERE edge.output_lot_id=scoped.id) AS transformed,
      origin.*
    FROM scoped LEFT JOIN inventory.inventory_lots lot ON lot.id=scoped.id
    LEFT JOIN inventory.effective_lot_cost_origins origin ON origin.inventory_lot_id=scoped.id
    ORDER BY scoped.line_id,scoped.id`);
  for (const row of rows.rows) {
    const { graph_line_id, lot_line_id, cost_provisional, transformed, ...origin } = row;
    const lineId = costInteger(graph_line_id, "graph line", 1);
    const state = result.get(lineId)!;
    state.hasLots = true;
    if (origin.inventory_lot_id == null) {
      if (transformed !== true) state.unproven = true;
      continue;
    }
    const source = costInteger(origin.purchase_order_line_id, "origin line", 1);
    if (source === lineId && (Number(lot_line_id) !== source || cost_provisional !== 0 || transformed !== false))
      state.unproven = true;
    state.origins.push(origin);
  }
  return result;
}
