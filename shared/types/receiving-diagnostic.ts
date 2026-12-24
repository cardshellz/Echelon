import type { TechnicalAuditRuntime } from "./technical-audit";

/** Versioned read-only receipt evidence. This is not a cost/stock instruction. */
export interface ReceivingDiagnosticEvidence {
  schemaVersion: 1;
  workflow: "procurement.receiving";
  observedAt: string;
  observerBuild: TechnicalAuditRuntime["observer"];
  receipt: {id:number;status:string;sourceType:string;warehouseId:number|null;purchaseOrderId:number|null;inboundShipmentId:number|null;closedAt:string|null};
  lines: {lineId:number;variantId:number|null;locationId:number|null;purchaseOrderLineId:number|null;status:string;
    expectedVariantQuantity:number;receivedVariantQuantity:number;damagedVariantQuantity:number;reversedVariantQuantity:number;
    unitsPerVariant:number|null;receivedBasePieces:string|null;reversedBasePieces:string|null}[];
  costRequests: {requestId:string;purchaseOrderLineId:number;latestAttemptId:string|null;
    recordedState:"applied"|"review_required"|"retry_required"|"not_attempted"}[];
  movements: {transactionId:number;lineId:number;variantId:number|null;lotId:number|null;fromLocationId:number|null;
    toLocationId:number|null;kind:string;variantQuantityDelta:number;unitsPerVariant:number|null;
    recordedBasePieceDelta:string|null;recordedAt:string;voided:boolean}[];
  unlinkedMovementObserved:boolean;
  inconsistentMovementLinkObserved:boolean;
  coverage: {
    receiptLines:"partial"|"bounded_snapshot";
    exactLinkedMovements:"partial"|"bounded_snapshot";
    costRequests:"partial"|"bounded_snapshot";
    legacyUnlinkedMovements:"not_covered";
    supplierCostValuation:"not_covered";
    currentCustodyDispositions:"not_covered";
    externalProviderAcceptance:"not_covered";
  };
}
