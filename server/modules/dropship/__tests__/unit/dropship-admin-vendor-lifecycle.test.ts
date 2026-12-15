import { createHash } from "crypto";
import type { Pool, PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  DropshipAdminVendorLifecycleService,
  type DropshipAdminVendorSummaryItem,
} from "../../application/dropship-admin-vendor-lifecycle-service";
import type { DropshipLogger } from "../../application/dropship-ports";
import { DropshipError } from "../../domain/errors";
import {
  PgDropshipAdminVendorLifecycleRepository,
  type CreateStripeTopupFn,
  type RefundStripePaymentIntentFn,
  type RetrieveStripeTopupFn,
  type StopAcceptedOrderForCancelFn,
} from "../../infrastructure/dropship-admin-vendor-lifecycle.repository";
import type {
  GetStripeUsdBalanceForSettlementFn,
  InspectStripePaymentIntentForSettlementFn,
} from "../../infrastructure/dropship-wallet.repository";

const FIXED_NOW = new Date("2026-12-10T12:00:00.000Z");

function makeNoopLogger(): DropshipLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

interface MockRepoState {
  vendor: {
    vendor_id: number;
    member_id: string;
    business_name: string | null;
    contact_name: string | null;
    email: string | null;
    status: "onboarding" | "active" | "paused" | "lapsed" | "suspended" | "closed";
    standing_reason: "card_declined" | "funding_returned" | "operator" | "membership_grace" | null;
    paused_at: Date | null;
    entitlement_status: string;
    listing_hold_state: "released" | "held";
    is_qa_test_account: boolean;
    connected_store_count: number;
    total_store_count: number;
    active_listing_count: number;
    selected_variant_count: number;
    in_flight_order_count: number;
    unfunded_hold_order_count: number;
    open_rma_count: number;
    last_shipped_at: Date | null;
    available_balance_cents: number;
    pending_balance_cents: number;
    rewards_balance_cents: number;
    auto_reload_enabled: boolean;
    pending_wallet_settlement: Record<string, unknown> | null;
    created_at: Date;
    updated_at: Date;
  } | null;
  stripeFundingRows: Array<{
    funding_ledger_id: number;
    reference_type?: string | null;
    payment_intent_id: string | null;
    rail?: string | null;
    created_at?: Date | string | null;
    settled_at?: Date | string | null;
    credited_cents: number;
    reversed_cents: number;
    previously_refunded_cents: number;
  }>;
  commands: Map<string, { request_hash: string }>;
  rolling24hTopupCents: number;
  executedSql: Array<{ sql: string; params: unknown[] }>;
}

function createMockLifecyclePool(
  overrides: Partial<NonNullable<MockRepoState["vendor"]>> = {},
  stripeFundingRows: MockRepoState["stripeFundingRows"] = [],
) {
  const state: MockRepoState = {
    vendor: {
      vendor_id: 1,
      member_id: "mem-ops-1",
      business_name: "Test Seller Co",
      contact_name: "Owner",
      email: "owner@cardshellz.com",
      status: "active",
      standing_reason: null,
      paused_at: null,
      entitlement_status: "active",
      listing_hold_state: "released",
      is_qa_test_account: false,
      connected_store_count: 1,
      total_store_count: 1,
      active_listing_count: 9,
      selected_variant_count: 9,
      in_flight_order_count: 0,
      unfunded_hold_order_count: 0,
      open_rma_count: 0,
      last_shipped_at: null,
      available_balance_cents: 0,
      pending_balance_cents: 0,
      rewards_balance_cents: 0,
      auto_reload_enabled: true,
      pending_wallet_settlement: null,
      created_at: FIXED_NOW,
      updated_at: FIXED_NOW,
      ...overrides,
    },
    stripeFundingRows,
    commands: new Map(),
    rolling24hTopupCents: 0,
    executedSql: [],
  };

  const query = vi.fn(async (rawSql: string, params: unknown[] = []) => {
    const sql = rawSql.replace(/\s+/g, " ").trim();
    state.executedSql.push({ sql, params });

    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("FROM dropship.dropship_admin_config_commands WHERE idempotency_key = $1")) {
      const key = String(params[0]);
      const existing = state.commands.get(key);
      return { rows: existing ? [existing] : [], rowCount: existing ? 1 : 0 };
    }

    if (sql.startsWith("INSERT INTO dropship.dropship_admin_config_commands")) {
      const key = String(params[1]);
      const requestHash = String(params[2]);
      state.commands.set(key, { request_hash: requestHash });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("SELECT id FROM dropship.dropship_vendors WHERE id = $1 FOR UPDATE")) {
      if (!state.vendor || state.vendor.vendor_id !== Number(params[0])) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [{ id: state.vendor.vendor_id }], rowCount: 1 };
    }

    if (sql.includes("AS is_qa_test_account FROM dropship.dropship_vendors WHERE id = $1 LIMIT 1")) {
      if (!state.vendor || state.vendor.vendor_id !== Number(params[0])) {
        return { rows: [], rowCount: 0 };
      }
      return {
        rows: [{ is_qa_test_account: state.vendor.is_qa_test_account }],
        rowCount: 1,
      };
    }

    if (sql.includes("FROM dropship.dropship_order_intake oi") && sql.includes("AND oi.status = 'accepted'") && sql.includes("ORDER BY oi.id ASC")) {
      if (!state.vendor || state.vendor.in_flight_order_count <= 0) {
        return { rows: [], rowCount: 0 };
      }
      const acceptedCount = Math.max(
        0,
        state.vendor.in_flight_order_count - state.vendor.unfunded_hold_order_count,
      );
      if (acceptedCount === 0) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            id: 901,
            vendor_id: state.vendor.vendor_id,
            store_connection_id: 1,
            external_order_id: "24-00001-99999",
            external_order_number: "24-00001-99999",
            oms_order_id: 4001,
          },
        ],
        rowCount: 1,
      };
    }

    if (sql.includes("UPDATE dropship.dropship_order_intake AS oi SET status = 'cancelled', cancellation_status = 'cancelled_on_marketplace'")) {
      if (state.vendor && state.vendor.unfunded_hold_order_count > 0) {
        const cleared = state.vendor.unfunded_hold_order_count;
        state.vendor.in_flight_order_count = Math.max(0, state.vendor.in_flight_order_count - cleared);
        state.vendor.unfunded_hold_order_count = 0;
        return {
          rows: [
            {
              id: 88,
              vendor_id: state.vendor.vendor_id,
              store_connection_id: 1,
              external_order_id: "11-22222-33333",
              oms_order_id: null,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("FROM dropship.dropship_order_intake oi WHERE oi.id = $1 AND oi.vendor_id = $2 FOR UPDATE OF oi")) {
      if (!state.vendor) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            id: Number(params[0]),
            vendor_id: state.vendor.vendor_id,
            store_connection_id: 1,
            status: "accepted",
            cancellation_status: null,
            marketplace_cancelled_at: null,
            oms_order_id: 4001,
            external_order_id: "24-00001-99999",
            external_order_number: "24-00001-99999",
            stage_state: null,
          },
        ],
        rowCount: 1,
      };
    }

    if (sql.includes("FROM dropship.dropship_wallet_ledger WHERE vendor_id = $1 AND status = 'settled' AND reference_id = $2")) {
      return {
        rows: [
          {
            id: 301,
            type: "order_debit",
            amount_cents: -1424,
            wallet_account_id: 10,
            currency: "USD",
          },
        ],
        rowCount: 1,
      };
    }

    if (sql.includes("FROM dropship.dropship_wallet_ledger WHERE idempotency_key = ANY")) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("FROM dropship.dropship_wallet_accounts WHERE id = $1 AND vendor_id = $2 FOR UPDATE")) {
      if (!state.vendor) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            id: 10,
            vendor_id: state.vendor.vendor_id,
            available_balance_cents: state.vendor.available_balance_cents,
            pending_balance_cents: state.vendor.pending_balance_cents,
            rewards_balance_cents: state.vendor.rewards_balance_cents,
            currency: "USD",
          },
        ],
        rowCount: 1,
      };
    }

    if (sql.startsWith("UPDATE dropship.dropship_wallet_accounts SET available_balance_cents = $3, rewards_balance_cents = $4")) {
      if (state.vendor) {
        state.vendor.available_balance_cents = Number(params[2]);
        state.vendor.rewards_balance_cents = Number(params[3]);
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE dropship.dropship_order_intake SET marketplace_cancelled_at = COALESCE(marketplace_cancelled_at, $2), cancellation_status = $3")) {
      if (state.vendor) {
        state.vendor.in_flight_order_count = 0;
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("FROM dropship.dropship_rmas WHERE vendor_id = $1 AND status IN ('requested', 'in_transit', 'received', 'inspecting')")) {
      if (!state.vendor || state.vendor.open_rma_count <= 0) {
        return { rows: [], rowCount: 0 };
      }
      return {
        rows: [
          { id: 601, vendor_id: state.vendor.vendor_id, status: "requested", policy_version_id: null },
          { id: 602, vendor_id: state.vendor.vendor_id, status: "in_transit", policy_version_id: null },
        ].slice(0, state.vendor.open_rma_count),
        rowCount: state.vendor.open_rma_count,
      };
    }

    if (sql.startsWith("UPDATE dropship.dropship_rmas SET status = 'closed'")) {
      if (state.vendor && state.vendor.open_rma_count > 0) {
        state.vendor.open_rma_count -= 1;
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("FROM dropship.dropship_vendors v") && sql.includes("WHERE v.id = $1 LIMIT 1")) {
      if (!state.vendor || state.vendor.vendor_id !== Number(params[0])) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [{ ...state.vendor }], rowCount: 1 };
    }

    if (sql.startsWith("WITH summary AS")) {
      const rows = state.vendor ? [{ ...state.vendor, total_count: 1 }] : [];
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("COUNT(*) FILTER (WHERE status = 'active')")) {
      const s = state.vendor?.status;
      return {
        rows: [
          {
            total: state.vendor ? 1 : 0,
            active: s === "active" ? 1 : 0,
            onboarding: s === "onboarding" ? 1 : 0,
            paused: s === "paused" ? 1 : 0,
            lapsed: s === "lapsed" ? 1 : 0,
            suspended: s === "suspended" ? 1 : 0,
            closed: s === "closed" ? 1 : 0,
          },
        ],
        rowCount: 1,
      };
    }

    if (sql.includes("FROM dropship.dropship_wallet_accounts WHERE vendor_id = $1 LIMIT 1")) {
      if (!state.vendor) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            id: 10,
            vendor_id: state.vendor.vendor_id,
            available_balance_cents: state.vendor.available_balance_cents,
            pending_balance_cents: state.vendor.pending_balance_cents,
            rewards_balance_cents: state.vendor.rewards_balance_cents,
            currency: "USD",
            status: "active",
            created_at: FIXED_NOW,
            updated_at: FIXED_NOW,
          },
        ],
        rowCount: 1,
      };
    }

    if (sql.includes("l.reference_type = 'stripe_payment_intent'")) {
      return { rows: state.stripeFundingRows, rowCount: state.stripeFundingRows.length };
    }

    if (sql.startsWith("INSERT INTO dropship.dropship_wallet_ledger")) {
      return {
        rows: [
          {
            id: 501,
            wallet_account_id: params[0],
            vendor_id: params[1],
            type: params[2],
            status: params[3],
            amount_cents: params[4],
            currency: params[5],
            available_balance_after_cents: params[6],
            pending_balance_after_cents: params[7],
            rewards_balance_after_cents: params[16],
            reference_type: params[8],
            reference_id: params[9],
            idempotency_key: params[10],
            funding_method_id: params[11],
            external_transaction_id: params[12],
            metadata: JSON.parse(String(params[13] ?? "{}")),
            created_at: params[14],
            settled_at: params[15],
          },
        ],
        rowCount: 1,
      };
    }

    if (sql.startsWith("UPDATE dropship.dropship_wallet_accounts SET available_balance_cents = $3")) {
      if (state.vendor) {
        state.vendor.available_balance_cents = Number(params[2]);
        state.vendor.pending_balance_cents = Number(params[3]);
        if (params[5] !== null && params[5] !== undefined) {
          state.vendor.rewards_balance_cents = Number(params[5]);
        }
      }
      return {
        rows: [
          {
            id: 10,
            vendor_id: state.vendor?.vendor_id ?? 1,
            available_balance_cents: state.vendor?.available_balance_cents ?? 0,
            pending_balance_cents: state.vendor?.pending_balance_cents ?? 0,
            rewards_balance_cents: state.vendor?.rewards_balance_cents ?? 0,
            currency: "USD",
            status: "active",
            created_at: FIXED_NOW,
            updated_at: FIXED_NOW,
          },
        ],
        rowCount: 1,
      };
    }

    if (sql.includes("FROM dropship.dropship_wallet_rewards_lots")) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("COALESCE(v.metadata->'pendingWalletSettlement'->>'status', '') = 'awaiting_topup'")) {
      const pending = state.vendor?.pending_wallet_settlement;
      if (state.vendor && pending && pending.status === "awaiting_topup") {
        return {
          rows: [
            {
              vendor_id: state.vendor.vendor_id,
              pending_wallet_settlement: pending,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    }

    if (sql.startsWith("UPDATE dropship.dropship_vendors SET metadata = jsonb_set")) {
      if (state.vendor) {
        if (sql.includes("'{pendingWalletSettlement}'")) {
          state.vendor.pending_wallet_settlement = JSON.parse(String(params[1]));
        } else {
          state.vendor.is_qa_test_account = String(params[1]) === "true";
        }
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE dropship.dropship_vendors SET metadata = COALESCE(metadata, '{}'::jsonb) - 'pendingWalletSettlement'")) {
      if (state.vendor) {
        state.vendor.pending_wallet_settlement = null;
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE dropship.dropship_vendors SET status = 'paused'")) {
      if (state.vendor) {
        state.vendor.status = "paused";
        state.vendor.standing_reason = "operator";
        state.vendor.paused_at = state.vendor.paused_at ?? (params[1] as Date);
        state.vendor.listing_hold_state = "held";
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE dropship.dropship_vendors SET status = $3")) {
      if (state.vendor) {
        state.vendor.status = params[2] as NonNullable<MockRepoState["vendor"]>["status"];
        state.vendor.standing_reason = null;
        state.vendor.paused_at = null;
        state.vendor.listing_hold_state = params[3] as "released" | "held";
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE dropship.dropship_vendors SET status = 'suspended'")) {
      if (state.vendor) {
        state.vendor.status = "suspended";
        state.vendor.standing_reason = null;
        state.vendor.paused_at = null;
        state.vendor.listing_hold_state = "held";
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE dropship.dropship_order_intake AS oi SET status = 'rejected'")) {
      if (state.vendor && state.vendor.unfunded_hold_order_count > 0) {
        const count = state.vendor.unfunded_hold_order_count;
        state.vendor.in_flight_order_count = Math.max(0, state.vendor.in_flight_order_count - count);
        state.vendor.unfunded_hold_order_count = 0;
        return {
          rows: [
            {
              id: 77,
              vendor_id: state.vendor.vendor_id,
              store_connection_id: 1,
              external_order_id: "12-34567-89012",
              oms_order_id: null,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    }

    if (sql.startsWith("UPDATE dropship.dropship_vendors SET status = 'closed'")) {
      if (state.vendor) {
        state.vendor.status = "closed";
        state.vendor.standing_reason = null;
        state.vendor.paused_at = null;
        state.vendor.listing_hold_state = "held";
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE dropship.dropship_vendors SET status = 'onboarding'")) {
      if (state.vendor) {
        state.vendor.status = "onboarding";
        state.vendor.entitlement_status = "unknown";
        state.vendor.standing_reason = null;
        state.vendor.paused_at = null;
        state.vendor.listing_hold_state = "released";
        state.vendor.is_qa_test_account = true;
        state.vendor.pending_wallet_settlement = null;
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("DELETE FROM dropship.dropship_vendor_selected_variants")) {
      if (state.vendor) state.vendor.selected_variant_count = 0;
      return { rows: [], rowCount: 1 };
    }

    if (
      sql.startsWith("DELETE FROM dropship.dropship_vendor_listings")
      || sql.startsWith("UPDATE dropship.dropship_vendor_listings SET status = 'ended'")
    ) {
      if (state.vendor) state.vendor.active_listing_count = 0;
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE dropship.dropship_store_connections SET status = 'disconnected'")) {
      if (state.vendor) state.vendor.connected_store_count = 0;
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE dropship.dropship_auto_reload_settings SET enabled = false")) {
      if (state.vendor) state.vendor.auto_reload_enabled = false;
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("AS rolling_24h_topup_cents FROM dropship.dropship_audit_events")) {
      return {
        rows: [{ rolling_24h_topup_cents: state.rolling24hTopupCents }],
        rowCount: 1,
      };
    }

    if (sql.startsWith("INSERT INTO dropship.dropship_audit_events")) {
      const eventType = String(params[2] ?? "");
      if (eventType === "vendor_wallet_settlement_queued_awaiting_topup") {
        const parsedPayload = JSON.parse(String(params[6] ?? "{}")) as { topupAmountCents?: number };
        if (typeof parsedPayload.topupAmountCents === "number") {
          state.rolling24hTopupCents += parsedPayload.topupAmountCents;
        }
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("SELECT to_regclass")) {
      return { rows: [{ oid: "public.user_sessions" }], rowCount: 1 };
    }

    return { rows: [], rowCount: 1 };
  });

  const client = {
    query,
    release: vi.fn(),
  } as unknown as PoolClient;

  const pool = {
    query,
    connect: vi.fn(async () => client),
  } as unknown as Pool;

  return { pool, state };
}

function createServiceWithMockPool(
  overrides: Partial<NonNullable<MockRepoState["vendor"]>> = {},
  options?: {
    stripeFundingRows?: MockRepoState["stripeFundingRows"];
    refundStripePaymentIntent?: RefundStripePaymentIntentFn;
    inspectStripePaymentIntent?: InspectStripePaymentIntentForSettlementFn;
    getStripeUsdBalance?: GetStripeUsdBalanceForSettlementFn;
    createStripeTopup?: CreateStripeTopupFn;
    retrieveStripeTopup?: RetrieveStripeTopupFn;
    stopAcceptedOrderForCancel?: StopAcceptedOrderForCancelFn;
    maxSingleStripeTopupCents?: number;
    maxDailyStripeTopupCents?: number;
    stripeWalletSettlementEnabled?: boolean;
    autoStripeTopupsEnabled?: boolean;
  },
) {
  const { pool, state } = createMockLifecyclePool(overrides, options?.stripeFundingRows);
  const refundMock =
    options?.refundStripePaymentIntent
    ?? vi.fn(async (req) => ({
      refundId: `re_${req.paymentIntentId}`,
      amountCents: req.amountCents,
      status: "succeeded",
    }));
  const stopOrderMock: StopAcceptedOrderForCancelFn =
    options?.stopAcceptedOrderForCancel
    ?? vi.fn<StopAcceptedOrderForCancelFn>(async () => ({
      kind: "stopped" as const,
      shipments: [],
    }));
  const repository = new PgDropshipAdminVendorLifecycleRepository(pool, {
    refundStripePaymentIntent: refundMock,
    inspectStripePaymentIntent: options?.inspectStripePaymentIntent,
    getStripeUsdBalance: options?.getStripeUsdBalance,
    createStripeTopup: options?.createStripeTopup,
    retrieveStripeTopup: options?.retrieveStripeTopup,
    stopAcceptedOrderForCancel: stopOrderMock,
    maxSingleStripeTopupCents: options?.maxSingleStripeTopupCents,
    maxDailyStripeTopupCents: options?.maxDailyStripeTopupCents,
    stripeWalletSettlementEnabled: options?.stripeWalletSettlementEnabled ?? true,
    autoStripeTopupsEnabled: options?.autoStripeTopupsEnabled ?? true,
  });
  const service = new DropshipAdminVendorLifecycleService({
    repository,
    clock: { now: () => FIXED_NOW },
    logger: makeNoopLogger(),
  });
  return { service, state, refundMock, stopOrderMock };
}

describe("DropshipAdminVendorLifecycleService & Repository", () => {
  it("preserves the queued wallet and makes no Stripe calls when settlement execution is disabled", async () => {
    const queued = {
      status: "awaiting_topup",
      topupId: "tu_held",
      topupAmountCents: 3000,
      netRefundCents: 3000,
    };
    const retrieveStripeTopup = vi.fn<RetrieveStripeTopupFn>();
    const createStripeTopup = vi.fn<CreateStripeTopupFn>();
    const { service, state, refundMock } = createServiceWithMockPool({
      status: "paused",
      available_balance_cents: 3000,
      pending_wallet_settlement: queued,
    }, { stripeWalletSettlementEnabled: false, retrieveStripeTopup, createStripeTopup });
    const base = {
      vendorId: 1,
      reason: "Verify provider evidence before reattempting settlement",
      idempotencyKey: "wallet-paused-regression",
      actor: { actorType: "admin", actorId: "test-owner" },
    } as const;
    await expect(service.settleVendorWallet({ ...base, method: "stripe_refund" })).rejects.toMatchObject({
      code: "DROPSHIP_STRIPE_WALLET_SETTLEMENT_DISABLED",
    });
    await expect(service.settleVendorWallet({ ...base, method: "external_payout", externalReference: "test-reference" })).rejects.toMatchObject({
      code: "DROPSHIP_WALLET_SETTLEMENT_RECONCILIATION_REQUIRED",
    });
    expect(await service.reconcileQueuedWalletSettlements({ topupId: queued.topupId })).toMatchObject({
      scannedQueuedCount: 1, stillPendingCount: 1, settledQueuedCount: 0,
    });
    expect(state.vendor?.pending_wallet_settlement).toEqual(queued);
    expect(state.vendor?.available_balance_cents).toBe(3000);
    expect(refundMock).not.toHaveBeenCalled();
    expect(retrieveStripeTopup).not.toHaveBeenCalled();
    expect(createStripeTopup).not.toHaveBeenCalled();
  });
  it("lists partner accounts with pure cash refundable balance and 30-day post-shipment hold countdown", async () => {
    const tenDaysAgo = new Date(FIXED_NOW.getTime() - 10 * 24 * 60 * 60 * 1000);
    const { service } = createServiceWithMockPool({
      available_balance_cents: 4500,
      rewards_balance_cents: 1500,
      pending_balance_cents: 500,
      last_shipped_at: tenDaysAgo,
    });

    const result = await service.listVendors({ status: "all", page: 1, limit: 25 });
    expect(result.total).toBe(1);
    expect(result.counts.active).toBe(1);
    const item: DropshipAdminVendorSummaryItem | undefined = result.items[0];
    // available_balance_cents (W1) is pure cash; rewards_balance_cents (W3) is separate points
    expect(item?.refundableCashBalanceCents).toBe(4500);
    expect(item?.rewardsBalanceCents).toBe(1500);
    expect(item?.pendingBalanceCents).toBe(500);
    expect(item?.settlementHoldDaysRemaining).toBe(20);
  });

  it("places an active partner on operator pause and sets listing hold state to held", async () => {
    const { service, state } = createServiceWithMockPool({ status: "active" });

    const res = await service.pauseVendor({
      vendorId: 1,
      reason: "Customer requested temporary store hold during vacation",
      idempotencyKey: "pause-vendor-1-key-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    expect(res.action).toBe("pause");
    expect(res.idempotentReplay).toBe(false);
    expect(res.vendor.status).toBe("paused");
    expect(res.vendor.standingReason).toBe("operator");
    expect(res.vendor.listingHoldState).toBe("held");
    expect(
      state.executedSql.some((q) => q.sql.includes("INSERT INTO dropship.dropship_audit_events")),
    ).toBe(true);
  });

  it("rejects operator pause on closed or suspended accounts", async () => {
    const { service: closedSvc } = createServiceWithMockPool({ status: "closed" });
    await expect(
      closedSvc.pauseVendor({
        vendorId: 1,
        reason: "Attempt pause on closed",
        idempotencyKey: "pause-closed-key-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_PAUSE_INVALID_STATE" });

    const { service: suspendedSvc } = createServiceWithMockPool({ status: "suspended" });
    await expect(
      suspendedSvc.pauseVendor({
        vendorId: 1,
        reason: "Attempt pause on suspended",
        idempotencyKey: "pause-suspended-key-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_PAUSE_INVALID_STATE" });
  });

  it("resumes a paused partner to active when entitlement is active, or lapsed when entitlement is lapsed", async () => {
    const { service: activeEntSvc } = createServiceWithMockPool({
      status: "paused",
      standing_reason: "operator",
      paused_at: FIXED_NOW,
      entitlement_status: "active",
      listing_hold_state: "held",
    });

    const activeRes = await activeEntSvc.resumeVendor({
      vendorId: 1,
      reason: "Partner ready to resume live sales",
      idempotencyKey: "resume-vendor-active-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(activeRes.vendor.status).toBe("active");
    expect(activeRes.vendor.standingReason).toBeNull();
    expect(activeRes.vendor.listingHoldState).toBe("released");

    const { service: lapsedEntSvc } = createServiceWithMockPool({
      status: "paused",
      standing_reason: "operator",
      paused_at: FIXED_NOW,
      entitlement_status: "lapsed",
      listing_hold_state: "held",
    });

    const lapsedRes = await lapsedEntSvc.resumeVendor({
      vendorId: 1,
      reason: "Clear operator hold while membership remains lapsed",
      idempotencyKey: "resume-vendor-lapsed-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(lapsedRes.vendor.status).toBe("lapsed");
    expect(lapsedRes.vendor.listingHoldState).toBe("held");
  });

  it("suspends a partner for cause: revokes OAuth tokens, rejects unfunded payment-hold orders, and leaves funded warehouse orders shipping", async () => {
    const { service, state } = createServiceWithMockPool({
      status: "active",
      connected_store_count: 1,
      auto_reload_enabled: true,
      in_flight_order_count: 2, // 1 funded warehouse order + 1 unfunded payment_hold
      unfunded_hold_order_count: 1,
    });

    const res = await service.suspendVendor({
      vendorId: 1,
      reason: "Terms of service violation",
      idempotencyKey: "suspend-vendor-1-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    expect(res.vendor.status).toBe("suspended");
    expect(res.vendor.connectedStoreCount).toBe(0);
    expect(res.vendor.autoReloadEnabled).toBe(false);
    expect(res.vendor.unfundedHoldOrderCount).toBe(0);
    expect(res.vendor.inFlightOrderCount).toBe(1);
    expect(
      state.executedSql.some((q) =>
        q.sql.includes("UPDATE dropship.dropship_order_intake AS oi SET status = 'rejected'"),
      ),
    ).toBe(true);
  });

  it("enforces 30-day post-shipment hold on wallet settlement unless waived, then refunds LIFO across Stripe PaymentIntents", async () => {
    const fiveDaysAgo = new Date(FIXED_NOW.getTime() - 5 * 24 * 60 * 60 * 1000);
    const { service, refundMock } = createServiceWithMockPool(
      {
        status: "suspended",
        in_flight_order_count: 0,
        open_rma_count: 0,
        available_balance_cents: 3500,
        pending_balance_cents: 0,
        rewards_balance_cents: 0,
        last_shipped_at: fiveDaysAgo,
      },
      {
        stripeFundingRows: [
          {
            funding_ledger_id: 202,
            payment_intent_id: "pi_newest",
            credited_cents: 2000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
          {
            funding_ledger_id: 201,
            payment_intent_id: "pi_older",
            credited_cents: 2500,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
        ],
      },
    );

    await expect(
      service.settleVendorWallet({
        vendorId: 1,
        method: "stripe_refund",
        waiveReturnWindowHold: false,
        reason: "Attempt early wallet refund without waiver",
        idempotencyKey: "settle-blocked-hold-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_RETURN_WINDOW_HOLD_ACTIVE" });

    const settled = await service.settleVendorWallet({
      vendorId: 1,
      method: "stripe_refund",
      waiveReturnWindowHold: true,
      reason: "Approved early goodwill wallet settlement",
      idempotencyKey: "settle-waived-hold-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    expect(settled.action).toBe("settle_wallet");
    expect(settled.vendor.availableBalanceCents).toBe(0);
    expect(settled.vendor.refundableCashBalanceCents).toBe(0);
    expect(refundMock).toHaveBeenCalledTimes(2);
    expect(refundMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ paymentIntentId: "pi_newest", amountCents: 2000 }),
    );
    expect(refundMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ paymentIntentId: "pi_older", amountCents: 1500 }),
    );
  });

  it("blocks permanent closure when in-flight orders, open RMAs, unrefunded cash, or active 30-day return hold remain", async () => {
    const { service: orderBlocked } = createServiceWithMockPool({ in_flight_order_count: 2 });
    await expect(
      orderBlocked.closeVendor({
        vendorId: 1,
        reason: "Close account with open orders",
        idempotencyKey: "close-blocked-orders-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_CLOSE_BLOCKED" });

    const { service: cashBlocked } = createServiceWithMockPool({
      available_balance_cents: 800,
      rewards_balance_cents: 800,
    });
    await expect(
      cashBlocked.closeVendor({
        vendorId: 1,
        reason: "Close account with $8.00 unrefunded cash",
        idempotencyKey: "close-blocked-cash-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_CLOSE_BLOCKED" });

    const recentShip = new Date(FIXED_NOW.getTime() - 3 * 24 * 60 * 60 * 1000);
    const { service: holdBlocked } = createServiceWithMockPool({
      available_balance_cents: 0,
      last_shipped_at: recentShip,
    });
    await expect(
      holdBlocked.closeVendor({
        vendorId: 1,
        waiveReturnWindowHold: false,
        reason: "Close account inside 30d buyer return window",
        idempotencyKey: "close-blocked-hold-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_CLOSE_BLOCKED" });
  });

  it("allows permanent closure once cash is $0 and 30-day window has cleared without deleting ledgers", async () => {
    const fortyDaysAgo = new Date(FIXED_NOW.getTime() - 40 * 24 * 60 * 60 * 1000);
    const { service, state } = createServiceWithMockPool({
      status: "suspended",
      in_flight_order_count: 0,
      open_rma_count: 0,
      available_balance_cents: 0,
      rewards_balance_cents: 0,
      pending_balance_cents: 0,
      last_shipped_at: fortyDaysAgo,
    });

    const res = await service.closeVendor({
      vendorId: 1,
      reason: "Permanent offboarding after 30-day return window cleared",
      idempotencyKey: "close-settled-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    expect(res.vendor.status).toBe("closed");
    expect(
      state.executedSql.some((q) => q.sql.includes("DELETE FROM dropship.dropship_wallet_ledger")),
    ).toBe(false);
    expect(
      state.executedSql.some((q) => q.sql.includes("DELETE FROM dropship.dropship_vendors")),
    ).toBe(false);
    expect(
      state.executedSql.some((q) => q.sql.includes("DELETE FROM dropship.dropship_passkey_credentials")),
    ).toBe(true);
  });

  it("fences Reset Test (QA) behind QA Test Mode, then resets to clean onboarding while preserving QA Test Mode & ledgers", async () => {
    const { service, state } = createServiceWithMockPool({
      status: "lapsed",
      is_qa_test_account: false,
      selected_variant_count: 62,
      active_listing_count: 9,
      connected_store_count: 1,
      total_store_count: 1,
      auto_reload_enabled: true,
    });

    await expect(
      service.resetTestVendor({
        vendorId: 1,
        confirmation: "RESET",
        reason: "Attempt QA reset on non-QA customer account",
        idempotencyKey: "reset-blocked-non-qa-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_NOT_QA_TEST_ACCOUNT" });

    const qaEnabled = await service.setQaTestMode({
      vendorId: 1,
      enabled: true,
      reason: "Designate founder test partner account",
      idempotencyKey: "enable-qa-mode-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(qaEnabled.vendor.isQaTestAccount).toBe(true);

    const res = await service.resetTestVendor({
      vendorId: 1,
      confirmation: "RESET",
      reason: "Pre-launch QA walkthrough reset",
      idempotencyKey: "reset-test-vendor-1-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    expect(res.action).toBe("reset_test");
    expect(res.vendor.status).toBe("onboarding");
    expect(res.vendor.isQaTestAccount).toBe(true);
    expect(res.vendor.selectedVariantCount).toBe(0);
    expect(res.vendor.activeListingCount).toBe(0);
    expect(res.vendor.connectedStoreCount).toBe(0);
    expect(res.vendor.totalStoreCount).toBe(1);
    expect(
      state.executedSql.some((q) => q.sql.includes("DELETE FROM dropship.dropship_wallet_ledger")),
    ).toBe(false);
  });

  it("cancels unshipped QA test orders (refunding wallet debits) and closes open test RMAs when cancelOpenTestOrdersAndRmas is checked", async () => {
    const nonQaStopMock = vi.fn(async () => ({ kind: "stopped" as const, shipments: [] }));
    const { service: nonQaSvc } = createServiceWithMockPool(
      {
        status: "lapsed",
        is_qa_test_account: false,
        in_flight_order_count: 2,
        open_rma_count: 2,
      },
      { stopAcceptedOrderForCancel: nonQaStopMock },
    );

    await expect(
      nonQaSvc.resetTestVendor({
        vendorId: 1,
        confirmation: "RESET",
        cancelOpenTestOrdersAndRmas: true,
        reason: "Attempt QA order cancel on non-QA customer account",
        idempotencyKey: "reset-non-qa-orders-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_NOT_QA_TEST_ACCOUNT" });
    expect(nonQaStopMock).not.toHaveBeenCalled();

    const { service, stopOrderMock } = createServiceWithMockPool({
      status: "lapsed",
      is_qa_test_account: true,
      in_flight_order_count: 2, // 1 unfunded hold + 1 accepted order ($14.24 debit)
      unfunded_hold_order_count: 1,
      open_rma_count: 2,
      available_balance_cents: 18576,
    });

    await expect(
      service.resetTestVendor({
        vendorId: 1,
        confirmation: "RESET",
        cancelOpenTestOrdersAndRmas: false,
        reason: "Reset without checking cancel checkbox",
        idempotencyKey: "reset-unchecked-orders-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_TEST_RESET_ACTIVE_ORDERS_BLOCKED" });

    const res = await service.resetTestVendor({
      vendorId: 1,
      confirmation: "RESET",
      cancelOpenTestOrdersAndRmas: true,
      reason: "Full pre-launch QA wipe including smoke orders and RMAs",
      idempotencyKey: "reset-with-orders-rmas-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    expect(stopOrderMock).toHaveBeenCalledWith({ omsOrderId: 4001, intakeId: 901 });
    expect(res.vendor.status).toBe("onboarding");
    expect(res.vendor.inFlightOrderCount).toBe(0);
    expect(res.vendor.openRmaCount).toBe(0);
    // $185.76 + $14.24 refunded from stopped accepted test order = $200.00 ready for Settle Wallet!
    expect(res.vendor.availableBalanceCents).toBe(20000);
    expect(res.vendor.refundableCashBalanceCents).toBe(20000);
  });

  it("blocks QA order auto-cancel if OMS reports a bought carrier label or shipped status", async () => {
    const { service } = createServiceWithMockPool(
      {
        status: "lapsed",
        is_qa_test_account: true,
        in_flight_order_count: 1,
        unfunded_hold_order_count: 0,
      },
      {
        stopAcceptedOrderForCancel: vi.fn<StopAcceptedOrderForCancelFn>(async () => ({
          kind: "not_stopped" as const,
          shipments: [{ id: 12, status: "labeled", hadTracking: true, mode: "untouched", reason: "labeled" }],
        })),
      },
    );

    await expect(
      service.resetTestVendor({
        vendorId: 1,
        confirmation: "RESET",
        cancelOpenTestOrdersAndRmas: true,
        reason: "Attempt auto-cancel on order with live carrier label",
        idempotencyKey: "reset-labeled-blocked-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_QA_RESET_ORDER_STOP_BLOCKED" });
  });

  it("replays idempotent commands cleanly and rejects conflicting payloads on the same idempotencyKey", async () => {
    const { service } = createServiceWithMockPool({ status: "active" });

    const first = await service.pauseVendor({
      vendorId: 1,
      reason: "Operator maintenance pause",
      idempotencyKey: "idem-pause-key-123",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(first.idempotentReplay).toBe(false);

    const replay = await service.pauseVendor({
      vendorId: 1,
      reason: "Operator maintenance pause",
      idempotencyKey: "idem-pause-key-123",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.vendor.status).toBe("paused");

    await expect(
      service.pauseVendor({
        vendorId: 1,
        reason: "Different reason with same key",
        idempotencyKey: "idem-pause-key-123",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_IDEMPOTENCY_CONFLICT" });
  });

  it("throws DROPSHIP_VENDOR_NOT_FOUND when vendor does not exist", async () => {
    const { pool, state } = createMockLifecyclePool();
    state.vendor = null;
    const service = new DropshipAdminVendorLifecycleService({
      repository: new PgDropshipAdminVendorLifecycleRepository(pool),
      clock: { now: () => FIXED_NOW },
      logger: makeNoopLogger(),
    });

    await expect(
      service.pauseVendor({
        vendorId: 999,
        reason: "Missing vendor test",
        idempotencyKey: `missing-${createHash("md5").update("999").digest("hex")}`,
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toBeInstanceOf(DropshipError);
  });

  it("handles 180-day ACH expiration cleanly: blocks blind Stripe-only refund, supports partial Stripe refund, and supports 1-step split_stripe_and_external settlement", async () => {
    const thirtyDaysAgo = new Date(FIXED_NOW.getTime() - 30 * 24 * 60 * 60 * 1000);
    const twoHundredFortyDaysAgo = new Date(FIXED_NOW.getTime() - 240 * 24 * 60 * 60 * 1000);
    const { service, refundMock } = createServiceWithMockPool(
      {
        status: "onboarding",
        in_flight_order_count: 0,
        open_rma_count: 0,
        available_balance_cents: 120000, // $1,200.00 ($300 <180d + $900 >=180d)
        pending_balance_cents: 0,
        rewards_balance_cents: 0,
        last_shipped_at: null,
      },
      {
        stripeFundingRows: [
          {
            funding_ledger_id: 302,
            payment_intent_id: "pi_recent_ach",
            rail: "stripe_ach",
            created_at: thirtyDaysAgo,
            settled_at: thirtyDaysAgo,
            credited_cents: 30000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
          {
            funding_ledger_id: 301,
            payment_intent_id: "pi_expired_ach_240d",
            rail: "stripe_ach",
            created_at: twoHundredFortyDaysAgo,
            settled_at: twoHundredFortyDaysAgo,
            credited_cents: 200000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
        ],
      },
    );

    const preview = await service.previewVendorWalletSettlement({ vendorId: 1 });
    expect(preview.stripeEligibleCashCents).toBe(30000);
    expect(preview.externalRequiredCashCents).toBe(90000);
    expect(preview.recommendedMethod).toBe("split_stripe_and_external");
    expect(preview.slices[0]?.eligibility).toBe("eligible");
    expect(preview.slices[1]?.eligibility).toBe("expired_ach_180d");

    // 1. Plain stripe_refund refuses upfront BEFORE calling Stripe on Slice 1 (zero split-brain!)
    await expect(
      service.settleVendorWallet({
        vendorId: 1,
        method: "stripe_refund",
        reason: "Attempt full Stripe refund across >180d ACH deposit",
        idempotencyKey: "settle-180d-blocked-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_WALLET_STRIPE_REFUND_CAPACITY_INSUFFICIENT" });
    expect(refundMock).not.toHaveBeenCalled();

    // 2. Simultaneous split_stripe_and_external refunds $300 via Stripe + records $900 external ACH to $0.00
    const splitSettled = await service.settleVendorWallet({
      vendorId: 1,
      method: "split_stripe_and_external",
      externalReference: "ach_chase_20261214_900",
      reason: "Close split-age wallet: $300 Stripe + $900 external ACH",
      idempotencyKey: "settle-180d-split-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(refundMock).toHaveBeenCalledTimes(1);
    expect(refundMock).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntentId: "pi_recent_ach", amountCents: 30000 }),
    );
    expect(splitSettled.vendor.availableBalanceCents).toBe(0);
    expect(splitSettled.vendor.refundableCashBalanceCents).toBe(0);
  });

  it("supports two-step partial Stripe refund (allowPartialStripeOnly) leaving >180d remainder in wallet for later External Payout", async () => {
    const thirtyDaysAgo = new Date(FIXED_NOW.getTime() - 30 * 24 * 60 * 60 * 1000);
    const twoHundredDaysAgo = new Date(FIXED_NOW.getTime() - 200 * 24 * 60 * 60 * 1000);
    const { service, refundMock } = createServiceWithMockPool(
      {
        status: "paused",
        available_balance_cents: 120000,
      },
      {
        stripeFundingRows: [
          {
            funding_ledger_id: 402,
            payment_intent_id: "pi_recent_300",
            rail: "stripe_ach",
            created_at: thirtyDaysAgo,
            settled_at: thirtyDaysAgo,
            credited_cents: 30000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
          {
            funding_ledger_id: 401,
            payment_intent_id: "pi_old_200d",
            rail: "stripe_ach",
            created_at: twoHundredDaysAgo,
            settled_at: twoHundredDaysAgo,
            credited_cents: 150000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
        ],
      },
    );

    const step1 = await service.settleVendorWallet({
      vendorId: 1,
      method: "stripe_refund",
      allowPartialStripeOnly: true,
      reason: "Step 1: refund eligible $300 Stripe portion now",
      idempotencyKey: "settle-partial-step1-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(refundMock).toHaveBeenCalledTimes(1);
    expect(step1.vendor.availableBalanceCents).toBe(90000);

    const step2 = await service.settleVendorWallet({
      vendorId: 1,
      method: "external_payout",
      externalReference: "check_1099",
      reason: "Step 2: mail check for >180d ACH portion",
      idempotencyKey: "settle-partial-step2-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(step2.vendor.availableBalanceCents).toBe(0);
  });

  it("enforces 14-day newly-settled ACH cooling hold even when 0 orders shipped, unless waiveAchCoolingHold is checked", async () => {
    const fiveDaysAgo = new Date(FIXED_NOW.getTime() - 5 * 24 * 60 * 60 * 1000);
    const { service } = createServiceWithMockPool(
      {
        status: "onboarding",
        in_flight_order_count: 0,
        open_rma_count: 0,
        available_balance_cents: 300000,
        last_shipped_at: null,
      },
      {
        stripeFundingRows: [
          {
            funding_ledger_id: 501,
            payment_intent_id: "pi_fresh_ach_5d",
            rail: "stripe_ach",
            created_at: fiveDaysAgo,
            settled_at: fiveDaysAgo,
            credited_cents: 300000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
        ],
      },
    );

    await expect(
      service.settleVendorWallet({
        vendorId: 1,
        method: "stripe_refund",
        waiveAchCoolingHold: false,
        reason: "Attempt cash-out on 5-day-old ACH deposit with 0 orders",
        idempotencyKey: "settle-fresh-ach-blocked-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_FRESH_ACH_HOLD_ACTIVE" });

    const settled = await service.settleVendorWallet({
      vendorId: 1,
      method: "stripe_refund",
      waiveAchCoolingHold: true,
      reason: "Admin-verified trusted partner fresh ACH refund waiver",
      idempotencyKey: "settle-fresh-ach-waived-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(settled.vendor.availableBalanceCents).toBe(0);
  });

  it("prevents Postgres/Stripe split-brain if Slice 1 succeeds on Stripe and Slice 2 fails mid-flight", async () => {
    const fortyDaysAgo = new Date(FIXED_NOW.getTime() - 40 * 24 * 60 * 60 * 1000);
    const slice2FailingMock = vi.fn<RefundStripePaymentIntentFn>(async (req) => {
      if (req.paymentIntentId === "pi_slice_2") {
        throw new DropshipError(
          "DROPSHIP_STRIPE_REFUND_REJECTED",
          "Stripe refused refund of $15.00 on pi_slice_2 (insufficient_funds): Insufficient Stripe balance.",
          { paymentIntentId: "pi_slice_2", stripeCode: "insufficient_funds", retryable: false },
        );
      }
      return {
        refundId: "re_slice_1",
        amountCents: req.amountCents,
        status: "succeeded",
      };
    });

    const { service } = createServiceWithMockPool(
      {
        status: "paused",
        available_balance_cents: 3500,
      },
      {
        refundStripePaymentIntent: slice2FailingMock,
        stripeFundingRows: [
          {
            funding_ledger_id: 602,
            payment_intent_id: "pi_slice_1",
            rail: "stripe_card",
            created_at: fortyDaysAgo,
            settled_at: fortyDaysAgo,
            credited_cents: 2000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
          {
            funding_ledger_id: 601,
            payment_intent_id: "pi_slice_2",
            rail: "stripe_ach",
            created_at: fortyDaysAgo,
            settled_at: fortyDaysAgo,
            credited_cents: 2000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
        ],
      },
    );

    const outcome = await service.settleVendorWallet({
      vendorId: 1,
      method: "stripe_refund",
      reason: "Multi-slice settlement where slice 2 hits balance cap",
      idempotencyKey: "settle-partial-commit-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    // Slice 1 ($20.00) was committed to ledger so W1 stays in sync with Stripe; $15.00 remains!
    expect(outcome.vendor.availableBalanceCents).toBe(1500);
    expect(outcome.partialWarning).toContain("pi_slice_2");
  });

  it("skips deposits already refunded in Stripe Dashboard, auto-queues a shortfall bank pull without premature ledger zeroing, and auto-completes the refund once the top-up settles", async () => {
    const seventyEightDaysAgo = new Date(FIXED_NOW.getTime() - 78 * 24 * 60 * 60 * 1000);
    let stripeAvailableUsdCents = 0;
    let topupStatus: "pending" | "succeeded" = "pending";
    const topupMock = vi.fn<CreateStripeTopupFn>(async (req) => ({
      topupId: "tu_live_18576",
      amountCents: req.amountCents,
      status: topupStatus,
      expectedAvailabilityAt: new Date("2026-12-16T12:00:00.000Z"),
    }));
    const retrieveTopupMock = vi.fn<RetrieveStripeTopupFn>(async ({ topupId }) => ({
      topupId,
      amountCents: 18427,
      status: topupStatus,
      expectedAvailabilityAt: new Date("2026-12-16T12:00:00.000Z"),
    }));

    const { service, refundMock } = createServiceWithMockPool(
      {
        status: "onboarding",
        available_balance_cents: 18576,
      },
      {
        createStripeTopup: topupMock,
        retrieveStripeTopup: retrieveTopupMock,
        getStripeUsdBalance: async () => ({ availableUsdCents: stripeAvailableUsdCents, pendingUsdCents: 0 }),
        inspectStripePaymentIntent: async ({ paymentIntentId }) => {
          if (paymentIntentId === "pi_dashboard_refunded") {
            return {
              paymentIntentId,
              status: "already_refunded",
              rail: "stripe_card",
              displayLabel: "Amex ending in 6800",
              createdAt: seventyEightDaysAgo,
              capturedCents: 10000,
              alreadyRefundedCents: 10000,
              stripeRemainingCents: 0,
              detail: "Already fully refunded in Stripe.",
            };
          }
          return {
            paymentIntentId,
            status: "eligible",
            rail: "stripe_ach",
            displayLabel: "JPMORGAN CHASE BANK, NA ending in 5990",
            createdAt: seventyEightDaysAgo,
            capturedCents: 20000,
            alreadyRefundedCents: 0,
            stripeRemainingCents: 20000,
            stripeProcessingFeeCents: 160,
            unrecoveredDepositFeeCents: 160,
            detail: null,
          };
        },
        stripeFundingRows: [
          {
            funding_ledger_id: 702,
            payment_intent_id: "pi_dashboard_refunded",
            rail: "stripe_card",
            created_at: seventyEightDaysAgo,
            settled_at: seventyEightDaysAgo,
            credited_cents: 10000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
          {
            funding_ledger_id: 701,
            payment_intent_id: "pi_chase_ach_5990",
            rail: "stripe_ach",
            created_at: seventyEightDaysAgo,
            settled_at: seventyEightDaysAgo,
            credited_cents: 20000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
        ],
      },
    );

    const preview = await service.previewVendorWalletSettlement({ vendorId: 1 });
    expect(preview.stripeEligibleCashCents).toBe(18576);
    expect(preview.netStripeRefundCents).toBe(18427);
    expect(preview.achBalanceShortfallCents).toBe(18427);

    // 1-click Settle Wallet while Stripe balance is $0 automatically pulls $184.27 into Stripe
    // and queues the vendor refund WITHOUT prematurely zeroing the vendor's wallet ledger!
    const queued = await service.settleVendorWallet({
      vendorId: 1,
      method: "stripe_refund",
      authorizeBankMandate: true,
      mandateAcceptance: { ipAddress: "203.0.113.10", userAgent: "Mozilla/5.0 Admin" },
      reason: "Settle wallet skipping dashboard-refunded pi",
      idempotencyKey: "settle-skip-dash-refund-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(queued.settlementQueued).toBe(true);
    expect(topupMock).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 18427,
        vendorId: 1,
        mandateAcceptance: { ipAddress: "203.0.113.10", userAgent: "Mozilla/5.0 Admin" },
      }),
    );
    expect(refundMock).not.toHaveBeenCalled();
    expect(queued.vendor.availableBalanceCents).toBe(18576);
    expect(queued.vendor.pendingWalletSettlement).toMatchObject({
      status: "awaiting_topup",
      topupId: "tu_live_18576",
      topupAmountCents: 18427,
      netRefundCents: 18427,
    });

    // While top-up is still pending, reconciliation leaves wallet intact — EVEN IF another vendor's
    // deposit temporarily adds $500.00 of shared cash into Card Shellz's Stripe balance!
    stripeAvailableUsdCents = 50000;
    const stillWaiting = await service.reconcileQueuedWalletSettlements({ topupId: "tu_live_18576" });
    expect(stillWaiting.stillPendingCount).toBe(1);
    expect(stillWaiting.settledQueuedCount).toBe(0);
    expect(refundMock).not.toHaveBeenCalled();

    // Clicking Settle Wallet again while tu_live_18576 is still pending also refuses to spend shared cash or double-pull!
    const secondClickWhilePending = await service.settleVendorWallet({
      vendorId: 1,
      method: "stripe_refund",
      reason: "Second admin click while linked topup still pending",
      idempotencyKey: "settle-skip-dash-refund-002",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(secondClickWhilePending.settlementQueued).toBe(true);
    expect(topupMock).toHaveBeenCalledTimes(1);
    expect(refundMock).not.toHaveBeenCalled();

    // Once Stripe topup.succeeded fires (or hourly sweep detects settled funds), refund executes & wallet zeroes!
    topupStatus = "succeeded";
    stripeAvailableUsdCents = 18427;
    const completed = await service.reconcileQueuedWalletSettlements({ topupId: "tu_live_18576" });
    expect(completed.settledQueuedCount).toBe(1);
    expect(refundMock).toHaveBeenCalledTimes(1);
    expect(refundMock).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntentId: "pi_chase_ach_5990", amountCents: 18427 }),
    );

    const listedAfter = await service.listVendors({});
    expect(listedAfter.items[0]?.availableBalanceCents).toBe(0);
    expect(listedAfter.items[0]?.pendingWalletSettlement).toBeNull();
  });

  it("blocks manual external_payout zeroing on real customer wallets refundable via Stripe, and fences no-transfer wallet wipes strictly to QA Reset", async () => {
    const fortyDaysAgo = new Date(FIXED_NOW.getTime() - 40 * 24 * 60 * 60 * 1000);
    const { service } = createServiceWithMockPool(
      {
        status: "lapsed",
        is_qa_test_account: false,
        available_balance_cents: 18576,
      },
      {
        stripeFundingRows: [
          {
            funding_ledger_id: 901,
            payment_intent_id: "pi_prod_customer_ach",
            rail: "stripe_ach",
            created_at: fortyDaysAgo,
            settled_at: fortyDaysAgo,
            credited_cents: 20000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
        ],
      },
    );

    await expect(
      service.settleVendorWallet({
        vendorId: 1,
        method: "external_payout",
        externalReference: "fake-manual-zero",
        reason: "Attempt to zero real customer wallet without moving money",
        idempotencyKey: "block-fake-external-zero-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_EXTERNAL_PAYOUT_RESTRICTED" });

    await expect(
      service.resetTestVendor({
        vendorId: 1,
        confirmation: "RESET",
        wipeTestWalletBalance: true,
        reason: "Attempt QA wipe on real customer",
        idempotencyKey: "block-qa-wipe-real-customer-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_NOT_QA_TEST_ACCOUNT" });

    // Enabling QA Test Mode unlocks the explicit 1-step QA test wallet balance wipe inside Reset Test (QA).
    await service.setQaTestMode({
      vendorId: 1,
      enabled: true,
      reason: "Enable QA test mode on internal test account",
      idempotencyKey: "enable-qa-for-wallet-wipe-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    const qaReset = await service.resetTestVendor({
      vendorId: 1,
      confirmation: "RESET",
      wipeTestWalletBalance: true,
      reason: "Internal QA test reset with test balance wipe",
      idempotencyKey: "qa-reset-with-wallet-wipe-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(qaReset.vendor.isQaTestAccount).toBe(true);
    expect(qaReset.vendor.availableBalanceCents).toBe(0);
    expect(qaReset.summary).toContain("QA test wallet wiped to $0.00 ($185.76 cash)");
  });

  it("deducts pro-rated unrecovered Stripe processing fees from the vendor's refund payout by default, and allows explicit goodwill waiver", async () => {
    const seventyEightDaysAgo = new Date(FIXED_NOW.getTime() - 78 * 24 * 60 * 60 * 1000);
    // $200.00 ACH deposit (20000 cents) where Stripe charged Card Shellz $1.60 (160 cents = 0.8% ACH fee).
    // Vendor spent $14.24 on orders -> $185.76 (18576 cents) unused balance left.
    // Pro-rated fee on unused portion: roundHalfUp(160 * 18576, 20000) = 149 cents ($1.49).
    // Net refund sent to vendor via Stripe: 18576 - 149 = 18427 cents ($184.27).
    const { service, refundMock } = createServiceWithMockPool(
      {
        status: "onboarding",
        available_balance_cents: 18576,
      },
      {
        getStripeUsdBalance: async () => ({ availableUsdCents: 0, pendingUsdCents: 0 }),
        inspectStripePaymentIntent: async ({ paymentIntentId }) => ({
          paymentIntentId,
          status: "eligible",
          rail: "stripe_ach",
          displayLabel: "JPMORGAN CHASE BANK, NA ending in 5990",
          createdAt: seventyEightDaysAgo,
          capturedCents: 20000,
          alreadyRefundedCents: 0,
          stripeRemainingCents: 20000,
          stripeProcessingFeeCents: 160,
          unrecoveredDepositFeeCents: 160,
          detail: null,
        }),
        stripeFundingRows: [
          {
            funding_ledger_id: 801,
            payment_intent_id: "pi_chase_ach_fee_test",
            rail: "stripe_ach",
            created_at: seventyEightDaysAgo,
            settled_at: seventyEightDaysAgo,
            credited_cents: 20000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
        ],
      },
    );

    const previewDefault = await service.previewVendorWalletSettlement({ vendorId: 1 });
    expect(previewDefault.availableBalanceCents).toBe(18576);
    expect(previewDefault.totalDeductedFeeCents).toBe(149);
    expect(previewDefault.netPayoutToVendorCents).toBe(18427);
    expect(previewDefault.netStripeRefundCents).toBe(18427);
    expect(previewDefault.achBalanceShortfallCents).toBe(18427);

    const previewWaived = await service.previewVendorWalletSettlement({
      vendorId: 1,
      waiveProcessingFee: true,
    });
    expect(previewWaived.totalDeductedFeeCents).toBe(0);
    expect(previewWaived.netPayoutToVendorCents).toBe(18576);

    const settled = await service.settleVendorWallet({
      vendorId: 1,
      method: "stripe_refund",
      waiveProcessingFee: false,
      reason: "Close account deducting unrecovered Stripe processing fee",
      idempotencyKey: "settle-deduct-fee-18576",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    // Stripe refund sends $184.27 (18427 cents) while vendor wallet zeroes out cleanly from $185.76 -> $0.00!
    expect(refundMock).toHaveBeenCalledTimes(1);
    expect(refundMock).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentIntentId: "pi_chase_ach_fee_test",
        amountCents: 18427,
      }),
    );
    expect(settled.vendor.availableBalanceCents).toBe(0);
    expect(settled.summary).toContain("$184.27 sent via 1 Stripe refund(s)");
    expect(settled.summary).toContain("after deducting $1.49 Stripe processing fee");
  });

  it("halts automatic bank pulls when the single-transfer or rolling 24-hour circuit breaker cap is exceeded", async () => {
    const fortyDaysAgo = new Date(FIXED_NOW.getTime() - 40 * 24 * 60 * 60 * 1000);
    const topupMock = vi.fn<CreateStripeTopupFn>(async (req) => ({
      topupId: "tu_capped",
      amountCents: req.amountCents,
      status: "pending",
      expectedAvailabilityAt: null,
    }));

    const { service: singleCapSvc } = createServiceWithMockPool(
      {
        status: "lapsed",
        available_balance_cents: 150000, // $1,500.00 > $1,000.00 single-pull cap
      },
      {
        createStripeTopup: topupMock,
        maxSingleStripeTopupCents: 100000,
        maxDailyStripeTopupCents: 250000,
        getStripeUsdBalance: async () => ({ availableUsdCents: 0, pendingUsdCents: 0 }),
        inspectStripePaymentIntent: async ({ paymentIntentId }) => ({
          paymentIntentId,
          status: "eligible",
          rail: "stripe_ach",
          displayLabel: "Chase ending in 5990",
          createdAt: fortyDaysAgo,
          capturedCents: 150000,
          alreadyRefundedCents: 0,
          stripeRemainingCents: 150000,
          detail: null,
        }),
        stripeFundingRows: [
          {
            funding_ledger_id: 990,
            payment_intent_id: "pi_large_ach",
            rail: "stripe_ach",
            created_at: fortyDaysAgo,
            settled_at: fortyDaysAgo,
            credited_cents: 150000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
        ],
      },
    );

    await expect(
      singleCapSvc.settleVendorWallet({
        vendorId: 1,
        method: "stripe_refund",
        reason: "Attempt single auto-pull above $1,000 cap",
        idempotencyKey: "circuit-breaker-single-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_STRIPE_TOPUP_CIRCUIT_BREAKER_TRIPPED" });
    expect(topupMock).not.toHaveBeenCalled();

    const { service: dailyCapSvc, state } = createServiceWithMockPool(
      {
        status: "lapsed",
        available_balance_cents: 60000, // $600.00
      },
      {
        createStripeTopup: topupMock,
        maxSingleStripeTopupCents: 100000,
        maxDailyStripeTopupCents: 250000, // $2,500.00 daily cap
        getStripeUsdBalance: async () => ({ availableUsdCents: 0, pendingUsdCents: 0 }),
        inspectStripePaymentIntent: async ({ paymentIntentId }) => ({
          paymentIntentId,
          status: "eligible",
          rail: "stripe_ach",
          displayLabel: "Chase ending in 5990",
          createdAt: fortyDaysAgo,
          capturedCents: 60000,
          alreadyRefundedCents: 0,
          stripeRemainingCents: 60000,
          detail: null,
        }),
        stripeFundingRows: [
          {
            funding_ledger_id: 991,
            payment_intent_id: "pi_daily_cap_ach",
            rail: "stripe_ach",
            created_at: fortyDaysAgo,
            settled_at: fortyDaysAgo,
            credited_cents: 60000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
        ],
      },
    );
    state.rolling24hTopupCents = 210000; // $2,100 already pulled in last 24h -> +$600 = $2,700 > $2,500!

    await expect(
      dailyCapSvc.settleVendorWallet({
        vendorId: 1,
        method: "stripe_refund",
        reason: "Attempt auto-pull pushing 24h total past $2,500 cap",
        idempotencyKey: "circuit-breaker-daily-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_STRIPE_TOPUP_CIRCUIT_BREAKER_TRIPPED" });
    expect(topupMock).not.toHaveBeenCalled();
  });

  it("preserves both Stripe and external payout legs on a queued split_stripe_and_external settlement and never auto-starts unattended refunds", async () => {
    const thirtyDaysAgo = new Date(FIXED_NOW.getTime() - 30 * 24 * 60 * 60 * 1000);
    const twoHundredDaysAgo = new Date(FIXED_NOW.getTime() - 200 * 24 * 60 * 60 * 1000);
    let stripeAvailableUsdCents = 0;
    let topupStatus: "pending" | "succeeded" = "pending";
    const topupMock = vi.fn<CreateStripeTopupFn>(async (req) => ({
      topupId: "tu_split_300",
      amountCents: req.amountCents,
      status: topupStatus,
      expectedAvailabilityAt: new Date("2026-12-18T12:00:00.000Z"),
    }));
    const retrieveTopupMock = vi.fn<RetrieveStripeTopupFn>(async ({ topupId }) => ({
      topupId,
      amountCents: 30000,
      status: topupStatus,
      expectedAvailabilityAt: new Date("2026-12-18T12:00:00.000Z"),
    }));

    const { service, refundMock } = createServiceWithMockPool(
      {
        status: "lapsed",
        is_qa_test_account: false,
        available_balance_cents: 120000, // $300 <180d ACH + $900 >=180d ACH
      },
      {
        createStripeTopup: topupMock,
        retrieveStripeTopup: retrieveTopupMock,
        getStripeUsdBalance: async () => ({ availableUsdCents: stripeAvailableUsdCents, pendingUsdCents: 0 }),
        inspectStripePaymentIntent: async ({ paymentIntentId }) => ({
          paymentIntentId,
          status: "eligible",
          rail: "stripe_ach",
          displayLabel: "Chase ending in 5990",
          createdAt: paymentIntentId === "pi_recent_300" ? thirtyDaysAgo : twoHundredDaysAgo,
          capturedCents: paymentIntentId === "pi_recent_300" ? 30000 : 100000,
          alreadyRefundedCents: 0,
          stripeRemainingCents: paymentIntentId === "pi_recent_300" ? 30000 : 100000,
          detail: null,
        }),
        stripeFundingRows: [
          {
            funding_ledger_id: 1002,
            payment_intent_id: "pi_recent_300",
            rail: "stripe_ach",
            created_at: thirtyDaysAgo,
            settled_at: thirtyDaysAgo,
            credited_cents: 30000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
          {
            funding_ledger_id: 1001,
            payment_intent_id: "pi_expired_200d",
            rail: "stripe_ach",
            created_at: twoHundredDaysAgo,
            settled_at: twoHundredDaysAgo,
            credited_cents: 100000,
            reversed_cents: 0,
            previously_refunded_cents: 0,
          },
        ],
      },
    );

    // 1. Background maintenance sweep NEVER auto-starts a refund or bank pull on an inactive account without an Admin click!
    const unattendedSweep = await service.reconcileQueuedWalletSettlements({});
    expect(unattendedSweep.scannedQueuedCount).toBe(0);
    expect(unattendedSweep.settledQueuedCount).toBe(0);
    expect(topupMock).not.toHaveBeenCalled();
    expect(refundMock).not.toHaveBeenCalled();

    // 2. Split settlement without externalReference is rejected BEFORE pulling any Stripe top-up!
    await expect(
      service.settleVendorWallet({
        vendorId: 1,
        method: "split_stripe_and_external",
        reason: "Missing external reference on split",
        idempotencyKey: "split-missing-ext-ref-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_WALLET_EXTERNAL_PAYOUT_REFERENCE_REQUIRED" });
    expect(topupMock).not.toHaveBeenCalled();

    // 3. Valid split settlement queues $300 Stripe bank pull AND preserves method + externalReference!
    const queuedSplit = await service.settleVendorWallet({
      vendorId: 1,
      method: "split_stripe_and_external",
      externalReference: "wire_20261215_900",
      reason: "Close split wallet once $300 top-up arrives",
      idempotencyKey: "split-queued-valid-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(queuedSplit.settlementQueued).toBe(true);
    expect(queuedSplit.vendor.availableBalanceCents).toBe(120000);
    expect(queuedSplit.vendor.pendingWalletSettlement).toMatchObject({
      status: "awaiting_topup",
      topupId: "tu_split_300",
      topupAmountCents: 30000,
      method: "split_stripe_and_external",
      externalReference: "wire_20261215_900",
    });

    // 4. Once tu_split_300 succeeds, reconciliation settles BOTH the $300 Stripe slice AND the $900 external leg to $0.00!
    topupStatus = "succeeded";
    stripeAvailableUsdCents = 30000;
    const completedSplit = await service.reconcileQueuedWalletSettlements({ topupId: "tu_split_300" });
    expect(completedSplit.settledQueuedCount).toBe(1);
    expect(refundMock).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntentId: "pi_recent_300", amountCents: 30000 }),
    );
    const listedAfter = await service.listVendors({});
    expect(listedAfter.items[0]?.availableBalanceCents).toBe(0);
    expect(listedAfter.items[0]?.pendingWalletSettlement).toBeNull();
  });
});
