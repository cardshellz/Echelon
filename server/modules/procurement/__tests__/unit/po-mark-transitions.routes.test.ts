// Planning endpoints have their own route suite; this fixture registers only the owner under test.
vi.mock("../../interfaces/http/purchase-planning-policy.routes", () => ({ registerPurchasePlanningPolicyRoutes: vi.fn() }));
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import type { Express, Request, Response, NextFunction } from "express";
import http from "http";

// ─────────────────────────────────────────────────────────────────────────────
// Route-level tests for Phase 3 physical-status transition endpoints:
//   POST /api/purchase-orders/:id/mark-shipped
//   POST /api/purchase-orders/:id/mark-in-transit
//   POST /api/purchase-orders/:id/mark-arrived
//
// We mount the real procurement routes into a fresh Express app but mock the
// middleware (auth/permission/idempotency) and the purchasing service so we
// can test HTTP wiring independently of the DB.
// ─────────────────────────────────────────────────────────────────────────────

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

// Stub every downstream module so imports don't fail.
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
import { PurchasingError } from "../../application/purchasing.service";
import { DocumentNumberError } from "../../../../platform/document-numbering/document-number";

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildPurchasingMock(overrides: Record<string, any> = {}): any {
  return {
    // Minimal surface needed to register routes without crashing
    createPO: vi.fn(),
    getPurchaseOrders: vi.fn(),
    getPurchaseOrdersCount: vi.fn(),
    getPurchaseOrderById: vi.fn(),
    getPurchaseOrderLines: vi.fn(),
    createPurchaseOrderWithLines: vi.fn(),
    sendPurchaseOrder: vi.fn(),
    duplicatePurchaseOrder: vi.fn(),
    getNewPoPreload: vi.fn(),
    getProcurementSettings: vi.fn(),
    updateProcurementSetting: vi.fn(),
    revisions: { apply: vi.fn() },
    acknowledge: vi.fn(),
    cancel: vi.fn(),
    voidPO: vi.fn(),
    closeShort: vi.fn(),
    createReceiptFromPO: vi.fn(),
    getPoReceipts: vi.fn(),
    getPoStatusHistory: vi.fn(),
    getPaymentsForPo: vi.fn(),
    getInvoicesForPo: vi.fn(),
    onReceivingOrderClosed: vi.fn(),
    recomputeFinancialAggregates: vi.fn(),
    findOpenPoLineByProduct: vi.fn(),
    createPOFromReorder: vi.fn(),
    getOnOrderQty: vi.fn(),
    // The three under test
    executeLifecycleCommand: vi.fn(),
    transitionPhysical: vi.fn(),
    transitionFinancial: vi.fn(),
    ...overrides,
  };
}

function buildApp(purchasing: any): Express {
  const app = express();
  app.use(express.json());
  app.locals.services = {
    purchasing,
    shipmentTracking: {},
    receiving: {},
    poExceptions: {},
  } as any;
  registerPurchasingRoutes(app);
  return app;
}

function startServer(app: Express): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once("error", (error) => reject(new Error(`Test HTTP server could not listen on loopback: ${error.message}`)));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Test HTTP server did not expose its loopback address"));
        return;
      }
      const url = `http://127.0.0.1:${address.port}`;
      resolve({
        url,
        close: () => new Promise<void>((done, fail) => server.close((error) => {
          if (error) fail(new Error(`Test HTTP server at ${url} could not close: ${error.message}`));
          else done();
        })),
      });
    });
  });
}

async function requestJson(baseUrl: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const url = new URL(path, baseUrl);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  // Exercise Express over real HTTP on every OS-assigned port. Fetch can reject
  // an ephemeral port through its browser blocked-port policy before sending.
  return new Promise((resolve, reject) => {
    const request = http.request(url, {
      method,
      agent: false,
      headers: payload === undefined ? undefined : {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        "Idempotency-Key": "fixture-header-review",
      },
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { text += chunk; });
      response.on("error", (error) => reject(new Error(`Test HTTP response for ${method} ${url} failed: ${error.message}`)));
      response.on("end", () => {
        try {
          if (response.statusCode === undefined) throw new Error("Response has no HTTP status code");
          resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null });
        } catch (error) {
          reject(new Error(`Invalid test HTTP response for ${method} ${url}: ${error instanceof Error ? error.message : String(error)}`));
        }
      });
    });
    request.on("error", (error) => reject(new Error(`Test HTTP request ${method} ${url} failed: ${error.message}`)));
    request.setTimeout(5_000, () => request.destroy(new Error("Test HTTP request timed out after 5000 ms")));
    request.end(payload);
  });
}

function post(baseUrl: string, path: string, body: unknown = {}) {
  return requestJson(baseUrl, "POST", path, body);
}

function patch(baseUrl: string, path: string, body: unknown = {}) {
  return requestJson(baseUrl, "PATCH", path, body);
}

describe("POST /api/purchase-orders/:id/mark-shipped", () => {
  let server: { url: string; close: () => Promise<void> };
  let purchasing: ReturnType<typeof buildPurchasingMock>;

  beforeEach(async () => {
    purchasing = buildPurchasingMock();
    server = await startServer(buildApp(purchasing));
  });

  afterEach(async () => { await server.close(); });

  it("(1) returns 200 and the updated PO when transitioning from acknowledged", async () => {
    const updatedPo = { id: 10, physicalStatus: "shipped" };
    purchasing.executeLifecycleCommand.mockResolvedValue(updatedPo);

    const { status, body } = await post(server.url, "/api/purchase-orders/10/mark-shipped");

    expect(status).toBe(200);
    expect(body.physicalStatus).toBe("shipped");
    expect(purchasing.executeLifecycleCommand).toHaveBeenCalledWith(10, "mark_shipped", {}, "test-user");
  });

  it("(2) returns 4xx when transitioning from draft (invalid transition)", async () => {
    purchasing.executeLifecycleCommand.mockRejectedValue(
      new PurchasingError("Cannot transition physical status from 'draft' to 'shipped'", 400),
    );

    const { status, body } = await post(server.url, "/api/purchase-orders/10/mark-shipped");

    expect(status).toBe(400);
    expect(body.error).toMatch(/cannot transition/i);
  });
});

describe("POST /api/purchase-orders/:id/mark-in-transit", () => {
  let server: { url: string; close: () => Promise<void> };
  let purchasing: ReturnType<typeof buildPurchasingMock>;

  beforeEach(async () => {
    purchasing = buildPurchasingMock();
    server = await startServer(buildApp(purchasing));
  });

  afterEach(async () => { await server.close(); });

  it("(3) returns 200 and the updated PO when transitioning from shipped", async () => {
    const updatedPo = { id: 11, physicalStatus: "in_transit" };
    purchasing.executeLifecycleCommand.mockResolvedValue(updatedPo);

    const { status, body } = await post(server.url, "/api/purchase-orders/11/mark-in-transit");

    expect(status).toBe(200);
    expect(body.physicalStatus).toBe("in_transit");
    expect(purchasing.executeLifecycleCommand).toHaveBeenCalledWith(11, "mark_in_transit", {}, "test-user");
  });
});

describe("POST /api/purchase-orders/:id/mark-arrived", () => {
  let server: { url: string; close: () => Promise<void> };
  let purchasing: ReturnType<typeof buildPurchasingMock>;

  beforeEach(async () => {
    purchasing = buildPurchasingMock();
    server = await startServer(buildApp(purchasing));
  });

  afterEach(async () => { await server.close(); });

  it("(4) returns 200 when transitioning from in_transit", async () => {
    const updatedPo = { id: 12, physicalStatus: "arrived" };
    purchasing.executeLifecycleCommand.mockResolvedValue(updatedPo);

    const { status, body } = await post(server.url, "/api/purchase-orders/12/mark-arrived");

    expect(status).toBe(200);
    expect(body.physicalStatus).toBe("arrived");
    expect(purchasing.executeLifecycleCommand).toHaveBeenCalledWith(12, "mark_arrived", {}, "test-user");
  });

  it("(5) returns 200 when transitioning from shipped (skip in_transit allowed)", async () => {
    // VALID_PHYSICAL_TRANSITIONS: shipped → ["in_transit", "arrived", "cancelled"]
    // shipped → arrived is valid (skipping in_transit).
    const updatedPo = { id: 13, physicalStatus: "arrived" };
    purchasing.executeLifecycleCommand.mockResolvedValue(updatedPo);

    const { status, body } = await post(server.url, "/api/purchase-orders/13/mark-arrived");

    expect(status).toBe(200);
    expect(body.physicalStatus).toBe("arrived");
    // Service validates the transition; route just forwards the command.
    expect(purchasing.executeLifecycleCommand).toHaveBeenCalledWith(13, "mark_arrived", {}, "test-user");
  });

  it("forwards optional notes from request body to the lifecycle command", async () => {
    purchasing.executeLifecycleCommand.mockResolvedValue({ id: 14, physicalStatus: "arrived" });

    await post(server.url, "/api/purchase-orders/14/mark-arrived", { notes: "Arrived at warehouse" });

    expect(purchasing.executeLifecycleCommand).toHaveBeenCalledWith(
      14,
      "mark_arrived",
      { notes: "Arrived at warehouse" },
      "test-user",
    );
  });
});

describe("PATCH /api/purchase-orders/:id/delivery-schedule", () => {
  let server: { url: string; close: () => Promise<void> };
  let purchasing: ReturnType<typeof buildPurchasingMock>;

  beforeEach(async () => {
    purchasing = buildPurchasingMock();
    server = await startServer(buildApp(purchasing));
  });

  afterEach(async () => { await server.close(); });

  it("binds the reviewed schedule to the version, signed-in operator and command key", async () => {
    purchasing.revisions.apply.mockResolvedValue({ httpStatus: 200, replayed: false, body: { id: 15, status: "acknowledged" } });
    const input = { expectedDeliveryDate: "2026-08-20", confirmedDeliveryDate: null, notes: "Correct vendor schedule",
      expectedUpdatedAt: "2026-08-01T12:00:00.000Z", approval: { approveRequestedDate: true, expectedTotalCents: 1200 } };
    const { status } = await patch(server.url, "/api/purchase-orders/15/delivery-schedule", input);
    expect(status).toBe(200);
    expect(purchasing.revisions.apply).toHaveBeenCalledWith("schedule", 15, input, "test-user",
      expect.objectContaining({ commandName: "purchase_order.delivery_schedule", resourceKey: "purchase_order:15",
        idempotencyKey: "fixture-header-review" }));
  });

  it("rejects malformed dates before calling the service", async () => {
    const { status, body } = await patch(server.url, "/api/purchase-orders/15/delivery-schedule", {
      confirmedDeliveryDate: "not-a-date",
    });

    expect(status).toBe(400);
    expect(body.error).toMatch(/valid date/i);
    expect(purchasing.revisions.apply).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/purchase-orders/:id", () => {
  let server: { url: string; close: () => Promise<void> };
  let purchasing: ReturnType<typeof buildPurchasingMock>;

  beforeEach(async () => {
    purchasing = buildPurchasingMock();
    server = await startServer(buildApp(purchasing));
  });

  afterEach(async () => { await server.close(); });

  it("forwards only validated draft metadata", async () => {
    purchasing.revisions.apply.mockResolvedValue({ httpStatus: 200, replayed: false, body: { id: 16, status: "draft", priority: "high" } });
    const input = { priority: "high", internalNotes: "Expedite after vendor confirmation",
      cancelDate: "2026-09-30", expectedUpdatedAt: "2026-09-01T12:00:00.000Z" };
    const { status } = await patch(server.url, "/api/purchase-orders/16", input);
    expect(status).toBe(200);
    expect(purchasing.revisions.apply).toHaveBeenCalledWith("header", 16, input, "test-user",
      expect.objectContaining({ commandName: "purchase_order.header", resourceKey: "purchase_order:16" }));
  });

  it("rejects protected lifecycle and financial fields as one atomic request", async () => {
    const { status, body } = await patch(server.url, "/api/purchase-orders/16", {
      priority: "high",
      status: "sent",
      physicalStatus: "received",
      totalCents: 1,
      approvedBy: "attacker",
      expectedDeliveryDate: "2026-09-30",
      incoterms: "DDP",
      overReceiptTolerancePct: 100,
    });

    expect(status).toBe(400);
    expect(body.details.code).toBe("INVALID_PO_DRAFT_HEADER_PATCH");
    expect(JSON.stringify(body.details.issues)).toContain("status");
    expect(JSON.stringify(body.details.issues)).toContain("physicalStatus");
    expect(JSON.stringify(body.details.issues)).toContain("totalCents");
    expect(JSON.stringify(body.details.issues)).toContain("approvedBy");
    expect(JSON.stringify(body.details.issues)).toContain("expectedDeliveryDate");
    expect(JSON.stringify(body.details.issues)).toContain("incoterms");
    expect(JSON.stringify(body.details.issues)).toContain("overReceiptTolerancePct");
    expect(purchasing.revisions.apply).not.toHaveBeenCalled();
  });

  it("rejects locale-dependent date strings", async () => {
    const { status, body } = await patch(server.url, "/api/purchase-orders/16", {
      cancelDate: "09/30/2026",
    });

    expect(status).toBe(400);
    expect(body.details.code).toBe("INVALID_PO_DRAFT_HEADER_PATCH");
    expect(JSON.stringify(body.details.issues)).toContain("ISO date");
    expect(purchasing.revisions.apply).not.toHaveBeenCalled();
  });

  it("rejects empty edits and invalid ids before calling the service", async () => {
    const empty = await patch(server.url, "/api/purchase-orders/16", {});
    const invalidId = await patch(server.url, "/api/purchase-orders/not-an-id", {
      priority: "high",
    });

    expect(empty.status).toBe(400);
    expect(empty.body.details.code).toBe("INVALID_PO_DRAFT_HEADER_PATCH");
    expect(invalidId.status).toBe(400);
    expect(invalidId.body.details.code).toBe("INVALID_PURCHASE_ORDER_ID");
    expect(purchasing.revisions.apply).not.toHaveBeenCalled();
  });
});


describe("POST /api/purchase-orders/:id/create-receipt numbering", () => {
  let server: { url: string; close: () => Promise<void> };
  let purchasing: ReturnType<typeof buildPurchasingMock>;

  beforeEach(async () => {
    purchasing = buildPurchasingMock();
    server = await startServer(buildApp(purchasing));
  });

  afterEach(async () => { await server.close(); });

  it("preserves an exhausted receipt number as an actionable conflict", async () => {
    const message = "Automatic document numbering is exhausted for RCV-20261025-.";
    purchasing.executeLifecycleCommand.mockRejectedValue(
      new DocumentNumberError("DOCUMENT_NUMBER_EXHAUSTED", message),
    );

    const { status, body } = await post(server.url, "/api/purchase-orders/10/create-receipt");

    expect(status).toBe(409);
    expect(body).toEqual({ error: message, code: "DOCUMENT_NUMBER_EXHAUSTED" });
    expect(purchasing.executeLifecycleCommand).toHaveBeenCalledWith(10, "create_receipt", {}, "test-user");
  });
});
