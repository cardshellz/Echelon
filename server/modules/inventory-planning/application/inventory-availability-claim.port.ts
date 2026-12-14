import type {
  CanonicalAvailabilityClaimBuildHandoffCommand,
  CanonicalAvailabilityClaimBuildHandoffResult,
  CanonicalAvailabilityClaimCommand,
  CanonicalAvailabilityClaimDisplacementCommand,
  CanonicalAvailabilityClaimDisplacementResult,
  CanonicalAvailabilityClaimOperationExecutionCommand,
  CanonicalAvailabilityClaimOperationExecutionResult,
  CanonicalAvailabilityClaimPickCommand,
  CanonicalAvailabilityClaimPickResult,
  CanonicalAvailabilityClaimReleaseCommand,
  CanonicalAvailabilityClaimReplacementCommand,
  CanonicalAvailabilityClaimReplacementResult,
  CanonicalAvailabilityClaimResult,
  CanonicalAvailabilityClaimUnpickCommand,
  CanonicalAvailabilityCycleCountReconciliationCommand,
  CanonicalAvailabilityCycleCountReconciliationResult,
  CanonicalAvailabilityReservationStatusCommand,
  CanonicalAvailabilityReservationStatusProjection,
} from "@shared/types/inventory-availability-claims";

/**
 * Application-owned persistence boundary for the complete canonical claim lifecycle.
 * Runtime callers depend on this port; PostgreSQL remains an implementation detail.
 */
export type StrandedPooledClaimRepairOutcome = {
  orderId: number;
  previousClaimId: string;
  activeClaimId: string;
  strategy: "in_place_line_promotion" | "whole_claim_replan";
};

export interface InventoryAvailabilityClaimStore {
  getReservationStatus(
    command: CanonicalAvailabilityReservationStatusCommand,
  ): Promise<CanonicalAvailabilityReservationStatusProjection>;
  claimOrder(command: CanonicalAvailabilityClaimCommand): Promise<CanonicalAvailabilityClaimResult>;
  replaceOrderClaim(
    command: CanonicalAvailabilityClaimReplacementCommand,
  ): Promise<CanonicalAvailabilityClaimReplacementResult>;
  releaseOrderClaim(command: CanonicalAvailabilityClaimReleaseCommand): Promise<CanonicalAvailabilityClaimResult>;
  displaceForConfirmedShipment(
    command: CanonicalAvailabilityClaimDisplacementCommand,
  ): Promise<CanonicalAvailabilityClaimDisplacementResult>;
  executePackageOperation(
    command: CanonicalAvailabilityClaimOperationExecutionCommand,
  ): Promise<CanonicalAvailabilityClaimOperationExecutionResult>;
  executeBuildOperation(
    command: CanonicalAvailabilityClaimOperationExecutionCommand,
  ): Promise<CanonicalAvailabilityClaimOperationExecutionResult>;
  handoffBuildOperation(
    command: CanonicalAvailabilityClaimBuildHandoffCommand,
  ): Promise<CanonicalAvailabilityClaimBuildHandoffResult>;
  pickClaimLine(command: CanonicalAvailabilityClaimPickCommand): Promise<CanonicalAvailabilityClaimPickResult>;
  unpickClaimLine(command: CanonicalAvailabilityClaimUnpickCommand): Promise<CanonicalAvailabilityClaimPickResult>;
  reconcileCycleCount(
    command: CanonicalAvailabilityCycleCountReconciliationCommand,
  ): Promise<CanonicalAvailabilityCycleCountReconciliationResult>;
  repairStrandedPooledClaims?(input: {
    actor: string;
    reason: string;
    orderIds?: readonly number[];
  }): Promise<{ repaired: StrandedPooledClaimRepairOutcome[] }>;
}
