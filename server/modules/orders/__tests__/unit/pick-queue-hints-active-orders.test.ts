import { afterEach, describe, expect, it, vi } from "vitest";
import { PickingUseCases } from "../../application/picking.use-cases";

// Regression (2026-11-30): with #2173 deployed, the orders.pick_queue_read log
// showed planning at ~0.5s but replen predictions at 18-46s per queue read -
// over 90% of it - for ~770 lines across 243 orders, 241 of them idle. Replen
// hints are only rendered on the pick screen of the order being picked, so
// the queue now predicts only in_progress orders' lines, and a claim returns
// the claimed order's hints (the gun renders the claimed order from the
// claim response, which carried no hints at all before).

const LOCATION = { id: 1, code: "A-01", warehouseId: 1, isPickable: 1, isActive: 1, cycleCountFreezeId: null, locationType: "pick" };

function line(id: number, orderId: number, status = "pending") {
  return {
    id, orderId, sku: "SKU-A", name: "SKU-A", location: "A-01",
    productId: null, catalogProductId: null, inventoryTracking: null,
    quantity: 2, pickedQuantity: status === "completed" ? 2 : 0, fulfilledQuantity: 0,
    requiresShipping: 1, status, onHold: false,
  };
}

function order(id: number, warehouseStatus: string, lines: ReturnType<typeof line>[]) {
  return {
    id, orderNumber: `#${id}`, warehouseId: 1, warehouseStatus, onHold: 0,
    assignedPickerId: warehouseStatus === "in_progress" ? "picker-1" : null,
    startedAt: null, combinedGroupId: null, items: lines,
  };
}

const PREDICTION = {
  systemQty: 3, postPickQty: 1, triggerValue: 2, replenNeeded: true, replenMethod: "case_break",
  autoReplen: 1, stockout: false, executionMode: "inline",
  sourceLocationId: 9, sourceLocationCode: "BULK-01", sourceQty: 4, sourceVariantName: "Case of 20",
  qtySourceUnits: 1, qtyTargetUnits: 20,
  availableSources: [{ locationId: 9, locationCode: "BULK-01" }],
  existingTaskId: null, existingTaskStatus: null, existingTaskExecutionMode: null, existingTaskBlocksShipment: false,
};

function makeService(orders: ReturnType<typeof order>[] = []) {
  const storage = {
    getPickQueueOrders: vi.fn(async () => orders),
    getScanDisplayBySkus: vi.fn(async () => new Map()),
    getAllWarehouseLocations: vi.fn(async () => [LOCATION]),
    getProductVariantBySku: vi.fn(async (sku: string) => ({ id: 100, sku, productId: 10, requiresShipping: true, trackInventory: true })),
    getProductVariantById: vi.fn(async () => undefined),
    getInventoryLevelsByProductVariantId: vi.fn(async () => [{ productVariantId: 100, warehouseLocationId: 1, variantQty: 10 }]),
    // claimOrder
    getOrderById: vi.fn(async (id: number) => orders.find((o) => o.id === id)),
    claimOrder: vi.fn(async (id: number) => orders.find((o) => o.id === id)),
    getUser: vi.fn(async () => ({ id: "picker-1", username: "picker" })),
    createPickingLog: vi.fn(async () => ({})),
    getOrderItems: vi.fn(async (id: number) => orders.find((o) => o.id === id)?.items ?? []),
  };
  const replenishment = { predictReplenAfterPick: vi.fn(async () => PREDICTION) };
  const service = new PickingUseCases({} as any, {} as any, replenishment as any, storage as any);
  return { service, storage, replenishment };
}

afterEach(() => vi.restoreAllMocks());

describe("pick queue replen hints", () => {
  it("predicts only the lines of orders being picked", async () => {
    const orders = [
      order(1, "in_progress", [line(11, 1), line(12, 1)]),
      order(2, "ready", [line(21, 2), line(22, 2)]),
      order(3, "ready", [line(31, 3), line(32, 3)]),
    ];
    const { service, replenishment } = makeService(orders);

    const queue = await service.getPickQueue();

    expect(replenishment.predictReplenAfterPick).toHaveBeenCalledTimes(2);
    expect(replenishment.predictReplenAfterPick.mock.calls.map((call: any[]) => call[3]?.orderItemId).sort())
      .toEqual([11, 12]);
    const hints = Object.fromEntries(queue.flatMap((o: any) => o.items.map((item: any) => [item.id, item.replenPrediction ?? null])));
    expect(hints[11]).toMatchObject({ replenNeeded: true, sourceLocationCode: "BULK-01", qtyTargetUnits: 20 });
    expect(hints[12]).toMatchObject({ replenNeeded: true });
    for (const idle of [21, 22, 31, 32]) expect(hints[idle]).toBeNull();
  });

  it("does no replen work when nobody is picking", async () => {
    const { service, replenishment } = makeService([order(2, "ready", [line(21, 2)]), order(3, "ready", [line(31, 3)])]);
    await service.getPickQueue();
    expect(replenishment.predictReplenAfterPick).not.toHaveBeenCalled();
  });

  it("logs how many lines were predicted", async () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const { service } = makeService([order(1, "in_progress", [line(11, 1)]), order(2, "ready", [line(21, 2), line(22, 2)])]);

    await service.getPickQueue();

    const entry = write.mock.calls
      .map((call) => { try { return JSON.parse(String(call[0])); } catch { return null; } })
      .find((logged) => logged?.action === "orders.pick_queue_read");
    expect(entry).toMatchObject({ orders: 2, pendingLines: 3, predictedLines: 1 });
  });

  it("returns the claimed order's hints in the claim response, for pending lines only", async () => {
    const orders = [order(1, "in_progress", [line(11, 1), line(12, 1), line(13, 1, "completed")])];
    const { service, replenishment } = makeService(orders);

    const { items } = await service.claimOrder(1, "picker-1");

    expect(replenishment.predictReplenAfterPick).toHaveBeenCalledTimes(2);
    const byId = Object.fromEntries(items.map((item: any) => [item.id, item.replenPrediction ?? null]));
    expect(byId[11]).toMatchObject({ replenNeeded: true, sourceLocationCode: "BULK-01", availableSources: [{ locationCode: "BULK-01" }] });
    expect(byId[12]).toMatchObject({ replenNeeded: true });
    expect(byId[13]).toBeNull();
  });

  it("still returns the claim when a prediction fails", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const orders = [order(1, "in_progress", [line(11, 1)])];
    const { service, replenishment } = makeService(orders);
    replenishment.predictReplenAfterPick.mockRejectedValueOnce(new Error("connection reset"));

    const { order: claimed, items } = await service.claimOrder(1, "picker-1");

    expect(claimed).toMatchObject({ id: 1 });
    expect(items).toHaveLength(1);
    expect((items[0] as any).replenPrediction).toBeUndefined();
  });
});
