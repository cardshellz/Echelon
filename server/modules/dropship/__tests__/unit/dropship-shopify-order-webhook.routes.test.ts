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
