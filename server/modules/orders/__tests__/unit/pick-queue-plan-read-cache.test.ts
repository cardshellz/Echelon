import { afterEach, describe, expect, it, vi } from "vitest";
import { PickingUseCases } from "../../application/picking.use-cases";

// Regression (2026-11-29): planning a queue line resolves its variant, that
// variant's stock levels and the warehouse's locations, and the whole location
// table was reloaded for every line. Over Black Friday the queue grew ~5x
// (290 KB -> 1.4 MB per response) and GET /api/picking/queue took ~17s even
// after #2171. Within one read these lookups are now shared, so the read costs
// per distinct SKU instead of per line. Pick and claim commands still read fresh.

const LOCATIONS = [
  { id: 1, code: "A-01", warehouseId: 1, isPickable: 1, isActive: 1, cycleCountFreezeId: null, locationType: "pick" },
  { id: 2, code: "B-01", warehouseId: 1, isPickable: 1, isActive: 1, cycleCountFreezeId: null, locationType: "pick" },
];
const VARIANTS: Record<string, { id: number; locationId: number }> = {
  "SKU-A": { id: 100, locationId: 1 },
  "SKU-B": { id: 200, locationId: 2 },
};

function line(id: number, orderId: number, sku: string) {
  const bin = VARIANTS[sku].locationId === 1 ? "A-01" : "B-01";
  return {
    id, orderId, sku, name: sku, location: bin,
    productId: null, catalogProductId: null, inventoryTracking: null,
    quantity: 1, pickedQuantity: 0, fulfilledQuantity: 0,
    requiresShipping: 1, status: "pending", onHold: false,
  };
}

function order(id: number, lines: ReturnType<typeof line>[]) {
  return {
    id, orderNumber: `#${id}`, warehouseId: 1, warehouseStatus: "ready", onHold: 0,
    assignedPickerId: null, startedAt: null, combinedGroupId: null, items: lines,
  };
}

function makeService(orders: ReturnType<typeof order>[] = []) {
  const storage = {
    getPickQueueOrders: vi.fn(async () => orders),
    getScanDisplayBySkus: vi.fn(async () => new Map()),
    getAllWarehouseLocations: vi.fn(async () => LOCATIONS),
    getProductVariantBySku: vi.fn(async (sku: string) =>
      VARIANTS[sku] ? { id: VARIANTS[sku].id, sku, productId: VARIANTS[sku].id / 10, requiresShipping: true, trackInventory: true } : undefined),
    getProductVariantById: vi.fn(async () => undefined),
    getInventoryLevelsByProductVariantId: vi.fn(async (variantId: number) => {
      const sku = Object.keys(VARIANTS).find((key) => VARIANTS[key].id === variantId)!;
      return [{ productVariantId: variantId, warehouseLocationId: VARIANTS[sku].locationId, variantQty: 10 }];
    }),
    getOrderItemById: vi.fn(async (id: number) => orders.flatMap((o) => o.items).find((item) => item.id === id)),
    getOrderById: vi.fn(async (id: number) => orders.find((o) => o.id === id)),
  };
  const replenishment = {
    predictReplenAfterPick: vi.fn(async () => null),
    resolveDedicatedReplenBin: vi.fn(async () => ({ locationId: 9, locationCode: "BULK-01" })),
  };
  const service = new PickingUseCases({} as any, {} as any, replenishment as any, storage as any);
  return { service, storage, replenishment };
}

afterEach(() => vi.restoreAllMocks());

describe("pick queue plan read cache", () => {
  it("loads the location table once and each SKU's variant and stock once for a whole queue read", async () => {
    // 4 orders x 2 lines = 8 lines over 2 distinct SKUs.
    const orders = [1, 2, 3, 4].map((id) => order(id, [line(id * 10 + 1, id, "SKU-A"), line(id * 10 + 2, id, "SKU-B")]));
    const { service, storage } = makeService(orders);

    const queue = await service.getPickQueue();

    expect(storage.getAllWarehouseLocations).toHaveBeenCalledTimes(1);
    expect(storage.getProductVariantBySku).toHaveBeenCalledTimes(2);
    expect(storage.getInventoryLevelsByProductVariantId).toHaveBeenCalledTimes(2);
    // Every line is still planned to its own SKU's bin.
    const plans = queue.flatMap((o: any) => o.items.map((item: any) => [item.sku, item.sourcePlan]));
    expect(plans).toHaveLength(8);
    for (const [sku, plan] of plans) {
      expect(plan).toMatchObject({ status: "ready", productVariantId: VARIANTS[sku].id, warehouseLocationId: VARIANTS[sku].locationId });
    }

    // A new read starts fresh.
    await service.getPickQueue();
    expect(storage.getAllWarehouseLocations).toHaveBeenCalledTimes(2);
  });

  it("logs one timing line per read with the queue's size", async () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const orders = [1, 2].map((id) => order(id, [line(id * 10 + 1, id, "SKU-A")]));
    const { service } = makeService(orders);

    await service.getPickQueue();

    const entries = write.mock.calls
      .map((call) => { try { return JSON.parse(String(call[0])); } catch { return null; } })
      .filter((entry) => entry?.action === "orders.pick_queue_read");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      level: "info", orders: 2, lines: 2, pendingLines: 2, distinctVariants: 1, ordersByStatus: { ready: 2 },
    });
    for (const phase of ["loadOrders", "metadata", "plan", "replenPredictions", "assemble", "total"]) {
      expect(typeof entries[0].ms[phase]).toBe("number");
    }
  });

  it("keeps fresh reads for callers that do not pass a cache (claim, pick)", async () => {
    const { service, storage } = makeService();
    const lines = [line(1, 1, "SKU-A"), line(2, 1, "SKU-A")];

    await (service as any).planPickingItems(lines, 1);

    expect(storage.getAllWarehouseLocations).toHaveBeenCalledTimes(2);
    expect(storage.getProductVariantBySku).toHaveBeenCalledTimes(2);
  });

  it("shares the lookups across one replen-bin hint request", async () => {
    const orders = [order(1, [line(11, 1, "SKU-A"), line(12, 1, "SKU-A"), line(13, 1, "SKU-B")])];
    const { service, storage, replenishment } = makeService(orders);

    const { replenBins } = await service.getDedicatedReplenBins([11, 12, 13]);

    expect(storage.getAllWarehouseLocations).toHaveBeenCalledTimes(1);
    expect(storage.getProductVariantBySku).toHaveBeenCalledTimes(2);
    expect(replenishment.resolveDedicatedReplenBin).toHaveBeenCalledTimes(3);
    expect(Object.keys(replenBins).sort()).toEqual(["11", "12", "13"]);
  });

  it("fails a queue read on a lookup error as before, and the next read starts clean", async () => {
    const orders = [1, 2].map((id) => order(id, [line(id * 10 + 1, id, "SKU-A")]));
    const { service, storage } = makeService(orders);
    storage.getAllWarehouseLocations.mockRejectedValueOnce(new Error("connection reset"));

    await expect(service.getPickQueue()).rejects.toThrow("connection reset");

    const queue = await service.getPickQueue();
    const statuses = queue.flatMap((o: any) => o.items.map((item: any) => item.sourcePlan?.status));
    expect(statuses).toEqual(["ready", "ready"]);
  });

  it("does not keep a failed lookup, so the next line in a replen-bin request retries it", async () => {
    const orders = [order(1, [line(11, 1, "SKU-A"), line(12, 1, "SKU-A")])];
    const { service, storage } = makeService(orders);
    storage.getAllWarehouseLocations.mockRejectedValueOnce(new Error("connection reset"));
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const { replenBins } = await service.getDedicatedReplenBins([11, 12]);

    expect(storage.getAllWarehouseLocations).toHaveBeenCalledTimes(2);
    expect(Object.keys(replenBins)).toEqual(["12"]);
  });
});
