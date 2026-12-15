import { requestLocalHttp } from "../../../../__tests__/helpers/local-http";
// Planning endpoints have their own route suite; this fixture registers only the owner under test.
vi.mock("../../interfaces/http/purchase-planning-policy.routes", () => ({ registerPurchasePlanningPolicyRoutes: vi.fn() }));
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import type { Express, Request, Response, NextFunction } from "express";
import http from "http";
import { AddressInfo } from "net";

vi.mock("../../../../routes/middleware", () => {
  const pass = (req: Request, _res: Response, next: NextFunction) => {
    (req as any).session = { user: { id: "test-user" } };
    next();
  };
  return {
    requirePermission: () => pass,
    requireAnyPermission: () => pass,
    requireAuth: pass,
    requireInternalApiKey: pass,
    upload: { single: () => pass },
  };
});

vi.mock("../../../../middleware/idempotency", () => ({
  requireIdempotency: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}));

vi.mock("../../../../db", () => ({ db: {} }));
vi.mock("../../../../modules/catalog", () => ({ catalogStorage: {} }));
vi.mock("../../../../modules/warehouse", () => ({ warehouseStorage: {} }));
vi.mock("../../../../modules/inventory", () => ({ inventoryStorage: {} }));
vi.mock("../../../../modules/orders", () => ({ ordersStorage: {} }));
vi.mock("../../infrastructure/procurement", () => ({ procurementStorage: { getVendorById: vi.fn() } }));
vi.mock("../../application/ap-ledger.service", () => ({}));
vi.mock("../../application/po-document", () => ({ renderPoHtml: vi.fn() }));
vi.mock("../../../notifications/email-delivery.api", () => ({}));
vi.mock("../../../notifications/in-app-notifications.api", () => ({}));

import { registerPurchasingRoutes } from "../../interfaces/http/procurement.routes";

function buildPurchasingMock(overrides: Record<string, any> = {}) {
  return {
    getPurchaseOrderReceiveOptions: vi.fn(),
    getShipmentReceiptPackResolution: vi.fn(),
    createReceiptFromShipment: vi.fn(),
    ...overrides,
  } as any;
}

function buildApp(purchasing: any): Express {
  const app = express();
  app.use(express.json());
  app.locals.services = {
    purchasing,
    shipmentTracking: {},
    receiving: {},
    poExceptions: {},
  } as unknown as typeof app.locals.services;
  registerPurchasingRoutes(app);
  return app;
}

function startServer(app: Express): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer(app).listen(0, () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

async function requestJson(baseUrl: string, method: string, path: string, body?: any) {
  const res = await requestLocalHttp(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe("PO receive option routes", () => {
  let server: { url: string; close: () => Promise<void> };
  let purchasing: ReturnType<typeof buildPurchasingMock>;

  beforeEach(async () => {
    purchasing = buildPurchasingMock();
    server = await startServer(buildApp(purchasing));
  });

  afterEach(async () => {
    await server.close();
  });

  it("returns backend-owned receive options for a PO", async () => {
    const options = {
      purchaseOrderId: 140,
      shipmentOptions: [
        { shipmentId: 84, purchaseOrderId: 140, receivable: true, action: "create_receipt" },
      ],
      poDirect: { allowed: true, warning: "No inbound shipment exists for this PO." },
    };
    purchasing.getPurchaseOrderReceiveOptions.mockResolvedValue(options);

    const { status, body } = await requestJson(server.url, "GET", "/api/purchase-orders/140/receive-options");

    expect(status).toBe(200);
    expect(body).toEqual(options);
    expect(purchasing.getPurchaseOrderReceiveOptions).toHaveBeenCalledWith(140);
  });

  it("forwards purchaseOrderId when creating a receipt from a shipment", async () => {
    const receipt = { id: 999, receiptNumber: "RCV-TEST-001", purchaseOrderId: 140, inboundShipmentId: 84 };
    purchasing.createReceiptFromShipment.mockResolvedValue(receipt);

    const { status, body } = await requestJson(
      server.url,
      "POST",
      "/api/inbound-shipments/84/create-receipt",
      { purchaseOrderId: 140 },
    );

    expect(status).toBe(201);
    expect(body).toEqual(receipt);
    expect(purchasing.createReceiptFromShipment).toHaveBeenCalledWith(84, "test-user", { purchaseOrderId: 140 });
  });

  it("accepts an explicit group and rejects duplicate, ambiguous or invalid purchase choices", async () => {
    const path = "/api/inbound-shipments/84/create-receipt";
    for (const input of [
      { purchaseOrderIds: [] }, { purchaseOrderIds: [140] }, { purchaseOrderIds: [140, 140] },
      { purchaseOrderId: true }, { purchaseOrderId: [140] }, { purchaseOrderId: 140, purchase_order_id: 141 },
      { purchaseOrderIds: [140, -1] }, { purchaseOrderIds: [140, 141], purchaseOrderId: 140 },
    ]) expect((await requestJson(server.url, "POST", path, input)).status).toBe(400);
    expect(purchasing.createReceiptFromShipment).not.toHaveBeenCalled();
    const group = { purchaseOrderIds: [140, 141] };
    purchasing.createReceiptFromShipment.mockResolvedValue({ id: 23 });
    expect((await requestJson(server.url, "POST", path, group)).status).toBe(201);
    expect(purchasing.createReceiptFromShipment).toHaveBeenCalledWith(84, "test-user", group);
  });

  it("returns shipment receipt pack resolution for a scoped PO", async () => {
    const resolution = {
      shipmentId: 84,
      purchaseOrderId: 140,
      canCreateReceipt: false,
      unresolvedCount: 1,
      lines: [
        {
          shipmentLineId: 132,
          purchaseOrderLineId: 176,
          sku: "SHLZ-TOP-TOB",
          status: "missing_variant",
          unitsPerCarton: 500,
          blocking: true,
        },
      ],
    };
    purchasing.getShipmentReceiptPackResolution.mockResolvedValue(resolution);

    const { status, body } = await requestJson(
      server.url,
      "GET",
      "/api/inbound-shipments/84/receipt-pack-resolution?purchaseOrderId=140",
    );

    expect(status).toBe(200);
    expect(body).toEqual(resolution);
    expect(purchasing.getShipmentReceiptPackResolution).toHaveBeenCalledWith(84, { purchaseOrderId: 140 });
  });

  it("rejects invalid purchaseOrderId before resolving shipment receipt packs", async () => {
    const { status, body } = await requestJson(
      server.url,
      "GET",
      "/api/inbound-shipments/84/receipt-pack-resolution?purchaseOrderId=not-a-number",
    );

    expect(status).toBe(400);
    expect(body.error).toMatch(/invalid purchase order id/i);
    expect(purchasing.getShipmentReceiptPackResolution).not.toHaveBeenCalled();
  });

  it("rejects invalid purchaseOrderId before creating a shipment receipt", async () => {
    const { status, body } = await requestJson(
      server.url,
      "POST",
      "/api/inbound-shipments/84/create-receipt",
      { purchaseOrderId: "not-a-number" },
    );

    expect(status).toBe(400);
    expect(body.error).toMatch(/invalid purchase order id/i);
    expect(purchasing.createReceiptFromShipment).not.toHaveBeenCalled();
  });
});
