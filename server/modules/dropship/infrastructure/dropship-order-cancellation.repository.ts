import { isDeepStrictEqual } from "node:util";
import { requiresOrderRecoveryReview } from "../domain/order-recovery";
import { LAST_ORDER_RECOVERY_SQL } from "./dropship-order-recovery.sql";
import { cancellationAuthorization, canResubmitCancellationFailure } from "../domain/order-cancellation-authorization";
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
  vendor_status: string;
  received_at: Date;
  last_recovery_at: Date | null;
  only_dropship_lines: boolean | null;
  prior_attempts: number;
  uninterrupted: boolean;
  payment_hold_expires_at: Date | null;
  authorization_event: unknown;
}

// Keep claim and dispatch aligned. CASE prevents reading non-array line items as arrays.
// Only eBay currently provides enough evidence to verify every line of a whole-order cancellation.
const CANCELLATION_EVIDENCE_SQL = `
  v.status AS vendor_status, oi.received_at, ${LAST_ORDER_RECOVERY_SQL} AS last_recovery_at,
  oi.received_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM dropship.dropship_audit_events interruption
    WHERE interruption.store_connection_id = oi.store_connection_id
      AND interruption.vendor_id = oi.vendor_id
      AND interruption.created_at >= oi.received_at
      AND interruption.event_type IN (
        'store_connection_disconnect_started', 'store_connection_admin_disconnect_started',
        'store_connection_disconnect_completed', 'store_connection_reconnected',
        'shopify_app_uninstalled', 'store_auth_failure_recorded',
        'order_intake_health_degraded', 'order_intake_health_stopped'
      )
  ) AS uninterrupted,
  (SELECT jsonb_build_object('eventType', a.event_type, 'actorType', a.actor_type, 'payload', a.payload)
   FROM dropship.dropship_audit_events a
   WHERE a.entity_type = 'dropship_order_intake'
     AND a.entity_id = oi.id::text
     AND a.vendor_id = oi.vendor_id AND a.store_connection_id = oi.store_connection_id
     AND a.event_type IN ('order_intake_rejected', 'order_vendor_rejected', 'order_payment_hold_expired',
       'order_payment_hold_rejected_on_suspension', 'order_marketplace_cancellation_retry_scheduled',
       'order_marketplace_cancellation_retry_requested', 'order_marketplace_cancellation_failed',
       'order_marketplace_cancellation_succeeded')
   ORDER BY a.id DESC LIMIT 1) AS authorization_event,
  CASE
    WHEN oi.platform <> 'ebay' THEN NULL
    WHEN jsonb_typeof(oi.raw_payload->'lineItems') IS DISTINCT FROM 'array' THEN false
    WHEN jsonb_array_length(oi.raw_payload->'lineItems') = 0 THEN false
    ELSE NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(oi.raw_payload->'lineItems') AS line_item
      WHERE jsonb_typeof(line_item->'legacyItemId') IS DISTINCT FROM 'string'
        OR btrim(line_item->>'legacyItemId') = ''
        OR NOT EXISTS (
          SELECT 1
          FROM dropship.dropship_vendor_listings dl
          WHERE dl.store_connection_id = oi.store_connection_id
            AND dl.vendor_id = oi.vendor_id
            AND dl.platform = oi.platform
            AND dl.external_listing_id = line_item->>'legacyItemId'
        )
    )
  END AS only_dropship_lines`;

const CANCELLATION_ELIGIBILITY_SQL = `
(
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
  AND oi.accepted_at IS NULL AND oi.marketplace_cancelled_at IS NULL
  AND sc.platform = oi.platform
  AND sc.status = 'connected'
  AND sc.setup_status = 'ready'
  AND sc.access_token_ref IS NOT NULL
  AND (sc.platform <> 'ebay' OR sc.refresh_token_ref IS NOT NULL)`;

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
      const result = await client.query<ClaimedCancellationCandidateRow>(
        `WITH candidates AS (
           SELECT oi.id, oi.cancellation_status AS previous_cancellation_status,
                  oi.cancellation_attempt_count AS prior_attempts,
                  ${CANCELLATION_EVIDENCE_SQL}
           FROM dropship.dropship_order_intake oi
           INNER JOIN dropship.dropship_store_connections sc ON sc.id = oi.store_connection_id
             AND sc.vendor_id = oi.vendor_id
           INNER JOIN dropship.dropship_vendors v ON v.id = oi.vendor_id
           WHERE ${CANCELLATION_ELIGIBILITY_SQL}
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
                   candidates.vendor_status, candidates.received_at, candidates.last_recovery_at,
                   oi.payment_hold_expires_at, candidates.prior_attempts, candidates.uninterrupted,
                   candidates.authorization_event, candidates.only_dropship_lines`,
        [
          input.now,
          CLAIMABLE_CANCELLATION_STATUSES,
          CANCELLATION_PROCESSING_STATUS,
          `${STALE_CANCELLATION_PROCESSING_MINUTES} minutes`,
          input.limit,
        ],
      );
      await client.query("COMMIT");
      return result.rows.map(row => mapCancellationCandidateRow(row, input.now));
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async isDispatchAuthorized(candidate: DropshipOrderCancellationCandidate, now: Date): Promise<boolean> {
    if (!candidate.authorization || candidate.onlyDropshipLines !== true
      || candidate.cancellationStatus === CANCELLATION_PROCESSING_STATUS
      || !Number.isSafeInteger(candidate.attemptCount) || candidate.attemptCount < 1) return false;

    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      // Read evidence in a fresh statement after any concurrent reconnect commits its audit.
      // Keep network I/O outside the transaction. A stale claim never renews its own lease.
      await client.query(
        "SELECT id FROM dropship.dropship_store_connections WHERE id = $1 FOR UPDATE",
        [candidate.storeConnectionId],
      );
      await client.query("SELECT id FROM dropship.dropship_order_intake WHERE id = $1 FOR UPDATE", [candidate.intakeId]);
      const result = await client.query<ClaimedCancellationCandidateRow>(
        `SELECT oi.id, oi.vendor_id, oi.store_connection_id, oi.platform, oi.external_order_id,
                oi.external_order_number, oi.source_order_id, oi.normalized_payload->>'orderedAt' AS ordered_at,
                oi.rejection_reason, oi.payment_hold_expires_at, oi.cancellation_attempt_count - 1 AS prior_attempts,
                $1::text AS cancellation_status, ${CANCELLATION_EVIDENCE_SQL}
         FROM dropship.dropship_order_intake oi
         JOIN dropship.dropship_store_connections sc ON sc.id = oi.store_connection_id AND sc.vendor_id = oi.vendor_id
         JOIN dropship.dropship_vendors v ON v.id = oi.vendor_id
         WHERE oi.id = $2 AND oi.store_connection_id = $3
           AND oi.cancellation_status = $4 AND oi.cancellation_attempt_count = $5
           AND oi.updated_at > $6::timestamptz - ($7::text)::interval
           AND oi.status IN ('cancelled', 'rejected')
           AND ${CANCELLATION_ELIGIBILITY_SQL}`,
        [candidate.cancellationStatus, candidate.intakeId, candidate.storeConnectionId,
          CANCELLATION_PROCESSING_STATUS, candidate.attemptCount, now, `${STALE_CANCELLATION_PROCESSING_MINUTES} minutes`],
      );
      const live = result.rows[0];
      const authorized = !!live && isDeepStrictEqual(mapCancellationCandidateRow(live, now), candidate);
      await client.query("COMMIT");
      return authorized;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async recordMarketplaceCancellationSuccess(
    input: Parameters<DropshipOrderCancellationRepository["recordMarketplaceCancellationSuccess"]>[0],
  ): Promise<boolean> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const row = await updateCancellationOutcome(client, {
        candidate: input.candidate,
        cancellationStatus: CANCELLATION_SUCCEEDED_STATUS,
        status: "cancelled",
        rejectionReason: input.candidate.rejectionReason,
        now: input.now,
      });
      if (!row) {
        await client.query("ROLLBACK");
        return false;
      }
      await recordCancellationAuditEvent(client, {
        row,
        workerId: input.workerId,
        eventType: "order_marketplace_cancellation_succeeded",
        severity: "info",
        payload: {
          previousCancellationStatus: input.candidate.cancellationStatus,
          cancellationStatus: CANCELLATION_SUCCEEDED_STATUS,
          attemptCount: input.candidate.attemptCount,
          marketplaceStatus: input.result.status,
          externalCancellationId: input.result.externalCancellationId,
          rawResult: input.result.rawResult,
        },
        occurredAt: input.now,
      });
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async recordMarketplaceCancellationFailure(
    input: Parameters<DropshipOrderCancellationRepository["recordMarketplaceCancellationFailure"]>[0],
  ): Promise<boolean> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const attemptCount = input.candidate.attemptCount;
      const safeToResubmit = input.candidate.authorization != null && input.externalCancellationId == null
        && canResubmitCancellationFailure(input.errorCode, input.httpStatus);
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
        candidate: input.candidate,
        cancellationStatus,
        status,
        rejectionReason,
        nextCancellationAttemptAt,
        now: input.now,
      });
      if (!row) {
        await client.query("ROLLBACK");
        return false;
      }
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
          authorization: safeToResubmit ? input.candidate.authorization : null,
          safeToResubmit,
          httpStatus: input.httpStatus ?? null,
          previousRejectionReason: input.candidate.rejectionReason,
          nextCancellationAttemptAt: nextCancellationAttemptAt?.toISOString() ?? null,
        },
        occurredAt: input.now,
      });
      await client.query("COMMIT");
      return true;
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
    candidate: DropshipOrderCancellationCandidate;
    status: "cancelled" | "exception";
    cancellationStatus: string;
    rejectionReason: string | null;
    nextCancellationAttemptAt?: Date | null;
    now: Date;
  },
): Promise<CancellationActionRow | null> {
  const result = await client.query<CancellationActionRow>(
    `UPDATE dropship.dropship_order_intake AS oi
     SET status = $2,
         cancellation_status = $3,
         rejection_reason = $4,
         next_cancellation_attempt_at = $5,
         updated_at = $6
     WHERE oi.id = $1
       AND oi.cancellation_status = $7 AND oi.cancellation_attempt_count = $8
       AND oi.vendor_id = $9 AND oi.store_connection_id = $10 AND oi.external_order_id = $11
       AND oi.status IN ('cancelled', 'rejected')
       AND oi.accepted_at IS NULL AND oi.marketplace_cancelled_at IS NULL
     RETURNING oi.id, oi.vendor_id, oi.store_connection_id, oi.platform,
               oi.external_order_id, oi.external_order_number, oi.source_order_id,
               oi.normalized_payload->>'orderedAt' AS ordered_at,
               oi.rejection_reason,
               oi.status, oi.cancellation_status, oi.cancellation_attempt_count`,
    [
      input.candidate.intakeId,
      input.status,
      input.cancellationStatus,
      input.rejectionReason,
      input.nextCancellationAttemptAt ?? null,
      input.now,
      CANCELLATION_PROCESSING_STATUS,
      input.candidate.attemptCount,
      input.candidate.vendorId,
      input.candidate.storeConnectionId,
      input.candidate.externalOrderId,
    ],
  );
  return result.rows[0] ?? null;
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

function mapCancellationCandidateRow(row: ClaimedCancellationCandidateRow, now: Date): DropshipOrderCancellationCandidate {
  // Old claims can predate the intake guard. Check sale time as well as
  // interruptions since receipt, including at the last dispatch read.
  const needsReview = row.uninterrupted !== true || requiresOrderRecoveryReview({
    vendorStatus: row.vendor_status,
    receivedAt: row.received_at,
    lastRecoveryAt: row.last_recovery_at,
    orderedAt: row.ordered_at,
  });
  return {
    intakeId: row.id,
    attemptCount: row.prior_attempts + 1,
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
    authorization: needsReview ? null : cancellationAuthorization({
      externalOrderId: row.external_order_id,
      cancellationStatus: row.cancellation_status,
      rejectionReason: row.rejection_reason,
      priorAttempts: row.prior_attempts,
      event: row.authorization_event,
      paymentHoldExpiresAt: row.payment_hold_expires_at,
      now,
    }),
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
