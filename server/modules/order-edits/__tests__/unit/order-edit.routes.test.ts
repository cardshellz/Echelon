import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ORDER_EDIT_LINE_DISPLAY_HEADER,
  ORDER_EDIT_LINE_DISPLAY_VERSION,
  orderEditOperationSchema,
  type OrderEditOperation,
} from "@shared/order-edits/order-edit.contract";
import { registerOrderEditRoutes } from "../../interfaces/order-edit.routes";
import type { OrderEditService } from "../../application/order-edit.service";
import { ORDER_EDIT_CATALOG_HEADER, ORDER_EDIT_CATALOG_VERSION } from "@shared/order-edits/order-edit-catalog";
import { ORDER_EDIT_PRICING_DISPLAY_HEADER, ORDER_EDIT_PRICING_DISPLAY_VERSION } from "@shared/order-edits/order-edit-financials";
import {
  previewInput,
  previewCalculation,
  PREVIEW_NOW,
} from "../fixtures/order-edit-preview.fixture";

import { serviceHarness } from "../fixtures/order-edit-service.fixture";
const KEY = "22222222-2222-4222-8222-222222222222";
const displayOperation: OrderEditOperation = {
  operationId: KEY,
  orderNumber: "#100",
  currency: "USD",
  previousTotalCents: 2000,
  updatedTotalCents: 3000,
  balanceDueCents: 1000,
  refundDueCents: 0,
  lines: [{
    id: "gid://shopify/CalculatedLineItem/1",
    variantId: "gid://shopify/ProductVariant/10",
    added: false,
    title: "Product",
    variantTitle: "Pack",
    quantity: 3,
    totalCents: 3000,
  }],
  status: "ready",
  canAbandon: true,
  warnings: [],
  expiresAt: "2026-10-06T00:00:00.000Z",
  paymentDeadline: null,
  paymentUrl: null,
  error: null,
};
describe("order edit staff HTTP boundary", () => {
  let server: Server;
  let url: string;
  let loggedIn: boolean;
  const permission = vi.fn(async () => true);
  const state = vi.fn(async () => ({
    connections: [],
    customerAccess: false as const,
  }));
  const settings = vi.fn(async () => ({
    connectionId: 4,
    channelId: 36,
    name: "Shopify",
    shopDomain: "test.myshopify.com",
    paymentWindowMinutes: 30,
    enabled: true,
  }));
  const quote = vi.fn();
  const getOperation = vi.fn();
  const commit = vi.fn();
  const reconcile = vi.fn();
  const abandon = vi.fn();
  const resume = vi.fn();
  const preview = vi.fn();
  const warmPreview = vi.fn();
  const catalogCategories = vi.fn();
  const catalogProducts = vi.fn();
  const catalogVariants = vi.fn();
  const cancellation = { staffGet: vi.fn(), reconcile: vi.fn() };
  const readOrder = vi.fn();
  beforeEach(async () => {
    vi.clearAllMocks();
    permission.mockResolvedValue(true);
    loggedIn = true;
    catalogCategories.mockImplementation(async (connectionId, input) => ({
      connectionId,
      input,
      categories: ["Toploaders"],
      pageInfo: { hasNextPage: false, endCursor: null },
    }));
    catalogProducts.mockImplementation(async (connectionId, input) => ({
      connectionId,
      input,
      products: [],
      pageInfo: { hasNextPage: false, endCursor: null },
    }));
    catalogVariants.mockImplementation(async (connectionId, input) => ({
      connectionId,
      input,
      product: {
        productId: input.productId,
        title: "Toploader",
        category: "Toploaders",
        imageUrl: null,
      },
      variants: [],
      memberPlan: null,
      pageInfo: { hasNextPage: false, endCursor: null },
    }));
    preview.mockImplementation(async (input) => ({
      phase: "preview",
      input,
      calculatedAt: new Date(PREVIEW_NOW).toISOString(),
      expiresAt: new Date(PREVIEW_NOW + 60000).toISOString(),
      ...previewCalculation(),
    }));
    warmPreview.mockImplementation(async (scope) => ({
      scope,
      expiresAt: new Date(PREVIEW_NOW + 60000).toISOString(),
    }));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (loggedIn)
        req.session = { user: { id: "staff" } } as typeof req.session;
      next();
    });
    registerOrderEditRoutes(app, {
      service: {
        state,
        settings,
        quote,
        get: getOperation,
        commit,
        reconcile,
        abandon,
        resume,
        preview,
        warmPreview,
        catalogCategories,
        catalogProducts,
        catalogVariants,
        cancellations: cancellation,
        order: readOrder,
      } as unknown as OrderEditService,
      hasPermission: permission,
      report: vi.fn(),
    });
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const save = () => ({
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": KEY,
      Origin: url,
    },
    body: JSON.stringify({ paymentWindowMinutes: 30, enabled: true }),
  });
  it.each([true, false])("derives shipment review authority only from staff hold permission (%s)", async allowed => {
    const path = `${url}/api/order-edits/admin/operations/${KEY}/reconcile`;
    const command = { method: "POST", headers: { "Content-Type": "application/json", Origin: url, "Idempotency-Key": KEY }, body: "{}" };
    reconcile.mockResolvedValue(displayOperation);
    expect((await fetch(path, { ...command, body: '{"canResolveShipmentReview":true}' })).status).toBeGreaterThanOrEqual(400);
    expect(reconcile).not.toHaveBeenCalled();
    permission.mockResolvedValueOnce(true).mockResolvedValueOnce(allowed);
    expect((await fetch(path, command)).status).toBe(200);
    expect(permission).toHaveBeenLastCalledWith("staff", "orders", "hold");
    expect(reconcile).toHaveBeenCalledExactlyOnceWith(KEY, "staff", { canResolveShipmentReview: allowed });
  });
  it("protects staff cancellation observation and rechecks with existing permissions, origin and command identity", async () => {
    const result = { operationId: KEY, requestKey: KEY, omsOrderId: 9, orderNumber: "#1", currency: "USD", status: "pending", refundCents: 829, refundStatus: "pending",
      rewards: { fingerprint: "a".repeat(64), returnedPoints: "100.00", deductedEarnedPoints: "5.00", settled: false }, error: null };
    cancellation.staffGet.mockResolvedValue(result);
    const path = `${url}/api/order-edits/admin/cancellations/${KEY}`;
    expect((await fetch(path)).status).toBe(200); expect(cancellation.reconcile).not.toHaveBeenCalled();
    const command = { method: "POST", headers: { "Content-Type": "application/json", Origin: url, "Idempotency-Key": KEY }, body: "{}" };
    for (const changed of [{ ...command, headers: { ...command.headers, Origin: "https://foreign.test" } }, { ...command, body: '{"refundCents":0}' }])
      expect((await fetch(`${path}/reconcile`, changed)).status).toBeGreaterThanOrEqual(400);
    permission.mockResolvedValue(false); expect((await fetch(`${path}/reconcile`, command)).status).toBe(403);
    permission.mockResolvedValue(true); loggedIn = false; expect((await fetch(path)).status).toBe(401);
    loggedIn = true; expect(cancellation.reconcile).not.toHaveBeenCalled();
    expect((await fetch(`${path}/reconcile`, command)).status).toBe(200);
    expect(cancellation.reconcile).toHaveBeenCalledExactlyOnceWith(KEY, "staff");
  });
  it.each([undefined, "v1"])("negotiates order-panel fields without breaking older strict clients, version=%s", async version => {
    const value = await serviceHarness().service.order(4, 1);
    readOrder.mockResolvedValue({ ...value, fulfillment: { code: "picking", label: "Being picked" }, cancellation: { canReview: true, requestKey: null } });
    const response = await fetch(`${url}/api/order-edits/admin/orders/1?connectionId=4${version ? `&managementVersion=${version}` : ""}`);
    expect(response.status).toBe(200); const body = await response.json();
    expect(body.fulfillment).toEqual(version ? { code: "picking", label: "Being picked" } : undefined);
    expect(body.cancellation).toEqual(version ? { canReview: true, requestKey: null } : undefined);
  });
  it.each([undefined, "v1", "v2"])("negotiates coupon display metadata on operation reads and previews, opt-in=%s", async (optIn) => {
    const calculation = previewCalculation();
    const financials = { ...calculation.financials, taxLines: [{ title: "State tax", ratePercentage: 6, amountCents: calculation.financials.taxCents }], orderDiscounts: [], lines: calculation.financials.lines.map(line => ({ ...line, productNetCents: line.netCents })) };
    getOperation.mockResolvedValue({ ...displayOperation, financials: { before: null, quoted: financials, current: financials } });
    preview.mockImplementationOnce(async input => ({ phase: "preview", input, calculatedAt: new Date(PREVIEW_NOW).toISOString(), expiresAt: new Date(PREVIEW_NOW + 60000).toISOString(), ...calculation, financials }));
    const headers: Record<string, string> = { "Content-Type": "application/json", Origin: url };
    if (optIn) headers[ORDER_EDIT_PRICING_DISPLAY_HEADER] = optIn;
    const operationResponse = await fetch(`${url}/api/order-edits/admin/operations/${KEY}`, { headers });
    const previewResponse = await fetch(`${url}/api/order-edits/admin/previews`, { method: "POST", headers, body: JSON.stringify(previewInput()) });
    expect(operationResponse.status).toBe(200);
    expect(previewResponse.status).toBe(200);
    for (const result of [(await operationResponse.json()).financials.quoted, (await previewResponse.json()).financials]) {
      expect(result.totalCents).toBe(financials.totalCents);
      expect(result.orderDiscounts).toEqual(optIn ? [] : undefined);
    expect(result.taxLines).toEqual(optIn === "v2" ? financials.taxLines : undefined);
      expect(result.lines[0].productNetCents).toBe(optIn ? financials.lines[0].netCents : undefined);
      expect(result.lines[0].netCents).toBe(financials.lines[0].netCents);
    }
    expect(financials.lines[0].productNetCents).toBe(financials.lines[0].netCents);
  });

  it.each(["", "/commit", "/reconcile", "/abandon", "/resume"])(
    "preserves strict legacy operation responses and opts new clients into SKU display metadata for %s",
    async (action) => {
      for (const handler of [getOperation, commit, reconcile, abandon, resume])
        handler.mockResolvedValue(displayOperation);
      const legacyLineSchema = orderEditOperationSchema.shape.lines.element
        .omit({ variantId: true, added: true });
      for (const version of [undefined, "unsupported-version", ORDER_EDIT_LINE_DISPLAY_VERSION]) {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          Origin: url,
          "Idempotency-Key": KEY,
        };
        if (version !== undefined) headers[ORDER_EDIT_LINE_DISPLAY_HEADER] = version;
        const response = await fetch(`${url}/api/order-edits/admin/operations/${KEY}${action}`, {
          method: action ? "POST" : "GET",
          headers,
          ...(action ? { body: "{}" } : {}),
        });
        expect(response.status).toBe(200);
        const result = await response.json();
        expect(result.updatedTotalCents).toBe(3000);
        expect(result.balanceDueCents).toBe(1000);
        expect(result.lines[0].id).toBe(displayOperation.lines[0].id);
        if (version === ORDER_EDIT_LINE_DISPLAY_VERSION) {
          expect(result.lines).toEqual(displayOperation.lines);
        } else {
          expect(legacyLineSchema.safeParse(result.lines[0]).success).toBe(true);
          expect(result.lines[0]).not.toHaveProperty("variantId");
          expect(result.lines[0]).not.toHaveProperty("added");
        }
      }
      expect(displayOperation.lines[0]).toHaveProperty("variantId");
    },
  );

  it.each([undefined, "v1", "v2"])("negotiates quote and preview line metadata without changing amounts, opt-in=%s", async (optIn) => {
    quote.mockResolvedValue(displayOperation);
    const calculation = previewCalculation();
    preview.mockImplementationOnce(async (input) => ({
      phase: "preview",
      input,
      calculatedAt: new Date(PREVIEW_NOW).toISOString(),
      expiresAt: new Date(PREVIEW_NOW + 60000).toISOString(),
      ...calculation,
      lines: calculation.lines.map((line) => ({
        ...line, variantId: "gid://shopify/ProductVariant/10", added: false,
      })),
    }));
    const headers: Record<string, string> = {
      "Content-Type": "application/json", Origin: url, "Idempotency-Key": KEY,
    };
    if (optIn) headers[ORDER_EDIT_LINE_DISPLAY_HEADER] = ORDER_EDIT_LINE_DISPLAY_VERSION;
    for (const [path, body] of [
      ["quotes", { ...previewInput(), requestKey: KEY }],
      ["previews", previewInput()],
    ] as const) {
      const response = await fetch(`${url}/api/order-edits/admin/${path}`, {
        method: "POST", headers, body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.lines[0].variantId).toBe(optIn ? "gid://shopify/ProductVariant/10" : undefined);
      expect(result.lines[0].added).toBe(optIn ? false : undefined);
      expect(result.lines[0].totalCents).toBe(path === "quotes" ? 3000 : calculation.lines[0].totalCents);
    }
  });
  it("uses staff permissions for every catalog read and does not stage a financial command", async () => {
    const paths = [
      "categories?connectionId=4",
      "products?connectionId=4&search=toploader",
      `variants?connectionId=4&productId=${encodeURIComponent("gid://shopify/Product/10")}`,
    ];
    for (const path of paths) {
      loggedIn = false;
      expect(
        (await fetch(`${url}/api/order-edits/admin/catalog/${path}`)).status,
      ).toBe(401);
      loggedIn = true;
      permission.mockResolvedValue(false);
      expect(
        (await fetch(`${url}/api/order-edits/admin/catalog/${path}`)).status,
      ).toBe(403);
      permission.mockResolvedValue(true);
      const result = await fetch(
        `${url}/api/order-edits/admin/catalog/${path}`,
      );
      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect((await result.json()).connectionId).toBe(4);
    }
    expect(catalogCategories).toHaveBeenCalledTimes(1);
    expect(catalogProducts).toHaveBeenCalledWith(4, {
      search: "toploader",
      category: null,
      after: null,
    }, "editable");
    expect(catalogVariants).toHaveBeenCalledWith(
      4,
      {
        productId: "gid://shopify/Product/10",
        after: null,
        omsOrderId: null,
        expectedRevision: null,
      },
      "staff",
      "editable",
    );
    expect(quote).not.toHaveBeenCalled();
  });
  it.each([
    "products?connectionId=0",
    "products?connectionId=4&priceCents=1",
    "products?connectionId=4&search=toploader&search=other",
    "products?connectionId=4&search=*",
    "products?connectionId=4&category=",
    "categories?connectionId=4&after=",
    "variants?connectionId=4&productId=123",
    "variants?connectionId=4&productId=gid%3A%2F%2Fshopify%2FOrder%2F10",
    "variants?connectionId=4&productId=gid%3A%2F%2Fshopify%2FProduct%2F10&omsOrderId=1",
    "variants?connectionId=4&productId=gid%3A%2F%2Fshopify%2FProduct%2F10&expectedRevision=baseline",
    "variants?connectionId=4&productId=gid%3A%2F%2Fshopify%2FProduct%2F10&customerId=8",
    "variants?connectionId=4&productId=gid%3A%2F%2Fshopify%2FProduct%2F10&memberPlan=club",
  ])(
    "rejects invalid catalog input before calling a reader: %s",
    async (path) => {
      expect(
        (await fetch(`${url}/api/order-edits/admin/catalog/${path}`)).status,
      ).toBe(400);
      expect(catalogProducts).not.toHaveBeenCalled();
      expect(catalogCategories).not.toHaveBeenCalled();
      expect(catalogVariants).not.toHaveBeenCalled();
    },
  );
  it("passes only the order/revision scope and authenticated actor to customer-priced discovery", async () => {
    const parent = "gid://shopify/Product/10";
    const params = new URLSearchParams({
      connectionId: "4",
      productId: parent,
      omsOrderId: "1",
      expectedRevision: "baseline",
    });
    const result = await fetch(
      `${url}/api/order-edits/admin/catalog/variants?${params}`,
    );
    expect(result.status).toBe(200);
    expect(catalogVariants).toHaveBeenCalledExactlyOnceWith(
      4,
      {
        productId: parent,
        after: null,
        omsOrderId: 1,
        expectedRevision: "baseline",
      },
      "staff",
      "editable",
    );
    expect(quote).not.toHaveBeenCalled();
  });
  it.each([undefined, "unknown", ORDER_EDIT_CATALOG_VERSION])("negotiates discovery independently of purchase authority: %s", async (version) => {
    const headers: Record<string, string> = {};
    if (version !== undefined) headers[ORDER_EDIT_CATALOG_HEADER] = version;
    const mode = version === ORDER_EDIT_CATALOG_VERSION ? "available" : "editable";
    const productResponse = await fetch(`${url}/api/order-edits/admin/catalog/products?connectionId=4&search=club`, { headers });
    expect(productResponse.status).toBe(200);
    expect(catalogProducts).toHaveBeenCalledExactlyOnceWith(4, { search: "club", after: null, category: null }, mode);
    const params = new URLSearchParams({ connectionId: "4", productId: "gid://shopify/Product/10", omsOrderId: "1", expectedRevision: "baseline" });
    expect((await fetch(`${url}/api/order-edits/admin/catalog/variants?${params}`, { headers })).status).toBe(200);
    expect(catalogVariants).toHaveBeenCalledExactlyOnceWith(4, { productId: "gid://shopify/Product/10", after: null, omsOrderId: 1, expectedRevision: "baseline" }, "staff", mode);
    expect(quote).not.toHaveBeenCalled();
    permission.mockResolvedValue(false);
    expect((await fetch(`${url}/api/order-edits/admin/catalog/products?connectionId=4`, { headers })).status).toBe(403);
  });

  it("denies customers/anonymous sessions and current staff without orders:edit", async () => {
    loggedIn = false;
    expect((await fetch(`${url}/api/order-edits/admin/state`)).status).toBe(
      401,
    );
    loggedIn = true;
    permission.mockResolvedValue(false);
    expect((await fetch(`${url}/api/order-edits/admin/state`)).status).toBe(
      403,
    );
    expect(state).not.toHaveBeenCalled();
  });
  it("requires settings:edit as well as orders:edit to change the payment window", async () => {
    permission.mockImplementation(
      async (_actor?: string, resource?: string) => resource !== "settings",
    );
    expect(
      (await fetch(`${url}/api/order-edits/admin/settings/4`, save())).status,
    ).toBe(403);
    expect(settings).not.toHaveBeenCalled();
  });
  it.each([
    undefined,
    "https://evil.example",
    "null",
    "http://127.0.0.1.evil.example",
  ])("rejects unsafe mutation origin %s", async (origin) => {
    const input = save();
    const headers: Record<string, string> = { ...input.headers };
    if (origin === undefined) delete headers.Origin;
    else headers.Origin = origin;
    expect(
      (
        await fetch(`${url}/api/order-edits/admin/settings/4`, {
          ...input,
          headers,
        })
      ).status,
    ).toBe(403);
    expect(settings).not.toHaveBeenCalled();
  });
  it("validates configured window and rejects unknown JSON fields without saving", async () => {
    for (const body of [
      { paymentWindowMinutes: 0, enabled: true },
      { paymentWindowMinutes: 30, enabled: true, customerAccess: true },
    ]) {
      expect(
        (
          await fetch(`${url}/api/order-edits/admin/settings/4`, {
            ...save(),
            body: JSON.stringify(body),
          })
        ).status,
      ).toBe(400);
    }
    expect(settings).not.toHaveBeenCalled();
  });
  it("returns a verified connection DTO, never caching financial responses", async () => {
    const result = await fetch(
      `${url}/api/order-edits/admin/settings/4`,
      save(),
    );
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect((await result.json()).connectionId).toBe(4);
    expect(settings).toHaveBeenCalledWith(
      4,
      { paymentWindowMinutes: 30, enabled: true },
      "staff",
    );
  });
  it("requires an identical body/header quote key before staging", async () => {
    const result = await fetch(`${url}/api/order-edits/admin/quotes`, {
      ...save(),
      method: "POST",
      body: JSON.stringify({
        connectionId: 4,
        omsOrderId: 1,
        expectedRevision: "fingerprint",
        requestKey: "33333333-3333-4333-8333-333333333333",
        changes: [{ lineItemId: "gid://shopify/LineItem/1", quantity: 3 }],
        additions: [],
      }),
    });
    expect(result.status).toBe(400);
    expect(quote).not.toHaveBeenCalled();
  });
  it("allows only authenticated same-origin calculation input without an edit command key", async () => {
    const request = {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: url },
      body: JSON.stringify(previewInput()),
    };
    const result = await fetch(
      `${url}/api/order-edits/admin/previews`,
      request,
    );
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect((await result.json()).phase).toBe("preview");
    expect(preview).toHaveBeenCalledWith(previewInput(), "staff");
    expect(quote).not.toHaveBeenCalled();
    preview.mockClear();
    for (const changed of [
      {
        ...request,
        headers: { ...request.headers, Origin: "https://evil.example" },
      },
      {
        ...request,
        body: JSON.stringify({ ...previewInput(), totalCents: 1 }),
      },
    ])
      expect(
        (await fetch(`${url}/api/order-edits/admin/previews`, changed)).ok,
      ).toBe(false);
    permission.mockResolvedValue(false);
    expect(
      (await fetch(`${url}/api/order-edits/admin/previews`, request)).status,
    ).toBe(403);
    permission.mockResolvedValue(true);
    loggedIn = false;
    expect(
      (await fetch(`${url}/api/order-edits/admin/previews`, request)).status,
    ).toBe(401);
    expect(preview).not.toHaveBeenCalled();
  });
});
