import { PgDialect } from "drizzle-orm/pg-core";
import { resolveReceiptCostEvidence } from "../../application/receipt-cost-evidence.service";
vi.mock("../../application/receipt-cost-evidence.service", () => ({ resolveReceiptCostEvidence: vi.fn() }));
import { describe, it, expect, vi } from "vitest";
import {
  ReceivingService,
  __testing__,
} from "../../application/receiving.service";

// ─────────────────────────────────────────────────────────────────────────────
// Unit tests for the mills (4-decimal per-unit cost) contract on
// procurement.receiving_lines (follow-up to migration 0562).
//
// Covers:
//   1. resolveReceivingLineCost priority:
//      - explicit mills on receiving line > explicit cents on receiving line
//        > PO line mills > PO line cents > undefined.
//   2. ReceivingService.close() stamps BOTH unit_cost and unit_cost_mills on
//      the receiving_line row after successful receive:
//      - When the receiving line already carries a cost (manual override),
//        mills is derived from cents exactly (centsToMills).
//      - When pulled from a PO line with 4-decimal mills, the stored cents
//        on the receiving_line matches millsToCents(po.unitCostMills) and
//        mills is preserved verbatim.
//      - When no source is available, neither column is overwritten.
//   3. Half-up rounding: 375 mills ($0.0375) → unit_cost = 4 cents,
//      unit_cost_mills = 375.
// ─────────────────────────────────────────────────────────────────────────────

const { resolveReceivingLineCost } = __testing__;

describe("resolveReceivingLineCost — priority", () => {
  it("uses explicit mills on the receiving line when present", async () => {
    const storage = { getPurchaseOrderLineById: vi.fn() };
    const out = await resolveReceivingLineCost(
      { unitCostMills: 375, unitCost: null, purchaseOrderLineId: 42 },
      storage as any,
    );
    // 375 mills → round_half_up(375/100) = 4 cents
    expect(out).toEqual({ cents: 4, mills: 375 });
    expect(storage.getPurchaseOrderLineById).not.toHaveBeenCalled();
  });

  it("falls back to explicit cents on the receiving line (derives mills exactly)", async () => {
    const storage = { getPurchaseOrderLineById: vi.fn() };
    const out = await resolveReceivingLineCost(
      { unitCost: 1299, purchaseOrderLineId: 42 },
      storage as any,
    );
    // 1299 cents → 129900 mills (no rounding; 1 cent = 100 mills)
    expect(out).toEqual({ cents: 1299, mills: 129900 });
    expect(storage.getPurchaseOrderLineById).not.toHaveBeenCalled();
  });

  it("pulls mills from the linked PO line when receiving line has no cost", async () => {
    const storage = {
      getPurchaseOrderLineById: vi
        .fn()
        .mockResolvedValue({ unitCostMills: 375, unitCostCents: 5, orderQty: 1, totalProductCostCents: 0, packagingCostCents: 0 }),
    };
    const out = await resolveReceivingLineCost(
      { purchaseOrderLineId: 42 },
      storage as any,
    );
    // PO mills is authoritative — cents is re-derived (5 in storage would
    // be wrong; we return millsToCents(375) = 4).
    expect(out).toMatchObject({ cents: 4, mills: 375 });
    expect(out.productCostCents).toBe(0);
    expect(out.packagingCostCents).toBe(0);
    expect(storage.getPurchaseOrderLineById).toHaveBeenCalledWith(42);
  });

  it("falls back to PO line cents when PO line has no mills", async () => {
    const storage = {
      getPurchaseOrderLineById: vi
        .fn()
        .mockResolvedValue({ unitCostMills: null, unitCostCents: 750, orderQty: 10, totalProductCostCents: 6000, packagingCostCents: 1500 }),
    };
    const out = await resolveReceivingLineCost(
      { purchaseOrderLineId: 99 },
      storage as any,
    );
    expect(out).toMatchObject({ cents: 750, mills: 75000 });
    expect(out.productCostCents).toBe(600);
    expect(out.packagingCostCents).toBe(150);
  });

  it("returns undefined/undefined when no source is available", async () => {
    const storage = { getPurchaseOrderLineById: vi.fn().mockResolvedValue(null) };
    const out = await resolveReceivingLineCost(
      { purchaseOrderLineId: 99 },
      storage as any,
    );
    expect(out).toEqual({ cents: undefined, mills: undefined });
  });

  it("swallows storage errors and returns undefined/undefined", async () => {
    const storage = {
      getPurchaseOrderLineById: vi
        .fn()
        .mockRejectedValue(new Error("DB is on fire")),
    };
    const out = await resolveReceivingLineCost(
      { purchaseOrderLineId: 99 },
      storage as any,
    );
    expect(out).toEqual({ cents: undefined, mills: undefined });
  });

  it("rejects negative mills defensively (falls through, does not apply)", async () => {
    const storage = { getPurchaseOrderLineById: vi.fn() };
    const out = await resolveReceivingLineCost(
      // Negative mills should be ignored (our path never writes negatives).
      // Cents field takes over.
      { unitCostMills: -5 as any, unitCost: 123 },
      storage as any,
    );
    expect(out).toEqual({ cents: 123, mills: 12300 });
  });
});

// NOTE: the former "case-break per-unit cost (auto-break COGS)" block was
// removed alongside the auto-break loop in receiving.service.ts. Cases are no
// longer physically broken into base units on receive — ATP pools all variants
// into one base-unit quantity at query time, so no per-base-unit cost division
// happens during receiving. Deliberate breaks go through break-assembly.

// ─── ReceivingService.close — stamps mills on receiving_line ─────────

interface LineFixture {
  id: number;
  receivedQty: number;
  productVariantId: number;
  putawayLocationId: number;
  purchaseOrderLineId?: number;
  unitCost?: number | null;
  unitCostMills?: number | null;
  costSourceKind?: "purchase_order_line";
}

function buildService(
  lines: LineFixture[],
  poLines: Record<number, {
    unitCostMills?: number | null;
    unitCostCents?: number | null;
    orderQty?: number;
    totalProductCostCents?: number;
    packagingCostCents?: number;
    lineType?: string;
  }> = {},
  opts: {
    shipmentLandedCost?: number | null;
    shipmentLandedCostMills?: number | null;
    shipmentLandedCostError?: Error;
    inboundShipmentId?: number | null;
    unitsPerVariant?: number;
    approvedInvoiceCostReconciler?: { reconcilePurchaseOrderLine: ReturnType<typeof vi.fn> };
  } = {},
) {
  const updatedAt = new Date("2026-07-20T12:00:00.000Z");
  const versionedLines = lines.map((line) => ({ expectedQty: line.receivedQty, damagedQty: 0,
    productId: 1, unitsPerVariantSnapshot: opts.unitsPerVariant ?? 1, ...line, updatedAt }));
  const updateReceivingLineCalls: Array<{ id: number; updates: any }> = [];
  const receiveInventoryCalls: Array<any> = [];
  const order = { id: 1, status: "open", vendorId: null, warehouseId: 1, purchaseOrderId: lines.some((line) => line.purchaseOrderLineId) ? 123 : null,
    inboundShipmentId: opts.inboundShipmentId ?? null, updatedAt };
  const costRequests: Array<{ id: number; purchase_order_line_id: number }> = [];
  const costAttempts: Array<{ requestId: number; state: string; result: any }> = [];
  const events: string[] = [];


  const storage = {
    getReceivingOrderById: vi.fn(async () => ({ ...order })),
    getReceivingLines: vi.fn().mockResolvedValue(versionedLines),
    updateReceivingOrder: vi.fn(async (_id: number, patch: any) => { Object.assign(order, patch); return { ...order }; }),
    updateReceivingLine: vi.fn((id: number, updates: any) => {
      updateReceivingLineCalls.push({ id, updates });
      Object.assign(versionedLines.find((line) => line.id === id)!, updates);
      return Promise.resolve({});
    }),
    getProductVariantBySku: vi.fn(),
    getProductVariantById: vi.fn().mockResolvedValue({ id: 11, hierarchyLevel: 1, unitsPerVariant: 1, productId: 1 }),
    getProductVariantsByProductId: vi.fn().mockResolvedValue([]),
    getPurchaseOrderLineById: vi.fn((id: number) =>
      Promise.resolve(versionedLines.some((line) => line.purchaseOrderLineId === id) ? { id, productId: 1, purchaseOrderId: 123, ...poLines[id] } : null),
    ),
  } as any;

  // The close runs SELECT units_per_variant via tx.execute when scaling cost to the
  // lot's variant unit; return a row so the per-unit × pack-size math has a value.
  const upvRows = { rows: [{ id: 11, product_id: 1, units_per_variant: opts.unitsPerVariant ?? 1, is_active: true }] };
  const execute = async (query: any) => {
    const rendered = new PgDialect().sqlToQuery(query);
    if (rendered.sql.includes("WITH purchase_lines AS MATERIALIZED")) return { rows: [{ observations: [], acceptances: [], unidentifiedAcceptances: [] }] };
    if (rendered.sql.includes("WITH receipt_rows AS MATERIALIZED")) return { rows: [{
      receivingLines: [], postedReceipts: [], reversals: [], custodyObservations: [], custodyAcceptances: [],
    }] };
    if (rendered.sql.includes("procurement.receiving_custody_fence")) return { rows: [{ singleton: true }] };
    if (rendered.sql.includes("procurement.receiving_quarantine_")) return { rows: [] };
    if (rendered.sql.includes("FROM warehouse.warehouses")) return { rows: [{ isActive: 1 }] };
    if (rendered.sql.includes("FROM warehouse.warehouse_locations")) return { rows: [{ id: 22, warehouseId: 1, isActive: 1 }] };
    if (rendered.sql.includes('physical_status AS "physicalStatus" FROM procurement.purchase_orders')) return { rows: [{ status: "sent", physicalStatus: "sent" }] };
    if (rendered.sql.includes('purchase_order_id AS "purchaseOrderId"') && rendered.sql.includes("FROM procurement.purchase_order_lines")) {
      return { rows: versionedLines.filter((line) => line.purchaseOrderLineId).map((line) => ({ id: line.purchaseOrderLineId,
        purchaseOrderId: 123, productId: 1, lineType: "product", status: "open", orderQty: 10000, receivedQty: 0, cancelledQty: 0 })) };
    }
    if (rendered.sql.includes("FROM procurement.inbound_shipments")) return { rows: [{ status: "delivered" }] };
    if (rendered.sql.includes("FROM procurement.inbound_shipment_lines")) {
      if (!opts.inboundShipmentId) return { rows: [] };
      return { rows: versionedLines.filter((line) => line.purchaseOrderLineId).map((line) => ({ id: line.id + 1000,
        inboundShipmentId: opts.inboundShipmentId, purchaseOrderId: 123, ownerId: 123, status: "delivered", purchaseOrderLineId: line.purchaseOrderLineId,
        inbound_shipment_id: opts.inboundShipmentId, purchase_order_id: 123, purchase_order_line_id: line.purchaseOrderLineId,
        qtyShipped: 10000, qty_shipped: 10000 })) };
    }
    if (rendered.sql.includes("INSERT INTO procurement.receipt_cost_requests")) {
      const lineId = Number(rendered.params[1]);
      if (!costRequests.some((request) => request.purchase_order_line_id === lineId)) costRequests.push({ id: costRequests.length + 1, purchase_order_line_id: lineId });
      events.push("cost-request");
      return { rows: [] };
    }
    if (rendered.sql.includes("FROM procurement.receipt_cost_requests")) return { rows: [...costRequests] };
    if (rendered.sql.includes("FROM procurement.receipt_cost_attempts")) return { rows: costAttempts.filter((attempt) => attempt.requestId === Number(rendered.params[0])).slice(-1) };
    if (rendered.sql.includes("INSERT INTO procurement.receipt_cost_attempts")) {
      costAttempts.push({ requestId: Number(rendered.params[0]), state: String(rendered.params[1]), result: JSON.parse(String(rendered.params[2])) });
      return { rows: [] };
    }
    return upvRows;
  };
  const transactions: any[] = [];
  const transactionClient = { execute: vi.fn(execute) };
  const db = {
    transaction: vi.fn(async (fn: any) => {
      const tx = transactions.length === 0 ? transactionClient : { execute: vi.fn(execute) };
      transactions.push(tx);
      try { const result = await fn(tx); events.push("commit"); return result; }
      catch (error) { events.push("rollback"); throw error; }
    }),
    execute: vi.fn(execute),
  } as any;

  const inventoryCore = {
    receiveInventory: vi.fn((params: any) => {
      receiveInventoryCalls.push(params);
      return Promise.resolve();
    }),
  } as any;

  const channelSync = {
    queueSyncAfterInventoryChange: vi.fn().mockResolvedValue(undefined),
  } as any;

  const shipmentTracking =
    opts.shipmentLandedCost !== undefined ||
    opts.shipmentLandedCostMills !== undefined ||
    opts.shipmentLandedCostError
      ? {
          getLandedCostForPoLine: vi.fn(() =>
            opts.shipmentLandedCostError
              ? Promise.reject(opts.shipmentLandedCostError)
              : Promise.resolve(opts.shipmentLandedCost ?? null),
          ),
          ...(opts.shipmentLandedCostMills !== undefined
            ? {
                getLandedCostMillsForPoLine: vi.fn(() =>
                  Promise.resolve(opts.shipmentLandedCostMills ?? null),
                ),
              }
            : {}),
        }
      : null;

  const svc = new ReceivingService(
    db,
    inventoryCore,
    channelSync,
    storage,
    { onReceivingOrderClosedInTransaction: vi.fn(async (_id: number, receivedLines: any[]) => ({
      appliedLines: receivedLines.length, existingReceiptLines: 0, skippedLines: 0, issues: [],
    })) } as any,
    shipmentTracking as any,
    null,
    opts.approvedInvoiceCostReconciler as any,
  );
  return { svc, updateReceivingLineCalls, receiveInventoryCalls, storage, transactionClient, transactions, order, costRequests, costAttempts, events };
}

describe("ReceivingService.close — stamps unit_cost + unit_cost_mills", () => {
  it("stamps mills from linked PO line (375 mills → 4 cents, 375 mills)", async () => {
    const { svc, updateReceivingLineCalls, receiveInventoryCalls } = buildService(
      [
        {
          id: 501,
          receivedQty: 100,
          productVariantId: 11,
          putawayLocationId: 22,
          purchaseOrderLineId: 42,
          // No cost on the receiving line — pull from PO.
        },
      ],
      { 42: { unitCostMills: 375 } },
    );

    await svc.close(1, "u1");

    // inventoryCore saw the cents mirror (millsToCents(375) = 4).
    expect(receiveInventoryCalls[0].unitCostCents).toBe(4);

    // The receiving_line row was updated with BOTH mirrors.
    const putaway = updateReceivingLineCalls.find((c) => c.id === 501 && c.updates.putawayComplete === 1);
    expect(putaway).toBeTruthy();
    expect(putaway!.updates.unitCost).toBe(4);
    expect(putaway!.updates.unitCostMills).toBe(375);
  });

  it("replays approved invoice cost in a separate transaction after stock and its cost request commit", async () => {
    const reconcilePurchaseOrderLine = vi.fn().mockResolvedValue({ state: "invoice_actual", costApplications: [{ status: "applied", issues: [] }] });
    const { svc, transactionClient, transactions, events } = buildService(
      [{
        id: 500,
        receivedQty: 100,
        productVariantId: 11,
        putawayLocationId: 22,
        purchaseOrderLineId: 42,
      }],
      { 42: { unitCostMills: 375 } },
      { approvedInvoiceCostReconciler: { reconcilePurchaseOrderLine } },
    );

    await svc.close(1, "u1");

    expect(reconcilePurchaseOrderLine).toHaveBeenCalledOnce();
    expect(reconcilePurchaseOrderLine).toHaveBeenCalledWith(42, transactions[1], "u1");
    expect(transactions[1]).not.toBe(transactionClient);
    expect(events.indexOf("cost-request")).toBeLessThan(events.indexOf("commit"));
  });

  it("commits stock and its pending cost request when AP fails, then retries without receiving twice", async () => {
    const reconcilePurchaseOrderLine = vi.fn().mockRejectedValue(new Error("COGS replay failed"));
    const { svc, storage, order, costRequests, receiveInventoryCalls } = buildService(
      [{
        id: 500,
        receivedQty: 100,
        productVariantId: 11,
        putawayLocationId: 22,
        purchaseOrderLineId: 42,
      }],
      { 42: { unitCostMills: 375 } },
      { approvedInvoiceCostReconciler: { reconcilePurchaseOrderLine } },
    );

    await expect(svc.close(1, "u1")).resolves.toMatchObject({ costReconciliation: { state: "retry_required" } });
    expect(order.status).toBe("closed");
    expect(storage.updateReceivingOrder).toHaveBeenCalledOnce();
    expect(costRequests).toEqual([{ id: 1, purchase_order_line_id: 42 }]);
    expect(receiveInventoryCalls).toHaveLength(1);
    reconcilePurchaseOrderLine.mockResolvedValue({ costApplications: [{ status: "applied", issues: [] }] });
    await expect(svc.retryCosts(1, "u1")).resolves.toMatchObject({ state: "applied" });
    await expect(svc.retryCosts(1, "u1")).resolves.toMatchObject({ state: "applied" });
    // Explicit retries recheck current sources, including after an older success.
    // The cost owner deduplicates financial applications; stock is never received again.
    expect(reconcilePurchaseOrderLine).toHaveBeenCalledTimes(3);
    expect(receiveInventoryCalls).toHaveLength(1);
  });

  it("manual override on receiving line round-trips (mills authoritative)", async () => {
    const { svc, updateReceivingLineCalls } = buildService(
      [
        {
          id: 502,
          receivedQty: 50,
          productVariantId: 11,
          putawayLocationId: 22,
          purchaseOrderLineId: 42, // linked, but receiving-line override wins
          unitCostMills: 12345, // $1.2345 — a damaged-unit markdown, say
        },
      ],
      { 42: { unitCostMills: 20000 } }, // PO says $2.0000 — ignored
    );

    await svc.close(1, "u1");

    const putaway = updateReceivingLineCalls.find((c) => c.id === 502 && c.updates.putawayComplete === 1);
    expect(putaway).toBeTruthy();
    // millsToCents(12345) = round_half_up(12345/100) = 123
    expect(putaway!.updates.unitCost).toBe(123);
    expect(putaway!.updates.unitCostMills).toBe(12345);
  });

  it("cents-only manual override derives mills exactly (no rounding loss)", async () => {
    const { svc, updateReceivingLineCalls } = buildService([
      {
        id: 503,
        receivedQty: 10,
        productVariantId: 11,
        putawayLocationId: 22,
        unitCost: 1299, // legacy caller / CSV pre-0562
      },
    ]);

    await svc.close(1, "u1");

    const putaway = updateReceivingLineCalls.find((c) => c.id === 503 && c.updates.putawayComplete === 1);
    expect(putaway).toBeTruthy();
    expect(putaway!.updates.unitCost).toBe(1299);
    // 1299 cents × 100 = 129900 mills (exact, no rounding).
    expect(putaway!.updates.unitCostMills).toBe(129900);
  });

  it("leaves unit_cost/unit_cost_mills untouched when no cost source exists", async () => {
    const { svc, updateReceivingLineCalls } = buildService([
      {
        id: 504,
        receivedQty: 5,
        productVariantId: 11,
        putawayLocationId: 22,
        // No cost anywhere.
      },
    ]);

    await svc.close(1, "u1");

    const putaway = updateReceivingLineCalls.find((c) => c.id === 504 && c.updates.putawayComplete === 1);
    expect(putaway).toBeTruthy();
    // Only the status fields were written; cost fields are absent so we
    // don't clobber an already-null column.
    expect(putaway!.updates).toEqual({ putawayComplete: 1, status: "complete" });
    expect("unitCost" in putaway!.updates).toBe(false);
    expect("unitCostMills" in putaway!.updates).toBe(false);
  });

  it("keeps an unproven legacy number provisional instead of treating a shipment total as product cost", async () => {
    const { svc, updateReceivingLineCalls, receiveInventoryCalls } = buildService(
      [
        {
          id: 505,
          receivedQty: 3,
          productVariantId: 11,
          putawayLocationId: 22,
          purchaseOrderLineId: 42,
        },
      ],
      { 42: { unitCostMills: 10000 } }, // $1.0000 on PO
      { shipmentLandedCost: 250, inboundShipmentId: 77 }, // landed $2.50 after freight allocation
    );

    await svc.close(1, "u1");

    // Without explicit source lineage, the shipment total cannot replace product cost.
    expect(receiveInventoryCalls[0].unitCostCents).toBe(100);
    expect(receiveInventoryCalls[0].inboundShipmentId).toBe(77);
    expect(receiveInventoryCalls[0].costProvisional).toBe(1);
    const putaway = updateReceivingLineCalls.find((c) => c.id === 505 && c.updates.putawayComplete === 1);
    expect(putaway!.updates.unitCost).toBe(100);
    expect(putaway!.updates.unitCostMills).toBe(10000);
  });

  it("does not infer component authority from a higher-precision shipment total", async () => {
    const { svc, updateReceivingLineCalls, receiveInventoryCalls } = buildService(
      [
        {
          id: 509,
          receivedQty: 3,
          productVariantId: 11,
          putawayLocationId: 22,
          purchaseOrderLineId: 42,
        },
      ],
      { 42: { unitCostMills: 10000 } },
      {
        shipmentLandedCost: 250,
        shipmentLandedCostMills: 24995,
        inboundShipmentId: 77,
      },
    );

    await svc.close(1, "u1");

    expect(receiveInventoryCalls[0].unitCostCents).toBe(100);
    expect(receiveInventoryCalls[0].unitCostMills).toBe(10000);
    expect(receiveInventoryCalls[0].inboundShipmentId).toBe(77);
    expect(receiveInventoryCalls[0].costProvisional).toBe(1);
    const putaway = updateReceivingLineCalls.find((c) => c.id === 509 && c.updates.putawayComplete === 1);
    expect(putaway!.updates.unitCost).toBe(100);
    expect(putaway!.updates.unitCostMills).toBe(10000);
  });

  it("marks shipment-linked receipt provisional when landed cost is not finalized", async () => {
    const { svc, updateReceivingLineCalls, receiveInventoryCalls } = buildService(
      [
        {
          id: 507,
          receivedQty: 3,
          productVariantId: 11,
          putawayLocationId: 22,
          purchaseOrderLineId: 42,
        },
      ],
      { 42: { unitCostMills: 10000 } },
      { shipmentLandedCost: null, inboundShipmentId: 77 },
    );

    await svc.close(1, "u1");

    expect(receiveInventoryCalls[0].unitCostCents).toBe(100);
    expect(receiveInventoryCalls[0].inboundShipmentId).toBe(77);
    expect(receiveInventoryCalls[0].costProvisional).toBe(1);
    const putaway = updateReceivingLineCalls.find((c) => c.id === 507 && c.updates.putawayComplete === 1);
    expect(putaway!.updates.unitCost).toBe(100);
    expect(putaway!.updates.unitCostMills).toBe(10000);
  });

  it("marks shipment-linked receipt provisional when landed cost lookup fails", async () => {
    const { svc, updateReceivingLineCalls, receiveInventoryCalls } = buildService(
      [
        {
          id: 508,
          receivedQty: 3,
          productVariantId: 11,
          putawayLocationId: 22,
          purchaseOrderLineId: 42,
        },
      ],
      { 42: { unitCostMills: 10000 } },
      { shipmentLandedCostError: new Error("landed cost unavailable"), inboundShipmentId: 77 },
    );

    await svc.close(1, "u1");

    expect(receiveInventoryCalls[0].unitCostCents).toBe(100);
    expect(receiveInventoryCalls[0].inboundShipmentId).toBe(77);
    expect(receiveInventoryCalls[0].costProvisional).toBe(1);
    const putaway = updateReceivingLineCalls.find((c) => c.id === 508 && c.updates.putawayComplete === 1);
    expect(putaway!.updates.unitCost).toBe(100);
    expect(putaway!.updates.unitCostMills).toBe(10000);
  });

  it("regression: service still writes canonical half-up rounding for 350 mills", async () => {
    // 350 mills = $0.0350 — exactly 3.5 cents, half-up → 4 cents.
    const { svc, updateReceivingLineCalls } = buildService(
      [
        {
          id: 506,
          receivedQty: 1,
          productVariantId: 11,
          putawayLocationId: 22,
          purchaseOrderLineId: 42,
        },
      ],
      { 42: { unitCostMills: 350 } },
    );

    await svc.close(1, "u1");
    const putaway = updateReceivingLineCalls.find((c) => c.id === 506 && c.updates.putawayComplete === 1);
    expect(putaway!.updates.unitCost).toBe(4);
    expect(putaway!.updates.unitCostMills).toBe(350);
  });

  it("posts the exact component owner result for explicitly linked receipt evidence", async () => {
    vi.mocked(resolveReceiptCostEvidence).mockResolvedValueOnce({ unitCostMills: 393333,
      productUnitCostMills: 6667, packagingCostMills: 60000, landedCostMills: 0,
      costProvisional: 1, revisions: [{ id: 1 }] } as any);
    // PO line: 150 pieces, $100 product + $18 packaging = $118.00 all-in.
    // Received as 3 Cases-of-50 (units_per_variant = 50). Per-case cost must come
    // straight from the line totals, NOT from the rounded per-piece mills (7867),
    // so 3 cases value to exactly $118.00 once valuation reads mills.
    const { svc, receiveInventoryCalls } = buildService(
      [
        {
          id: 601,
          costSourceKind: "purchase_order_line",
          receivedQty: 3,
          productVariantId: 11,
          putawayLocationId: 22,
          purchaseOrderLineId: 42,
          unitCostMills: 7867, // PO line's per-piece blend (round(11800*100/150))
        },
      ],
      {
        42: {
          unitCostMills: 7867,
          orderQty: 150,
          totalProductCostCents: 10000,
          packagingCostCents: 1800,
          lineType: "product",
        },
      },
      { unitsPerVariant: 50 },
    );

    await svc.close(1, "u1");
    const call = receiveInventoryCalls[0];
    // per-case = round((10000+1800)*100*50/150) = round(393333.33) = 393333 mills.
    // 3 cases × 393333 = 1,179,999 mills → millsToCents = 11800 = exactly $118.00.
    expect(call.unitCostMills).toBe(393333);
    expect(resolveReceiptCostEvidence).toHaveBeenLastCalledWith(expect.any(Object), expect.objectContaining({
      receivingLineId: 601, purchaseOrderLineId: 42, purchaseOrderId: 123, unitsPerVariantSnapshot: 50,
    }), "u1", expect.any(Date));
    expect(call.packagingCostMills).toBe(60000); // round(1800*100*50/150)
    // Implied product (remainder) = 333333 mills; cents mirror per case = 3933.
    expect(call.unitCostCents).toBe(3933);
  });

  it("uses per-piece mills scaling (not the exact path) when the receiving cost overrides the PO line", async () => {
    // Receiving-line override ($1.2345) differs from the PO line blend, so we scale
    // the override per-unit mills by the pack size rather than decomposing PO totals.
    const { svc, receiveInventoryCalls } = buildService(
      [
        {
          id: 602,
          receivedQty: 2,
          productVariantId: 11,
          putawayLocationId: 22,
          purchaseOrderLineId: 42,
          unitCostMills: 12345,
        },
      ],
      { 42: { unitCostMills: 7867, orderQty: 150, totalProductCostCents: 10000, packagingCostCents: 1800, lineType: "product" } },
      { unitsPerVariant: 50 },
    );

    await svc.close(1, "u1");
    const call = receiveInventoryCalls[0];
    expect(call.unitCostMills).toBe(617250); // 12345 × 50, per-piece scaling
  });
});
