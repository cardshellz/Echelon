import { costGraphLockExecute } from "./cost-graph.fixture";
import { costGraphAndProcurementSettingsExecute } from "./procurement-settings.fixture";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPurchasingService, PurchasingError } from "../../application/purchasing.service";

// ─────────────────────────────────────────────────────────────────────────────
// Unit tests for Spec A service methods.
//
// These cover boundary validation and status-gating — the logic that protects
// the system from bad input. The full transactional create/send flows are
// exercised by integration tests (a separate tier) against a real database.
// Here we verify:
//   1. createPurchaseOrderWithLines rejects invalid input before touching db.
//   2. sendPurchaseOrder rejects POs not in draft/approved state.
//   3. duplicatePurchaseOrder handles missing / line-less source POs.
//   4. procurement policy reads reject missing canonical configuration.
//   5. emitPoEvent resolves the actor correctly (user vs system:auto).
// ─────────────────────────────────────────────────────────────────────────────

// This unit harness models lifecycle locks, not document-storage SQL. The
// PostgreSQL approval suite verifies the real immutable document transaction.
vi.mock("../../application/po-dispatch.service", async importOriginal => ({
  ...await importOriginal<typeof import("../../application/po-dispatch.service")>(),
  pinApprovedSupplierDocument: vi.fn(async () => 1),
}));

function buildMockDb() {
  // Minimal db mock: every .insert/.update/.select returns a fluent chain that
  // resolves to an empty array. Only called from emitPoEvent + getSettings
  // fallback paths in our tests.
  const insertBuilder = {
    values: vi.fn().mockResolvedValue([]),
  };
  const selectBuilder: any = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue([]),
  };
  return {
    execute: vi.fn().mockResolvedValue({ rows: [] }),
    insert: vi.fn().mockReturnValue(insertBuilder),
    select: vi.fn().mockReturnValue(selectBuilder),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([]),
        }),
      }),
    }),
    transaction: vi.fn(async (fn: any) => fn({ execute: costGraphLockExecute(), insert: vi.fn().mockReturnValue(insertBuilder), update: vi.fn(), select: vi.fn() })),
  };
}

function buildLifecycleDb(selectResults: any[][]) {
  const updatePatches: any[] = [];
  const insertedRows: any[] = [];
  let selectIndex = 0;
  const tx: any = {
    execute: costGraphAndProcurementSettingsExecute(),
    select: vi.fn(() => {
      const rows = selectResults[selectIndex++] ?? [];
      const chain: any = {
        from: vi.fn(() => chain),
        where: vi.fn(() => chain),
        orderBy: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        for: vi.fn(async () => rows),
        then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    }),
    update: vi.fn(() => ({
      set: vi.fn((patch: any) => {
        updatePatches.push(patch);
        return {
          where: vi.fn(() => ({
            returning: vi.fn().mockResolvedValue([{ id: 1, ...patch }]),
          })),
        };
      }),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((row: any) => {
        insertedRows.push(row);
        return Promise.resolve([]);
      }),
    })),
  };
  return {
    updatePatches,
    insertedRows,
    select: tx.select,
    update: tx.update,
    insert: tx.insert,
    transaction: vi.fn(async (fn: any) => fn(tx)),
  } as any;
}

function buildMockStorage(overrides: Partial<Record<string, any>> = {}) {
  return {
    getPurchaseOrders: vi.fn(),
    getPurchaseOrdersCount: vi.fn(),
    getPurchaseOrderById: vi.fn(),
    getPurchaseOrderByPoNumber: vi.fn(),
    createPurchaseOrder: vi.fn(),
    updatePurchaseOrder: vi.fn(),
    updatePurchaseOrderStatusWithHistory: vi.fn(),
    deletePurchaseOrder: vi.fn(),
    generatePoNumber: vi.fn().mockResolvedValue("PO-TEST-001"),
    getPurchaseOrderLines: vi.fn().mockResolvedValue([]),
    getPurchaseOrderLineById: vi.fn(),
    createPurchaseOrderLine: vi.fn(),
    bulkCreatePurchaseOrderLines: vi.fn(),
    updatePurchaseOrderLine: vi.fn(),
    deletePurchaseOrderLine: vi.fn(),
    getOpenPoLinesForVariant: vi.fn(),
    createPoStatusHistory: vi.fn(),
    getPoStatusHistory: vi.fn(),
    createPoRevision: vi.fn(),
    getPoRevisions: vi.fn(),
    createPoReceipt: vi.fn(),
    getPoReceipts: vi.fn(),
    getAllPoApprovalTiers: vi.fn().mockResolvedValue([]),
    getPoApprovalTierById: vi.fn(),
    getMatchingApprovalTier: vi.fn().mockResolvedValue(null),
    getVendorProducts: vi.fn(),
    getVendorProductById: vi.fn(),
    getPreferredVendorProduct: vi.fn().mockResolvedValue(null),
    getVendorById: vi.fn(),
    getProductVariantById: vi.fn(),
    getProductById: vi.fn(),
    createReceivingOrder: vi.fn(),
    generateReceiptNumber: vi.fn(),
    bulkCreateReceivingLines: vi.fn(),
    getSetting: vi.fn().mockResolvedValue(null),
    ...overrides,
  } as any;
}

describe("Spec A — createPurchaseOrderWithLines validation", () => {
  let svc: ReturnType<typeof createPurchasingService>;
  let storage: ReturnType<typeof buildMockStorage>;

  beforeEach(() => {
    storage = buildMockStorage();
    svc = createPurchasingService(buildMockDb(), storage);
  });

  it("rejects missing vendor_id", async () => {
    await expect(
      svc.createPurchaseOrderWithLines({
        vendorId: 0,
        lines: [{ productId: 1, productVariantId: 1, expectedReceiveVariantId: 1, orderQty: 1, unitCostCents: 100 }],
      } as any),
    ).rejects.toThrow(/vendor_id is required/);
  });

  it("rejects empty lines array", async () => {
    await expect(
      svc.createPurchaseOrderWithLines({ vendorId: 1, lines: [] } as any),
    ).rejects.toThrow(/At least one line is required/);
  });

  it("rejects negative quantity", async () => {
    await expect(
      svc.createPurchaseOrderWithLines({
        vendorId: 1,
        lines: [{ productId: 1, productVariantId: 1, expectedReceiveVariantId: 1, orderQty: -5, unitCostCents: 100 }],
      } as any),
    ).rejects.toThrow(/must be > 0/);
  });

  it("rejects non-integer unit cost (floating point guard)", async () => {
    await expect(
      svc.createPurchaseOrderWithLines({
        vendorId: 1,
        lines: [{ productId: 1, productVariantId: 1, expectedReceiveVariantId: 1, orderQty: 1, unitCostCents: 10.5 }],
      } as any),
    ).rejects.toThrow(/must be an integer/);
  });

  it("rejects existing line ids on the create command", async () => {
    await expect(
      svc.createPurchaseOrderWithLines({
        vendorId: 1,
        lines: [
          {
            lineId: 10,
            productId: 1,
            productVariantId: 1,
            expectedReceiveVariantId: 1,
            orderQty: 1,
            unitCostCents: 100,
          },
        ],
      }),
    ).rejects.toThrow(/line_id is not valid when creating a PO/);
  });

  it("404s when vendor does not exist", async () => {
    storage.getVendorById.mockResolvedValue(null);
    await expect(
      svc.createPurchaseOrderWithLines({
        vendorId: 999,
        lines: [{ productId: 1, productVariantId: 1, expectedReceiveVariantId: 1, orderQty: 1, unitCostCents: 100 }],
      } as any),
    ).rejects.toThrow(/Vendor not found/);
  });
});

describe("Spec A — sendPurchaseOrder status gate", () => {
  let svc: ReturnType<typeof createPurchasingService>;
  let storage: ReturnType<typeof buildMockStorage>;

  beforeEach(() => {
    storage = buildMockStorage();
    svc = createPurchasingService(buildMockDb(), storage);
  });

  it("404s when PO not found", async () => {
    storage.getPurchaseOrderById.mockResolvedValue(null);
    await expect(svc.sendPurchaseOrder(1, "u1")).rejects.toThrow(/not found/);
  });

  it("rejects PO already sent", async () => {
    storage.getPurchaseOrderById.mockResolvedValue({ id: 1, status: "sent" });
    await expect(svc.sendPurchaseOrder(1, "u1")).rejects.toThrow(
      /Cannot prepare PO in 'sent' status/,
    );
  });

  it("rejects PO with no active lines", async () => {
    const po = { id: 1, status: "draft", physicalStatus: "draft" };
    storage.getPurchaseOrderById.mockResolvedValue(po);
    svc = createPurchasingService(
      buildLifecycleDb([[po], [{ id: 10, orderQty: 0, status: "open" }]]),
      storage,
    );
    await expect(svc.sendPurchaseOrder(1, "u1")).rejects.toThrow(
      /at least one line with quantity > 0/,
    );
  });

  it("prepares approval without claiming dispatch or a generated PDF", async () => {
    const po = {
      id: 1,
      status: "draft",
      physicalStatus: "draft",
      totalCents: 100,
      discountCents: 0,
      taxCents: 0,
      shippingCostCents: 0,
      sentToVendorAt: null,
      orderDate: null,
    };
    const line = {
      id: 10,
      status: "open",
      // A product line only reaches the send gate with its receive
      // configuration already chosen.
      expectedReceiveVariantId: 202,
      pricingBasis: "per_piece",
      orderQty: 1,
      unitCostCents: 100,
      lineTotalCents: 100,
    };
    const db = buildLifecycleDb([[po], [line], [], []]);
    storage = buildMockStorage({
      getPurchaseOrderById: vi.fn().mockResolvedValue(po),
    });
    svc = createPurchasingService(db, storage, {
      readApprovalActor: async (_tx, userId) => ({
        userId, active: true, roles: [], approvalGrantIds: [12], hasScopedApprovalGrant: false,
      }),
    });

    const result = await svc.sendPurchaseOrder(1, "u1");

    expect(result).toMatchObject({ status: "approved", pdf: null, dispatchRecorded: false });
    const patch = db.updatePatches.at(-1);
    expect(patch).toMatchObject({ status: "approved", physicalStatus: "draft" });
    expect(patch).not.toHaveProperty("sentToVendorAt");
    expect(patch).not.toHaveProperty("orderDate");
    expect(db.insertedRows).toContainEqual(expect.objectContaining({ poId: 1, eventType: "approved", actorId: "u1" }));
    expect(db.insertedRows.some((row: any) => row.eventType === "sent_to_vendor" || row.toStatus === "sent")).toBe(false);
  });
  it.each([undefined, {}, { confirmedSentExternally: true }, { confirmedSentExternally: true, expectedUpdatedAt: "invalid" }, { confirmedSentExternally: false }, { confirmedSentExternally: "true" }])("rejects unconfirmed external dispatch before reading or writing (%j)", async confirmation => {
    await expect(svc.send(1, "u1", confirmation)).rejects.toMatchObject({ statusCode: 400, details: { code: "PO_EXTERNAL_DISPATCH_CONFIRMATION_REQUIRED" } });
    expect(storage.getPurchaseOrderById).not.toHaveBeenCalled();
  });

  it("cannot bypass reviewed dispatch through the generic physical transition owner", async () => {
    await expect(svc.transitionPhysical(1, "sent", "u1")).rejects.toMatchObject({ statusCode: 400, details: { code: "PO_EXTERNAL_DISPATCH_CONFIRMATION_REQUIRED" } });
    expect(storage.getPurchaseOrderById).not.toHaveBeenCalled();
  });

  it("requires an actor for external dispatch", async () => {
    await expect(svc.send(1, undefined, { confirmedSentExternally: true })).rejects.toMatchObject({ statusCode: 401 });
  });

});

describe("Spec A — duplicatePurchaseOrder", () => {
  let svc: ReturnType<typeof createPurchasingService>;
  let storage: ReturnType<typeof buildMockStorage>;

  beforeEach(() => {
    storage = buildMockStorage();
    svc = createPurchasingService(buildMockDb(), storage);
  });

  it("404s when source PO missing", async () => {
    storage.getPurchaseOrderById.mockResolvedValue(null);
    await expect(svc.duplicatePurchaseOrder(1, undefined, "u1")).rejects.toThrow(
      /Source purchase order not found/,
    );
  });

  it("rejects when source has no lines", async () => {
    storage.getPurchaseOrderById.mockResolvedValue({ id: 1, vendorId: 1, poNumber: "PO-X" });
    storage.getPurchaseOrderLines.mockResolvedValue([]);
    await expect(svc.duplicatePurchaseOrder(1, undefined, "u1")).rejects.toThrow(
      /no lines to duplicate/,
    );
  });

  it("rejects when source has only cancelled lines", async () => {
    storage.getPurchaseOrderById.mockResolvedValue({
      id: 1,
      vendorId: 1,
      poNumber: "PO-X",
      poType: "standard",
      priority: "normal",
    });
    storage.getPurchaseOrderLines.mockResolvedValue([
      { status: "cancelled", productVariantId: 1, expectedReceiveVariantId: 1, productId: 1, orderQty: 5, unitCostCents: 100 },
    ]);
    await expect(svc.duplicatePurchaseOrder(1, undefined, "u1")).rejects.toThrow(
      /no active lines to duplicate/,
    );
  });
});

describe("canonical procurement policy access", () => {
  it("does not fabricate defaults when global settings are missing", async () => {
    const database = buildMockDb();
    const svc = createPurchasingService(database, buildMockStorage());
    await expect(svc.getProcurementSettings()).rejects.toMatchObject({ statusCode: 409, details: { code: "PROCUREMENT_SETTINGS_CONFIGURATION_INVALID" } });
    expect(database.update).not.toHaveBeenCalled();
  });
});

describe("Spec A — emitPoEvent actor resolution", () => {
  let svc: ReturnType<typeof createPurchasingService>;
  let db: ReturnType<typeof buildMockDb>;

  beforeEach(() => {
    db = buildMockDb();
    svc = createPurchasingService(db, buildMockStorage());
  });

  it("uses provided userId as 'user' actor", async () => {
    await svc.emitPoEvent(42, "created", "user-abc", { hello: "world" });
    const insertCall = (db.insert as any).mock.results[0].value.values.mock.calls[0][0];
    expect(insertCall.actorType).toBe("user");
    expect(insertCall.actorId).toBe("user-abc");
    expect(insertCall.eventType).toBe("created");
    expect(insertCall.poId).toBe(42);
    expect(insertCall.payloadJson).toEqual({ hello: "world" });
  });

  it("falls back to 'system:auto' when no userId", async () => {
    await svc.emitPoEvent(7, "sent_to_vendor", null);
    const insertCall = (db.insert as any).mock.results[0].value.values.mock.calls[0][0];
    expect(insertCall.actorType).toBe("system");
    expect(insertCall.actorId).toBe("system:auto");
  });
});

// Keep a guard that PurchasingError stays an Error subclass — callers switch
// on instanceof to map 4xx responses.
describe("Spec A — error envelope", () => {
  it("PurchasingError is still an Error subclass", () => {
    const err = new PurchasingError("boom", 418, { x: 1 });
    expect(err).toBeInstanceOf(Error);
    expect(err.statusCode).toBe(418);
    expect(err.details).toEqual({ x: 1 });
  });
});
