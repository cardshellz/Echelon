import { z } from "zod";
import { assemblyOutputPickFenceSchema } from "../warehouse-assembly-execution";
import { assemblyWorkRouteSchema, assemblyWorkFenceSchema, workEvidenceIdSchema } from "../warehouse-assembly-work";

import {
  claimPlanSchema,
  fulfillmentScopeSchema,
} from "./inventory-availability-planner";

const positiveInteger = z.number().int().positive().max(2_147_483_647);
const nonblank = (maximum: number) => z.string().trim().min(1).max(maximum);
const positiveBigintString = z.string().regex(/^[1-9][0-9]*$/);
const nonnegativeBigintString = z.string().regex(/^(0|[1-9][0-9]*)$/);
const postgresInteger = z.number().int().min(-2_147_483_648).max(2_147_483_647);
const nonnegativePostgresInteger = z.number().int().nonnegative().max(2_147_483_647);

export const confirmedShipmentClaimFenceSchema = z.object({ correctionId: positiveInteger, correctionRevision: positiveInteger, targetPickedQuantity: positiveInteger }).strict();
export type ConfirmedShipmentClaimFence = z.infer<typeof confirmedShipmentClaimFenceSchema>;

const canonicalWmsPickProgressSchema = z.object({
  expectedStatus: z.enum(["pending", "in_progress", "completed", "short"]),
  expectedPickedQuantity: nonnegativePostgresInteger,
  /**
   * Immutable fulfilled portion of cumulative WMS picked progress. Older
   * commands omit this field and therefore retain the pre-cutover zero floor.
   */
  expectedFulfilledQuantity: nonnegativePostgresInteger.optional(),
  expectedLineQuantity: positiveInteger.optional(),
  /** Explicit durable missing-pick work; validated under the order lock by the owner. */
  pickCorrectionId: positiveInteger.optional(),
  pickCorrectionRevision: positiveInteger.optional(),
  targetStatus: z.enum(["pending", "in_progress", "completed", "short"]),
  targetPickedQuantity: nonnegativePostgresInteger,
  targetShortReason: nonblank(1000).nullable().optional(),
}).strict().superRefine((progress, context) => {
  if ((progress.pickCorrectionId === undefined) !== (progress.pickCorrectionRevision === undefined)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["pickCorrectionRevision"],
      message: "Corrective picks require both the correction ID and its authorized revision" });
  }
  const fulfilledQuantity = progress.expectedFulfilledQuantity ?? 0;
  if (fulfilledQuantity > progress.expectedPickedQuantity && !progress.pickCorrectionId) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["expectedFulfilledQuantity"],
      message: "expectedFulfilledQuantity cannot exceed expectedPickedQuantity",
    });
  }
  if (fulfilledQuantity > progress.targetPickedQuantity && !progress.pickCorrectionId) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["targetPickedQuantity"],
      message: "targetPickedQuantity cannot move below fulfilled custody",
    });
  }
  if (progress.targetShortReason != null && progress.targetStatus !== "short") {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["targetShortReason"],
      message: "targetShortReason is valid only for short progress",
    });
  }
});

export const canonicalAvailabilityClaimCommandSchema = z.object({
  orderId: positiveInteger,
  idempotencyKey: nonblank(120),
  actor: nonblank(100),
  reason: nonblank(1000),
  /**
   * Claim a shipped order's shipped-but-unrecorded units so a picker's
   * confirmation of that shipment can be recorded. Shipped orders are otherwise
   * not claimable.
   */
  recordConfirmedShipment: z.literal(true).optional(),
  confirmedShipmentOrderItemId: positiveInteger.optional(),
  confirmedShipmentCorrection: confirmedShipmentClaimFenceSchema.optional(),
}).strict().refine(command => (command.recordConfirmedShipment === true) === (command.confirmedShipmentOrderItemId !== undefined) && (command.recordConfirmedShipment === true) === (command.confirmedShipmentCorrection !== undefined), {
  path: ["confirmedShipmentOrderItemId"],
  message: "Confirmed-shipment claims require the exact correction order item",
});

export const canonicalAvailabilityClaimReleaseCommandSchema = z.object({
  orderId: positiveInteger,
  disposition: z.enum(["release", "cancel"]),
  expectedClaimId: positiveBigintString.optional(),
  expectedWarehouseStatus: nonblank(30).optional(),
  requireNoClaimableDemand: z.literal(true).optional(),
  idempotencyKey: nonblank(120),
  actor: nonblank(100),
  reason: nonblank(1000),
}).strict().superRefine((command, context) => {
  if (command.requireNoClaimableDemand === true) {
    if (command.expectedClaimId == null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expectedClaimId"],
        message: "expectedClaimId is required when claimable demand must be absent",
      });
    }
    if (command.expectedWarehouseStatus == null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expectedWarehouseStatus"],
        message: "expectedWarehouseStatus is required when claimable demand must be absent",
      });
    }
  }
});

export const canonicalAvailabilityClaimReplacementCommandSchema = z.object({
  orderId: positiveInteger,
  expectedClaimId: positiveBigintString,
  idempotencyKey: nonblank(120),
  actor: nonblank(100),
  reason: nonblank(1000),
  /**
   * Re-plan an unchanged-demand claim that was planned short, using supply that
   * arrived after it was claimed. Commits only when no line loses planned
   * quantity and total shortfall strictly drops; otherwise nothing changes.
   * Historical shipped-but-unrecorded demand requires explicit correction intent.
   */
  refreshSupply: z.literal(true).optional(),
  /** Same owner intent as a confirmed-shipment claim, never an ordinary supply refresh. */
  recordConfirmedShipment: z.literal(true).optional(),
  confirmedShipmentOrderItemId: positiveInteger.optional(),
  confirmedShipmentCorrection: confirmedShipmentClaimFenceSchema.optional(),
  /** Internal admission fence for a refresh triggered by a prepared warehouse scan. */
  pickingAssignmentRevision: nonnegativeBigintString.optional(),
}).strict().refine(command => command.pickingAssignmentRevision === undefined || command.refreshSupply === true, {
  path: ["pickingAssignmentRevision"],
  message: "The picker assignment fence applies only to supply refresh",
}).refine(command => command.recordConfirmedShipment === undefined || command.refreshSupply === true, {
  path: ["recordConfirmedShipment"],
  message: "Confirmed-shipment intent applies only to supply refresh",
}).refine(command => (command.recordConfirmedShipment === true) === (command.confirmedShipmentOrderItemId !== undefined) && (command.recordConfirmedShipment === true) === (command.confirmedShipmentCorrection !== undefined), {
  path: ["confirmedShipmentOrderItemId"],
  message: "Confirmed-shipment refresh requires the exact correction order item",
});

/**
 * A picker confirmed units of this order already shipped, but every unit of the
 * variant in its warehouse is reserved by orders that have not started picking.
 * Those units physically left that shared stock, so the lowest-priority (then
 * newest) such orders give up exactly the shortfall and are re-planned; this order is re-planned to own
 * what it shipped. All or nothing.
 */
export const canonicalAvailabilityClaimDisplacementCommandSchema = z.object({
  orderId: positiveInteger,
  expectedClaimId: positiveBigintString,
  orderItemId: positiveInteger,
  /** Units of the line that must be owned by the claim for the pick to record. */
  quantity: positiveBigintString,
  confirmedShipmentCorrection: confirmedShipmentClaimFenceSchema,
  idempotencyKey: nonblank(120),
  actor: nonblank(100),
  reason: nonblank(1000),
}).strict();

export const canonicalAvailabilityClaimOperationExecutionCommandSchema = z.object({
  claimId: positiveBigintString,
  operationKey: nonblank(300),
  idempotencyKey: nonblank(120),
  actor: nonblank(100),
  reason: nonblank(1000),
  work: assemblyWorkFenceSchema.optional(),
  /**
   * Optional reserve location selected by the warehouse worker (`R-11` instead of `R-10`)
   * when executing a queued replenishment case-break operation.
   */
  preferredSourceLocationId: positiveInteger.optional(),
}).strict();

export const canonicalAvailabilityClaimBuildHandoffCommandSchema = z.object({
  claimId: positiveBigintString,
  operationKey: nonblank(300),
  idempotencyKey: nonblank(120),
  actor: nonblank(100),
  reason: nonblank(1000),
  work: assemblyWorkRouteSchema.optional(),
}).strict();

const canonicalAvailabilityClaimPickCommandBaseSchema = z.object({
  claimId: positiveBigintString,
  orderItemId: positiveInteger,
  warehouseLocationId: positiveInteger,
  quantity: positiveBigintString,
  idempotencyKey: nonblank(120),
  actor: nonblank(100),
  reason: nonblank(1000),
  /**
   * Runtime picker materialization to commit beside claim, inventory, and COGS
   * evidence. It remains optional for inactive claim-only simulations and
   * repository tests; the authority-aware picker boundary requires it.
   */
  wmsProgress: canonicalWmsPickProgressSchema.optional(),
  /** Server-owned WMS command evidence, never accepted from picker HTTP input. */
  pickingAssignmentRevision: nonnegativeBigintString.optional(),
  assemblyWork: assemblyOutputPickFenceSchema.optional(),
  /**
   * Use recorded finished stock for the line instead of executing an untouched
   * package conversion. The inventory owner rechecks exact availability.
   */
  skipPackageConversions: z.literal(true).optional(),
  /**
   * Exact designated reserve location shown to the picker. When supplied,
   * conversion must not consume resources from a different location.
   */
  preferredConversionSourceLocationId: positiveInteger.optional(),
});

export const canonicalAvailabilityClaimPickCommandSchema = z.discriminatedUnion("locationStrategy", [
  canonicalAvailabilityClaimPickCommandBaseSchema.extend({
    locationStrategy: z.literal("strict"),
  }).strict(),
  canonicalAvailabilityClaimPickCommandBaseSchema.extend({
    locationStrategy: z.literal("reconcile_recorded_stock"),
  }).strict(),
  canonicalAvailabilityClaimPickCommandBaseSchema.extend({
    locationStrategy: z.literal("reconcile_picker_observation"),
    observation: z.object({
      kind: z.enum(["validated_item_scan", "picker_confirmed_physical_stock"]),
      observedPhysicalQty: positiveBigintString,
      locationCode: nonblank(50),
      deviceType: nonblank(50).optional(),
      sessionId: nonblank(120).optional(),
    }).strict(),
  }).strict(),
]).superRefine((command, context) => {
  if (command.assemblyWork && (command.locationStrategy !== "strict" || !command.wmsProgress || command.wmsProgress.expectedPickedQuantity !== 0)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["assemblyWork"], message: "Assembly output requires a strict, full-line WMS pick with no previous picked quantity" });
  }
  if (command.locationStrategy !== "reconcile_picker_observation") return;
  if (BigInt(command.observation.observedPhysicalQty) < BigInt(command.quantity)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["observation", "observedPhysicalQty"],
      message: "Observed physical quantity must cover the requested pick quantity",
    });
  }
});

export const canonicalAvailabilityClaimUnpickCommandSchema = z.object({
  claimId: positiveBigintString,
  orderItemId: positiveInteger,
  quantity: positiveBigintString,
  idempotencyKey: nonblank(120),
  actor: nonblank(100),
  reason: nonblank(1000),
  wmsProgress: canonicalWmsPickProgressSchema.optional(),
  /** Server-owned WMS command evidence, never accepted from picker HTTP input. */
  pickingAssignmentRevision: nonnegativeBigintString.optional(),
}).strict();

export const canonicalAvailabilityCycleCountReconciliationCommandSchema = z.object({
  cycleCountId: positiveInteger,
  cycleCountItemId: positiveInteger,
  productVariantId: positiveInteger,
  warehouseLocationId: positiveInteger,
  countedQty: nonnegativePostgresInteger,
  reasonCode: nonblank(50),
  actor: nonblank(100),
  reason: nonblank(1000),
}).strict();

export const canonicalAvailabilityCycleCountReconciliationResultSchema = z.object({
  outcome: z.literal("cycle_count_reconciled"),
  cycleCountId: positiveInteger,
  cycleCountItemId: positiveInteger,
  productVariantId: positiveInteger,
  warehouseLocationId: positiveInteger,
  quantityBefore: nonnegativePostgresInteger,
  quantityAfter: nonnegativePostgresInteger,
  quantityDelta: postgresInteger,
  adjustmentTransactionId: positiveInteger.nullable(),
  displacedOrderIds: z.array(positiveInteger).max(1000),
  idempotentReplay: z.boolean(),
}).strict();

export const canonicalAvailabilityClaimPickResultSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("picked"),
    claimId: positiveBigintString,
    claimLineId: positiveBigintString,
    orderId: positiveInteger,
    orderItemId: positiveInteger,
    warehouseLocationIds: z.array(positiveInteger).min(1).max(1000),
    quantity: positiveBigintString,
    reconciledQuantity: nonnegativeBigintString,
    totalCostMills: nonnegativeBigintString,
    idempotentReplay: z.boolean(),
  }).strict(),
  z.object({
    outcome: z.literal("unpicked"),
    claimId: positiveBigintString,
    claimLineId: positiveBigintString,
    orderId: positiveInteger,
    orderItemId: positiveInteger,
    warehouseLocationIds: z.array(positiveInteger).min(1).max(1000),
    quantity: positiveBigintString,
    reservationRestored: z.boolean(),
    totalCostMills: nonnegativeBigintString,
    idempotentReplay: z.boolean(),
  }).strict(),
  z.object({
    outcome: z.literal("picked_with_observation"),
    claimId: positiveBigintString,
    claimLineId: positiveBigintString,
    orderId: positiveInteger,
    orderItemId: positiveInteger,
    warehouseLocationIds: z.array(positiveInteger).length(1),
    quantity: positiveBigintString,
    reconciledQuantity: positiveBigintString,
    recordedReconciledQuantity: nonnegativeBigintString,
    observedRelocatedQuantity: positiveBigintString,
    inventoryReviewId: positiveInteger,
    observationKind: z.enum(["validated_item_scan", "picker_confirmed_physical_stock"]),
    totalCostMills: nonnegativeBigintString,
    idempotentReplay: z.boolean(),
  }).strict(),
]);

export const canonicalAvailabilityClaimBuildHandoffResultSchema = z.object({
  outcome: z.literal("build_handed_off"),
  claimId: positiveBigintString,
  claimOperationId: positiveBigintString,
  operationKey: nonblank(300),
  buildOrderId: positiveInteger,
  buildSystemNumber: nonblank(40),
  adoptedReservationQty: positiveBigintString,
  idempotentReplay: z.boolean(),
  workTaskId: workEvidenceIdSchema.optional(),
}).strict();

export const canonicalAvailabilityClaimOperationExecutionResultSchema = z.object({
  outcome: z.literal("executed"),
  claimId: positiveBigintString,
  claimOperationId: positiveBigintString,
  operationKey: nonblank(300),
  outputResourceId: positiveBigintString,
  producedQty: positiveBigintString,
  committedQty: positiveBigintString,
  surplusQty: nonnegativeBigintString,
  totalInputCostMills: nonnegativeBigintString,
  idempotentReplay: z.boolean(),
}).strict();

export const canonicalAvailabilityClaimResultSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("no_claim_required"),
    orderId: positiveInteger,
    idempotentReplay: z.boolean(),
  }).strict(),
  z.object({
    outcome: z.literal("claimed"),
    claimId: z.string().regex(/^[1-9][0-9]*$/),
    claimKey: nonblank(200),
    orderId: positiveInteger,
    revision: positiveInteger,
    runtimeAuthorityRevision: z.string().regex(/^[1-9][0-9]*$/),
    plan: claimPlanSchema,
    idempotentReplay: z.boolean(),
  }).strict(),
  z.object({
    outcome: z.literal("released"),
    claimId: z.string().regex(/^[1-9][0-9]*$/),
    claimKey: nonblank(200),
    orderId: positiveInteger,
    status: z.enum(["released", "cancelled"]),
    releasedResourceQty: z.string().regex(/^(0|[1-9][0-9]*)$/),
    releasedLotQty: z.string().regex(/^(0|[1-9][0-9]*)$/),
    idempotentReplay: z.boolean(),
  }).strict(),
]);

export const canonicalAvailabilityClaimReplacementResultSchema = z.object({
  outcome: z.literal("replaced"),
  orderId: positiveInteger,
  supersededClaimId: positiveBigintString,
  supersededClaimKey: nonblank(200),
  supersededRevision: positiveInteger,
  replacementClaim: z.object({
    claimId: positiveBigintString,
    claimKey: nonblank(200),
    revision: positiveInteger,
    runtimeAuthorityRevision: positiveBigintString,
    plan: claimPlanSchema,
  }).strict(),
  releasedResourceQty: nonnegativeBigintString,
  releasedLotQty: nonnegativeBigintString,
  idempotentReplay: z.boolean(),
}).strict();

export const canonicalAvailabilityClaimDisplacementResultSchema = canonicalAvailabilityClaimReplacementResultSchema.extend({
  /** Orders whose unstarted claims gave up stock; empty on an idempotent replay. */
  displacedOrderIds: z.array(positiveInteger).max(1000),
}).strict();

export const canonicalAvailabilityReservationStatusCommandSchema = z.object({
  orderId: positiveInteger,
}).strict();

const canonicalAvailabilityReservationStatusResourceSchema = z.object({
  claimResourceId: positiveBigintString,
  consumerOperationKey: nonblank(300).nullable(),
  producerOperationKey: nonblank(300).nullable(),
  warehouseId: positiveInteger,
  warehouseLocationId: positiveInteger,
  inventoryLevelId: positiveInteger,
  sourceVariantId: positiveInteger,
  claimedQty: positiveBigintString,
  releasedQty: nonnegativeBigintString,
  consumedQty: nonnegativeBigintString,
  pickedQty: nonnegativeBigintString,
  openQty: nonnegativeBigintString,
}).strict();

const canonicalAvailabilityReservationStatusOperationSchema = z.object({
  claimOperationId: positiveBigintString,
  operationKey: nonblank(300),
  parentOperationKey: nonblank(300).nullable(),
  warehouseId: positiveInteger,
  operationType: z.enum(["break_pack", "assemble_pack", "directed_conversion", "component_build"]),
  authorityId: positiveInteger,
  inputs: z.array(z.object({
    sourceVariantId: positiveInteger,
    requiredQty: positiveBigintString,
  }).strict()).min(1),
  destinationVariantId: positiveInteger,
  plannedExecutions: positiveBigintString,
  executedExecutions: nonnegativeBigintString,
  releasedExecutions: nonnegativeBigintString,
  remainingExecutions: nonnegativeBigintString,
  outputQty: positiveBigintString,
  committedOutputQty: positiveBigintString,
  outputLocationId: positiveInteger.nullable(),
  status: z.enum(["pending", "ready", "executing", "completed", "released", "failed"]),
  buildHandoff: z.object({
    buildHandoffId: positiveBigintString,
    buildOrderId: positiveInteger,
    buildSystemNumber: nonblank(40),
    status: z.enum(["handed_off", "completed", "cancelled"]),
    adoptedReservationQty: positiveBigintString,
  }).strict().nullable(),
}).strict();

const canonicalAvailabilityReservationStatusLineSchema = z.object({
  claimLineId: positiveBigintString,
  lineKey: nonblank(200),
  orderItemId: positiveInteger,
  sku: nonblank(100),
  targetVariantId: positiveInteger,
  requestedQty: positiveBigintString,
  plannedQty: nonnegativeBigintString,
  shortfallQty: nonnegativeBigintString,
  releasedTargetQty: nonnegativeBigintString,
  consumedTargetQty: nonnegativeBigintString,
  pickedTargetQty: nonnegativeBigintString,
  openPlannedQty: nonnegativeBigintString,
  resources: z.array(canonicalAvailabilityReservationStatusResourceSchema),
  operations: z.array(canonicalAvailabilityReservationStatusOperationSchema),
}).strict();

/**
 * Exact read model for canonical order ownership. Quantities remain decimal
 * strings so PostgreSQL bigint evidence is never rounded by JSON consumers.
 */
export const canonicalAvailabilityReservationStatusProjectionSchema = z.object({
  schemaVersion: z.literal("inventory_availability_reservation_status_v1"),
  authority: z.literal("canonical"),
  authorityRevision: positiveBigintString,
  activationRunId: positiveBigintString,
  orderId: positiveInteger,
  claim: z.object({
    claimId: positiveBigintString,
    claimKey: nonblank(200),
    revision: positiveInteger,
    activationRunId: positiveBigintString,
    runtimeAuthorityRevision: positiveBigintString,
    planStatus: z.enum(["satisfied", "partial"]),
    scope: fulfillmentScopeSchema,
    planHash: z.string().regex(/^[0-9a-f]{64}$/),
    snapshotFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    lines: z.array(canonicalAvailabilityReservationStatusLineSchema),
  }).strict().nullable(),
}).strict();

export type CanonicalAvailabilityClaimCommand = z.infer<
  typeof canonicalAvailabilityClaimCommandSchema
>;
export type CanonicalAvailabilityClaimResult = z.infer<
  typeof canonicalAvailabilityClaimResultSchema
>;
export type CanonicalAvailabilityClaimReleaseCommand = z.infer<
  typeof canonicalAvailabilityClaimReleaseCommandSchema
>;
export type CanonicalAvailabilityClaimReplacementCommand = z.infer<
  typeof canonicalAvailabilityClaimReplacementCommandSchema
>;
export type CanonicalAvailabilityClaimDisplacementCommand = z.infer<
  typeof canonicalAvailabilityClaimDisplacementCommandSchema
>;
export type CanonicalAvailabilityClaimDisplacementResult = z.infer<
  typeof canonicalAvailabilityClaimDisplacementResultSchema
>;
export type CanonicalAvailabilityClaimReplacementResult = z.infer<
  typeof canonicalAvailabilityClaimReplacementResultSchema
>;
export type CanonicalAvailabilityClaimOperationExecutionCommand = z.infer<
  typeof canonicalAvailabilityClaimOperationExecutionCommandSchema
>;
export type CanonicalAvailabilityClaimOperationExecutionResult = z.infer<
  typeof canonicalAvailabilityClaimOperationExecutionResultSchema
>;
export type CanonicalAvailabilityClaimBuildHandoffCommand = z.infer<
  typeof canonicalAvailabilityClaimBuildHandoffCommandSchema
>;
export type CanonicalAvailabilityClaimBuildHandoffResult = z.infer<
  typeof canonicalAvailabilityClaimBuildHandoffResultSchema
>;
export type CanonicalAvailabilityClaimPickCommand = z.infer<
  typeof canonicalAvailabilityClaimPickCommandSchema
>;
export type CanonicalAvailabilityClaimUnpickCommand = z.infer<
  typeof canonicalAvailabilityClaimUnpickCommandSchema
>;
export type CanonicalAvailabilityClaimPickResult = z.infer<
  typeof canonicalAvailabilityClaimPickResultSchema
>;
export type CanonicalAvailabilityCycleCountReconciliationCommand = z.infer<
  typeof canonicalAvailabilityCycleCountReconciliationCommandSchema
>;
export type CanonicalAvailabilityCycleCountReconciliationResult = z.infer<
  typeof canonicalAvailabilityCycleCountReconciliationResultSchema
>;
export type CanonicalAvailabilityReservationStatusCommand = z.infer<
  typeof canonicalAvailabilityReservationStatusCommandSchema
>;
export type CanonicalAvailabilityReservationStatusProjection = z.infer<
  typeof canonicalAvailabilityReservationStatusProjectionSchema
>;
