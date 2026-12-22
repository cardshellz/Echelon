import { createHmac } from "crypto";
import http from "http";
import { AddressInfo } from "net";
import type { Pool } from "pg";
import express, { type Express } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerDropshipMarketplaceOrderIntakeRoutes } from "../../interfaces/http/dropship-marketplace-order-intake.routes";
import type { DropshipNotificationSenderInput } from "../../application/dropship-ports";
import type { ShopifyOrderReader } from "../../infrastructure/dropship-shopify-order-verification";
import type { DropshipMarketplaceStoreCredentials } from "../../infrastructure/dropship-marketplace-credentials";
import { PgDropshipOrderIntakeSourceRepository } from "../../infrastructure/dropship-order-intake-source.repository";
import type {
  DropshipOrderIntakeSourceRepository,
  DropshipOrderIntakeSourceStoreConnection,
  DropshipShopifyStoreUninstallResult,
} from "../../infrastructure/dropship-order-intake-source.repository";

vi.mock("../../../../db", () => ({
  pool: {},
  db: {},
}));

const now = new Date("2026-05-03T22:00:00.000Z");
const secret = "shopify-webhook-secret";

describe("Shopify dropship app uninstall webhook route", () => {
  let server: { url: string; close: () => Promise<void> };
  let sourceRepository: FakeDropshipOrderIntakeSourceRepository;
  let notificationSender: FakeNotificationSender;

  beforeEach(async () => {
    sourceRepository = new FakeDropshipOrderIntakeSourceRepository();
    notificationSender = new FakeNotificationSender();
    server = await startServer(buildApp(sourceRepository, notificationSender));
  });

  afterEach(async () => {
    await server.close();
  });

  it("verifies Shopify HMAC and disconnects the matching store connection", async () => {
    const payload = {
      id: 548380009,
      myshopify_domain: "vendor-shop.myshopify.com",
    };
    const response = await signedShopifyWebhookRequest(
      server.url,
      "/api/dropship/webhooks/shopify/app/uninstalled",
      payload,
      {
        "x-shopify-shop-domain": "vendor-shop.myshopify.com",
        "x-shopify-webhook-id": "webhook-1",
      },
    );

    expect(response).toEqual({
      status: 200,
      body: {
        status: "disconnected",
        changed: true,
        storeConnectionId: 22,
        previousStatus: "connected",
      },
    });
    expect(sourceRepository.lastUninstallInput).toEqual({
      shopDomain: "vendor-shop.myshopify.com",
      signedShopId: "548380009", signedShopDomain: "vendor-shop.myshopify.com",
      occurredAt: now,
      webhookId: "webhook-1",
    });
    expect(notificationSender.sent[0]).toMatchObject({
      vendorId: 10,
      eventType: "dropship_store_disconnected",
      critical: true,
      channels: ["email", "in_app"],
      title: "Store disconnected",
      message: expect.stringContaining("Set any remaining Card Shellz products to Draft"),
      idempotencyKey: "shopify-uninstall:22:webhook-1",
      payload: {
        vendorId: 10,
        storeConnectionId: 22,
        platform: "shopify",
        shopDomain: "vendor-shop.myshopify.com",
        previousStatus: "connected",
        status: "disconnected",
        disconnectReason: "Shopify app uninstalled.",
        webhookId: "webhook-1",
        occurredAt: "2026-05-03T22:00:00.000Z",
      },
    });
  });

  it.each([
    { id: 548380009, test: true }, { id: 548380009, financial_status: "paid", line_items: [] },
    { id: 548380009, myshopify_domain: "other.myshopify.com" },
    { id: "0548380009" }, { id: Number.MAX_SAFE_INTEGER + 1 },
    { id: 548380009, admin_graphql_api_id: "gid://shopify/Order/548380009" },
  ])("refuses signed orders and conflicting uninstall identities before lookup (%#)", async payload => {
    const result = await signedShopifyWebhookRequest(server.url, "/api/dropship/webhooks/shopify/app/uninstalled",
      payload, { "x-shopify-shop-domain": "vendor-shop.myshopify.com", "x-shopify-topic": "app/uninstalled" });
    expect(result.status).toBe(401);
    expect(sourceRepository.lastUninstallInput).toBeNull();
    expect(notificationSender.sent).toHaveLength(0);
  });

  it("rejects app uninstall webhooks with an invalid HMAC", async () => {
    const response = await fetch(`${server.url}/api/dropship/webhooks/shopify/app/uninstalled`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-shop-domain": "vendor-shop.myshopify.com",
        "x-shopify-hmac-sha256": "invalid",
      },
      body: JSON.stringify({ id: 548380009 }),
    });

    expect(response.status).toBe(401);
    expect(sourceRepository.lastUninstallInput).toBeNull();
    expect(notificationSender.sent).toHaveLength(0);
  });

  it("acknowledges app uninstall webhooks for stores that are not connected", async () => {
    sourceRepository.uninstallResult = {
      matched: false,
      changed: false,
      vendorId: null,
      storeConnectionId: null,
      previousStatus: null,
    };

    const response = await signedShopifyWebhookRequest(
      server.url,
      "/api/dropship/webhooks/shopify/app/uninstalled",
      { id: 548380009 },
      {
        "x-shopify-shop-domain": "missing-shop.myshopify.com",
      },
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({
      status: "ignored",
      reason: "store_connection_not_found",
    });
    expect(notificationSender.sent).toHaveLength(0);
  });

  it("does not fail the Shopify uninstall webhook when notification delivery fails", async () => {
    notificationSender.error = new Error("email unavailable");

    const response = await signedShopifyWebhookRequest(
      server.url,
      "/api/dropship/webhooks/shopify/app/uninstalled",
      { id: 548380009 },
      {
        "x-shopify-shop-domain": "vendor-shop.myshopify.com",
        "x-shopify-webhook-id": "webhook-2",
      },
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: "disconnected",
      changed: true,
      storeConnectionId: 22,
    });
    expect(notificationSender.sent).toHaveLength(1);
  });
});

describe("sandbox Shopify inbound isolation", () => {
  const shop = "shop-a.myshopify.com";
  const second = "shop-b.myshopify.com";
  const sandboxSecret = "sandbox-webhook-fixture";
  const sandboxEnv = {
    DROPSHIP_REQUIRE_SANDBOX: "true",
    DROPSHIP_SHOPIFY_SANDBOX_SHOPS: `${shop}:10,${second}:9007199254740993`,
    DROPSHIP_SHOPIFY_WEBHOOK_SECRET: sandboxSecret,
    DROPSHIP_SHOPIFY_API_SECRET: sandboxSecret,
    SHOPIFY_WEBHOOK_SECRET: "shared-webhook-fixture",
    SHOPIFY_API_SECRET: "shared-api-fixture",
  };
  const order = { id: 555, financial_status: "paid", line_items: [{ id: 111, quantity: 1, price: "1.00" }] };
  const uninstall = { id: 10, myshopify_domain: shop };
  const headers = { "x-shopify-shop-domain": shop };
  const grant: DropshipMarketplaceStoreCredentials = {
    vendorId: 10, storeConnectionId: 22, platform: "shopify", shopDomain: shop, status: "connected",
    externalAccountId: "10", providerEnvironment: "production", externalAccountIdentityScheme: "provider_user_id",
    externalAccountVerifiedAt: now, externalDisplayName: null, config: { tokenMetadata: { partnerDevelopment: true } },
    accessToken: "fixture-grant", accessTokenRef: "fixture-ref", accessTokenExpiresAt: null,
    refreshToken: null, refreshTokenRef: null, refreshTokenExpiresAt: null,
  };
  const adminShop = { id: "gid://shopify/Shop/10", myshopifyDomain: shop, plan: { partnerDevelopment: true } };
  const adminOrder = { id: "gid://shopify/Order/555" };
  const loadForStoreConnection = vi.fn<ShopifyOrderReader["credentials"]["loadForStoreConnection"]>();
  const fetchImpl = vi.fn<typeof fetch>();
  const recordMarketplaceOrder = vi.fn();
  const lookup = vi.fn<DropshipOrderIntakeSourceRepository["findShopifyStoreConnectionByShopDomain"]>();
  let source: FakeDropshipOrderIntakeSourceRepository;
  let sender: FakeNotificationSender;

  beforeEach(() => {
    source = new FakeDropshipOrderIntakeSourceRepository();
    sender = new FakeNotificationSender();
    loadForStoreConnection.mockReset().mockResolvedValue(grant);
    fetchImpl.mockReset().mockResolvedValue(Response.json({ data: { shop: adminShop, order: adminOrder } }));
    source.findShopifyStoreConnectionByShopDomain = lookup.mockReset().mockResolvedValue({
      vendorId: 10, storeConnectionId: 22, platform: "shopify", shopDomain: shop, status: "connected",
      setupStatus: "ready",
      accessTokenRef: grant.accessTokenRef, externalAccountId: grant.externalAccountId, partnerDevelopment: true,
    });
    recordMarketplaceOrder.mockReset().mockResolvedValue({
      action: "created", intake: { intakeId: 44, status: "received" },
    });
  });

  async function post(
    path: string,
    payload: Record<string, unknown>,
    requestHeaders: Record<string, string> = headers,
    signingSecret = sandboxSecret,
    env: NodeJS.ProcessEnv = sandboxEnv,
  ) {
    const server = await startServer(buildApp(source, sender, env, recordMarketplaceOrder, {
      credentials: { loadForStoreConnection }, fetchImpl,
    }));
    try {
      return await signedShopifyWebhookRequest(server.url, "/api/dropship/webhooks/shopify/" + path,
        payload, requestHeaders, signingSecret);
    } finally {
      await server.close();
    }
  }

  function expectNoWrites(): void {
    expect(recordMarketplaceOrder).not.toHaveBeenCalled();
    expect(source.lastUninstallInput).toBeNull();
    expect(sender.sent).toHaveLength(0);
  }

  function expectNoEffects(): void {
    expect(lookup).not.toHaveBeenCalled();
    expect(loadForStoreConnection).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expectNoWrites();
  }

  it("requires the pinned shop and its app for same-site uninstall without live notifications", async () => {
    const env = {
      DROPSHIP_SHOPIFY_ENABLED: "true", DROPSHIP_SHOPIFY_TEST_STORE: "10:" + shop + ":10",
      DROPSHIP_SHOPIFY_API_KEY: "fixture", DROPSHIP_SHOPIFY_API_SECRET: secret,
    };
    const path = "app/uninstalled";
    const topicHeaders = { ...headers, "x-shopify-topic": path };
    expect((await post(path, uninstall, headers, secret, env)).status).toBe(401);
    expect((await post(path, { id: 10 }, topicHeaders, secret, env)).status).toBe(401);
    expect((await post(path, { ...uninstall, id: 11 }, topicHeaders, secret, env)).status).toBe(401);
    expect((await post(path, uninstall, topicHeaders, secret, { ...env, DROPSHIP_SHOPIFY_API_SECRET: "other" })).status).toBe(401);
    expectNoEffects();
    expect((await post(path, uninstall, topicHeaders, secret, env)).status).toBe(200);
    expect(source.lastUninstallInput).toMatchObject({ signedShopId: "10", signedShopDomain: shop });
    expect(sender.sent).toHaveLength(0);
  });

  it.each([secret, sandboxEnv.SHOPIFY_WEBHOOK_SECRET, sandboxEnv.SHOPIFY_API_SECRET])(
    "rejects injected and shared signing keys (%#)", async signingSecret => {
      const result = await post("app/uninstalled", uninstall, headers, signingSecret);
      expect(result.status).toBe(401);
      expectNoEffects();
    },
  );

  it.each([
    { DROPSHIP_SHOPIFY_WEBHOOK_SECRET: undefined, DROPSHIP_SHOPIFY_API_SECRET: sandboxSecret },
    { DROPSHIP_SHOPIFY_WEBHOOK_SECRET: " " },
    { DROPSHIP_SHOPIFY_API_SECRET: "other-app" },
    { SHOPIFY_WEBHOOK_SECRET: " " + sandboxSecret },
    { SHOPIFY_API_SECRET: sandboxSecret },
    { DROPSHIP_REQUIRE_SANDBOX: "false" },
  ])("fails closed on missing or shared sandbox configuration (%#)", async overrides => {
    const result = await post("orders/paid", order, headers, sandboxSecret, { ...sandboxEnv, ...overrides });
    expect(result.status).toBe(503);
    expectNoEffects();
  });

  it.each([
    ["orders/create", order, { "x-shopify-shop-domain": "live.myshopify.com" }],
    ["orders/paid", { ...order, shop_domain: shop }, {}],
    ["orders/paid", order, { "x-shopify-shop-domain": "shop-a" }],
    ["orders/paid", { ...order, shop_domain: second }, headers],
    ["orders/create", { ...order, shop_id: "9007199254740993" }, headers],
    ["orders/create", { ...order, myshopify_domain: null }, headers],
    ["orders/create", order, { ...headers, "x-shopify-shop-id": "99" }],
    ["app/uninstalled", uninstall, { "x-shopify-shop-domain": "live.myshopify.com" }],
    ["app/uninstalled", { id: 10, myshopify_domain: second }, headers],
    ["app/uninstalled", { id: 10 }, { "x-shopify-shop-domain": second }],
    ["app/uninstalled", { myshopify_domain: shop }, headers],
    ["app/uninstalled", { id: ["10"] }, headers],
    ["app/uninstalled", { id: Number.MAX_SAFE_INTEGER + 1 }, { "x-shopify-shop-domain": second }],
    ["app/uninstalled", { ...uninstall, admin_graphql_api_id: "gid://shopify/Shop/55" }, headers],
  ] as const)("rejects invalid shop identities before side effects on %s (%#)", async (path, payload, requestHeaders) => {
    const result = await post(path, payload, requestHeaders);
    expect(result).toMatchObject({ status: 403, body: { error: { code: "DROPSHIP_SANDBOX_SHOP_INVALID" } } });
    expectNoEffects();
  });

  it("refuses malformed test flags even for approved sandbox shops", async () => {
    const result = await post("orders/paid", { ...order, test: "true" });
    expect(result.status).toBe(400);
    expectNoEffects();
  });

  it.each(["orders/create", "orders/paid"])("proves %s test order ownership with the selected shop's grant", async path => {
    const result = await post(path, { ...order, test: true });
    expect(result.status).toBe(200);
    expect(lookup).toHaveBeenCalledWith(shop);
    expect(loadForStoreConnection).toHaveBeenCalledWith({ vendorId: 10, storeConnectionId: 22, platform: "shopify" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(new URL(String(url)).origin).toBe("https://" + shop);
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("X-Shopify-Access-Token")).toBe(grant.accessToken);
    const body = JSON.parse(String(init?.body));
    expect(body.query).toMatch(/^\s*query .*\{\s*shop \{ id myshopifyDomain plan \{ partnerDevelopment \} \}\s*order\(id: \$id\) \{ id \}/);
    expect(body.variables).toEqual({ id: adminOrder.id });
    expect(recordMarketplaceOrder).toHaveBeenCalledWith(expect.objectContaining({
      externalOrderId: "gid://shopify/Order/555", rawPayload: { ...order, test: true },
    }), { shopDomain: shop, accessTokenRef: "fixture-ref", externalAccountId: "10", partnerDevelopment: true });
  });

  it("rejects the same signed order replayed against the other approved shop where it does not exist", async () => {
    const other = { vendorId: 11, storeConnectionId: 33, shopDomain: second };
    lookup.mockResolvedValue({ ...other, platform: "shopify", status: "connected", setupStatus: "ready",
      accessTokenRef: grant.accessTokenRef, externalAccountId: "9007199254740993", partnerDevelopment: true });
    loadForStoreConnection.mockResolvedValue({ ...grant, ...other, externalAccountId: "9007199254740993" });
    fetchImpl.mockResolvedValue(Response.json({ data: {
      shop: { ...adminShop, id: "gid://shopify/Shop/9007199254740993", myshopifyDomain: second }, order: null,
    } }));
    const result = await post("orders/paid", { ...order, test: true }, { "x-shopify-shop-domain": second });
    expect(result.status).toBe(403);
    expect(loadForStoreConnection).toHaveBeenCalledWith({ vendorId: 11, storeConnectionId: 33, platform: "shopify" });
    expect(new URL(String(fetchImpl.mock.calls[0][0])).origin).toBe("https://" + second);
    expectNoWrites();
  });

  it.each([
    { id: 555, admin_graphql_api_id: "gid://shopify/Order/556" },
    { id: Number.MAX_SAFE_INTEGER + 1, admin_graphql_api_id: "gid://shopify/Order/9007199254740992" },
    { id: "0555" },
  ])("rejects inconsistent or ambiguous order IDs before opening the grant (%#)", async fields => {
    const result = await post("orders/create", { ...order, ...fields });
    expect(result.status).toBe(403);
    expect(loadForStoreConnection).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it("refuses a mismatched store lookup before opening the grant", async () => {
    lookup.mockResolvedValue({ ...grant, shopDomain: second });
    expect((await post("orders/paid", order)).status).toBe(403);
    expect(loadForStoreConnection).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it.each(["pending", "attention_required", undefined])("defers intake before opening a grant with setup %s", async setupStatus => {
    lookup.mockResolvedValue({ ...grant, setupStatus, partnerDevelopment: true });
    const result = await post("orders/paid", order);
    expect(result).toMatchObject({ status: 503, body: { error: { code: "DROPSHIP_SANDBOX_ORDER_CHECK_UNAVAILABLE" } } });
    expect(loadForStoreConnection).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it("does not send an order lookup with a grant that changed after store selection", async () => {
    loadForStoreConnection.mockResolvedValue({ ...grant, accessTokenRef: "rotated" });
    expect((await post("orders/paid", order)).status).toBe(503);
    expect(fetchImpl).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it.each([
    { vendorId: 11 }, { storeConnectionId: 33 }, { shopDomain: second }, { externalAccountId: "11" },
    { status: "paused" }, { externalAccountVerifiedAt: null }, { accessTokenExpiresAt: now },
    { config: { tokenMetadata: { partnerDevelopment: false } } },
  ])("refuses mismatched or unusable saved grants before transport (%#)", async fields => {
    loadForStoreConnection.mockResolvedValue({ ...grant, ...fields });
    expect((await post("orders/create", order)).status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it.each([
    { shop: { ...adminShop, id: "gid://shopify/Shop/11" }, order: adminOrder },
    { shop: { ...adminShop, myshopifyDomain: second }, order: adminOrder },
    { shop: { ...adminShop, plan: { partnerDevelopment: false } }, order: adminOrder },
    { shop: adminShop, order: { id: "gid://shopify/Order/556" } },
    { shop: adminShop },
  ])("refuses mismatched or missing Admin evidence (%#)", async data => {
    fetchImpl.mockResolvedValue(Response.json({ data }));
    expect((await post("orders/paid", order)).status).toBe(403);
    expectNoWrites();
  });

  it.each(["vault", "timeout", "graphql"])("fails closed and redacts a %s failure", async failure => {
    if (failure === "vault") loadForStoreConnection.mockRejectedValue(new Error(grant.accessToken));
    if (failure === "timeout") fetchImpl.mockRejectedValue(new DOMException(grant.accessToken, "TimeoutError"));
    if (failure === "graphql") fetchImpl.mockResolvedValue(Response.json({
      data: { shop: adminShop, order: adminOrder }, errors: [{ message: grant.accessToken }],
    }));
    const result = await post("orders/paid", order);
    expect(result.status).toBe(503);
    expect(JSON.stringify(result.body)).not.toContain(grant.accessToken);
    expect(fetchImpl).toHaveBeenCalledTimes(failure === "vault" ? 0 : 1);
    expectNoWrites();
  });

  it.each([[shop, 10], [second, "9007199254740993"]] as const)(
    "permits uninstall with a matching signed shop ID for %s", async (domain, id) => {
      const result = await post("app/uninstalled", { id, myshopify_domain: domain }, { "x-shopify-shop-domain": domain });
      expect(result.status).toBe(200);
      expect(source.lastUninstallInput).toMatchObject({ shopDomain: domain, sandboxShopId: String(id) });
      expect(sender.sent).toHaveLength(1);
    },
  );
});

describe("locked Shopify uninstall grant", () => {
  const shopDomain = "shop-a.myshopify.com";
  const env = { DROPSHIP_REQUIRE_SANDBOX: "true", DROPSHIP_SHOPIFY_SANDBOX_SHOPS: shopDomain + ":10,shop-b.myshopify.com:20" };
  const liveInput = { shopDomain, signedShopId: "10", signedShopDomain: shopDomain, occurredAt: now, webhookId: "fixture-uninstall" };
  const input = { ...liveInput, sandboxShopId: "10" };
  const row = {
    id: 22, vendor_id: 10, platform: "shopify", shop_domain: shopDomain, status: "connected",
    external_account_id: "10", provider_environment: "production", external_account_identity_scheme: "provider_user_id",
    external_account_verified_at: now, config: { tokenMetadata: { partnerDevelopment: true } },
  };

  function harness(overrides: Record<string, unknown>, environment: NodeJS.ProcessEnv = env) {
    const query = vi.fn(async (sql: string) => ({ rows: sql.startsWith("SELECT") ? [{ ...row, ...overrides }] : [] }));
    const release = vi.fn();
    const connect = vi.fn(async () => ({ query, release }));
    const repository = new PgDropshipOrderIntakeSourceRepository({ connect } as unknown as Pool, environment);
    const statements = () => query.mock.calls.map(([sql]) => sql.split(/\s/)[0]);
    return { repository, connect, query, statements, release };
  }

  it.each([liveInput, { ...input, sandboxShopId: "20" }])("requires the signed shop ID before checkout (%#)", async request => {
    const { repository, connect } = harness({});
    await expect(repository.markShopifyStoreUninstalled(request)).rejects.toMatchObject({ code: "DROPSHIP_SANDBOX_SHOP_INVALID" });
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    { external_account_id: "20" }, { external_account_id: null }, { external_account_identity_scheme: null },
    { external_account_verified_at: null }, { external_account_verified_at: new Date(now.getTime() + 1) },
    { provider_environment: null }, { config: null }, { config: { tokenMetadata: { partnerDevelopment: false } } },
  ])("rolls back without disconnect, token deletion or audit on a stale grant (%#)", async overrides => {
    const { repository, statements, query, release } = harness(overrides);
    await expect(repository.markShopifyStoreUninstalled(input)).rejects.toMatchObject({ code: "DROPSHIP_SANDBOX_GRANT_INVALID" });
    expect(statements()).toEqual(["BEGIN", "SELECT", "ROLLBACK"]);
    expect(query.mock.calls[1][0]).toMatch(/external_account_id[\s\S]*external_account_verified_at[\s\S]*FOR UPDATE/);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("disconnects only after validating the locked development grant", async () => {
    const { repository, statements } = harness({});
    await expect(repository.markShopifyStoreUninstalled(input)).resolves.toMatchObject({ changed: true, storeConnectionId: 22 });
    expect(statements()).toEqual(["BEGIN", "SELECT", "UPDATE", "DELETE", "INSERT", "COMMIT"]);
  });

  it.each([
    { external_account_id: "99" }, { external_account_id: null },
  ])("requires the locked ID for a domainless signed body (%#)", async overrides => {
    const { repository, statements } = harness(overrides, {});
    await expect(repository.markShopifyStoreUninstalled({ ...liveInput, signedShopDomain: null }))
      .rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_WEBHOOK_UNAUTHORIZED" });
    expect(statements()).toEqual(["BEGIN", "SELECT", "ROLLBACK"]);
  });

  it.each([{ vendor_id: 999 }, { config: null }, { external_account_id: "11" }])(
    "checks the development shop pin under lock (%#)", async overrides => {
      const { repository, statements } = harness(overrides, { DROPSHIP_SHOPIFY_TEST_STORE: "10:" + shopDomain + ":10" });
      await expect(repository.markShopifyStoreUninstalled(liveInput))
        .rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_WEBHOOK_UNAUTHORIZED" });
      expect(statements()).toEqual(["BEGIN", "SELECT", "ROLLBACK"]);
    },
  );

  it("preserves live uninstall for legacy stores without development proof", async () => {
    const { repository, statements } = harness({ external_account_id: null, config: null }, {});
    await expect(repository.markShopifyStoreUninstalled(liveInput)).resolves.toMatchObject({ changed: true });
    expect(statements()).toEqual(["BEGIN", "SELECT", "UPDATE", "DELETE", "INSERT", "COMMIT"]);
  });
});

class FakeDropshipOrderIntakeSourceRepository implements DropshipOrderIntakeSourceRepository {
  lastUninstallInput: Parameters<DropshipOrderIntakeSourceRepository["markShopifyStoreUninstalled"]>[0] | null = null;
  uninstallResult: DropshipShopifyStoreUninstallResult = {
    matched: true,
    changed: true,
    vendorId: 10,
    storeConnectionId: 22,
    previousStatus: "connected",
  };

  async findShopifyStoreConnectionByShopDomain(
    _shopDomain: string,
  ): Promise<DropshipOrderIntakeSourceStoreConnection | null> {
    throw new Error("findShopifyStoreConnectionByShopDomain should not be called by uninstall route");
  }

  async markShopifyStoreUninstalled(
    input: Parameters<DropshipOrderIntakeSourceRepository["markShopifyStoreUninstalled"]>[0],
  ): Promise<DropshipShopifyStoreUninstallResult> {
    this.lastUninstallInput = input;
    return this.uninstallResult;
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

function buildApp(
  sourceRepository: DropshipOrderIntakeSourceRepository,
  notificationSender: FakeNotificationSender,
  env: NodeJS.ProcessEnv = {},
  recordMarketplaceOrder = vi.fn(),
  shopifyOrderReader?: ShopifyOrderReader,
): Express {
  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => {
      (req as typeof req & { rawBody?: Buffer }).rawBody = buf;
    },
  }));
  registerDropshipMarketplaceOrderIntakeRoutes(app, {
    orderIntakeService: { recordMarketplaceOrder },
    shopifyOrderReader,
    env,
    sourceRepository,
    notificationSender,
    shopifyWebhookSecrets: [secret],
    clock: { now: () => now },
  });
  return app;
}

function startServer(app: Express): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer(app).listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((closeResolve) => {
            server.close(() => closeResolve());
          }),
      });
    });
  });
}

async function signedShopifyWebhookRequest(
  baseUrl: string,
  path: string,
  payload: Record<string, unknown>,
  headers: Record<string, string>,
  signingSecret = secret,
): Promise<{ status: number; body: unknown }> {
  const rawBody = JSON.stringify(payload);
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-shopify-hmac-sha256": createHmac("sha256", signingSecret).update(rawBody).digest("base64"),
      ...headers,
    },
    body: rawBody,
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) as unknown : null,
  };
}
