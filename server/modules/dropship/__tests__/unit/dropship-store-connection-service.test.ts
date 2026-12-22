import { createHash, createHmac } from "crypto";
import type { Request, Response as ExpressResponse } from "express";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Pool } from "pg";
import type {
  DropshipLogEvent,
  DropshipNotificationSenderInput,
} from "../../application/dropship-ports";
import {
  DropshipStoreConnectionService,
  type CompleteOAuthQuery,
  type DropshipMarketplaceOAuthProvider,
  type DropshipOAuthStatePayload,
  type DropshipOAuthStateSigner,
  type DropshipStoreConnectionPostConnectProvider,
  type DropshipStoreConnectionOAuthStart,
  type DropshipStoreConnectionProfile,
  type DropshipStoreConnectionRepository,
  type DropshipStoreConnectionSetupCheck,
  type DropshipStoreConnectionTokenGrant,
  type DropshipStoreConnectionTokenRecord,
  type DropshipStoreTokenCipher,
} from "../../application/dropship-store-connection-service";
import type {
  DropshipProvisionVendorRepositoryResult,
  DropshipProvisionedVendorProfile,
  DropshipVendorProvisioningService,
} from "../../application/dropship-vendor-provisioning-service";
import {
  isDropshipStoreConnectionLaunchReady,
  normalizeDropshipOAuthReturnTo,
  normalizeShopifyShopDomain,
} from "../../domain/store-connection";
import { DropshipError } from "../../domain/errors";
import { PgDropshipStoreConnectionRepository } from "../../infrastructure/dropship-store-connection.repository";
import { ShopifyDropshipOAuthProvider } from "../../infrastructure/dropship-marketplace-oauth.providers";
import { HmacDropshipOAuthStateSigner } from "../../infrastructure/dropship-oauth-state-signer";
import { handleDropshipOAuthCallback } from "../../interfaces/http/dropship-store-connection.routes";

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgres://test:test@localhost:5432/test";
});

const now = new Date("2026-05-01T15:00:00.000Z");

describe("dropship store connection domain", () => {
  it("normalizes Shopify shop domains safely", () => {
    expect(normalizeShopifyShopDomain("CardShellz-Test")).toBe("cardshellz-test.myshopify.com");
    expect(normalizeShopifyShopDomain("https://cardshellz-test.myshopify.com/")).toBe("cardshellz-test.myshopify.com");
    expect(() => normalizeShopifyShopDomain("cardshellz.com")).toThrow(DropshipError);
  });

  it("keeps OAuth return targets inside the portal path space", () => {
    expect(normalizeDropshipOAuthReturnTo(" /onboarding ")).toBe("/onboarding");
    expect(normalizeDropshipOAuthReturnTo(undefined)).toBeNull();
    expect(() => normalizeDropshipOAuthReturnTo("https://attacker.example")).toThrow(DropshipError);
    expect(() => normalizeDropshipOAuthReturnTo("//attacker.example")).toThrow(DropshipError);
    expect(() => normalizeDropshipOAuthReturnTo("/\\attacker")).toThrow(DropshipError);
  });

  it("requires supported platforms, setup readiness, and platform-specific tokens for launch readiness", () => {
    expect(isDropshipStoreConnectionLaunchReady({
      platform: "shopify",
      status: "connected",
      setupStatus: "ready",
      hasAccessToken: true,
      hasRefreshToken: false,
    })).toBe(true);
    expect(isDropshipStoreConnectionLaunchReady({
      platform: "ebay",
      status: "connected",
      setupStatus: "ready",
      hasAccessToken: true,
      hasRefreshToken: false,
    })).toBe(false);
    expect(isDropshipStoreConnectionLaunchReady({
      platform: "unsupported",
      status: "connected",
      setupStatus: "ready",
      hasAccessToken: true,
      hasRefreshToken: true,
    })).toBe(false);
    expect(isDropshipStoreConnectionLaunchReady({
      platform: "shopify",
      status: "connected",
      setupStatus: "pending",
      hasAccessToken: true,
      hasRefreshToken: false,
    })).toBe(false);
  });
});

describe("PgDropshipStoreConnectionRepository", () => {
  describe("sandbox Shopify setup results", () => {
    beforeEach(() => { vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", "true"); });
    afterEach(() => { vi.unstubAllEnvs(); });

    for (const outcome of ["success", "failure"]) {
      it.each([
        { expectedAccessTokenRef: "previous-ref", status: "connected" },
        { expectedAccessTokenRef: undefined, status: "connected" },
        { expectedAccessTokenRef: "access-ref", status: "disconnected" },
      ])("rolls back a stale or unproven " + outcome + " under the connection lock %#", async change => {
        const row = makeStoreConnectionRow({ platform: "shopify", status: change.status, setup_status: "pending" });
        const query = vi.fn(async (sql: string, _params?: unknown[]) => ({
          rows: sql.includes("FOR UPDATE") ? [row] : [],
        }));
        const release = vi.fn();
        const repository = new PgDropshipStoreConnectionRepository({
          connect: async () => ({ query, release }),
        } as unknown as Pool);
        const input = {
          vendorId: 10, storeConnectionId: 20, platform: "shopify" as const,
          expectedAccessTokenRef: change.expectedAccessTokenRef,
        };
        const operation = outcome === "success"
          ? repository.recordPostConnectSetupSucceeded({ ...input, completedAt: now })
          : repository.recordPostConnectSetupFailed({
              ...input, failedAt: now, message: "setup failed", errorCode: "SETUP_FAILED", retryable: false,
            });
        await expect(operation).rejects.toMatchObject({
          code: "DROPSHIP_STORE_OAUTH_TARGET_CHANGED", context: { retryable: false },
        });
        expect(query.mock.calls).toEqual([
          ["BEGIN"], [expect.stringMatching(/access_token_ref[\s\S]*FOR UPDATE/), [10, 20]], ["ROLLBACK"],
        ]);
        expect(release).toHaveBeenCalledTimes(1);
      });
    }
  });

  it("counts unhealthy launch-blocking connections as active store slots", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const release = () => undefined;
    const query = async (sql: string, params: unknown[]) => {
      queries.push({ sql, params });
      return { rows: [{ count: "2" }] };
    };
    const connect = async () => ({ query, release });
    const repository = new PgDropshipStoreConnectionRepository({ connect } as unknown as Pool);

    const count = await repository.countActiveByVendorId(10);

    expect(count).toBe(2);
    expect(queries[0]?.sql).toContain("status = ANY($2::text[])");
    expect(queries[0]?.params).toEqual([
      10,
      ["connected", "needs_reauth", "refresh_failed", "grace_period", "paused"],
    ]);
  });

  it("treats a grace-period connection as reconnectable", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const release = () => undefined;
    const query = async (sql: string, params: unknown[]) => {
      queries.push({ sql, params });
      return { rows: [{ count: "1" }] };
    };
    const connect = async () => ({ query, release });
    const repository = new PgDropshipStoreConnectionRepository({ connect } as unknown as Pool);

    const reconnectable = await repository.hasReconnectableConnection({ vendorId: 10, platform: "ebay" });

    expect(reconnectable).toBe(true);
    expect(queries[0]?.sql).toContain("'grace_period'");
    expect(queries[0]?.params).toEqual([10, "ebay"]);
  });

  it("reuses a grace-period row and preserves admin order-processing config when reconnecting", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const release = () => undefined;
    const existingConfig = {
      orderProcessing: { defaultWarehouseId: 3 },
      previousMetadata: { scope: "old" },
    };
    const nextConfig = {
      ...existingConfig,
      tokenMetadata: { scope: "new" },
      connectedByMemberId: "member-1",
    };
    const query = async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      const sqlText = String(sql);

      if (sqlText.includes("SELECT status, included_store_connections FROM dropship.dropship_vendors")) {
        expect(params).toEqual([10]);
        return { rows: [{ status: "active", included_store_connections: 1 }] };
      }
      if (sqlText.includes("FROM dropship.dropship_store_connections") && sqlText.includes("FOR UPDATE")) {
        return {
          rows: [makeStoreConnectionRow({
            id: 21,
            status: "grace_period",
            setup_status: "attention_required",
            config: existingConfig,
          })],
        };
      }
      if (sqlText.includes("SELECT id, platform FROM dropship.dropship_store_connections")) {
        return { rows: [{ id: 21, platform: "ebay" }] };
      }
      if (sqlText.includes("UPDATE dropship.dropship_store_connections")) {
        return {
          rows: [makeStoreConnectionRow({
            id: 21,
            status: "connected",
            setup_status: "pending",
            access_token_ref: "new-access-ref",
            refresh_token_ref: "new-refresh-ref",
            config: nextConfig,
          })],
        };
      }
      if (sqlText.includes("INSERT INTO dropship.dropship_store_listing_configs")) {
        return {
          rows: [{
            id: 31,
            store_connection_id: 21,
            platform: "ebay",
            listing_mode: "draft_first",
            inventory_mode: "managed_quantity_sync",
            price_mode: "vendor_defined",
            marketplace_config: {},
            required_config_keys: [],
            required_product_fields: [],
            is_active: true,
            // Migration 0728: a freshly inserted config row starts at the trigger-owned revision 1.
            revision: 1,
            created_at: now,
            updated_at: now,
          }],
        };
      }
      return { rows: [] };
    };
    const connect = async () => ({ query, release });
    const repository = new PgDropshipStoreConnectionRepository({ connect } as unknown as Pool);

    const result = await repository.connectStore({
      vendorId: 10,
      platform: "ebay",
      externalAccountId: "external-ebay",
      providerEnvironment: "sandbox",
      externalAccountIdentityScheme: "provider_user_id",
      externalAccountVerifiedAt: now,
      externalDisplayName: "External ebay",
      shopDomain: null,
      accessTokenRef: "new-access-ref",
      refreshTokenRef: "new-refresh-ref",
      tokenExpiresAt: new Date(now.getTime() + 3600000),
      tokenRecords: [],
      config: {
        tokenMetadata: { scope: "new" },
        connectedByMemberId: "member-1",
      },
      oauthIntent: "refresh_connection",
      targetStoreConnectionId: 21,
      expectedTargetConnectionUpdatedAt: now,
      connectedAt: now,
    });

    const updateCall = queries.find((entry) => entry.sql.includes("UPDATE dropship.dropship_store_connections"));
    const targetLookup = queries.find((entry) => entry.sql.includes("WHERE vendor_id = $1 AND id = $2"));
    expect(targetLookup?.params).toEqual([10, 21]);
    expect(updateCall?.sql).toContain("config = COALESCE(config, '{}'::jsonb) || $12::jsonb");
    expect(updateCall?.params[11]).toBe(JSON.stringify({
      tokenMetadata: { scope: "new" },
      connectedByMemberId: "member-1",
    }));
    expect(result.storeConnectionId).toBe(21);
    expect(result.orderProcessingConfig.defaultWarehouseId).toBe(3);
    // The config mapper requires the trigger-owned revision (migration 0728),
    // so the default-config insert must return it.
    const listingConfigInsert = queries.find((entry) => entry.sql.includes("INSERT INTO dropship.dropship_store_listing_configs"));
    expect(listingConfigInsert?.sql).toMatch(/RETURNING[\s\S]*\brevision\b/);
  });

  it("rejects a reauthorization write when the exact target changed after OAuth started", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const release = () => undefined;
    const query = async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      const sqlText = String(sql);
      if (sqlText.includes("SELECT status, included_store_connections FROM dropship.dropship_vendors")) {
        return { rows: [{ status: "active", included_store_connections: 1 }] };
      }
      if (sqlText.includes("WHERE vendor_id = $1 AND id = $2")) {
        return {
          rows: [makeStoreConnectionRow({
            id: 21,
            status: "needs_reauth",
            updated_at: new Date(now.getTime() + 1_000),
          })],
        };
      }
      return { rows: [] };
    };
    const connect = async () => ({ query, release });
    const repository = new PgDropshipStoreConnectionRepository({ connect } as unknown as Pool);

    await expect(repository.connectStore({
      vendorId: 10,
      platform: "ebay",
      externalAccountId: "external-ebay",
      providerEnvironment: "sandbox",
      externalAccountIdentityScheme: "provider_user_id",
      externalAccountVerifiedAt: now,
      externalDisplayName: "External ebay",
      shopDomain: null,
      accessTokenRef: "new-access-ref",
      refreshTokenRef: "new-refresh-ref",
      tokenExpiresAt: new Date(now.getTime() + 3_600_000),
      tokenRecords: [],
      config: {},
      oauthIntent: "refresh_connection",
      targetStoreConnectionId: 21,
      expectedTargetConnectionUpdatedAt: now,
      connectedAt: now,
    })).rejects.toMatchObject({ code: "DROPSHIP_STORE_OAUTH_TARGET_CHANGED" });

    expect(queries.some((entry) => entry.sql.includes("UPDATE dropship.dropship_store_connections"))).toBe(false);
    expect(queries.some((entry) => entry.sql === "ROLLBACK")).toBe(true);
  });

  it("maps launch readiness from stored platform credentials and setup status", async () => {
    const release = () => undefined;
    const query = async () => ({
      rows: [
        makeStoreConnectionRow({
          id: 20,
          platform: "ebay",
          setup_status: "ready",
          access_token_ref: "access-ref",
          refresh_token_ref: null,
        }),
        makeStoreConnectionRow({
          id: 21,
          platform: "shopify",
          setup_status: "ready",
          access_token_ref: "access-ref",
          refresh_token_ref: null,
        }),
        makeStoreConnectionRow({
          id: 22,
          platform: "ebay",
          setup_status: "pending",
          access_token_ref: "access-ref",
          refresh_token_ref: "refresh-ref",
        }),
      ],
    });
    const connect = async () => ({ query, release });
    const repository = new PgDropshipStoreConnectionRepository({ connect } as unknown as Pool);

    const result = await repository.listByVendorId(10);

    expect(result.map((connection) => ({
      storeConnectionId: connection.storeConnectionId,
      platform: connection.platform,
      hasAccessToken: connection.hasAccessToken,
      hasRefreshToken: connection.hasRefreshToken,
      setupStatus: connection.setupStatus,
      launchReady: connection.launchReady,
    }))).toEqual([
      {
        storeConnectionId: 20,
        platform: "ebay",
        hasAccessToken: true,
        hasRefreshToken: false,
        setupStatus: "ready",
        launchReady: false,
      },
      {
        storeConnectionId: 21,
        platform: "shopify",
        hasAccessToken: true,
        hasRefreshToken: false,
        setupStatus: "ready",
        launchReady: true,
      },
      {
        storeConnectionId: 22,
        platform: "ebay",
        hasAccessToken: true,
        hasRefreshToken: true,
        setupStatus: "pending",
        launchReady: false,
      },
    ]);
  });
});

describe("Shopify vendor portal callback", () => {
  const portal = "https://cardshellz.io";
  const shop = "vendor-test.myshopify.com";
  const apiSecret = "fixture-only-shopify-signing-key";

  afterEach(() => vi.unstubAllEnvs());

  async function startConnection(options: { partnerDevelopment?: boolean; refresh?: boolean } = {}) {
    vi.stubEnv("DROPSHIP_PORTAL_URL", portal);
    const repository = new FakeStoreConnectionRepository();
    const providerFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({
      access_token: "fixture-token",
      refresh_token: "fixture-refresh-token", expires_in: 3600, refresh_token_expires_in: 7776000,
      scope: "write_orders,write_products,read_publications,write_inventory,read_locations,write_merchant_managed_fulfillment_orders,read_returns",
    }))
      .mockResolvedValueOnce(Response.json({ data: { shop: {
        id: "gid://shopify/Shop/123", myshopifyDomain: shop, plan: { partnerDevelopment: options.partnerDevelopment ?? false },
      } } }));
    const shopify = new ShopifyDropshipOAuthProvider({
      apiKey: "fixture-key", apiSecret, redirectUri: portal + "/api/dropship/store-connections/oauth/callback",
      apiVersion: "2026-04",
    }, providerFetch, { now: () => now });
    const service = new DropshipStoreConnectionService({
      vendorProvisioning: new FakeVendorProvisioningService() as unknown as DropshipVendorProvisioningService,
      repository,
      dropshipOmsWarehouses: { listEnabledWarehouseIds: async () => [3] },
      oauthProviders: { ebay: new FakeOAuthProvider("ebay"), shopify },
      postConnectProvider: new FakePostConnectProvider(),
      stateSigner: new HmacDropshipOAuthStateSigner("fixture-only-store-oauth-state-signing-key"),
      tokenCipher: new FakeTokenCipher(),
      clock: { now: () => now },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    if (options.refresh) {
      repository.connections = [makeConnection({
        storeConnectionId: 21, status: "connected", platform: "shopify", shopDomain: shop,
        providerEnvironment: "production", externalAccountId: "123",
      })];
    }
    const started = await service.startOAuth("member-1", {
      platform: "shopify", shopDomain: shop, returnTo: "/settings",
      ...(options.refresh ? { intent: "refresh_connection", storeConnectionId: 21 } as const : {}),
    });
    const state = new URL(started.authorizationUrl).searchParams.get("state");
    if (!state) throw new Error("Shopify authorization URL is missing state");
    // Sign the provider's fields only, including an unfamiliar extension key.
    const fields = { code: "fixture-code", extension: "signed", host: "YWRtaW4", shop, state, timestamp: "1777647600" };
    const hmac = createHmac("sha256", apiSecret).update(new URLSearchParams(fields).toString()).digest("hex");
    async function callback(memberId: string, changes: Record<string, string> = {}) {
      const redirect = vi.fn();
      const req = { query: { ...fields, hmac, ...changes }, session: { dropship: { memberId } } };
      await handleDropshipOAuthCallback(req as unknown as Request, { redirect } as unknown as ExpressResponse,
        { kind: "portal", service });
      expect(redirect).toHaveBeenCalledTimes(1);
      return redirect.mock.calls[0][0];
    }
    return { callback, repository, providerFetch };
  }

  it("rejects stale callbacks under the grant lock before retiring a token", async () => {
    const { callback, repository, providerFetch } = await startConnection({ refresh: true });
    const stale = vi.fn(async () => {
      throw new DropshipError("DROPSHIP_STORE_OAUTH_TARGET_CHANGED", "The connection changed.");
    });
    const lockedRepository: DropshipStoreConnectionRepository = repository;
    lockedRepository.withShopifyGrantLock = stale;
    expect(await callback("member-1")).toBe(portal + "/settings?storeConnection=error&error=DROPSHIP_STORE_OAUTH_TARGET_CHANGED");
    expect(stale).toHaveBeenCalledWith(shop, expect.any(Function), {
      vendorId: 10, targetStoreConnectionId: 21, updatedAt: repository.connections[0].updatedAt,
    });
    expect(providerFetch).not.toHaveBeenCalled();
    expect(repository.lastConnectInput).toBeNull();
  });

  it("refreshes the approved development shop using the exact production connection target", async () => {
    vi.stubEnv("DROPSHIP_SHOPIFY_TEST_STORE", `10:${shop}:123`);
    const { callback, repository } = await startConnection({ partnerDevelopment: true, refresh: true });
    const success = vi.spyOn(repository, "recordPostConnectSetupSucceeded");
    expect(await callback("member-1")).toBe(portal + "/settings?storeConnection=connected");
    expect(success).toHaveBeenCalledExactlyOnceWith({
      vendorId: 10, storeConnectionId: 21, platform: "shopify", completedAt: now,
      expectedAccessTokenRef: "shopify-access-ref",
    });
    expect(repository.lastConnectInput).toMatchObject({
      vendorId: 10, platform: "shopify", shopDomain: shop, externalAccountId: "123",
      providerEnvironment: "production", oauthIntent: "refresh_connection", targetStoreConnectionId: 21,
      config: { tokenMetadata: { partnerDevelopment: true, clientId: "fixture-key" } },
      accessTokenRef: "shopify-access-ref", refreshTokenRef: "shopify-refresh-ref",
      tokenExpiresAt: new Date(now.getTime() + 3_600_000),
      tokenRecords: [
        { tokenKind: "access", expiresAt: new Date(now.getTime() + 3_600_000) },
        { tokenKind: "refresh", expiresAt: new Date(now.getTime() + 7_776_000_000) },
      ],
    });
  });

  it.each([`11:${shop}:123`, "10:another.myshopify.com:123"])("refuses a mismatched site target before OAuth (%s)", async target => {
    vi.stubEnv("DROPSHIP_SHOPIFY_TEST_STORE", target);
    await expect(startConnection()).rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_SHOP_IDENTITY_INVALID" });
  });

  it("never saves an unapproved development shop as a working production connection", async () => {
    const { callback, repository } = await startConnection({ partnerDevelopment: true });
    expect(await callback("member-1")).toBe(portal + "/settings?storeConnection=error&error=DROPSHIP_SHOPIFY_SHOP_IDENTITY_INVALID");
    expect(repository.lastConnectInput).toBeNull();
  });

  it("rechecks the approved vendor before exchanging a signed callback", async () => {
    vi.stubEnv("DROPSHIP_SHOPIFY_TEST_STORE", `10:${shop}:123`);
    const { callback, repository, providerFetch } = await startConnection({ partnerDevelopment: true });
    vi.stubEnv("DROPSHIP_SHOPIFY_TEST_STORE", `11:${shop}:123`);
    expect(await callback("member-1")).toBe(portal + "/settings?storeConnection=error&error=DROPSHIP_SHOPIFY_SHOP_IDENTITY_INVALID");
    expect(providerFetch).not.toHaveBeenCalled();
    expect(repository.lastConnectInput).toBeNull();
  });

  it.each([["123", false], ["456", true]] as const)("rejects an unverified grant for shop %s, development %s",
    async (shopId, partnerDevelopment) => {
      vi.stubEnv("DROPSHIP_SHOPIFY_TEST_STORE", `10:${shop}:${shopId}`);
      const { callback, repository, providerFetch } = await startConnection({ partnerDevelopment });
      expect(await callback("member-1")).toBe(portal + "/settings?storeConnection=error&error=DROPSHIP_SHOPIFY_SHOP_IDENTITY_INVALID");
      expect(providerFetch).toHaveBeenCalledTimes(2);
      expect(repository.lastConnectInput).toBeNull();
    });

  it("rejects a different member before exchange and accepts the original member's signed callback", async () => {
    const { callback, repository, providerFetch } = await startConnection();
    expect(await callback("member-2")).toBe(portal + "/settings?storeConnection=error&error=DROPSHIP_STORE_OAUTH_SESSION_MISMATCH");
    expect(providerFetch).not.toHaveBeenCalled();
    expect(repository.lastConnectInput).toBeNull();

    expect(await callback("member-1")).toBe(portal + "/settings?storeConnection=connected");
    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(repository.lastConnectInput).toMatchObject({
      vendorId: 10, platform: "shopify", shopDomain: shop, externalAccountId: "123",
    });
  });

  it("rejects changes to provider extension fields before exchanging the code", async () => {
    const { callback, repository, providerFetch } = await startConnection();
    expect(await callback("member-1", { extension: "changed" }))
      .toBe(portal + "/settings?storeConnection=error&error=DROPSHIP_SHOPIFY_HMAC_INVALID");
    expect(providerFetch).not.toHaveBeenCalled();
    expect(repository.lastConnectInput).toBeNull();
  });
});

describe("DropshipStoreConnectionService", () => {
  let repository: FakeStoreConnectionRepository;
  let vendorProvisioning: FakeVendorProvisioningService;
  let stateSigner: FakeStateSigner;
  let postConnectProvider: FakePostConnectProvider;
  let notificationSender: FakeNotificationSender;
  let ebayOAuthProvider: FakeOAuthProvider;
  let shopifyOAuthProvider: FakeOAuthProvider;
  let logs: DropshipLogEvent[];
  let service: DropshipStoreConnectionService;
  let dropshipOmsWarehouses: { enabledWarehouseIds: number[]; listEnabledWarehouseIds: Mock<() => Promise<number[]>> };

  beforeEach(() => {
    repository = new FakeStoreConnectionRepository();
    vendorProvisioning = new FakeVendorProvisioningService();
    stateSigner = new FakeStateSigner();
    postConnectProvider = new FakePostConnectProvider();
    notificationSender = new FakeNotificationSender();
    ebayOAuthProvider = new FakeOAuthProvider("ebay");
    shopifyOAuthProvider = new FakeOAuthProvider("shopify");
    logs = [];
    dropshipOmsWarehouses = { enabledWarehouseIds: [3], listEnabledWarehouseIds: vi.fn(async () => dropshipOmsWarehouses.enabledWarehouseIds) };
    service = makeService(postConnectProvider);
  });

  function makeService(setup?: FakePostConnectProvider) {
    return new DropshipStoreConnectionService({
      vendorProvisioning: vendorProvisioning as unknown as DropshipVendorProvisioningService,
      repository,
      dropshipOmsWarehouses,
      oauthProviders: {
        ebay: ebayOAuthProvider,
        shopify: shopifyOAuthProvider,
      },
      stateSigner,
      tokenCipher: new FakeTokenCipher(),
      postConnectProvider: setup,
      notificationSender,
      clock: { now: () => now },
      logger: {
        info: (event) => logs.push(event),
        warn: (event) => logs.push(event),
        error: (event) => logs.push(event),
      },
      disconnectGraceHours: 72,
    });
  }

  it("starts OAuth with signed vendor state and normalized shop domain", async () => {
    const result = await service.startOAuth("member-1", {
      platform: "shopify",
      shopDomain: "Vendor-Test",
      returnTo: "/dropship/settings",
    });

    expect(result.platform).toBe("shopify");
    expect(result.shopDomain).toBe("vendor-test.myshopify.com");
    expect(result.authorizationUrl).toContain("state=fake-state");
    expect(stateSigner.lastPayload).toMatchObject({
      vendorId: 10,
      memberId: "member-1",
      platform: "shopify",
      shopDomain: "vendor-test.myshopify.com",
      intent: "connect",
      returnTo: "/dropship/settings",
    });
    expect(shopifyOAuthProvider.authorizationCalls[0]).toMatchObject({
      intent: "connect",
      shopDomain: "vendor-test.myshopify.com",
    });
  });

  it("blocks new OAuth for a different platform when the membership store limit is already used", async () => {
    repository.connections = [makeConnection({ platform: "ebay", status: "connected" })];

    await expect(service.startOAuth("member-1", {
      platform: "shopify",
      shopDomain: "Vendor-Test",
    })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_CONNECTION_LIMIT_REACHED",
    });
  });

  it("blocks default OAuth connect when the same-platform store slot is already used", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21, platform: "ebay", status: "connected" })];

    await expect(service.startOAuth("member-1", { platform: "ebay" })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_CONNECTION_LIMIT_REACHED",
    });

    expect(stateSigner.lastPayload).toBeNull();
  });

  it.each(["connected", "needs_reauth", "paused", "refresh_failed", "grace_period"] as const)(
    "reserves the second slot for the other platform while eBay is %s", async status => {
      vendorProvisioning.vendor = makeVendor({ includedStoreConnections: 2 });
      repository.connections = [makeConnection({ platform: "ebay", status })];
      await expect(service.startOAuth("member-1", { platform: "ebay" })).rejects.toMatchObject({
        code: "DROPSHIP_STORE_CONNECTION_LIMIT_REACHED",
      });
      expect(ebayOAuthProvider.authorizationCalls).toHaveLength(0);
      await expect(service.startOAuth("member-1", { platform: "shopify", shopDomain: "vendor-test" }))
        .resolves.toMatchObject({ platform: "shopify" });
    },
  );

  it("allows OAuth to change an occupied same-platform store slot", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21, platform: "ebay", status: "connected" })];

    const start = await service.startOAuth("member-1", {
      platform: "ebay",
      intent: "change_store",
      storeConnectionId: 21,
    });

    expect(start.platform).toBe("ebay");
    expect(stateSigner.lastPayload).toMatchObject({
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      intent: "change_store",
      targetStoreConnectionId: 21,
      targetConnectionFingerprint: expect.stringMatching(/^[a-f0-9]{32}$/),
      targetConnectionUpdatedAt: now.toISOString(),
    });
    expect(ebayOAuthProvider.authorizationCalls[0]).toMatchObject({
      intent: "change_store",
    });
  });

  it.each([
    { externalAccountId: null }, { externalAccountIdentityScheme: null }, { externalAccountVerifiedAt: null },
    { shopDomain: "different.myshopify.com" }, { externalAccountId: "vendor.myshopify.com" },
  ])("refuses to adopt a different or unverified Shopify identity on refresh %j", async overrides => {
    repository.connections = [makeConnection({
      storeConnectionId: 21, status: "needs_reauth", platform: "shopify", shopDomain: "vendor.myshopify.com",
      providerEnvironment: "production", externalAccountId: "200", ...overrides,
    })];
    shopifyOAuthProvider.providerEnvironment = "production";
    shopifyOAuthProvider.externalAccountId = "200";
    await service.startOAuth("member-1", {
      platform: "shopify", intent: "refresh_connection", shopDomain: "vendor.myshopify.com", storeConnectionId: 21,
    });
    await expect(service.completeOAuthCallback({
      state: "signed", code: "auth-code", platform: "shopify", shop: "vendor.myshopify.com",
    })).rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_REFRESH_IDENTITY_UNVERIFIED" });
    expect(repository.lastConnectInput).toBeNull();
  });

  it.each(["200", "201"])("requires an exact numeric Shopify identity for refresh, received %s", async account => {
    repository.connections = [makeConnection({
      storeConnectionId: 21, status: "needs_reauth", platform: "shopify", shopDomain: "vendor.myshopify.com",
      providerEnvironment: "production", externalAccountId: "200",
    })];
    shopifyOAuthProvider.providerEnvironment = "production";
    shopifyOAuthProvider.externalAccountId = account;
    await service.startOAuth("member-1", {
      platform: "shopify", intent: "refresh_connection", shopDomain: "vendor.myshopify.com", storeConnectionId: 21,
    });
    const callback = service.completeOAuthCallback({
      state: "signed", code: "auth-code", platform: "shopify", shop: "vendor.myshopify.com",
    });
    if (account === "200") {
      await expect(callback).resolves.toMatchObject({ connection: { storeConnectionId: 21 } });
      expect(repository.lastConnectInput).toMatchObject({ externalAccountId: "200", externalAccountVerifiedAt: now });
    } else {
      await expect(callback).rejects.toMatchObject({ code: "DROPSHIP_STORE_OAUTH_ACCOUNT_MISMATCH" });
      expect(repository.lastConnectInput).toBeNull();
    }
  });

  it("allows OAuth to repair an unhealthy existing store connection", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21, status: "needs_reauth" })];

    const start = await service.startOAuth("member-1", {
      platform: "ebay",
      intent: "refresh_connection",
      storeConnectionId: 21,
    });

    expect(start.platform).toBe("ebay");
    expect(stateSigner.lastPayload).toMatchObject({
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      intent: "refresh_connection",
      targetStoreConnectionId: 21,
      targetConnectionFingerprint: expect.stringMatching(/^[a-f0-9]{32}$/),
      targetConnectionUpdatedAt: now.toISOString(),
    });
  });

  it.each(["refresh_connection", "change_store"] as const)(
    "allows %s OAuth while the existing store is in its disconnect grace period",
    async (intent) => {
      repository.connections = [makeConnection({ storeConnectionId: 21, platform: "ebay", status: "grace_period" })];

      const start = await service.startOAuth("member-1", {
        platform: "ebay",
        intent,
        storeConnectionId: 21,
      });

      expect(start.platform).toBe("ebay");
      expect(stateSigner.lastPayload).toMatchObject({
        vendorId: 10,
        memberId: "member-1",
        platform: "ebay",
        intent,
        targetStoreConnectionId: 21,
        targetConnectionFingerprint: expect.stringMatching(/^[a-f0-9]{32}$/),
        targetConnectionUpdatedAt: now.toISOString(),
      });
    },
  );

  it.each(["refresh_connection", "change_store"] as const)(
    "rejects %s OAuth when an exact target connection is not supplied",
    async (intent) => {
      repository.connections = [makeConnection({ storeConnectionId: 21, platform: "ebay" })];

      await expect(service.startOAuth("member-1", {
        platform: "ebay",
        intent,
      })).rejects.toMatchObject({
        code: "DROPSHIP_STORE_OAUTH_TARGET_REQUIRED",
      });
      expect(stateSigner.lastPayload).toBeNull();
    },
  );

  it("rejects OAuth when the requested target id does not belong to the selected store", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21, platform: "ebay" })];

    await expect(service.startOAuth("member-1", {
      platform: "ebay",
      intent: "refresh_connection",
      storeConnectionId: 999,
    })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_OAUTH_TARGET_MISMATCH",
    });
    expect(stateSigner.lastPayload).toBeNull();
  });

  it("rejects callback persistence when the targeted store changes after OAuth starts", async () => {
    const original = makeConnection({ storeConnectionId: 21, platform: "ebay", status: "needs_reauth" });
    repository.connections = [original];
    await service.startOAuth("member-1", {
      platform: "ebay",
      intent: "refresh_connection",
      storeConnectionId: original.storeConnectionId,
    });
    repository.connections = [{
      ...original,
      updatedAt: new Date(original.updatedAt.getTime() + 1_000),
    }];

    await expect(service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "ebay",
    })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_OAUTH_TARGET_CHANGED",
      context: { storeConnectionId: 21 },
    });
    expect(ebayOAuthProvider.exchangeCalls).toHaveLength(0);
    expect(repository.lastConnectInput).toBeNull();
  });

  it("updates the exact targeted row when multiple historical eBay connections exist", async () => {
    repository.connections = [
      makeConnection({ storeConnectionId: 21, status: "disconnected", updatedAt: new Date(now.getTime() - 1_000) }),
      makeConnection({ storeConnectionId: 22, status: "disconnected" }),
    ];
    await service.startOAuth("member-1", {
      platform: "ebay",
      intent: "refresh_connection",
      storeConnectionId: 22,
    });

    const result = await service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "ebay",
    });

    expect(result.connection.storeConnectionId).toBe(22);
    expect(repository.lastConnectInput).toMatchObject({
      oauthIntent: "refresh_connection",
      targetStoreConnectionId: 22,
      expectedTargetConnectionUpdatedAt: now,
    });
  });

  it("blocks a different platform when an unhealthy connection owns the launch store slot", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21, platform: "ebay", status: "needs_reauth" })];

    await expect(service.startOAuth("member-1", {
      platform: "shopify",
      shopDomain: "Vendor-Test",
    })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_CONNECTION_LIMIT_REACHED",
    });

    expect(stateSigner.lastPayload).toBeNull();
  });

  it("rejects external OAuth return targets before signing state", async () => {
    await expect(service.startOAuth("member-1", {
      platform: "ebay",
      returnTo: "https://attacker.example/callback",
    })).rejects.toMatchObject({
      code: "DROPSHIP_INVALID_OAUTH_RETURN_TO",
    });

    expect(stateSigner.lastPayload).toBeNull();
  });

  it("recovers the signed portal return target before callback completion", () => {
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      shopDomain: null,
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      returnTo: "/dropship/onboarding",
      intent: "refresh_connection",
    };

    expect(service.resolveOAuthCallbackReturnTo("signed")).toBe("/dropship/onboarding");
  });

  it("completes OAuth by connecting the store with sealed token refs", async () => {
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      shopDomain: null,
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
      intent: "connect",
    };

    const result = await service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "ebay",
    });

    expect(result.connection).toMatchObject({
      vendorId: 10,
      platform: "ebay",
      externalAccountId: "external-ebay",
      status: "connected",
      hasAccessToken: true,
      hasRefreshToken: true,
    });
    expect(repository.lastConnectInput?.tokenRecords.map((record) => record.tokenKind)).toEqual(["access", "refresh"]);
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "DROPSHIP_STORE_OAUTH_IDENTITY_OBSERVED",
        context: expect.objectContaining({
          hasStableAccountId: true,
          hasProviderUsername: false,
          identityScheme: "provider_user_id",
        }),
      }),
      expect.objectContaining({ code: "DROPSHIP_STORE_CONNECTED" }),
    ]));
  });

  it("completes OAuth by restoring the existing grace-period store slot", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21, status: "grace_period" })];
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      shopDomain: null,
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
      intent: "refresh_connection",
      ...oauthTargetStateFields(repository.connections[0]!),
    };

    const result = await service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "ebay",
    });

    expect(result.connection).toMatchObject({
      storeConnectionId: 21,
      providerEnvironment: "test",
      externalAccountIdentityScheme: "provider_user_id",
      externalAccountVerifiedAt: now,
      status: "connected",
      hasAccessToken: true,
      hasRefreshToken: true,
    });
    expect(repository.lastConnectInput).toMatchObject({
      oauthIntent: "refresh_connection",
      externalAccountId: "external-ebay",
      providerEnvironment: "test",
      externalAccountIdentityScheme: "provider_user_id",
    });
  });

  it("refreshes an unclaimed legacy eBay connection when the returned username matches", async () => {
    repository.connections = [makeConnection({
      storeConnectionId: 21,
      status: "needs_reauth",
      externalAccountId: null,
      providerEnvironment: null,
      externalAccountIdentityScheme: null,
      externalAccountVerifiedAt: null,
      externalDisplayName: "marz_cards",
      hasAccessToken: false,
      hasRefreshToken: false,
    })];
    ebayOAuthProvider.usernameOnlyIdentity = true;
    ebayOAuthProvider.providerEnvironment = "production";
    ebayOAuthProvider.providerAccountUsername = "legacy-login-name";
    ebayOAuthProvider.externalDisplayName = "marz_cards";
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      shopDomain: null,
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
      intent: "refresh_connection",
      ...oauthTargetStateFields(repository.connections[0]!),
    };

    const result = await service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "ebay",
    });

    expect(result.connection).toMatchObject({
      storeConnectionId: 21,
      externalAccountId: null,
      providerEnvironment: "production",
      externalAccountIdentityScheme: null,
      externalAccountVerifiedAt: null,
      externalDisplayName: "marz_cards",
      status: "connected",
      hasAccessToken: true,
      hasRefreshToken: true,
    });
    expect(repository.lastConnectInput).toMatchObject({
      oauthIntent: "refresh_connection",
      externalAccountId: null,
      externalAccountIdentityScheme: null,
      externalAccountVerifiedAt: null,
      externalDisplayName: "marz_cards",
      config: {
        identityCompatibilityMode: "legacy_username_refresh",
      },
    });
    expect(logs).toContainEqual(expect.objectContaining({
      code: "DROPSHIP_STORE_OAUTH_IDENTITY_OBSERVED",
      context: expect.objectContaining({
        platform: "ebay",
        intent: "refresh_connection",
        storeConnectionId: 21,
        providerEnvironment: "production",
        identityScheme: null,
        hasStableAccountId: false,
        hasProviderUsername: true,
        hasDisplayName: true,
      }),
    }));
  });

  it("rejects username-only refresh evidence when it does not match the legacy connection", async () => {
    repository.connections = [makeConnection({
      storeConnectionId: 21,
      status: "needs_reauth",
      externalAccountId: null,
      providerEnvironment: null,
      externalAccountIdentityScheme: null,
      externalAccountVerifiedAt: null,
      externalDisplayName: "marz_cards",
    })];
    ebayOAuthProvider.usernameOnlyIdentity = true;
    ebayOAuthProvider.providerEnvironment = "production";
    ebayOAuthProvider.providerAccountUsername = "different_seller";
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      shopDomain: null,
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
      intent: "refresh_connection",
      ...oauthTargetStateFields(repository.connections[0]!),
    };

    await expect(service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "ebay",
    })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_OAUTH_LEGACY_ACCOUNT_MISMATCH",
    });
    expect(repository.lastConnectInput).toBeNull();
  });

  it("logs credential-safe provider diagnostics when eBay identity lookup fails", async () => {
    repository.connections = [makeConnection({
      storeConnectionId: 21,
      status: "needs_reauth",
      externalAccountId: null,
      externalAccountIdentityScheme: null,
      externalAccountVerifiedAt: null,
      externalDisplayName: "marz_cards",
    })];
    ebayOAuthProvider.exchangeError = new DropshipError(
      "DROPSHIP_EBAY_STABLE_ACCOUNT_ID_REQUIRED",
      "eBay did not return the stable provider user ID required to identify this seller account.",
      { status: 403, retryable: false },
    );
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      shopDomain: null,
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
      intent: "refresh_connection",
      ...oauthTargetStateFields(repository.connections[0]!),
    };

    await expect(service.completeOAuthCallback({
      state: "signed",
      code: "secret-authorization-code",
      platform: "ebay",
    })).rejects.toMatchObject({
      code: "DROPSHIP_EBAY_STABLE_ACCOUNT_ID_REQUIRED",
    });
    expect(logs).toContainEqual({
      code: "DROPSHIP_EBAY_STABLE_ACCOUNT_ID_REQUIRED",
      message: "Dropship store OAuth provider exchange failed.",
      context: {
        platform: "ebay",
        intent: "refresh_connection",
        vendorId: 10,
        storeConnectionId: 21,
        providerHttpStatus: 403,
        retryable: false,
        hasProviderUsername: null,
      },
    });
    expect(JSON.stringify(logs)).not.toContain("secret-authorization-code");
    expect(repository.lastConnectInput).toBeNull();
  });

  it.each(["connect", "change_store"] as const)(
    "requires stable eBay identity for %s OAuth instead of accepting username-only evidence",
    async (intent) => {
      if (intent === "change_store") {
        repository.connections = [makeConnection({
          storeConnectionId: 21,
          externalAccountId: null,
          externalAccountIdentityScheme: null,
          externalAccountVerifiedAt: null,
          externalDisplayName: "marz_cards",
        })];
      }
      ebayOAuthProvider.usernameOnlyIdentity = true;
      ebayOAuthProvider.providerAccountUsername = "marz_cards";
      stateSigner.payload = {
        version: 1,
        vendorId: 10,
        memberId: "member-1",
        platform: "ebay",
        shopDomain: null,
        nonce: "nonce",
        issuedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 60000).toISOString(),
        returnTo: "/dropship/settings",
        intent,
        ...(intent === "change_store" ? oauthTargetStateFields(repository.connections[0]!) : {}),
      };

      await expect(service.completeOAuthCallback({
        state: "signed",
        code: "auth-code",
        platform: "ebay",
      })).rejects.toMatchObject({
        code: "DROPSHIP_EBAY_STABLE_ACCOUNT_ID_REQUIRED",
      });
      expect(repository.lastConnectInput).toBeNull();
    },
  );

  it("completes OAuth by replacing the existing same-platform store authorization", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21, platform: "ebay", status: "connected" })];
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      shopDomain: null,
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
      intent: "change_store",
      ...oauthTargetStateFields(repository.connections[0]!),
    };
    ebayOAuthProvider.externalAccountId = "replacement-ebay";

    const result = await service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "ebay",
    });

    expect(result.connection).toMatchObject({
      storeConnectionId: 21,
      status: "connected",
      externalAccountId: "replacement-ebay",
      hasAccessToken: true,
      hasRefreshToken: true,
    });
    expect(repository.lastConnectInput?.config).toMatchObject({
      oauthIntent: "change_store",
    });
  });

  it("rejects refresh OAuth when eBay returns a different marketplace account", async () => {
    repository.connections = [makeConnection({
      storeConnectionId: 21,
      platform: "ebay",
      status: "connected",
      externalAccountId: "external-ebay",
    })];
    ebayOAuthProvider.externalAccountId = "different-ebay";
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      shopDomain: null,
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
      intent: "refresh_connection",
      ...oauthTargetStateFields(repository.connections[0]!),
    };

    await expect(service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "ebay",
    })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_OAUTH_ACCOUNT_MISMATCH",
      context: {
        expectedAccountFingerprint: expect.stringMatching(/^[a-f0-9]{16}$/),
        actualAccountFingerprint: expect.stringMatching(/^[a-f0-9]{16}$/),
      },
    });

    expect(repository.lastConnectInput).toBeNull();
    expect(logs).toContainEqual(expect.objectContaining({
      code: "DROPSHIP_STORE_OAUTH_ACCOUNT_MISMATCH",
      message: "Dropship store OAuth identity validation failed.",
      context: expect.objectContaining({ storeConnectionId: 21 }),
    }));
    expect(JSON.stringify(logs)).not.toContain("external-ebay");
    expect(JSON.stringify(logs)).not.toContain("different-ebay");
  });

  it("rejects refresh OAuth when eBay returns a different provider environment", async () => {
    repository.connections = [makeConnection({
      storeConnectionId: 21,
      platform: "ebay",
      status: "connected",
      providerEnvironment: "production",
    })];
    ebayOAuthProvider.providerEnvironment = "sandbox";
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      shopDomain: null,
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
      intent: "refresh_connection",
      ...oauthTargetStateFields(repository.connections[0]!),
    };

    await expect(service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "ebay",
    })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_OAUTH_ENVIRONMENT_MISMATCH",
    });

    expect(repository.lastConnectInput).toBeNull();
  });

  it("rejects refresh OAuth when eBay returns a different stable identity scheme", async () => {
    repository.connections = [makeConnection({
      storeConnectionId: 21,
      platform: "ebay",
      status: "connected",
      externalAccountIdentityScheme: "provider_user_id",
    })];
    ebayOAuthProvider.externalAccountIdentityScheme = "different_scheme";
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      shopDomain: null,
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
      intent: "refresh_connection",
      ...oauthTargetStateFields(repository.connections[0]!),
    };

    await expect(service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "ebay",
    })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_OAUTH_IDENTITY_SCHEME_MISMATCH",
    });

    expect(repository.lastConnectInput).toBeNull();
  });

  it("rejects changing a marketplace-bound store connection to another seller", async () => {
    repository.connections = [makeConnection({
      storeConnectionId: 21,
      platform: "ebay",
      status: "connected",
      externalAccountId: "external-ebay",
    })];
    repository.marketplaceIdentityBound = true;
    ebayOAuthProvider.externalAccountId = "different-ebay";
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "ebay",
      shopDomain: null,
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
      intent: "change_store",
      ...oauthTargetStateFields(repository.connections[0]!),
    };

    await expect(service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "ebay",
    })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_MARKETPLACE_IDENTITY_BOUND",
    });

    expect(repository.lastConnectInput).toBeNull();
  });

  it("rejects OAuth completion for a different platform when an unhealthy connection owns the launch store slot", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21, platform: "ebay", status: "needs_reauth" })];
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "shopify",
      shopDomain: "vendor-test.myshopify.com",
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
    };

    await expect(service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "shopify",
      shop: "vendor-test.myshopify.com",
    })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_CONNECTION_LIMIT_REACHED",
    });

    expect(shopifyOAuthProvider.exchangeCalls).toHaveLength(0);
    expect(repository.lastConnectInput).toBeNull();
  });

  describe("sandbox Shopify OAuth completion", () => {
    const errorCode = "DROPSHIP_SHOPIFY_SANDBOX_WEBHOOK_INVALID";
    const callback = { state: "signed", code: "auth-code", platform: "shopify", shop: "vendor-test.myshopify.com" } as const;

    beforeEach(() => {
      vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", "true");
      vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", "https://echelon.fixture.test");
      stateSigner.payload = {
        version: 1, vendorId: 10, memberId: "member-1", platform: "shopify", shopDomain: callback.shop,
        nonce: "nonce", issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60000).toISOString(),
        returnTo: "/settings",
      };
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      expect(JSON.stringify(logs)).not.toContain("shopify-access-ref");
    });

    it("requires a setup provider before exchange", async () => {
      await expect(makeService().completeOAuthCallback(callback)).rejects.toMatchObject({ code: errorCode });
      expect(shopifyOAuthProvider.exchangeCalls).toHaveLength(0);
      expect(repository.lastConnectInput).toBeNull();
    });

    it("binds the ready result to the sealed access reference without returning it", async () => {
      const success = vi.spyOn(repository, "recordPostConnectSetupSucceeded");
      const result = await service.completeOAuthCallback(callback);
      expect(success).toHaveBeenCalledExactlyOnceWith({
        vendorId: 10, storeConnectionId: 20, platform: "shopify", completedAt: now,
        expectedAccessTokenRef: "shopify-access-ref",
      });
      expect(result.connection).toMatchObject({ launchReady: true, setupStatus: "ready" });
      expect(JSON.stringify(result)).not.toContain("shopify-access-ref");
      expect(postConnectProvider.calls[0]).not.toHaveProperty("expectedAccessTokenRef");
    });

    it.each([true, false])("refuses a provider failure even if recording it fails (%s)", async failWrite => {
      const failed = vi.spyOn(repository, "recordPostConnectSetupFailed");
      if (failWrite) failed.mockRejectedValueOnce(new Error("shopify-access-ref"));
      postConnectProvider.error = new Error("shopify-access-ref");
      await expect(service.completeOAuthCallback(callback)).rejects.toMatchObject({ code: errorCode });
      expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        expectedAccessTokenRef: "shopify-access-ref", errorCode,
      }));
      expect(failed.mock.calls[0][0].message).not.toContain("shopify-access-ref");
      expect(repository.connections[0].setupStatus).toBe(failWrite ? "pending" : "attention_required");
    });

    it("does not record a second result or report success when the setup proof cannot be saved", async () => {
      vi.spyOn(repository, "recordPostConnectSetupSucceeded").mockRejectedValueOnce(new Error("shopify-access-ref"));
      const failed = vi.spyOn(repository, "recordPostConnectSetupFailed");
      await expect(service.completeOAuthCallback(callback)).rejects.toMatchObject({ code: errorCode });
      expect(failed).not.toHaveBeenCalled();
      expect(repository.connections[0].setupStatus).toBe("pending");
    });

    it("redirects to a safe failure when another blocker prevents readiness", async () => {
      vi.spyOn(repository, "recordPostConnectSetupSucceeded").mockResolvedValueOnce(makeConnection({
        platform: "shopify", setupStatus: "attention_required", launchReady: false,
      }));
      const redirect = vi.fn();
      const req = { query: callback, session: { dropship: { memberId: "member-1" } } };
      await handleDropshipOAuthCallback(req as unknown as Request, { redirect } as unknown as ExpressResponse,
        { kind: "portal", service });
      expect(redirect).toHaveBeenCalledExactlyOnceWith(
        "https://echelon.fixture.test/dropship-portal/settings?storeConnection=error&error=" + errorCode,
      );
      expect(postConnectProvider.calls).toHaveLength(1);
    });
  });

  it("runs post-connect setup with the live access token after the store is persisted", async () => {
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "shopify",
      shopDomain: "vendor-test.myshopify.com",
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
    };

    const result = await service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "shopify",
      shop: "vendor-test.myshopify.com",
    });

    expect(result.connection.storeConnectionId).toBe(20);
    expect(result.connection.setupStatus).toBe("ready");
    expect(result.connection.launchReady).toBe(true);
    expect(postConnectProvider.calls).toEqual([{
      vendorId: 10,
      storeConnectionId: 20,
      platform: "shopify",
      providerEnvironment: "test",
      shopDomain: "vendor-test.myshopify.com",
      accessToken: "access-token",
      connectedAt: now,
    }]);
  });

  it("does not fail OAuth completion when post-connect setup fails after persistence", async () => {
    postConnectProvider.error = new DropshipError(
      "DROPSHIP_SHOPIFY_WEBHOOK_SUBSCRIPTION_HTTP_ERROR",
      "Shopify webhook subscription setup failed.",
      { retryable: true },
    );
    stateSigner.payload = {
      version: 1,
      vendorId: 10,
      memberId: "member-1",
      platform: "shopify",
      shopDomain: "vendor-test.myshopify.com",
      nonce: "nonce",
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      returnTo: "/dropship/settings",
    };

    const result = await service.completeOAuthCallback({
      state: "signed",
      code: "auth-code",
      platform: "shopify",
      shop: "vendor-test.myshopify.com",
    });

    expect(result.connection.status).toBe("connected");
    expect(result.connection.setupStatus).toBe("attention_required");
    expect(result.connection.launchReady).toBe(false);
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "DROPSHIP_STORE_CONNECTED" }),
      expect.objectContaining({
        code: "DROPSHIP_STORE_POST_CONNECT_SETUP_FAILED",
        context: expect.objectContaining({
          vendorId: 10,
          storeConnectionId: 20,
          platform: "shopify",
        }),
      }),
    ]));
  });

  it("disconnects into grace while retaining wind-down tokens and disabling launch readiness", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21, status: "connected" })];

    const result = await service.disconnect("member-1", 21, {
      reason: "Vendor requested disconnect",
      idempotencyKey: "disconnect-1",
    });

    expect(result.status).toBe("grace_period");
    expect(result.hasAccessToken).toBe(true);
    expect(result.launchReady).toBe(false);
    expect(result.graceEndsAt?.toISOString()).toBe("2026-05-04T15:00:00.000Z");
    expect(logs[0]).toMatchObject({ code: "DROPSHIP_STORE_DISCONNECT_STARTED" });
    expect(notificationSender.sent[0]).toMatchObject({
      vendorId: 10,
      eventType: "dropship_store_disconnected",
      critical: true,
      channels: ["email", "in_app"],
      title: "Store disconnected",
      idempotencyKey: "store-disconnect:21:disconnect-1",
      payload: {
        vendorId: 10,
        storeConnectionId: 21,
        platform: "ebay",
        status: "grace_period",
        reason: "Vendor requested disconnect",
        disconnectedAt: "2026-05-01T15:00:00.000Z",
        graceEndsAt: "2026-05-04T15:00:00.000Z",
      },
    });
  });

  it("does not fail disconnect when the disconnect notification fails", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21, status: "connected" })];
    notificationSender.error = new Error("email unavailable");

    const result = await service.disconnect("member-1", 21, {
      reason: "Vendor requested disconnect",
      idempotencyKey: "disconnect-1",
    });

    expect(result.status).toBe("grace_period");
    expect(notificationSender.sent).toHaveLength(1);
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "DROPSHIP_STORE_DISCONNECT_NOTIFICATION_FAILED",
        context: expect.objectContaining({
          vendorId: 10,
          storeConnectionId: 21,
          platform: "ebay",
          error: "email unavailable",
        }),
      }),
    ]));
  });

  it("disconnects a store connection from the admin surface", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21, status: "connected" })];

    const result = await service.disconnectForAdmin({
      storeConnectionId: 21,
      reason: "Fraud risk review",
      idempotencyKey: "admin-disconnect-1",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    expect(result.status).toBe("grace_period");
    expect(result.hasAccessToken).toBe(true);
    expect(result.launchReady).toBe(false);
    expect(result.disconnectReason).toBe("Fraud risk review");
    expect(repository.lastAdminDisconnectInput).toMatchObject({
      storeConnectionId: 21,
      reason: "Fraud risk review",
      idempotencyKey: "admin-disconnect-1",
      actor: { actorType: "admin", actorId: "admin-1" },
      disconnectedAt: now,
    });
    expect(logs[0]).toMatchObject({
      code: "DROPSHIP_ADMIN_STORE_DISCONNECT_STARTED",
      context: expect.objectContaining({
        vendorId: 10,
        storeConnectionId: 21,
        actorType: "admin",
        actorId: "admin-1",
      }),
    });
    expect(notificationSender.sent[0]).toMatchObject({
      vendorId: 10,
      eventType: "dropship_store_disconnected",
      idempotencyKey: "store-disconnect:21:admin-disconnect-1",
      payload: expect.objectContaining({
        reason: "Fraud risk review",
        status: "grace_period",
      }),
    });
  });

  it("updates admin order processing warehouse config", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21 })];

    const result = await service.updateOrderProcessingConfig({
      storeConnectionId: 21,
      defaultWarehouseId: 3,
      idempotencyKey: "warehouse-config-1",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    expect(result.orderProcessingConfig.defaultWarehouseId).toBe(3);
    expect(repository.lastOrderProcessingConfigInput).toMatchObject({
      storeConnectionId: 21,
      defaultWarehouseId: 3,
      idempotencyKey: "warehouse-config-1",
      actor: { actorType: "admin", actorId: "admin-1" },
      updatedAt: now,
    });
    expect(logs[0]).toMatchObject({
      code: "DROPSHIP_STORE_ORDER_PROCESSING_CONFIG_UPDATED",
    });
  });

  it("refuses a default warehouse that Dropship OMS does not allocate from, before any write", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21 })];
    dropshipOmsWarehouses.enabledWarehouseIds = [1];

    await expect(service.updateOrderProcessingConfig({
      storeConnectionId: 21,
      defaultWarehouseId: 35,
      idempotencyKey: "warehouse-config-2",
      actor: { actorType: "admin", actorId: "admin-1" },
    })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_DEFAULT_WAREHOUSE_NOT_ALLOCATED",
      context: { storeConnectionId: 21, defaultWarehouseId: 35, enabledWarehouseIds: [1], retryable: false },
    });
    expect(repository.lastOrderProcessingConfigInput).toBeNull();
    expect(logs).toEqual([]);
  });

  it("allows clearing the default warehouse without consulting the allocation", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21 })];

    const result = await service.updateOrderProcessingConfig({
      storeConnectionId: 21,
      defaultWarehouseId: null,
      idempotencyKey: "warehouse-config-3",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    expect(result.orderProcessingConfig.defaultWarehouseId).toBeNull();
    expect(dropshipOmsWarehouses.listEnabledWarehouseIds).not.toHaveBeenCalled();
  });

  it("does not let an unreadable allocation pass as an allowed warehouse", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21 })];
    dropshipOmsWarehouses.listEnabledWarehouseIds.mockRejectedValueOnce(new Error("channels unavailable"));

    await expect(service.updateOrderProcessingConfig({
      storeConnectionId: 21,
      defaultWarehouseId: 3,
      idempotencyKey: "warehouse-config-4",
      actor: { actorType: "admin", actorId: "admin-1" },
    })).rejects.toThrow("channels unavailable");
    expect(repository.lastOrderProcessingConfigInput).toBeNull();
  });

  it("lists store connections for admin review with parsed filters", async () => {
    repository.connections = [makeConnection({ storeConnectionId: 21, status: "needs_reauth" })];

    const result = await service.listForAdmin({
      statuses: ["needs_reauth"],
      platform: "ebay",
      vendorId: 10,
      search: "External",
      page: 1,
      limit: 25,
    });

    expect(result.items[0]).toMatchObject({
      storeConnectionId: 21,
      status: "needs_reauth",
      vendor: { vendorId: 10 },
    });
    expect(repository.lastListForAdminInput).toMatchObject({
      statuses: ["needs_reauth"],
      platform: "ebay",
      vendorId: 10,
      search: "External",
      page: 1,
      limit: 25,
    });
  });

  it("rejects invalid admin store connection list filters before repository calls", async () => {
    await expect(service.listForAdmin({
      statuses: ["invalid"],
      page: 1,
      limit: 50,
    })).rejects.toMatchObject({
      code: "DROPSHIP_STORE_CONNECTION_LIST_INVALID_INPUT",
    });
    expect(repository.lastListForAdminInput).toBeNull();
  });
});

class FakeVendorProvisioningService {
  vendor = makeVendor();

  async provisionForMember(memberId: string): Promise<DropshipProvisionVendorRepositoryResult> {
    return {
      vendor: { ...this.vendor, memberId },
      created: false,
      changedFields: [],
    };
  }
}

class FakeStateSigner implements DropshipOAuthStateSigner {
  payload: DropshipOAuthStatePayload | null = null;
  lastPayload: DropshipOAuthStatePayload | null = null;

  sign(payload: DropshipOAuthStatePayload): string {
    this.lastPayload = payload;
    this.payload = payload;
    return "fake-state";
  }

  verify(): DropshipOAuthStatePayload {
    if (!this.payload) {
      throw new Error("missing fake state");
    }
    return this.payload;
  }
}

class FakeOAuthProvider implements DropshipMarketplaceOAuthProvider {
  authorizationCalls: Array<Parameters<DropshipMarketplaceOAuthProvider["createAuthorizationUrl"]>[0]> = [];
  externalAccountId: string | null = null;
  providerEnvironment = "test";
  externalAccountIdentityScheme: string | null = "provider_user_id";
  providerAccountUsername: string | null = null;
  usernameOnlyIdentity = false;
  externalDisplayName: string | null = null;
  exchangeError: Error | null = null;
  exchangeCalls: Array<{
    code: string;
    shopDomain: string | null;
    query: CompleteOAuthQuery;
  }> = [];

  constructor(readonly platform: "ebay" | "shopify") {}

  createAuthorizationUrl(
    input: Parameters<DropshipMarketplaceOAuthProvider["createAuthorizationUrl"]>[0],
  ): DropshipStoreConnectionOAuthStart {
    this.authorizationCalls.push(input);
    return {
      authorizationUrl: `https://${this.platform}.example.test/oauth?state=${input.state}`,
      platform: this.platform,
      shopDomain: input.shopDomain,
      expiresAt: new Date(now.getTime() + 60000),
      scopes: ["scope"],
      environment: "test",
    };
  }

  async exchangeCode(input: {
    code: string;
    shopDomain: string | null;
    query: CompleteOAuthQuery;
  }): Promise<DropshipStoreConnectionTokenGrant> {
    this.exchangeCalls.push(input);
    if (this.exchangeError) {
      throw this.exchangeError;
    }
    const usernameOnly = this.platform === "ebay" && this.usernameOnlyIdentity;
    return {
      accessToken: "access-token",
      refreshToken: this.platform === "ebay" ? "refresh-token" : null,
      accessTokenExpiresAt: new Date(now.getTime() + 3600000),
      externalAccountId: usernameOnly ? null : (this.externalAccountId ?? `external-${this.platform}`),
      providerEnvironment: this.providerEnvironment,
      externalAccountIdentityScheme: usernameOnly ? null : this.externalAccountIdentityScheme,
      providerAccountUsername: usernameOnly ? this.providerAccountUsername : null,
      externalDisplayName: this.externalDisplayName
        ?? (usernameOnly ? this.providerAccountUsername : `External ${this.platform}`),
    };
  }
}

class FakePostConnectProvider implements DropshipStoreConnectionPostConnectProvider {
  calls: Array<Parameters<DropshipStoreConnectionPostConnectProvider["afterStoreConnected"]>[0]> = [];
  error: Error | null = null;

  async afterStoreConnected(
    input: Parameters<DropshipStoreConnectionPostConnectProvider["afterStoreConnected"]>[0],
  ): Promise<void> {
    this.calls.push(input);
    if (this.error) {
      throw this.error;
    }
  }
}

class FakeNotificationSender {
  sent: DropshipNotificationSenderInput[] = [];
  error: Error | null = null;

  async send(input: DropshipNotificationSenderInput): Promise<void> {
    this.sent.push(input);
    if (this.error) {
      throw this.error;
    }
  }
}

class FakeTokenCipher implements DropshipStoreTokenCipher {
  seal(input: {
    tokenKind: "access" | "refresh";
    token: string;
    vendorId: number;
    platform: "ebay" | "shopify";
    expiresAt: Date | null;
  }): DropshipStoreConnectionTokenRecord {
    return {
      tokenKind: input.tokenKind,
      tokenRef: `${input.platform}-${input.tokenKind}-ref`,
      keyId: "test-key",
      ciphertext: "ciphertext",
      iv: "iv",
      authTag: "tag",
      expiresAt: input.expiresAt,
    };
  }
}

class FakeStoreConnectionRepository implements DropshipStoreConnectionRepository {
  connections: DropshipStoreConnectionProfile[] = [];
  lastConnectInput: Parameters<DropshipStoreConnectionRepository["connectStore"]>[0] | null = null;
  lastAdminDisconnectInput: Parameters<DropshipStoreConnectionRepository["disconnectStoreForAdmin"]>[0] | null = null;
  lastListForAdminInput: Parameters<DropshipStoreConnectionRepository["listForAdmin"]>[0] | null = null;
  lastOrderProcessingConfigInput: Parameters<DropshipStoreConnectionRepository["updateOrderProcessingConfig"]>[0] | null = null;
  marketplaceIdentityBound = false;

  async listByVendorId(): Promise<DropshipStoreConnectionProfile[]> {
    return this.connections;
  }

  async listForAdmin(
    input: Parameters<DropshipStoreConnectionRepository["listForAdmin"]>[0],
  ): Promise<Awaited<ReturnType<DropshipStoreConnectionRepository["listForAdmin"]>>> {
    this.lastListForAdminInput = input;
    return {
      items: this.connections.map((connection) => ({
        ...connection,
        vendor: {
          vendorId: connection.vendorId,
          memberId: "member-1",
          businessName: "Vendor",
          email: "vendor@cardshellz.test",
          status: "active",
          entitlementStatus: "active",
        },
        listingConfig: {
          isConfigured: false,
          isActive: false,
          listingMode: null,
          inventoryMode: null,
          priceMode: null,
          requiredConfigKeys: [],
          requiredProductFields: [],
          updatedAt: null,
        },
        setupCheckSummary: {
          openCount: 1,
          errorCount: connection.status === "needs_reauth" ? 1 : 0,
          warningCount: 0,
        },
      })),
      total: this.connections.length,
      page: input.page,
      limit: input.limit,
    };
  }

  async countActiveByVendorId(): Promise<number> {
    return this.connections.filter((connection) => (
      ["connected", "needs_reauth", "refresh_failed", "grace_period", "paused"].includes(connection.status)
    )).length;
  }

  async hasReconnectableConnection(
    input: Parameters<DropshipStoreConnectionRepository["hasReconnectableConnection"]>[0],
  ): Promise<boolean> {
    return this.connections.some((connection) => (
      connection.vendorId === input.vendorId
      && connection.platform === input.platform
      && ["connected", "needs_reauth", "refresh_failed", "grace_period", "disconnected"].includes(connection.status)
    ));
  }

  async isMarketplaceIdentityBound(): Promise<boolean> {
    return this.marketplaceIdentityBound;
  }

  async claimObservedProviderAccount(
    input: Parameters<DropshipStoreConnectionRepository["claimObservedProviderAccount"]>[0],
  ): Promise<Awaited<ReturnType<DropshipStoreConnectionRepository["claimObservedProviderAccount"]>>> {
    const existing = this.connections.find(
      (connection) => connection.storeConnectionId === input.storeConnectionId,
    );
    if (!existing) throw new Error("missing fake connection");
    const exactIdentity = existing.platform === input.platform
      && existing.providerEnvironment === input.providerEnvironment
      && existing.externalAccountId === input.externalAccountId
      && existing.externalAccountIdentityScheme === input.externalAccountIdentityScheme;
    if (exactIdentity && existing.externalAccountVerifiedAt !== null) {
      return { connection: existing, claimed: false };
    }
    const updated = makeConnection({
      ...existing,
      providerEnvironment: input.providerEnvironment,
      externalAccountId: input.externalAccountId,
      externalAccountIdentityScheme: input.externalAccountIdentityScheme,
      externalAccountVerifiedAt: input.observedAt,
      updatedAt: input.observedAt,
    });
    this.connections = [updated];
    return { connection: updated, claimed: true };
  }

  async connectStore(input: Parameters<DropshipStoreConnectionRepository["connectStore"]>[0]): Promise<DropshipStoreConnectionProfile> {
    this.lastConnectInput = input;
    const existing = input.targetStoreConnectionId === null
      ? this.connections.find((connection) => (
          connection.vendorId === input.vendorId
          && connection.platform === input.platform
          && ["connected", "needs_reauth", "refresh_failed", "grace_period", "disconnected"].includes(connection.status)
        ))
      : this.connections.find((connection) => (
          connection.vendorId === input.vendorId
          && connection.storeConnectionId === input.targetStoreConnectionId
        ));
    const connection = makeConnection({
      storeConnectionId: existing?.storeConnectionId ?? 20,
      vendorId: input.vendorId,
      platform: input.platform,
      externalAccountId: input.externalAccountId,
      providerEnvironment: input.providerEnvironment,
      externalAccountIdentityScheme: input.externalAccountIdentityScheme,
      externalAccountVerifiedAt: input.externalAccountVerifiedAt,
      externalDisplayName: input.externalDisplayName,
      shopDomain: input.shopDomain,
      status: "connected",
      tokenExpiresAt: input.tokenExpiresAt,
      hasAccessToken: true,
      hasRefreshToken: input.refreshTokenRef !== null,
      launchReady: false,
    });
    this.connections = [connection];
    return connection;
  }

  async recordPostConnectSetupSucceeded(
    input: Parameters<DropshipStoreConnectionRepository["recordPostConnectSetupSucceeded"]>[0],
  ): Promise<DropshipStoreConnectionProfile> {
    return this.updateSetupStatus(input.storeConnectionId, "ready", input.completedAt);
  }

  async recordPostConnectSetupFailed(
    input: Parameters<DropshipStoreConnectionRepository["recordPostConnectSetupFailed"]>[0],
  ): Promise<DropshipStoreConnectionProfile> {
    return this.updateSetupStatus(input.storeConnectionId, "attention_required", input.failedAt);
  }

  async disconnectStore(input: Parameters<DropshipStoreConnectionRepository["disconnectStore"]>[0]): Promise<DropshipStoreConnectionProfile> {
    const connection = this.connections.find((item) => item.storeConnectionId === input.storeConnectionId);
    if (!connection) throw new Error("missing fake connection");
    const updated = {
      ...connection,
      status: "grace_period" as const,
      launchReady: false,
      disconnectReason: input.reason,
      disconnectedAt: input.disconnectedAt,
      graceEndsAt: input.graceEndsAt,
    };
    this.connections = [updated];
    return updated;
  }

  async disconnectStoreForAdmin(
    input: Parameters<DropshipStoreConnectionRepository["disconnectStoreForAdmin"]>[0],
  ): Promise<DropshipStoreConnectionProfile> {
    this.lastAdminDisconnectInput = input;
    const connection = this.connections.find((item) => item.storeConnectionId === input.storeConnectionId);
    if (!connection) throw new Error("missing fake connection");
    const updated = {
      ...connection,
      status: "grace_period" as const,
      setupStatus: "attention_required",
      launchReady: false,
      disconnectReason: input.reason,
      disconnectedAt: input.disconnectedAt,
      graceEndsAt: input.graceEndsAt,
    };
    this.connections = [updated];
    return updated;
  }

  async updateOrderProcessingConfig(
    input: Parameters<DropshipStoreConnectionRepository["updateOrderProcessingConfig"]>[0],
  ): Promise<DropshipStoreConnectionProfile> {
    this.lastOrderProcessingConfigInput = input;
    const connection = this.connections.find((item) => item.storeConnectionId === input.storeConnectionId);
    if (!connection) throw new Error("missing fake connection");
    const updated = {
      ...connection,
      orderProcessingConfig: {
        defaultWarehouseId: input.defaultWarehouseId,
      },
      updatedAt: input.updatedAt,
    };
    this.connections = [updated];
    return updated;
  }

  async listSetupChecks(): Promise<Record<number, DropshipStoreConnectionSetupCheck[]>> {
    return {};
  }

  private updateSetupStatus(
    storeConnectionId: number,
    setupStatus: DropshipStoreConnectionProfile["setupStatus"],
    updatedAt: Date,
  ): DropshipStoreConnectionProfile {
    const connection = this.connections.find((item) => item.storeConnectionId === storeConnectionId);
    if (!connection) throw new Error("missing fake connection");
    const updated = {
      ...connection,
      setupStatus,
      updatedAt,
    };
    const launchReady = isDropshipStoreConnectionLaunchReady({
      platform: updated.platform,
      status: updated.status,
      setupStatus: updated.setupStatus,
      hasAccessToken: updated.hasAccessToken,
      hasRefreshToken: updated.hasRefreshToken,
    });
    const withLaunchReady = {
      ...updated,
      launchReady,
    };
    this.connections = [withLaunchReady];
    return withLaunchReady;
  }
}

function makeVendor(overrides: Partial<DropshipProvisionedVendorProfile> = {}): DropshipProvisionedVendorProfile {
  return {
    vendorId: 10,
    memberId: "member-1",
    currentSubscriptionId: "sub-1",
    currentPlanId: "ops-plan",
    businessName: null,
    contactName: null,
    email: "vendor@cardshellz.test",
    phone: null,
    status: "active",
    entitlementStatus: "active",
    entitlementCheckedAt: now,
    membershipGraceEndsAt: null,
    includedStoreConnections: 1,
    standingReason: null,
    pausedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeStoreConnectionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 20,
    vendor_id: 10,
    platform: "ebay",
    external_account_id: "external-ebay",
    provider_environment: "sandbox",
    external_account_identity_scheme: "provider_user_id",
    external_account_verified_at: now,
    external_display_name: "External ebay",
    shop_domain: null,
    access_token_ref: "access-ref",
    refresh_token_ref: "refresh-ref",
    token_expires_at: new Date(now.getTime() + 3600000),
    status: "connected",
    setup_status: "ready",
    disconnect_reason: null,
    disconnected_at: null,
    grace_ends_at: null,
    last_sync_at: null,
    last_order_sync_at: null,
    last_inventory_sync_at: null,
    config: {},
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function makeConnection(overrides: Partial<DropshipStoreConnectionProfile> = {}): DropshipStoreConnectionProfile {
  return {
    storeConnectionId: 20,
    vendorId: 10,
    platform: "ebay",
    externalAccountId: "external-ebay",
    providerEnvironment: "test",
    externalAccountIdentityScheme: "provider_user_id",
    externalAccountVerifiedAt: now,
    externalDisplayName: "External ebay",
    shopDomain: null,
    status: "connected",
    setupStatus: "pending",
    disconnectReason: null,
    disconnectedAt: null,
    graceEndsAt: null,
    tokenExpiresAt: new Date(now.getTime() + 3600000),
    hasAccessToken: true,
    hasRefreshToken: true,
    launchReady: false,
    lastSyncAt: null,
    lastOrderSyncAt: null,
    lastInventorySyncAt: null,
    orderProcessingConfig: {
      defaultWarehouseId: null,
    },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function oauthTargetStateFields(connection: DropshipStoreConnectionProfile): Pick<
  DropshipOAuthStatePayload,
  "targetStoreConnectionId" | "targetConnectionFingerprint" | "targetConnectionUpdatedAt"
> {
  const fingerprint = createHash("sha256")
    .update([
      connection.storeConnectionId,
      connection.platform,
      connection.providerEnvironment ?? "",
      connection.externalAccountIdentityScheme ?? "",
      connection.externalAccountId ?? "",
    ].join("\u0000"))
    .digest("hex")
    .slice(0, 32);
  return {
    targetStoreConnectionId: connection.storeConnectionId,
    targetConnectionFingerprint: fingerprint,
    targetConnectionUpdatedAt: connection.updatedAt.toISOString(),
  };
}
