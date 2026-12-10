import { readIntegerCents } from "@shared/money-read";
import { createHash } from "crypto";
import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "../../../db";
import { DropshipError } from "../domain/errors";
import {
  evaluateDropshipRmaTransition,
  DROPSHIP_RMA_DEFAULT_NO_SHIP_TIMEOUT_DAYS,
} from "../domain/rma-state-machine";
import { insertRmaSettlementLedgerWithClient } from "./dropship-wallet-ledger.writer";
import type {
  NormalizedCreateDropshipRmaInput,
  DropshipReturnFaultCategory,
  DropshipReturnPolicyCommandContext,
  DropshipReturnPolicyMutationResult,
  DropshipReturnPolicyRecord,
  DropshipReturnRepository,
  DropshipRmaDetail,
  DropshipRmaInspectionRecord,
  DropshipRmaInspectionResult,
  DropshipRmaItemRecord,
  DropshipRmaListItem,
  DropshipRmaListResult,
  DropshipRmaOrderEconomics,
  DropshipRmaOrderReference,
  DropshipRmaStatus,
  DropshipRmaStatusUpdateResult,
  ListDropshipRmasInput,
  NormalizedCreateDropshipReturnPolicyInput,
  NormalizedInspectionItem,
  NormalizedProcessDropshipRmaInspectionInput,
  UpdateDropshipRmaStatusInput,
} from "../application/dropship-return-service";
import type {
  DropshipWalletLedgerRecord,
  DropshipWalletLedgerType,
} from "../application/dropship-wallet-service";
import {
  reconcileRewardsLotsWithClient,
  restoreRewardsToLotsWithClient,
} from "./dropship-wallet-rewards-lots";

interface RmaListRow {
  id: number;
  rma_number: string;
  vendor_id: number;
  vendor_name: string | null;
  vendor_email: string | null;
  store_connection_id: number | null;
  platform: string | null;
  intake_id: number | null;
  oms_order_id: string | number | null;
  status: DropshipRmaStatus;
  reason_code: string | null;
  fault_category: DropshipReturnFaultCategory | null;
  return_window_days: number;
  label_source?: string | null;
  return_tracking_number: string | null;
  vendor_notes?: string | null;
  requested_at: Date;
  received_at: Date | null;
  inspected_at: Date | null;
  credited_at: Date | null;
  idempotency_key?: string | null;
  request_hash?: string | null;
  policy_version_id?: number | null;
  no_inspection_evidence?: Record<string, unknown> | null;
  updated_at: Date;
  item_count: string | number;
  total_quantity: string | number;
  total_count?: string | number;
}

interface RmaItemRow {
  id: number;
  rma_id: number;
  product_variant_id: number | null;
  source: DropshipRmaItemRecord["source"];
  order_line_index: number | null;
  external_line_item_id: string | null;
  manual_description: string | null;
  exception_reason: string | null;
  quantity: number;
  status: string;
  requested_credit_cents: string | number | null;
  final_credit_cents: string | number | null;
  fee_cents: string | number | null;
  created_at: Date;
}

interface RmaInspectionRow {
  id: number;
  rma_id: number;
  outcome: DropshipRmaInspectionRecord["outcome"];
  fault_category: DropshipReturnFaultCategory | null;
  notes: string | null;
  photos: Record<string, unknown>[] | null;
  credit_cents: string | number;
  fee_cents: string | number;
  fee_breakdown: Record<string, unknown>;
  inspected_by: string | null;
  idempotency_key: string | null;
  request_hash: string | null;
  created_at: Date;
}

interface RmaStatusUpdateRow {
  id: number;
  rma_id: number;
  vendor_id: number;
  previous_status: DropshipRmaStatus;
  status: DropshipRmaStatus;
  notes: string | null;
  actor_type: "admin" | "system";
  actor_id: string | null;
  idempotency_key: string;
  request_hash: string;
  created_at: Date;
}

interface RmaOrderReferenceRow {
  id: number;
  store_connection_id: number;
  status: DropshipRmaOrderReference["status"];
  oms_order_id: string | number | null;
  accepted_at: Date | null;
  normalized_payload: Record<string, unknown> | null;
}

interface ReturnPolicyRow {
  id: number;
  name: string;
  return_window_days: number;
  is_active: boolean;
  effective_from: Date;
  effective_to: Date | null;
  created_at: Date;
}

interface ReturnPolicyCommandRow {
  id: number;
  command_type: string;
  request_hash: string;
  entity_id: string | null;
}

interface WalletAccountRow {
  id: number;
  vendor_id: number;
  available_balance_cents: string | number;
  pending_balance_cents: string | number;
  currency: string;
  status: string;
  created_at: Date;
  updated_at: Date;
}

interface WalletLedgerRow {
  id: number;
  wallet_account_id: number | null;
  vendor_id: number;
  type: DropshipWalletLedgerRecord["type"];
  status: DropshipWalletLedgerRecord["status"];
  amount_cents: string | number;
  currency: string;
  available_balance_after_cents: string | number | null;
  pending_balance_after_cents: string | number | null;
  /** Read for the record's shape; this writer never moves rewards, so its own rows carry NULL (migration 0702). */
  rewards_balance_after_cents?: string | number | null;
  reference_type: string | null;
  reference_id: string | null;
  idempotency_key: string | null;
  funding_method_id: number | null;
  external_transaction_id: string | null;
  metadata: Record<string, unknown> | null;
  created_at: Date;
  settled_at: Date | null;
}

type CreateRepositoryInput = NormalizedCreateDropshipRmaInput & {
  requestHash: string;
  now: Date;
};
type UpdateStatusRepositoryInput = UpdateDropshipRmaStatusInput & {
  policyVersionId: number | null;
  requestHash: string;
  now: Date;
};
type ProcessInspectionRepositoryInput =
  NormalizedProcessDropshipRmaInspectionInput & {
    requestHash: string;
    now: Date;
  };
type CreateReturnPolicyRepositoryInput =
  NormalizedCreateDropshipReturnPolicyInput &
    DropshipReturnPolicyCommandContext;

export class PgDropshipReturnRepository implements DropshipReturnRepository {
  constructor(private readonly dbPool: Pool = defaultPool) {}

  async listRmas(input: ListDropshipRmasInput): Promise<DropshipRmaListResult> {
    const params: unknown[] = [];
    const where: string[] = [];
    if (input.vendorId) {
      params.push(input.vendorId);
      where.push(`r.vendor_id = $${params.length}`);
    }
    if (input.statuses?.length) {
      params.push(input.statuses);
      where.push(`r.status = ANY($${params.length}::varchar[])`);
    }
    if (input.search) {
      params.push(`%${input.search}%`);
      where.push(`(
        r.rma_number ILIKE $${params.length}
        OR r.return_tracking_number ILIKE $${params.length}
        OR oi.external_order_id ILIKE $${params.length}
        OR oi.external_order_number ILIKE $${params.length}
      )`);
    }
    params.push(input.limit, (input.page - 1) * input.limit);
    const limitParam = params.length - 1;
    const offsetParam = params.length;
    const result = await this.dbPool.query<RmaListRow>(
      `WITH filtered AS (
         SELECT r.id, r.rma_number, r.vendor_id,
                v.business_name AS vendor_name, v.email AS vendor_email,
                r.store_connection_id, sc.platform, r.intake_id, r.oms_order_id,
                r.status, r.reason_code, r.fault_category, r.return_window_days,
                r.return_tracking_number, r.requested_at, r.received_at,
                r.inspected_at, r.credited_at, r.updated_at,
                COUNT(ri.id) AS item_count,
                COALESCE(SUM(ri.quantity), 0) AS total_quantity
         FROM dropship.dropship_rmas r
         JOIN dropship.dropship_vendors v ON v.id = r.vendor_id
         LEFT JOIN dropship.dropship_store_connections sc ON sc.id = r.store_connection_id
         LEFT JOIN dropship.dropship_order_intake oi ON oi.id = r.intake_id
         LEFT JOIN dropship.dropship_rma_items ri ON ri.rma_id = r.id
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         GROUP BY r.id, v.business_name, v.email, sc.platform
       )
       SELECT *, COUNT(*) OVER() AS total_count
       FROM filtered
       ORDER BY requested_at DESC, id DESC
       LIMIT $${limitParam} OFFSET $${offsetParam}`,
      params,
    );
    return {
      items: result.rows.map(mapRmaListRow),
      total: Number(result.rows[0]?.total_count ?? 0),
      page: input.page,
      limit: input.limit,
    };
  }

  async getRma(input: {
    rmaId: number;
    vendorId?: number;
  }): Promise<DropshipRmaDetail | null> {
    const client = await this.dbPool.connect();
    try {
      return getRmaDetailWithClient(client, input);
    } finally {
      client.release();
    }
  }

  async getOrderReference(input: {
    vendorId: number;
    intakeId: number;
  }): Promise<DropshipRmaOrderReference | null> {
    const result = await this.dbPool.query<RmaOrderReferenceRow>(
      `SELECT id, store_connection_id, status, oms_order_id, accepted_at, normalized_payload
       FROM dropship.dropship_order_intake
       WHERE id = $1
         AND vendor_id = $2
       LIMIT 1`,
      [input.intakeId, input.vendorId],
    );
    const row = result.rows[0];
    return row ? mapRmaOrderReferenceRow(row) : null;
  }

  async getActiveReturnPolicy(
    at: Date,
  ): Promise<DropshipReturnPolicyRecord | null> {
    const result = await this.dbPool.query<ReturnPolicyRow>(
      `SELECT id, name, return_window_days, is_active, effective_from, effective_to, created_at
       FROM dropship.dropship_return_policy_config
       WHERE is_active = TRUE
         AND effective_from <= $1
         AND (effective_to IS NULL OR effective_to > $1)
       ORDER BY effective_from DESC, id DESC
       LIMIT 1`,
      [at],
    );
    const row = result.rows[0];
    return row ? mapReturnPolicyRow(row) : null;
  }

  async createReturnPolicy(
    input: CreateReturnPolicyRepositoryInput,
  ): Promise<DropshipReturnPolicyMutationResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const command = await claimReturnPolicyCommand(
        client,
        "return_policy_created",
        input,
      );
      if (command.idempotentReplay) {
        const policy = await loadReturnPolicyByIdWithClient(
          client,
          parseEntityId(command.entityId, "dropship_return_policy_config"),
        );
        await client.query("COMMIT");
        return { policy, idempotentReplay: true };
      }

      const inserted = await client.query<ReturnPolicyRow>(
        `INSERT INTO dropship.dropship_return_policy_config
          (name, return_window_days, is_active, effective_from, effective_to, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, name, return_window_days, is_active, effective_from, effective_to, created_at`,
        [
          input.name,
          input.returnWindowDays,
          input.isActive,
          input.effectiveFrom,
          input.effectiveTo,
          input.now,
        ],
      );
      const policy = mapReturnPolicyRow(
        requiredRow(
          inserted.rows[0],
          "Dropship return policy insert did not return a row.",
        ),
      );
      await completeReturnPolicyCommand(
        client,
        command.commandId,
        policy.policyId,
        input.now,
      );
      await recordReturnPolicyAuditEvent(client, input, policy);
      await client.query("COMMIT");
      return { policy, idempotentReplay: false };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async createRma(
    input: CreateRepositoryInput,
  ): Promise<{ rma: DropshipRmaDetail; idempotentReplay: boolean }> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const replay = await findRmaByIdempotencyKeyWithClient(
        client,
        input.vendorId,
        input.idempotencyKey,
        true,
      );
      if (replay) {
        assertRequestHash(
          replay.request_hash,
          input.requestHash,
          "DROPSHIP_RMA_IDEMPOTENCY_CONFLICT",
        );
        const detail = await getRmaDetailWithClient(client, {
          rmaId: replay.id,
          vendorId: input.vendorId,
        });
        await client.query("COMMIT");
        return {
          rma: requiredRow(
            detail,
            "Dropship RMA idempotent replay detail was not found.",
          ),
          idempotentReplay: true,
        };
      }

      await assertVendorExists(client, input.vendorId);
      await assertStoreConnectionBelongsToVendor(
        client,
        input.vendorId,
        input.storeConnectionId ?? null,
      );
      const lockedOrder = await lockIntakeAndAssertEntitlementForCreate(client, {
        vendorId: input.vendorId,
        intakeId: input.intakeId ?? null,
        omsOrderId: input.omsOrderId ?? null,
        items: input.items,
      });
      const effectiveOmsOrderId = input.omsOrderId ?? lockedOrder.omsOrderId ?? null;
      const insert = await client.query<{ id: number; rma_number: string }>(
        `INSERT INTO dropship.dropship_rmas
          (vendor_id, store_connection_id, intake_id, oms_order_id,
           status, reason_code, fault_category, return_window_days, label_source,
           return_tracking_number, vendor_notes, requested_at, updated_at,
           idempotency_key, request_hash, policy_version_id)
         VALUES ($1, $2, $3, $4, 'requested', $5, $6, $7, $8, $9, $10, $11, $11, $12, $13, $14)
         RETURNING id, rma_number`,
        [
          input.vendorId,
          input.storeConnectionId ?? null,
          input.intakeId ?? null,
          effectiveOmsOrderId,
          input.reasonCode ?? null,
          input.faultCategory ?? null,
          input.returnWindowDays,
          input.labelSource ?? null,
          input.returnTrackingNumber ?? null,
          input.vendorNotes ?? null,
          input.now,
          input.idempotencyKey,
          input.requestHash,
          input.policyVersionId ?? null,
        ],
      );
      const insertedRma = requiredRow(
        insert.rows[0],
        "Dropship RMA insert returned no row.",
      );
      const rmaId = insertedRma.id;
      for (const item of input.items) {
        await client.query(
          `INSERT INTO dropship.dropship_rma_items
            (rma_id, product_variant_id, source, order_line_index,
             external_line_item_id, manual_description, exception_reason,
             quantity, status, requested_credit_cents, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'requested', NULL, $9)`,
          [
            rmaId,
            item.productVariantId ?? null,
            item.source,
            item.orderLineIndex ?? null,
            item.externalLineItemId ?? null,
            item.manualDescription ?? null,
            item.exceptionReason ?? null,
            item.quantity,
            input.now,
          ],
        );
      }
      await recordReturnAuditEvent(client, {
        vendorId: input.vendorId,
        entityId: String(rmaId),
        eventType: "rma_created",
        actor: input.actor,
        severity: "info",
        payload: {
          rmaNumber: insertedRma.rma_number,
          idempotencyKey: input.idempotencyKey,
          itemCount: input.items.length,
        },
        createdAt: input.now,
      });
      const detail = await getRmaDetailWithClient(client, {
        rmaId,
        vendorId: input.vendorId,
      });
      await client.query("COMMIT");
      return {
        rma: requiredRow(
          detail,
          "Dropship RMA detail was not found after create.",
        ),
        idempotentReplay: false,
      };
    } catch (error) {
      await rollbackQuietly(client);
      if (isUniqueViolation(error)) {
        const replay = await this.findCreateReplayAfterUniqueConflict(input);
        if (replay) return replay;
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async updateStatus(
    input: UpdateStatusRepositoryInput,
  ): Promise<DropshipRmaStatusUpdateResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const existing = await loadRmaForUpdate(
        client,
        input.rmaId,
        input.vendorId,
      );
      if (!existing) {
        throw new DropshipError(
          "DROPSHIP_RMA_NOT_FOUND",
          "Dropship RMA was not found.",
          {
            rmaId: input.rmaId,
            vendorId: input.vendorId,
          },
        );
      }
      const replay = await findRmaStatusUpdateByIdempotencyKeyWithClient(
        client,
        input.idempotencyKey,
        true,
      );
      if (replay) {
        assertStatusUpdateReplay(replay, input);
        const detail = await getRmaDetailWithClient(client, {
          rmaId: replay.rma_id,
          vendorId: input.vendorId,
        });
        await client.query("COMMIT");
        return {
          rma: requiredRow(
            detail,
            "Dropship RMA detail was not found for status update replay.",
          ),
          idempotentReplay: true,
        };
      }
      // D4: authoritative transition enforcement under the row lock. The
      // service pre-evaluates for a clean 409; this re-check closes the race
      // between the service read and this transaction's lock.
      assertRmaTransitionLegalUnderLock({
        from: existing.status,
        to: input.status,
        actor: input.actor,
        reason: input.notes ?? null,
      });
      await client.query(
        `UPDATE dropship.dropship_rmas
         SET status = $2::varchar,
             received_at = CASE WHEN $2::varchar = 'received' THEN COALESCE(received_at, $3) ELSE received_at END,
             updated_at = $3
         WHERE id = $1`,
        [input.rmaId, input.status, input.now],
      );
      const statusUpdate = await insertRmaStatusUpdate(client, {
        rmaId: input.rmaId,
        vendorId: existing.vendor_id,
        previousStatus: existing.status,
        status: input.status,
        notes: input.notes ?? null,
        actorType: input.actor.actorType,
        actorId: input.actor.actorId ?? null,
        policyVersionId: input.policyVersionId,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        createdAt: input.now,
      });
      await recordReturnAuditEvent(client, {
        vendorId: existing.vendor_id,
        entityId: String(input.rmaId),
        eventType: "rma_status_updated",
        actor: input.actor,
        severity: "info",
        payload: {
          previousStatus: existing.status,
          status: input.status,
          notes: input.notes ?? null,
          idempotencyKey: input.idempotencyKey,
          statusUpdateId: statusUpdate.id,
        },
        createdAt: input.now,
      });
      const detail = await getRmaDetailWithClient(client, {
        rmaId: input.rmaId,
        vendorId: input.vendorId,
      });
      await client.query("COMMIT");
      return {
        rma: requiredRow(
          detail,
          "Dropship RMA detail was not found after status update.",
        ),
        idempotentReplay: false,
      };
    } catch (error) {
      await rollbackQuietly(client);
      if (isUniqueViolation(error)) {
        const replay =
          await this.findStatusUpdateReplayAfterUniqueConflict(input);
        if (replay) return replay;
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async processInspection(
    input: ProcessInspectionRepositoryInput,
  ): Promise<DropshipRmaInspectionResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const rma = await loadRmaForUpdate(client, input.rmaId);
      if (!rma) {
        throw new DropshipError(
          "DROPSHIP_RMA_NOT_FOUND",
          "Dropship RMA was not found.",
          { rmaId: input.rmaId },
        );
      }
      const existingInspection = await findExistingInspectionForRma(
        client,
        input.rmaId,
        input.idempotencyKey,
      );
      if (existingInspection) {
        assertInspectionReplay(
          existingInspection,
          input.idempotencyKey,
          input.requestHash,
        );
        const detail = await getRmaDetailWithClient(client, {
          rmaId: input.rmaId,
          vendorId: rma.vendor_id,
        });
        await client.query("COMMIT");
        return {
          rma: requiredRow(
            detail,
            "Dropship RMA detail was not found for inspection replay.",
          ),
          inspection: existingInspection,
          walletLedger: detail?.walletLedger ?? [],
          idempotentReplay: true,
        };
      }

      // D4: inspection completes inspecting -> approved | rejected, enforced
      // under the row lock. `credited` below is the system post-ledger path.
      assertRmaTransitionLegalUnderLock({
        from: rma.status,
        to: input.outcome,
        actor: input.actor,
        reason: input.notes ?? null,
      });

      if (input.outcome === "approved") {
        const rejectedItemIds = new Set(
          input.items
            .filter((item) => item.status === "rejected")
            .map((item) => item.rmaItemId),
        );
        await assertNoCanonicalSettlementOvercreditForRma(client, {
          rmaId: input.rmaId,
          intakeId: rma.intake_id,
          omsOrderId: rma.oms_order_id === null ? null : Number(rma.oms_order_id),
          rejectedRmaItemIds: rejectedItemIds,
        });
        await assertNoOrderDebitOvercreditForRma(client, {
          rmaId: input.rmaId,
          intakeId: rma.intake_id,
          omsOrderId: rma.oms_order_id === null ? null : Number(rma.oms_order_id),
          requestedCreditCents: input.creditCents,
          requestedShippingCreditCents:
            typeof input.settlement.breakdown.originalShippingCreditCents === "number"
              ? input.settlement.breakdown.originalShippingCreditCents
              : 0,
        });
      }

      const inspection = await insertInspection(client, {
        rmaId: input.rmaId,
        outcome: input.outcome,
        faultCategory: input.faultCategory,
        notes: input.notes ?? null,
        photos: input.photos,
        creditCents: input.creditCents,
        feeCents: input.feeCents,
        feeBreakdown: input.settlement.breakdown,
        inspectedBy: input.actor.actorId ?? null,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        createdAt: input.now,
      });
      await updateInspectionItems(client, input.rmaId, input.items);
      const walletLedger = await recordWalletAdjustmentsForInspection(client, {
        vendorId: rma.vendor_id,
        rmaId: input.rmaId,
        intakeId: rma.intake_id,
        faultCategory: input.faultCategory,
        creditCents: input.creditCents,
        feeCents: input.feeCents,
        creditLedgerType: input.settlement.creditLedgerType,
        policyVersionId: input.settlement.policyVersionId,
        feeBreakdown: input.settlement.breakdown,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        now: input.now,
      });
      // D4: approved -> credited is system-written only, post-ledger. The
      // ledger entries above commit in this same transaction, so the final
      // status for an approved inspection is always `credited` (the
      // settlement — including a zero settlement — is complete).
      const nextStatus: DropshipRmaStatus =
        input.outcome === "rejected" ? "rejected" : "credited";
      await client.query(
        `UPDATE dropship.dropship_rmas
         SET status = $2,
             fault_category = $3,
             inspected_at = $4,
             credited_at = CASE WHEN $2::varchar = 'credited' THEN $4 ELSE credited_at END,
             updated_at = $4
         WHERE id = $1`,
        [input.rmaId, nextStatus, input.faultCategory, input.now],
      );
      await insertRmaStatusUpdate(client, {
        rmaId: input.rmaId,
        vendorId: rma.vendor_id,
        previousStatus: rma.status,
        status: nextStatus,
        notes: input.notes ?? null,
        actorType: "system",
        actorId: input.actor.actorId ?? null,
        policyVersionId: input.settlement.policyVersionId,
        idempotencyKey: `${input.idempotencyKey}:transition`,
        requestHash: input.requestHash,
        createdAt: input.now,
      });
      await recordReturnAuditEvent(client, {
        vendorId: rma.vendor_id,
        entityId: String(input.rmaId),
        eventType: "rma_inspection_finalized",
        actor: input.actor,
        severity: "info",
        payload: {
          outcome: input.outcome,
          faultCategory: input.faultCategory,
          creditCents: input.creditCents,
          feeCents: input.feeCents,
          policyVersionId: input.settlement.policyVersionId,
          feeBreakdown: input.settlement.breakdown,
          overrideReason: input.settlement.overrideReason,
          idempotencyKey: input.idempotencyKey,
          walletLedgerIds: walletLedger.map((entry) => entry.ledgerEntryId),
        },
        createdAt: input.now,
      });
      const detail = await getRmaDetailWithClient(client, {
        rmaId: input.rmaId,
        vendorId: rma.vendor_id,
      });
      await client.query("COMMIT");
      return {
        rma: requiredRow(
          detail,
          "Dropship RMA detail was not found after inspection.",
        ),
        inspection,
        walletLedger,
        idempotentReplay: false,
      };
    } catch (error) {
      await rollbackQuietly(client);
      if (isUniqueViolation(error)) {
        const replay =
          await this.findInspectionReplayAfterUniqueConflict(input);
        if (replay) return replay;
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async getOrderEconomics(input: {
    rmaId: number;
  }): Promise<DropshipRmaOrderEconomics | null> {
    const result = await this.dbPool.query<{
      intake_id: number;
      wholesale_subtotal_cents: string | number;
      shipping_cents: string | number;
      currency: string;
      pricing_snapshot: Record<string, unknown> | null;
    }>(
      `SELECT e.intake_id, e.wholesale_subtotal_cents, e.shipping_cents,
              e.currency, e.pricing_snapshot
       FROM dropship.dropship_rmas r
       JOIN dropship.dropship_order_economics_snapshots e ON e.intake_id = r.intake_id
       WHERE r.id = $1
       LIMIT 1`,
      [input.rmaId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      intakeId: row.intake_id,
      wholesaleSubtotalCents: readIntegerCents(row.wholesale_subtotal_cents, "wholesale subtotal", true),
      shippingCents: readIntegerCents(row.shipping_cents, "shipping", true),
      currency: row.currency,
      lines: mapEconomicsWholesaleLines(row.pricing_snapshot),
    };
  }

  /**
   * D4 no-ship timeout sweep: requested -> closed for RMAs whose return never
   * shipped within the policy timeout. The timeout days come from the RMA's
   * policy version row (default 14 when the RMA predates policy versioning).
   * Idempotent per RMA via the deterministic status-update idempotency key.
   */
  async closeNoShipTimedOutRmas(input: {
    now: Date;
  }): Promise<{ closedCount: number }> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const candidates = await client.query<{
        id: number;
        vendor_id: number;
        policy_version_id: number | null;
      }>(
        `SELECT r.id, r.vendor_id, r.policy_version_id
         FROM dropship.dropship_rmas r
         LEFT JOIN dropship.dropship_return_policies p ON p.id = r.policy_version_id
         WHERE r.status = 'requested'
           AND r.requested_at + (COALESCE(p.no_ship_timeout_days, $2) || ' days')::interval <= $1
         ORDER BY r.id ASC
         FOR UPDATE OF r`,
        [input.now, DROPSHIP_RMA_DEFAULT_NO_SHIP_TIMEOUT_DAYS],
      );
      let closedCount = 0;
      for (const rma of candidates.rows) {
        const idempotencyKey = `rma-no-ship-close:${rma.id}`;
        const updated = await client.query(
          `UPDATE dropship.dropship_rmas
           SET status = 'closed', updated_at = $2
           WHERE id = $1
             AND status = 'requested'`,
          [rma.id, input.now],
        );
        if (updated.rowCount !== 1) continue;
        await client.query(
          `INSERT INTO dropship.dropship_rma_status_updates
            (rma_id, vendor_id, previous_status, status, notes, actor_type, actor_id,
             policy_version_id, idempotency_key, request_hash, created_at)
           VALUES ($1, $2, 'requested', 'closed', $3, 'system', NULL, $4, $5, $6, $7)
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [
            rma.id,
            rma.vendor_id,
            "No-ship timeout: return was never shipped within the policy window.",
            rma.policy_version_id,
            idempotencyKey,
            createHash("sha256").update(idempotencyKey).digest("hex"),
            input.now,
          ],
        );
        await recordReturnAuditEvent(client, {
          vendorId: rma.vendor_id,
          entityId: String(rma.id),
          eventType: "rma_no_ship_timeout_closed",
          actor: { actorType: "system" },
          severity: "info",
          payload: {
            previousStatus: "requested",
            status: "closed",
            policyVersionId: rma.policy_version_id,
          },
          createdAt: input.now,
        });
        closedCount += 1;
      }
      await client.query("COMMIT");
      return { closedCount };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  private async findCreateReplayAfterUniqueConflict(
    input: CreateRepositoryInput,
  ): Promise<{ rma: DropshipRmaDetail; idempotentReplay: boolean } | null> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const replay = await findRmaByIdempotencyKeyWithClient(
        client,
        input.vendorId,
        input.idempotencyKey,
        true,
      );
      if (!replay) {
        await client.query("COMMIT");
        return null;
      }
      assertRequestHash(
        replay.request_hash,
        input.requestHash,
        "DROPSHIP_RMA_IDEMPOTENCY_CONFLICT",
      );
      const detail = await getRmaDetailWithClient(client, {
        rmaId: replay.id,
        vendorId: input.vendorId,
      });
      await client.query("COMMIT");
      return {
        rma: requiredRow(
          detail,
          "Dropship RMA detail was not found for create replay.",
        ),
        idempotentReplay: true,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  private async findInspectionReplayAfterUniqueConflict(
    input: ProcessInspectionRepositoryInput,
  ): Promise<DropshipRmaInspectionResult | null> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const inspection = await findExistingInspectionForRma(
        client,
        input.rmaId,
        input.idempotencyKey,
      );
      if (!inspection) {
        await client.query("COMMIT");
        return null;
      }
      assertInspectionReplay(
        inspection,
        input.idempotencyKey,
        input.requestHash,
      );
      const detail = await getRmaDetailWithClient(client, {
        rmaId: input.rmaId,
      });
      await client.query("COMMIT");
      return {
        rma: requiredRow(
          detail,
          "Dropship RMA detail was not found for inspection replay.",
        ),
        inspection,
        walletLedger: detail?.walletLedger ?? [],
        idempotentReplay: true,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  private async findStatusUpdateReplayAfterUniqueConflict(
    input: UpdateStatusRepositoryInput,
  ): Promise<DropshipRmaStatusUpdateResult | null> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const replay = await findRmaStatusUpdateByIdempotencyKeyWithClient(
        client,
        input.idempotencyKey,
        true,
      );
      if (!replay) {
        await client.query("COMMIT");
        return null;
      }
      assertStatusUpdateReplay(replay, input);
      const detail = await getRmaDetailWithClient(client, {
        rmaId: replay.rma_id,
        vendorId: input.vendorId,
      });
      await client.query("COMMIT");
      return {
        rma: requiredRow(
          detail,
          "Dropship RMA detail was not found for status update replay.",
        ),
        idempotentReplay: true,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }
}

async function getRmaDetailWithClient(
  client: PoolClient,
  input: { rmaId: number; vendorId?: number },
): Promise<DropshipRmaDetail | null> {
  const params: unknown[] = [input.rmaId];
  const vendorClause = input.vendorId ? "AND r.vendor_id = $2" : "";
  if (input.vendorId) params.push(input.vendorId);
  const result = await client.query<RmaListRow>(
    `SELECT r.id, r.rma_number, r.vendor_id,
            v.business_name AS vendor_name, v.email AS vendor_email,
            r.store_connection_id, sc.platform, r.intake_id, r.oms_order_id,
            r.status, r.reason_code, r.fault_category, r.return_window_days,
            r.label_source, r.return_tracking_number, r.vendor_notes,
            r.requested_at, r.received_at, r.inspected_at, r.credited_at,
            r.idempotency_key, r.request_hash, r.policy_version_id,
            r.no_inspection_evidence, r.updated_at,
            COUNT(ri.id) AS item_count,
            COALESCE(SUM(ri.quantity), 0) AS total_quantity
     FROM dropship.dropship_rmas r
     JOIN dropship.dropship_vendors v ON v.id = r.vendor_id
     LEFT JOIN dropship.dropship_store_connections sc ON sc.id = r.store_connection_id
     LEFT JOIN dropship.dropship_rma_items ri ON ri.rma_id = r.id
     WHERE r.id = $1
       ${vendorClause}
     GROUP BY r.id, v.business_name, v.email, sc.platform
     LIMIT 1`,
    params,
  );
  const row = result.rows[0];
  if (!row) return null;
  const [items, inspections, walletLedger] = await Promise.all([
    listRmaItemsWithClient(client, input.rmaId),
    listRmaInspectionsWithClient(client, input.rmaId),
    listRmaWalletLedgerWithClient(client, row.vendor_id, input.rmaId),
  ]);
  return {
    ...mapRmaListRow(row),
    labelSource: row.label_source ?? null,
    vendorNotes: row.vendor_notes ?? null,
    idempotencyKey: row.idempotency_key ?? null,
    requestHash: row.request_hash ?? null,
    policyVersionId: row.policy_version_id ?? null,
    noInspectionEvidence: row.no_inspection_evidence ?? null,
    items,
    inspections,
    walletLedger,
  };
}

async function listRmaItemsWithClient(
  client: PoolClient,
  rmaId: number,
): Promise<DropshipRmaItemRecord[]> {
  const result = await client.query<RmaItemRow>(
    `SELECT id, rma_id, product_variant_id, source, order_line_index,
            external_line_item_id, manual_description, exception_reason,
            quantity, status, requested_credit_cents, final_credit_cents,
            fee_cents, created_at
     FROM dropship.dropship_rma_items
     WHERE rma_id = $1
     ORDER BY id ASC`,
    [rmaId],
  );
  return result.rows.map(mapRmaItemRow);
}

async function listRmaInspectionsWithClient(
  client: PoolClient,
  rmaId: number,
): Promise<DropshipRmaInspectionRecord[]> {
  const result = await client.query<RmaInspectionRow>(
    `SELECT id, rma_id, outcome, fault_category, notes, photos,
            credit_cents, fee_cents, fee_breakdown, inspected_by, idempotency_key, request_hash, created_at
     FROM dropship.dropship_rma_inspections
     WHERE rma_id = $1
     ORDER BY created_at DESC, id DESC`,
    [rmaId],
  );
  return result.rows.map(mapRmaInspectionRow);
}

async function listRmaWalletLedgerWithClient(
  client: PoolClient,
  vendorId: number,
  rmaId: number,
): Promise<DropshipWalletLedgerRecord[]> {
  const result = await client.query<WalletLedgerRow>(
    `SELECT id, wallet_account_id, vendor_id, type, status, amount_cents, currency,
            available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
            reference_type, reference_id, idempotency_key, funding_method_id,
            external_transaction_id, metadata, created_at, settled_at
     FROM dropship.dropship_wallet_ledger
     WHERE vendor_id = $1
       AND reference_type = 'dropship_rma'
       AND reference_id IN ($2, $3)
     ORDER BY created_at ASC, id ASC`,
    [vendorId, `${rmaId}:credit`, `${rmaId}:fee`],
  );
  return result.rows.map(mapWalletLedgerRow);
}

async function findRmaByIdempotencyKeyWithClient(
  client: PoolClient,
  vendorId: number,
  idempotencyKey: string,
  forUpdate: boolean,
): Promise<{ id: number; request_hash: string | null } | null> {
  const result = await client.query<{
    id: number;
    request_hash: string | null;
  }>(
    `SELECT id, request_hash
     FROM dropship.dropship_rmas
     WHERE vendor_id = $1
       AND idempotency_key = $2
     LIMIT 1
     ${forUpdate ? "FOR UPDATE" : ""}`,
    [vendorId, idempotencyKey],
  );
  return result.rows[0] ?? null;
}

async function loadRmaForUpdate(
  client: PoolClient,
  rmaId: number,
  vendorId?: number,
): Promise<{
  id: number;
  vendor_id: number;
  intake_id: number | null;
  oms_order_id: string | number | null;
  status: DropshipRmaStatus;
} | null> {
  const params: unknown[] = [rmaId];
  const vendorClause = vendorId ? "AND vendor_id = $2" : "";
  if (vendorId) params.push(vendorId);
  const result = await client.query<{
    id: number;
    vendor_id: number;
    intake_id: number | null;
    oms_order_id: string | number | null;
    status: DropshipRmaStatus;
  }>(
    `SELECT id, vendor_id, intake_id, oms_order_id, status
     FROM dropship.dropship_rmas
     WHERE id = $1
       ${vendorClause}
     LIMIT 1
     FOR UPDATE`,
    params,
  );
  return result.rows[0] ?? null;
}

async function findRmaStatusUpdateByIdempotencyKeyWithClient(
  client: PoolClient,
  idempotencyKey: string,
  forUpdate: boolean,
): Promise<RmaStatusUpdateRow | null> {
  const result = await client.query<RmaStatusUpdateRow>(
    `SELECT id, rma_id, vendor_id, previous_status, status, notes,
            actor_type, actor_id, idempotency_key, request_hash, created_at
     FROM dropship.dropship_rma_status_updates
     WHERE idempotency_key = $1
     LIMIT 1
     ${forUpdate ? "FOR UPDATE" : ""}`,
    [idempotencyKey],
  );
  return result.rows[0] ?? null;
}

async function insertRmaStatusUpdate(
  client: PoolClient,
  input: {
    rmaId: number;
    vendorId: number;
    previousStatus: DropshipRmaStatus;
    status: DropshipRmaStatus;
    notes: string | null;
    actorType: "admin" | "system";
    actorId: string | null;
    policyVersionId: number | null;
    idempotencyKey: string;
    requestHash: string;
    createdAt: Date;
  },
): Promise<RmaStatusUpdateRow> {
  const result = await client.query<RmaStatusUpdateRow>(
    `INSERT INTO dropship.dropship_rma_status_updates
      (rma_id, vendor_id, previous_status, status, notes, actor_type, actor_id,
       policy_version_id, idempotency_key, request_hash, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id, rma_id, vendor_id, previous_status, status, notes,
               actor_type, actor_id, idempotency_key, request_hash, created_at`,
    [
      input.rmaId,
      input.vendorId,
      input.previousStatus,
      input.status,
      input.notes,
      input.actorType,
      input.actorId,
      input.policyVersionId,
      input.idempotencyKey,
      input.requestHash,
      input.createdAt,
    ],
  );
  return requiredRow(
    result.rows[0],
    "Dropship RMA status update insert returned no row.",
  );
}

function assertRmaTransitionLegalUnderLock(input: {
  from: DropshipRmaStatus;
  to: DropshipRmaStatus;
  actor: { actorType: "admin" | "system"; actorId?: string | null };
  reason: string | null;
}): void {
  const decision = evaluateDropshipRmaTransition({
    from: input.from,
    to: input.to,
    actor: {
      actorType: input.actor.actorType,
      actorId: input.actor.actorId ?? null,
    },
    reason: input.reason,
    systemLedgerCommit: false,
  });
  if (decision.allowed) return;
  throw new DropshipError(
    "DROPSHIP_RMA_ILLEGAL_TRANSITION",
    "Dropship RMA status transition is not allowed.",
    { from: input.from, to: input.to, violation: decision.violation },
  );
}

async function findExistingInspectionForRma(
  client: PoolClient,
  rmaId: number,
  idempotencyKey: string,
): Promise<DropshipRmaInspectionRecord | null> {
  const result = await client.query<RmaInspectionRow>(
    `SELECT id, rma_id, outcome, fault_category, notes, photos,
            credit_cents, fee_cents, fee_breakdown, inspected_by, idempotency_key, request_hash, created_at
     FROM dropship.dropship_rma_inspections
     WHERE rma_id = $1
        OR idempotency_key = $2
     ORDER BY CASE WHEN idempotency_key = $2 THEN 0 ELSE 1 END, id ASC
     LIMIT 1
     FOR UPDATE`,
    [rmaId, idempotencyKey],
  );
  return result.rows[0] ? mapRmaInspectionRow(result.rows[0]) : null;
}

async function insertInspection(
  client: PoolClient,
  input: {
    rmaId: number;
    outcome: DropshipRmaInspectionRecord["outcome"];
    faultCategory: DropshipReturnFaultCategory;
    notes: string | null;
    photos: Record<string, unknown>[];
    creditCents: number;
    feeCents: number;
    feeBreakdown: Record<string, unknown>;
    inspectedBy: string | null;
    idempotencyKey: string;
    requestHash: string;
    createdAt: Date;
  },
): Promise<DropshipRmaInspectionRecord> {
  const result = await client.query<RmaInspectionRow>(
    `INSERT INTO dropship.dropship_rma_inspections
      (rma_id, outcome, fault_category, notes, photos, credit_cents, fee_cents, fee_breakdown,
       inspected_by, idempotency_key, request_hash, created_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9, $10, $11, $12)
     RETURNING id, rma_id, outcome, fault_category, notes, photos,
               credit_cents, fee_cents, fee_breakdown, inspected_by, idempotency_key, request_hash, created_at`,
    [
      input.rmaId,
      input.outcome,
      input.faultCategory,
      input.notes,
      JSON.stringify(input.photos),
      input.creditCents,
      input.feeCents,
      JSON.stringify(input.feeBreakdown),
      input.inspectedBy,
      input.idempotencyKey,
      input.requestHash,
      input.createdAt,
    ],
  );
  return mapRmaInspectionRow(
    requiredRow(
      result.rows[0],
      "Dropship RMA inspection insert returned no row.",
    ),
  );
}

async function updateInspectionItems(
  client: PoolClient,
  rmaId: number,
  items: NormalizedInspectionItem[],
): Promise<void> {
  for (const item of items) {
    const result = await client.query(
      `UPDATE dropship.dropship_rma_items
       SET status = $3,
           final_credit_cents = $4,
           fee_cents = $5
       WHERE id = $1
         AND rma_id = $2`,
      [
        item.rmaItemId,
        rmaId,
        item.status,
        item.finalCreditCents,
        item.feeCents,
      ],
    );
    if (result.rowCount !== 1) {
      throw new DropshipError(
        "DROPSHIP_RMA_ITEM_NOT_FOUND",
        "Dropship RMA inspection referenced an item that was not found on the RMA.",
        { rmaId, rmaItemId: item.rmaItemId },
      );
    }
  }
}

async function recordWalletAdjustmentsForInspection(
  client: PoolClient,
  input: {
    vendorId: number;
    rmaId: number;
    intakeId: number | null;
    faultCategory: DropshipReturnFaultCategory;
    creditCents: number;
    feeCents: number;
    creditLedgerType: "return_credit" | "insurance_pool_credit";
    policyVersionId: number | null;
    feeBreakdown: Record<string, unknown>;
    idempotencyKey: string;
    requestHash: string;
    now: Date;
  },
): Promise<DropshipWalletLedgerRecord[]> {
  if (input.creditCents === 0 && input.feeCents === 0) return [];
  let account = await getOrCreateWalletAccountForUpdate(client, {
    vendorId: input.vendorId,
    currency: "USD",
    now: input.now,
  });
  const entries: DropshipWalletLedgerRecord[] = [];
  if (input.creditCents > 0) {
    const split = await planReverseWaterfallReturnCredit(client, {
      vendorId: input.vendorId,
      intakeId: input.intakeId,
      rmaId: input.rmaId,
      creditCents: input.creditCents,
    });

    if (split.cashCents > 0) {
      const nextAvailable = account.availableBalanceCents + split.cashCents;
      account = await updateWalletAccountBalance(client, {
        walletAccountId: account.walletAccountId,
        vendorId: input.vendorId,
        availableBalanceCents: nextAvailable,
        pendingBalanceCents: account.pendingBalanceCents,
        updatedAt: input.now,
      });
      const creditEntry = await insertWalletLedger(client, {
        walletAccountId: account.walletAccountId,
        vendorId: input.vendorId,
        type: input.creditLedgerType,
        amountCents: split.cashCents,
        availableBalanceAfterCents: account.availableBalanceCents,
        pendingBalanceAfterCents: account.pendingBalanceCents,
        referenceId: `${input.rmaId}:credit`,
        idempotencyKey: buildWalletReturnIdempotencyKey(
          input.idempotencyKey,
          "credit",
        ),
        requestHash: input.requestHash,
        metadata: {
          rmaId: input.rmaId,
          intakeId: input.intakeId,
          faultCategory: input.faultCategory,
          policyVersionId: input.policyVersionId,
          feeBreakdown: input.feeBreakdown,
          ...(split.rewardsCents > 0
            ? { cashCreditCents: split.cashCents, rewardsReinstatedCents: split.rewardsCents }
            : {}),
        },
        createdAt: input.now,
      });
      entries.push(creditEntry);

      if (input.creditLedgerType === "insurance_pool_credit") {
        await client.query(
          `INSERT INTO dropship.dropship_insurance_pool_ledger
            (entry_type, amount_cents, currency, rma_id, wallet_ledger_entry_id,
             reference_type, reference_id, idempotency_key, metadata, created_at)
           VALUES ('no_inspection_payout', $1, 'USD', $2, $3,
                   'dropship_rma', $4, $5, $6::jsonb, $7)
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [
            -split.cashCents,
            input.rmaId,
            creditEntry.ledgerEntryId,
            `${input.rmaId}:credit`,
            `dropship-pool-payout:rma:${input.rmaId}`,
            JSON.stringify({
              rmaId: input.rmaId,
              faultCategory: input.faultCategory,
              walletLedgerEntryId: creditEntry.ledgerEntryId,
              inspectedCarrierPayout: true,
            }),
            input.now,
          ],
        );
      }
    }

    if (split.rewardsCents > 0 && split.rewardsSpentLedgerEntryId !== null) {
      const rewardsRow = await client.query<{ rewards_balance_cents: string | number }>(
        `SELECT rewards_balance_cents
         FROM dropship.dropship_wallet_accounts
         WHERE id = $1
           AND vendor_id = $2
         FOR UPDATE`,
        [account.walletAccountId, input.vendorId],
      );
      const beforeRewards = readIntegerCents(
        rewardsRow.rows[0]?.rewards_balance_cents ?? 0,
        "rewards balance",
        true,
      );
      await reconcileRewardsLotsWithClient(client, {
        account: {
          walletAccountId: account.walletAccountId,
          vendorId: input.vendorId,
          rewardsBalanceCents: beforeRewards,
        },
        cause: "rewards_reinstated",
        now: input.now,
      });
      const nextRewards = beforeRewards + split.rewardsCents;
      await client.query(
        `UPDATE dropship.dropship_wallet_accounts
         SET rewards_balance_cents = $3,
             updated_at = $4
         WHERE id = $1
           AND vendor_id = $2`,
        [account.walletAccountId, input.vendorId, nextRewards, input.now],
      );
      const rewardsEntry = await insertWalletLedger(client, {
        walletAccountId: account.walletAccountId,
        vendorId: input.vendorId,
        type: "rewards_reinstated",
        amountCents: split.rewardsCents,
        availableBalanceAfterCents: account.availableBalanceCents,
        pendingBalanceAfterCents: account.pendingBalanceCents,
        rewardsBalanceAfterCents: nextRewards,
        referenceId: `${input.rmaId}:rewards`,
        idempotencyKey: buildWalletReturnIdempotencyKey(
          input.idempotencyKey,
          "rewards",
        ),
        requestHash: input.requestHash,
        metadata: {
          rmaId: input.rmaId,
          intakeId: input.intakeId,
          faultCategory: input.faultCategory,
          policyVersionId: input.policyVersionId,
          rewardsSpentLedgerEntryId: split.rewardsSpentLedgerEntryId,
          cashCreditCents: split.cashCents,
          rewardsReinstatedCents: split.rewardsCents,
        },
        createdAt: input.now,
      });
      await restoreRewardsToLotsWithClient(client, {
        account: {
          walletAccountId: account.walletAccountId,
          vendorId: input.vendorId,
        },
        takenByLedgerEntryId: split.rewardsSpentLedgerEntryId,
        ledgerEntryId: rewardsEntry.ledgerEntryId,
        amountCents: split.rewardsCents,
        now: input.now,
      });
      entries.push(rewardsEntry);
    }
  }
  if (input.feeCents > 0) {
    // D5: negative balances are ALLOWED. Fees net against the same-RMA credit
    // first; any remainder drives the wallet negative and rides the scheduled
    // collection sweep. There is no insufficient-funds hard-fail here.
    const nextAvailable = account.availableBalanceCents - input.feeCents;
    account = await updateWalletAccountBalance(client, {
      walletAccountId: account.walletAccountId,
      vendorId: input.vendorId,
      availableBalanceCents: nextAvailable,
      pendingBalanceCents: account.pendingBalanceCents,
      updatedAt: input.now,
    });
    entries.push(
      await insertWalletLedger(client, {
        walletAccountId: account.walletAccountId,
        vendorId: input.vendorId,
        type: "return_fee",
        amountCents: -input.feeCents,
        availableBalanceAfterCents: account.availableBalanceCents,
        pendingBalanceAfterCents: account.pendingBalanceCents,
        referenceId: `${input.rmaId}:fee`,
        idempotencyKey: buildWalletReturnIdempotencyKey(
          input.idempotencyKey,
          "fee",
        ),
        requestHash: input.requestHash,
        metadata: {
          rmaId: input.rmaId,
          faultCategory: input.faultCategory,
          policyVersionId: input.policyVersionId,
          feeBreakdown: input.feeBreakdown,
        },
        createdAt: input.now,
      }),
    );
  }
  return entries;
}

async function getOrCreateWalletAccountForUpdate(
  client: PoolClient,
  input: { vendorId: number; currency: string; now: Date },
): Promise<{
  walletAccountId: number;
  vendorId: number;
  availableBalanceCents: number;
  pendingBalanceCents: number;
  currency: string;
  status: string;
}> {
  await client.query(
    `INSERT INTO dropship.dropship_wallet_accounts
      (vendor_id, available_balance_cents, pending_balance_cents, currency, status, created_at, updated_at)
     VALUES ($1, 0, 0, $2, 'active', $3, $3)
     ON CONFLICT (vendor_id) DO NOTHING`,
    [input.vendorId, input.currency, input.now],
  );
  const result = await client.query<WalletAccountRow>(
    `SELECT id, vendor_id, available_balance_cents, pending_balance_cents,
            currency, status, created_at, updated_at
     FROM dropship.dropship_wallet_accounts
     WHERE vendor_id = $1
     LIMIT 1
     FOR UPDATE`,
    [input.vendorId],
  );
  const row = requiredRow(
    result.rows[0],
    "Dropship wallet account was not found for RMA adjustment.",
  );
  if (row.status !== "active") {
    throw new DropshipError(
      "DROPSHIP_WALLET_ACCOUNT_NOT_ACTIVE",
      "Dropship wallet account is not active.",
      { vendorId: input.vendorId, walletAccountId: row.id, status: row.status },
    );
  }
  if (row.currency !== input.currency) {
    throw new DropshipError(
      "DROPSHIP_WALLET_CURRENCY_MISMATCH",
      "Dropship wallet currency does not match the requested return adjustment currency.",
      {
        vendorId: input.vendorId,
        walletAccountId: row.id,
        walletCurrency: row.currency,
        currency: input.currency,
      },
    );
  }
  return {
    walletAccountId: row.id,
    vendorId: row.vendor_id,
    availableBalanceCents: readIntegerCents(row.available_balance_cents, "available balance", true),
    pendingBalanceCents: readIntegerCents(row.pending_balance_cents, "pending balance", true),
    currency: row.currency,
    status: row.status,
  };
}

async function updateWalletAccountBalance(
  client: PoolClient,
  input: {
    walletAccountId: number;
    vendorId: number;
    availableBalanceCents: number;
    pendingBalanceCents: number;
    updatedAt: Date;
  },
): Promise<{
  walletAccountId: number;
  vendorId: number;
  availableBalanceCents: number;
  pendingBalanceCents: number;
  currency: string;
  status: string;
}> {
  const result = await client.query<WalletAccountRow>(
    `UPDATE dropship.dropship_wallet_accounts
     SET available_balance_cents = $3,
         pending_balance_cents = $4,
         updated_at = $5
     WHERE id = $1
       AND vendor_id = $2
     RETURNING id, vendor_id, available_balance_cents, pending_balance_cents,
               currency, status, created_at, updated_at`,
    [
      input.walletAccountId,
      input.vendorId,
      input.availableBalanceCents,
      input.pendingBalanceCents,
      input.updatedAt,
    ],
  );
  const row = requiredRow(
    result.rows[0],
    "Dropship wallet account balance update returned no row.",
  );
  return {
    walletAccountId: row.id,
    vendorId: row.vendor_id,
    availableBalanceCents: readIntegerCents(row.available_balance_cents, "available balance", true),
    pendingBalanceCents: readIntegerCents(row.pending_balance_cents, "pending balance", true),
    currency: row.currency,
    status: row.status,
  };
}

async function insertWalletLedger(
  client: PoolClient,
  input: {
    walletAccountId: number;
    vendorId: number;
    type: DropshipWalletLedgerType;
    amountCents: number;
    availableBalanceAfterCents: number;
    pendingBalanceAfterCents: number;
    rewardsBalanceAfterCents?: number | null;
    referenceId: string;
    idempotencyKey: string;
    requestHash: string;
    metadata: Record<string, unknown>;
    createdAt: Date;
  },
): Promise<DropshipWalletLedgerRecord> {
  const row = await insertRmaSettlementLedgerWithClient(client, {
    walletAccountId: input.walletAccountId,
    vendorId: input.vendorId,
    type: input.type,
    amountCents: input.amountCents,
    availableBalanceAfterCents: input.availableBalanceAfterCents,
    pendingBalanceAfterCents: input.pendingBalanceAfterCents,
    rewardsBalanceAfterCents: input.rewardsBalanceAfterCents ?? null,
    referenceId: input.referenceId,
    idempotencyKey: input.idempotencyKey,
    metadata: {
      ...input.metadata,
      requestHash: input.requestHash,
    },
    createdAt: input.createdAt,
  });
  const ledger = mapWalletLedgerRow(
    requiredRow(
      row,
      "Dropship wallet return ledger insert returned no row.",
    ),
  );
  await recordReturnAuditEvent(client, {
    vendorId: input.vendorId,
    entityId: String(ledger.ledgerEntryId),
    eventType:
      input.type === "return_fee"
        ? "wallet_return_fee_recorded"
        : "wallet_return_credit_recorded",
    actor: { actorType: "system" },
    severity: "info",
    payload: {
      type: input.type,
      amountCents: input.amountCents,
      referenceId: input.referenceId,
      idempotencyKey: input.idempotencyKey,
    },
    createdAt: input.createdAt,
  });
  return ledger;
}

async function assertVendorExists(
  client: PoolClient,
  vendorId: number,
): Promise<void> {
  const result = await client.query(
    "SELECT 1 FROM dropship.dropship_vendors WHERE id = $1 LIMIT 1",
    [vendorId],
  );
  if (result.rowCount !== 1) {
    throw new DropshipError(
      "DROPSHIP_VENDOR_NOT_FOUND",
      "Dropship vendor was not found.",
      { vendorId },
    );
  }
}

async function assertStoreConnectionBelongsToVendor(
  client: PoolClient,
  vendorId: number,
  storeConnectionId: number | null,
): Promise<void> {
  if (!storeConnectionId) return;
  const result = await client.query(
    `SELECT 1
     FROM dropship.dropship_store_connections
     WHERE id = $1
       AND vendor_id = $2
     LIMIT 1`,
    [storeConnectionId, vendorId],
  );
  if (result.rowCount !== 1) {
    throw new DropshipError(
      "DROPSHIP_STORE_CONNECTION_NOT_FOUND",
      "Dropship store connection was not found for the vendor.",
      { vendorId, storeConnectionId },
    );
  }
}

const RETURN_QUANTITY_LOCK_NAMESPACE = 918413;
const POSTGRES_INTEGER_MAX = 2_147_483_647;

function normalizeDropshipLineIdentity(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.replace(/^gid:\/\/shopify\/LineItem\//i, "");
}

async function lockIntakeAndAssertEntitlementForCreate(
  client: PoolClient,
  input: {
    vendorId: number;
    intakeId: number | null;
    omsOrderId: number | null;
    items: CreateRepositoryInput["items"];
  },
): Promise<{ omsOrderId: number | null }> {
  if (!input.intakeId && !input.omsOrderId) {
    return { omsOrderId: null };
  }

  let preloadedOmsOrderId = input.omsOrderId;
  if (input.intakeId) {
    const peek = await client.query<{ oms_order_id: string | number | null }>(
      `SELECT oms_order_id
       FROM dropship.dropship_order_intake
       WHERE id = $1
         AND vendor_id = $2
       LIMIT 1`,
      [input.intakeId, input.vendorId],
    );
    if (peek.rowCount !== 1) {
      throw new DropshipError(
        "DROPSHIP_ORDER_INTAKE_NOT_FOUND",
        "Dropship order intake was not found for the vendor.",
        { vendorId: input.vendorId, intakeId: input.intakeId },
      );
    }
    const rawOms = peek.rows[0]?.oms_order_id;
    if (preloadedOmsOrderId === null && rawOms !== null && rawOms !== undefined) {
      preloadedOmsOrderId = safeInteger(rawOms, "oms_order_id");
    }
  }

  if (preloadedOmsOrderId !== null && preloadedOmsOrderId > 0) {
    if (preloadedOmsOrderId <= POSTGRES_INTEGER_MAX) {
      await client.query(
        `SELECT pg_advisory_xact_lock($1, $2)`,
        [RETURN_QUANTITY_LOCK_NAMESPACE, preloadedOmsOrderId],
      );
    } else {
      await client.query(
        `SELECT pg_advisory_xact_lock($1, hashtext($2::text))`,
        [RETURN_QUANTITY_LOCK_NAMESPACE, String(preloadedOmsOrderId)],
      );
    }
  }

  let lockedIntake: {
    id: number;
    omsOrderId: number | null;
    lines: DropshipRmaOrderReference["lines"];
  } | null = null;
  if (input.intakeId) {
    const locked = await client.query<{
      id: number;
      oms_order_id: string | number | null;
      normalized_payload: Record<string, unknown> | null;
    }>(
      `SELECT id, oms_order_id, normalized_payload
       FROM dropship.dropship_order_intake
       WHERE id = $1
         AND vendor_id = $2
       LIMIT 1
       FOR UPDATE`,
      [input.intakeId, input.vendorId],
    );
    const row = locked.rows[0];
    if (!row) {
      throw new DropshipError(
        "DROPSHIP_ORDER_INTAKE_NOT_FOUND",
        "Dropship order intake was not found for the vendor.",
        { vendorId: input.vendorId, intakeId: input.intakeId },
      );
    }
    lockedIntake = {
      id: row.id,
      omsOrderId: row.oms_order_id === null ? null : safeInteger(row.oms_order_id, "oms_order_id"),
      lines: mapRmaOrderReferenceLines(row.normalized_payload),
    };
  }

  const effectiveOmsOrderId = input.omsOrderId ?? lockedIntake?.omsOrderId ?? null;
  const orderItems = input.items.filter(
    (item) => item.source === "order" || item.source === "legacy",
  );
  if (orderItems.length === 0 || !lockedIntake) {
    return { omsOrderId: effectiveOmsOrderId };
  }

  const buckets = lockedIntake.lines.map((line) => ({
    lineIndex: line.lineIndex,
    externalLineId: normalizeDropshipLineIdentity(line.externalLineItemId),
    productVariantId: line.productVariantId,
    orderedQty: line.quantity,
    claimedQty: 0,
  }));

  const allocateExistingClaim = (claim: {
    quantity: number;
    orderLineIndex: number | null;
    externalLineId: string | null;
    productVariantId: number | null;
  }) => {
    let remaining = claim.quantity;
    if (remaining <= 0) return;
    if (
      claim.orderLineIndex !== null &&
      claim.orderLineIndex >= 0 &&
      claim.orderLineIndex < buckets.length
    ) {
      const target = buckets[claim.orderLineIndex];
      const consumed = Math.min(Math.max(target.orderedQty - target.claimedQty, 0), remaining);
      target.claimedQty += consumed;
      remaining -= consumed;
      if (remaining > 0) {
        target.claimedQty += remaining;
        return;
      }
    }
    const passes: Array<(bucket: (typeof buckets)[number]) => boolean> = [];
    if (claim.externalLineId !== null) {
      passes.push((bucket) => bucket.externalLineId === claim.externalLineId);
    }
    if (claim.productVariantId !== null) {
      passes.push((bucket) => bucket.productVariantId === claim.productVariantId);
    }
    passes.push(() => true);
    for (const matches of passes) {
      if (remaining <= 0) break;
      for (const bucket of buckets) {
        if (remaining <= 0) break;
        if (!matches(bucket)) continue;
        const available = Math.max(bucket.orderedQty - bucket.claimedQty, 0);
        if (available <= 0) continue;
        const consumed = Math.min(available, remaining);
        bucket.claimedQty += consumed;
        remaining -= consumed;
      }
    }
    if (remaining > 0 && buckets.length > 0) {
      const fallback =
        (claim.externalLineId !== null
          ? buckets.find((bucket) => bucket.externalLineId === claim.externalLineId)
          : undefined) ??
        (claim.productVariantId !== null
          ? buckets.find((bucket) => bucket.productVariantId === claim.productVariantId)
          : undefined) ??
        buckets[0];
      fallback.claimedQty += remaining;
    }
  };

  const existingLegacy = await client.query<{
    quantity: number;
    order_line_index: number | null;
    external_line_item_id: string | null;
    product_variant_id: number | null;
  }>(
    `SELECT ri.quantity, ri.order_line_index, ri.external_line_item_id, ri.product_variant_id
     FROM dropship.dropship_rma_items ri
     JOIN dropship.dropship_rmas r ON r.id = ri.rma_id
     WHERE (r.intake_id = $1 OR ($2::bigint IS NOT NULL AND r.oms_order_id = $2))
       AND (r.status NOT IN ('rejected', 'closed') OR r.credited_at IS NOT NULL)
       AND ri.status <> 'rejected'
       AND ri.source IN ('order', 'legacy')
       AND NOT EXISTS (
         SELECT 1
         FROM returns.return_cases rc
         WHERE rc.source_provider = 'dropship'
           AND rc.source_event_type = 'legacy_rma'
           AND rc.source_event_id = r.id::text
       )
     ORDER BY r.id ASC, ri.id ASC`,
    [lockedIntake.id, effectiveOmsOrderId],
  );
  for (const row of existingLegacy.rows) {
    allocateExistingClaim({
      quantity: safeInteger(row.quantity, "legacy_rma_item_quantity"),
      orderLineIndex: row.order_line_index === null ? null : Number(row.order_line_index),
      externalLineId: normalizeDropshipLineIdentity(row.external_line_item_id),
      productVariantId: nullablePositiveInteger(row.product_variant_id),
    });
  }

  if (effectiveOmsOrderId !== null) {
    const canonicalWmsClaims = await client.query<{
      claimed_quantity: string | number;
      external_line_item_id: string | null;
      product_variant_id: number | null;
    }>(
      `SELECT
         crcq.claimed_quantity,
         COALESCE(ol.external_line_item_id, oi.source_item_id) AS external_line_item_id,
         ol.product_variant_id
       FROM wms.orders wo
       JOIN wms.order_items oi ON oi.order_id = wo.id
       LEFT JOIN oms.oms_order_lines ol
         ON ol.id = oi.oms_order_line_id
        AND ol.order_id = $1
       JOIN returns.customer_return_claimed_quantities crcq
         ON crcq.wms_order_item_id = oi.id
       WHERE wo.oms_fulfillment_order_id = $1::text
         AND oi.requires_shipping <> 0
       ORDER BY wo.id ASC, oi.id ASC`,
      [effectiveOmsOrderId],
    );
    for (const row of canonicalWmsClaims.rows) {
      allocateExistingClaim({
        quantity: safeInteger(row.claimed_quantity, "canonical_claimed_quantity"),
        orderLineIndex: null,
        externalLineId: normalizeDropshipLineIdentity(row.external_line_item_id),
        productVariantId: nullablePositiveInteger(row.product_variant_id),
      });
    }

    const unlinkedCanonicalClaims = await client.query<{
      quantity: string | number;
      external_line_item_id: string | null;
      product_variant_id: number | null;
    }>(
      `SELECT rci.quantity, rci.external_line_item_id, ol.product_variant_id
       FROM returns.return_case_items rci
       JOIN returns.return_cases rc ON rc.id = rci.return_case_id
       LEFT JOIN oms.oms_order_lines ol
         ON ol.id = rci.oms_order_line_id
        AND ol.order_id = $1
       WHERE rc.oms_order_id = $1
         AND rc.case_status <> 'cancelled'
         AND rc.approval_status <> 'rejected'
         AND rci.wms_order_item_id IS NULL
       ORDER BY rc.id ASC, rci.id ASC`,
      [effectiveOmsOrderId],
    );
    for (const row of unlinkedCanonicalClaims.rows) {
      allocateExistingClaim({
        quantity: safeInteger(row.quantity, "unlinked_canonical_claimed_quantity"),
        orderLineIndex: null,
        externalLineId: normalizeDropshipLineIdentity(row.external_line_item_id),
        productVariantId: nullablePositiveInteger(row.product_variant_id),
      });
    }
  }

  for (const item of orderItems) {
    const extId = normalizeDropshipLineIdentity(item.externalLineItemId);
    const variantId = item.productVariantId ?? null;
    const matchedBucket =
      (item.orderLineIndex != null && item.orderLineIndex >= 0 && item.orderLineIndex < buckets.length
        ? buckets[item.orderLineIndex]
        : undefined) ??
      (extId !== null ? buckets.find((bucket) => bucket.externalLineId === extId) : undefined) ??
      (variantId !== null ? buckets.find((bucket) => bucket.productVariantId === variantId) : undefined);

    if (!matchedBucket) {
      throw new DropshipError(
        "DROPSHIP_RETURN_QUANTITY_EXCEEDED",
        "Requested return item could not be matched to a returnable source order line.",
        {
          intakeId: lockedIntake.id,
          omsOrderId: effectiveOmsOrderId,
          orderLineIndex: item.orderLineIndex ?? null,
          externalLineItemId: item.externalLineItemId ?? null,
          productVariantId: variantId,
        },
      );
    }

    const remaining = Math.max(matchedBucket.orderedQty - matchedBucket.claimedQty, 0);
    if (item.quantity > remaining) {
      throw new DropshipError(
        "DROPSHIP_RETURN_QUANTITY_EXCEEDED",
        "Requested return quantity exceeds remaining returnable quantity across dropship and canonical return cases.",
        {
          intakeId: lockedIntake.id,
          omsOrderId: effectiveOmsOrderId,
          lineIndex: matchedBucket.lineIndex,
          externalLineItemId: matchedBucket.externalLineId,
          productVariantId: matchedBucket.productVariantId,
          orderedQuantity: matchedBucket.orderedQty,
          alreadyClaimedQuantity: matchedBucket.claimedQty,
          requestedQuantity: item.quantity,
          remainingQuantity: remaining,
        },
      );
    }
    matchedBucket.claimedQty += item.quantity;
  }

  return { omsOrderId: effectiveOmsOrderId };
}

export async function assertNoCanonicalSettlementOvercreditForRma(
  client: PoolClient,
  input: {
    rmaId: number;
    intakeId: number | null;
    omsOrderId: number | null;
    rejectedRmaItemIds?: ReadonlySet<number>;
  },
): Promise<void> {
  let effectiveOmsOrderId = input.omsOrderId;
  let normalizedPayload: Record<string, unknown> | null = null;

  if (input.intakeId) {
    const intake = await client.query<{
      oms_order_id: string | number | null;
      normalized_payload: Record<string, unknown> | null;
    }>(
      `SELECT oms_order_id, normalized_payload
       FROM dropship.dropship_order_intake
       WHERE id = $1
       LIMIT 1`,
      [input.intakeId],
    );
    const row = intake.rows[0];
    if (row) {
      normalizedPayload = row.normalized_payload;
      if (effectiveOmsOrderId === null && row.oms_order_id !== null) {
        effectiveOmsOrderId = safeInteger(row.oms_order_id, "oms_order_id");
      }
    }
  } else if (effectiveOmsOrderId !== null) {
    const intake = await client.query<{
      normalized_payload: Record<string, unknown> | null;
    }>(
      `SELECT normalized_payload
       FROM dropship.dropship_order_intake
       WHERE oms_order_id = $1
       ORDER BY id ASC
       LIMIT 1`,
      [effectiveOmsOrderId],
    );
    normalizedPayload = intake.rows[0]?.normalized_payload ?? null;
  }

  if (effectiveOmsOrderId === null) return;

  if (effectiveOmsOrderId > 0) {
    if (effectiveOmsOrderId <= POSTGRES_INTEGER_MAX) {
      await client.query(
        `SELECT pg_advisory_xact_lock($1, $2)`,
        [RETURN_QUANTITY_LOCK_NAMESPACE, effectiveOmsOrderId],
      );
    } else {
      await client.query(
        `SELECT pg_advisory_xact_lock($1, hashtext($2::text))`,
        [RETURN_QUANTITY_LOCK_NAMESPACE, String(effectiveOmsOrderId)],
      );
    }
  }

  const canonicalSettled = await client.query<{ settled_qty: string | number }>(
    `SELECT COALESCE(SUM(rci.quantity), 0)::int AS settled_qty
     FROM returns.return_case_vendor_settlements rcvs
     JOIN returns.return_cases rc ON rc.id = rcvs.return_case_id
     JOIN returns.return_case_items rci ON rci.return_case_id = rc.id
     WHERE rc.oms_order_id = $1`,
    [effectiveOmsOrderId],
  );
  const canonicalSettledQty = safeInteger(canonicalSettled.rows[0]?.settled_qty ?? 0, "canonical_settled_qty");
  if (canonicalSettledQty === 0) return;

  const rmaItems = await client.query<{ id: number; quantity: number; source: string; status: string }>(
    `SELECT id, quantity, source, status
     FROM dropship.dropship_rma_items
     WHERE rma_id = $1`,
    [input.rmaId],
  );
  const thisRmaOrderQty = rmaItems.rows.reduce((sum, item) => {
    if (item.source !== "order" && item.source !== "legacy") return sum;
    if (item.status === "rejected" || input.rejectedRmaItemIds?.has(item.id)) return sum;
    return sum + safeInteger(item.quantity, "rma_item_quantity");
  }, 0);
  if (thisRmaOrderQty === 0) return;

  const otherLegacyCredited = await client.query<{ credited_qty: string | number }>(
    `SELECT COALESCE(SUM(ri.quantity), 0)::int AS credited_qty
     FROM dropship.dropship_rma_items ri
     JOIN dropship.dropship_rmas r ON r.id = ri.rma_id
     LEFT JOIN dropship.dropship_order_intake doi ON doi.id = r.intake_id
     WHERE r.id <> $1
       AND (r.oms_order_id = $2 OR doi.oms_order_id = $2)
       AND r.credited_at IS NOT NULL
       AND ri.status <> 'rejected'
       AND ri.source IN ('order', 'legacy')
       AND NOT EXISTS (
         SELECT 1
         FROM returns.return_cases rc
         WHERE rc.source_provider = 'dropship'
           AND rc.source_event_type = 'legacy_rma'
           AND rc.source_event_id = r.id::text
       )`,
    [input.rmaId, effectiveOmsOrderId],
  );
  const otherCreditedQty = safeInteger(otherLegacyCredited.rows[0]?.credited_qty ?? 0, "other_credited_qty");
  const orderedLines = mapRmaOrderReferenceLines(normalizedPayload);
  const totalOrderedQty = orderedLines.reduce((sum, line) => sum + line.quantity, 0);

  if (totalOrderedQty === 0 || canonicalSettledQty + otherCreditedQty + thisRmaOrderQty > totalOrderedQty) {
    throw new DropshipError(
      "DROPSHIP_RETURN_CANONICAL_SETTLEMENT_CONFLICT",
      "A canonical return case vendor settlement has already credited overlapping units for this order.",
      {
        rmaId: input.rmaId,
        omsOrderId: effectiveOmsOrderId,
        canonicalSettledQuantity: canonicalSettledQty,
        otherLegacyCreditedQuantity: otherCreditedQty,
        requestedCreditQuantity: thisRmaOrderQty,
        orderedQuantity: totalOrderedQty,
      },
    );
  }
}

export async function assertNoOrderDebitOvercreditForRma(
  client: PoolClient,
  input: {
    rmaId: number;
    intakeId: number | null;
    omsOrderId: number | null;
    requestedCreditCents: number;
    requestedShippingCreditCents: number;
  },
): Promise<void> {
  if (input.intakeId === null || input.requestedCreditCents <= 0) {
    return;
  }
  const hasEconomicsTable = await client.query<{ rel: string | null }>(
    `SELECT to_regclass('dropship.dropship_order_economics_snapshots')::text AS rel`,
  );
  if (!hasEconomicsTable.rows[0]?.rel) {
    return;
  }

  await client.query(
    `SELECT id FROM dropship.dropship_order_intake WHERE id = $1 FOR UPDATE`,
    [input.intakeId],
  );

  const econ = await client.query<{
    wholesale_subtotal_cents: string | number;
    shipping_cents: string | number;
  }>(
    `SELECT wholesale_subtotal_cents, shipping_cents
     FROM dropship.dropship_order_economics_snapshots
     WHERE intake_id = $1
     LIMIT 1`,
    [input.intakeId],
  );
  const econRow = econ.rows[0];
  if (!econRow) {
    return;
  }
  const wholesaleSubtotalCents = readIntegerCents(
    econRow.wholesale_subtotal_cents,
    "wholesale_subtotal_cents",
    true,
  );
  const shippingCents = readIntegerCents(
    econRow.shipping_cents,
    "shipping_cents",
    true,
  );
  const maxOrderCreditCents = wholesaleSubtotalCents + shippingCents;

  const priorRmaCredits = await client.query<{
    total_credit_cents: string | number;
    total_shipping_credit_cents: string | number;
  }>(
    `SELECT
       COALESCE(SUM(ins.credit_cents), 0)::bigint AS total_credit_cents,
       COALESCE(SUM(
         CASE
           WHEN (ins.fee_breakdown->>'originalShippingCreditCents') ~ '^[0-9]+$'
             THEN (ins.fee_breakdown->>'originalShippingCreditCents')::bigint
           ELSE 0
         END
       ), 0)::bigint AS total_shipping_credit_cents
     FROM dropship.dropship_rma_inspections ins
     JOIN dropship.dropship_rmas r ON r.id = ins.rma_id
     WHERE r.intake_id = $1
       AND r.id <> $2
       AND ins.outcome = 'approved'`,
    [input.intakeId, input.rmaId],
  );

  const priorNoInspection = await client.query<{ total_credit_cents: string | number }>(
    `SELECT COALESCE(SUM(wl.amount_cents), 0)::bigint AS total_credit_cents
     FROM dropship.dropship_wallet_ledger wl
     JOIN dropship.dropship_rmas r ON wl.reference_id = (r.id::text || ':no-inspection-credit')
     WHERE wl.reference_type = 'dropship_rma_no_inspection'
       AND wl.status = 'settled'
       AND r.intake_id = $1
       AND r.id <> $2`,
    [input.intakeId, input.rmaId],
  );

  let canonicalCreditsCents = 0;
  if (input.omsOrderId !== null) {
    const hasCanonicalTable = await client.query<{ rel: string | null }>(
      `SELECT to_regclass('returns.return_case_vendor_settlements')::text AS rel`,
    );
    if (hasCanonicalTable.rows[0]?.rel) {
      const canonical = await client.query<{ total_credit_cents: string | number }>(
        `SELECT COALESCE(SUM(rcvs.gross_credit_cents), 0)::bigint AS total_credit_cents
         FROM returns.return_case_vendor_settlements rcvs
         JOIN returns.return_cases rc ON rc.id = rcvs.return_case_id
         WHERE rc.oms_order_id = $1`,
        [input.omsOrderId],
      );
      canonicalCreditsCents = readIntegerCents(
        canonical.rows[0]?.total_credit_cents ?? 0,
        "canonical_credits_cents",
        true,
      );
    }
  }

  const alreadyCreditedTotalCents =
    readIntegerCents(priorRmaCredits.rows[0]?.total_credit_cents ?? 0, "prior_rma_credits", true) +
    readIntegerCents(priorNoInspection.rows[0]?.total_credit_cents ?? 0, "prior_no_inspection_credits", true) +
    canonicalCreditsCents;
  const alreadyCreditedShippingCents = readIntegerCents(
    priorRmaCredits.rows[0]?.total_shipping_credit_cents ?? 0,
    "prior_shipping_credits",
    true,
  );

  if (
    alreadyCreditedTotalCents + input.requestedCreditCents > maxOrderCreditCents ||
    alreadyCreditedShippingCents + input.requestedShippingCreditCents > shippingCents
  ) {
    throw new DropshipError(
      "DROPSHIP_RETURN_CREDIT_EXCEEDS_ORDER_DEBIT",
      "Cumulative return credits exceed the original wholesale and shipping debited for this order.",
      {
        rmaId: input.rmaId,
        intakeId: input.intakeId,
        maxOrderCreditCents,
        maxShippingCreditCents: shippingCents,
        alreadyCreditedTotalCents,
        alreadyCreditedShippingCents,
        requestedCreditCents: input.requestedCreditCents,
        requestedShippingCreditCents: input.requestedShippingCreditCents,
      },
    );
  }
}

async function planReverseWaterfallReturnCredit(
  client: PoolClient,
  input: {
    vendorId: number;
    intakeId: number | null;
    rmaId: number;
    creditCents: number;
  },
): Promise<{
  cashCents: number;
  rewardsCents: number;
  rewardsSpentLedgerEntryId: number | null;
}> {
  if (input.intakeId === null || input.creditCents <= 0) {
    return { cashCents: input.creditCents, rewardsCents: 0, rewardsSpentLedgerEntryId: null };
  }

  const orderDebits = await client.query<{
    id: number;
    type: string;
    amount_cents: string | number;
  }>(
    `SELECT id, type, amount_cents
     FROM dropship.dropship_wallet_ledger
     WHERE vendor_id = $1
       AND status = 'settled'
       AND reference_id = $2
       AND (
         (reference_type = 'order_intake' AND type = 'order_debit')
         OR (reference_type = 'order_intake_rewards' AND type = 'rewards_spent')
       )
     ORDER BY id ASC`,
    [input.vendorId, String(input.intakeId)],
  );

  let originalCashPaidCents = 0;
  let originalRewardsSpentCents = 0;
  let rewardsSpentLedgerEntryId: number | null = null;
  for (const row of orderDebits.rows) {
    const absAmount = Math.abs(readIntegerCents(row.amount_cents, "order_debit_amount", true));
    if (row.type === "order_debit") {
      originalCashPaidCents += absAmount;
    } else if (row.type === "rewards_spent") {
      originalRewardsSpentCents += absAmount;
      rewardsSpentLedgerEntryId = row.id;
    }
  }

  if (originalRewardsSpentCents <= 0 || rewardsSpentLedgerEntryId === null) {
    return { cashCents: input.creditCents, rewardsCents: 0, rewardsSpentLedgerEntryId: null };
  }

  const priorReturnRows = await client.query<{
    type: string;
    amount_cents: string | number;
  }>(
    `SELECT wl.type, wl.amount_cents
     FROM dropship.dropship_wallet_ledger wl
     LEFT JOIN dropship.dropship_rmas r
       ON wl.reference_type IN ('dropship_rma', 'dropship_rma_no_inspection')
      AND split_part(wl.reference_id, ':', 1) = r.id::text
     WHERE wl.vendor_id = $1
       AND wl.status = 'settled'
       AND wl.type IN ('return_credit', 'insurance_pool_credit', 'refund_credit', 'rewards_reinstated')
       AND (
         r.intake_id = $2
         OR wl.metadata->>'intakeId' = $3
       )`,
    [input.vendorId, input.intakeId, String(input.intakeId)],
  );

  let priorCashCreditedCents = 0;
  let priorRewardsReinstatedCents = 0;
  for (const row of priorReturnRows.rows) {
    const amount = readIntegerCents(row.amount_cents, "prior_return_amount", true);
    if (amount <= 0) continue;
    if (row.type === "rewards_reinstated") {
      priorRewardsReinstatedCents += amount;
    } else {
      priorCashCreditedCents += amount;
    }
  }

  const remainingCashEntitlementCents = Math.max(originalCashPaidCents - priorCashCreditedCents, 0);
  const remainingRewardsEntitlementCents = Math.max(
    originalRewardsSpentCents - priorRewardsReinstatedCents,
    0,
  );
  const initialCashCents = Math.min(input.creditCents, remainingCashEntitlementCents);
  const rewardsCents = Math.min(
    input.creditCents - initialCashCents,
    remainingRewardsEntitlementCents,
  );
  const residualCents = input.creditCents - initialCashCents - rewardsCents;
  return {
    cashCents: initialCashCents + residualCents,
    rewardsCents,
    rewardsSpentLedgerEntryId: rewardsCents > 0 ? rewardsSpentLedgerEntryId : null,
  };
}

async function recordReturnAuditEvent(
  client: PoolClient,
  input: {
    vendorId: number;
    entityId: string;
    eventType: string;
    actor: { actorType: "vendor" | "admin" | "system"; actorId?: string };
    severity: "info" | "warning" | "error";
    payload: Record<string, unknown>;
    createdAt: Date;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO dropship.dropship_audit_events
      (vendor_id, entity_type, entity_id, event_type,
       actor_type, actor_id, severity, payload, created_at)
     VALUES ($1, 'dropship_rma', $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [
      input.vendorId,
      input.entityId,
      input.eventType,
      input.actor.actorType,
      input.actor.actorId ?? null,
      input.severity,
      JSON.stringify(input.payload),
      input.createdAt,
    ],
  );
}

async function claimReturnPolicyCommand(
  client: PoolClient,
  commandType: string,
  input: DropshipReturnPolicyCommandContext,
): Promise<{
  commandId: number;
  entityId: string | null;
  idempotentReplay: boolean;
}> {
  const inserted = await client.query<{ id: number }>(
    `INSERT INTO dropship.dropship_admin_config_commands
      (command_type, idempotency_key, request_hash, entity_type,
       actor_type, actor_id, created_at)
     VALUES ($1, $2, $3, $1, $4, $5, $6)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [
      commandType,
      input.idempotencyKey,
      input.requestHash,
      input.actor.actorType,
      input.actor.actorId ?? null,
      input.now,
    ],
  );
  const insertedId = inserted.rows[0]?.id;
  if (insertedId) {
    return { commandId: insertedId, entityId: null, idempotentReplay: false };
  }

  const existing = await client.query<ReturnPolicyCommandRow>(
    `SELECT id, command_type, request_hash, entity_id
     FROM dropship.dropship_admin_config_commands
     WHERE idempotency_key = $1
     FOR UPDATE`,
    [input.idempotencyKey],
  );
  const row = requiredRow(
    existing.rows[0],
    "Dropship return policy idempotency row was not found after conflict.",
  );
  if (
    row.command_type !== commandType ||
    row.request_hash !== input.requestHash
  ) {
    throw new DropshipError(
      "DROPSHIP_RETURN_POLICY_IDEMPOTENCY_CONFLICT",
      "Dropship return policy idempotency key was reused with a different request.",
      {
        commandType,
        idempotencyKey: input.idempotencyKey,
      },
    );
  }
  if (!row.entity_id) {
    throw new DropshipError(
      "DROPSHIP_RETURN_POLICY_COMMAND_INCOMPLETE",
      "Dropship return policy command replay is incomplete.",
      {
        commandType,
        idempotencyKey: input.idempotencyKey,
      },
    );
  }
  return { commandId: row.id, entityId: row.entity_id, idempotentReplay: true };
}

async function completeReturnPolicyCommand(
  client: PoolClient,
  commandId: number,
  policyId: number,
  now: Date,
): Promise<void> {
  await client.query(
    `UPDATE dropship.dropship_admin_config_commands
     SET entity_type = 'dropship_return_policy_config',
         entity_id = $2,
         completed_at = $3
     WHERE id = $1`,
    [commandId, String(policyId), now],
  );
}

async function loadReturnPolicyByIdWithClient(
  client: PoolClient,
  policyId: number,
): Promise<DropshipReturnPolicyRecord> {
  const result = await client.query<ReturnPolicyRow>(
    `SELECT id, name, return_window_days, is_active, effective_from, effective_to, created_at
     FROM dropship.dropship_return_policy_config
     WHERE id = $1
     LIMIT 1`,
    [policyId],
  );
  return mapReturnPolicyRow(
    requiredRow(result.rows[0], "Dropship return policy was not found."),
  );
}

async function recordReturnPolicyAuditEvent(
  client: PoolClient,
  input: CreateReturnPolicyRepositoryInput,
  policy: DropshipReturnPolicyRecord,
): Promise<void> {
  await client.query(
    `INSERT INTO dropship.dropship_audit_events
      (entity_type, entity_id, event_type, actor_type, actor_id,
       severity, payload, created_at)
     VALUES ('dropship_return_policy_config', $1, 'return_policy_created', $2, $3, 'info', $4::jsonb, $5)`,
    [
      String(policy.policyId),
      input.actor.actorType,
      input.actor.actorId ?? null,
      JSON.stringify({
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        returnWindowDays: policy.returnWindowDays,
        effectiveFrom: policy.effectiveFrom.toISOString(),
        effectiveTo: policy.effectiveTo?.toISOString() ?? null,
      }),
      input.now,
    ],
  );
}

function assertInspectionReplay(
  inspection: DropshipRmaInspectionRecord,
  idempotencyKey: string,
  requestHash: string,
): void {
  if (
    inspection.idempotencyKey !== idempotencyKey ||
    inspection.requestHash !== requestHash
  ) {
    throw new DropshipError(
      "DROPSHIP_RMA_ALREADY_INSPECTED",
      "Dropship RMA already has a finalized inspection.",
      {
        rmaId: inspection.rmaId,
        rmaInspectionId: inspection.rmaInspectionId,
      },
    );
  }
}

function assertStatusUpdateReplay(
  statusUpdate: RmaStatusUpdateRow,
  input: UpdateStatusRepositoryInput,
): void {
  if (
    statusUpdate.request_hash !== input.requestHash ||
    statusUpdate.rma_id !== input.rmaId
  ) {
    throw new DropshipError(
      "DROPSHIP_RMA_STATUS_IDEMPOTENCY_CONFLICT",
      "Dropship RMA status idempotency key was reused with a different request.",
      {
        rmaId: input.rmaId,
        statusUpdateId: statusUpdate.id,
        requestHashMatches: statusUpdate.request_hash === input.requestHash,
      },
    );
  }
}

function assertRequestHash(
  actual: string | null,
  expected: string,
  code: string,
): void {
  if (actual !== expected) {
    throw new DropshipError(
      code,
      "Dropship return idempotency key was reused with a different request.",
      { requestHashMatches: false },
    );
  }
}

function mapRmaOrderReferenceRow(
  row: RmaOrderReferenceRow,
): DropshipRmaOrderReference {
  return {
    intakeId: row.id,
    storeConnectionId: row.store_connection_id,
    status: row.status,
    omsOrderId:
      row.oms_order_id === null
        ? null
        : safeInteger(row.oms_order_id, "oms_order_id"),
    acceptedAt: row.accepted_at,
    currency: mapRmaOrderReferenceCurrency(row.normalized_payload),
    lines: mapRmaOrderReferenceLines(row.normalized_payload),
  };
}

function mapReturnPolicyRow(row: ReturnPolicyRow): DropshipReturnPolicyRecord {
  return {
    policyId: row.id,
    name: row.name,
    returnWindowDays: row.return_window_days,
    isActive: row.is_active,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    createdAt: row.created_at,
  };
}

function mapRmaOrderReferenceLines(
  payload: Record<string, unknown> | null,
): DropshipRmaOrderReference["lines"] {
  const lines = Array.isArray(payload?.lines) ? payload.lines : [];
  return lines.map((line, index) => {
    const candidate =
      line && typeof line === "object" ? (line as Record<string, unknown>) : {};
    const quantity = nullablePositiveInteger(candidate.quantity) ?? 0;
    const unitRetailPriceCents = nullableNonnegativeInteger(
      candidate.unitRetailPriceCents,
    );
    return {
      lineIndex: index,
      externalLineItemId:
        typeof candidate.externalLineItemId === "string"
          ? candidate.externalLineItemId
          : null,
      productVariantId: nullablePositiveInteger(candidate.productVariantId),
      sku: typeof candidate.sku === "string" ? candidate.sku : null,
      title: typeof candidate.title === "string" ? candidate.title : null,
      quantity,
      unitRetailPriceCents,
      lineRetailTotalCents:
        unitRetailPriceCents === null
          ? null
          : safeIntegerProduct(unitRetailPriceCents, quantity),
    };
  });
}

function mapRmaOrderReferenceCurrency(
  payload: Record<string, unknown> | null,
): string | null {
  const totals = payload?.totals;
  if (!totals || typeof totals !== "object") return null;
  const currency = (totals as Record<string, unknown>).currency;
  if (typeof currency !== "string") return null;
  const normalized = currency.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

/**
 * Extract the per-line wholesale credit basis from the economics snapshot's
 * pricing_snapshot jsonb (written at order acceptance; version 1 shape).
 */
function mapEconomicsWholesaleLines(
  payload: Record<string, unknown> | null,
): DropshipRmaOrderEconomics["lines"] {
  const wholesale = payload?.wholesale;
  const lines =
    wholesale && typeof wholesale === "object"
      ? (wholesale as Record<string, unknown>).lines
      : null;
  if (!Array.isArray(lines)) return [];
  return lines.map((line) => {
    const candidate =
      line && typeof line === "object" ? (line as Record<string, unknown>) : {};
    return {
      productVariantId: nullablePositiveInteger(candidate.productVariantId),
      quantity: nullablePositiveInteger(candidate.quantity) ?? 0,
      wholesaleUnitCostCents:
        nullableNonnegativeInteger(candidate.wholesaleUnitCostCents) ?? 0,
    };
  });
}

function mapRmaListRow(row: RmaListRow): DropshipRmaListItem {
  return {
    rmaId: row.id,
    rmaNumber: row.rma_number,
    vendorId: row.vendor_id,
    vendorName: row.vendor_name,
    vendorEmail: row.vendor_email,
    storeConnectionId: row.store_connection_id,
    platform: row.platform,
    intakeId: row.intake_id,
    omsOrderId: row.oms_order_id === null ? null : Number(row.oms_order_id),
    status: row.status,
    reasonCode: row.reason_code,
    faultCategory: row.fault_category,
    returnWindowDays: row.return_window_days,
    returnTrackingNumber: row.return_tracking_number,
    requestedAt: row.requested_at,
    receivedAt: row.received_at,
    inspectedAt: row.inspected_at,
    creditedAt: row.credited_at,
    updatedAt: row.updated_at,
    itemCount: Number(row.item_count),
    totalQuantity: Number(row.total_quantity),
  };
}

function mapRmaItemRow(row: RmaItemRow): DropshipRmaItemRecord {
  return {
    rmaItemId: row.id,
    rmaId: row.rma_id,
    productVariantId: row.product_variant_id,
    source: row.source,
    orderLineIndex: row.order_line_index,
    externalLineItemId: row.external_line_item_id,
    manualDescription: row.manual_description,
    exceptionReason: row.exception_reason,
    quantity: row.quantity,
    status: row.status,
    requestedCreditCents:
      row.requested_credit_cents === null
        ? null
        : readIntegerCents(row.requested_credit_cents, "requested credit", true),
    finalCreditCents:
      row.final_credit_cents === null ? null : readIntegerCents(row.final_credit_cents, "final credit", true),
    feeCents: row.fee_cents === null ? null : readIntegerCents(row.fee_cents, "fee", true),
    createdAt: row.created_at,
  };
}

function mapRmaInspectionRow(
  row: RmaInspectionRow,
): DropshipRmaInspectionRecord {
  return {
    rmaInspectionId: row.id,
    rmaId: row.rma_id,
    outcome: row.outcome,
    faultCategory: row.fault_category,
    notes: row.notes,
    photos: row.photos ?? [],
    creditCents: readIntegerCents(row.credit_cents, "credit", true),
    feeCents: readIntegerCents(row.fee_cents, "fee", true),
    feeBreakdown: row.fee_breakdown ?? {},
    inspectedBy: row.inspected_by,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    createdAt: row.created_at,
  };
}

function mapWalletLedgerRow(row: WalletLedgerRow): DropshipWalletLedgerRecord {
  return {
    ledgerEntryId: row.id,
    walletAccountId: row.wallet_account_id,
    vendorId: row.vendor_id,
    type: row.type,
    status: row.status,
    amountCents: readIntegerCents(row.amount_cents, "amount", true),
    currency: row.currency,
    availableBalanceAfterCents:
      row.available_balance_after_cents === null
        ? null
        : readIntegerCents(row.available_balance_after_cents, "available balance after", true),
    pendingBalanceAfterCents:
      row.pending_balance_after_cents === null
        ? null
        : readIntegerCents(row.pending_balance_after_cents, "pending balance after", true),
    rewardsBalanceAfterCents:
      row.rewards_balance_after_cents === null || row.rewards_balance_after_cents === undefined
        ? null
        : readIntegerCents(row.rewards_balance_after_cents, "rewards balance after", true),
    referenceType: row.reference_type,
    referenceId: row.reference_id,
    idempotencyKey: row.idempotency_key,
    fundingMethodId: row.funding_method_id,
    externalTransactionId: row.external_transaction_id,
    metadata: row.metadata ?? {},
    createdAt: row.created_at,
    settledAt: row.settled_at,
  };
}

function buildWalletReturnIdempotencyKey(
  idempotencyKey: string,
  suffix: "credit" | "fee" | "rewards",
): string {
  const hash = createHash("sha256")
    .update(`${idempotencyKey}:${suffix}`)
    .digest("hex")
    .slice(0, 48);
  return `rma_${suffix}_${hash}`;
}

function requiredRow<T>(row: T | null | undefined, message: string): T {
  if (!row) {
    throw new Error(message);
  }
  return row;
}

function parseEntityId(value: string | null, entityType: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new DropshipError(
      "DROPSHIP_RETURN_POLICY_COMMAND_INCOMPLETE",
      "Dropship return policy replay entity id is invalid.",
      { entityType, entityId: value },
    );
  }
  return parsed;
}

function nullablePositiveInteger(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function nullableNonnegativeInteger(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function safeIntegerProduct(left: number, right: number): number | null {
  const product = left * right;
  return Number.isSafeInteger(product) ? product : null;
}

function safeInteger(value: string | number, field: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new DropshipError(
      "DROPSHIP_RETURN_INVALID_NUMERIC_VALUE",
      "Dropship return numeric value is unsafe.",
      {
        field,
        value,
      },
    );
  }
  return parsed;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original failure.
  }
}

/**
 * Closes open, uncredited test RMAs (`requested`, `in_transit`, `received`,
 * `inspecting`) during an explicit `QA Test Mode` reset, recording status
 * updates and audit events without posting payouts or deleting RMA history.
 */
export async function closeOpenTestRmasForQaResetWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    reason: string;
    actorId?: string | null;
    idempotencyKey: string;
    now: Date;
  },
): Promise<{ closedCount: number }> {
  const candidates = await client.query<{
    id: number;
    vendor_id: number;
    status: string;
    policy_version_id: number | null;
  }>(
    `SELECT id, vendor_id, status, policy_version_id
     FROM dropship.dropship_rmas
     WHERE vendor_id = $1
       AND status IN ('requested', 'in_transit', 'received', 'inspecting')
       AND credited_at IS NULL
     ORDER BY id ASC
     FOR UPDATE`,
    [input.vendorId],
  );

  let closedCount = 0;
  const notes = `Closed by QA test account reset: ${input.reason}`;
  for (const rma of candidates.rows) {
    const stepKey = `qa-reset-rma-close:${input.idempotencyKey}:${rma.id}`.slice(0, 200);
    const updated = await client.query(
      `UPDATE dropship.dropship_rmas
       SET status = 'closed',
           updated_at = $2
       WHERE id = $1
         AND credited_at IS NULL`,
      [rma.id, input.now],
    );
    if (updated.rowCount !== 1) continue;

    await client.query(
      `INSERT INTO dropship.dropship_rma_status_updates
        (rma_id, vendor_id, previous_status, status, notes, actor_type, actor_id,
         policy_version_id, idempotency_key, request_hash, created_at)
       VALUES ($1, $2, $3, 'closed', $4, 'admin', $5, $6, $7, $8, $9)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        rma.id,
        rma.vendor_id,
        rma.status,
        notes,
        input.actorId ?? null,
        rma.policy_version_id,
        stepKey,
        createHash("sha256").update(stepKey).digest("hex"),
        input.now,
      ],
    );

    await recordReturnAuditEvent(client, {
      vendorId: rma.vendor_id,
      entityId: String(rma.id),
      eventType: "rma_closed_by_qa_test_reset",
      actor: { actorType: "admin", actorId: input.actorId ?? undefined },
      severity: "warning",
      payload: {
        previousStatus: rma.status,
        status: "closed",
        notes,
      },
      createdAt: input.now,
    });
    closedCount += 1;
  }

  return { closedCount };
}
