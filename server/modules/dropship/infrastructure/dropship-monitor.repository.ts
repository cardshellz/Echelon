import type { Pool } from "pg";
import { z } from "zod";
import type { DropshipMonitorFacts, DropshipMonitorReader } from "../application/dropship-monitor";
import { HISTORICAL_UNRESOLVED_AUTO_RELOAD_SQL } from "./dropship-auto-reload.sql";

// Covers a worker dying between provider confirmation and the ledger commit.
// An explicit ambiguous outcome is actionable without waiting for this deadline.
const UNRESOLVED_RELOAD_MINUTES = 15;

// Mirror listProcessableIntakeIds, recoverStaleProcessingIntakes and expirePaymentHolds.
// A wallet-triggered hold is actionable from the wallet change, not order receipt.
// Separate cancellation and marketplace-stop queues are outside this intake signal.
// The poll scope matches listPollableStoreConnections, without the worker batch limit.
const MONITOR_QUERY = `
  WITH intake AS (
    SELECT MIN(CASE oi.status
      WHEN 'received' THEN oi.received_at
      WHEN 'retrying' THEN COALESCE(oi.next_processing_attempt_at, oi.received_at)
      WHEN 'processing' THEN oi.updated_at + $2::integer * INTERVAL '1 minute'
      WHEN 'payment_hold' THEN LEAST(
        CASE WHEN oi.marketplace_cancelled_at IS NOT NULL
          THEN COALESCE(oi.next_processing_attempt_at, oi.marketplace_cancelled_at) END,
        CASE WHEN oi.payment_hold_expires_at > $1 AND wa.updated_at >= oi.updated_at
          THEN wa.updated_at END,
        CASE WHEN oi.payment_hold_expires_at <= $1 AND NOT EXISTS (
          SELECT 1 FROM dropship.dropship_order_acceptance_stages stage
          WHERE stage.intake_id = oi.id AND stage.state IN ('inventory_claimed', 'compensation_pending')
        ) THEN oi.payment_hold_expires_at END
      )
    END) AS next_due
    FROM dropship.dropship_order_intake oi
    LEFT JOIN dropship.dropship_wallet_accounts wa
      ON oi.status = 'payment_hold' AND wa.vendor_id = oi.vendor_id
    WHERE oi.status IN ('received', 'retrying', 'processing', 'payment_hold')
  ), poll AS (
    SELECT MIN(last_order_sync_at) AS oldest_poll,
           COUNT(*) FILTER (WHERE last_order_sync_at IS NULL)::integer AS unpolled
    FROM dropship.dropship_store_connections
    WHERE platform = 'ebay' AND status = 'connected' AND setup_status = 'ready'
      AND access_token_ref IS NOT NULL AND refresh_token_ref IS NOT NULL
  )
  SELECT CASE WHEN intake.next_due <= $1::timestamptz THEN intake.next_due END AS "oldestDueAt",
         poll.oldest_poll AS "oldestPollAt", poll.unpolled AS "unpolledStores",
         (SELECT COUNT(*)::integer FROM dropship.dropship_auto_reload_attempts a
          WHERE (a.status = 'in_flight'
            AND (a.failure_code IS NOT NULL OR a.created_at <= $1::timestamptz - $3::integer * INTERVAL '1 minute'))
            OR (${HISTORICAL_UNRESOLVED_AUTO_RELOAD_SQL})
         ) AS "uncertainPayments"
  FROM intake CROSS JOIN poll`;

export class PgDropshipMonitorReader implements DropshipMonitorReader {
  constructor(private readonly pool: Pool, private readonly staleMinutes: number) {}

  async read(observedAt: Date): Promise<DropshipMonitorFacts> {
    const parameters = [
      z.date().parse(observedAt),
      z.number().int().positive().safe().parse(this.staleMinutes),
      UNRESOLVED_RELOAD_MINUTES,
    ];
    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query("BEGIN READ ONLY");
      const result = await client.query<DropshipMonitorFacts>(MONITOR_QUERY, parameters);
      if (result.rows.length !== 1) throw new Error("DROPSHIP_MONITOR_INVALID_ROW_COUNT");
      await client.query("COMMIT");
      committed = true;
      return result.rows[0];
    } finally {
      // Disconnect on any failure to roll back and discard even a timed-out session.
      client.release(!committed);
    }
  }
}
