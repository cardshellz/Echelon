import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "../../../db";
import type {
  DropshipOrderCancellationCandidate,
  DropshipOrderCancellationRepository,
} from "../application/dropship-order-cancellation-service";

const CANCELLATION_PROCESSING_STATUS = "marketplace_cancellation_processing" as const;
const CANCELLATION_RETRYING_STATUS = "marketplace_cancellation_retrying" as const;
const CANCELLATION_FAILED_STATUS = "marketplace_cancellation_failed" as const;
const CANCELLATION_SUCCEEDED_STATUS = "marketplace_cancelled" as const;
const ORDER_INTAKE_REJECTED_CANCELLATION_STATUS = "order_intake_rejected" as const;
const CLAIMABLE_CANCELLATION_STATUSES = [
  "payment_hold_expired",
  ORDER_INTAKE_REJECTED_CANCELLATION_STATUS,
  CANCELLATION_RETRYING_STATUS,
] as const;
const STALE_CANCELLATION_PROCESSING_MINUTES = 15;
export const MAX_MARKETPLACE_CANCELLATION_ATTEMPTS = 12;
const BASE_CANCELLATION_RETRY_DELAY_SECONDS = 60;
const MAX_CANCELLATION_RETRY_DELAY_SECONDS = 3_600;

export function computeMarketplaceCancellationBackoffSeconds(attemptNumber: number): number {
  const normalizedAttempt = Math.max(1, Math.trunc(attemptNumber));
  return Math.min(
    BASE_CANCELLATION_RETRY_DELAY_SECONDS * Math.pow(2, normalizedAttempt - 1),
    MAX_CANCELLATION_RETRY_DELAY_SECONDS,
  );
}

interface CancellationCandidateRow {
  id: number;
  vendor_id: number;
  store_connection_id: number;
  platform: "ebay" | "shopify";
  external_order_id: string;
  external_order_number: string | null;
  source_order_id: string | null;
  ordered_at: string | null;
  rejection_reason: string | null;
  cancellation_status: DropshipOrderCancellationCandidate["cancellationStatus"];
}

interface CancellationActionRow extends CancellationCandidateRow {
  status: string;
  cancellation_attempt_count?: number;
}

interface ClaimedCancellationCandidateRow extends CancellationCandidateRow {
  only_dropship_lines: boolean | null;
}

export class PgDropshipOrderCancellationRepository implements DropshipOrderCancellationRepository {
  constructor(private readonly dbPool: Pool = defaultPool) {}

  async claimPendingCancellations(input: {
    now: Date;
    limit: number;
    workerId: string;
  }): Promise<DropshipOrderCancellationCandidate[]> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      // only_dropship_lines: for eBay, whether every line of the eBay order (the
      // whole order, as recorded in raw_payload) sold through one of this store's
      // dropship listings. eBay cancels whole orders, so the service refuses to
      // cancel one that also sells the vendor's own items. A CASE fixes the order
      // of the checks: jsonb_array_length fails on anything but an array. NULL
      // for platforms this check does not cover.
      const result = await client.query<ClaimedCancellationCandidateRow>(
        `WITH candidates AS (
           SELECT oi.id, oi.cancellation_status AS previous_cancellation_status,
                  CASE
                    WHEN oi.platform <> 'ebay' THEN NULL
                    WHEN jsonb_typeof(oi.raw_payload->'lineItems') IS DISTINCT FROM 'array' THEN false
                    WHEN jsonb_array_length(oi.raw_payload->'lineItems') = 0 THEN false
                    ELSE NOT EXISTS (
                      SELECT 1
                      FROM jsonb_array_elements(oi.raw_payload->'lineItems') AS line_item
                      WHERE NOT EXISTS (
                        SELECT 1
                        FROM dropship.dropship_vendor_listings dl
                        WHERE dl.store_connection_id = oi.store_connection_id
                          AND dl.vendor_id = oi.vendor_id
                          AND dl.external_listing_id = line_item->>'legacyItemId'
                      )
                    )
                  END AS only_dropship_lines
           FROM dropship.dropship_order_intake oi
           INNER JOIN dropship.dropship_store_connections sc ON sc.id = oi.store_connection_id
             AND sc.vendor_id = oi.vendor_id
           WHERE (
               oi.oms_order_id IS NULL
               OR EXISTS (
                 SELECT 1
                 FROM dropship.dropship_order_acceptance_stages st
                 WHERE st.intake_id = oi.id
                   AND st.oms_order_id = oi.oms_order_id
                   AND st.state IN ('prepared', 'inventory_released', 'expired')
               )
             )
             AND NOT EXISTS (
               SELECT 1
               FROM dropship.dropship_wallet_ledger wl
               WHERE wl.reference_type IN ('order_intake', 'order_intake_rewards')
                 AND wl.reference_id = oi.id::text
                 AND wl.type IN ('order_debit', 'rewards_spent')
                 AND wl.status = 'settled'
             )
             AND sc.status = 'connected'
             AND sc.setup_status = 'ready'
             AND sc.access_token_ref IS NOT NULL
             AND (sc.platform <> 'ebay' OR sc.refresh_token_ref IS NOT NULL)
             AND (
                (
                  oi.status IN ('cancelled', 'rejected')
                  AND oi.cancellation_status = ANY($2::varchar[])
                  AND (oi.next_cancellation_attempt_at IS NULL OR oi.next_cancellation_attempt_at <= $1)
                )
                OR (
                  oi.status IN ('cancelled', 'rejected')
                  AND oi.cancellation_status = $3
                  AND oi.updated_at <= $1::timestamptz - ($4::text)::interval
                )
              )
            ORDER BY oi.updated_at ASC, oi.id ASC
            LIMIT $5
            FOR UPDATE OF oi SKIP LOCKED
          )
         UPDATE dropship.dropship_order_intake AS oi
         SET cancellation_status = $3,
             cancellation_attempt_count = oi.cancellation_attempt_count + 1,
             next_cancellation_attempt_at = NULL,
             updated_at = $1
         FROM candidates
         WHERE oi.id = candidates.id
         RETURNING oi.id, oi.vendor_id, oi.store_connection_id, oi.platform,
                   oi.external_order_id, oi.external_order_number, oi.source_order_id,
                   oi.normalized_payload->>'orderedAt' AS ordered_at,
                   oi.rejection_reason,
                   candidates.previous_cancellation_status AS cancellation_status,
                   candidates.only_dropship_lines`,
        [
          input.now,
          CLAIMABLE_CANCELLATION_STATUSES,
          CANCELLATION_PROCESSING_STATUS,
          `${STALE_CANCELLATION_PROCESSING_MINUTES} minutes`,
          input.limit,
        ],
      );
      await client.query("COMMIT");
      return result.rows.map(mapCancellationCandidateRow);
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async recordMarketplaceCancellationSuccess(
    input: Parameters<DropshipOrderCancellationRepository["recordMarketplaceCancellationSuccess"]>[0],
  ): Promise<void> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const row = await updateCancellationOutcome(client, {
        intakeId: input.candidate.intakeId,
        cancellationStatus: CANCELLATION_SUCCEEDED_STATUS,
        status: "cancelled",
        rejectionReason: input.candidate.rejectionReason,
        now: input.now,
      });
      await recordCancellationAuditEvent(client, {
        row,
        workerId: input.workerId,
        eventType: "order_marketplace_cancellation_succeeded",
        severity: "info",
        payload: {
          previousCancellationStatus: input.candidate.cancellationStatus,
          cancellationStatus: CANCELLATION_SUCCEEDED_STATUS,
          marketplaceStatus: input.result.status,
          externalCancellationId: input.result.externalCancellationId,
          rawResult: input.result.rawResult,
        },
        occurredAt: input.now,
      });
      await client.query("COMMIT");
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async recordMarketplaceCancellationFailure(
    input: Parameters<DropshipOrderCancellationRepository["recordMarketplaceCancellationFailure"]>[0],
  ): Promise<void> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const currentAttemptResult = await client.query<{ cancellation_attempt_count: number | null }>(
        `SELECT cancellation_attempt_count
         FROM dropship.dropship_order_intake
         WHERE id = $1
           AND cancellation_status = $2
         FOR UPDATE`,
        [input.candidate.intakeId, CANCELLATION_PROCESSING_STATUS],
      );
      const attemptCount = Math.max(1, Number(currentAttemptResult.rows[0]?.cancellation_attempt_count ?? 1));
      const exhaustedRetries = input.retryable && attemptCount >= MAX_MARKETPLACE_CANCELLATION_ATTEMPTS;
      const shouldRetry = input.retryable && !exhaustedRetries;
      const cancellationStatus = shouldRetry ? CANCELLATION_RETRYING_STATUS : CANCELLATION_FAILED_STATUS;
      const status = shouldRetry ? "cancelled" : "exception";
      const nextCancellationAttemptAt = shouldRetry
        ? new Date(input.now.getTime() + computeMarketplaceCancellationBackoffSeconds(attemptCount) * 1_000)
        : null;
      const rejectionReason = shouldRetry
        ? input.candidate.rejectionReason
        : buildCancellationFailureReason(input.errorCode, input.errorMessage);

      const row = await updateCancellationOutcome(client, {
        intakeId: input.candidate.intakeId,
        cancellationStatus,
        status,
        rejectionReason,
        nextCancellationAttemptAt,
        now: input.now,
      });
      await recordCancellationAuditEvent(client, {
        row,
        workerId: input.workerId,
        eventType: shouldRetry
          ? "order_marketplace_cancellation_retry_scheduled"
          : "order_marketplace_cancellation_failed",
        severity: shouldRetry ? "warning" : "error",
        payload: {
          previousCancellationStatus: input.candidate.cancellationStatus,
          cancellationStatus,
          errorCode: input.errorCode,
          externalCancellationId: input.externalCancellationId ?? null,
          errorMessage: input.errorMessage,
          retryable: input.retryable,
          exhaustedRetries,
          attemptCount,
          nextCancellationAttemptAt: nextCancellationAttemptAt?.toISOString() ?? null,
        },
        occurredAt: input.now,
      });
      await client.query("COMMIT");
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }
}

async function updateCancellationOutcome(
  client: PoolClient,
  input: {
    intakeId: number;
    status: "cancelled" | "exception";
    cancellationStatus: string;
    rejectionReason: string | null;
    nextCancellationAttemptAt?: Date | null;
    now: Date;
  },
): Promise<CancellationActionRow> {
  const result = await client.query<CancellationActionRow>(
    `UPDATE dropship.dropship_order_intake AS oi
     SET status = $2,
         cancellation_status = $3,
         rejection_reason = $4,
         next_cancellation_attempt_at = $5,
         updated_at = $6
     WHERE oi.id = $1
       AND oi.cancellation_status = $7
     RETURNING oi.id, oi.vendor_id, oi.store_connection_id, oi.platform,
               oi.external_order_id, oi.external_order_number, oi.source_order_id,
               oi.normalized_payload->>'orderedAt' AS ordered_at,
               oi.rejection_reason,
               oi.status, oi.cancellation_status, oi.cancellation_attempt_count`,
    [
      input.intakeId,
      input.status,
      input.cancellationStatus,
      input.rejectionReason,
      input.nextCancellationAttemptAt ?? null,
      input.now,
      CANCELLATION_PROCESSING_STATUS,
    ],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error(`Dropship marketplace cancellation outcome update failed for intake ${input.intakeId}.`);
  }
  return row;
}

async function recordCancellationAuditEvent(
  client: PoolClient,
  input: {
    row: CancellationActionRow;
    workerId: string;
    eventType: string;
    severity: "info" | "warning" | "error";
    payload: Record<string, unknown>;
    occurredAt: Date;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO dropship.dropship_audit_events
      (vendor_id, store_connection_id, entity_type, entity_id, event_type,
       actor_type, actor_id, severity, payload, created_at)
     VALUES ($1, $2, 'dropship_order_intake', $3, $4,
             'job', $5, $6, $7::jsonb, $8)`,
    [
      input.row.vendor_id,
      input.row.store_connection_id,
      String(input.row.id),
      input.eventType,
      input.workerId,
      input.severity,
      JSON.stringify({
        externalOrderId: input.row.external_order_id,
        externalOrderNumber: input.row.external_order_number,
        sourceOrderId: input.row.source_order_id,
        status: input.row.status,
        rejectionReason: input.row.rejection_reason,
        ...input.payload,
      }),
      input.occurredAt,
    ],
  );
}

function mapCancellationCandidateRow(row: ClaimedCancellationCandidateRow): DropshipOrderCancellationCandidate {
  return {
    intakeId: row.id,
    vendorId: row.vendor_id,
    storeConnectionId: row.store_connection_id,
    platform: row.platform,
    externalOrderId: row.external_order_id,
    externalOrderNumber: row.external_order_number,
    sourceOrderId: row.source_order_id,
    orderedAt: row.ordered_at,
    rejectionReason: row.rejection_reason,
    cancellationStatus: row.cancellation_status,
    onlyDropshipLines: row.only_dropship_lines,
  };
}

function buildCancellationFailureReason(errorCode: string, errorMessage: string): string {
  return `Marketplace cancellation failed: ${errorCode} - ${errorMessage}`;
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original error.
  }
}
