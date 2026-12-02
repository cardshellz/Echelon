import { describe, expect, it } from "vitest";

import type { SupplySnapshotContentDto } from "@shared/types/inventory-availability-planner";
import {
  planCanonicalClaim,
  projectCanonicalAtp,
  sealSupplySnapshot,
} from "../../domain/inventory-availability-planner";
import { claimHasShareableConversionSurplus } from "../../infrastructure/claim-repository/claim-pooled-conversions";

type PooledConversionSurplus = NonNullable<SupplySnapshotContentDto["pooledConversionSurpluses"]>[number];

const HASH = "b".repeat(64);

function buildSemiRigidSnapshot(input: {
  c2000Physical: number;
  c2000Reserved: number;
  b200Physical?: number;
  b200Reserved?: number;
  pooledConversionSurpluses?: PooledConversionSurplus[];
  b200SafetyUnits?: string | null;
}) {
  const content: SupplySnapshotContentDto = {
    schemaVersion: "inventory_availability_snapshot_v1",
    capturedAt: "2026-12-01T15:00:00.000Z",
    productId: 85,
    legacyInventoryStrategy: "physical_fungible",
    variants: [
      { id: 173, productId: 85, sku: "SHLZ-SEMI-OVR-B200", name: "Box of 200", unitsPerVariant: 200, isActive: true },
      { id: 174, productId: 85, sku: "SHLZ-SEMI-OVR-C2000", name: "Case of 2000", unitsPerVariant: 2000, isActive: true },
    ],
    warehouses: [
      { id: 1, code: "LEON", isActive: true, hubWarehouseId: null },
      { id: 2, code: "RTE-19", isActive: true, hubWarehouseId: 1 },
    ],
    locations: [
      {
        id: 101,
        warehouseId: 1,
        code: "D-17",
        locationType: "pick",
        isPickable: true,
        isActive: true,
        isFrozen: false,
        promisePolicy: null,
      },
      {
        id: 201,
        warehouseId: 2,
        code: "FLOOR-01",
        locationType: "reserve",
        isPickable: false,
        isActive: true,
        isFrozen: false,
        promisePolicy: null,
      },
    ],
    inventoryPositions: [
      {
        inventoryLevelId: 11,
        warehouseLocationId: 101,
        productVariantId: 173,
        variantQty: String(input.b200Physical ?? 0),
        reservedQty: String(input.b200Reserved ?? 0),
        pickedQty: "0",
        packedQty: "0",
      },
      {
        inventoryLevelId: 22,
        warehouseLocationId: 201,
        productVariantId: 174,
        variantQty: String(input.c2000Physical),
        reservedQty: String(input.c2000Reserved),
        pickedQty: "0",
        packedQty: "0",
      },
    ],
    safetyPolicies: [
      {
        policyId: 1,
        version: 1,
        lifecycleSelection: "active_head",
        scopeKey: "business",
        scopeType: "business",
        productVariantId: null,
        warehouseId: null,
        policyMode: "off",
        fixedUnits: null,
        daysOfCoverMilliDays: null,
        untrustedDemandFallbackUnits: null,
        demandMethodVersion: null,
        definitionHash: HASH,
      },
      ...(input.b200SafetyUnits
        ? [
            {
              policyId: 9,
              version: 1,
              lifecycleSelection: "active_head" as const,
              scopeKey: "network:variant:173",
              scopeType: "network_variant" as const,
              productVariantId: 173,
              warehouseId: null,
              policyMode: "fixed_units" as const,
              fixedUnits: input.b200SafetyUnits,
              daysOfCoverMilliDays: null,
              untrustedDemandFallbackUnits: null,
              demandMethodVersion: null,
              definitionHash: HASH,
            },
          ]
        : []),
    ],
    demandEvidence: [],
    transformationModels: [
      {
        modelId: 85,
        productId: 85,
        version: 1,
        lifecycleSelection: "active_head",
        lifecycleStatus: "sealed",
        inventoryBehavior: "package_hierarchy",
        buildToPromiseEnabled: false,
        definitionHash: HASH,
        validationState: "valid",
        validationErrors: [],
        paths: [
          {
            pathId: 417,
            sourceVariantId: 173,
            destinationVariantId: 174,
            inputQty: "10",
            outputQty: "1",
            sourceUnitsPerVariant: 200,
            destinationUnitsPerVariant: 2000,
            operationType: "assemble_pack",
            authorityState: "allowed",
            validationState: "valid",
            validationErrors: [],
            transformationRecipeBindingId: null,
          },
          {
            pathId: 418,
            sourceVariantId: 174,
            destinationVariantId: 173,
            inputQty: "1",
            outputQty: "10",
            sourceUnitsPerVariant: 2000,
            destinationUnitsPerVariant: 200,
            operationType: "break_pack",
            authorityState: "allowed",
            validationState: "valid",
            validationErrors: [],
            transformationRecipeBindingId: null,
          },
        ],
        recipeBindings: [],
      },
    ],
    legacyRecipes: [],
    outputLocations: [
      { productVariantId: 173, warehouseId: 1, warehouseLocationId: 101 },
    ],
    claimProjectionSource: "inventory_levels.reserved_qty",
    ...(input.pooledConversionSurpluses && input.pooledConversionSurpluses.length > 0
      ? { pooledConversionSurpluses: input.pooledConversionSurpluses }
      : {}),
  };
  return sealSupplySnapshot(content);
}

describe("multi-order case-break source pooling", () => {
  it("pools 7 small B200 orders (14 boxes total) onto 2 C2000 cases instead of 7 cases and preserves uncommitted surplus in ATP", () => {
    const orderBoxQuantities = [2, 2, 1, 4, 2, 2, 1]; // 14 boxes total
    let c2000Reserved = 0;
    const activeSurpluses: PooledConversionSurplus[] = [];
    const scope = { kind: "warehouse" as const, warehouseId: 1 };

    const plannedResults = orderBoxQuantities.map((qty, index) => {
      const claimId = String(index + 1);
      const snapshot = buildSemiRigidSnapshot({
        c2000Physical: 3,
        c2000Reserved,
        pooledConversionSurpluses: activeSurpluses.filter((entry) => BigInt(entry.availableOutputQty) > BigInt(0)),
      });

      const plan = planCanonicalClaim(snapshot, {
        requestKey: `order:${index + 1}`,
        scope,
        lines: [{ lineKey: `order-item:${1000 + index}`, targetVariantId: 173, requestedQty: String(qty) }],
      });

      expect(plan.status).toBe("satisfied");
      expect(plan.lines[0]).toMatchObject({
        plannedQty: String(qty),
        shortfallQty: "0",
      });

      for (const pooledOp of plan.pooledOperations ?? []) {
        const donor = activeSurpluses.find(
          (entry) =>
            entry.donorClaimId === pooledOp.donorClaimId &&
            entry.donorOperationKey === pooledOp.donorOperationKey,
        );
        expect(donor).toBeDefined();
        donor!.availableOutputQty = (
          BigInt(donor!.availableOutputQty) - BigInt(pooledOp.committedOutputQty)
        ).toString();
      }

      for (const resource of plan.resourceClaims) {
        if (resource.sourceVariantId === 174) {
          c2000Reserved += Number(resource.claimedQty);
        }
      }

      for (const op of plan.operations) {
        const uncommitted = BigInt(op.outputQty) - BigInt(op.committedOutputQty);
        if (uncommitted > BigInt(0)) {
          activeSurpluses.push({
            donorClaimId: claimId,
            donorOperationKey: op.operationKey,
            warehouseId: op.warehouseId,
            authorityId: op.authorityId,
            operationType: op.operationType === "component_build" ? "break_pack" : op.operationType,
            sourceVariantId: op.sourceVariantIds[0]!,
            destinationVariantId: op.destinationVariantId,
            outputLocationId: op.outputLocationId,
            availableOutputQty: uncommitted.toString(),
          });
        }
      }

      return plan;
    });

    // Only 2 parent C2000 cases (20 boxes) are reserved across all 7 orders (14 boxes), NOT 7 cases!
    expect(c2000Reserved).toBe(2);

    // Order 1 opens Donor Case #1 (2 committed, 8 surplus)
    expect(plannedResults[0]!.operations).toHaveLength(1);
    expect(plannedResults[0]!.pooledOperations).toBeUndefined();
    expect(
      claimHasShareableConversionSurplus({
        id: BigInt(1),
        claimKey: "order:1",
        orderId: 5000,
        revision: 1,
        runtimeAuthorityRevision: BigInt(1),
        planHash: HASH,
        plan: plannedResults[0]!,
      }),
    ).toBe(true);

    // Orders 2, 3, 4 (2 + 1 + 4 = 7 boxes) pool entirely onto Donor Case #1 (leaving 1 box surplus)
    for (const idx of [1, 2, 3]) {
      expect(plannedResults[idx]!.operations).toHaveLength(0);
      expect(plannedResults[idx]!.resourceClaims).toHaveLength(0);
      expect(plannedResults[idx]!.pooledOperations).toEqual([
        expect.objectContaining({ donorClaimId: "1" }),
      ]);
    }

    // Order 5 (2 boxes) takes the final 1 box from Donor Case #1 AND opens Donor Case #2 for 1 box (leaving 9 surplus)
    expect(plannedResults[4]!.pooledOperations).toEqual([
      expect.objectContaining({ donorClaimId: "1", committedOutputQty: "1" }),
    ]);
    expect(plannedResults[4]!.operations).toEqual([
      expect.objectContaining({ committedOutputQty: "1", outputQty: "10" }),
    ]);

    // Orders 6 and 7 (2 + 1 = 3 boxes) pool onto Donor Case #2 (leaving 6 boxes surplus)
    expect(plannedResults[5]!.pooledOperations).toEqual([
      expect.objectContaining({ donorClaimId: "5", committedOutputQty: "2" }),
    ]);
    expect(plannedResults[6]!.pooledOperations).toEqual([
      expect.objectContaining({ donorClaimId: "5", committedOutputQty: "1" }),
    ]);

    // Final snapshot: 3 C2000 physical, 2 reserved, 6 B200 uncommitted surplus on Donor #5
    const finalSnapshot = buildSemiRigidSnapshot({
      c2000Physical: 3,
      c2000Reserved,
      pooledConversionSurpluses: activeSurpluses.filter((entry) => BigInt(entry.availableOutputQty) > BigInt(0)),
    });

    // B200 ATP = 6 (uncommitted surplus from Case #2) + 10 (1 unreserved C2000 case) = 16 boxes!
    const b200Atp = projectCanonicalAtp(finalSnapshot, { targetVariantId: 173, scope });
    expect(b200Atp.atpUnits).toBe("16");

    // C2000 ATP = 1 intact unreserved case (the 2 reserved cases are committed to breaking and cannot be sold as intact cases)
    const c2000Atp = projectCanonicalAtp(finalSnapshot, { targetVariantId: 174, scope });
    expect(c2000Atp.atpUnits).toBe("1");

    // Even when >10 pooled B200 surplus boxes exist across multiple broken cases, C2000 ATP never tries to re-assemble pooled B200 surplus back into C2000
    const largeSurplusSnapshot = buildSemiRigidSnapshot({
      c2000Physical: 2,
      c2000Reserved: 2,
      pooledConversionSurpluses: [
        {
          donorClaimId: "10",
          donorOperationKey: "op-10",
          warehouseId: 2,
          authorityId: 418,
          operationType: "break_pack",
          sourceVariantId: 174,
          destinationVariantId: 173,
          outputLocationId: null,
          availableOutputQty: "9",
        },
        {
          donorClaimId: "11",
          donorOperationKey: "op-11",
          warehouseId: 2,
          authorityId: 418,
          operationType: "break_pack",
          sourceVariantId: 174,
          destinationVariantId: 173,
          outputLocationId: null,
          availableOutputQty: "9",
        },
      ],
    });
    expect(projectCanonicalAtp(largeSurplusSnapshot, { targetVariantId: 173, scope }).atpUnits).toBe("18");
    expect(projectCanonicalAtp(largeSurplusSnapshot, { targetVariantId: 174, scope }).atpUnits).toBe("0");
  });

  it("respects safety stock holdbacks across pooled conversion surpluses", () => {
    const scope = { kind: "warehouse" as const, warehouseId: 1 };
    const snapshot = buildSemiRigidSnapshot({
      c2000Physical: 1,
      c2000Reserved: 1,
      b200SafetyUnits: "2",
      pooledConversionSurpluses: [
        {
          donorClaimId: "99",
          donorOperationKey: "order-item:1:warehouse:2:path:418:operation:1",
          warehouseId: 2,
          authorityId: 418,
          operationType: "break_pack",
          sourceVariantId: 174,
          destinationVariantId: 173,
          outputLocationId: 101,
          availableOutputQty: "6",
        },
      ],
    });

    // 6 pooled boxes minus 2 safety stock = 4 ATP boxes
    expect(projectCanonicalAtp(snapshot, { targetVariantId: 173, scope }).atpUnits).toBe("4");

    const claim = planCanonicalClaim(snapshot, {
      requestKey: "safety-pooled",
      scope,
      lines: [{ lineKey: "order-item:1", targetVariantId: 173, requestedQty: "6" }],
    });
    expect(claim.lines[0]).toMatchObject({ plannedQty: "4", shortfallQty: "2" });
    expect(claim.pooledOperations).toEqual([
      expect.objectContaining({ donorClaimId: "99", committedOutputQty: "4" }),
    ]);
  });

  it("preserves identical snapshot hashes when pooledConversionSurpluses is empty or omitted", () => {
    const omitted = buildSemiRigidSnapshot({ c2000Physical: 3, c2000Reserved: 0 });
    const empty = buildSemiRigidSnapshot({
      c2000Physical: 3,
      c2000Reserved: 0,
      pooledConversionSurpluses: [],
    });
    expect(omitted.snapshotFingerprint).toBe(empty.snapshotFingerprint);
  });
});
