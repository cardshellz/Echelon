import { createHash } from "crypto";
import type { Pool, PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  DropshipAdminVendorLifecycleService,
  type DropshipAdminVendorSummaryItem,
} from "../../application/dropship-admin-vendor-lifecycle-service";
import type { DropshipLogger } from "../../application/dropship-ports";
import { DropshipError } from "../../domain/errors";
import { PgDropshipAdminVendorLifecycleRepository } from "../../infrastructure/dropship-admin-vendor-lifecycle.repository";

const FIXED_NOW = new Date("2026-12-08T12:00:00.000Z");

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
    connected_store_count: number;
    total_store_count: number;
    active_listing_count: number;
    selected_variant_count: number;
    in_flight_order_count: number;
    open_rma_count: number;
    available_balance_cents: number;
    pending_balance_cents: number;
    rewards_balance_cents: number;
    auto_reload_enabled: boolean;
    created_at: Date;
    updated_at: Date;
  } | null;
  commands: Map<string, { request_hash: string }>;
  executedSql: Array<{ sql: string; params: unknown[] }>;
}

function createMockLifecyclePool(overrides: Partial<NonNullable<MockRepoState["vendor"]>> = {}) {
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
      connected_store_count: 1,
      total_store_count: 1,
      active_listing_count: 9,
      selected_variant_count: 9,
      in_flight_order_count: 0,
      open_rma_count: 0,
      available_balance_cents: 0,
      pending_balance_cents: 0,
      rewards_balance_cents: 0,
      auto_reload_enabled: true,
      created_at: FIXED_NOW,
      updated_at: FIXED_NOW,
      ...overrides,
    },
    commands: new Map(),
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
) {
  const { pool, state } = createMockLifecyclePool(overrides);
  const repository = new PgDropshipAdminVendorLifecycleRepository(pool);
  const service = new DropshipAdminVendorLifecycleService({
    repository,
    clock: { now: () => FIXED_NOW },
    logger: makeNoopLogger(),
  });
  return { service, state };
}

describe("DropshipAdminVendorLifecycleService & Repository", () => {
  it("lists partner accounts with standing counts and refundable cash balance calculation", async () => {
    const { service } = createServiceWithMockPool({
      available_balance_cents: 4500,
      rewards_balance_cents: 1500,
      pending_balance_cents: 500,
    });

    const result = await service.listVendors({ status: "all", page: 1, limit: 25 });
    expect(result.total).toBe(1);
    expect(result.counts.active).toBe(1);
    const item: DropshipAdminVendorSummaryItem | undefined = result.items[0];
    expect(item?.refundableCashBalanceCents).toBe(3000);
    expect(item?.rewardsBalanceCents).toBe(1500);
    expect(item?.pendingBalanceCents).toBe(500);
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

  it("suspends a partner for cause: revokes OAuth tokens, disconnects stores, disables autopay and portal login", async () => {
    const { service, state } = createServiceWithMockPool({
      status: "active",
      connected_store_count: 1,
      auto_reload_enabled: true,
    });

    const res = await service.suspendVendor({
      vendorId: 1,
      reason: "Chargeback abuse investigation",
      idempotencyKey: "suspend-vendor-1-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    expect(res.vendor.status).toBe("suspended");
    expect(res.vendor.connectedStoreCount).toBe(0);
    expect(res.vendor.autoReloadEnabled).toBe(false);
    expect(
      state.executedSql.some((q) =>
        q.sql.includes("DELETE FROM dropship.dropship_store_connection_tokens"),
      ),
    ).toBe(true);
    expect(
      state.executedSql.some((q) =>
        q.sql.includes("UPDATE dropship.dropship_auth_identities SET status = 'disabled'"),
      ),
    ).toBe(true);
  });

  it("blocks permanent closure when in-flight orders, open RMAs, or refundable cash/pending balances remain", async () => {
    const { service: orderBlocked } = createServiceWithMockPool({ in_flight_order_count: 2 });
    await expect(
      orderBlocked.closeVendor({
        vendorId: 1,
        reason: "Close account with open orders",
        idempotencyKey: "close-blocked-orders-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_CLOSE_BLOCKED" });

    const { service: rmaBlocked } = createServiceWithMockPool({ open_rma_count: 1 });
    await expect(
      rmaBlocked.closeVendor({
        vendorId: 1,
        reason: "Close account with open RMA",
        idempotencyKey: "close-blocked-rma-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_CLOSE_BLOCKED" });

    const { service: cashBlocked } = createServiceWithMockPool({
      available_balance_cents: 2500,
      rewards_balance_cents: 500,
    });
    await expect(
      cashBlocked.closeVendor({
        vendorId: 1,
        reason: "Close account with unrefunded cash",
        idempotencyKey: "close-blocked-cash-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_CLOSE_BLOCKED" });
  });

  it("allows permanent closure when settled (even if non-cash rewards points remain) without deleting ledgers", async () => {
    const { service, state } = createServiceWithMockPool({
      in_flight_order_count: 0,
      open_rma_count: 0,
      available_balance_cents: 800,
      rewards_balance_cents: 800,
      pending_balance_cents: 0,
    });

    const res = await service.closeVendor({
      vendorId: 1,
      reason: "Customer voluntary permanent closure after settlement",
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

  it("requires typed RESET confirmation and resets internal QA test vendor to clean onboarding while preserving store row & ledgers", async () => {
    const { service, state } = createServiceWithMockPool({
      status: "lapsed",
      selected_variant_count: 62,
      active_listing_count: 9,
      connected_store_count: 1,
      total_store_count: 1,
      auto_reload_enabled: true,
    });

    await expect(
      service.resetTestVendor({
        vendorId: 1,
        confirmation: "WRONG",
        reason: "Pre-launch QA walkthrough reset",
        idempotencyKey: "reset-bad-confirm-001",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_INVALID_VENDOR_LIFECYCLE_REQUEST" });

    const res = await service.resetTestVendor({
      vendorId: 1,
      confirmation: "RESET",
      reason: "Pre-launch QA walkthrough reset",
      idempotencyKey: "reset-test-vendor-1-001",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    expect(res.action).toBe("reset_test");
    expect(res.vendor.status).toBe("onboarding");
    expect(res.vendor.entitlementStatus).toBe("unknown");
    expect(res.vendor.selectedVariantCount).toBe(0);
    expect(res.vendor.activeListingCount).toBe(0);
    expect(res.vendor.connectedStoreCount).toBe(0);
    // Registered store row preserved so reconnecting the same eBay account reuses store 1 cleanly
    expect(res.vendor.totalStoreCount).toBe(1);
    expect(
      state.executedSql.some((q) => q.sql.includes("DELETE FROM dropship.dropship_store_connections ")),
    ).toBe(false);
    expect(
      state.executedSql.some((q) => q.sql.includes("DELETE FROM dropship.dropship_wallet_ledger")),
    ).toBe(false);
    expect(
      state.executedSql.some((q) => q.sql.includes("DELETE FROM dropship.dropship_listing_price_settings")),
    ).toBe(false);
    expect(
      state.executedSql.some((q) => q.sql.includes("DELETE FROM dropship.dropship_product_listing_settings")),
    ).toBe(false);
    expect(
      state.executedSql.some((q) => q.sql.includes("DELETE FROM dropship.dropship_category_listing_settings")),
    ).toBe(false);
    expect(
      state.executedSql.some((q) => q.sql.includes("DELETE FROM dropship.dropship_product_category_seen")),
    ).toBe(false);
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
});
