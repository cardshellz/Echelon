import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import {
  intakeStatusAfterPayloadUpdate,
  PgDropshipOrderIntakeRepository,
  resolveDropshipOmsChannelIdWithClient,
} from "../../infrastructure/dropship-order-intake.repository";

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgres://test:test@localhost:5432/test";
});

const ORIGINAL_ENV = process.env;

describe("Shopify grant revalidation under the store lock", () => {
  const grant = {
    shopDomain: "vendor.myshopify.com", externalAccountId: "101",
    accessTokenRef: "ref-original", partnerDevelopment: false,
  };
  const store = {
    vendor_id: 1, vendor_status: "active", entitlement_status: "active",
    store_connection_id: 2, platform: "shopify", store_status: "connected", setup_status: "ready",
    shop_domain: grant.shopDomain, external_account_id: grant.externalAccountId,
    access_token_ref: grant.accessTokenRef, token_metadata: { partnerDevelopment: false },
  };

  it.each([
    { shop_domain: "other.myshopify.com" }, { external_account_id: "102" }, { access_token_ref: "ref-rotated" },
    { token_metadata: { partnerDevelopment: true } }, { token_metadata: null },
    { token_metadata: { partnerDevelopment: "false" } },
  ])("rolls back before channel resolution, replay or insert for %j", async (change) => {
    const query = vi.fn(async (sql: string) => ({ rows: sql.includes("SELECT") ? [{ ...store, ...change }] : [] }));
    const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
    const repository = new PgDropshipOrderIntakeRepository(pool);
    await expect(repository.recordMarketplaceIntake({
      vendorId: 1, storeConnectionId: 2, platform: "shopify", shopifyGrant: grant,
      externalOrderId: "gid://shopify/Order/3", rawPayload: {}, normalizedPayload: { lines: [{ quantity: 1 }] },
      idempotencyKey: "shopify-3", payloadHash: "fixture", receivedAt: new Date("2026-05-01T00:00:00Z"),
      status: "received", rejectionReason: null, cancellationStatus: null,
    })).rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_INTAKE_GRANT_CHANGED", context: { retryable: true } });
    expect(query.mock.calls.map(([sql]) => sql)).toEqual([
      "BEGIN", expect.stringMatching(/sc\.shop_domain[\s\S]*external_account_id[\s\S]*tokenMetadata[\s\S]*FOR SHARE OF v, sc/), "ROLLBACK",
    ]);
  });
});

describe("resolveDropshipOmsChannelIdWithClient", () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.DROPSHIP_OMS_CHANNEL_ID;
    delete process.env.DROPSHIP_OMS_CHANNEL_NAME;
    delete process.env.DROPSHIP_OMS_CHANNEL_PROVIDER;
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  it("uses an explicitly configured active channel id", async () => {
    process.env.DROPSHIP_OMS_CHANNEL_ID = "42";
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({
      rows: [{ id: 42, name: "Dropship OMS", status: "active", type: "internal", provider: "manual" }],
    }));
    const client = { query } as unknown as PoolClient;

    await expect(resolveDropshipOmsChannelIdWithClient(client)).resolves.toBe(42);

    expect(String(query.mock.calls[0]?.[0])).toContain("WHERE id = $1");
    expect(query.mock.calls[0]?.[1]).toEqual([42]);
  });

  it("rejects an explicitly configured marketplace sales channel", async () => {
    process.env.DROPSHIP_OMS_CHANNEL_ID = "42";
    const query = vi.fn(async () => ({
      rows: [{ id: 42, name: "Ebay", status: "active", type: "ebay", provider: "ebay" }],
    }));
    const client = { query } as unknown as PoolClient;

    await expect(resolveDropshipOmsChannelIdWithClient(client)).rejects.toMatchObject({
      code: "DROPSHIP_OMS_CHANNEL_NOT_INTERNAL_SOURCE",
      context: { channelId: 42, name: "Ebay", type: "ebay", provider: "ebay" },
    });
  });

  it("resolves the static internal Dropship OMS channel", async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({
      rows: [{ id: 77, name: "Dropship OMS", status: "active", type: "internal", provider: "manual" }],
    }));
    const client = { query } as unknown as PoolClient;

    await expect(resolveDropshipOmsChannelIdWithClient(client)).resolves.toBe(77);

    const sql = String(query.mock.calls[0]?.[0]);
    expect(sql).toContain("FROM channels.channels c");
    expect(sql).toContain("LOWER(c.name) = LOWER('Dropship OMS')");
    expect(sql).toContain("c.type = 'internal'");
    expect(sql).toContain("c.provider = 'manual'");
    expect(sql).not.toContain("c.shipping_config #>> '{dropship,role}'");
    expect(sql).not.toContain("channels.channel_connections");
    expect(sql).not.toContain("cc.metadata #>> '{features,dropshipOms}'");
  });

  it("rejects ambiguous Dropship OMS feature config", async () => {
    const query = vi.fn(async () => ({
      rows: [
        { id: 77, name: "Dropship OMS", status: "active", type: "internal", provider: "manual" },
        { id: 88, name: "Dropship OMS", status: "active", type: "internal", provider: "manual" },
      ],
    }));
    const client = { query } as unknown as PoolClient;

    await expect(resolveDropshipOmsChannelIdWithClient(client)).rejects.toMatchObject({
      code: "DROPSHIP_OMS_CHANNEL_CONFIG_AMBIGUOUS",
      context: { channelIds: [77, 88] },
    });
  });

  it("does not fall back to legacy name/provider guesses", async () => {
    process.env.DROPSHIP_OMS_CHANNEL_NAME = "Dropship OMS";
    process.env.DROPSHIP_OMS_CHANNEL_PROVIDER = "manual";
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] }));
    const client = { query } as unknown as PoolClient;

    await expect(resolveDropshipOmsChannelIdWithClient(client)).rejects.toMatchObject({
      code: "DROPSHIP_OMS_CHANNEL_CONFIG_REQUIRED",
      context: {
        envChannelId: "DROPSHIP_OMS_CHANNEL_ID",
        internalChannel: {
          table: "channels.channels",
          name: "Dropship OMS",
          type: "internal",
          provider: "manual",
          status: "active",
        },
      },
    });

    const sql = String(query.mock.calls[0]?.[0]);
    expect(sql).toContain("LOWER(c.name) = LOWER('Dropship OMS')");
    expect(sql).not.toContain("provider = $2");
  });

  it("rejects invalid explicit channel id config before DB access", async () => {
    process.env.DROPSHIP_OMS_CHANNEL_ID = "not-an-id";
    const query = vi.fn();
    const client = { query } as unknown as PoolClient;

    await expect(resolveDropshipOmsChannelIdWithClient(client)).rejects.toMatchObject({
      code: "DROPSHIP_OMS_CHANNEL_ID_INVALID",
      context: { env: "DROPSHIP_OMS_CHANNEL_ID", value: "not-an-id" },
    });
    expect(query).not.toHaveBeenCalled();
  });
});

describe("intakeStatusAfterPayloadUpdate (eBay sync-back plan v4 SB21)", () => {
  const edit = { status: "received" as const, rejectionReason: null, cancellationStatus: null };

  it("lets an eBay order edit set the status only while the intake is still received", () => {
    expect(intakeStatusAfterPayloadUpdate({ status: "received", rejectionReason: null, cancellationStatus: null },
      { status: "rejected", rejectionReason: "store not ready", cancellationStatus: "order_intake_rejected" }))
      .toEqual({ status: "rejected", rejectionReason: "store not ready", cancellationStatus: "order_intake_rejected" });
  });

  it("never resets a stuck, failed, held or in-flight intake (FF-5: before, an edit put it back to received)", () => {
    for (const existing of [
      { status: "retrying" as const, rejectionReason: "DROPSHIP_ORDER_INVENTORY_SHORTFALL: short", cancellationStatus: null },
      { status: "failed" as const, rejectionReason: "DROPSHIP_ORDER_PROCESSING_RETRIES_EXHAUSTED: short", cancellationStatus: null },
      { status: "payment_hold" as const, rejectionReason: null, cancellationStatus: null },
      { status: "processing" as const, rejectionReason: null, cancellationStatus: null },
      { status: "exception" as const, rejectionReason: "needs review", cancellationStatus: "marketplace_cancellation_failed" },
    ]) {
      expect(intakeStatusAfterPayloadUpdate(existing, edit), existing.status).toEqual(existing);
    }
  });
});
