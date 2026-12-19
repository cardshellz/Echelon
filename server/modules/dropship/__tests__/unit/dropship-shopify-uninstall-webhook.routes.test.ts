import { createHmac } from "crypto";
import http from "http";
import { AddressInfo } from "net";
import express, { type Express } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerDropshipMarketplaceOrderIntakeRoutes } from "../../interfaces/http/dropship-marketplace-order-intake.routes";
import type { DropshipNotificationSenderInput } from "../../application/dropship-ports";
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
): Express {
  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => {
      (req as typeof req & { rawBody?: Buffer }).rawBody = buf;
    },
  }));
  registerDropshipMarketplaceOrderIntakeRoutes(app, {
    orderIntakeService: { recordMarketplaceOrder: vi.fn() } as any,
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
