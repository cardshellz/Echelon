import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "../../../db";
import { cancelStagedDropshipOrderInTransaction } from "../../oms/dropship-order-authority.api";
import { markMarketplaceSaleOrderCancelledWithClient } from "./dropship-listing-marketplace-sales.repository";
import type {
  DropshipExpiringPaymentHoldRecord,
  DropshipExpiredPaymentHoldRecord,
  DropshipPaymentHoldExpirationRepository,
} from "../application/dropship-payment-hold-expiration-service";

const PAYMENT_HOLD_EXPIRED_REASON = "Payment hold expired before wallet funds were available.";
const PAYMENT_HOLD_EXPIRED_STATUS = "payment_hold_expired" as const;

interface ExpiredPaymentHoldRow {
  id: number;
  vendor_id: number;
  store_connection_id: number;
  external_order_id: string;
  payment_hold_expires_at: Date;
  cancellation_status: string | null;
  oms_order_id?: string | number | null;
}

interface UnfinalizedStageRow {
  oms_order_id: string | number;
  state: string;
  claim_attempt_number: number | null;
  inventory_released_at: Date | null;
}

export class PgDropshipPaymentHoldExpirationRepository implements DropshipPaymentHoldExpirationRepository {
  constructor(private readonly dbPool: Pool = defaultPool) {}

  async listExpiringPaymentHolds(input: {
    now: Date;
    warningWindowMinutes: number;
    limit: number;
  }): Promise<DropshipExpiringPaymentHoldRecord[]> {
    const result = await this.dbPool.query<ExpiredPaymentHoldRow>(
      `SELECT id, vendor_id, store_connection_id, external_order_id,
              payment_hold_expires_at, cancellation_status
       FROM dropship.dropship_order_intake
       WHERE status = 'payment_hold'
         AND payment_hold_expires_at IS NOT NULL
         AND payment_hold_expires_at > $1
         AND payment_hold_expires_at <= $1::timestamptz + ($2::text)::interval
       ORDER BY payment_hold_expires_at ASC, id ASC
       LIMIT $3`,
      [input.now, `${input.warningWindowMinutes} minutes`, input.limit],
    );
    return result.rows.map(mapExpiringPaymentHoldRow);
  }

  async expirePaymentHolds(input: {
    now: Date;
    limit: number;
    workerId: string;
  }): Promise<DropshipExpiredPaymentHoldRecord[]> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<ExpiredPaymentHoldRow>(
        `WITH candidates AS (
           SELECT id
           FROM dropship.dropship_order_intake
           WHERE status = 'payment_hold'
             AND payment_hold_expires_at IS NOT NULL
             AND payment_hold_expires_at <= $1
             AND NOT EXISTS (
               SELECT 1
               FROM dropship.dropship_order_acceptance_stages AS stage
               WHERE stage.intake_id = dropship.dropship_order_intake.id
                 AND stage.state IN ('inventory_claimed', 'compensation_pending')
             )
           ORDER BY payment_hold_expires_at ASC, id ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         UPDATE dropship.dropship_order_intake AS oi
         SET status = 'cancelled',
             cancellation_status = $3,
             rejection_reason = $4,
             updated_at = $1
         FROM candidates
         WHERE oi.id = candidates.id
         RETURNING oi.id, oi.vendor_id, oi.store_connection_id, oi.external_order_id,
                   oi.payment_hold_expires_at, oi.cancellation_status, oi.oms_order_id`,
        [input.now, input.limit, PAYMENT_HOLD_EXPIRED_STATUS, PAYMENT_HOLD_EXPIRED_REASON],
      );

      for (const row of result.rows) {
        if (row.oms_order_id != null) {
          await expireUnfinalizedCanonicalStageWithClient(client, {
            intakeId: row.id,
            occurredAt: input.now,
            reason: PAYMENT_HOLD_EXPIRED_STATUS,
          });
        }
        await recordPaymentHoldExpirationAuditEvent(client, {
          row,
          workerId: input.workerId,
          occurredAt: input.now,
        });
      }

      await client.query("COMMIT");
      return result.rows.map(mapExpiredPaymentHoldRow);
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }
}

async function expireUnfinalizedCanonicalStageWithClient(
  client: PoolClient,
  input: {
    intakeId: number;
    occurredAt: Date;
    reason: string;
  },
): Promise<void> {
  const stageResult = await client.query<UnfinalizedStageRow>(
    `SELECT oms_order_id, state, claim_attempt_number, inventory_released_at
     FROM dropship.dropship_order_acceptance_stages
     WHERE intake_id = $1
     LIMIT 1
     FOR UPDATE`,
    [input.intakeId],
  );
  const stage = stageResult.rows[0];
  if (!stage) return;

  if (stage.state === "inventory_released" && stage.claim_attempt_number != null) {
    const expiredAt = stage.inventory_released_at && stage.inventory_released_at > input.occurredAt
      ? stage.inventory_released_at
      : input.occurredAt;
    await client.query(
      `UPDATE dropship.dropship_order_acceptance_claim_attempts
       SET state = 'expired',
           expired_at = $3,
           updated_at = $3
       WHERE intake_id = $1
         AND attempt_number = $2
         AND state = 'released'`,
      [input.intakeId, stage.claim_attempt_number, expiredAt],
    );
    await client.query(
      `UPDATE dropship.dropship_order_acceptance_stages
       SET state = 'expired',
           expired_at = $2,
           updated_at = $2
       WHERE intake_id = $1
         AND state = 'inventory_released'`,
      [input.intakeId, expiredAt],
    );
  }

  if (stage.state === "prepared" || stage.state === "inventory_released" || stage.state === "expired") {
    const omsOrderId = Number(stage.oms_order_id);
    if (Number.isSafeInteger(omsOrderId) && omsOrderId > 0) {
      await cancelStagedDropshipOrderInTransaction(client, {
        omsOrderId,
        intakeId: input.intakeId,
        cancelledAt: input.occurredAt,
        reason: input.reason,
      });
    }
  }
}

async function recordPaymentHoldExpirationAuditEvent(
  client: PoolClient,
  input: {
    row: ExpiredPaymentHoldRow;
    workerId: string;
    occurredAt: Date;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO dropship.dropship_audit_events
      (vendor_id, store_connection_id, entity_type, entity_id, event_type,
       actor_type, actor_id, severity, payload, created_at)
     VALUES ($1, $2, 'dropship_order_intake', $3, 'order_payment_hold_expired',
             'job', $4, 'warning', $5::jsonb, $6)`,
    [
      input.row.vendor_id,
      input.row.store_connection_id,
      String(input.row.id),
      input.workerId,
      JSON.stringify({
        previousStatus: "payment_hold",
        cancellationStatus: PAYMENT_HOLD_EXPIRED_STATUS,
        externalOrderId: input.row.external_order_id,
        paymentHoldExpiresAt: input.row.payment_hold_expires_at.toISOString(),
        reason: PAYMENT_HOLD_EXPIRED_REASON,
      }),
      input.occurredAt,
    ],
  );
}

function mapExpiredPaymentHoldRow(row: ExpiredPaymentHoldRow): DropshipExpiredPaymentHoldRecord {
  return {
    intakeId: row.id,
    vendorId: row.vendor_id,
    storeConnectionId: row.store_connection_id,
    externalOrderId: row.external_order_id,
    paymentHoldExpiresAt: row.payment_hold_expires_at,
    cancellationStatus: PAYMENT_HOLD_EXPIRED_STATUS,
  };
}

function mapExpiringPaymentHoldRow(row: ExpiredPaymentHoldRow): DropshipExpiringPaymentHoldRecord {
  return {
    intakeId: row.id,
    vendorId: row.vendor_id,
    storeConnectionId: row.store_connection_id,
    externalOrderId: row.external_order_id,
    paymentHoldExpiresAt: row.payment_hold_expires_at,
  };
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original error.
  }
}

/**
 * Rejects unfunded `payment_hold` order intakes when an admin suspends a partner
 * account (e.g. T&C termination), cancelling any staged pending OMS orders so
 * reconciliation check N2 remains clean while funded warehouse orders continue shipping.
 */
export async function rejectVendorPaymentHoldsOnSuspensionWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    reason: string;
    actorId?: string | null;
    now: Date;
  },
): Promise<{ rejectedCount: number }> {
  const rejectionReason = `Account suspended before wallet funding completed: ${input.reason}`;
  const result = await client.query<{
    id: number;
    vendor_id: number;
    store_connection_id: number;
    external_order_id: string;
    oms_order_id: string | number | null;
  }>(
    `WITH candidates AS (
       SELECT id
       FROM dropship.dropship_order_intake
       WHERE vendor_id = $1
         AND status = 'payment_hold'
         AND NOT EXISTS (
           SELECT 1
           FROM dropship.dropship_order_acceptance_stages AS stage
           WHERE stage.intake_id = dropship.dropship_order_intake.id
             AND stage.state IN ('inventory_claimed', 'compensation_pending')
         )
       FOR UPDATE
     )
     UPDATE dropship.dropship_order_intake AS oi
     SET status = 'rejected',
         cancellation_status = 'order_intake_rejected',
         rejection_reason = $3,
         updated_at = $2
     FROM candidates
     WHERE oi.id = candidates.id
     RETURNING oi.id, oi.vendor_id, oi.store_connection_id, oi.external_order_id, oi.oms_order_id`,
    [input.vendorId, input.now, rejectionReason],
  );

  for (const row of result.rows) {
    if (row.oms_order_id != null) {
      await expireUnfinalizedCanonicalStageWithClient(client, {
        intakeId: row.id,
        occurredAt: input.now,
        reason: "order_intake_rejected",
      });
    }
    await client.query(
      `INSERT INTO dropship.dropship_audit_events
        (vendor_id, store_connection_id, entity_type, entity_id, event_type,
         actor_type, actor_id, severity, payload, created_at)
       VALUES ($1, $2, 'dropship_order_intake', $3, 'order_payment_hold_rejected_on_suspension',
               'admin', $4, 'warning', $5::jsonb, $6)`,
      [
        row.vendor_id,
        row.store_connection_id,
        String(row.id),
        input.actorId ?? null,
        JSON.stringify({
          previousStatus: "payment_hold",
          cancellationStatus: "order_intake_rejected",
          externalOrderId: row.external_order_id,
          reason: rejectionReason,
        }),
        input.now,
      ],
    );
  }

  return { rejectedCount: result.rows.length };
}

/**
 * Cancels never-charged in-flight test intakes (`received`, `processing`, `retrying`,
 * `payment_hold`, `exception`) during an explicit `QA Test Mode` reset, marking
 * `cancellation_status = 'cancelled_on_marketplace'` (so outbound eBay cancel
 * workers do not call eBay for synthetic QA smoke orders) and cancelling any
 * staged pending OMS orders so reconciliation check N2 remains clean.
 */
export async function cancelNeverChargedTestIntakesForQaResetWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    reason: string;
    actorId?: string | null;
    now: Date;
  },
): Promise<{ cancelledCount: number }> {
  const rejectionReason = `QA test account reset: ${input.reason}`;
  const result = await client.query<{
    id: number;
    vendor_id: number;
    store_connection_id: number;
    external_order_id: string;
    oms_order_id: string | number | null;
  }>(
    `WITH candidates AS (
       SELECT id
       FROM dropship.dropship_order_intake
       WHERE vendor_id = $1
         AND status IN ('received', 'processing', 'retrying', 'payment_hold', 'exception')
         AND NOT EXISTS (
           SELECT 1
           FROM dropship.dropship_order_acceptance_stages AS stage
           WHERE stage.intake_id = dropship.dropship_order_intake.id
             AND stage.state IN ('inventory_claimed', 'compensation_pending')
         )
       FOR UPDATE
     )
     UPDATE dropship.dropship_order_intake AS oi
     SET status = 'cancelled',
         cancellation_status = 'cancelled_on_marketplace',
         rejection_reason = $3,
         marketplace_cancelled_at = COALESCE(oi.marketplace_cancelled_at, $2),
         next_processing_attempt_at = NULL,
         updated_at = $2
     FROM candidates
     WHERE oi.id = candidates.id
     RETURNING oi.id, oi.vendor_id, oi.store_connection_id, oi.external_order_id, oi.oms_order_id`,
    [input.vendorId, input.now, rejectionReason],
  );

  for (const row of result.rows) {
    await markMarketplaceSaleOrderCancelledWithClient(client, {
      storeConnectionId: row.store_connection_id,
      externalOrderId: row.external_order_id,
      cancelledAt: input.now,
    });
    if (row.oms_order_id != null) {
      await expireUnfinalizedCanonicalStageWithClient(client, {
        intakeId: row.id,
        occurredAt: input.now,
        reason: "qa_test_account_reset",
      });
    }
    await client.query(
      `INSERT INTO dropship.dropship_audit_events
        (vendor_id, store_connection_id, entity_type, entity_id, event_type,
         actor_type, actor_id, severity, payload, created_at)
       VALUES ($1, $2, 'dropship_order_intake', $3, 'order_cancelled_by_qa_test_reset',
               'admin', $4, 'warning', $5::jsonb, $6)`,
      [
        row.vendor_id,
        row.store_connection_id,
        String(row.id),
        input.actorId ?? null,
        JSON.stringify({
          cancellationStatus: "cancelled_on_marketplace",
          externalOrderId: row.external_order_id,
          reason: rejectionReason,
        }),
        input.now,
      ],
    );
  }

  return { cancelledCount: result.rows.length };
}
