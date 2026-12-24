import type { TechnicalAuditRuntime } from "./technical-audit";
import type { InventoryRuntimeAuthority, InventoryLiveAllocator } from "./inventory-runtime-authority";

export interface VariantInventoryDiagnostic {
  schemaVersion: 1;
  observedAt: string;
  observerBuild: TechnicalAuditRuntime["observer"];
  variantId: number;
  warehouseId: number;
  authority: { authority: InventoryRuntimeAuthority; liveAllocator: InventoryLiveAllocator; revision: string; activationRunId: string | null };
  levels: { levelId: number; locationId: number; locationType: string; pickable: boolean; countFrozen: boolean;
    onHand: number; reserved: number; picked: number; packed: number; backorder: number }[];
  lots: { lotId: number; locationId: number; status: string | null; onHand: number; reserved: number; picked: number; packed: number;
    costProvisional: boolean; costPrecisionVersion: number }[];
  outstandingClaimResources: { resourceId: string; claimId: string; claimStatus: string; levelId: number; locationId: number;
    claimed: string; released: string; consumed: string; remaining: string }[];
  lotAllocations: { allocationId: string; resourceId: string; lotId: number; claimed: string; released: string; consumed: string; remaining: string }[];
  recentMovements: { transactionId: number; kind: string; fromLocationId: number | null; toLocationId: number | null;
    lotId: number | null; variantDelta: number; reservedDelta: number | null; voided: boolean; recordedAt: string }[];
  coverage: {
    levels: "bounded_snapshot" | "partial";
    lots: "bounded_snapshot" | "partial";
    outstandingClaimResources: "bounded_snapshot" | "partial";
    lotAllocations: "bounded_snapshot" | "partial";
    recentMovements: "latest_50_only";
    catalogIdentity: "not_covered";
    currentATP: "not_covered";
    providerQuantity: "not_covered";
    valuationAmounts: "not_covered";
    immutableQuantityJournal: "not_covered";
  };
}
