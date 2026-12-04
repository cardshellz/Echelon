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
import type { InventoryAvailabilityRuntimeClaimContext } from "../../../inventory-planning/application/inventory-availability-runtime-claim.service";
import { PickingUseCases } from "../../application/picking.use-cases";

// Regression (2026-12-01): picking A-07, the gun asked "Did you break a case
// from FLOOR?" when A-07 is fed from F-03. The question used the location where
// the order's availability claim happened to reserve its case, not the bin's
// assigned replen location (what the replen engine and the gun's "grab more
// from" hint use). Answering Yes then broke the claimed FLOOR case in the
// system while the picker broke one at F-03.
//
// Now, unless the picker chose a source, the question, the gun's hint and the
// break itself default to the assigned location whenever it can supply the
// break; the claim moves its reservation there on execution.

const SOURCE = (locationId: number, locationCode: string) => ({
  locationId,
  locationCode,
  variantId: 201,
  variantSku: "SLV-C500",
  variantName: "Case of 20 Packs",
  availableQty: 2,
  unitsPerVariant: 20,
  qtySourceUnits: 1,
  qtyTargetUnits: 20,
  replenMethod: "case_break",
});
const CLAIMED_R10 = {
  locationId: 10, locationCode: "R-10", variantId: 201, variantSku: "SLV-C500", variantName: "Case of 20 Packs",
  unitsPerVariant: 20, claimedQty: 1, freeQty: 1, outputQty: 20, replenMethod: "case_break",
};

function makeOrderItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 501, orderId: 901, sku: "SLV-P25", name: "Sleeves Pack of 25", quantity: 2, pickedQuantity: 0,
    fulfilledQuantity: 0, requiresShipping: 1, status: "pending", location: "A-01", productId: 101,
    catalogProductId: 10, inventoryTracking: null, ...overrides,
  };
}

function harness(assignedBin: () => Promise<{ locationId: number; locationCode: string } | null>) {
  const pickClaimLine = vi.fn(async (_request: Record<string, unknown>) => ({ outcome: "picked" as const, warehouseLocationIds: [1] }));
  const context: InventoryAvailabilityRuntimeClaimContext = {
    authority: "canonical",
    authorityRevision: "2",
    activationRunId: "1",
    legacy: {} as any,
    canonical: { pickClaimLine } as any,
    getLatestClaim: vi.fn(async () => ({
      claimId: "99",
      revision: 1,
      status: "active" as const,
      plan: {
        lines: [{ lineKey: "order-item:501", plannedQty: "2" }],
        operations: [{ lineKey: "order-item:501", operationKey: "op:break:501", operationType: "break_pack", outputQty: "20", committedOutputQty: "2" }],
        resourceClaims: [{ lineKey: "order-item:501", consumerOperationKey: "op:break:501", warehouseLocationId: 10, sourceVariantId: 201, claimedQty: "1" }],
      } as any,
    })),
    getClaimLinePickMovementCursor: vi.fn(async () => "cursor-1"),
    getVariantMetadata: vi.fn(async () => new Map()),
    getOrderIdByShopifyOrderId: vi.fn(async () => null),
  };
  const binState = { variantQty: 0, reservedQty: 0 };
  const db = {
    execute: vi.fn(async () => ({ rows: [] })),
    insert: vi.fn(() => ({ values: vi.fn(() => ({ returning: vi.fn(async () => [{ id: 401 }]) })) })),
  };
  const inventoryCore = {
    getLevel: vi.fn(async () => ({ productVariantId: 101, warehouseLocationId: 1, ...binState })),
    adjustInventory: vi.fn(async () => undefined),
  };
  const replenishment = {
    loadActiveClaimInlineConversionSource: vi.fn(async () => CLAIMED_R10),
    listEligibleReplenSources: vi.fn(async () => [SOURCE(10, "R-10"), SOURCE(11, "R-11")]),
    resolveDedicatedReplenBin: vi.fn(assignedBin),
    checkReplenNeeded: vi.fn(),
    createAndExecuteReplen: vi.fn(),
  };
  const storage = {
    getProductVariantById: vi.fn(async () => ({ id: 101, sku: "SLV-P25", productId: 10, requiresShipping: true, trackInventory: true })),
    getInventoryLevelsByProductVariantId: vi.fn(async () => [{ warehouseLocationId: 1, ...binState }]),
    getAllWarehouseLocations: vi.fn(async () => [
      { id: 1, code: "A-01", warehouseId: 1, isPickable: 1, isActive: 1, cycleCountFreezeId: null, locationType: "pick" },
      { id: 10, code: "R-10", warehouseId: 1, isPickable: 0, isActive: 1, cycleCountFreezeId: null, locationType: "reserve" },
      { id: 11, code: "R-11", warehouseId: 1, isPickable: 0, isActive: 1, cycleCountFreezeId: null, locationType: "reserve" },
    ]),
    getOrderItemById: vi.fn(async () => makeOrderItem({ pickedQuantity: 2, status: "completed" })),
  };
  const service = new PickingUseCases(db as any, inventoryCore as any, replenishment as any, storage as any);
  const pick = (extra: Record<string, unknown>) => (service as any).applyCanonicalPickProgress(context, {
    itemId: 501, beforeItem: makeOrderItem(), status: "completed", effectivePickedQuantity: 2,
    warehouseId: 1, userId: "picker-1", pickMethod: "scan", confirmFoundOnShelf: false, ...extra,
  });
  return { pick, pickClaimLine, replenishment };
}

describe("case-break source defaults to the bin's assigned replen location", () => {
  it("asks about the assigned location, not where the claim reserved its case", async () => {
    const { pick } = harness(async () => ({ locationId: 11, locationCode: "R-11" }));

    const prompt = await pick({});

    expect(prompt.deductResult).toMatchObject({
      error: "case_break_confirmation_required",
      caseBreak: expect.objectContaining({ sourceLocationId: 11, sourceLocationCode: "R-11" }),
    });
  });

  it("breaks from the assigned location on Yes, moving the claim's reservation there", async () => {
    const { pick, pickClaimLine } = harness(async () => ({ locationId: 11, locationCode: "R-11" }));

    const yes = await pick({ confirmCaseBreak: true });

    expect(yes.deductResult).toMatchObject({ success: true });
    expect(pickClaimLine).toHaveBeenLastCalledWith(expect.objectContaining({ preferredConversionSourceLocationId: 11 }));
  });

  it("keeps the picker's own choice of source", async () => {
    const { pick, pickClaimLine } = harness(async () => ({ locationId: 11, locationCode: "R-11" }));

    expect((await pick({ replenSourceLocationId: 10 })).deductResult.caseBreak)
      .toMatchObject({ sourceLocationId: 10, sourceLocationCode: "R-10" });
    await pick({ replenSourceLocationId: 10, confirmCaseBreak: true });
    expect(pickClaimLine).toHaveBeenLastCalledWith(expect.objectContaining({ preferredConversionSourceLocationId: 10 }));
  });

  it("falls back to the claim's case when the assigned location cannot supply the break", async () => {
    const { pick, pickClaimLine } = harness(async () => ({ locationId: 99, locationCode: "F-99" }));

    expect((await pick({})).deductResult.caseBreak).toMatchObject({ sourceLocationId: 10, sourceLocationCode: "R-10" });
    await pick({ confirmCaseBreak: true });
    expect(pickClaimLine.mock.calls.at(-1)?.[0]).not.toHaveProperty("preferredConversionSourceLocationId");
  });

  it("still asks the question if the assigned location cannot be resolved", async () => {
    const { pick } = harness(async () => { throw new Error("replen config unavailable"); });
    expect((await pick({})).deductResult).toMatchObject({
      error: "case_break_confirmation_required",
      caseBreak: expect.objectContaining({ sourceLocationCode: "R-10" }),
    });
  });
});

describe("the gun's replen hint uses the same default", () => {
  function hintService(assigned: { locationId: number; locationCode: string } | null) {
    const db = {
      select: vi.fn(() => ({
        from: (table: unknown) => ({
          where: () => ({ limit: vi.fn(async () => (table === inventoryLevels ? [{ variantQty: 0, reservedQty: 0 }] : [])) }),
        }),
      })),
    };
    const service = new ReplenishmentUseCases(db as any, {} as any, () => new Date("2026-12-01T12:00:00Z"), legacyTransformationExecutionAuthority);
    vi.spyOn(service, "checkReplenNeeded").mockResolvedValue({
      needed: true, stockout: true, sourceLocationId: null, sourceLocationCode: null, sourceVariantId: null,
      sourceVariantSku: null, sourceVariantName: null, pickVariantId: 101, qtySourceUnits: 0, qtyTargetUnits: 0,
      replenMethod: "case_break", executionMode: "inline", taskNotes: "", triggerValue: 0, autoReplen: 1, evaluatedQty: 0,
    } as any);
    vi.spyOn(service, "loadActiveClaimConversionSource").mockResolvedValue(null as any);
    vi.spyOn(service, "loadActiveClaimInlineConversionSource").mockResolvedValue(CLAIMED_R10 as any);
    vi.spyOn(service, "listEligibleReplenSources").mockResolvedValue([SOURCE(10, "R-10"), SOURCE(11, "R-11")] as any);
    vi.spyOn(service, "resolveDedicatedReplenBin").mockResolvedValue(assigned);
    return service;
  }

  it("shows the assigned location when it can supply the break", async () => {
    const hint = await hintService({ locationId: 11, locationCode: "R-11" }).predictReplenAfterPick(101, 1, 2, { orderId: 901, orderItemId: 501 });
    expect(hint).toMatchObject({ replenNeeded: true, stockout: false, sourceLocationId: 11, sourceLocationCode: "R-11", sourceQty: 2 });
  });

  it("shows the claim's case otherwise", async () => {
    const hint = await hintService(null).predictReplenAfterPick(101, 1, 2, { orderId: 901, orderItemId: 501 });
    expect(hint).toMatchObject({ sourceLocationId: 10, sourceLocationCode: "R-10" });
  });
});
