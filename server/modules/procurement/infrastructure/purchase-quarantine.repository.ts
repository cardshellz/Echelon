import { sql } from "drizzle-orm";
import { z } from "zod";
import { insertAuditEventSql } from "../../../infrastructure/transactional-audit";
import { closureLine, priorLoss, type QuarantineClosure, type planQuarantineClosure } from "../domain/purchase-quarantine";
import type { ReceivingIntegrityTransaction as Tx } from "./receiving-close-integrity.repository";

const header = z.object({
  id: z.number().int().positive(), status: z.string(), physicalStatus: z.string().nullable(), currency: z.string(),
});
export async function lockClosureOrder(tx: Tx, lineId: number) {
  const rows = await tx.execute(sql`
    SELECT po.id, po.status, po.currency, po.physical_status AS "physicalStatus"
    FROM procurement.purchase_orders po JOIN procurement.purchase_order_lines pol ON pol.purchase_order_id=po.id
    WHERE pol.id=${lineId} FOR UPDATE OF po`);
  if (!rows.rows.length) return null;
  const order = header.parse(rows.rows[0]);
  const products = await tx.execute(sql`
    SELECT id, status, order_qty AS "orderQty", received_qty AS "receivedQty", cancelled_qty AS "cancelledQty",
      unit_cost_mills AS "unitCostMills", unit_cost_cents AS "unitCostCents"
    FROM procurement.purchase_order_lines WHERE purchase_order_id=${order.id} AND line_type='product'
    ORDER BY id FOR UPDATE`);
  return { order, lines: z.array(closureLine).parse(products.rows) };
}

export async function readPriorPurchaseLoss(tx: Tx, lineId: number) {
  const rows = await tx.execute(sql`
    SELECT COALESCE(SUM((d.request_evidence#>>'{settlement,closedPieces}')::numeric *
        (d.request_evidence#>>'{settlement,unitCostMills}')::numeric),0)::text AS "exactMills",
      COALESCE(SUM((d.request_evidence#>>'{settlement,lossCents}')::numeric),0)::text AS "recordedCents"
    FROM procurement.receiving_quarantine_observations q
    JOIN procurement.receiving_quarantine_dispositions d ON d.observation_id=q.id
    WHERE q.purchase_order_line_id=${lineId} AND d.kind='scrap_loss'`);
  return priorLoss.parse(rows.rows[0]);
}

export async function writeQuarantineClosure(tx: Tx, input: QuarantineClosure,
  order: z.infer<typeof header>, plan: NonNullable<ReturnType<typeof planQuarantineClosure>>, lossCents: number | null) {
  const { before, cancelledQty, complete, closeOrder, unitCostMills } = plan;
  const { actorId, reason, at, dispositionId, observationId, kind } = input;
  const lineStatus = complete ? "closed" : before.status;
  const line = await tx.execute(sql`UPDATE procurement.purchase_order_lines
    SET cancelled_qty=${cancelledQty}, status=${lineStatus}, updated_at=${at}
      ${complete ? sql`, close_short_reason=${reason}` : sql``}
    WHERE id=${before.id} AND purchase_order_id=${order.id} AND cancelled_qty=${before.cancelledQty}
      AND received_qty=${before.receivedQty} AND status=${before.status} RETURNING id`);
  if (line.rows.length !== 1) throw new Error("Purchase line changed while closing a quarantine disposition");
  const updated = await tx.execute(sql`UPDATE procurement.purchase_orders
    SET updated_at=${at}, updated_by=${actorId}
    ${closeOrder ? sql`, status='closed', physical_status='short_closed', closed_at=${at}, closed_by=${actorId}` : sql``}
    WHERE id=${order.id} AND status=${order.status} RETURNING id`);
  if (updated.rows.length !== 1) throw new Error("Purchase order changed while closing a quarantine disposition");
  if (closeOrder) {
    await tx.execute(sql`INSERT INTO procurement.po_status_history
      (purchase_order_id, from_status, to_status, changed_by, changed_at, notes)
      VALUES (${order.id},${order.status},'closed',${actorId},${at},${reason})`);
  }
  await insertAuditEventSql(tx, {
    timestamp: at, actor: actorId, action: "procurement.purchasing.quarantine_closure", target: `purchase-order:${order.id}`,
    changesJson: JSON.stringify({ before: { order, line: before }, after: {
      order: closeOrder ? { ...order, status: "closed", physicalStatus: "short_closed" } : order,
      line: { ...before, status: lineStatus, cancelledQty },
    } }),
    contextJson: JSON.stringify({ dispositionId, observationId, kind, reason, unitCostMills, lossCents,
      inboundShipmentLineId: input.inboundShipmentLineId, pieces: input.pieces }),
  });
}
