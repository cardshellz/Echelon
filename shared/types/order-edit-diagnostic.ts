import type { OrderEditStatus } from "../order-edits/order-edit.contract";
import type { WmsWarehouseStatus } from "../enums/order-status";
import type { TechnicalAuditRuntime } from "./technical-audit";

/** Bounded persisted evidence only; never the original financial or customer document. */
export interface OrderEditDiagnosticEvidence {
  schemaVersion: 1;
  observedAt: string;
  observerBuild: TechnicalAuditRuntime["observer"];
  operation: {
    operationId: string; omsOrderId: string; status: OrderEditStatus; version: number;
    createdAt: string; updatedAt: string; documentStatusMatches: boolean;
    commitIntentRecorded: boolean; refundIntentRecorded: boolean; providerSnapshotRecorded: boolean;
    errorCode: string | null; paidProjection: "same_operation" | "other_operation" | "not_recorded";
  };
  currentWarehouseLocks: {wmsOrderId: number; warehouseId: number | null; status: WmsWarehouseStatus; manualHold: boolean}[];
  providerHoldReceipts: {shipmentId: number; wasHeldBeforeEdit: boolean; releasedAt: string | null}[];
  coverage: {
    currentWarehouseLocks: "bounded_snapshot" | "partial";
    providerHoldReceipts: "bounded_snapshot" | "partial";
    eventHistory: "not_covered";
    externalProviderAcceptance: "not_covered";
    currentCommercialContents: "not_covered";
    financialSettlement: "not_covered";
  };
}
