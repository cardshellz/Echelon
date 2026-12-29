import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Express, Request, Response } from "express";
import { createHmac } from "node:crypto";
import { SHOPIFY_UPDATE_FAILURE_HEADER, shopifyRetryHttpFailure } from "../../application/shopify-update-failure";
import type { OrderData } from "../../application/oms.service";
import { omsOrderLines } from "@shared/schema";
import * as lineIdentity from "../../application/order-line-catalog-identity.service";

const harness = vi.hoisted(() => ({
  database: {
    select: vi.fn(),
    execute: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
    transaction: vi.fn(),
  },
  createOrderWithItems: vi.fn(),
  markWebhookFailed: vi.fn(),
  markWebhookSucceeded: vi.fn(),
  enqueueWebhookInboxRetry: vi.fn(),
}));
vi.mock("../../../../db", () => ({ db: harness.database }));
vi.mock("../../../orders", () => ({
  ordersStorage: { createOrderWithItems: harness.createOrderWithItems },
}));
vi.mock("../../../warehouse/settings.api", () => ({
  getSlaCutoffConfig: async () => ({ timezone: "UTC", cutoffLocal: "12:00" }),
}));
vi.mock("../../../orders/domain/sort-rank", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../orders/domain/sort-rank")>()),
  resolveSlaDueAt: async () => null,
}));
vi.mock("../../application/mc-push", () => ({ pushToMissionControl: vi.fn() }));
vi.mock("../../application/webhook-inbox.service", () => ({
  buildShopifyWebhookInboxInput: () => ({}),
  recordWebhookReceived: async () => ({
    id: 15,
    inserted: true,
    status: "received",
  }),
  markWebhookProcessing: async () => undefined,
  markWebhookSucceeded: harness.markWebhookSucceeded,
  markWebhookFailed: harness.markWebhookFailed,
  enqueueWebhookInboxRetry: harness.enqueueWebhookInboxRetry,
}));

import { createOmsService } from "../../application/oms.service";
import { __test__ as webhook, registerOmsWebhooks } from "../../application/oms-webhooks";
import { WmsSyncService } from "../../application/wms-sync.service";
import { spyLoggerJson, getLoggerJsonSpy } from "../../../../__tests__/helpers/logger-spy";

beforeEach(() => {
  vi.clearAllMocks();
  spyLoggerJson("error");
  spyLoggerJson("log");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const purchasedAt = new Date("2026-09-01T12:00:00.000Z");

describe("OMS country write boundaries", () => {
  it.each(["XX", "United States / Canada", 1, {}, []])(
    "rejects invalid country %j before ingestion writes",
    async (input) => {
      const transaction = vi.fn();
      const service = createOmsService({ transaction });
      await expect(
        service.ingestOrder(36, "1001", {
          orderedAt: purchasedAt,
          lineItems: [],
          shipToCountry: input,
        } as unknown as OrderData),
      ).rejects.toMatchObject({ code: "ORDER_COUNTRY_INVALID" });
      expect(transaction).not.toHaveBeenCalled();
      expect(JSON.parse(getLoggerJsonSpy("error").mock.calls[0][0])).toMatchObject({
        event: "oms_country_validation_failed",
        operation: "ingest_order",
        channelId: 36,
        code: "ORDER_COUNTRY_INVALID",
      });
    },
  );

  it.each([
    ["United States", "US"],
    ["Canada", "CA"],
    ["UK", "GB"],
    [null, null],
    [undefined, null],
    ["  ", null],
  ])(
    "persists canonical or missing country %j without mutating source evidence",
    async (input, expected) => {
      const writes: Record<string, unknown>[] = [];
      const tx = {
        insert: () => ({
          values: (row: Record<string, unknown>) => {
            writes.push(row);
            return {
              onConflictDoNothing: () => ({
                returning: async () => [{ id: 10, ...row }],
              }),
            };
          },
        }),
      };
      const service = createOmsService({
        transaction: async (work: (executor: typeof tx) => Promise<unknown>) =>
          work(tx),
      });
      const data = {
        orderedAt: purchasedAt,
        lineItems: [],
        shipToCountry: input,
        rawPayload: { country: input },
      };
      await service.ingestOrder(36, "1001", data);
      expect(writes[0].shipToCountry).toBe(expected);
      expect(writes[0].rawPayload).toEqual({ country: input });
      expect(data.shipToCountry).toBe(input);
      expect(writes).toHaveLength(2);
    },
  );
});

describe("Shopify country mapping and partial address updates", () => {
  it.each(["orders/paid", "orders/updated"])(
    "rejects malformed preferred country in the %s handler before business writes",
    async (topic) => {
      vi.stubEnv("SESSION_SECRET", "country-unit-retry-secret");
      const routes = new Map<
        string,
        (request: Request, response: Response) => Promise<void>
      >();
      const app = {
        post: (path: string, ...handlers: unknown[]) =>
          routes.set(
            path,
            handlers.at(-1) as (
              request: Request,
              response: Response,
            ) => Promise<void>,
          ),
      };
      const ingestOrder = vi.fn();
      registerOmsWebhooks(
        app as unknown as Express,
        { ingestOrder } as never,
        null,
        null,
      );
      scriptedSelect([[{ channelId: 36 }]]);
      const request = {
        headers: {
          "x-internal-retry": "country-unit-retry-secret",
          "x-shopify-shop-domain": "test.myshopify.com",
        },
        body: {
          id: 1001,
          shipping_address: {
            country_code: "private-invalid-country",
            country: "United States",
          },
          line_items: [],
        },
      };
      const response = { headersSent: false, status: vi.fn(), send: vi.fn(), setHeader: vi.fn() };
      response.status.mockReturnValue(response);
      await routes.get(`/api/oms/webhooks/${topic}`)!(
        request as unknown as Request,
        response as unknown as Response,
      );
      expect(ingestOrder).not.toHaveBeenCalled();
      expect(harness.database.insert).not.toHaveBeenCalled();
      expect(harness.database.update).not.toHaveBeenCalled();
      expect(harness.database.transaction).not.toHaveBeenCalled();
      expect(harness.markWebhookFailed).toHaveBeenCalledWith(
        harness.database,
        15,
        expect.objectContaining({ code: "ORDER_COUNTRY_INVALID" }),
      );
      expect(response.status).toHaveBeenCalledWith(500);
      if (topic === "orders/updated") {
        expect(response.setHeader).toHaveBeenCalledWith(SHOPIFY_UPDATE_FAILURE_HEADER, "shopify_update:ingest_map:country_validation");
        expect(shopifyRetryHttpFailure(topic, new Response("ignored", {
          status: 500, headers: { [SHOPIFY_UPDATE_FAILURE_HEADER]: response.setHeader.mock.calls[0][1] },
        }))).toBe("Local API returned 500; shopify_update:ingest_map:country_validation");
      }
      expect(JSON.stringify(response.send.mock.calls)).not.toContain(
        "private-invalid-country",
      );
      expect(JSON.stringify(getLoggerJsonSpy("error").mock.calls)).not.toContain(
        "private-invalid-country",
      );
    },
  );

  it.each([
    [{ country_code: "ca", country: "United States" }, "CA"],
    [{ country_code: " ", country: "United States" }, "US"],
    [{ country: "United Kingdom" }, "GB"],
    [{ country: null }, null],
    [{ country_code: "", country: "" }, null],
  ])("normalizes the authoritative country fields %j", (shipping, expected) => {
    const payload = { shipping_address: shipping, line_items: [] };
    const before = structuredClone(payload);
    expect(webhook.mapShopifyOrderToOrderData(payload).shipToCountry).toBe(
      expected,
    );
    expect(
      webhook.canonicalShipToFromShopifyUpdate(payload, {
        shipToCountry: "Canada",
      }).country,
    ).toBe(expected);
    expect(payload).toEqual(before);
  });

  it.each([
    { country_code: "XX", country: "United States" },
    { country_code: 1, country: "United States" },
    { country: "unknown" },
    { country: [] },
  ])(
    "rejects malformed country without a name/default fallback: %j",
    (shipping) => {
      expect(() =>
        webhook.mapShopifyOrderToOrderData({ shipping_address: shipping }),
      ).toThrow(expect.objectContaining({ code: "ORDER_COUNTRY_INVALID" }));
      expect(() =>
        webhook.canonicalShipToFromShopifyUpdate(
          { shipping_address: shipping },
          { shipToCountry: "US" },
        ),
      ).toThrow(expect.objectContaining({ code: "ORDER_COUNTRY_INVALID" }));
    },
  );

  it("preserves and validates existing country only when a partial update omits both country fields", () => {
    expect(
      webhook.canonicalShipToFromShopifyUpdate(
        { shipping_address: { city: "New city" } },
        { shipToCountry: "Canada" },
      ).country,
    ).toBe("CA");
    expect(
      webhook.canonicalShipToFromShopifyUpdate({}, { shipToCountry: null })
        .country,
    ).toBeNull();
    expect(() =>
      webhook.canonicalShipToFromShopifyUpdate({}, { shipToCountry: "XX" }),
    ).toThrow(expect.objectContaining({ code: "ORDER_COUNTRY_INVALID" }));
  });
});

function scriptedSelect(rows: unknown[][]) {
  harness.database.select.mockImplementation(() => {
    const result = rows.shift() ?? [];
    const query = {
      from: () => query,
      where: () => query,
      orderBy: () => query,
      for: () => query,
      limit: () => query,
      then: (resolve: (value: unknown[]) => unknown) =>
        Promise.resolve(result).then(resolve),
    };
    return query;
  });
}

describe("orders/updated ingestion diagnostic and stale observation boundaries", () => {
  function registerUpdatedRoute(service: ReturnType<typeof createOmsService>) {
    vi.stubEnv("SESSION_SECRET", "synthetic-route-retry-secret");
    const routes = new Map<string, (request: Request, response: Response) => Promise<void>>();
    const app = { post: (path: string, ...handlers: unknown[]) => routes.set(
      path, handlers.at(-1) as (request: Request, response: Response) => Promise<void>,
    ) };
    registerOmsWebhooks(app as unknown as Express, service, null, null);
    return async (body: Record<string, unknown>, internal = true) => {
      const rawBody = Buffer.from(JSON.stringify(body));
      const hmacSecret = "synthetic-shopify-hmac-secret";
      vi.stubEnv("SHOPIFY_API_SECRET", hmacSecret);
      const req = { headers: { ...(internal ? { "x-internal-retry": "synthetic-route-retry-secret" } : {
        "x-shopify-hmac-sha256": createHmac("sha256", hmacSecret).update(rawBody).digest("base64"),
      }), "x-shopify-shop-domain": "test.myshopify.com" }, body, rawBody };
      const res = { headersSent: false, status: vi.fn(), send: vi.fn(), setHeader: vi.fn() };
      res.status.mockReturnValue(res);
      res.send.mockImplementation(() => { res.headersSent = true; return res; });
      await routes.get("/api/oms/webhooks/orders/updated")!(req as unknown as Request, res as unknown as Response);
      return res;
    };
  }

  it("reports invalid money at the mapper without exposing the provider amount", async () => {
    scriptedSelect([[{ channelId: 36 }]]);
    const transaction = vi.fn();
    const invoke = registerUpdatedRoute(createOmsService({ transaction }));
    const privateAmount = "synthetic-private-amount";
    const res = await invoke({ id: 1111, subtotal_price: privateAmount, line_items: [] });
    const diagnostic = "shopify_update:ingest_map:money_input_invalid";
    expect(transaction).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.setHeader).toHaveBeenCalledWith(SHOPIFY_UPDATE_FAILURE_HEADER, diagnostic);
    expect(harness.markWebhookFailed).toHaveBeenCalledWith(harness.database, 15, expect.objectContaining({ message: diagnostic }));
    expect(JSON.stringify([res.send.mock.calls, getLoggerJsonSpy("error").mock.calls])).not.toContain(privateAmount);
  });

  it("preserves the external webhook acknowledgement and queues only the bounded mapper diagnostic", async () => {
    scriptedSelect([[{ channelId: 36 }]]);
    const transaction = vi.fn();
    const invoke = registerUpdatedRoute(createOmsService({ transaction }));
    const body = { id: 1111, subtotal_price: "synthetic-private-amount", line_items: [] };
    const res = await invoke(body, false);
    expect(transaction).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledExactlyOnceWith(200);
    expect(res.send).toHaveBeenCalledExactlyOnceWith("ok");
    expect(res.setHeader).not.toHaveBeenCalled();
    expect(harness.enqueueWebhookInboxRetry).toHaveBeenCalledWith(harness.database, expect.objectContaining({
      provider: "shopify", topic: "orders/updated", sourceInboxId: 15,
      lastError: "shopify_update:ingest_map:money_input_invalid",
    }));
  });

  it("reports the exact customer conflict stage through the real ingest service without changing identity", async () => {
    scriptedSelect([[{ channelId: 36 }], [{ id: 10, externalCustomerId: "111" }]]);
    harness.database.insert.mockReturnValue({ values: () => ({ onConflictDoNothing: () => ({ returning: async () => [] }) }) });
    harness.database.transaction.mockImplementation(async (work) => work(harness.database));
    const invoke = registerUpdatedRoute(createOmsService(harness.database));
    const res = await invoke({ id: 1111, customer: { id: "222" }, line_items: [] });
    const diagnostic = "shopify_update:ingest_customer_lock:customer_identity_conflict";
    expect(harness.database.update).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.send).toHaveBeenCalledWith("webhook retry failed");
    expect(res.setHeader).toHaveBeenCalledWith(SHOPIFY_UPDATE_FAILURE_HEADER, diagnostic);
    expect(harness.markWebhookFailed).toHaveBeenCalledWith(harness.database, 15, expect.objectContaining({ message: diagnostic }));
    expect(shopifyRetryHttpFailure("orders/updated", new Response("ignored", {
      status: 500, headers: { [SHOPIFY_UPDATE_FAILURE_HEADER]: diagnostic },
    }))).toBe(`Local API returned 500; ${diagnostic}`);
  });

  it.each([true, false])("orders/updated only resolves catalog for a writable line (stale=%s)", async (stale) => {
    const order = { id: 10, channelId: 36, status: "shipped", financialStatus: "paid", fulfillmentStatus: "fulfilled" };
    const line = { id: 20, orderId: 10, externalLineItemId: "901", productVariantId: 11,
      quantity: 2, paidQuantity: 2, channelObservedQuantity: 2, channelCurrentQuantity: 2,
      authorityFulfillableQuantity: 2, authorizationStatus: "authorized", fulfillableQuantity: 0,
      channelQuantityUpdatedAt: new Date("2026-09-02T12:00:00Z") };
    scriptedSelect([[{ channelId: 36 }], [line], [line]]);
    harness.database.transaction.mockImplementation(async (work) => work(harness.database));
    harness.database.execute.mockResolvedValue({ rows: [] });
    harness.database.update.mockReturnValue({ set: () => ({ where: async () => undefined }) });
    harness.database.insert.mockReturnValue({ values: async () => undefined });
    const resolveIdentity = vi.spyOn(lineIdentity, "resolveOrderLineCatalogIdentity")
      .mockRejectedValue(Object.assign(new Error("synthetic catalog conflict detail"), {
        code: "ORDER_LINE_IDENTITY_CHANGE_REQUIRES_REVIEW",
      }));
    // Exercise the route's matched-line write path independently of the first
    // ingest (which the PostgreSQL regression covers with the real service).
    const invoke = registerUpdatedRoute({ ingestOrder: vi.fn().mockResolvedValue(order) } as unknown as ReturnType<typeof createOmsService>);
    const res = await invoke({
      id: 1111, financial_status: "paid", fulfillment_status: "fulfilled", total_outstanding: "0.00",
      updated_at: stale ? "2026-09-01T12:00:00Z" : "2026-09-03T12:00:00Z",
      line_items: [{ id: 901, quantity: 2, current_quantity: 2, fulfillable_quantity: 0,
        variant_id: 1001, product_id: 1000, price: "10.00" }],
    });
    expect(harness.database.update).not.toHaveBeenCalledWith(omsOrderLines);
    if (stale) {
      expect(resolveIdentity).not.toHaveBeenCalled();
      expect(harness.markWebhookSucceeded).toHaveBeenCalledWith(harness.database, 15);
      expect(harness.markWebhookFailed).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    } else {
      expect(resolveIdentity).toHaveBeenCalledOnce();
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.send).toHaveBeenCalledWith("webhook retry failed");
      expect(res.setHeader).toHaveBeenCalledWith(SHOPIFY_UPDATE_FAILURE_HEADER,
        "shopify_update:line_observation:catalog_identity_change_review");
      expect(harness.markWebhookSucceeded).not.toHaveBeenCalled();
    }
    expect(JSON.stringify(res.send.mock.calls)).not.toContain("synthetic catalog conflict detail");
  });
});

describe("OMS to WMS country boundary", () => {
  it.each(["XX", "not-a-country", {}, 10])(
    "rejects %j before cancellation, reservation, reconciliation or writes",
    async (shipToCountry) => {
      scriptedSelect([
        [{ id: 10, channelId: 36, status: "cancelled", shipToCountry }],
      ]);
      const reserveOrder = vi.fn();
      const service = new WmsSyncService({
        reservation: { reserveOrder },
      } as never);
      await expect(service.syncOmsOrderToWms(10)).rejects.toMatchObject({
        code: "ORDER_COUNTRY_INVALID",
      });
      expect(harness.database.select).toHaveBeenCalledTimes(1);
      expect(harness.database.execute).not.toHaveBeenCalled();
      expect(harness.database.update).not.toHaveBeenCalled();
      expect(harness.database.transaction).not.toHaveBeenCalled();
      expect(reserveOrder).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["United States", "US"],
    ["Canada", "CA"],
    [null, null],
    ["  ", null],
  ])(
    "passes country %j to WMS storage without a domestic default",
    async (shipToCountry, expected) => {
      const order = {
        id: 10,
        channelId: 36,
        status: "confirmed",
        financialStatus: "paid",
        externalOrderId: "1001",
        shipToCountry,
        subtotalCents: 100,
        totalCents: 100,
        currency: "USD",
        orderedAt: purchasedAt,
      };
      const line = {
        id: 20,
        quantity: 1,
        authorityFulfillableQuantity: 1,
        wmsMaterializedQuantity: 0,
        requiresShipping: false,
        paidPriceCents: 100,
        totalPriceCents: 100,
        productVariantId: null,
      };
      scriptedSelect([[order], [], [line], []]);
      harness.database.execute
        .mockResolvedValueOnce({ rows: [{ provider: "shopify" }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [
            {
              id: 20,
              quantity: 1,
              authority_fulfillable_quantity: 1,
              wms_materialized_quantity: 0,
              requires_shipping: false,
              paid_price_cents: 100,
              total_price_cents: 100,
            },
          ],
        });
      harness.database.transaction.mockImplementation(async (work) =>
        work(harness.database),
      );
      const reachedStorage = new Error("captured WMS write boundary");
      harness.createOrderWithItems.mockRejectedValue(reachedStorage);
      const service = new WmsSyncService({
        fulfillmentRouter: { routeOrder: async () => null },
        dropshipOmsChannel: { resolveChannelId: async () => 99 },
      } as never);
      vi.spyOn(
        service as unknown as { determinePriority: () => Promise<unknown> },
        "determinePriority",
      ).mockResolvedValue({
        priority: "normal",
        memberPlanName: null,
        memberPlanColor: null,
      });
      await expect(service.syncOmsOrderToWms(10)).rejects.toBe(reachedStorage);
      expect(harness.createOrderWithItems).toHaveBeenCalledOnce();
      expect(
        harness.createOrderWithItems.mock.calls[0][0].shippingCountry,
      ).toBe(expected);
      expect(order.shipToCountry).toBe(shipToCountry);
    },
  );
});
