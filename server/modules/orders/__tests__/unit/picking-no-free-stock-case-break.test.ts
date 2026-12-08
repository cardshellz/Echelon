import { describe, expect, it, vi } from "vitest";

import type { InventoryAvailabilityRuntimeClaimContext } from "../../../inventory-planning/application/inventory-availability-runtime-claim.service";
import { PickingUseCases } from "../../application/picking.use-cases";

// #66505 (2026-12-08): C-10 held 60 packs, every one reserved by other orders,
// and the line's pooled case break had been released. On-hand (60) covered the
// pick (5), so the pre-pick replenishment never ran and the picker got
// "0 free at C-10 ... Count or receive" while 52 cases sat in reserve. A pick
// refused for no FREE stock now breaks a case inline and records the same pick.

function codedError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

const beforeItem = {
  id: 330730, orderId: 212255, sku: "EG-SLV-THK-P50", name: "Thick sleeves", quantity: 6, pickedQuantity: 1,
  fulfilledQuantity: 0, requiresShipping: 1, location: "C-10", status: "in_progress", shortReason: null, onHold: 0,
} as any;

const completedReplen = { task: { id: 9001, status: "completed" }, moved: 5000 };

function harness(options: {
  pickClaimLine: ReturnType<typeof vi.fn>;
  guidance?: Record<string, unknown> | null;
  createAndExecuteReplen?: ReturnType<typeof vi.fn>;
  fulfilledQuantity?: number;
}) {
  const context: InventoryAvailabilityRuntimeClaimContext = {
    authority: "canonical", authorityRevision: "2", activationRunId: "8", legacy: {} as any,
    canonical: { pickClaimLine: options.pickClaimLine } as any,
    getLatestClaim: vi.fn(async () => ({ claimId: "3120", revision: 1, status: "active" as const, plan: {} as any })),
    getClaimLinePickMovementCursor: vi.fn(async (claimId: string) => `cursor-${claimId}`),
    getVariantMetadata: vi.fn(async () => new Map()),
    getOrderIdByShopifyOrderId: vi.fn(async () => null),
  };
  const storage = {
    getProductVariantBySku: vi.fn(async () => ({ id: 76, sku: beforeItem.sku, requiresShipping: true, trackInventory: true })),
    getInventoryLevelsByProductVariantId: vi.fn(async () => [{ warehouseLocationId: 1165, variantQty: 60, reservedQty: 60 }]),
    getAllWarehouseLocations: vi.fn(async () => [{ id: 1165, code: "C-10", warehouseId: 1,
      isPickable: 1, isActive: 1, cycleCountFreezeId: null, locationType: "pick" }]),
    getOrderItemById: vi.fn(async () => ({ ...beforeItem, pickedQuantity: 6, status: "completed" })),
    getOrderById: vi.fn(async () => ({ id: 212255, orderNumber: "#66505" })),
  };
  const checkReplenNeeded = vi.fn(async () => (options.guidance === undefined
    ? { needed: true, stockout: false, executionMode: "inline", sourceLocationCode: "G-04-A", replenMethod: "case_break" }
    : options.guidance));
  const createAndExecuteReplen = options.createAndExecuteReplen ?? vi.fn(async () => completedReplen);
  const service = new PickingUseCases(
    {} as any,
    { getLevel: vi.fn(async () => ({ variantQty: 60, reservedQty: 60 })) } as any,
    { checkReplenNeeded, createAndExecuteReplen } as any,
    storage as any,
  );
  const pick = () => (service as any).applyCanonicalPickProgress(context, {
    itemId: beforeItem.id,
    beforeItem: { ...beforeItem, fulfilledQuantity: options.fulfilledQuantity ?? 0 },
    status: "completed", effectivePickedQuantity: 6, warehouseId: 1, warehouseLocationId: 1165,
    userId: "picker", pickMethod: "scan",
  });
  return { pick, checkReplenNeeded, createAndExecuteReplen };
}

const strategies = (pickClaimLine: ReturnType<typeof vi.fn>) =>
  pickClaimLine.mock.calls.map((call) => call[0].locationStrategy);

describe("a pick from a bin whose stock is all reserved by other orders", () => {
  it("breaks a case for the missing free units, then records the same pick", async () => {
    const pickClaimLine = vi.fn()
      .mockRejectedValueOnce(codedError("CLAIM_PICK_LOCATION_SHORTFALL"))
      .mockRejectedValueOnce(codedError("CLAIM_PICK_TARGET_STOCK_SHORTFALL"))
      .mockResolvedValueOnce({ outcome: "picked", warehouseLocationIds: [1165] });
    const { pick, checkReplenNeeded, createAndExecuteReplen } = harness({ pickClaimLine });

    await expect(pick()).resolves.toMatchObject({
      item: { pickedQuantity: 6 },
      deductResult: { success: true, prePickReplen: completedReplen },
    });

    // 5 still to pick, 0 free in the bin.
    expect(checkReplenNeeded).toHaveBeenCalledWith(76, 1165, { forceWhenAtOrBelowZero: true, minDestinationQty: 5 });
    expect(createAndExecuteReplen).toHaveBeenCalledOnce();
    expect(createAndExecuteReplen).toHaveBeenCalledWith(76, 1165, "picker", expect.objectContaining({
      orderId: 212255, orderItemId: 330730, orderNumber: "#66505", minDestinationQty: 5,
      triggeredBy: "pick_shortage_case_break",
    }));
    expect(strategies(pickClaimLine)).toEqual(["strict", "reconcile_recorded_stock", "strict"]);
  });

  it("falls back to a recorded-stock pick when the retried strict pick still lacks a reservation", async () => {
    const pickClaimLine = vi.fn()
      .mockRejectedValueOnce(codedError("CLAIM_PICK_LOCATION_SHORTFALL"))
      .mockRejectedValueOnce(codedError("CLAIM_PICK_TARGET_STOCK_SHORTFALL"))
      .mockRejectedValueOnce(codedError("CLAIM_PICK_LOCATION_SHORTFALL"))
      .mockResolvedValueOnce({ outcome: "picked", warehouseLocationIds: [1165] });
    const { pick } = harness({ pickClaimLine });

    await expect(pick()).resolves.toMatchObject({ deductResult: { success: true } });
    expect(strategies(pickClaimLine)).toEqual(
      ["strict", "reconcile_recorded_stock", "strict", "reconcile_recorded_stock"]);
  });

  it.each([
    ["there is no case to break", { needed: true, stockout: true, executionMode: "inline", sourceLocationCode: null }],
    ["the break is queued warehouse work", { needed: true, stockout: false, executionMode: "queue", sourceLocationCode: "G-04-A" }],
    ["replenishment is not needed", { needed: false, stockout: false, executionMode: "inline", sourceLocationCode: null }],
  ])("keeps the shortfall error and breaks nothing when %s", async (_name, guidance) => {
    const shortfall = codedError("CLAIM_PICK_TARGET_STOCK_SHORTFALL");
    const pickClaimLine = vi.fn()
      .mockRejectedValueOnce(codedError("CLAIM_PICK_LOCATION_SHORTFALL"))
      .mockRejectedValueOnce(shortfall);
    const { pick, createAndExecuteReplen } = harness({ pickClaimLine, guidance });

    await expect(pick()).rejects.toBe(shortfall);
    expect(createAndExecuteReplen).not.toHaveBeenCalled();
    expect(pickClaimLine).toHaveBeenCalledTimes(2);
  });

  it("keeps the shortfall error when the case break does not complete", async () => {
    const shortfall = codedError("CLAIM_PICK_TARGET_STOCK_SHORTFALL");
    const pickClaimLine = vi.fn()
      .mockRejectedValueOnce(codedError("CLAIM_PICK_LOCATION_SHORTFALL"))
      .mockRejectedValueOnce(shortfall);
    const createAndExecuteReplen = vi.fn(async () => ({ task: { id: 9002, status: "blocked" }, moved: 0 }));
    const { pick } = harness({ pickClaimLine, createAndExecuteReplen });

    await expect(pick()).rejects.toBe(shortfall);
    expect(pickClaimLine).toHaveBeenCalledTimes(2);
  });

  it("keeps the shortfall error when the case break throws", async () => {
    const shortfall = codedError("CLAIM_PICK_TARGET_STOCK_SHORTFALL");
    const pickClaimLine = vi.fn()
      .mockRejectedValueOnce(codedError("CLAIM_PICK_LOCATION_SHORTFALL"))
      .mockRejectedValueOnce(shortfall);
    const createAndExecuteReplen = vi.fn(async () => { throw new Error("source lot cost evidence missing"); });
    const { pick } = harness({ pickClaimLine, createAndExecuteReplen });

    await expect(pick()).rejects.toBe(shortfall);
    expect(pickClaimLine).toHaveBeenCalledTimes(2);
  });

  it("does not break a case for any other pick failure", async () => {
    const conflict = codedError("CLAIM_PICK_STATE_CHANGED");
    const pickClaimLine = vi.fn()
      .mockRejectedValueOnce(codedError("CLAIM_PICK_LOCATION_SHORTFALL"))
      .mockRejectedValueOnce(conflict);
    const { pick, checkReplenNeeded, createAndExecuteReplen } = harness({ pickClaimLine });

    await expect(pick()).rejects.toBe(conflict);
    expect(checkReplenNeeded).not.toHaveBeenCalled();
    expect(createAndExecuteReplen).not.toHaveBeenCalled();
  });
});
