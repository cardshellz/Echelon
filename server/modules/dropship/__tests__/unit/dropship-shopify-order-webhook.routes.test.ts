import { createHmac } from "crypto";
import http from "http";
import { AddressInfo } from "net";
import express, { type Express } from "express";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DropshipOrderIntakeService,
  RecordDropshipOrderIntakeInput,
} from "../../application/dropship-order-intake-service";
import { registerDropshipMarketplaceOrderIntakeRoutes } from "../../interfaces/http/dropship-marketplace-order-intake.routes";
import type { DropshipShopifyTestOrderRepository } from "../../application/dropship-shopify-test-order-service";
import { createShopifyTestOrders } from "../../infrastructure/dropship-shopify-test-order.factory";
import { authorizeShopifyTestStore, configuredShopifyTestStore } from "../../domain/shopify-test-store";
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

const secret = "shopify-webhook-secret";

describe("Shopify dropship order webhook routes", () => {
  let server: { url: string; close: () => Promise<void> };
  let orderIntakeService: FakeDropshipOrderIntakeService;
  let sourceRepository: FakeDropshipOrderIntakeSourceRepository;

  beforeEach(async () => {
    orderIntakeService = new FakeDropshipOrderIntakeService();
    sourceRepository = new FakeDropshipOrderIntakeSourceRepository();
    server = await startServer(buildApp(orderIntakeService, sourceRepository));
  });

  afterEach(async () => {
    await server.close();
  });

  it("ignores unpaid orders/paid webhooks before store lookup or intake recording", async () => {
    const response = await signedShopifyWebhookRequest(
      server.url,
      "/api/dropship/webhooks/shopify/orders/paid",
      makeShopifyOrder({ financial_status: "pending" }),
      {
        "x-shopify-shop-domain": "vendor-shop.myshopify.com",
      },
    );

    expect(response).toEqual({
      status: 202,
      body: {
        status: "ignored",
        reason: "order_not_paid",
      },
    });
    expect(sourceRepository.lastFindShopDomain).toBeNull();
    expect(orderIntakeService.recordedInputs).toHaveLength(0);
  });

  const headers = { "x-shopify-shop-domain": "vendor-shop.myshopify.com" };
  const paidPath = "/api/dropship/webhooks/shopify/orders/paid";

  it.each(["create", "paid"])("ignores signed test orders/%s before lookup despite rewritten Express body", async topic => {
    const result = await signedShopifyWebhookRequest(server.url, "/api/dropship/webhooks/shopify/orders/" + topic,
      makeShopifyOrder({ test: true }), headers);
    expect(result).toEqual({ status: 202, body: { status: "ignored", reason: "test_order_requires_sandbox" } });
    expect(sourceRepository.lastFindShopDomain).toBeNull();
    expect(orderIntakeService.recordedInputs).toHaveLength(0);
  });

  it("authenticates before acknowledging test orders", async () => {
    const result = await signedShopifyWebhookRequest(server.url, paidPath, makeShopifyOrder({ test: true }),
      { ...headers, "x-shopify-hmac-sha256": "invalid" });
    expect(result.status).toBe(401);
    expect(sourceRepository.lastFindShopDomain).toBeNull();
    expect(orderIntakeService.recordedInputs).toHaveLength(0);
  });

  it.each(["true", "false", null, 0, 1, {}])("rejects malformed signed test values (%#)", async test => {
    const result = await signedShopifyWebhookRequest(server.url, paidPath, makeShopifyOrder({ test }), headers);
    expect(result).toMatchObject({ status: 400, body: { error: { code: "DROPSHIP_SHOPIFY_ORDER_TEST_INVALID" } } });
    expect(sourceRepository.lastFindShopDomain).toBeNull();
    expect(orderIntakeService.recordedInputs).toHaveLength(0);
  });

  it.each([undefined, false])("ignores saved development shops even with test=%s", async test => {
    sourceRepository.storeConnection = { ...sourceRepository.storeConnection!, partnerDevelopment: true };
    const result = await signedShopifyWebhookRequest(server.url, paidPath, makeShopifyOrder({ test }), headers);
    expect(result).toEqual({ status: 202, body: { status: "ignored", reason: "development_shop_requires_sandbox" } });
    expect(orderIntakeService.recordedInputs).toHaveLength(0);
  });

  it.each([undefined, false])("records paid orders for a matching live shop with test=%s", async test => {
    sourceRepository.storeConnection = { ...sourceRepository.storeConnection!, partnerDevelopment: test };
    const response = await signedShopifyWebhookRequest(
      server.url,
      "/api/dropship/webhooks/shopify/orders/paid",
      makeShopifyOrder({ financial_status: "paid", test }),
      {
        "x-shopify-shop-domain": "vendor-shop.myshopify.com",
      },
    );

    expect(response).toEqual({
      status: 200,
      body: {
        status: "recorded",
        action: "created",
        intakeId: 44,
        intakeStatus: "received",
      },
    });
    expect(sourceRepository.lastFindShopDomain).toBe("vendor-shop.myshopify.com");
    expect(orderIntakeService.recordedInputs[0]).toMatchObject({
      vendorId: 10,
      storeConnectionId: 22,
      platform: "shopify",
      externalOrderId: "gid://shopify/Order/1234567890",
      normalizedPayload: {
        marketplaceStatus: "paid",
      },
    });
  });
});

describe("Shopify order source plan metadata", () => {
  async function lookup(tokenMetadata: unknown) {
    const query = vi.fn(async () => ({ rows: [{
      id: 22, vendor_id: 10, platform: "shopify", shop_domain: "vendor-shop.myshopify.com",
      status: "connected", token_metadata: tokenMetadata, access_token_ref: "fixture-ref", external_account_id: "123",
    }] }));
    const repository = new PgDropshipOrderIntakeSourceRepository({ query } as unknown as Pool, {});
    const store = await repository.findShopifyStoreConnectionByShopDomain("vendor-shop.myshopify.com");
    expect(query).toHaveBeenCalledWith(expect.stringContaining("config -> 'tokenMetadata' AS token_metadata"), expect.any(Array));
    return store;
  }

  it.each([true, false, undefined])("preserves the saved partnerDevelopment=%s flag", async partnerDevelopment => {
    const store = await lookup(partnerDevelopment === undefined ? null : { partnerDevelopment });
    expect(store?.partnerDevelopment).toBe(partnerDevelopment);
    expect(store).toMatchObject({ accessTokenRef: "fixture-ref", externalAccountId: "123" });
  });

  it.each(["false", null, 0])("refuses invalid saved development metadata (%#)", async partnerDevelopment => {
    await expect(lookup({ partnerDevelopment })).rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_INTAKE_GRANT_CHANGED" });
  });
});

describe("same-site Shopify development orders", () => {
  const domain = "vendor-shop.myshopify.com";
  const target = "10:" + domain + ":123";
  const env = {
    DROPSHIP_SHOPIFY_ENABLED: "true", DROPSHIP_SHOPIFY_TEST_STORE: target,
    DROPSHIP_SHOPIFY_API_KEY: "fixture", DROPSHIP_SHOPIFY_API_SECRET: secret,
  };
  const now = new Date("2026-05-03T14:40:00.000Z");
  const order = makeShopifyOrder({ test: true });
  const lines = [{ sku: "SKU-101", quantity: 1 }];
  const clock = { now: () => now };
  const headers = { "x-shopify-shop-domain": domain, "x-shopify-shop-id": "123", "x-shopify-topic": "orders/paid" };
  const paid = "/api/dropship/webhooks/shopify/orders/paid";
  const record = vi.fn<DropshipShopifyTestOrderRepository["record"]>();
  const isEligible = vi.fn<DropshipShopifyTestOrderRepository["isEligible"]>();
  const list = vi.fn<DropshipShopifyTestOrderRepository["list"]>();
  const testRepository = { isEligible, record, list };
  const fetchImpl = vi.fn<typeof fetch>();
  let source: FakeDropshipOrderIntakeSourceRepository;
  let live: FakeDropshipOrderIntakeService;
  let server: Awaited<ReturnType<typeof startServer>>;

  beforeEach(async () => {
    record.mockReset().mockResolvedValue("recorded");
    isEligible.mockReset().mockResolvedValue(true);
    list.mockReset().mockResolvedValue([]);
    live = new FakeDropshipOrderIntakeService();
    source = new FakeDropshipOrderIntakeSourceRepository();
    const binding = {
      ...source.storeConnection!, platform: "shopify" as const, status: "connected" as const,
      setupStatus: "ready", partnerDevelopment: true, shopDomain: domain, externalAccountId: "123",
      accessTokenRef: "fixture-ref",
    };
    source.storeConnection = binding;
    const credentials = { loadForStoreConnection: vi.fn(async () => ({
      ...binding, externalDisplayName: null, externalAccountIdentityScheme: "provider_user_id" as const,
      providerEnvironment: "production" as const, externalAccountVerifiedAt: now,
      config: { tokenMetadata: { partnerDevelopment: true } },
      accessToken: "fixture", accessTokenExpiresAt: null, refreshToken: null, refreshTokenRef: null, refreshTokenExpiresAt: null,
    })) };
    fetchImpl.mockReset().mockImplementation(async () => Response.json({ data: {
      shop: { id: "gid://shopify/Shop/123", myshopifyDomain: domain, plan: { partnerDevelopment: true } },
      order: { id: order.admin_graphql_api_id, test: true, cancelledAt: null, displayFinancialStatus: "PAID",
        lineItems: { pageInfo: { hasNextPage: false }, nodes: [{
          id: "gid://shopify/LineItem/555", sku: "SKU-101", quantity: 1, currentQuantity: 1,
          product: { id: "gid://shopify/Product/777" }, variant: { id: "gid://shopify/ProductVariant/888" },
        }] },
      },
    } }));
    server = await startServer(buildApp(live, source, {
      env, clock, testRepository, sandboxOrderReader: { credentials, fetchImpl },
      shopifyWebhookSecrets: [secret, "different-app"],
    }));
  });

  afterEach(async () => {
    await server.close();
    vi.unstubAllEnvs();
    expect(live.recordedInputs).toEqual([]);
  });

  it("uses the signed body despite rewritten middleware and records only verified lines across both topics", async () => {
    record.mockResolvedValueOnce("recorded").mockResolvedValueOnce("duplicate");
    const first = await signedShopifyWebhookRequest(server.url, paid, order, headers);
    const second = await signedShopifyWebhookRequest(server.url, paid.replace("paid", "create"), order,
      { ...headers, "x-shopify-topic": "orders/create" });
    expect(first).toEqual({ status: 200, body: { status: "test_receipt", action: "recorded" } });
    expect(second).toEqual({ status: 200, body: { status: "test_receipt", action: "duplicate" } });
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[0][0]).toEqual({
      vendorId: 10, storeConnectionId: 22, externalOrderId: order.admin_graphql_api_id, lines, receivedAt: now,
      grant: { shopDomain: domain, partnerDevelopment: true, externalAccountId: "123", accessTokenRef: "fixture-ref" },
    });
  });

  it.each([
    { test: false }, { test: undefined }, { cancelled_at: now.toISOString() },
    { financial_status: "pending" }, { financial_status: "partially_paid" },
  ])("keeps non-test or unapproved orders out of both queues (%#)", async override => {
    source.storeConnection!.partnerDevelopment = undefined;
    expect((await signedShopifyWebhookRequest(server.url, paid, { ...order, ...override }, headers)).status).toBe(202);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it.each<Record<string, string>>([
    { "x-shopify-shop-id": "456" }, { "x-shopify-topic": "orders/create" },
    { "x-shopify-hmac-sha256": createHmac("sha256", "different-app").update(JSON.stringify(order)).digest("base64") },
  ])("refuses a different app, shop or topic before a provider read (%#)", async override => {
    const result = await signedShopifyWebhookRequest(server.url, paid, order, { ...headers, ...override });
    expect([401, 403]).toContain(result.status);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("refuses non-QA and wrong-vendor deliveries before a provider read", async () => {
    isEligible.mockResolvedValue(false);
    expect((await signedShopifyWebhookRequest(server.url, paid, order, headers)).status).toBe(403);
    source.storeConnection!.vendorId = 12;
    expect((await signedShopifyWebhookRequest(server.url, paid, order, headers)).status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("defers a provider outage and a stale grant without leaking the cause", async () => {
    fetchImpl.mockRejectedValueOnce(new Error("private upstream payload"));
    record.mockResolvedValueOnce("ineligible").mockRejectedValueOnce(new Error("private SQL"));
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await signedShopifyWebhookRequest(server.url, paid, order, headers);
      expect(response.status).toBe(503);
      expect(JSON.stringify(response.body)).not.toContain("private");
    }
    expect((await signedShopifyWebhookRequest(server.url, paid, order, headers)).status).toBe(200);
  });

  it("shows only eligible vendor receipts with a narrow, validated response", async () => {
    const { service } = createShopifyTestOrders({ env, testRepository })!;
    expect(await service.panel(11)).toBeUndefined();
    isEligible.mockResolvedValueOnce(false);
    expect(await service.panel(10)).toBeUndefined();
    expect(list).not.toHaveBeenCalled();
    const item = { storeConnectionId: 22, shopDomain: domain, externalOrderId: String(order.admin_graphql_api_id),
      receivedAt: now.toISOString(), lines };
    list.mockResolvedValueOnce([item, { ...item, shopDomain: "elsewhere.myshopify.com" }]);
    expect(await service.panel(10)).toEqual({ status: "available", orders: [item] });
    const invalid = { ...item, email: "private" };
    list.mockResolvedValueOnce([invalid]);
    expect(await service.panel(10)).toEqual({ status: "unavailable" });
  });

  it("locks the test vendor and test shop to each other without changing other accounts", () => {
    vi.stubEnv("DROPSHIP_SHOPIFY_TEST_STORE", target);
    expect(authorizeShopifyTestStore(10, domain)).toMatchObject({ shopId: "123" });
    expect(() => authorizeShopifyTestStore(11, domain)).toThrow();
    expect(() => authorizeShopifyTestStore(10, "other.myshopify.com")).toThrow();
    expect(authorizeShopifyTestStore(11, "other.myshopify.com")).toBeNull();
    expect(() => configuredShopifyTestStore({ ...env, DROPSHIP_REQUIRE_SANDBOX: "true" })).toThrow();
    expect(createShopifyTestOrders({ env: { ...env, DROPSHIP_SHOPIFY_ENABLED: "false" } })!
      .authenticates(Buffer.from("input"), "invalid")).toBe(false);
  });

  it.each(["", "x", "10:localhost:123", "0:" + domain + ":123", target + ":extra", "10:" + domain + ":0"])(
    "rejects malformed site configuration (%#)", raw => {
      expect(() => configuredShopifyTestStore({ DROPSHIP_SHOPIFY_TEST_STORE: raw })).toThrow();
    },
  );
});

class FakeDropshipOrderIntakeService {
  recordedInputs: RecordDropshipOrderIntakeInput[] = [];

  async recordMarketplaceOrder(input: unknown) {
    this.recordedInputs.push(input as RecordDropshipOrderIntakeInput);
    return {
      action: "created",
      intake: {
        intakeId: 44,
        status: "received",
      },
    };
  }
}

class FakeDropshipOrderIntakeSourceRepository implements DropshipOrderIntakeSourceRepository {
  lastFindShopDomain: string | null = null;
  storeConnection: DropshipOrderIntakeSourceStoreConnection | null = {
    vendorId: 10,
    storeConnectionId: 22,
    platform: "shopify",
    shopDomain: "vendor-shop.myshopify.com",
    status: "connected",
    accessTokenRef: "fixture-ref", externalAccountId: "123",
  };

  async findShopifyStoreConnectionByShopDomain(
    shopDomain: string,
  ): Promise<DropshipOrderIntakeSourceStoreConnection | null> {
    this.lastFindShopDomain = shopDomain;
    return this.storeConnection;
  }

  async markShopifyStoreUninstalled(): Promise<DropshipShopifyStoreUninstallResult> {
    throw new Error("markShopifyStoreUninstalled should not be called by order webhook route");
  }
}

function buildApp(
  orderIntakeService: FakeDropshipOrderIntakeService,
  sourceRepository: DropshipOrderIntakeSourceRepository,
  options: Parameters<typeof registerDropshipMarketplaceOrderIntakeRoutes>[1] = {},
): Express {
  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => {
      (req as typeof req & { rawBody?: Buffer }).rawBody = buf;
    },
  }));
  app.use((req, _res, next) => {
    // Middleware must not be able to turn signed test orders into live ones.
    req.body = { ...req.body, test: false };
    next();
  });
  registerDropshipMarketplaceOrderIntakeRoutes(app, {
    env: {},
    orderIntakeService: orderIntakeService as unknown as DropshipOrderIntakeService,
    sourceRepository,
    shopifyWebhookSecrets: [secret],
    ...options,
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
): Promise<{ status: number; body: unknown }> {
  const rawBody = JSON.stringify(payload);
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-shopify-hmac-sha256": createHmac("sha256", secret).update(rawBody).digest("base64"),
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

function makeShopifyOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1234567890,
    admin_graphql_api_id: "gid://shopify/Order/1234567890",
    name: "#1001",
    financial_status: "paid",
    processed_at: "2026-05-03T14:30:00.000Z",
    currency: "USD",
    email: "buyer@example.com",
    subtotal_price: "12.99",
    total_tax: "0.00",
    total_discounts: "0.00",
    total_price: "17.99",
    shipping_address: {
      name: "Card Buyer",
      address1: "1 Main St",
      city: "New York",
      province_code: "NY",
      zip: "10001",
      country_code: "US",
    },
    shipping_lines: [
      { price: "5.00" },
    ],
    line_items: [
      {
        id: 555,
        product_id: 777,
        variant_id: 888,
        sku: "SKU-101",
        title: "Toploader",
        quantity: 1,
        price: "12.99",
      },
    ],
    ...overrides,
  };
}
