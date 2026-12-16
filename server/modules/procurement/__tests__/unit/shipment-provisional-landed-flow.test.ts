vi.mock("../../infrastructure/shipment-cost-exclusions.repository", () => ({
  readShipmentCostExclusions: vi.fn(async () => ({ taxByLine: new Map(), otherByLine: new Map() })),
}));
vi.mock("../../infrastructure/purchase-tax-costs.repository", () => ({
  readTaxedShipmentSupplierCosts: vi.fn(async () => new Map()),
}));
vi.mock("../../application/shipment-cost-application.service", () => ({
  recordShipmentCostRevisions: vi.fn(),
  applyShipmentCostRevisions: vi.fn(),
}));

import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  recordShipmentCostRevisions,
  applyShipmentCostRevisions,
} from "../../application/shipment-cost-application.service";
import {
  buildShipmentAllocationBasis,
  buildShipmentAllocationEvidence,
} from "../../domain/shipment-allocation-basis";
import { createShipmentTrackingService } from "../../application/shipment-tracking.service";

function makeHarness(options: {
  initialStatus?: string;
  hasClosedReceipts?: boolean;
  allocationMethodDefault?: string;
  costAllocationMethod?: string | null;
  totalVolumeCbm?: string | null;
}) {
  let currentShipment: any = {
    id: 98,
    shipmentNumber: "S260727001564",
    status: options.initialStatus ?? "customs_clearance",
    allocationMethodDefault: options.allocationMethodDefault ?? "by_value",
    deliveredDate: null,
    customsClearedDate: null,
    closedAt: null,
    closedBy: null,
  };

  let currentCost: any = {
    id: 31,
    inboundShipmentId: 98,
    costType: "freight",
    actualCents: 4000,
    estimatedCents: null,
    allocationMethod:
      options.costAllocationMethod === undefined ? null : options.costAllocationMethod,
    vendorInvoiceId: null,
    currency: "USD",
    exchangeRate: "1",
  };

  const line: any = {
    id: 11,
    inboundShipmentId: 98,
    productVariantId: 200,
    purchaseOrderId: 10,
    purchaseOrderLineId: 21,
    sku: "SHLZ-BNDR-TOP-9PCK-BLK-C10",
    qtyShipped: 100,
    cartonCount: 10,
    totalVolumeCbm: options.totalVolumeCbm ?? "0.000000",
    totalWeightKg: "0.000",
    chargeableWeightKg: "0.000",
    allocatedCostCents: 4000,
    landedUnitCostCents: 920,
  };

  const poLine = {
    id: 21,
    purchaseOrderId: 10,
    lineType: "product",
    orderQty: 100,
    totalProductCostCents: 88000,
    unitCostCents: 880,
    unitCostMills: 88000,
  };

  const valueBasis = buildShipmentAllocationBasis(
    [
      {
        lineId: 11,
        qtyShipped: 100,
        totalVolumeCbm: null,
        totalWeightKg: null,
        chargeableWeightKg: null,
        poLineId: 21,
        poOrderQty: 100,
        poTotalProductCostCents: 88000,
        poCurrency: "USD",
      },
    ],
    "by_value",
  );

  let savedAllocations: any[] =
    (options.allocationMethodDefault ?? "by_value") === "by_value"
      ? [
          {
            id: 1,
            shipmentCostId: 31,
            inboundShipmentLineId: 11,
            allocatedCents: 4000,
            sharePercent: "100.0000",
            basisEvidence: buildShipmentAllocationEvidence(valueBasis, 11),
          },
        ]
      : [];

  const statusHistory: any[] = [];
  const dialect = new PgDialect();

  const tx = {
    insert: vi.fn(() => ({ values: vi.fn().mockResolvedValue(undefined) })),
    execute: vi.fn(async (query: any) => {
      const sqlStr = dialect.sqlToQuery(query).sql;
      if (sqlStr.includes("procurement.valuation_approvals")) return { rows: [] };
      if (sqlStr.includes("FROM procurement.receiving_orders")) {
        return { rows: [{ hasReceipts: options.hasClosedReceipts !== false }] };
      }
      if (sqlStr.includes("FROM procurement.vendor_invoice_lines")) {
        return { rows: [{ hasReference: false }] };
      }
      if (sqlStr.includes("UPDATE inventory.inventory_lots")) {
        return { rows: [{ id: 501 }, { id: 502 }] };
      }
      if (sqlStr.includes("FROM procurement.purchase_order_lines")) {
        return { rows: [{ id: 21 }] };
      }
      return { rows: [{ id: 98 }] };
    }),
  };

  const db = {
    execute: tx.execute,
    transaction: vi.fn(async (cb: (t: typeof tx) => Promise<any>) => cb(tx)),
  };

  const storage: any = {
    getInboundShipmentById: vi.fn(async () => ({ ...currentShipment })),
    updateInboundShipment: vi.fn(async (_id: number, updates: any) => {
      currentShipment = { ...currentShipment, ...updates };
      return { ...currentShipment };
    }),
    getInboundShipmentLines: vi.fn(async () => [{ ...line }]),
    updateInboundShipmentLine: vi.fn(async (_id: number, updates: any) => {
      Object.assign(line, updates);
      return { ...line };
    }),
    getInboundFreightCosts: vi.fn(async () => [{ ...currentCost }]),
    getInboundFreightCostById: vi.fn(async () => ({ ...currentCost })),
    updateInboundFreightCost: vi.fn(async (_id: number, updates: any) => {
      currentCost = { ...currentCost, ...updates };
      return { ...currentCost };
    }),
    getInboundFreightCostAllocations: vi.fn(async () => [...savedAllocations]),
    getAllocationsForLine: vi.fn(async () => [...savedAllocations]),
    deleteAllocationsForShipment: vi.fn(async () => {
      savedAllocations = [];
    }),
    bulkCreateInboundFreightCostAllocations: vi.fn(async (rows: any[]) => {
      savedAllocations = rows.map((r, i) => ({ id: i + 1, ...r }));
      return savedAllocations;
    }),
    getPurchaseOrderLineById: vi.fn(async () => poLine),
    getPurchaseOrderById: vi.fn(async () => ({ id: 10, currency: "USD" })),
    getLandedCostSnapshots: vi.fn(async () => []),
    deleteLandedCostSnapshotsForShipment: vi.fn(async () => undefined),
    bulkCreateLandedCostSnapshots: vi.fn(async (snaps: any[]) => snaps),
    createLandedCostAdjustment: vi.fn(async () => ({})),
    createInboundShipmentStatusHistory: vi.fn(async (entry: any) => {
      statusHistory.push(entry);
      return entry;
    }),
  };

  const service = createShipmentTrackingService(
    db as any,
    storage,
    undefined,
    () => new Date("2026-12-03T15:00:00.000Z"),
  );

  return {
    service,
    storage,
    tx,
    statusHistory,
    getShipmentState: () => currentShipment,
    getCostState: () => currentCost,
  };
}

describe("2-Stage Provisional -> Final Shipment Landed Cost Flow", () => {
  beforeEach(() => {
    vi.mocked(recordShipmentCostRevisions).mockReset().mockResolvedValue({
      revisions: [],
      issues: [],
    } as any);
    vi.mocked(applyShipmentCostRevisions).mockReset().mockResolvedValue({
      updated: 2,
      total: 2,
      status: "applied",
      skipped: [],
      costApplications: [],
    });
  });

  it("auto-transitions a received customs_clearance shipment to costing and pushes provisional landed cost when advanceToCosting is set", async () => {
    const h = makeHarness({
      initialStatus: "customs_clearance",
      hasClosedReceipts: true,
      allocationMethodDefault: "by_value",
    });

    const res = await h.service.syncReceivedShipmentLandedCosts(98, "user-dock", {
      advanceToCosting: true,
    });

    expect(res).toMatchObject({
      synced: true,
      hasClosedReceipts: true,
      status: "costing",
      effectiveCostCents: 4000,
      blockerCount: 0,
      lotsUpdated: 2,
    });
    expect(h.getShipmentState().status).toBe("costing");
    expect(h.statusHistory).toEqual([
      expect.objectContaining({
        fromStatus: "customs_clearance",
        toStatus: "costing",
      }),
    ]);
    expect(h.storage.bulkCreateLandedCostSnapshots).toHaveBeenCalledTimes(1);
    expect(applyShipmentCostRevisions).toHaveBeenCalledTimes(1);
  });

  it("preserves delivered status on passive sync until startCosting or explicit provisional apply runs", async () => {
    const h = makeHarness({
      initialStatus: "delivered",
      hasClosedReceipts: true,
      allocationMethodDefault: "by_value",
    });

    const passive = await h.service.syncReceivedShipmentLandedCosts(98, "user-dock");
    expect(passive.synced).toBe(false);
    expect(passive.status).toBe("delivered");
    expect(applyShipmentCostRevisions).not.toHaveBeenCalled();

    await h.service.startCosting(98, "user-purchasing");
    expect(h.getShipmentState().status).toBe("costing");
    expect(applyShipmentCostRevisions).toHaveBeenCalledTimes(1);
  });

  it("moves a received ocean shipment to costing without throwing when CBM dimensions are missing, then unblocks via 1-click switchAllocationMethod", async () => {
    const h = makeHarness({
      initialStatus: "delivered",
      hasClosedReceipts: true,
      allocationMethodDefault: "by_volume",
      costAllocationMethod: "by_volume",
      totalVolumeCbm: "0.000000",
    });

    const blocked = await h.service.syncReceivedShipmentLandedCosts(98, "user-dock", {
      advanceToCosting: true,
    });
    expect(blocked.synced).toBe(false);
    expect(blocked.status).toBe("costing");
    expect(blocked.blockerCount).toBe(1);
    expect(applyShipmentCostRevisions).not.toHaveBeenCalled();

    const switched = await h.service.switchAllocationMethod(98, "by_value", "user-purchasing");
    expect(switched.allocationMethod).toBe("by_value");
    expect(h.getCostState().allocationMethod).toBeNull();
    expect(switched.costSync).toMatchObject({
      synced: true,
      status: "costing",
      blockerCount: 0,
      lotsUpdated: 2,
    });
    expect(applyShipmentCostRevisions).toHaveBeenCalledTimes(1);
  });

  it("closes a received shipment without clearing provisional flags before valuation approval", async () => {
    const h = makeHarness({
      initialStatus: "delivered",
      hasClosedReceipts: true,
      allocationMethodDefault: "by_value",
    });

    const closed = await h.service.completeCostingAndClose(98, "approver-1");
    expect(closed.status).toBe("closed");
    expect(closed.finalizedLotFlagsCleared).toBe(0);
    expect(h.statusHistory.map((e) => e.toStatus)).toEqual(["costing", "closed"]);
    expect(applyShipmentCostRevisions).toHaveBeenCalledTimes(1);
  });
});
