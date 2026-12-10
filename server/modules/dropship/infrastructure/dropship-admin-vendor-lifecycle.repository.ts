import { createHash } from "crypto";
import type { Pool, PoolClient } from "pg";
import { readIntegerCents } from "../../../../shared/money-read";
import type {
  DropshipListingHoldState,
  DropshipVendorStandingReason,
  DropshipVendorStatus,
} from "../../../../shared/schema/dropship.schema";
import { pool as defaultPool } from "../../../db";
import type {
  AdminResetTestVendorInput,
  AdminVendorLifecycleMutationInput,
  DropshipAdminVendorLifecycleMutationResult,
  DropshipAdminVendorLifecycleRepository,
  DropshipAdminVendorListResult,
  DropshipAdminVendorSummaryItem,
  ListDropshipAdminVendorsInput,
} from "../application/dropship-admin-vendor-lifecycle-service";
import type { DropshipEntitlementStatus } from "../domain/auth";
import { DropshipError } from "../domain/errors";
import { resolveDropshipVendorProvisioningStatus } from "../domain/vendor-provisioning";

interface VendorSummaryRow {
  vendor_id: number;
  member_id: string;
  business_name: string | null;
  contact_name: string | null;
  email: string | null;
  status: DropshipVendorStatus;
  standing_reason: DropshipVendorStandingReason | null;
  paused_at: Date | null;
  entitlement_status: string;
  listing_hold_state: DropshipListingHoldState;
  connected_store_count: string | number;
  total_store_count: string | number;
  active_listing_count: string | number;
  selected_variant_count: string | number;
  in_flight_order_count: string | number;
  open_rma_count: string | number;
  available_balance_cents: string | number | null;
  pending_balance_cents: string | number | null;
  rewards_balance_cents: string | number | null;
  auto_reload_enabled: boolean | null;
  created_at: Date;
  updated_at: Date;
  total_count?: string | number;
}

interface VendorCountRow {
  total: string | number;
  active: string | number;
  onboarding: string | number;
  paused: string | number;
  lapsed: string | number;
  suspended: string | number;
  closed: string | number;
}

const VENDOR_SUMMARY_SELECT_SQL = `
  SELECT
    v.id AS vendor_id,
    v.member_id,
    v.business_name,
    v.contact_name,
    v.email,
    v.status,
    v.standing_reason,
    v.paused_at,
    v.entitlement_status,
    v.listing_hold_state,
    COALESCE(stores.connected_count, 0) AS connected_store_count,
    COALESCE(stores.total_count, 0) AS total_store_count,
    COALESCE(listings.active_count, 0) AS active_listing_count,
    COALESCE(picks.selected_count, 0) AS selected_variant_count,
    COALESCE(orders.in_flight_count, 0) AS in_flight_order_count,
    COALESCE(rmas.open_count, 0) AS open_rma_count,
    wa.available_balance_cents,
    wa.pending_balance_cents,
    wa.rewards_balance_cents,
    COALESCE(ars.enabled, false) AS auto_reload_enabled,
    v.created_at,
    v.updated_at
  FROM dropship.dropship_vendors v
  LEFT JOIN LATERAL (
    SELECT
      COUNT(*) FILTER (WHERE sc.status IN ('connected', 'needs_reauth', 'refresh_failed', 'grace_period', 'paused')) AS connected_count,
      COUNT(*) AS total_count
    FROM dropship.dropship_store_connections sc
    WHERE sc.vendor_id = v.id
  ) stores ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS active_count
    FROM dropship.dropship_vendor_listings vl
    WHERE vl.vendor_id = v.id
      AND vl.status IN ('active', 'queued', 'pushing', 'paused', 'drift_detected')
  ) listings ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS selected_count
    FROM dropship.dropship_vendor_selected_variants vsv
    WHERE vsv.vendor_id = v.id
  ) picks ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS in_flight_count
    FROM dropship.dropship_order_intake oi
    LEFT JOIN oms.oms_orders o ON o.id = oi.oms_order_id
    WHERE oi.vendor_id = v.id
      AND (
        oi.status IN ('received', 'processing', 'retrying', 'payment_hold', 'exception')
        OR (
          oi.status = 'accepted'
          AND COALESCE(o.status, '') NOT IN ('shipped', 'delivered', 'cancelled')
          AND NOT EXISTS (
            SELECT 1
            FROM wms.orders wo
            JOIN wms.outbound_shipments os ON os.order_id = wo.id
            WHERE oi.oms_order_id IS NOT NULL
              AND wo.source = 'oms'
              AND wo.oms_fulfillment_order_id = oi.oms_order_id::text
              AND os.status::text = 'shipped'
          )
        )
      )
  ) orders ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS open_count
    FROM dropship.dropship_rmas r
    WHERE r.vendor_id = v.id
      AND r.status IN ('requested', 'in_transit', 'received', 'inspecting')
  ) rmas ON true
  LEFT JOIN dropship.dropship_wallet_accounts wa ON wa.vendor_id = v.id
  LEFT JOIN dropship.dropship_auto_reload_settings ars ON ars.vendor_id = v.id
`;

export class PgDropshipAdminVendorLifecycleRepository implements DropshipAdminVendorLifecycleRepository {
  constructor(private readonly dbPool: Pool = defaultPool) {}

  async listVendors(input: ListDropshipAdminVendorsInput): Promise<DropshipAdminVendorListResult> {
    const params: unknown[] = [];
    const where: string[] = [];

    if (input.status !== "all") {
      params.push(input.status);
      where.push(`v.status = $${params.length}`);
    }

    if (input.search) {
      params.push(`%${input.search}%`);
      const p = `$${params.length}`;
      where.push(`(
        v.member_id ILIKE ${p}
        OR COALESCE(v.business_name, '') ILIKE ${p}
        OR COALESCE(v.contact_name, '') ILIKE ${p}
        OR COALESCE(v.email, '') ILIKE ${p}
        OR v.id::text = $${params.length + 1}
      )`);
      params.push(input.search.trim());
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const offset = (input.page - 1) * input.limit;

    const [rowsResult, countsResult] = await Promise.all([
      this.dbPool.query<VendorSummaryRow>(
        `WITH summary AS (${VENDOR_SUMMARY_SELECT_SQL} ${whereSql})
         SELECT *, COUNT(*) OVER() AS total_count
         FROM summary
         ORDER BY updated_at DESC, vendor_id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, input.limit, offset],
      ),
      this.dbPool.query<VendorCountRow>(
        `SELECT
           COUNT(*) AS total,
           COUNT(*) FILTER (WHERE status = 'active') AS active,
           COUNT(*) FILTER (WHERE status = 'onboarding') AS onboarding,
           COUNT(*) FILTER (WHERE status = 'paused') AS paused,
           COUNT(*) FILTER (WHERE status = 'lapsed') AS lapsed,
           COUNT(*) FILTER (WHERE status = 'suspended') AS suspended,
           COUNT(*) FILTER (WHERE status = 'closed') AS closed
         FROM dropship.dropship_vendors`,
      ),
    ]);

    const countRow = countsResult.rows[0];
    return {
      items: rowsResult.rows.map(mapVendorSummaryRow),
      total: rowsResult.rows[0] ? Number(rowsResult.rows[0].total_count ?? 0) : 0,
      page: input.page,
      limit: input.limit,
      counts: {
        total: Number(countRow?.total ?? 0),
        active: Number(countRow?.active ?? 0),
        onboarding: Number(countRow?.onboarding ?? 0),
        paused: Number(countRow?.paused ?? 0),
        lapsed: Number(countRow?.lapsed ?? 0),
        suspended: Number(countRow?.suspended ?? 0),
        closed: Number(countRow?.closed ?? 0),
      },
    };
  }

  async pauseVendor(
    input: AdminVendorLifecycleMutationInput & { now: Date },
  ): Promise<DropshipAdminVendorLifecycleMutationResult> {
    return this.executeIdempotentCommand({
      action: "pause",
      vendorId: input.vendorId,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
      requestPayload: { action: "pause", vendorId: input.vendorId, reason: input.reason },
      now: input.now,
      mutate: async (client, before) => {
        if (before.status === "closed" || before.status === "suspended") {
          throw new DropshipError(
            "DROPSHIP_VENDOR_PAUSE_INVALID_STATE",
            `Cannot place a ${before.status} account on operator pause.`,
            { vendorId: input.vendorId, currentStatus: before.status, retryable: false },
          );
        }

        await client.query(
          `UPDATE dropship.dropship_vendors
           SET status = 'paused',
               standing_reason = 'operator',
               paused_at = COALESCE(paused_at, $2),
               listing_hold_state = 'held',
               listing_hold_reconciled_at = $2,
               listing_hold_detail = $3,
               standing_revision = standing_revision + 1,
               updated_at = $2
           WHERE id = $1`,
          [input.vendorId, input.now, `Operator pause: ${input.reason}`],
        );

        await recordLifecycleAudit(client, {
          vendorId: input.vendorId,
          eventType: "vendor_paused",
          actor: input.actor,
          severity: "warning",
          payload: {
            reason: input.reason,
            standingReason: "operator",
            previousStatus: before.status,
            previousStandingReason: before.standingReason,
          },
          now: input.now,
        });

        return `Partner #${input.vendorId} placed on operator pause; live eBay quantities held at 0.`;
      },
    });
  }

  async resumeVendor(
    input: AdminVendorLifecycleMutationInput & { now: Date },
  ): Promise<DropshipAdminVendorLifecycleMutationResult> {
    return this.executeIdempotentCommand({
      action: "resume",
      vendorId: input.vendorId,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
      requestPayload: { action: "resume", vendorId: input.vendorId, reason: input.reason },
      now: input.now,
      mutate: async (client, before) => {
        if (before.status === "closed") {
          throw new DropshipError(
            "DROPSHIP_VENDOR_CLOSED_IMMUTABLE",
            "Closed vendor accounts cannot be resumed.",
            { vendorId: input.vendorId, retryable: false },
          );
        }

        const nextStatus = resolveDropshipVendorProvisioningStatus({
          currentStatus: "active",
          entitlementStatus: normalizeEntitlementStatus(before.entitlementStatus),
        });
        const holdState: DropshipListingHoldState = nextStatus === "active" ? "released" : "held";

        await client.query(
          `UPDATE dropship.dropship_vendors
           SET status = $3,
               standing_reason = NULL,
               paused_at = NULL,
               listing_hold_state = $4,
               listing_hold_reconciled_at = $2,
               listing_hold_detail = NULL,
               standing_revision = standing_revision + 1,
               updated_at = $2
           WHERE id = $1`,
          [input.vendorId, input.now, nextStatus, holdState],
        );

        await client.query(
          `UPDATE dropship.dropship_auth_identities
           SET status = 'active',
               updated_at = $2
           WHERE member_id = $1
             AND status <> 'active'`,
          [before.memberId, input.now],
        );

        await recordLifecycleAudit(client, {
          vendorId: input.vendorId,
          eventType: "vendor_resumed",
          actor: input.actor,
          severity: "info",
          payload: {
            reason: input.reason,
            previousStatus: before.status,
            previousStandingReason: before.standingReason,
            resumedStatus: nextStatus,
          },
          now: input.now,
        });

        return `Partner #${input.vendorId} resumed with status '${nextStatus}'.`;
      },
    });
  }

  async suspendVendor(
    input: AdminVendorLifecycleMutationInput & { now: Date },
  ): Promise<DropshipAdminVendorLifecycleMutationResult> {
    return this.executeIdempotentCommand({
      action: "suspend",
      vendorId: input.vendorId,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
      requestPayload: { action: "suspend", vendorId: input.vendorId, reason: input.reason },
      now: input.now,
      mutate: async (client, before) => {
        if (before.status === "closed") {
          throw new DropshipError(
            "DROPSHIP_VENDOR_CLOSED_IMMUTABLE",
            "Account is already permanently closed.",
            { vendorId: input.vendorId, retryable: false },
          );
        }

        await client.query(
          `UPDATE dropship.dropship_vendors
           SET status = 'suspended',
               standing_reason = NULL,
               paused_at = NULL,
               listing_hold_state = 'held',
               listing_hold_reconciled_at = $2,
               listing_hold_detail = $3,
               standing_revision = standing_revision + 1,
               updated_at = $2
           WHERE id = $1`,
          [input.vendorId, input.now, `Suspended: ${input.reason}`],
        );

        await revokeVendorStoresAndSessions(client, {
          vendorId: input.vendorId,
          memberId: before.memberId,
          disconnectReason: `Account suspended: ${input.reason}`,
          disableAuthIdentity: true,
          archiveFundingMethods: false,
          now: input.now,
        });

        await recordLifecycleAudit(client, {
          vendorId: input.vendorId,
          eventType: "vendor_suspended",
          actor: input.actor,
          severity: "error",
          payload: {
            reason: input.reason,
            previousStatus: before.status,
            revokedStoreTokens: true,
            disabledAutoReload: true,
          },
          now: input.now,
        });

        return `Partner #${input.vendorId} suspended; store OAuth tokens revoked, autopay disabled, and portal access locked.`;
      },
    });
  }

  async closeVendor(
    input: AdminVendorLifecycleMutationInput & { now: Date },
  ): Promise<DropshipAdminVendorLifecycleMutationResult> {
    return this.executeIdempotentCommand({
      action: "close",
      vendorId: input.vendorId,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
      requestPayload: { action: "close", vendorId: input.vendorId, reason: input.reason },
      now: input.now,
      mutate: async (client, before) => {
        const blockers: string[] = [];
        if (before.inFlightOrderCount > 0) {
          blockers.push(`${before.inFlightOrderCount} in-flight order(s) must complete or cancel first`);
        }
        if (before.openRmaCount > 0) {
          blockers.push(`${before.openRmaCount} open RMA return(s) must settle first`);
        }
        if (before.refundableCashBalanceCents > 0 || before.pendingBalanceCents > 0) {
          blockers.push(
            `wallet still holds $${(before.refundableCashBalanceCents / 100).toFixed(2)} cash / $${(before.pendingBalanceCents / 100).toFixed(2)} pending funds that must settle or refund first`,
          );
        }
        if (blockers.length > 0) {
          throw new DropshipError(
            "DROPSHIP_VENDOR_CLOSE_BLOCKED",
            `Cannot permanently close account yet: ${blockers.join("; ")}.`,
            {
              vendorId: input.vendorId,
              inFlightOrderCount: before.inFlightOrderCount,
              openRmaCount: before.openRmaCount,
              refundableCashBalanceCents: before.refundableCashBalanceCents,
              pendingBalanceCents: before.pendingBalanceCents,
              retryable: false,
            },
          );
        }

        await client.query(
          `UPDATE dropship.dropship_vendors
           SET status = 'closed',
               standing_reason = NULL,
               paused_at = NULL,
               listing_hold_state = 'held',
               listing_hold_reconciled_at = $2,
               listing_hold_detail = $3,
               standing_revision = standing_revision + 1,
               updated_at = $2
           WHERE id = $1`,
          [input.vendorId, input.now, `Closed: ${input.reason}`],
        );

        await revokeVendorStoresAndSessions(client, {
          vendorId: input.vendorId,
          memberId: before.memberId,
          disconnectReason: `Account closed: ${input.reason}`,
          disableAuthIdentity: true,
          archiveFundingMethods: true,
          now: input.now,
        });

        await client.query(
          `DELETE FROM dropship.dropship_passkey_credentials
           WHERE member_id = $1`,
          [before.memberId],
        );

        await recordLifecycleAudit(client, {
          vendorId: input.vendorId,
          eventType: "vendor_closed",
          actor: input.actor,
          severity: "warning",
          payload: {
            reason: input.reason,
            previousStatus: before.status,
            preservedFinancialLedgers: true,
          },
          now: input.now,
        });

        return `Partner #${input.vendorId} permanently closed; credentials purged and financial/audit history archived.`;
      },
    });
  }

  async resetTestVendor(
    input: AdminResetTestVendorInput & { now: Date },
  ): Promise<DropshipAdminVendorLifecycleMutationResult> {
    return this.executeIdempotentCommand({
      action: "reset_test",
      vendorId: input.vendorId,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
      requestPayload: {
        action: "reset_test",
        vendorId: input.vendorId,
        confirmation: input.confirmation,
        reason: input.reason,
      },
      now: input.now,
      mutate: async (client, before, requestHash) => {
        if (before.inFlightOrderCount > 0) {
          throw new DropshipError(
            "DROPSHIP_VENDOR_TEST_RESET_ACTIVE_ORDERS_BLOCKED",
            `Cannot reset test vendor while ${before.inFlightOrderCount} in-flight order(s) are still unshipped or processing.`,
            { vendorId: input.vendorId, inFlightOrderCount: before.inFlightOrderCount, retryable: false },
          );
        }

        // 1. Close out any open listing-end requests cleanly before clearing picks/listings.
        await client.query(
          `UPDATE dropship.dropship_listing_end_requests
           SET state = 'superseded',
               next_attempt_at = NULL,
               decided_at = COALESCE(decided_at, $2),
               ended_at = NULL,
               updated_at = $2,
               version = version + 1
           WHERE vendor_id = $1
             AND state IN ('pending', 'ending', 'failed')`,
          [input.vendorId, input.now],
        );

        // 2. Clear catalog selections, variant overrides, category arrival marks, and per-size policy/shelf leftovers.
        await client.query(`DELETE FROM dropship.dropship_vendor_selected_variants WHERE vendor_id = $1`, [input.vendorId]);
        await client.query(`DELETE FROM dropship.dropship_vendor_variant_overrides WHERE vendor_id = $1`, [input.vendorId]);
        await client.query(`DELETE FROM dropship.dropship_vendor_category_notice_marks WHERE vendor_id = $1`, [input.vendorId]);
        await client.query(`DELETE FROM dropship.dropship_ebay_listing_policy_overrides WHERE vendor_id = $1`, [input.vendorId]);
        await client.query(`DELETE FROM dropship.dropship_ebay_store_category_assignments WHERE vendor_id = $1`, [input.vendorId]);

        // 2b. Reset coherence-guarded Step 2 price, product, and category listing settings via new immutable revisions
        //     (triggers forbid DELETE on these tables; dropship_product_category_seen is append-only history and left intact).
        await resetVendorListingSettingsViaRevisions(client, {
          vendorId: input.vendorId,
          actor: input.actor,
          requestHash,
          now: input.now,
        });

        // 3. Remove unpushed draft/failed listing rows; mark pushed test rows ended at qty 0.
        await client.query(
          `DELETE FROM dropship.dropship_vendor_listings
           WHERE vendor_id = $1
             AND external_listing_id IS NULL
             AND external_offer_id IS NULL`,
          [input.vendorId],
        );
        await client.query(
          `UPDATE dropship.dropship_vendor_listings
           SET status = 'ended',
               pushed_quantity = 0,
               updated_at = $2
           WHERE vendor_id = $1
             AND status <> 'ended'`,
          [input.vendorId, input.now],
        );

        // 4. Disconnect stores (preserving registered external_account_id so re-connecting the same test eBay store reuses the row cleanly),
        //    purge OAuth tokens, store listing configs, setup checks, and blockers.
        await client.query(
          `DELETE FROM dropship.dropship_store_connection_tokens
           WHERE store_connection_id IN (SELECT id FROM dropship.dropship_store_connections WHERE vendor_id = $1)`,
          [input.vendorId],
        );
        await client.query(
          `DELETE FROM dropship.dropship_store_listing_configs
           WHERE store_connection_id IN (SELECT id FROM dropship.dropship_store_connections WHERE vendor_id = $1)`,
          [input.vendorId],
        );
        await client.query(`DELETE FROM dropship.dropship_store_setup_checks WHERE vendor_id = $1`, [input.vendorId]);
        await client.query(`DELETE FROM dropship.dropship_setup_blockers WHERE vendor_id = $1`, [input.vendorId]);
        await client.query(
          `UPDATE dropship.dropship_store_connections
           SET status = 'disconnected',
               setup_status = 'pending',
               access_token_ref = NULL,
               refresh_token_ref = NULL,
               token_expires_at = NULL,
               disconnect_reason = $2,
               disconnected_at = $3,
               grace_ends_at = NULL,
               config = '{}'::jsonb,
               updated_at = $3
           WHERE vendor_id = $1`,
          [input.vendorId, `Internal test reset: ${input.reason}`, input.now],
        );

        // 5. Reset wallet autopay & archive saved funding methods (leaving append-only wallet_ledger intact).
        await client.query(
          `UPDATE dropship.dropship_auto_reload_settings
           SET enabled = false,
               funding_method_id = NULL,
               minimum_balance_cents = 0,
               top_up_amount_cents = NULL,
               updated_at = $2
           WHERE vendor_id = $1`,
          [input.vendorId, input.now],
        );
        await client.query(
          `UPDATE dropship.dropship_funding_methods
           SET status = 'archived',
               is_default = false,
               updated_at = $2
           WHERE vendor_id = $1
             AND status <> 'archived'`,
          [input.vendorId, input.now],
        );

        // 6. Reset auth passkeys, password, challenges, and active browser sessions so Step 4 SSO & Passkey run fresh.
        await client.query(`DELETE FROM dropship.dropship_passkey_credentials WHERE member_id = $1`, [before.memberId]);
        await client.query(`DELETE FROM dropship.dropship_sensitive_action_challenges WHERE member_id = $1`, [before.memberId]);
        await client.query(
          `UPDATE dropship.dropship_auth_identities
           SET password_hash = NULL,
               password_hash_algorithm = NULL,
               password_updated_at = NULL,
               passkey_enrolled_at = NULL,
               status = 'active',
               updated_at = $2
           WHERE member_id = $1`,
          [before.memberId, input.now],
        );
        await clearDropshipMemberSessions(client, before.memberId);

        // 7. Reset vendor standing back to fresh onboarding.
        await client.query(
          `UPDATE dropship.dropship_vendors
           SET status = 'onboarding',
               entitlement_status = 'unknown',
               entitlement_checked_at = NULL,
               current_subscription_id = NULL,
               current_plan_id = NULL,
               standing_reason = NULL,
               paused_at = NULL,
               membership_grace_ends_at = NULL,
               listing_hold_state = 'released',
               listing_hold_reconciled_at = $2,
               listing_hold_detail = NULL,
               standing_revision = standing_revision + 1,
               updated_at = $2
           WHERE id = $1`,
          [input.vendorId, input.now],
        );

        await recordLifecycleAudit(client, {
          vendorId: input.vendorId,
          eventType: "vendor_test_account_reset",
          actor: input.actor,
          severity: "warning",
          payload: {
            reason: input.reason,
            previousStatus: before.status,
            resetToStatus: "onboarding",
            preservedImmutableLedgers: true,
          },
          now: input.now,
        });

        return `Test partner #${input.vendorId} reset to clean onboarding (0 picks, disconnected store, autopay & passkeys cleared; financial ledgers preserved).`;
      },
    });
  }

  private async executeIdempotentCommand(input: {
    action: DropshipAdminVendorLifecycleMutationResult["action"];
    vendorId: number;
    idempotencyKey: string;
    actor: AdminVendorLifecycleMutationInput["actor"];
    requestPayload: Record<string, unknown>;
    now: Date;
    mutate: (
      client: PoolClient,
      before: DropshipAdminVendorSummaryItem,
      requestHash: string,
    ) => Promise<string>;
  }): Promise<DropshipAdminVendorLifecycleMutationResult> {
    const requestHash = createHash("sha256")
      .update(JSON.stringify(input.requestPayload))
      .digest("hex");
    const commandType = `vendor_lifecycle_${input.action}`;

    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");

      const existingCmd = await client.query<{
        request_hash: string;
      }>(
        `SELECT request_hash
         FROM dropship.dropship_admin_config_commands
         WHERE idempotency_key = $1
         FOR UPDATE`,
        [input.idempotencyKey],
      );

      if (existingCmd.rows[0]) {
        if (existingCmd.rows[0].request_hash !== requestHash) {
          throw new DropshipError(
            "DROPSHIP_IDEMPOTENCY_CONFLICT",
            "Idempotency key was already used for a different vendor lifecycle request.",
            { idempotencyKey: input.idempotencyKey, retryable: false },
          );
        }
        const currentVendor = await loadVendorSummaryForUpdate(client, input.vendorId);
        await client.query("COMMIT");
        return {
          vendor: currentVendor,
          idempotentReplay: true,
          action: input.action,
          summary: `Replayed ${input.action} on partner #${input.vendorId} (current status: '${currentVendor.status}').`,
        };
      }

      const before = await loadVendorSummaryForUpdate(client, input.vendorId);
      const summary = await input.mutate(client, before, requestHash);
      const after = await loadVendorSummaryById(client, input.vendorId);

      await client.query(
        `INSERT INTO dropship.dropship_admin_config_commands
           (command_type, idempotency_key, request_hash, entity_type, entity_id, actor_type, actor_id, created_at, completed_at)
         VALUES ($1, $2, $3, 'dropship_vendor', $4, $5, $6, $7, $7)`,
        [
          commandType,
          input.idempotencyKey,
          requestHash,
          String(input.vendorId),
          input.actor.actorType,
          input.actor.actorId ?? null,
          input.now,
        ],
      );

      await client.query("COMMIT");
      return {
        vendor: after,
        idempotentReplay: false,
        action: input.action,
        summary,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

async function loadVendorSummaryForUpdate(
  client: PoolClient,
  vendorId: number,
): Promise<DropshipAdminVendorSummaryItem> {
  const locked = await client.query<{ id: number }>(
    `SELECT id FROM dropship.dropship_vendors WHERE id = $1 FOR UPDATE`,
    [vendorId],
  );
  if (!locked.rows[0]) {
    throw new DropshipError(
      "DROPSHIP_VENDOR_NOT_FOUND",
      `Dropship partner #${vendorId} was not found.`,
      { vendorId, retryable: false },
    );
  }
  return loadVendorSummaryById(client, vendorId);
}

async function loadVendorSummaryById(
  client: PoolClient,
  vendorId: number,
): Promise<DropshipAdminVendorSummaryItem> {
  const result = await client.query<VendorSummaryRow>(
    `${VENDOR_SUMMARY_SELECT_SQL} WHERE v.id = $1 LIMIT 1`,
    [vendorId],
  );
  const row = result.rows[0];
  if (!row) {
    throw new DropshipError(
      "DROPSHIP_VENDOR_NOT_FOUND",
      `Dropship partner #${vendorId} was not found.`,
      { vendorId, retryable: false },
    );
  }
  return mapVendorSummaryRow(row);
}

async function revokeVendorStoresAndSessions(
  client: PoolClient,
  input: {
    vendorId: number;
    memberId: string;
    disconnectReason: string;
    disableAuthIdentity: boolean;
    archiveFundingMethods: boolean;
    now: Date;
  },
): Promise<void> {
  await client.query(
    `DELETE FROM dropship.dropship_store_connection_tokens
     WHERE store_connection_id IN (SELECT id FROM dropship.dropship_store_connections WHERE vendor_id = $1)`,
    [input.vendorId],
  );
  await client.query(
    `UPDATE dropship.dropship_store_connections
     SET status = 'disconnected',
         access_token_ref = NULL,
         refresh_token_ref = NULL,
         token_expires_at = NULL,
         disconnect_reason = $2,
         disconnected_at = COALESCE(disconnected_at, $3),
         grace_ends_at = NULL,
         updated_at = $3
     WHERE vendor_id = $1
       AND status <> 'disconnected'`,
    [input.vendorId, input.disconnectReason, input.now],
  );
  await client.query(
    `UPDATE dropship.dropship_auto_reload_settings
     SET enabled = false,
         updated_at = $2
     WHERE vendor_id = $1
       AND enabled = true`,
    [input.vendorId, input.now],
  );
  if (input.archiveFundingMethods) {
    await client.query(
      `UPDATE dropship.dropship_funding_methods
       SET status = 'archived',
           is_default = false,
           updated_at = $2
       WHERE vendor_id = $1
         AND status <> 'archived'`,
      [input.vendorId, input.now],
    );
  }
  if (input.disableAuthIdentity) {
    await client.query(
      `UPDATE dropship.dropship_auth_identities
       SET status = 'disabled',
           updated_at = $2
       WHERE member_id = $1`,
      [input.memberId, input.now],
    );
  }
  await clearDropshipMemberSessions(client, input.memberId);
}

async function clearDropshipMemberSessions(client: PoolClient, memberId: string): Promise<void> {
  for (const tableName of ["public.user_sessions", "public.session"]) {
    const reg = await client.query<{ oid: string | null }>(
      `SELECT to_regclass($1)::text AS oid`,
      [tableName],
    );
    if (reg.rows[0]?.oid) {
      await client.query(
        `DELETE FROM ${tableName}
         WHERE (sess #>> '{dropship,memberId}') = $1`,
        [memberId],
      );
    }
  }
}

async function recordLifecycleAudit(
  client: PoolClient,
  input: {
    vendorId: number;
    eventType: string;
    actor: AdminVendorLifecycleMutationInput["actor"];
    severity: "info" | "warning" | "error";
    payload: Record<string, unknown>;
    now: Date;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO dropship.dropship_audit_events
       (vendor_id, entity_type, entity_id, event_type, actor_type, actor_id, severity, payload, created_at)
     VALUES ($1, 'dropship_vendor', $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [
      input.vendorId,
      String(input.vendorId),
      input.eventType,
      input.actor.actorType,
      input.actor.actorId ?? null,
      input.severity,
      JSON.stringify(input.payload),
      input.now,
    ],
  );
}

function mapVendorSummaryRow(row: VendorSummaryRow): DropshipAdminVendorSummaryItem {
  const availableBalanceCents = readIntegerCents(row.available_balance_cents ?? 0, "available_balance_cents", true);
  const pendingBalanceCents = readIntegerCents(row.pending_balance_cents ?? 0, "pending_balance_cents", true);
  const rewardsBalanceCents = readIntegerCents(row.rewards_balance_cents ?? 0, "rewards_balance_cents", true);
  const refundableCashBalanceCents = Math.max(0, availableBalanceCents - rewardsBalanceCents);

  return {
    vendorId: row.vendor_id,
    memberId: row.member_id,
    businessName: row.business_name,
    contactName: row.contact_name,
    email: row.email,
    status: row.status,
    standingReason: row.standing_reason,
    pausedAt: row.paused_at,
    entitlementStatus: row.entitlement_status,
    listingHoldState: row.listing_hold_state,
    connectedStoreCount: Number(row.connected_store_count ?? 0),
    totalStoreCount: Number(row.total_store_count ?? 0),
    activeListingCount: Number(row.active_listing_count ?? 0),
    selectedVariantCount: Number(row.selected_variant_count ?? 0),
    inFlightOrderCount: Number(row.in_flight_order_count ?? 0),
    openRmaCount: Number(row.open_rma_count ?? 0),
    availableBalanceCents,
    pendingBalanceCents,
    rewardsBalanceCents,
    refundableCashBalanceCents,
    autoReloadEnabled: row.auto_reload_enabled === true,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeEntitlementStatus(value: string): DropshipEntitlementStatus {
  if (
    value === "active"
    || value === "grace"
    || value === "lapsed"
    || value === "suspended"
    || value === "not_entitled"
  ) {
    return value;
  }
  return "not_entitled";
}

async function resetVendorListingSettingsViaRevisions(
  client: PoolClient,
  input: {
    vendorId: number;
    actor: AdminVendorLifecycleMutationInput["actor"];
    requestHash: string;
    now: Date;
  },
): Promise<void> {
  const actorId = input.actor.actorId?.trim() || "system-admin";
  const hashPrefix = input.requestHash.slice(0, 24);

  // 1. Reset per-size listing price overrides back to rule-derived pricing.
  const priceRows = await client.query<{
    store_connection_id: number;
    product_variant_id: number;
    revision_id: number;
  }>(
    `SELECT store_connection_id, product_variant_id, revision_id
     FROM dropship.dropship_listing_price_settings
     WHERE vendor_id = $1
       AND (override_price_cents IS NOT NULL OR pricing_mode IS DISTINCT FROM 'rules')
     FOR UPDATE`,
    [input.vendorId],
  );

  for (const row of priceRows.rows) {
    const revKey = `qa-reset:${hashPrefix}:price:${row.store_connection_id}:${row.product_variant_id}`;
    const inserted = await client.query<{ id: number }>(
      `INSERT INTO dropship.dropship_listing_price_revisions
         (vendor_id, store_connection_id, product_variant_id, previous_revision_id,
          override_price_cents, pricing_mode, idempotency_key, request_hash, actor_id, created_at)
       VALUES ($1, $2, $3, $4, NULL, 'rules', $5, $6, $7, $8)
       RETURNING id`,
      [
        input.vendorId,
        row.store_connection_id,
        row.product_variant_id,
        row.revision_id,
        revKey,
        input.requestHash,
        actorId,
        input.now,
      ],
    );
    const newRevId = inserted.rows[0]?.id;
    if (newRevId) {
      await client.query(
        `UPDATE dropship.dropship_listing_price_settings
         SET revision_id = $1,
             override_price_cents = NULL,
             pricing_mode = 'rules',
             updated_at = $2
         WHERE store_connection_id = $3
           AND product_variant_id = $4`,
        [newRevId, input.now, row.store_connection_id, row.product_variant_id],
      );
    }
  }

  // 2. Reset per-product listing settings back to all-NULL (inherit category/store defaults).
  const productRows = await client.query<{
    store_connection_id: number;
    product_id: number;
    revision_id: number;
  }>(
    `SELECT s.store_connection_id, s.product_id, s.revision_id
     FROM dropship.dropship_product_listing_settings s
     JOIN dropship.dropship_product_listing_setting_revisions r ON r.id = s.revision_id
     WHERE s.vendor_id = $1
       AND num_nonnulls(
         r.price_basis, r.ebay_category_id, r.shelf_mode,
         r.fulfillment_policy_id, r.return_policy_id, r.payment_policy_id,
         r.text_above_mode, r.text_below_mode, r.body_text
       ) > 0
     FOR UPDATE OF s`,
    [input.vendorId],
  );

  for (const row of productRows.rows) {
    const revKey = `qa-reset:${hashPrefix}:prod:${row.store_connection_id}:${row.product_id}`;
    const inserted = await client.query<{ id: number }>(
      `INSERT INTO dropship.dropship_product_listing_setting_revisions
         (vendor_id, store_connection_id, product_id, previous_revision_id,
          idempotency_key, request_hash, actor_type, actor_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        input.vendorId,
        row.store_connection_id,
        row.product_id,
        row.revision_id,
        revKey,
        input.requestHash,
        input.actor.actorType,
        actorId,
        input.now,
      ],
    );
    const newRevId = inserted.rows[0]?.id;
    if (newRevId) {
      await client.query(
        `UPDATE dropship.dropship_product_listing_settings
         SET revision_id = $1
         WHERE store_connection_id = $2
           AND product_id = $3`,
        [newRevId, row.store_connection_id, row.product_id],
      );
    }
  }

  // 3. Reset per-category listing settings back to all-NULL (inherit store defaults).
  const categoryRows = await client.query<{
    store_connection_id: number;
    category_id: number;
    revision_id: number;
    category_name: string;
  }>(
    `SELECT s.store_connection_id,
            s.category_id,
            s.revision_id,
            COALESCE(pc.name, r.category_name) AS category_name
     FROM dropship.dropship_category_listing_settings s
     JOIN dropship.dropship_category_listing_setting_revisions r ON r.id = s.revision_id
     LEFT JOIN catalog.product_categories pc ON pc.id = s.category_id
     WHERE s.vendor_id = $1
       AND num_nonnulls(
         r.price_basis, r.ebay_category_id, r.shelf_mode,
         r.fulfillment_policy_id, r.return_policy_id, r.payment_policy_id,
         r.text_above_mode, r.text_below_mode
       ) > 0
     FOR UPDATE OF s`,
    [input.vendorId],
  );

  for (const row of categoryRows.rows) {
    const revKey = `qa-reset:${hashPrefix}:cat:${row.store_connection_id}:${row.category_id}`;
    const inserted = await client.query<{ id: number }>(
      `INSERT INTO dropship.dropship_category_listing_setting_revisions
         (vendor_id, store_connection_id, category_id, category_name, previous_revision_id,
          idempotency_key, request_hash, actor_type, actor_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        input.vendorId,
        row.store_connection_id,
        row.category_id,
        row.category_name,
        row.revision_id,
        revKey,
        input.requestHash,
        input.actor.actorType,
        actorId,
        input.now,
      ],
    );
    const newRevId = inserted.rows[0]?.id;
    if (newRevId) {
      await client.query(
        `UPDATE dropship.dropship_category_listing_settings
         SET revision_id = $1
         WHERE store_connection_id = $2
           AND category_id = $3`,
        [newRevId, row.store_connection_id, row.category_id],
      );
    }
  }
}
