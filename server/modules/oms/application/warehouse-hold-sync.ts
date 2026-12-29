import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { AppError } from "@shared/errors";

type Transaction = { execute(stmt: SQL): Promise<{ rows: unknown[] }> };
type Work =
  | { topic: "shipstation_hold_sync"; wmsOrderId: number; requestedMode: "hold" | "release" }
  | { topic: "shipstation_sort_rank_sync"; wmsOrderId: number }
  | { topic: "shipstation_shipment_push" | "shipstation_shipment_cancel"; shipmentId: number };
const job = z.object({ id: z.number().int().positive() });

/** Call after the order and shipment locks. Never adopt a leased, older push as
 * evidence of an amendment. The worker can already be sending the old contents. */
export async function queueWarehouseHoldWork(tx: Transaction, work: Work, now: Date): Promise<number> {
  const { topic, ...payload } = work;
  const scope =
    "shipmentId" in work
      ? sql`payload->>'shipmentId' = ${String(work.shipmentId)}`
      : sql`payload->>'wmsOrderId' = ${String(work.wmsOrderId)}`;
  const prior = await tx.execute(sql`SELECT id FROM oms.webhook_retry_queue
    WHERE provider='internal' AND topic=${topic} AND status='pending' AND ${scope}
    ORDER BY id DESC LIMIT 1 FOR UPDATE`);
  if (prior.rows.length) {
    if (topic === "shipstation_sort_rank_sync") return job.parse(prior.rows[0]).id;
    throw new AppError(
      "An earlier shipping update is pending. Refresh after it completes.",
      "HOLD_SYNC_PENDING",
      409,
    );
  }
  const result = await tx.execute(sql`INSERT INTO oms.webhook_retry_queue
    (provider,topic,payload,attempts,status,next_retry_at,created_at,updated_at)
    VALUES ('internal',${topic},${JSON.stringify(payload)}::jsonb,0,'pending',${now},${now},${now})
    ON CONFLICT DO NOTHING RETURNING id`);
  if (!result.rows.length)
    throw new AppError("Shipping work changed. Refresh the order.", "HOLD_SYNC_CHANGED", 409);
  return job.parse(result.rows[0]).id;
}
