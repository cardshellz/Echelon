import { createHash } from "crypto";
import type { Pool, PoolClient } from "pg";
import { readIntegerCents } from "../../../../shared/money-read";
import type {
  DropshipListingHoldState,
  DropshipVendorStandingReason,
  DropshipVendorStatus,
} from "../../../../shared/schema/dropship.schema";
import { pool as defaultPool } from "../../../db";
import {
  DROPSHIP_POST_SHIPMENT_SETTLEMENT_HOLD_DAYS,
  type AdminCloseVendorInput,
  type AdminPreviewVendorWalletSettlementInput,
  type AdminResetTestVendorInput,
  type AdminSetQaTestModeInput,
  type AdminSettleVendorWalletInput,
  type AdminTopupStripeShortfallInput,
  type AdminVendorLifecycleMutationInput,
  type DropshipAdminVendorLifecycleMutationResult,
  type DropshipAdminVendorLifecycleRepository,
  type DropshipAdminVendorListResult,
  type DropshipAdminVendorSummaryItem,
  type DropshipAdminWalletSettlementPreviewResult,
  type ListDropshipAdminVendorsInput,
} from "../application/dropship-admin-vendor-lifecycle-service";
import type { DropshipEntitlementStatus } from "../domain/auth";
import { DropshipError } from "../domain/errors";
import { resolveDropshipVendorProvisioningStatus } from "../domain/vendor-provisioning";
import type { DropshipMarketplaceCancelStop } from "../application/dropship-ports";
import { getDropshipMarketplaceCancelStop } from "./dropship-fulfillment-sync.registry";
import {
  finalizeStoppedAcceptedIntakeForQaResetWithClient,
  listAcceptedUnshippedIntakesForQaReset,
  type QaResetAcceptedOrderCandidate,
} from "./dropship-marketplace-order-cancel.repository";
import {
  cancelNeverChargedTestIntakesForQaResetWithClient,
  rejectVendorPaymentHoldsOnSuspensionWithClient,
} from "./dropship-payment-hold-expiration.repository";
import { closeOpenTestRmasForQaResetWithClient } from "./dropship-return.repository";
import {
  StripeDropshipFundingProvider,
  type DropshipAdminStripeTopupResult,
} from "./dropship-stripe-funding.provider";
import {
  forfeitRemainingWalletRewardsWithClient,
  planVendorWalletClosureSettlementWithClient,
  settleVendorWalletForClosureWithClient,
  type GetStripeUsdBalanceForSettlementFn,
  type InspectStripePaymentIntentForSettlementFn,
} from "./dropship-wallet.repository";

const DAY_MS = 24 * 60 * 60 * 1000;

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
  is_qa_test_account: boolean | null;
  connected_store_count: string | number;
  total_store_count: string | number;
  active_listing_count: string | number;
  selected_variant_count: string | number;
  in_flight_order_count: string | number;
  unfunded_hold_order_count: string | number;
  open_rma_count: string | number;
  last_shipped_at: Date | string | null;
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
    CASE
      WHEN LOWER(COALESCE(v.metadata->>'isQaTestAccount', 'false')) IN ('true', '1') THEN true
      ELSE false
    END AS is_qa_test_account,
    COALESCE(stores.connected_count, 0) AS connected_store_count,
    COALESCE(stores.total_count, 0) AS total_store_count,
    COALESCE(listings.active_count, 0) AS active_listing_count,
    COALESCE(picks.selected_count, 0) AS selected_variant_count,
    COALESCE(orders.in_flight_count, 0) AS in_flight_order_count,
    COALESCE(orders.unfunded_hold_count, 0) AS unfunded_hold_order_count,
    COALESCE(rmas.open_count, 0) AS open_rma_count,
    orders.last_shipped_at,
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
    SELECT
      COUNT(*) FILTER (
        WHERE oi.status IN ('received', 'processing', 'retrying', 'payment_hold', 'exception')
           OR (
             oi.status = 'accepted'
             AND COALESCE(oi.cancellation_status, '') <> 'marketplace_cancel_stopped'
             AND COALESCE(o.status, '') NOT IN ('shipped', 'delivered', 'cancelled')
             AND COALESCE(ship.has_wms_shipped, false) = false
           )
      ) AS in_flight_count,
      COUNT(*) FILTER (WHERE oi.status = 'payment_hold') AS unfunded_hold_count,
      MAX(
        CASE
          WHEN oi.status = 'accepted'
            AND (
              COALESCE(o.status, '') IN ('shipped', 'delivered')
              OR COALESCE(ship.has_wms_shipped, false) = true
            )
          THEN COALESCE(ship.latest_wms_shipped_at, o.shipped_at, o.updated_at)
          ELSE NULL
        END
      ) AS last_shipped_at
    FROM dropship.dropship_order_intake oi
    LEFT JOIN oms.oms_orders o ON o.id = oi.oms_order_id
    LEFT JOIN LATERAL (
      SELECT
        bool_or(true) AS has_wms_shipped,
        MAX(os.shipped_at) AS latest_wms_shipped_at
      FROM wms.orders wo
      JOIN wms.outbound_shipments os ON os.order_id = wo.id
      WHERE oi.oms_order_id IS NOT NULL
        AND wo.source = 'oms'
        AND wo.oms_fulfillment_order_id = oi.oms_order_id::text
        AND os.status::text = 'shipped'
    ) ship ON true
    WHERE oi.vendor_id = v.id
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

export type RefundStripePaymentIntentFn = (input: {
  paymentIntentId: string;
  amountCents: number;
  vendorId: number;
  reason: string;
  idempotencyKey: string;
}) => Promise<{ refundId: string; amountCents: number; status: string | null }>;

export type CreateStripeTopupFn = (input: {
  amountCents: number;
  vendorId: number;
  reason: string;
  idempotencyKey: string;
}) => Promise<DropshipAdminStripeTopupResult>;

export type StopAcceptedOrderForCancelFn = DropshipMarketplaceCancelStop["stopOrderForMarketplaceCancel"];

export class PgDropshipAdminVendorLifecycleRepository implements DropshipAdminVendorLifecycleRepository {
  private readonly refundStripePaymentIntent: RefundStripePaymentIntentFn;
  private readonly inspectStripePaymentIntent?: InspectStripePaymentIntentForSettlementFn;
  private readonly getStripeUsdBalance?: GetStripeUsdBalanceForSettlementFn;
  private readonly createStripeTopup?: CreateStripeTopupFn;
  private readonly stopAcceptedOrderForCancel?: StopAcceptedOrderForCancelFn;

  constructor(
    private readonly dbPool: Pool = defaultPool,
    options?: {
      refundStripePaymentIntent?: RefundStripePaymentIntentFn;
      inspectStripePaymentIntent?: InspectStripePaymentIntentForSettlementFn;
      getStripeUsdBalance?: GetStripeUsdBalanceForSettlementFn;
      createStripeTopup?: CreateStripeTopupFn;
      stopAcceptedOrderForCancel?: StopAcceptedOrderForCancelFn;
    },
  ) {
    if (options?.refundStripePaymentIntent) {
      this.refundStripePaymentIntent = options.refundStripePaymentIntent;
      this.inspectStripePaymentIntent = options.inspectStripePaymentIntent;
      this.getStripeUsdBalance = options.getStripeUsdBalance;
      this.createStripeTopup = options.createStripeTopup;
    } else {
      const stripeProvider = new StripeDropshipFundingProvider();
      this.refundStripePaymentIntent = (input) => stripeProvider.refundWalletPaymentIntent(input);
      this.inspectStripePaymentIntent =
        options?.inspectStripePaymentIntent
        ?? ((input) => stripeProvider.inspectWalletPaymentIntentForAdminRefund(input));
      this.getStripeUsdBalance =
        options?.getStripeUsdBalance
        ?? (() => stripeProvider.getAdminStripeUsdBalanceSnapshot());
      this.createStripeTopup =
        options?.createStripeTopup
        ?? ((input) => stripeProvider.createAdminBalanceTopup(input));
    }
    this.stopAcceptedOrderForCancel = options?.stopAcceptedOrderForCancel;
  }

  async previewVendorWalletSettlement(
    input: AdminPreviewVendorWalletSettlementInput & { now: Date },
  ): Promise<DropshipAdminWalletSettlementPreviewResult> {
    const client = await this.dbPool.connect();
    try {
      await loadVendorSummaryById(client, input.vendorId, input.now);
      const { plan } = await planVendorWalletClosureSettlementWithClient(client, {
        vendorId: input.vendorId,
        now: input.now,
        lockAccount: false,
        waiveProcessingFee: input.waiveProcessingFee,
        inspectStripePaymentIntent: this.inspectStripePaymentIntent,
        getStripeUsdBalance: this.getStripeUsdBalance,
      });
      return {
        ...plan,
        achCoolingHoldEndsAt: plan.achCoolingHoldEndsAt ? plan.achCoolingHoldEndsAt.toISOString() : null,
      };
    } finally {
      client.release();
    }
  }

  async listVendors(input: ListDropshipAdminVendorsInput & { now?: Date }): Promise<DropshipAdminVendorListResult> {
    const now = input.now ?? new Date();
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
      items: rowsResult.rows.map((row) => mapVendorSummaryRow(row, now)),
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

        const rejectedHolds = await rejectVendorPaymentHoldsOnSuspensionWithClient(client, {
          vendorId: input.vendorId,
          reason: input.reason,
          actorId: input.actor.actorId ?? null,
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
            rejectedUnfundedPaymentHolds: rejectedHolds.rejectedCount,
          },
          now: input.now,
        });

        const holdSuffix = rejectedHolds.rejectedCount > 0
          ? `; ${rejectedHolds.rejectedCount} unfunded payment-hold order(s) rejected while funded warehouse orders continue shipping`
          : "";
        return `Partner #${input.vendorId} suspended; store OAuth tokens revoked, autopay disabled, and portal access locked${holdSuffix}.`;
      },
    });
  }

  async settleVendorWallet(
    input: AdminSettleVendorWalletInput & { now: Date },
  ): Promise<DropshipAdminVendorLifecycleMutationResult> {
    return this.executeIdempotentCommand({
      action: "settle_wallet",
      vendorId: input.vendorId,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
      requestPayload: {
        action: "settle_wallet",
        vendorId: input.vendorId,
        method: input.method,
        externalReference: input.externalReference ?? null,
        allowPartialStripeOnly: input.allowPartialStripeOnly,
        waiveProcessingFee: input.waiveProcessingFee,
        waiveReturnWindowHold: input.waiveReturnWindowHold,
        waiveAchCoolingHold: input.waiveAchCoolingHold,
        reason: input.reason,
      },
      now: input.now,
      mutate: async (client, before) => {
        if (before.status === "active") {
          throw new DropshipError(
            "DROPSHIP_VENDOR_WALLET_SETTLEMENT_BLOCKED",
            "Pause, lapse, or suspend the partner account first so new marketplace orders cannot debit the wallet during settlement.",
            { vendorId: input.vendorId, currentStatus: before.status, retryable: false },
          );
        }

        const blockers: string[] = [];
        if (before.inFlightOrderCount > 0) {
          blockers.push(`${before.inFlightOrderCount} in-flight order(s) must ship or cancel first`);
        }
        if (before.openRmaCount > 0) {
          blockers.push(`${before.openRmaCount} open RMA return(s) must settle first`);
        }
        if (before.pendingBalanceCents > 0) {
          blockers.push(`$${(before.pendingBalanceCents / 100).toFixed(2)} in pending deposits must finish clearing first`);
        }
        if (blockers.length > 0) {
          throw new DropshipError(
            "DROPSHIP_VENDOR_WALLET_SETTLEMENT_BLOCKED",
            `Cannot settle and refund wallet yet: ${blockers.join("; ")}.`,
            {
              vendorId: input.vendorId,
              inFlightOrderCount: before.inFlightOrderCount,
              openRmaCount: before.openRmaCount,
              pendingBalanceCents: before.pendingBalanceCents,
              retryable: false,
            },
          );
        }

        if (before.settlementHoldDaysRemaining > 0 && !input.waiveReturnWindowHold) {
          throw new DropshipError(
            "DROPSHIP_VENDOR_RETURN_WINDOW_HOLD_ACTIVE",
            `${DROPSHIP_POST_SHIPMENT_SETTLEMENT_HOLD_DAYS}-day post-shipment buyer return window is still active (${before.settlementHoldDaysRemaining} day(s) remaining until ${before.settlementHoldEndsAt?.toISOString().slice(0, 10) ?? "expiry"}). Wait for the hold to clear or explicitly check 'Waive 30-day return hold'.`,
            {
              vendorId: input.vendorId,
              settlementHoldDaysRemaining: before.settlementHoldDaysRemaining,
              settlementHoldEndsAt: before.settlementHoldEndsAt?.toISOString() ?? null,
              retryable: false,
            },
          );
        }

        if (before.refundableCashBalanceCents <= 0 && before.rewardsBalanceCents <= 0) {
          throw new DropshipError(
            "DROPSHIP_VENDOR_WALLET_SETTLEMENT_BLOCKED",
            "Wallet already has $0.00 cash and $0.00 rewards points.",
            { vendorId: input.vendorId, retryable: false },
          );
        }

        const outcome = await settleVendorWalletForClosureWithClient(client, {
          vendorId: input.vendorId,
          method: input.method,
          externalReference: input.externalReference ?? null,
          allowPartialStripeOnly: input.allowPartialStripeOnly,
          waiveProcessingFee: input.waiveProcessingFee,
          waiveAchCoolingHold: input.waiveAchCoolingHold,
          reason: input.reason,
          idempotencyKey: input.idempotencyKey,
          now: input.now,
          refundStripePaymentIntent: this.refundStripePaymentIntent,
          inspectStripePaymentIntent: this.inspectStripePaymentIntent,
          getStripeUsdBalance: this.getStripeUsdBalance,
        });

        await recordLifecycleAudit(client, {
          vendorId: input.vendorId,
          eventType: "vendor_wallet_settled_for_closure",
          actor: input.actor,
          severity: "warning",
          payload: {
            reason: input.reason,
            method: input.method,
            externalReference: input.externalReference ?? null,
            allowPartialStripeOnly: input.allowPartialStripeOnly,
            waivedProcessingFee: input.waiveProcessingFee,
            waivedReturnWindowHold: input.waiveReturnWindowHold && before.settlementHoldDaysRemaining > 0,
            waivedAchCoolingHold: input.waiveAchCoolingHold,
            settlementHoldDaysRemainingAtExecution: before.settlementHoldDaysRemaining,
            refundedCashCents: outcome.refundedCashCents,
            netPayoutToVendorCents: outcome.netPayoutToVendorCents,
            deductedProcessingFeeCents: outcome.deductedProcessingFeeCents,
            refundedViaStripeCents: outcome.refundedViaStripeCents,
            netStripeRefundCents: outcome.netStripeRefundCents,
            refundedViaExternalCents: outcome.refundedViaExternalCents,
            netExternalPayoutCents: outcome.netExternalPayoutCents,
            remainingCashBalanceCents: outcome.remainingCashBalanceCents,
            forfeitedRewardsCents: outcome.forfeitedRewardsCents,
            cashRefundLedgerEntryId: outcome.cashRefundLedgerEntryId,
            externalCashRefundLedgerEntryId: outcome.externalCashRefundLedgerEntryId,
            stripeRefunds: outcome.stripeRefunds,
            partialStripeFailureMessage: outcome.partialStripeFailureMessage,
          },
          now: input.now,
        });

        const railParts: string[] = [];
        if (outcome.refundedViaStripeCents > 0) {
          railParts.push(
            `$${(outcome.netStripeRefundCents / 100).toFixed(2)} sent via ${outcome.stripeRefunds.length} Stripe refund(s)`,
          );
        }
        if (outcome.refundedViaExternalCents > 0) {
          railParts.push(
            `$${(outcome.netExternalPayoutCents / 100).toFixed(2)} via external payout (ref ${input.externalReference})`,
          );
        }
        const feeNote =
          outcome.deductedProcessingFeeCents > 0
            ? ` after deducting $${(outcome.deductedProcessingFeeCents / 100).toFixed(2)} Stripe processing fee`
            : "";
        const cashMsg = outcome.refundedCashCents > 0
          ? `settled $${(outcome.refundedCashCents / 100).toFixed(2)} balance (${railParts.join(" + ")}${feeNote})`
          : "$0.00 cash to refund";
        const remainingMsg = outcome.remainingCashBalanceCents > 0
          ? `; $${(outcome.remainingCashBalanceCents / 100).toFixed(2)} remains in wallet for External Payout`
          : "";
        const rewardsMsg = outcome.forfeitedRewardsCents > 0
          ? `; forfeited $${(outcome.forfeitedRewardsCents / 100).toFixed(2)} non-cash rewards points`
          : "";
        const partialMsg = outcome.partialStripeFailureMessage
          ? ` Partial Stripe failure committed safely without ledger split-brain: ${outcome.partialStripeFailureMessage}`
          : "";
        return {
          summary: `Partner #${input.vendorId} wallet settled: ${cashMsg}${remainingMsg}${rewardsMsg}.${partialMsg}`,
          partialWarning: outcome.partialStripeFailureMessage,
        };
      },
    });
  }

  async topupStripeShortfall(
    input: AdminTopupStripeShortfallInput & { now: Date },
  ): Promise<DropshipAdminVendorLifecycleMutationResult> {
    if (!this.createStripeTopup) {
      throw new DropshipError(
        "DROPSHIP_STRIPE_TOPUP_UNAVAILABLE",
        "Stripe balance top-up provider is not configured in this environment.",
        { vendorId: input.vendorId, retryable: false },
      );
    }
    const createTopup = this.createStripeTopup;
    return this.executeIdempotentCommand({
      action: "topup_stripe_shortfall",
      vendorId: input.vendorId,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
      requestPayload: {
        action: "topup_stripe_shortfall",
        vendorId: input.vendorId,
        amountCents: input.amountCents,
        reason: input.reason,
      },
      now: input.now,
      mutate: async (client) => {
        const topup = await createTopup({
          amountCents: input.amountCents,
          vendorId: input.vendorId,
          reason: input.reason,
          idempotencyKey: `wallet-settlement-topup:${input.idempotencyKey}`,
        });

        await recordLifecycleAudit(client, {
          vendorId: input.vendorId,
          eventType: "stripe_settlement_shortfall_topup_initiated",
          actor: input.actor,
          severity: "info",
          payload: {
            reason: input.reason,
            topupId: topup.topupId,
            amountCents: topup.amountCents,
            status: topup.status,
            expectedAvailabilityAt: topup.expectedAvailabilityAt?.toISOString() ?? null,
          },
          now: input.now,
        });

        const eta = topup.expectedAvailabilityAt
          ? ` (expected available ${topup.expectedAvailabilityAt.toISOString().slice(0, 10)})`
          : "";
        return `Initiated $${(topup.amountCents / 100).toFixed(2)} Stripe balance top-up (${topup.topupId}, status: ${topup.status})${eta} to cover Partner #${input.vendorId} ACH settlement.`;
      },
    });
  }

  async closeVendor(
    input: AdminCloseVendorInput & { now: Date },
  ): Promise<DropshipAdminVendorLifecycleMutationResult> {
    return this.executeIdempotentCommand({
      action: "close",
      vendorId: input.vendorId,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
      requestPayload: {
        action: "close",
        vendorId: input.vendorId,
        waiveReturnWindowHold: input.waiveReturnWindowHold,
        reason: input.reason,
      },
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
            `wallet still holds $${(before.refundableCashBalanceCents / 100).toFixed(2)} refundable cash / $${(before.pendingBalanceCents / 100).toFixed(2)} pending funds (run 'Settle & Refund Wallet' first)`,
          );
        }
        if (before.settlementHoldDaysRemaining > 0 && !input.waiveReturnWindowHold) {
          blockers.push(
            `${before.settlementHoldDaysRemaining} day(s) remain in the ${DROPSHIP_POST_SHIPMENT_SETTLEMENT_HOLD_DAYS}-day post-shipment buyer return window`,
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
              settlementHoldDaysRemaining: before.settlementHoldDaysRemaining,
              retryable: false,
            },
          );
        }

        const forfeited = await forfeitRemainingWalletRewardsWithClient(client, {
          vendorId: input.vendorId,
          reason: `Account permanently closed: ${input.reason}`,
          now: input.now,
        });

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
            waivedReturnWindowHold: input.waiveReturnWindowHold && before.settlementHoldDaysRemaining > 0,
            forfeitedRewardsCents: forfeited.forfeitedRewardsCents,
            preservedFinancialLedgers: true,
          },
          now: input.now,
        });

        return `Partner #${input.vendorId} permanently closed; credentials purged and financial/audit history archived.`;
      },
    });
  }

  async setQaTestMode(
    input: AdminSetQaTestModeInput & { now: Date },
  ): Promise<DropshipAdminVendorLifecycleMutationResult> {
    return this.executeIdempotentCommand({
      action: "set_qa_test_mode",
      vendorId: input.vendorId,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
      requestPayload: {
        action: "set_qa_test_mode",
        vendorId: input.vendorId,
        enabled: input.enabled,
        reason: input.reason,
      },
      now: input.now,
      mutate: async (client, before) => {
        await client.query(
          `UPDATE dropship.dropship_vendors
           SET metadata = jsonb_set(
                 COALESCE(metadata, '{}'::jsonb),
                 '{isQaTestAccount}',
                 $2::jsonb,
                 true
               ),
               updated_at = $3
           WHERE id = $1`,
          [input.vendorId, input.enabled ? "true" : "false", input.now],
        );

        await recordLifecycleAudit(client, {
          vendorId: input.vendorId,
          eventType: input.enabled ? "vendor_qa_test_mode_enabled" : "vendor_qa_test_mode_disabled",
          actor: input.actor,
          severity: "info",
          payload: {
            reason: input.reason,
            previousQaTestMode: before.isQaTestAccount,
            isQaTestAccount: input.enabled,
          },
          now: input.now,
        });

        return input.enabled
          ? `QA Test Mode ENABLED on Partner #${input.vendorId}; internal QA test resets are now unlocked.`
          : `QA Test Mode DISABLED on Partner #${input.vendorId}; internal QA test resets are now locked.`;
      },
    });
  }

  async resetTestVendor(
    input: AdminResetTestVendorInput & { now: Date },
  ): Promise<DropshipAdminVendorLifecycleMutationResult> {
    let stoppedAcceptedCandidates: QaResetAcceptedOrderCandidate[] = [];
    if (input.cancelOpenTestOrdersAndRmas) {
      // Verify QA Test Mode BEFORE asking OMS to stop any accepted orders.
      const preflight = await this.dbPool.query<{ is_qa_test_account: boolean }>(
        `SELECT CASE
           WHEN LOWER(COALESCE(metadata->>'isQaTestAccount', 'false')) IN ('true', '1') THEN true
           ELSE false
         END AS is_qa_test_account
         FROM dropship.dropship_vendors
         WHERE id = $1
         LIMIT 1`,
        [input.vendorId],
      );
      if (!preflight.rows[0]) {
        throw new DropshipError(
          "DROPSHIP_VENDOR_NOT_FOUND",
          `Dropship partner #${input.vendorId} was not found.`,
          { vendorId: input.vendorId, retryable: false },
        );
      }
      if (!preflight.rows[0].is_qa_test_account) {
        throw new DropshipError(
          "DROPSHIP_VENDOR_NOT_QA_TEST_ACCOUNT",
          "Reset Test (QA) is locked on real customer accounts. Enable 'QA Test Mode' on this partner first if it is a designated internal test account.",
          { vendorId: input.vendorId, isQaTestAccount: false, retryable: false },
        );
      }

      const acceptedCandidates = await listAcceptedUnshippedIntakesForQaReset(
        this.dbPool,
        input.vendorId,
      );
      if (acceptedCandidates.length > 0) {
        const stopFn =
          this.stopAcceptedOrderForCancel
          ?? getDropshipMarketplaceCancelStop()?.stopOrderForMarketplaceCancel;
        for (const candidate of acceptedCandidates) {
          if (candidate.omsOrderId !== null) {
            if (!stopFn) {
              throw new DropshipError(
                "DROPSHIP_QA_RESET_ORDER_STOP_BLOCKED",
                "OMS marketplace cancellation port is not wired in this process; cannot stop accepted orders safely.",
                { vendorId: input.vendorId, intakeId: candidate.intakeId, omsOrderId: candidate.omsOrderId, retryable: false },
              );
            }
            const stopResult = await stopFn({
              omsOrderId: candidate.omsOrderId,
              intakeId: candidate.intakeId,
            });
            if (stopResult.kind === "already_shipped" || stopResult.kind === "not_stopped") {
              throw new DropshipError(
                "DROPSHIP_QA_RESET_ORDER_STOP_BLOCKED",
                `Cannot auto-cancel order ${candidate.externalOrderNumber ?? candidate.externalOrderId} (OMS #${candidate.omsOrderId}): OMS reported '${stopResult.kind}' (a carrier label may already be purchased or shipped in ShipStation). Void the shipment first.`,
                {
                  vendorId: input.vendorId,
                  intakeId: candidate.intakeId,
                  omsOrderId: candidate.omsOrderId,
                  verdict: stopResult.kind,
                  shipments: stopResult.shipments,
                  retryable: false,
                },
              );
            }
          }
          stoppedAcceptedCandidates.push(candidate);
        }
      }
    }

    return this.executeIdempotentCommand({
      action: "reset_test",
      vendorId: input.vendorId,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
      requestPayload: {
        action: "reset_test",
        vendorId: input.vendorId,
        confirmation: input.confirmation,
        cancelOpenTestOrdersAndRmas: input.cancelOpenTestOrdersAndRmas,
        reason: input.reason,
      },
      now: input.now,
      mutate: async (client, before, requestHash) => {
        if (!before.isQaTestAccount) {
          throw new DropshipError(
            "DROPSHIP_VENDOR_NOT_QA_TEST_ACCOUNT",
            "Reset Test (QA) is locked on real customer accounts. Enable 'QA Test Mode' on this partner first if it is a designated internal test account.",
            { vendorId: input.vendorId, isQaTestAccount: false, retryable: false },
          );
        }

        let cancelledUnchargedOrders = 0;
        let stoppedAcceptedOrders = 0;
        let refundedOrderCashCents = 0;
        let refundedOrderRewardsCents = 0;
        let closedTestRmas = 0;

        if (input.cancelOpenTestOrdersAndRmas) {
          const neverCharged = await cancelNeverChargedTestIntakesForQaResetWithClient(client, {
            vendorId: input.vendorId,
            reason: input.reason,
            actorId: input.actor.actorId ?? null,
            now: input.now,
          });
          cancelledUnchargedOrders = neverCharged.cancelledCount;

          for (const candidate of stoppedAcceptedCandidates) {
            const finalized = await finalizeStoppedAcceptedIntakeForQaResetWithClient(client, {
              intakeId: candidate.intakeId,
              vendorId: input.vendorId,
              reason: input.reason,
              actorId: input.actor.actorId ?? null,
              now: input.now,
            });
            stoppedAcceptedOrders += 1;
            refundedOrderCashCents += finalized.refundedCashCents;
            refundedOrderRewardsCents += finalized.refundedRewardsCents;
          }

          const closedRmas = await closeOpenTestRmasForQaResetWithClient(client, {
            vendorId: input.vendorId,
            reason: input.reason,
            actorId: input.actor.actorId ?? null,
            idempotencyKey: input.idempotencyKey,
            now: input.now,
          });
          closedTestRmas = closedRmas.closedCount;

          const refreshed = await loadVendorSummaryById(client, input.vendorId, input.now);
          if (refreshed.inFlightOrderCount > 0) {
            throw new DropshipError(
              "DROPSHIP_VENDOR_TEST_RESET_ACTIVE_ORDERS_BLOCKED",
              `${refreshed.inFlightOrderCount} in-flight order(s) could not be stopped automatically (e.g. mid-claim or newly received). Retry in a moment or inspect Dropship Orders.`,
              { vendorId: input.vendorId, inFlightOrderCount: refreshed.inFlightOrderCount, retryable: false },
            );
          }
        } else if (before.inFlightOrderCount > 0 || before.openRmaCount > 0) {
          throw new DropshipError(
            "DROPSHIP_VENDOR_TEST_RESET_ACTIVE_ORDERS_BLOCKED",
            `Cannot reset test vendor while ${before.inFlightOrderCount} in-flight order(s) or ${before.openRmaCount} open RMA(s) remain. Check 'Cancel unshipped QA test orders & close open test RMAs' in the dialog to clear them safely.`,
            {
              vendorId: input.vendorId,
              inFlightOrderCount: before.inFlightOrderCount,
              openRmaCount: before.openRmaCount,
              retryable: false,
            },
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

        // 7. Reset vendor standing back to fresh onboarding while keeping isQaTestAccount = true.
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
               metadata = jsonb_set(
                 COALESCE(metadata, '{}'::jsonb),
                 '{isQaTestAccount}',
                 'true'::jsonb,
                 true
               ),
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
            preservedQaTestMode: true,
            preservedImmutableLedgers: true,
            cancelledUnchargedOrders,
            stoppedAcceptedOrders,
            refundedOrderCashCents,
            refundedOrderRewardsCents,
            closedTestRmas,
          },
          now: input.now,
        });

        const clearedParts: string[] = [];
        const totalOrdersCleared = cancelledUnchargedOrders + stoppedAcceptedOrders;
        if (totalOrdersCleared > 0) {
          const refundNote = refundedOrderCashCents > 0
            ? ` ($${(refundedOrderCashCents / 100).toFixed(2)} refunded to wallet)`
            : "";
          clearedParts.push(`${totalOrdersCleared} unshipped test order(s) cancelled${refundNote}`);
        }
        if (closedTestRmas > 0) {
          clearedParts.push(`${closedTestRmas} open test RMA(s) closed`);
        }
        const clearedSuffix = clearedParts.length > 0 ? `; ${clearedParts.join(", ")}` : "";

        return `Test partner #${input.vendorId} reset to clean onboarding (0 picks, disconnected store, autopay & passkeys cleared${clearedSuffix}; financial ledgers preserved).`;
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
    ) => Promise<string | { summary: string; partialWarning?: string | null }>;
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
        const currentVendor = await loadVendorSummaryForUpdate(client, input.vendorId, input.now);
        await client.query("COMMIT");
        return {
          vendor: currentVendor,
          idempotentReplay: true,
          action: input.action,
          summary: `Replayed ${input.action} on partner #${input.vendorId} (current status: '${currentVendor.status}').`,
        };
      }

      const before = await loadVendorSummaryForUpdate(client, input.vendorId, input.now);
      const mutationOut = await input.mutate(client, before, requestHash);
      const summary = typeof mutationOut === "string" ? mutationOut : mutationOut.summary;
      const partialWarning = typeof mutationOut === "string" ? null : mutationOut.partialWarning ?? null;
      const after = await loadVendorSummaryById(client, input.vendorId, input.now);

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
        ...(partialWarning ? { partialWarning } : {}),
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
  now: Date,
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
  return loadVendorSummaryById(client, vendorId, now);
}

async function loadVendorSummaryById(
  client: PoolClient,
  vendorId: number,
  now: Date,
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
  return mapVendorSummaryRow(row, now);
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

export function computePostShipmentSettlementHold(
  lastShippedAtRaw: Date | string | null | undefined,
  now: Date,
): {
  lastShippedOrderAt: Date | null;
  settlementHoldEndsAt: Date | null;
  settlementHoldDaysRemaining: number;
} {
  if (!lastShippedAtRaw) {
    return {
      lastShippedOrderAt: null,
      settlementHoldEndsAt: null,
      settlementHoldDaysRemaining: 0,
    };
  }
  const parsed = lastShippedAtRaw instanceof Date ? lastShippedAtRaw : new Date(lastShippedAtRaw);
  if (Number.isNaN(parsed.getTime())) {
    return {
      lastShippedOrderAt: null,
      settlementHoldEndsAt: null,
      settlementHoldDaysRemaining: 0,
    };
  }
  const holdEndsMs = parsed.getTime() + DROPSHIP_POST_SHIPMENT_SETTLEMENT_HOLD_DAYS * DAY_MS;
  const remainingMs = holdEndsMs - now.getTime();
  const settlementHoldDaysRemaining = remainingMs > 0 ? Math.ceil(remainingMs / DAY_MS) : 0;
  return {
    lastShippedOrderAt: parsed,
    settlementHoldEndsAt: new Date(holdEndsMs),
    settlementHoldDaysRemaining,
  };
}

function mapVendorSummaryRow(row: VendorSummaryRow, now: Date): DropshipAdminVendorSummaryItem {
  const availableBalanceCents = readIntegerCents(row.available_balance_cents ?? 0, "available_balance_cents", true);
  const pendingBalanceCents = readIntegerCents(row.pending_balance_cents ?? 0, "pending_balance_cents", true);
  const rewardsBalanceCents = readIntegerCents(row.rewards_balance_cents ?? 0, "rewards_balance_cents", true);
  // In Echelon wallet accounting (W1 vs W3), available_balance_cents is 100% pure cash;
  // rewards_balance_cents is a separate non-cash points balance backed by dropship_wallet_rewards_lots.
  const refundableCashBalanceCents = Math.max(0, availableBalanceCents);
  const hold = computePostShipmentSettlementHold(row.last_shipped_at, now);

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
    isQaTestAccount: row.is_qa_test_account === true,
    connectedStoreCount: Number(row.connected_store_count ?? 0),
    totalStoreCount: Number(row.total_store_count ?? 0),
    activeListingCount: Number(row.active_listing_count ?? 0),
    selectedVariantCount: Number(row.selected_variant_count ?? 0),
    inFlightOrderCount: Number(row.in_flight_order_count ?? 0),
    unfundedHoldOrderCount: Number(row.unfunded_hold_order_count ?? 0),
    openRmaCount: Number(row.open_rma_count ?? 0),
    lastShippedOrderAt: hold.lastShippedOrderAt,
    settlementHoldEndsAt: hold.settlementHoldEndsAt,
    settlementHoldDaysRemaining: hold.settlementHoldDaysRemaining,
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
