import { describe, expect, it, vi } from "vitest";

import { InventoryAvailabilityClaimRepositoryError } from "../../../inventory-planning/claim-execution.api";
import type { InventoryAvailabilityRuntimeClaimContext } from "../../../inventory-planning/application/inventory-availability-runtime-claim.service";
import { CanonicalClaimInventoryMutationError } from "../../../inventory/work-execution.api";
import { PickingUseCases } from "../../application/picking.use-cases";
import { resolvePickingRouteErrorResponse } from "../../interfaces/http/picking.routes";

function codedError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

const beforeItem = {
  id: 330730,
  orderId: 212255,
  sku: "EG-SLV-THK-P50",
  name: "Thick sleeves",
  quantity: 6,
  pickedQuantity: 1,
  fulfilledQuantity: 0,
  requiresShipping: 1,
  location: "C-10",
  status: "in_progress",
  shortReason: null,
  onHold: 0,
} as any;

describe("canonical authority boundary on pick-bin stock shortfalls and HTTP command rejections", () => {
  it("does not shell out to out-of-band task replenishment when canonical pickClaimLine reports CLAIM_PICK_TARGET_STOCK_SHORTFALL", async () => {
    const shortfall = new InventoryAvailabilityClaimRepositoryError(
      "CLAIM_PICK_TARGET_STOCK_SHORTFALL",
      "The system shows 0 free EG-SLV-THK-P50 at C-10, but recording this pick needs 5.",
    );
    const pickClaimLine = vi.fn()
      .mockRejectedValueOnce(codedError("CLAIM_PICK_LOCATION_SHORTFALL"))
      .mockRejectedValueOnce(shortfall);
    const checkReplenNeeded = vi.fn();
    const createAndExecuteReplen = vi.fn();

    const context: InventoryAvailabilityRuntimeClaimContext = {
      authority: "canonical",
      authorityRevision: "2",
      activationRunId: "8",
      legacy: {} as any,
      canonical: { pickClaimLine } as any,
      getLatestClaim: vi.fn(async () => ({ claimId: "3120", revision: 1, status: "active" as const, plan: {} as any })),
      getClaimLinePickMovementCursor: vi.fn(async (claimId: string) => `cursor-${claimId}`),
      getVariantMetadata: vi.fn(async () => new Map()),
      getOrderIdByShopifyOrderId: vi.fn(async () => null),
    };
    const storage = {
      getProductVariantBySku: vi.fn(async () => ({ id: 76, sku: beforeItem.sku, requiresShipping: true, trackInventory: true })),
      getInventoryLevelsByProductVariantId: vi.fn(async () => [{ warehouseLocationId: 1165, variantQty: 58, reservedQty: 58 }]),
      getAllWarehouseLocations: vi.fn(async () => [{
        id: 1165,
        code: "C-10",
        warehouseId: 1,
        isPickable: 1,
        isActive: 1,
        cycleCountFreezeId: null,
        locationType: "pick",
      }]),
      getOrderItemById: vi.fn(async () => ({ ...beforeItem, pickedQuantity: 6, status: "completed" })),
      getOrderById: vi.fn(async () => ({ id: 212255, orderNumber: "#66505" })),
    };

    const service = new PickingUseCases(
      {} as any,
      { getLevel: vi.fn(async () => ({ variantQty: 58, reservedQty: 58 })) } as any,
      { checkReplenNeeded, createAndExecuteReplen } as any,
      storage as any,
    );

    await expect(
      (service as any).applyCanonicalPickProgress(context, {
        itemId: beforeItem.id,
        beforeItem,
        status: "completed",
        effectivePickedQuantity: 6,
        warehouseId: 1,
        warehouseLocationId: 1165,
        userId: "picker",
        pickMethod: "scan",
      }),
    ).rejects.toBe(shortfall);

    expect(createAndExecuteReplen).not.toHaveBeenCalled();
    expect(pickClaimLine).toHaveBeenCalledTimes(2);
  });

  it("classifies deterministic canonical claim and inventory errors as 409 commandRejected=true so failed picks never poison localStorage", () => {
    const claimErr = new InventoryAvailabilityClaimRepositoryError(
      "CLAIM_PICK_TARGET_STOCK_SHORTFALL",
      "0 free at C-10",
      { reason: "pick_target_shortfall" },
    );
    expect(resolvePickingRouteErrorResponse(claimErr, "Failed to update item")).toEqual({
      status: 409,
      body: {
        error: "0 free at C-10",
        code: "CLAIM_PICK_TARGET_STOCK_SHORTFALL",
        reason: "pick_target_shortfall",
        commandRejected: true,
      },
    });

    const invErr = new CanonicalClaimInventoryMutationError(
      "CLAIM_LOT_SHORTFALL",
      "Not enough unreserved FIFO lot stock",
    );
    expect(resolvePickingRouteErrorResponse(invErr, "Failed to update item")).toEqual({
      status: 409,
      body: {
        error: "Not enough unreserved FIFO lot stock",
        code: "CLAIM_LOT_SHORTFALL",
        commandRejected: true,
      },
    });
  });

  it("classifies serialization retry exhaustion and SQL 40001 as 503 without commandRejected so uncertain retries keep their commandId", () => {
    const retryErr = new InventoryAvailabilityClaimRepositoryError(
      "CLAIM_PICK_RETRY_EXHAUSTED",
      "Canonical claim pick could not serialize after bounded retries.",
    );
    const retryRes = resolvePickingRouteErrorResponse(retryErr, "Failed to update item");
    expect(retryRes.status).toBe(503);
    expect(retryRes.body.commandRejected).toBeUndefined();

    const pgSerialization = Object.assign(new Error("could not serialize access"), { code: "40001" });
    const pgRes = resolvePickingRouteErrorResponse(pgSerialization, "Failed to update item");
    expect(pgRes.status).toBe(503);
    expect(pgRes.body.commandRejected).toBeUndefined();
  });
});
