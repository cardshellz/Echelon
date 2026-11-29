import { describe, expect, it, vi } from "vitest";

vi.mock("../../../notifications/in-app-notifications.api", () => ({
  notify: vi.fn(async () => undefined),
}));
vi.mock("../../../warehouse/settings.api", () => ({
  getSettingsForWarehouse: vi.fn(async () => null),
}));

import { inventoryLevels } from "@shared/schema";
import { ReplenishmentUseCases } from "../../../inventory/application/replenishment.use-cases";
import { legacyTransformationExecutionAuthority } from "../../../inventory/application/transformation-execution-authority.port";
import { PickingUseCases } from "../../application/picking.use-cases";

// Regression (2026-11-29): since #2161 the pick queue predicts every pending line
// with its own order context, keyed per line. Real queue lines always carry an
// orderId, so lines on the same bin no longer shared anything and every line
// re-ran the full replen evaluation. GET /api/picking/queue went from 3.4s to
// 22s (30s timeouts and 503s), and claims and scans slowed down waiting on the
// database behind it.
//
// The fix keeps each line's order-aware prediction but shares the
// order-independent half (bin level, replen evaluation, source level) across
// one read. The existing read-load test missed this because its lines had no
// orderId; these use realistic lines.

const noReplenNeeded = {
  needed: false,
  stockout: false,
  sourceLocationId: null,
  sourceLocationCode: null,
  sourceVariantId: null,
  sourceVariantSku: null,
  sourceVariantName: null,
  pickVariantId: 101,
  qtySourceUnits: 0,
  qtyTargetUnits: 0,
  replenMethod: "case_break",
  executionMode: "inline",
  taskNotes: "",
  triggerValue: 2,
  autoReplen: 1,
  evaluatedQty: 9,
} as const;

function makeDb(level: (read: number) => unknown[] | Promise<unknown[]>) {
  let levelReads = 0;
  const db = {
    select: vi.fn(() => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: vi.fn(async () => {
            if (table !== inventoryLevels) return [];
            levelReads += 1;
            return level(levelReads);
          }),
        }),
      }),
    })),
  };
  return { db, levelReads: () => levelReads };
}

function makeReplenishment(db: unknown) {
  return new ReplenishmentUseCases(
    db as any,
    {} as any,
    () => new Date("2026-11-29T12:00:00Z"),
    legacyTransformationExecutionAuthority,
  );
}

function queueLine(id: number, orderId: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    orderId,
    sku: "SLV-P25",
    location: "A-01",
    quantity: 1,
    pickedQuantity: 0,
    requiresShipping: 1,
    status: "pending",
    sourcePlan: { status: "ready", productVariantId: 101, warehouseLocationId: 1, warehouseId: 1, locationCode: "A-01" },
    ...overrides,
  };
}

describe("pick queue replen predictions share one read", () => {
  it("evaluates a bin once for many orders' lines in one queue read, keeping each order's context", async () => {
    const { db, levelReads } = makeDb(() => [{ variantQty: 10, reservedQty: 0 }]);
    const replenishment = makeReplenishment(db);
    const evaluate = vi.spyOn(replenishment, "checkReplenNeeded").mockResolvedValue(noReplenNeeded as any);
    const predict = vi.spyOn(replenishment, "predictReplenAfterPick");
    const picking = new PickingUseCases({} as any, {} as any, replenishment as any, {} as any);

    const lines = [901, 902, 903, 904, 905].map((orderId, i) => queueLine(500 + i, orderId));
    const results = await (picking as any)._buildReplenPredictions(lines);

    // Each line is still predicted with its own order...
    expect(predict).toHaveBeenCalledTimes(5);
    expect(predict.mock.calls.map((call) => call[3])).toEqual(
      lines.map((line) => ({ orderId: line.orderId, orderItemId: line.id })),
    );
    // ...but the bin is read and evaluated once for the whole read.
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(levelReads()).toBe(1);
    expect(results.size).toBe(5);
    for (const line of lines) expect(results.get(line.id)).toMatchObject({ systemQty: 10, postPickQty: 9 });

    // A new read starts fresh: nothing is reused from the previous one.
    await (picking as any)._buildReplenPredictions(lines);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(levelReads()).toBe(2);
  });

  it("does not share between different bins or quantities", async () => {
    const { db, levelReads } = makeDb(() => [{ variantQty: 10, reservedQty: 0 }]);
    const replenishment = makeReplenishment(db);
    const evaluate = vi.spyOn(replenishment, "checkReplenNeeded").mockResolvedValue(noReplenNeeded as any);
    const picking = new PickingUseCases({} as any, {} as any, replenishment as any, {} as any);
    const otherBin = { status: "ready", productVariantId: 101, warehouseLocationId: 2, warehouseId: 1, locationCode: "A-02" };

    await (picking as any)._buildReplenPredictions([
      queueLine(1, 901),
      queueLine(2, 902, { quantity: 3 }),
      queueLine(3, 903, { sourcePlan: otherBin }),
    ]);

    expect(evaluate).toHaveBeenCalledTimes(3);
    expect(evaluate.mock.calls.map((call) => [call[1], call[2]?.currentQtyOverride])).toEqual([
      [1, 9],
      [1, 7],
      [2, 9],
    ]);
    expect(levelReads()).toBe(2);
  });
});

describe("predictReplenAfterPick read scope", () => {
  it("reads fresh on every call without a scope, as before", async () => {
    const { db, levelReads } = makeDb(() => [{ variantQty: 10, reservedQty: 0 }]);
    const replenishment = makeReplenishment(db);
    const evaluate = vi.spyOn(replenishment, "checkReplenNeeded").mockResolvedValue(noReplenNeeded as any);

    await replenishment.predictReplenAfterPick(101, 1, 1, { orderId: 901, orderItemId: 501 });
    await replenishment.predictReplenAfterPick(101, 1, 1, { orderId: 902, orderItemId: 502 });

    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(levelReads()).toBe(2);
  });

  it("still resolves each order's own claim on a short bin inside a shared read", async () => {
    const { db } = makeDb(() => [{ variantQty: 0, reservedQty: 0 }]);
    const replenishment = makeReplenishment(db);
    const evaluate = vi.spyOn(replenishment, "checkReplenNeeded").mockResolvedValue({
      ...noReplenNeeded,
      needed: true,
      stockout: true,
      evaluatedQty: 0,
    } as any);
    vi.spyOn(replenishment, "loadActiveClaimConversionSource").mockResolvedValue(null as any);
    const inlineClaim = vi
      .spyOn(replenishment, "loadActiveClaimInlineConversionSource")
      .mockImplementation((async (orderId?: number | null) =>
        orderId === 901
          ? {
              locationId: 10,
              locationCode: "R-10",
              variantId: 201,
              variantSku: "SLV-C500",
              variantName: "Case of 20 Packs",
              unitsPerVariant: 20,
              claimedQty: 1,
              freeQty: 0,
              outputQty: 20,
              replenMethod: "case_break",
            }
          : null) as any);
    vi.spyOn(replenishment, "listEligibleReplenSources").mockResolvedValue([]);
    const scope = {};

    const own = await replenishment.predictReplenAfterPick(101, 1, 2, { orderId: 901, orderItemId: 501 }, scope);
    const other = await replenishment.predictReplenAfterPick(101, 1, 2, { orderId: 902, orderItemId: 502 }, scope);

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(inlineClaim.mock.calls.map((call) => call[0])).toEqual([901, 902]);
    // Order 901 sees its own reserved case; order 902 does not get 901's claim.
    expect(own).toMatchObject({ replenNeeded: true, stockout: false, sourceLocationCode: "R-10" });
    expect(other).toMatchObject({ replenNeeded: true, stockout: true });
  });

  it("does not keep a failed read, so the next line in the read retries it", async () => {
    const { db, levelReads } = makeDb((read) => {
      if (read === 1) throw new Error("connection reset");
      return [{ variantQty: 10, reservedQty: 0 }];
    });
    const replenishment = makeReplenishment(db);
    vi.spyOn(replenishment, "checkReplenNeeded").mockResolvedValue(noReplenNeeded as any);
    const scope = {};

    await expect(
      replenishment.predictReplenAfterPick(101, 1, 1, { orderId: 901, orderItemId: 501 }, scope),
    ).rejects.toThrow("connection reset");
    await expect(
      replenishment.predictReplenAfterPick(101, 1, 1, { orderId: 902, orderItemId: 502 }, scope),
    ).resolves.toMatchObject({ systemQty: 10 });
    expect(levelReads()).toBe(2);
  });
});
