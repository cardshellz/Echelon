import { emitWorkflowEvent, newWorkflowAttemptId } from "../../../platform/observability/workflow-events";
import { preparePickingCommand, pickingCommandKey, pickingCommandBeforeItem, readPickingCommand,
  freezeCanonicalPickingRequest, commitPickingReceipt, deliverPickingFollowup, pendingPickingCommandKeys,
  type PickingCommandReconciliationResult,
  type PickingCommandRecord, pickingReceiptItemSchema, executePickingCommand, assertCurrentPickingAssignment, preparedPickingAssignmentRevision, requirePreparedPickingAssignment } from "../../wms/picking-execution.api";
import { createPickingCommandLog } from "../../wms/picking-execution.api";
import { selectPickingSource, PickingSourcePlanError, type PickingSourcePlan } from "@shared/picking-source-plan";
import { sortByWalkPath } from "@shared/warehouse/walk-path";
import { reconcileWmsPickingProgress, UNMAPPED_LINE_MISSING_VARIANT } from "../../wms/picking-execution.api";
import { isUnmappedOrderLine } from "@shared/unmapped-order-line";
import { validatePickerOrder } from "@shared/types/picker-order";
import { pickingInventoryContextSchema, type PickingInventoryContext } from "@shared/types/picking-inventory-context";
import { pickingCommandSchema, foundOnShelfObservationSchema, type FoundOnShelfObservation } from "@shared/types/picking-command";
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalAvailabilityClaimPickCommandSchema, canonicalAvailabilityClaimUnpickCommandSchema, canonicalAvailabilityClaimPickResultSchema } from "@shared/types/inventory-availability-claims";
import { eq, and, inArray, sql } from "drizzle-orm";
import { IntegrityError, NotFoundError, ValidationError } from "../../../../shared/errors";
import { AuditLogger, persistAuditEvent } from "../../../infrastructure/auditLogger";
import { adjustOrReconcileStock, FreezeViolationError, type AdjustOrReconcileStockParams } from "../../inventory/adjust-stock.api";
import {
  cancelShipmentBlockingReplenTasksForOrderInInventory,
  createDraftDiscrepancyCycleCountInInventory,
  createInProgressShortPickSpotCountInInventory,
  finalizeShortPickSpotCountInInventory,
} from "../../inventory/cross-module-inventory-mutations.api";
import {
  updateAutoFixedPickProductLocationInTx,
  insertAutoFixedPickProductLocationInTx,
} from "../../warehouse/cross-module-warehouse-mutations.api";
import {
  amendPreLabelShipmentItemsForShipPartialInWms,
  backfillPlannedShipmentItemPickLocationInWms,
  cancelOpenPreLabelShipmentsForOrderInWms,
  finalizePreLabelShipmentsForShipPartialInWms,
} from "../../wms/outbound-shipment-mutations.api";
import {
  clearWmsOrderAssignedPickerInWms,
  closeOrderShipmentBlockingAllocationExceptionsInWms,
  insertWmsAllocationExceptionReturningInWms,
  supersedePriorBlockingAllocationExceptionsInWms,
  transitionWmsOrderStatusByMatrixReturningInWms,
  updateDuplicateBlockingAllocationExceptionInWms,
} from "../../wms/wms-order-mutations.api";
import {
  enqueueShipStationHoldSyncRetry,
  enqueueShipStationShipmentCancelRetry,
  enqueueShipStationShipmentPushRetry,
} from "../../oms/webhook-retry.api";
import {
  inventoryLevels,
  warehouseLocations,
  warehouseSettings,
  productLocations,
  orderItems,
  orders,
  allocationExceptions,
  itemStatusEnum,
} from "@shared/schema";
import type {
  InventoryLevel,
  WarehouseLocation,
  WarehouseSettings,
  OrderItem,
  Order,
  ItemStatus,
  OrderStatus,
  ProductVariant,
} from "@shared/schema";
import {
  ensurePackPlan,
  isWmsCartonizationShadowEnabled,
} from "../../cartonization";
import {
  persistWmsOrderItemPickProgress,
  reopenShortWmsOrderItemsForRepick,
  setWmsOrderItemLocation,
} from "../../wms/order-intake-and-items.api";
import type {
  CanonicalClaimCursor,
  InventoryAvailabilityRuntimeClaimContext,
  InventoryAvailabilityRuntimeClaimExecutor,
} from "../../inventory-planning/inventory-availability-runtime-claim.service.api";
import {
  claimCanonicalOrderForConfirmedShipment,
  claimCanonicalOrderForPick,
  displaceClaimsForConfirmedShipment,
  refreshCanonicalClaimSupply,
} from "../../inventory-planning/inventory-availability-runtime-claim.service.api";
import { canonicalJson } from "@shared/utils/canonical-json";
import { requireCorrectivePick, PickCorrectionError, recordCorrectionEvent, correctionHash } from "../../wms/pick-corrections-and-holds.api";
import { planConfirmedPickShipment, type ConfirmedPickShipmentPlan } from "./confirmed-pick-shipment";
import { waitForPickFollowup } from "./pick-acknowledgment";
import type { PickingAssignmentSnapshot } from "@shared/types/picking-assignment-release";
import { releasePickingAssignment } from "./picking-assignment-release.service";
import { createPickingAssignmentReleaseRepository } from "../infrastructure/picking-assignment-release.repository";
import { logger as platformLogger } from "../../../platform/observability/logger";

type DrizzleDb = {
  select: (...args: any[]) => any;
  insert: (...args: any[]) => any;
  update: (...args: any[]) => any;
  delete: (...args: any[]) => any;
  execute: (query: any) => Promise<any>;
  transaction: <T>(fn: (tx: any) => Promise<T>) => Promise<T>;
};

type InventoryCore = {
  getLevel: (productVariantId: number, warehouseLocationId: number) => Promise<InventoryLevel | null>;
  getLevelsByVariant: (productVariantId: number) => Promise<InventoryLevel[]>;
  upsertLevel?: (productVariantId: number, warehouseLocationId: number) => Promise<InventoryLevel>;
  adjustLevel?: (levelId: number, deltas: Record<string, number | undefined>) => Promise<InventoryLevel>;
  adjustInventory: (params: {
    productVariantId: number;
    warehouseLocationId: number;
    qtyDelta: number;
    reason: string;
    userId?: string;
    // Required at runtime by the quantity ledger for standalone adjustments
    // (see pickerAdjustmentKey); optional here only to match the real type.
    commandKey?: string;
    pickerFoundStock?: AdjustOrReconcileStockParams["pickerFoundStock"];
    pickerCountBasis?: number;
  }) => Promise<unknown>;
  logTransaction: (txn: any) => Promise<unknown>;
  pickItem: (params: {
    productVariantId: number;
    warehouseLocationId: number;
    qty: number;
    orderId: number;
    orderItemId?: number;
    expectedPriorPickedQuantity?: number;
    userId?: string;
  }) => Promise<boolean>;
  unpickItem?: (params: {
    productVariantId: number;
    warehouseLocationId: number;
    qty: number;
    orderId: number;
    orderItemId?: number;
    userId?: string;
    reason?: string;
  }) => Promise<boolean>;
  getOrderItemPickedCostQuantity: (params: {
    orderId: number;
    orderItemId: number;
    productVariantId: number;
  }) => Promise<number>;
  withTx?: (tx: any) => InventoryCore;
};

type ReplenishmentService = {
  getReplenGuidance: (productVariantId: number, warehouseLocationId: number) => Promise<{ action: "replen_inline" | "short_pick_with_replen" | "true_short_pick"; source?: { locationCode: string; availableQty: number; variantSku: string; variantName: string } }>;
  listEligibleReplenSources?: (
    productVariantId: number,
    warehouseLocationId: number,
    qtyNeededOverride?: number,
    orderContext?: { orderId?: number | null; orderItemId?: number | null },
  ) => Promise<Array<{
    locationId: number;
    locationCode: string;
    variantId: number;
    variantSku: string | null;
    variantName: string | null;
    availableQty: number;
    unitsPerVariant: number;
    qtySourceUnits: number;
    qtyTargetUnits: number;
    replenMethod: string;
  }>>;
  loadActiveClaimConversionSource?: (
    orderId: number | null | undefined,
    orderItemId: number | null | undefined,
    pickVariantId: number,
  ) => Promise<{
    claimId?: string;
    operationKey?: string;
    warehouseId?: number | null;
    outputLocationId?: number | null;
    committedOutputQty?: number;
    locationId: number;
    locationCode: string;
    variantId: number;
    variantSku: string | null;
    variantName: string | null;
    unitsPerVariant: number;
    destUnitsPerVariant?: number;
    destProductId?: number | null;
    claimedQty: number;
    freeQty: number;
    outputQty: number;
    replenMethod: string;
    executionMode?: "inline" | "queue";
    shouldAutoExecute?: boolean;
  } | null>;
  loadActiveClaimInlineConversionSource?: (
    orderId: number | null | undefined,
    orderItemId: number | null | undefined,
    pickVariantId: number,
  ) => Promise<{
    locationId: number;
    locationCode: string;
    variantId: number;
    variantSku: string | null;
    variantName: string | null;
    unitsPerVariant: number;
    claimedQty: number;
    freeQty: number;
    outputQty: number;
    replenMethod: string;
    executionMode?: "inline" | "queue";
    shouldAutoExecute?: boolean;
  } | null>;
  syncQueuedClaimConversionTasks?: (filter?: {
    orderId?: number | null;
    orderItemId?: number | null;
    warehouseId?: number | null;
    toLocationId?: number | null;
    pickProductVariantId?: number | null;
    limit?: number;
  }) => Promise<{
    createdTaskIds: number[];
    existingTaskIds: number[];
    cancelledRedundantTaskIds: number[];
  }>;
  resolveDedicatedReplenBin?: (productVariantId: number, warehouseLocationId: number) => Promise<{ locationId: number; locationCode: string } | null>;
  checkAndTriggerAfterPick: (productVariantId: number, warehouseLocationId: number, triggeredBy?: string, context?: ReplenOrderContext) => Promise<any>;
  checkReplenNeeded: (productVariantId: number, warehouseLocationId: number, options?: { forceWhenAtOrBelowZero?: boolean; currentQtyOverride?: number; minDestinationQty?: number }) => Promise<{ needed: boolean; stockout: boolean; sourceLocationId?: number | null; sourceLocationCode: string | null; sourceVariantId?: number | null; sourceVariantSku: string | null; sourceVariantName: string | null; qtySourceUnits?: number; qtyTargetUnits: number; [key: string]: any }>;
  predictReplenAfterPick: (
    productVariantId: number,
    warehouseLocationId: number,
    pickedQty: number,
    orderContext?: { orderId?: number | null; orderItemId?: number | null },
    readScope?: object,
  ) => Promise<{
    systemQty: number;
    postPickQty: number;
    triggerValue: number | null;
    replenNeeded: boolean;
    replenMethod: string;
    autoReplen: number;
    stockout: boolean;
    executionMode: string;
    sourceLocationId?: number | null;
    sourceLocationCode: string | null;
    sourceQty: number;
    sourceVariantName: string | null;
    qtySourceUnits?: number;
    qtyTargetUnits?: number;
    availableSources?: Array<{
      locationId: number;
      locationCode: string;
      variantId: number;
      variantSku: string | null;
      variantName: string | null;
      availableQty: number;
      unitsPerVariant: number;
      qtySourceUnits: number;
      qtyTargetUnits: number;
      replenMethod: string;
    }>;
    existingTaskId: number | null;
    existingTaskStatus: string | null;
    existingTaskExecutionMode: string | null;
    existingTaskBlocksShipment: boolean;
  } | null>;
  createAndExecuteReplen: (pickVariantId: number, toLocationId: number, userId?: string, context?: ReplenOrderContext) => Promise<{ task: any; moved: number } | null>;
  ensureQueuedReplenForShortPick: (pickVariantId: number, toLocationId: number, userId?: string, context?: ReplenOrderContext) => Promise<{ task: any; moved: number; guidance?: any } | null>;
  recordSourceEmptyBlocker: (params: {
    pickVariantId: number;
    pickLocationId: number;
    orderId: number;
    orderItemId: number;
    orderNumber?: string | null;
    sku?: string | null;
    sourceLocationCode?: string | null;
    userId?: string;
  }) => Promise<any>;
};

type ReplenOrderContext = {
  operationKey?: string;
  orderId?: number | null;
  orderItemId?: number | null;
  orderNumber?: string | null;
  blocksShipment?: boolean;
  forceWhenAtOrBelowZero?: boolean;
  triggeredBy?: string;
  preferredSourceLocationId?: number | null;
  minDestinationQty?: number | null;
  queueOnly?: boolean;
};

interface PickingReservationPort {
  reserveOrder?: (orderId: number, userId?: string) => Promise<unknown>;
  releaseOrderReservation: (
    orderId: number,
    reason: string,
    userId?: string,
    options?: { disposition?: "release" | "cancel" },
  ) => Promise<{
    released: number;
    failed: Array<{ sku: string; orderItemId: number; reason: string }>;
  }>;
  releaseOrderItemReservation?: (params: {
    orderId: number;
    orderItemId: number;
    quantity: number;
    sourceEventId: string;
    reason: string;
    userId?: string;
    deferChannelSync?: boolean;
  }) => Promise<unknown>;
  reconcileCycleCountInventory?: (command: {
    cycleCountId: number;
    cycleCountItemId: number;
    productVariantId: number;
    warehouseLocationId: number;
    countedQty: number;
    reasonCode: string;
    actor: string;
    reason: string;
  }) => Promise<{
    quantityBefore: number;
    quantityAfter: number;
    quantityDelta: number;
    displacedOrderIds: number[];
  }>;
}

/** Minimal storage interface — only the methods picking needs. */
type Storage = {
  getOrderItemById: (id: number) => Promise<OrderItem | undefined>;
  updateOrderItemStatus: (id: number, status: ItemStatus, pickedQty?: number, shortReason?: string, expectedCurrentStatus?: ItemStatus) => Promise<OrderItem | null>;
  getProductVariantBySku: (sku: string) => Promise<any | undefined>;
  getProductVariantById: (id: number) => Promise<any | undefined>;
  getProductVariantsByProductId: (productId: number) => Promise<any[]>;
  getBinLocationFromInventoryBySku: (sku: string) => Promise<{ location: string; zone: string; barcode: string | null; imageUrl: string | null } | undefined>;
  getScanDisplayBySkus: (skus: readonly string[]) => Promise<Map<string, { barcode: string | null; imageUrl: string | null }>>;
  createPickingLog: (log: any) => Promise<any>;
  updateOrderProgress: (orderId: number, postPickStatus?: string) => Promise<Order | null>;
  claimOrder: (orderId: number, pickerId: string) => Promise<Order | null>;
  updateOrderStatus: (orderId: number, status: OrderStatus) => Promise<Order | null>;
  getOrderById: (id: number) => Promise<Order | undefined>;
  getOrderItems: (orderId: number) => Promise<OrderItem[]>;
  getUser: (id: string) => Promise<any | undefined>;
  getInventoryLevelsByProductVariantId: (id: number) => Promise<any[]>;
  getAllWarehouseLocations: () => Promise<WarehouseLocation[]>;
  getWarehouseLocationById?: (id: number) => Promise<WarehouseLocation | undefined>;
  getPickQueueOrders: () => Promise<any[]>;
  getActiveReplenTierDefaults: () => Promise<any[]>;
  getActiveReplenRules: () => Promise<any[]>;
  getChannelById: (id: number) => Promise<any | undefined>;
  getAllWarehouseSettings: () => Promise<WarehouseSettings[]>;
  resolveException?: (orderId: number, resolution: string, resolvedBy: string, notes?: string) => Promise<Order | null>;
};

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export type PickInventoryContext = PickingInventoryContext;

export type PickItemResult =
  | { success: true; item: OrderItem; inventory: PickInventoryContext; followupPending?: boolean; message?: string }
  | {
      success: false;
      error: string;
      message: string;
      locationId?: number | null;
      locationCode?: string | null;
      systemQty?: number;
      foundOnShelfObservation?: FoundOnShelfObservation;
    };

export type UnpickItemResult =
  | { success: true; item: OrderItem; inventory: PickInventoryContext; followupPending?: boolean; message?: string }
  | { success: false; error: string; message: string };

export type BinCountResult = {
  success: true;
  systemQtyBefore: number;
  actualBinQty: number;
  adjustment: number;
  replenTriggered: boolean;
  replenTaskStatus: string | null;
  replenFailReason: string | null;
  inferredReplen: boolean; // legacy response field; picker bin counts no longer infer replen
  inferredReplenMoved: number | null;
};

type InventoryAutoResolved = {
  code: "picker_scan_bin_shortage" | "picker_confirmed_bin_shortage";
  adjustment: number;
  systemQtyBefore: number;
  pickedQty: number;
  message: string;
};

type PrePickReplenResult = {
  task: any;
  moved: number;
};

type DeductInventoryResult =
  | {
      success: true;
      noVariant?: undefined;
      productVariantId: number;
      locationId: number;
      locationCode: string;
      systemQtyAfter: number;
      autoResolved?: InventoryAutoResolved;
      prePickReplen?: PrePickReplenResult;
      authority?: "legacy" | "canonical";
      reviewRecorded?: boolean;
    }
  | {
      success: false;
      error: string;
      message: string;
      productVariantId: number;
      locationId: number | null;
      locationCode: string | null;
      systemQty: number;
      pickerBlocking?: boolean;
      shipmentBlocking?: boolean;
    }
  | {
      success: true;
      noVariant: true;
      productVariantId: 0;
      locationId: 0;
      locationCode: null;
      systemQtyAfter: 0;
    };

type PickProgressAtomicResult = {
  item: OrderItem;
  deductResult: DeductInventoryResult | null;
  idempotentReplay: boolean;
};

const physicalDeductionReceiptSchema = z.union([
  z.object({ success: z.literal(true), productVariantId: z.number().int().positive(), locationId: z.number().int().positive(),
    locationCode: z.string().min(1), systemQtyAfter: z.number().int().nonnegative(), noVariant: z.undefined().optional(),
    authority: z.enum(["legacy","canonical"]).optional(), reviewRecorded: z.boolean().optional(),
    autoResolved: z.object({ code: z.enum(["picker_scan_bin_shortage","picker_confirmed_bin_shortage"]), adjustment: z.number().int(),
      systemQtyBefore: z.number().int().nonnegative(), pickedQty: z.number().int().positive(), message: z.string() }).strict().optional(),
    prePickReplen: z.object({ task: z.object({ id: z.number().int().positive(), status: z.string(), qtyTargetUnits: z.number().int().nonnegative() }).passthrough(),
      moved: z.number().int().nonnegative() }).strict().optional() }).strict(),
  z.object({ success: z.literal(true), noVariant: z.literal(true), productVariantId: z.literal(0), locationId: z.literal(0),
    locationCode: z.null(), systemQtyAfter: z.literal(0) }).strict(),
]).nullable();
const committedPickingResultSchema = z.object({ success: z.literal(true), item: pickingReceiptItemSchema,
  inventory: pickingInventoryContextSchema, followupPending: z.boolean().optional(), message: z.string().optional() }).strict();
const storedPickParamsSchema = pickingCommandSchema.extend({ userId: z.string().optional(), deviceType: z.string().optional(),
  sessionId: z.string().optional(), pickCorrectionId: z.number().int().positive().optional(), pickCorrectionRevision: z.number().int().nonnegative().optional() });

type CanonicalPickTarget = {
  warehouseId: number | null;
  productVariantId: number;
  locationId: number;
  locationCode: string;
};

export type ResolveAllocationResult =
  | {
      success: true;
      item: OrderItem;
      exception: any;
      selectedLocation: { id: number; code: string; zone: string | null };
      autoFixedSetup: boolean;
      reviewNeeded: boolean;
    }
  | {
      success: false;
      error: string;
      message: string;
      exception?: any;
    };

export type ReplenSourceEmptyResult = {
  success: true;
  orderItemId: number;
  taskId: number;
  status: string;
};

export type CloseShipmentBlockersResult = {
  allocationExceptionsClosed: number;
  replenTasksClosed: number;
};

type BlockingAllocationExceptionInput = {
  item: OrderItem;
  order?: Order;
  productVariantId: number | null;
  exceptionType: string;
  requestedQty: number;
  selectedLocationId?: number | null;
  selectedLocationCode?: string | null;
  reviewReason: string;
  metadata?: Record<string, any>;
};

type BlockingAllocationExceptionResult = {
  exception: any;
  created: boolean;
};

export type PickQueueOrder = Omit<Order, "orderEditOperationId"> & { orderEditLocked: boolean; items: Array<OrderItem & { sourcePlan: PickingSourcePlan }>; pickerName: string | null; c2pMs: number | null; channelName: string | null; channelProvider: string | null };

function emptyPickInventoryContext(sku: string): PickInventoryContext {
  return {
    deducted: false,
    systemQtyAfter: null,
    locationId: null,
    locationCode: null,
    sku,
    binCountNeeded: false,
    resolution: {
      autoResolved: false,
      code: null,
      reviewRequired: false,
      pickerBlocking: false,
      shipmentBlocking: false,
      message: null,
    },
    replen: {
      triggered: false,
      taskId: null,
      taskStatus: null,
      autoExecuted: false,
      autoExecutedMoved: null,
      autoExecutedMovedBaseUnits: null,
      autoExecutedMovedUom: null,
      autoExecutedFailed: false,
      autoExecuteFailReason: null,
      stockout: false,
      sourceLocationCode: null,
      sourceVariantSku: null,
      sourceVariantName: null,
      qtyToMove: null,
    },
  };
}

function canonicalPickerActor(userId?: string): string {
  const actor = String(userId ?? "").trim();
  return actor || "system:inventory-picker-runtime";
}

/**
 * Idempotency labels per pick strategy. Canonical claim keys allow at most
 * CANONICAL_CLAIM_IDEMPOTENCY_KEY_MAX characters, and the key is
 * "inventory-picker-runtime:<label>:<64 hex>". Labelling the observation
 * strategy "pick-reconcile_picker_observation" produced 123 characters, so the
 * claim command failed validation and that reconciliation never ran (picks whose
 * stock was booked in another bin failed with "Canonical claim command failed
 * application validation"). Existing labels are kept so replay keys are stable;
 * the observation key never committed, so changing it cannot break a replay.
 */
const PICK_KEY_OPERATION = {
  strict: "pick-strict",
  reconcile_recorded_stock: "pick-reconcile_recorded_stock",
  reconcile_picker_observation: "pick-observed",
} as const;
export const CANONICAL_CLAIM_IDEMPOTENCY_KEY_MAX = 120;

function canonicalPickerCommandKey(
  operation: string,
  evidence: Readonly<Record<string, unknown>>,
): string {
  const digest = createHash("sha256")
    .update(canonicalJson({ operation, evidence }), "utf8")
    .digest("hex");
  return `inventory-picker-runtime:${operation}:${digest}`;
}

const INVENTORY_COMMAND_KEY_MAX = 200;

/**
 * Inventory command key for a stock adjustment made while handling a picker
 * request. The quantity ledger refuses any standalone adjustment without one
 * (QUANTITY_COMMAND_KEY_REQUIRED), and it must be stable so a retried request
 * replays the adjustment instead of applying it twice. Uses the picker
 * command's own key when the request has one, suffixed per operation so it
 * never collides with the pick's key; otherwise derives one from the
 * operation's evidence.
 */
export function pickerAdjustmentKey(
  operation: string,
  commandKey: string | undefined,
  evidence: Readonly<Record<string, unknown>>,
): string {
  const ownKey = commandKey?.trim();
  if (ownKey) {
    const key = `${ownKey}:${operation}`;
    if (key.length <= INVENTORY_COMMAND_KEY_MAX) return key;
  }
  return canonicalPickerCommandKey(operation, { commandKey: ownKey || null, ...evidence });
}

/** The replen hint the gun renders for a pending line, built from its prediction. */
function pickerReplenPrediction(prediction: any) {
  return {
    systemQty: prediction.systemQty,
    postPickQty: prediction.postPickQty,
    triggerValue: prediction.triggerValue,
    replenNeeded: prediction.replenNeeded,
    replenMethod: prediction.replenMethod,
    autoReplen: prediction.autoReplen,
    sourceLocationId: prediction.replenNeeded ? prediction.sourceLocationId ?? null : null,
    sourceLocationCode: prediction.replenNeeded ? prediction.sourceLocationCode : null,
    sourceQty: prediction.replenNeeded ? prediction.sourceQty : 0,
    sourceVariantName: prediction.replenNeeded ? prediction.sourceVariantName : null,
    qtySourceUnits: prediction.replenNeeded ? prediction.qtySourceUnits ?? 0 : 0,
    qtyTargetUnits: prediction.replenNeeded ? prediction.qtyTargetUnits ?? 0 : 0,
    availableSources: prediction.replenNeeded ? prediction.availableSources ?? [] : [],
    existingTaskId: prediction.existingTaskId ?? null,
    existingTaskStatus: prediction.existingTaskStatus ?? null,
    existingTaskExecutionMode: prediction.existingTaskExecutionMode ?? null,
    existingTaskBlocksShipment: prediction.existingTaskBlocksShipment === true,
  };
}

/**
 * A missed-pick "Yes" records units ShipStation already shipped. Holds stop
 * future picking and shipping; they cannot un-ship units, so they must not stop
 * the record of them. A "No" corrective scan is a new physical pick and still
 * respects every hold.
 */
function recordsConfirmedShipment(input: { pickCorrectionId?: number; pickMethod?: string }): boolean {
  return Boolean(input.pickCorrectionId) && input.pickMethod === "missed_pick_confirmation";
}

/**
 * Says why a short line could not be re-reserved, so the reader knows what to
 * do. Only a genuine lack of free stock asks for a count or receipt.
 */
export function shortClaimMessage(declinedCode: string, sku: string, locationCode: string): string {
  switch (declinedCode) {
    case "CLAIM_SUPPLY_REFRESH_NO_IMPROVEMENT":
    case "CLAIM_SUPPLY_REFRESH_NOT_SHORT":
    case "CLAIM_DISPLACEMENT_NO_DONORS":
    case "CLAIM_DISPLACEMENT_INSUFFICIENT":
      return `Not enough stock is reserved for ${sku} on this order, and the system shows no free stock to reserve. `
        + `Count or receive ${locationCode}, then retry.`;
    case "CLAIM_DISPLACEMENT_SET_CHANGED":
      return `Stock for ${sku} changed while it was being reserved. It will be retried automatically.`;
    case "CLAIM_SUPPLY_REFRESH_PICK_IN_PROGRESS":
      return `${sku} cannot be re-reserved while another line of this order is partly picked. Finish or unpick that line, then retry.`;
    case "CLAIM_SUPPLY_REFRESH_LINE_REGRESSION":
      return `Re-reserving ${sku} would take stock from another line of this order. Review the order's reservation.`;
    case "CLAIM_SUPPLY_REFRESH_DEMAND_CHANGED":
      return `This order changed since it was reserved. Wait for the order update to finish, then retry ${sku}.`;
    case "REPLACEMENT_ORDER_NOT_CLAIMABLE":
      return `This order can no longer be reserved (cancelled or nothing left to ship), so ${sku} cannot be recorded here.`;
    default:
      return `Not enough stock is reserved for ${sku} on this order (${declinedCode}).`;
  }
}

function structuredErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function projectLockedPickProgress(beforeItem: OrderItem, row: Record<string, unknown>): OrderItem {
  const status = row.status;
  const pickedQuantity = Number(row.picked_quantity);
  if (!itemStatusEnum.includes(status as ItemStatus)
    || !Number.isSafeInteger(pickedQuantity)
    || pickedQuantity < 0) {
    throw new IntegrityError("Locked WMS pick progress is invalid", {
      reason: "locked_pick_progress_invalid",
      orderId: beforeItem.orderId,
      orderItemId: beforeItem.id,
      status,
      pickedQuantity: row.picked_quantity,
    });
  }
  return {
    ...beforeItem,
    status: status as ItemStatus,
    pickedQuantity,
    shortReason: typeof row.short_reason === "string" ? row.short_reason : null,
    pickedAt: row.picked_at instanceof Date ? row.picked_at : null,
  } as OrderItem;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

interface ChannelSyncLike {
  queueSyncAfterInventoryChange(variantId: number): Promise<void>;
}

interface CartonizationLike {
  ensurePackPlan(request: { wmsOrderId: number }): Promise<{ complete: boolean } | null>;
}


type ScanDisplay = { barcode: string | null; imageUrl: string | null };

/**
 * A pending line takes the catalog's current barcode and photo; a started line
 * keeps what it has and only fills gaps (the pre-#1672 rule).
 */
export function withScanDisplay<T extends { sku: string; status: string; barcode?: string | null; imageUrl?: string | null }>(
  item: T,
  display: ReadonlyMap<string, ScanDisplay>,
): T {
  const found = display.get(item.sku);
  if (!found) return item;
  const pending = item.status === "pending";
  return {
    ...item,
    barcode: (pending ? found.barcode || item.barcode : item.barcode || found.barcode) ?? null,
    imageUrl: (pending ? found.imageUrl || item.imageUrl : item.imageUrl || found.imageUrl) ?? null,
  };
}

/** Upper bound on one exception re-check pass; each order is a few short queries. */
const MAX_PICK_EXCEPTION_RECHECK_BATCH = 500;
const PICK_EXCEPTION_RECHECK_ACTOR = "system:pick-exception-recheck";

export interface ClearedPickExceptionTotals {
  /** Exception orders that passed the pre-filter and were evaluated. */
  checked: number;
  /** Moved on to the post-pick status (ready_to_ship by default). */
  released: number;
  /** A blocker remains; left in exception for a lead. */
  stillBlocked: number;
  /** Errored; retried on the next pass. */
  failed: number;
}

/**
 * Lookups shared by every line planned in ONE pick-queue read (or one
 * replen-bin hint request).
 *
 * Planning a line resolves its variant, that variant's stock levels and the
 * warehouse's locations. On a busy queue the same SKUs repeat across hundreds
 * of lines, and the whole location table was reloaded for every line, so the
 * read's cost grew with lines rather than with distinct SKUs.
 *
 * Create one per read and drop it afterwards; never keep it across reads.
 * Pick and claim commands do not use it and always read fresh.
 */
type PickPlanReadCache = {
  locations: Map<"all", Promise<WarehouseLocation[]>>;
  variants: Map<string, Promise<ProductVariant | undefined>>;
  levels: Map<number, Promise<InventoryLevel[]>>;
};

function createPickPlanReadCache(): PickPlanReadCache {
  return { locations: new Map(), variants: new Map(), levels: new Map() };
}

function shareWithinRead<K, T>(entries: Map<K, Promise<T>>, key: K, load: () => Promise<T>): Promise<T> {
  const shared = entries.get(key);
  if (shared) return shared;
  // A failed load is not kept, so the next line in the read tries again.
  const pending = load().catch((error) => {
    entries.delete(key);
    throw error;
  });
  entries.set(key, pending);
  return pending;
}

export class PickingUseCases {
  private readonly deliveringPickingFollowups = new Map<string, Promise<PickItemResult>>();

  constructor(
    private readonly db: DrizzleDb,
    private readonly inventoryCore: InventoryCore,
    private readonly replenishment: ReplenishmentService,
    private readonly storage: Storage,
    private readonly channelSync?: ChannelSyncLike,
    private readonly cartonization?: CartonizationLike,
    private readonly cartonizationShadowEnabled = false,
    private readonly runtimeClaimExecutor?: InventoryAvailabilityRuntimeClaimExecutor,
    private readonly assemblyWorkload?: { handedOffOrderIds(orders: readonly { id: number; items: OrderItem[] }[]): Promise<Set<number>> },
    private readonly clock: () => Date = () => new Date(),
    private readonly reservation?: PickingReservationPort,
  ) {}

  private async logRejectedPickCommand(params: {
    beforeItem: OrderItem;
    order?: Order;
    status: string;
    pickedQuantity?: number;
    shortReason?: string;
    pickMethod?: string;
    userId?: string;
    deviceType?: string;
    sessionId?: string;
    rejectionCode: string;
    message: string;
  }): Promise<void> {
    const currentPickedQuantity = params.beforeItem.pickedQuantity || 0;
    const actorId = params.userId || params.order?.assignedPickerId || undefined;

    try {
      const actor = actorId ? await this.storage.getUser(actorId) : null;

      await this.storage.createPickingLog({
        actionType: "pick_command_rejected",
        pickerId: actorId,
        pickerName: actor?.displayName || actor?.username || actorId,
        pickerRole: actor?.role,
        orderId: params.beforeItem.orderId,
        orderNumber: params.order?.orderNumber,
        orderItemId: params.beforeItem.id,
        productId: params.beforeItem.productId,
        sku: params.beforeItem.sku,
        itemName: params.beforeItem.name,
        locationCode: params.beforeItem.location,
        qtyRequested: params.beforeItem.quantity,
        qtyBefore: currentPickedQuantity,
        qtyAfter: currentPickedQuantity,
        qtyDelta: 0,
        reason: params.rejectionCode,
        notes: params.message,
        deviceType: params.deviceType || "desktop",
        sessionId: params.sessionId,
        pickMethod: params.pickMethod || "manual",
        itemStatusBefore: params.beforeItem.status,
        itemStatusAfter: params.beforeItem.status,
        metadata: {
          requested: {
            status: params.status,
            pickedQuantity: params.pickedQuantity ?? null,
            shortReason: params.shortReason ?? null,
            pickMethod: params.pickMethod ?? null,
          },
          before: {
            status: params.beforeItem.status,
            pickedQuantity: currentPickedQuantity,
            quantity: params.beforeItem.quantity,
            shortReason: params.beforeItem.shortReason ?? null,
          },
          rejectionCode: params.rejectionCode,
          message: params.message,
          commandUserId: params.userId ?? null,
        },
      });
    } catch (error: any) {
      platformLogger.warn("orders.picking_use_cases", { message: `[Pick] failed to log rejected pick command for item ${params.beforeItem.id}: ${error?.message || error}` });
    }
  }

  private countUomLabel(variant: any | null | undefined): string {
    const unitsPerVariant = Math.max(1, Number(variant?.unitsPerVariant ?? variant?.units_per_variant ?? 1));
    const hierarchyLevel = Number(variant?.hierarchyLevel ?? variant?.hierarchy_level ?? 0);
    const text = `${variant?.sku ?? ""} ${variant?.name ?? ""}`.toLowerCase();

    if (/\bpack\b/.test(text) || /(^|[-_\s])p\d+($|[-_\s])/.test(text)) return "packs";
    if (/\bbox\b/.test(text) || /(^|[-_\s])b\d+($|[-_\s])/.test(text)) return "boxes";
    if (/\bcase\b/.test(text) || /(^|[-_\s])c\d+($|[-_\s])/.test(text)) return "cases";
    if (hierarchyLevel === 1 && unitsPerVariant > 1) return "packs";
    if (hierarchyLevel === 2) return "boxes";
    if (hierarchyLevel >= 3) return "cases";
    return "units";
  }

  private isOpenBlockerUniqueViolation(error: any): boolean {
    return error?.code === "23505"
      && String(error?.constraint || error?.detail || error?.message || "").includes("allocation_exceptions_one_open_blocker_per_item_idx");
  }

  private readJsonb(value: any): Record<string, any> {
    if (!value) return {};
    if (typeof value === "object" && !Array.isArray(value)) return value;
    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }
    return {};
  }

  private async findCurrentBlockingAllocationException(orderItemId: number): Promise<any | null> {
    const result = await this.db.execute(sql`
      SELECT *
      FROM wms.allocation_exceptions
      WHERE order_item_id = ${orderItemId}
        AND status NOT IN ('resolved', 'resolved_inline', 'cancelled')
        AND (
          status = 'blocked'
          OR LOWER(COALESCE(metadata->>'shipmentBlocking', 'false')) = 'true'
        )
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `);
    return result.rows?.[0] ?? null;
  }

  private async createBlockingAllocationException(
    params: BlockingAllocationExceptionInput,
  ): Promise<BlockingAllocationExceptionResult> {
    const now = new Date();
    const metadata = {
      ...(params.metadata ?? {}),
      shipmentBlocking: true,
    };
    const selectedLocationId = params.selectedLocationId ?? null;
    const selectedLocationCode = params.selectedLocationCode ?? null;

    try {
      return await this.db.transaction(async (tx) => {
        const exactResult = await tx.execute(sql`
          SELECT id, metadata
          FROM wms.allocation_exceptions
          WHERE order_item_id = ${params.item.id}
            AND status NOT IN ('resolved', 'resolved_inline', 'cancelled')
            AND (
              status = 'blocked'
              OR LOWER(COALESCE(metadata->>'shipmentBlocking', 'false')) = 'true'
            )
            AND exception_type = ${params.exceptionType}
            AND COALESCE(selected_location_id, -1) = COALESCE(${selectedLocationId}::integer, -1)
            AND COALESCE(selected_location_code, '') = COALESCE(${selectedLocationCode}::text, '')
            AND COALESCE(review_reason, '') = ${params.reviewReason}::text
          ORDER BY created_at DESC, id DESC
          LIMIT 1
          FOR UPDATE
        `);

        const exact = exactResult.rows?.[0];
        if (exact) {
          const mergedMetadata = {
            ...this.readJsonb(exact.metadata),
            ...metadata,
            duplicateObservedAt: now.toISOString(),
          };
          const updated = await updateDuplicateBlockingAllocationExceptionInWms(tx, {
            exceptionId: Number(exact.id),
            requestedQty: params.requestedQty,
            mergedMetadataJson: JSON.stringify(mergedMetadata),
            now,
          });
          return { exception: updated.rows?.[0] ?? exact, created: false };
        }

        await supersedePriorBlockingAllocationExceptionsInWms(tx, {
          orderItemId: params.item.id,
          exceptionType: params.exceptionType,
          now,
        });

        const [exception] = await insertWmsAllocationExceptionReturningInWms(tx, {
          orderId: params.item.orderId,
          orderItemId: params.item.id,
          orderNumber: params.order?.orderNumber ?? null,
          sku: params.item.sku,
          productVariantId: params.productVariantId,
          exceptionType: params.exceptionType,
          status: "blocked",
          requestedQty: params.requestedQty,
          selectedLocationId,
          selectedLocationCode,
          resolution: null,
          autoFixedSetup: false,
          reviewReason: params.reviewReason,
          resolvedBy: null,
          resolvedAt: null,
          metadata,
        });

        return { exception, created: true };
      });
    } catch (error: any) {
      if (this.isOpenBlockerUniqueViolation(error)) {
        const existing = await this.findCurrentBlockingAllocationException(params.item.id);
        if (existing) return { exception: existing, created: false };
      }
      throw error;
    }
  }

  private async describeInlineReplenMove(
    task: any,
    fallbackPickVariantId: number,
    movedBaseUnits: number,
  ): Promise<{ pickQty: number; baseUnits: number; uom: string }> {
    const pickVariantId = Number(task?.pickProductVariantId ?? task?.pick_product_variant_id ?? fallbackPickVariantId);
    const sourceVariantId = Number(task?.sourceProductVariantId ?? task?.source_product_variant_id ?? 0);
    const replenMethod = task?.replenMethod ?? task?.replen_method ?? null;
    const qtySourceUnits = task?.qtySourceUnits ?? task?.qty_source_units ?? null;
    const pickVariant = pickVariantId
      ? await this.storage.getProductVariantById(pickVariantId).catch(() => null)
      : null;
    const pickUnits = Math.max(1, Number(pickVariant?.unitsPerVariant ?? pickVariant?.units_per_variant ?? 1));
    const isCaseBreak = replenMethod === "case_break" && sourceVariantId > 0 && sourceVariantId !== pickVariantId;

    const rawPickQty = isCaseBreak
      ? Math.floor(movedBaseUnits / pickUnits)
      : Number(qtySourceUnits ?? Math.floor(movedBaseUnits / pickUnits));
    const pickQty = Number.isFinite(rawPickQty) && rawPickQty >= 0 ? rawPickQty : 0;

    return {
      pickQty,
      baseUnits: movedBaseUnits,
      uom: this.countUomLabel(pickVariant),
    };
  }

  /**
   * Resolve an allocation/setup miss by accepting the bin the picker scanned or
   * typed. This deliberately does not pick inventory. It only turns a physical
   * bin confirmation into a picker-facing assignment and a durable exception
   * trail, with a narrowly scoped auto-fix when product-location setup is
   * clearly missing.
   */
  async resolveAllocationWithBin(orderItemId: number, params: {
    locationCode?: string;
    warehouseLocationId?: number;
    userId?: string;
    deviceType?: string;
    sessionId?: string;
  }): Promise<ResolveAllocationResult> {
    const [row] = await this.db
      .select({
        item: orderItems,
        order: orders,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .where(eq(orderItems.id, orderItemId))
      .limit(1);

    if (!row) {
      throw new ValidationError(`Order item ${orderItemId} was not found`);
    }

    const item = row.item as OrderItem;
    const order = row.order as Order;
    if (item.requiresShipping !== 1) {
      throw new ValidationError(`Order item ${orderItemId} does not require picking`);
    }
    if (order.warehouseStatus === "shipped" || order.warehouseStatus === "cancelled") {
      throw new ValidationError(`Cannot assign bin on ${order.warehouseStatus} order ${order.orderNumber}`);
    }
    if (order.onHold === 1 || order.orderEditOperationId != null || item.onHold) {
      throw new ValidationError(`Cannot assign bin while order or line ${item.id} is on hold`);
    }

    const typedCode = (params.locationCode || "").trim().toUpperCase();
    if (!typedCode && !params.warehouseLocationId) {
      throw new ValidationError("locationCode or warehouseLocationId is required");
    }
    const existingLocationCode = (item.location || "").trim().toUpperCase();
    if (
      Number(item.pickedQuantity ?? 0) > 0 &&
      existingLocationCode &&
      !["U", "UNASSIGNED"].includes(existingLocationCode) &&
      typedCode &&
      typedCode !== existingLocationCode
    ) {
      throw new ValidationError(
        `Cannot reassign bin for item ${item.id} after partial pick (${item.pickedQuantity}/${item.quantity} picked from ${item.location}); unpick first before changing bins`,
      );
    }

    const variant = await this.storage.getProductVariantBySku(item.sku);
    const requestedQty = Math.max(0, (item.quantity || 0) - (item.pickedQuantity || 0)) || item.quantity || 0;

    const createBlockedException = async (exceptionType: string, message: string, metadata: Record<string, any> = {}) => {
      const result = await this.createBlockingAllocationException({
        item,
        order,
        productVariantId: variant?.id ?? null,
        exceptionType,
        requestedQty,
        selectedLocationId: metadata.selectedLocationId ?? null,
        selectedLocationCode: metadata.selectedLocationCode ?? null,
        reviewReason: message,
        metadata: {
          ...metadata,
          locationCode: typedCode || null,
          warehouseLocationId: params.warehouseLocationId ?? null,
        },
      });

      if (result.created) {
        try {
          const { notify } = await import("../../notifications/in-app-notifications.api");
          await notify("allocation_blocked", {
            title: `Allocation blocked: ${item.sku}`,
            message,
            data: {
              orderId: item.orderId,
              orderNumber: order.orderNumber,
              orderItemId: item.id,
              sku: item.sku,
              exceptionId: result.exception.id,
            },
          });
        } catch (notifyErr: any) {
          platformLogger.warn("orders.picking_use_cases", { message: `[Allocation] blocked notification failed: ${notifyErr.message}` });
        }
      }

      return result.exception;
    };

    if (!variant) {
      const message = `No catalog variant found for SKU ${item.sku}`;
      const exception = await createBlockedException("missing_variant", message);
      return { success: false, error: "missing_variant", message, exception };
    }

    const locationWhere = params.warehouseLocationId
      ? eq(warehouseLocations.id, Number(params.warehouseLocationId))
      : order.warehouseId
        ? and(
            sql`upper(${warehouseLocations.code}) = ${typedCode}`,
            eq(warehouseLocations.warehouseId, order.warehouseId),
          )
        : sql`upper(${warehouseLocations.code}) = ${typedCode}`;

    const [location] = await this.db
      .select()
      .from(warehouseLocations)
      .where(locationWhere)
      .limit(1);

    if (!location) {
      const message = params.warehouseLocationId
        ? `Warehouse location ${params.warehouseLocationId} was not found`
        : `Warehouse location ${typedCode} was not found`;
      const exception = await createBlockedException("unknown_location", message);
      return { success: false, error: "unknown_location", message, exception };
    }

    if (
      Number(item.pickedQuantity ?? 0) > 0 &&
      existingLocationCode &&
      !["U", "UNASSIGNED"].includes(existingLocationCode) &&
      location.code.trim().toUpperCase() !== existingLocationCode
    ) {
      throw new ValidationError(
        `Cannot reassign bin for item ${item.id} after partial pick (${item.pickedQuantity}/${item.quantity} picked from ${item.location}); unpick first before changing bins`,
      );
    }

    if (order.warehouseId && location.warehouseId && Number(location.warehouseId) !== Number(order.warehouseId)) {
      const message = `Bin ${location.code} belongs to warehouse ${location.warehouseId}, not order warehouse ${order.warehouseId}`;
      const exception = await createBlockedException("wrong_warehouse", message, {
        selectedLocationId: location.id,
        selectedLocationCode: location.code,
      });
      return { success: false, error: "wrong_warehouse", message, exception };
    }

    if (location.isActive !== 1 || location.isPickable !== 1 || location.cycleCountFreezeId) {
      const message = `Bin ${location.code} is not an active pickable bin`;
      const exception = await createBlockedException("not_pickable", message, {
        selectedLocationId: location.id,
        selectedLocationCode: location.code,
        isActive: location.isActive,
        isPickable: location.isPickable,
        cycleCountFreezeId: location.cycleCountFreezeId,
      });
      return { success: false, error: "not_pickable", message, exception };
    }

    const level = await this.inventoryCore.getLevel(variant.id, location.id);
    const availableQty = level?.variantQty ?? 0;
    if (requestedQty > 0 && availableQty < requestedQty) {
      const message = `Bin ${location.code} has ${availableQty} available for ${item.sku}, but ${requestedQty} is needed`;
      const exception = await createBlockedException("insufficient_bin_qty", message, {
        selectedLocationId: location.id,
        selectedLocationCode: location.code,
        availableQty,
        requestedQty,
      });
      return { success: false, error: "insufficient_bin_qty", message, exception };
    }

    const activePrimaryRows = await this.db
      .select()
      .from(productLocations)
      .where(and(
        sql`(${productLocations.productVariantId} = ${variant.id} OR upper(${productLocations.sku}) = ${item.sku.toUpperCase()})`,
        eq(productLocations.status, "active"),
        eq(productLocations.isPrimary, 1),
      ));

    const primaryAtSelectedBin = activePrimaryRows.some((pl: any) =>
      Number(pl.warehouseLocationId) === Number(location.id) || pl.location?.toUpperCase() === location.code.toUpperCase()
    );
    const hasNoPrimary = activePrimaryRows.length === 0;
    const hasCompetingPrimary = activePrimaryRows.length > 0 && !primaryAtSelectedBin;
    const hasMultiplePrimaries = activePrimaryRows.length > 1;
    const autoFixedSetup = hasNoPrimary;
    const reviewNeeded = hasCompetingPrimary || hasMultiplePrimaries;
    const reviewReason = reviewNeeded
      ? `Picker selected ${location.code}, but active primary setup is ${activePrimaryRows.map((pl: any) => pl.location).join(", ")}`
      : autoFixedSetup
        ? `No active primary pick bin existed for ${item.sku}; setup auto-created from picker bin confirmation`
        : null;

    const zone = location.zone || location.code.split("-")[0] || "U";

    const result = await this.db.transaction(async (tx) => {
      if (typeof (tx as any).execute === "function") {
        const lockedItemRes = await (tx as any).execute(sql`
          SELECT picked_quantity, location, COALESCE(on_hold, false) AS on_hold
          FROM wms.order_items
          WHERE id = ${item.id}
          FOR UPDATE
        `);
        const lockedItem = lockedItemRes?.rows?.[0];
        if (lockedItem) {
          if (Boolean(lockedItem.on_hold)) {
            throw new ValidationError(`Cannot assign bin while line ${item.id} is on hold`);
          }
          const lockedLoc = String(lockedItem.location ?? "").trim().toUpperCase();
          if (
            Number(lockedItem.picked_quantity ?? 0) > 0 &&
            lockedLoc &&
            !["U", "UNASSIGNED"].includes(lockedLoc) &&
            lockedLoc !== location.code.trim().toUpperCase()
          ) {
            throw new ValidationError(
              `Cannot reassign bin for item ${item.id} after partial pick (${lockedItem.picked_quantity}/${item.quantity} picked from ${lockedItem.location}); unpick first before changing bins`,
            );
          }
        }
      }
      if (autoFixedSetup) {
        const [existingAtBin] = await tx
          .select()
          .from(productLocations)
          .where(and(
            sql`(${productLocations.productVariantId} = ${variant.id} OR upper(${productLocations.sku}) = ${item.sku.toUpperCase()})`,
            eq(productLocations.warehouseLocationId, location.id),
          ))
          .limit(1);

        if (existingAtBin) {
          await updateAutoFixedPickProductLocationInTx(tx, existingAtBin.id, {
            productVariantId: variant.id,
            productId: variant.productId,
            sku: item.sku,
            name: variant.name || item.name,
            location: location.code,
            zone,
          });
        } else {
          await insertAutoFixedPickProductLocationInTx(tx, {
            productId: variant.productId,
            productVariantId: variant.id,
            sku: item.sku,
            name: variant.name || item.name,
            location: location.code,
            zone,
            warehouseLocationId: location.id,
            imageUrl: item.imageUrl || null,
            barcode: item.barcode || variant.barcode || null,
          });
        }
      }

      const updatedItem = await setWmsOrderItemLocation(tx, {
        itemId: item.id,
        location: location.code,
        zone,
      });

      const [exception] = await insertWmsAllocationExceptionReturningInWms(tx, {
        orderId: item.orderId,
        orderItemId: item.id,
        orderNumber: order.orderNumber,
        sku: item.sku,
        productVariantId: variant.id,
        exceptionType: "manual_bin_override",
        status: reviewNeeded ? "needs_review" : "resolved_inline",
        requestedQty,
        selectedLocationId: location.id,
        selectedLocationCode: location.code,
        resolution: autoFixedSetup ? "auto_fixed_product_location" : "accepted_picker_bin",
        autoFixedSetup,
        reviewReason,
        resolvedBy: params.userId || null,
        resolvedAt: new Date(),
        metadata: {
          previousLocation: item.location,
          previousZone: item.zone,
          availableQty,
          activePrimaryLocations: activePrimaryRows.map((pl: any) => ({
            id: pl.id,
            location: pl.location,
            warehouseLocationId: pl.warehouseLocationId,
          })),
          enteredLocationCode: typedCode || null,
        },
      });

      return { updatedItem, exception };
    });

    await this.storage.createPickingLog({
      actionType: "allocation_bin_override",
      pickerId: params.userId || undefined,
      orderId: item.orderId,
      orderNumber: order.orderNumber,
      orderItemId: item.id,
      productId: item.productId || variant.productId,
      sku: item.sku,
      itemName: item.name,
      locationCode: location.code,
      qtyRequested: item.quantity,
      qtyBefore: item.pickedQuantity || 0,
      qtyAfter: item.pickedQuantity || 0,
      qtyDelta: 0,
      reason: reviewReason || "Picker confirmed bin assignment",
      deviceType: params.deviceType || "desktop",
      sessionId: params.sessionId,
      pickMethod: typedCode ? "manual" : "button",
      itemStatusBefore: item.status,
      itemStatusAfter: item.status,
      metadata: {
        exceptionId: result.exception.id,
        autoFixedSetup,
        reviewNeeded,
        selectedLocationId: location.id,
      },
    });

    try {
      const { notify } = await import("../../notifications/in-app-notifications.api");
      const notificationType = autoFixedSetup
        ? "allocation_auto_fixed"
        : reviewNeeded
          ? "allocation_review_needed"
          : null;
      if (notificationType) {
        await notify(notificationType, {
          title: autoFixedSetup ? `Allocation setup fixed: ${item.sku}` : `Allocation review needed: ${item.sku}`,
          message: reviewReason || `Picker assigned ${item.sku} to ${location.code}`,
          data: {
            orderId: item.orderId,
            orderNumber: order.orderNumber,
            orderItemId: item.id,
            sku: item.sku,
            selectedLocationId: location.id,
            selectedLocationCode: location.code,
            exceptionId: result.exception.id,
          },
        });
      }
    } catch (notifyErr: any) {
      platformLogger.warn("orders.picking_use_cases", { message: `[Allocation] notification failed: ${notifyErr.message}` });
    }

    return {
      success: true,
      item: result.updatedItem as OrderItem,
      exception: result.exception,
      selectedLocation: { id: location.id, code: location.code, zone },
      autoFixedSetup,
      reviewNeeded,
    };
  }

  async reportReplenSourceEmpty(orderItemId: number, params: {
    sourceLocationCode?: string | null;
    userId?: string;
    deviceType?: string;
    sessionId?: string;
  }): Promise<ReplenSourceEmptyResult> {
    const item = await this.storage.getOrderItemById(orderItemId);
    if (!item) {
      throw new IntegrityError(`Item ${orderItemId} not found`);
    }
    if (!item.location || item.location === "UNASSIGNED") {
      throw new ValidationError(`Item ${orderItemId} has no pick bin`);
    }

    const variant = await this.storage.getProductVariantBySku(item.sku);
    if (!variant) {
      throw new ValidationError(`No variant found for SKU ${item.sku}`);
    }

    const order = await this.storage.getOrderById(item.orderId);
    const normalizedItemLocation = item.location.trim().toUpperCase();
    const pickLocationWhere = order?.warehouseId
      ? and(
          sql`upper(${warehouseLocations.code}) = ${normalizedItemLocation}`,
          eq(warehouseLocations.warehouseId, order.warehouseId),
        )
      : sql`upper(${warehouseLocations.code}) = ${normalizedItemLocation}`;

    const [pickLocation] = await this.db
      .select()
      .from(warehouseLocations)
      .where(pickLocationWhere)
      .limit(1);
    if (!pickLocation) {
      throw new ValidationError(`Pick bin ${item.location} was not found`);
    }

    const pickerId = order?.assignedPickerId || params.userId;
    const picker = pickerId ? await this.storage.getUser(pickerId) : null;

    const task = await this.replenishment.recordSourceEmptyBlocker({
      pickVariantId: variant.id,
      pickLocationId: pickLocation.id,
      orderId: item.orderId,
      orderItemId: item.id,
      orderNumber: order?.orderNumber ?? null,
      sku: item.sku,
      sourceLocationCode: params.sourceLocationCode ?? null,
      userId: params.userId,
    });

    await this.storage.createPickingLog({
      actionType: "replen_source_empty_reported",
      pickerId: pickerId || undefined,
      pickerName: picker?.displayName || picker?.username || pickerId || undefined,
      pickerRole: picker?.role,
      orderId: item.orderId,
      orderNumber: order?.orderNumber,
      orderItemId: item.id,
      sku: item.sku,
      itemName: item.name,
      locationCode: item.location,
      reason: "source_empty",
      notes: `Picker reported replen source empty${params.sourceLocationCode ? ` at ${params.sourceLocationCode}` : ""}; replen task #${task.id} blocks shipment`,
      itemStatusBefore: item.status,
      itemStatusAfter: item.status,
      deviceType: params.deviceType || "desktop",
      sessionId: params.sessionId,
      pickMethod: "short",
    });

    return {
      success: true,
      orderItemId: item.id,
      taskId: task.id,
      status: task.status,
    };
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  /** Resolve warehouse pick settings. Returns first warehouse-linked row or first row as fallback. */
  private async getPickSettings(warehouseId?: number): Promise<{
    postPickStatus: string;
    pickMode: string;
    requireScanConfirm: number;
  }> {
    const all = await this.storage.getAllWarehouseSettings();
    const settings = warehouseId
      ? all.find(s => s.warehouseId === warehouseId) || all[0]
      : all.find(s => s.warehouseId != null) || all[0];

    return {
      postPickStatus: (settings as any)?.postPickStatus || "ready_to_ship",
      pickMode: (settings as any)?.pickMode || "single_order",
      requireScanConfirm: (settings as any)?.requireScanConfirm ?? 0,
    };
  }

  private assertTrackedSnapshotMatchesVariant(item: OrderItem, variant: ProductVariant | undefined): void {
    if (item.inventoryTracking == null) return;
    if (item.catalogProductId == null || (item.inventoryTracking && (
      variant == null || item.productId !== variant.id || item.catalogProductId !== variant.productId
      || variant.requiresShipping === false || variant.trackInventory === false
    ))) {
      throw new IntegrityError("Order inventory policy conflicts with its catalog identity; review the mapping before picking", {
        reason: "picker_inventory_policy_conflict", orderId: item.orderId, orderItemId: item.id,
        catalogProductId: item.catalogProductId, productVariantId: item.productId,
      });
    }
  }

  private async recordConfirmationOnlyPick(tx: any, before: OrderItem, after: OrderItem, userId?: string): Promise<void> {
    if (before.pickedQuantity === after.pickedQuantity) return;
    if (isUnmappedOrderLine(before)) {
      // Picked with no catalog product behind it: no stock moved. The audit row
      // and Control Tower (UNMAPPED_ORDER_LINE) keep it visible until mapped.
      await persistAuditEvent(tx, {
        actor: userId ? `user:${userId}` : "system:picking",
        action: after.pickedQuantity > before.pickedQuantity ? "wms.unmapped_item_pick_confirmed" : "wms.unmapped_item_pick_reversed",
        target: `wms.order_item:${before.id}`,
        changes: { before: { pickedQuantity: before.pickedQuantity, status: before.status },
          after: { pickedQuantity: after.pickedQuantity, status: after.status } },
        context: { orderId: before.orderId, sku: before.sku, name: before.name, catalogProductId: null },
      });
      return;
    }
    if (before.inventoryTracking !== false || before.catalogProductId == null) return;
    await persistAuditEvent(tx, {
      actor: userId ? `user:${userId}` : "system:picking",
      action: after.pickedQuantity > before.pickedQuantity ? "wms.non_inventory_pick_confirmed" : "wms.non_inventory_pick_reversed",
      target: `wms.order_item:${before.id}`,
      changes: { before: { pickedQuantity: before.pickedQuantity, status: before.status },
        after: { pickedQuantity: after.pickedQuantity, status: after.status } },
      context: { orderId: before.orderId, catalogProductId: before.catalogProductId, inventoryTracking: false },
    });
  }

  private async queueDraftDiscrepancyCycleCount(params: {
    name: string;
    description: string;
    warehouseId?: number | null;
    locationCodes: readonly (string | null | undefined)[];
    createdBy?: string | null;
  }): Promise<void> {
    if (typeof (this.db as any)?.insert !== "function") return;
    const codes = params.locationCodes.filter((c): c is string => typeof c === "string" && c.trim().length > 0);
    if (codes.length === 0) return;
    try {
      await createDraftDiscrepancyCycleCountInInventory(this.db as any, {
        name: params.name,
        description: params.description,
        warehouseId: params.warehouseId ?? null,
        locationCodes: codes,
        createdBy: params.createdBy ?? null,
      });
    } catch (err: any) {
      platformLogger.warn("orders.picking_use_cases", {
        message: "[PickDiscrepancyCount] Failed to queue draft cycle count:",
        error: err?.message || err,
      });
    }
  }

  private async applyLegacyPickProgressTransaction(
    tx: any,
    input: {
      commandKey?: string;
      pickingAssignmentRevision?: string;
      itemId: number;
      beforeItem: OrderItem;
      status: ItemStatus;
      effectivePickedQuantity: number;
      shortReason?: string;
      warehouseLocationId?: number;
      warehouseId?: number | null;
      userId?: string;
      pickMethod?: string;
      replenSourceLocationId?: number;
      confirmFoundOnShelf?: boolean;
      foundOnShelfObservation?: FoundOnShelfObservation;
      confirmCaseBreak?: boolean;
      inventoryCore: InventoryCore;
      pickCorrectionId?: number;
      pickCorrectionRevision?: number;
    },
  ): Promise<PickProgressAtomicResult> {
    const lockedOrder = await tx.execute(sql`
      SELECT warehouse_status, on_hold, order_edit_operation_id
      FROM wms.orders
      WHERE id = ${input.beforeItem.orderId}
      FOR UPDATE
    `);
    if (!lockedOrder.rows?.length) {
      throw new IntegrityError(`Order ${input.beforeItem.orderId} not found`);
    }
    const orderState = lockedOrder.rows[0];
    await assertCurrentPickingAssignment(tx, input.beforeItem.orderId, input.pickingAssignmentRevision);
    if (orderState.warehouse_status === "cancelled" || (orderState.warehouse_status === "shipped" && !input.pickCorrectionId)) {
      throw new IntegrityError(
        `Cannot pick item ${input.itemId}: order ${input.beforeItem.orderId} is ${orderState.warehouse_status}`,
      );
    }
    if ((Number(orderState.on_hold) === 1 || orderState.order_edit_operation_id != null) && !recordsConfirmedShipment(input)) {
      throw new IntegrityError(
        `Cannot pick item ${input.itemId}: order ${input.beforeItem.orderId} is on hold`,
        { reason: "order_on_hold", orderId: input.beforeItem.orderId, orderItemId: input.itemId },
      );
    }

    const locked = await tx.execute(sql`
      SELECT status, picked_quantity, fulfilled_quantity, quantity, short_reason, picked_at,
             COALESCE(on_hold, false) AS on_hold
      FROM wms.order_items
      WHERE id = ${input.itemId}
      FOR UPDATE
    `);
    if (!locked.rows?.length) throw new IntegrityError(`Item ${input.itemId} not found`);
    const lockedStatus = locked.rows[0].status as ItemStatus;
    const lockedPickedQuantity = Number(locked.rows[0].picked_quantity ?? 0);
    if (Boolean(locked.rows[0].on_hold) && input.status !== "pending" && !recordsConfirmedShipment(input)) {
      throw new IntegrityError(
        `Cannot pick item ${input.itemId}: line is on hold for an order edit`,
        { reason: "order_item_on_hold", orderId: input.beforeItem.orderId, orderItemId: input.itemId },
      );
    }
    let shipmentPlan: ConfirmedPickShipmentPlan = { kind: "ordinary_pick" };
    let correctionActor: string | undefined;
    if (!input.pickCorrectionId && Number(locked.rows[0].fulfilled_quantity ?? 0) > lockedPickedQuantity)
      throw new PickCorrectionError("PICK_CORRECTION_REQUIRED", "Answer the missing-pick confirmation before recording this pick.");
    if (input.pickCorrectionId) {
      await tx.execute(sql`SELECT id FROM wms.pick_corrections WHERE id=${input.pickCorrectionId} FOR UPDATE`);
      const correction = await requireCorrectivePick(tx, { correctionId: input.pickCorrectionId, orderItemId: input.itemId,
        targetPickedQuantity: input.effectivePickedQuantity, actor: input.userId,
        expectedRevision: input.pickCorrectionRevision });
      if (!correction.assignedPickerId) throw new PickCorrectionError("INVALID_ACTOR", "A signed-in picker is required.");
      correctionActor = correction.assignedPickerId;
      const posted = await tx.execute(sql`SELECT id, order_id, product_variant_id, from_location_id,
        variant_qty_delta, variant_qty_before, variant_qty_after, source_state, target_state,
        voided_at IS NOT NULL AS voided
        FROM inventory.inventory_transactions WHERE order_item_id=${input.itemId} AND transaction_type='ship'
        ORDER BY id`);
      shipmentPlan = planConfirmedPickShipment({ shipments: posted.rows, orderId: input.beforeItem.orderId,
        productVariantId: input.beforeItem.productId, sourceLocationId: input.warehouseLocationId,
        pickedQuantity: lockedPickedQuantity, targetPickedQuantity: input.effectivePickedQuantity,
        confirmedPreviouslyPicked: correction.answer === "yes" && input.pickMethod === "missed_pick_confirmation" });
      if (shipmentPlan.kind === "review")
        throw new PickCorrectionError("POSTED_INVENTORY_REVIEW_REQUIRED", shipmentPlan.message);
    }
    const lockedQuantity = Number(locked.rows[0].quantity ?? 0);
    const targetShortReason = input.status === "short"
      ? input.shortReason ?? input.beforeItem.shortReason ?? null
      : null;
    if (lockedQuantity !== Number(input.beforeItem.quantity)) {
      throw new IntegrityError(`Item ${input.itemId} quantity changed while waiting for its inventory lock`, {
        reason: "pick_quantity_conflict",
        orderId: input.beforeItem.orderId,
        orderItemId: input.itemId,
        expectedQuantity: input.beforeItem.quantity,
        actualQuantity: lockedQuantity,
      });
    }
    if (lockedStatus === input.status
      && lockedPickedQuantity === input.effectivePickedQuantity
      && locked.rows[0].short_reason === targetShortReason) {
      return {
        item: projectLockedPickProgress(input.beforeItem, locked.rows[0]),
        deductResult: null,
        idempotentReplay: true,
      };
    }
    const expectedPickedQuantity = Number(input.beforeItem.pickedQuantity ?? 0);
    if (lockedStatus !== input.beforeItem.status || lockedPickedQuantity !== expectedPickedQuantity) {
      throw new IntegrityError(`Item ${input.itemId} pick progress changed while waiting for its inventory lock`, {
        reason: "pick_progress_conflict",
        orderId: input.beforeItem.orderId,
        orderItemId: input.itemId,
        expectedStatus: input.beforeItem.status,
        actualStatus: lockedStatus,
        expectedPickedQuantity,
        actualPickedQuantity: lockedPickedQuantity,
      });
    }
    const movementQuantity = input.effectivePickedQuantity - lockedPickedQuantity;
    if (!Number.isSafeInteger(movementQuantity) || movementQuantity <= 0) {
      throw new IntegrityError(`Item ${input.itemId} inventory pick requires a positive progress delta`, {
        reason: "pick_progress_delta_invalid",
        orderId: input.beforeItem.orderId,
        orderItemId: input.itemId,
        currentPickedQuantity: lockedPickedQuantity,
        targetPickedQuantity: input.effectivePickedQuantity,
      });
    }

    const provisionalItem = {
      ...input.beforeItem,
      status: input.status,
      pickedQuantity: input.effectivePickedQuantity,
      shortReason: targetShortReason,
    } as OrderItem;
    const deductResult = await this._deductInventory(provisionalItem, input.beforeItem, {
      quantity: movementQuantity,
      expectedPriorPickedQuantity: lockedPickedQuantity,
      warehouseLocationId: input.warehouseLocationId,
      warehouseId: input.warehouseId,
      userId: input.userId,
      inventoryCore: input.inventoryCore,
      pickMethod: input.pickMethod,
      replenSourceLocationId: input.replenSourceLocationId,
      confirmFoundOnShelf: input.confirmFoundOnShelf,
      foundOnShelfObservation: input.foundOnShelfObservation,
      pickingAssignmentRevision: input.pickingAssignmentRevision,
      confirmCaseBreak: input.confirmCaseBreak,
      commandKey: input.commandKey,
    });

    if (shipmentPlan.kind === "restore_picked_balance" && deductResult.success && deductResult.noVariant) {
      throw new PickCorrectionError("POSTED_INVENTORY_REVIEW_REQUIRED",
        "The recorded shipment used tracked stock, but this confirmation has no inventory movement. Review the item inventory policy.");
    }

    if (deductResult.success && !deductResult.noVariant) {
      await this.backfillPlannedShipmentItemPickLocation(tx, {
        orderItemId: input.itemId,
        productVariantId: deductResult.productVariantId,
        locationId: deductResult.locationId,
      });
    }
    const updatedItem = await persistWmsOrderItemPickProgress(tx, {
      itemId: input.itemId,
      status: deductResult.success ? input.status : input.beforeItem.status as ItemStatus,
      pickedQuantity: deductResult.success ? input.effectivePickedQuantity : undefined,
      shortReason: deductResult.success ? targetShortReason : undefined,
      pickedAt: deductResult.success ? new Date() : input.beforeItem.pickedAt,
    });
    if (!updatedItem) throw new IntegrityError(`Item ${input.itemId} not found`);
    await this.recordConfirmationOnlyPick(tx, input.beforeItem, updatedItem as OrderItem, input.userId);
    if (deductResult.success && shipmentPlan.kind === "restore_picked_balance" && input.pickCorrectionId && correctionActor) {
      const evidence = { orderItemId: input.itemId, sourceLocationId: input.warehouseLocationId,
        pickedQuantityBefore: lockedPickedQuantity, pickedQuantityAfter: input.effectivePickedQuantity,
        movementQuantity, shipmentTransactionIds: shipmentPlan.shipmentTransactionIds,
        shippedQuantity: shipmentPlan.shippedQuantity, stockEffect: "on_hand_to_picked" };
      await recordCorrectionEvent(tx, { correctionId: input.pickCorrectionId,
        commandId: `inventory-reconciled:${input.pickCorrectionId}:${input.pickCorrectionRevision}`,
        requestHash: correctionHash(evidence), actor: correctionActor, action: "confirmed_pick_inventory_reconciled",
        before: { pickedQuantity: lockedPickedQuantity }, after: evidence, occurredAt: new Date() });
    }
    if (input.commandKey && deductResult.success) await commitPickingReceipt(tx, input.commandKey, { item: updatedItem, deductResult: deductResult }, this.clock());
    return { item: updatedItem as OrderItem, deductResult, idempotentReplay: false };
  }

  private async persistWmsOnlyPickProgress(input: {
    commandKey?: string;
    pickingAssignmentRevision?: string;
    itemId: number;
    beforeItem: OrderItem;
    effectivePickedQuantity: number;
    shortReason?: string;
    userId?: string;
    status: ItemStatus;
    pickMethod?: string;
    pickCorrectionId?: number;
    pickCorrectionRevision?: number;
  }): Promise<PickProgressAtomicResult> {
    return this.db.transaction(async (tx: any) => {
      const lockedOrder = await tx.execute(sql`
        SELECT warehouse_status, on_hold, order_edit_operation_id
        FROM wms.orders
        WHERE id = ${input.beforeItem.orderId}
        FOR UPDATE
      `);
      if (!lockedOrder.rows?.length) {
        throw new IntegrityError(`Order ${input.beforeItem.orderId} not found`);
      }
      const orderState = lockedOrder.rows[0];
      await assertCurrentPickingAssignment(tx, input.beforeItem.orderId, input.pickingAssignmentRevision);
      if (orderState.warehouse_status === "cancelled"
        || (orderState.warehouse_status === "shipped" && !input.pickCorrectionId)) {
        throw new IntegrityError(
          `Cannot pick item ${input.itemId}: order ${input.beforeItem.orderId} is ${orderState.warehouse_status}`,
        );
      }
      if ((Number(orderState.on_hold) === 1 || orderState.order_edit_operation_id != null) && !recordsConfirmedShipment(input)) {
        throw new IntegrityError(
          `Cannot pick item ${input.itemId}: order ${input.beforeItem.orderId} is on hold`,
          { reason: "order_on_hold", orderId: input.beforeItem.orderId, orderItemId: input.itemId },
        );
      }

      const locked = await tx.execute(sql`
        SELECT status, picked_quantity, fulfilled_quantity, quantity, short_reason, picked_at,
               COALESCE(on_hold, false) AS on_hold
        FROM wms.order_items
        WHERE id = ${input.itemId}
        FOR UPDATE
      `);
      if (!locked.rows?.length) throw new IntegrityError(`Item ${input.itemId} not found`);
      const lockedStatus = locked.rows[0].status as ItemStatus;
      const lockedPickedQuantity = Number(locked.rows[0].picked_quantity ?? 0);
      if (Boolean(locked.rows[0].on_hold) && input.status !== "pending" && !recordsConfirmedShipment(input)) {
        throw new IntegrityError(
          `Cannot pick item ${input.itemId}: line is on hold for an order edit`,
          { reason: "order_item_on_hold", orderId: input.beforeItem.orderId, orderItemId: input.itemId },
        );
      }
      if (!input.pickCorrectionId && Number(locked.rows[0].fulfilled_quantity ?? 0) > lockedPickedQuantity)
        throw new PickCorrectionError("PICK_CORRECTION_REQUIRED", "Answer the missing-pick confirmation before recording this pick.");
      if (input.pickCorrectionId) {
        await tx.execute(sql`SELECT id FROM wms.pick_corrections WHERE id=${input.pickCorrectionId} FOR UPDATE`);
        await requireCorrectivePick(tx, { correctionId: input.pickCorrectionId, orderItemId: input.itemId,
          targetPickedQuantity: input.effectivePickedQuantity, actor: input.userId,
          expectedRevision: input.pickCorrectionRevision });
      }
      const lockedQuantity = Number(locked.rows[0].quantity ?? 0);
      const expectedPickedQuantity = Number(input.beforeItem.pickedQuantity ?? 0);
      const targetShortReason = input.status === "short"
        ? input.shortReason ?? input.beforeItem.shortReason ?? null
        : null;
      if (lockedQuantity !== Number(input.beforeItem.quantity)) {
        throw new IntegrityError(`Item ${input.itemId} quantity changed while waiting for its lock`, {
          reason: "pick_quantity_conflict",
          orderId: input.beforeItem.orderId,
          orderItemId: input.itemId,
          expectedQuantity: input.beforeItem.quantity,
          actualQuantity: lockedQuantity,
        });
      }
      if (lockedStatus === input.status
        && lockedPickedQuantity === input.effectivePickedQuantity
        && locked.rows[0].short_reason === targetShortReason) {
        return {
          item: projectLockedPickProgress(input.beforeItem, locked.rows[0]),
          deductResult: null,
          idempotentReplay: true,
        };
      }
      if (lockedStatus !== input.beforeItem.status || lockedPickedQuantity !== expectedPickedQuantity) {
        throw new IntegrityError(`Item ${input.itemId} pick progress changed while waiting for its lock`, {
          reason: "pick_progress_conflict",
          orderId: input.beforeItem.orderId,
          orderItemId: input.itemId,
          expectedStatus: input.beforeItem.status,
          actualStatus: lockedStatus,
          expectedPickedQuantity,
          actualPickedQuantity: lockedPickedQuantity,
        });
      }
      const updatedItem = await persistWmsOrderItemPickProgress(tx, {
        itemId: input.itemId,
        status: input.status,
        pickedQuantity: input.effectivePickedQuantity,
        shortReason: targetShortReason,
        pickedAt: input.status === "pending" ? null : input.beforeItem.pickedAt ?? new Date(),
      });
      if (!updatedItem) throw new IntegrityError(`Item ${input.itemId} not found`);
      await this.recordConfirmationOnlyPick(tx, input.beforeItem, updatedItem as OrderItem, input.userId);
      if (input.commandKey) await commitPickingReceipt(tx, input.commandKey, { item: updatedItem, deductResult: null }, this.clock());
      return {
        item: updatedItem as OrderItem,
        deductResult: {
          success: true,
          noVariant: true,
          productVariantId: 0,
          locationId: 0,
          locationCode: null,
          systemQtyAfter: 0,
        },
        idempotentReplay: false,
      };
    });
  }

  private async resolvePickTarget(
    item: OrderItem,
    pickedQty: number,
    options: { warehouseLocationId?: number; warehouseId?: number | null; readCache?: PickPlanReadCache },
  ): Promise<{ target: null; nonInventory: true } | { target: CanonicalPickTarget; nonInventory: false; variant: ProductVariant; locations: WarehouseLocation[]; levels: InventoryLevel[] }> {
    if (item.inventoryTracking === false && item.catalogProductId != null) return { target: null, nonInventory: true };
    // A line with no catalog identity has no stock to move: confirm it, never block on it.
    if (isUnmappedOrderLine(item)) return { target: null, nonInventory: true };
    const readCache = options.readCache;
    const catalogVariantId = item.catalogProductId != null && item.productId != null ? item.productId : null;
    const loadVariant = () => catalogVariantId != null
      ? this.storage.getProductVariantById(catalogVariantId)
      : this.storage.getProductVariantBySku(item.sku);
    const productVariant = await (readCache
      ? shareWithinRead(readCache.variants, catalogVariantId != null ? `id:${catalogVariantId}` : `sku:${item.sku}`, loadVariant)
      : loadVariant());
    this.assertTrackedSnapshotMatchesVariant(item, productVariant);
    if (!productVariant?.id) {
      if (item.requiresShipping === 1) {
        throw new IntegrityError(`Tracked picker SKU ${item.sku} has no active catalog variant`, {
          reason: "canonical_picker_variant_missing",
          orderId: item.orderId,
          orderItemId: item.id,
          sku: item.sku,
        });
      }
      return { target: null, nonInventory: true };
    }
    if (productVariant.requiresShipping === false
      || productVariant.trackInventory === false) {
      return { target: null, nonInventory: true };
    }

    const loadLevels = () => this.storage.getInventoryLevelsByProductVariantId(productVariant.id);
    const levels = await (readCache ? shareWithinRead(readCache.levels, productVariant.id, loadLevels) : loadLevels());
    const loadLocations = () => this.storage.getAllWarehouseLocations();
    const allLocations = await (readCache ? shareWithinRead(readCache.locations, "all", loadLocations) : loadLocations());
    let location;
    try {
      location = selectPickingSource({ assignedCode: item.location, warehouseId: options.warehouseId ?? null,
        explicitLocationId: options.warehouseLocationId, quantity: pickedQty, locations: allLocations, levels });
    } catch (error) {
      if (!(error instanceof PickingSourcePlanError)) throw error;
      throw new IntegrityError(error.message, { reason: error.code, ...error.context, productVariantId: productVariant.id, orderId: item.orderId, orderItemId: item.id });
    }
    return {
      nonInventory: false, variant: productVariant, locations: allLocations, levels,
      target: {
        warehouseId: location.warehouseId,
        productVariantId: Number(productVariant.id),
        locationId: location.id,
        locationCode: location.code,
      },
    };
  }

  private requireFoundStockObservation(input: {
    foundOnShelfObservation?: FoundOnShelfObservation; beforeItem: OrderItem;
    effectivePickedQuantity: number; pickingAssignmentRevision?: string;
    warehouseLocationId?: number; pickMethod?: string;
  }, target: CanonicalPickTarget): FoundOnShelfObservation {
    const parsed = foundOnShelfObservationSchema.safeParse(input.foundOnShelfObservation);
    const o = parsed.success ? parsed.data : null;
    if (!o || input.pickMethod === "scan" || o.orderId !== input.beforeItem.orderId
      || o.orderItemId !== input.beforeItem.id || o.sku !== input.beforeItem.sku
      || o.productVariantId !== target.productVariantId || o.warehouseLocationId !== target.locationId
      || input.warehouseLocationId !== target.locationId || o.locationCode !== target.locationCode
      || o.lineQuantity !== input.beforeItem.quantity
      || o.previousFulfilledQuantity !== Number(input.beforeItem.fulfilledQuantity ?? 0)
      || o.previousPickedQuantity !== Number(input.beforeItem.pickedQuantity ?? 0)
      || o.targetPickedQuantity !== input.effectivePickedQuantity
      || o.assignmentRevision !== (input.pickingAssignmentRevision ?? null)
      || o.systemQty >= o.targetPickedQuantity - o.previousPickedQuantity) {
      throw new IntegrityError("The Found on Shelf confirmation no longer matches this pick. Refresh the order and confirm the current bin and quantity.", {
        reason: "picker_found_stock_observation_changed",
      });
    }
    return o;
  }

  private async applyCanonicalPickProgress(
    context: InventoryAvailabilityRuntimeClaimContext,
    input: {
      commandKey?: string;
      pickingAssignmentRevision?: string;
      itemId: number;
      beforeItem: OrderItem;
      effectivePickedQuantity: number;
      shortReason?: string;
      warehouseLocationId?: number;
      warehouseId?: number | null;
      userId?: string;
      deviceType?: string;
      sessionId?: string;
      pickMethod?: string;
      replenSourceLocationId?: number;
      confirmFoundOnShelf?: boolean;
      foundOnShelfObservation?: FoundOnShelfObservation;
      confirmCaseBreak?: boolean;
      status: ItemStatus;
      pickCorrectionId?: number;
      pickCorrectionRevision?: number;
    },
  ): Promise<PickProgressAtomicResult> {
    const alreadyPickedQuantity = Number(input.beforeItem.pickedQuantity ?? 0);
    const alreadyFulfilledQuantity = Number(input.beforeItem.fulfilledQuantity ?? 0);
    const remainingPickQuantity = input.effectivePickedQuantity - alreadyPickedQuantity;
    if (!Number.isSafeInteger(alreadyPickedQuantity) || alreadyPickedQuantity < 0
      || !Number.isSafeInteger(remainingPickQuantity) || remainingPickQuantity <= 0) {
      throw new IntegrityError("Canonical pick progress requires a positive remaining quantity", {
        reason: "canonical_pick_delta_invalid", orderId: input.beforeItem.orderId, orderItemId: input.itemId,
        alreadyPickedQuantity, targetPickedQuantity: input.effectivePickedQuantity,
      });
    }
    if (!Number.isSafeInteger(alreadyFulfilledQuantity) || alreadyFulfilledQuantity < 0
      || (alreadyFulfilledQuantity > alreadyPickedQuantity && !input.pickCorrectionId)) {
      throw new IntegrityError("Canonical pick progress has invalid fulfilled custody", {
        reason: "canonical_fulfilled_custody_invalid",
        orderId: input.beforeItem.orderId,
        orderItemId: input.itemId,
        pickedQuantity: alreadyPickedQuantity,
        fulfilledQuantity: alreadyFulfilledQuantity,
      });
    }
    const resolved = await this.resolvePickTarget(
      input.beforeItem,
      remainingPickQuantity,
      { warehouseLocationId: input.warehouseLocationId, warehouseId: input.warehouseId },
    );
    if (resolved.nonInventory) {
      if (input.confirmFoundOnShelf === true) throw new IntegrityError("The confirmed SKU is no longer inventory tracked. Refresh the order.", {reason:"picker_found_stock_observation_changed"});
      return this.persistWmsOnlyPickProgress(input);
    }
    const target = resolved.target!;
    const confirmedObservation = input.confirmFoundOnShelf === true ? this.requireFoundStockObservation(input, target) : undefined;
    let prePickReplen: PrePickReplenResult | undefined;
    let foundOnShelfResolved: InventoryAutoResolved | undefined;
    // A retained command from the old UI that explicitly declined a break
    // must not do the opposite on retry, or add stock a second time.
    let skipCanonicalConversion = input.confirmCaseBreak === false;
    const pickLocObj = resolved.locations.find((loc) => loc.id === target.locationId);
    const locationIsPickerSafe =
      pickLocObj?.isPickable === 1 &&
      pickLocObj?.isActive === 1 &&
      !pickLocObj?.cycleCountFreezeId;
    const designatedSourceLocationId = recordsConfirmedShipment(input) ? undefined : pickLocObj?.parentLocationId ?? undefined;
    if (designatedSourceLocationId != null && input.replenSourceLocationId != null && input.replenSourceLocationId !== designatedSourceLocationId) {
      throw new IntegrityError("The designated replenishment bin has changed. Refresh this order before picking.", {reason:"replen_source_changed", orderItemId:input.itemId});
    }
    const initialBinLevel = resolved.levels.find((l: any) => l.warehouseLocationId === target.locationId);
    let currentBinQty = Number(initialBinLevel?.variantQty ?? 0);
    let currentBinReservedQty = Number(initialBinLevel?.reservedQty ?? 0);
    const expectedReplenSourceLocationId = input.replenSourceLocationId ?? (currentBinQty < remainingPickQuantity ? designatedSourceLocationId : undefined);

    const actor = canonicalPickerActor(input.userId);
    const loadActiveClaim = async () => {
      let latest = await context.getLatestClaim(input.beforeItem.orderId);
      // A confirmed shipment can outlive its claim (a post-ship edit or refund
      // releases a shipped order's claim). Claim its unrecorded units again.
      if ((!latest || latest.status !== "active") && recordsConfirmedShipment(input)) {
        const claimed = await claimCanonicalOrderForConfirmedShipment(context, {
          orderId: input.beforeItem.orderId,
          priorClaimId: latest?.claimId ?? null,
          actor,
          reason: `Claim order ${input.beforeItem.orderId} to record shipped item ${input.itemId}`,
        });
        if (claimed !== null) latest = await context.getLatestClaim(input.beforeItem.orderId);
      } else if (!latest && !confirmedObservation) {
        // Never reserved (its claim failed at intake, e.g. on an unmapped line):
        // reserve it now rather than refusing the pick. A released claim is not
        // re-created here; whatever released it decided the order owes nothing.
        const claimed = await claimCanonicalOrderForPick(context, {
          orderId: input.beforeItem.orderId,
          actor,
          reason: `Reserve order ${input.beforeItem.orderId} before picking item ${input.itemId}`,
        });
        if (claimed !== null) latest = await context.getLatestClaim(input.beforeItem.orderId);
      }
      if (!latest || latest.status !== "active") {
        throw new IntegrityError("The order has no active canonical availability claim to pick", {
          reason: "active_canonical_claim_missing",
          orderId: input.beforeItem.orderId,
          orderItemId: input.itemId,
        });
      }
      if (!context.getClaimLinePickMovementCursor) {
        throw new IntegrityError("Canonical claim pick-movement cursor lookup is not configured", {
          reason: "canonical_pick_movement_cursor_lookup_missing",
          orderId: input.beforeItem.orderId,
          orderItemId: input.itemId,
        });
      }
      return {
        claimId: latest.claimId,
        plan: latest.plan,
        revision: latest.revision,
        pickMovementCursor: await context.getClaimLinePickMovementCursor(latest.claimId, input.itemId),
      };
    };
    let claim = await loadActiveClaim();

    if (confirmedObservation) {
      const basis = confirmedObservation.systemQty;
      const adjustment = remainingPickQuantity - basis;
      if (resolved.levels.some(l => l.warehouseLocationId !== target.locationId && Number(l.variantQty ?? 0) > 0)) {
        throw new IntegrityError("Other inventory is now available. Refresh the order before confirming found stock.", {reason:"picker_found_stock_observation_changed"});
      }
      const lineKey = `order-item:${input.itemId}`;
      const ownsConversion = [...(claim.plan?.operations ?? []), ...(claim.plan?.pooledOperations ?? [])]
        .some(op => op.lineKey === lineKey && ["break_pack","assemble_pack","directed_conversion"].includes(String(op.operationType)));
      const conversionSource = typeof this.replenishment?.loadActiveClaimConversionSource === "function"
        ? await this.replenishment.loadActiveClaimConversionSource(input.beforeItem.orderId, input.itemId, target.productVariantId)
        : null;
      if (ownsConversion || conversionSource) throw new IntegrityError(
        "A replenishment conversion is now available. Refresh the order before confirming found stock.",
        {reason:"picker_found_stock_observation_changed"});
      const resolutionCode = "picker_confirmed_bin_shortage" as const;
      const message =
        `found_at_pick: Picker confirmed ${remainingPickQuantity} ${resolved.variant.sku} physically found at ${target.locationCode}; ` +
        `system had ${basis}. Added ${adjustment} before pick and queued discrepancy review.`;
      if (!input.commandKey) {
        throw new IntegrityError("This stock confirmation has no original picker command. Refresh the order before adjusting inventory.",{reason:"picker_found_stock_admission_invalid"});
      }
      await adjustOrReconcileStock(this.inventoryCore, {
        productVariantId: target.productVariantId,
        warehouseLocationId: target.locationId,
        qtyDelta: adjustment,
        pickerFoundStock: {
          commandKey:input.commandKey,orderId:input.beforeItem.orderId,orderItemId:input.itemId,
          expectedOnHand:basis,
        },
        reason: message,
        userId: input.userId,
        commandKey: pickerAdjustmentKey("found-on-shelf-adjustment", input.commandKey, {
          orderItemId: input.itemId,
          productVariantId: target.productVariantId,
          warehouseLocationId: target.locationId,
          qtyDelta: adjustment,
          systemQtyBefore: basis,
          pickedQuantity: input.effectivePickedQuantity,
        }),
      });
      foundOnShelfResolved = {
        code: resolutionCode,
        adjustment,
        systemQtyBefore: basis,
        pickedQty: remainingPickQuantity,
        message,
      };
      skipCanonicalConversion = true;
    } else if (
      currentBinQty >= remainingPickQuantity &&
      !recordsConfirmedShipment(input) &&
      locationIsPickerSafe &&
      input.confirmCaseBreak !== true
    ) {
      // Prefer loose stock to an owned case. The canonical pick owner makes
      // this choice for pooled promises against current, locked stock instead
      // of freezing a no-conversion intent from this earlier read.
      const lineKey = `order-item:${input.itemId}`;
      const ownedConversion = claim.plan?.operations?.find?.(op => op.lineKey === lineKey
        && ["break_pack", "assemble_pack", "directed_conversion"].includes(op.operationType));
      const hasBuildOp = claim.plan?.operations?.some?.(
        (op: any) => op.lineKey === lineKey && String(op.operationType) === "component_build",
      );
      const hasDirectResource = claim.plan?.resourceClaims?.some?.(
        (res: any) =>
          res.lineKey === lineKey &&
          !res.consumerOperationKey &&
          Number(res.sourceVariantId) === target.productVariantId,
      );
      if (ownedConversion && !hasBuildOp && !hasDirectResource) {
        const openConversion =
          typeof this.replenishment?.loadActiveClaimConversionSource === "function"
            ? await this.replenishment.loadActiveClaimConversionSource(
                input.beforeItem.orderId,
                input.itemId,
                target.productVariantId,
              )
            : null;
        if (openConversion) {
          const freeInPickBin = Math.max(0, currentBinQty - currentBinReservedQty);
          const requiredFree = Math.max(
            remainingPickQuantity,
            Number(openConversion.committedOutputQty ?? ownedConversion.committedOutputQty ?? remainingPickQuantity),
          );
          if (freeInPickBin >= requiredFree) {
            skipCanonicalConversion = true;
          }
        }
      }
    } else if (currentBinQty < remainingPickQuantity && !skipCanonicalConversion && !recordsConfirmedShipment(input) && locationIsPickerSafe) {
      // If the claim line was planned short when the order arrived and a Case was
      // received into Reserve later, refresh claim supply first so the claim can
      // own that single Case break cleanly without dual-engine collisions.
      const lineKey = `order-item:${input.itemId}`;
      const plannedLine = claim.plan?.lines?.find?.(
        (line: any) => line.lineKey === lineKey || line.orderItemId === input.itemId,
      );
      if (plannedLine && BigInt(plannedLine.plannedQty ?? "0") < BigInt(input.effectivePickedQuantity)) {
        const refreshed = await refreshCanonicalClaimSupply(context, {
          orderId: input.beforeItem.orderId,
          claimId: claim.claimId,
          actor,
          reason: `Refresh short claim supply before picking item ${input.itemId}`,
          pickingAssignmentRevision: input.pickingAssignmentRevision,
        }).catch(error => {
          if (error instanceof IntegrityError && error.context?.reason === "picking_assignment_changed") throw error;
          return null;
        });
        if (refreshed?.outcome === "refreshed" || refreshed?.code === "ACTIVE_CLAIM_CHANGED") {
          claim = await loadActiveClaim();
        }
      }

      const plannedConversion =
        claim.plan?.operations?.find?.(
          (op: any) =>
            op.lineKey === lineKey &&
            ["break_pack", "assemble_pack", "directed_conversion"].includes(String(op.operationType)),
        ) ??
        claim.plan?.pooledOperations?.find?.(
          (op: any) =>
            op.lineKey === lineKey &&
            ["break_pack", "assemble_pack", "directed_conversion"].includes(String(op.operationType)),
        );
      const claimConversionSource =
        typeof this.replenishment?.loadActiveClaimConversionSource === "function"
          ? await this.replenishment.loadActiveClaimConversionSource(
              input.beforeItem.orderId,
              input.itemId,
              target.productVariantId,
            )
          : typeof this.replenishment?.loadActiveClaimInlineConversionSource === "function"
          ? await this.replenishment.loadActiveClaimInlineConversionSource(
              input.beforeItem.orderId,
              input.itemId,
              target.productVariantId,
            )
          : null;
      const claimConversionIsQueued = claimConversionSource?.executionMode === "queue";
      if (claimConversionIsQueued && typeof this.replenishment?.syncQueuedClaimConversionTasks === "function") {
        await this.replenishment
          .syncQueuedClaimConversionTasks({
            orderId: input.beforeItem.orderId,
            orderItemId: input.itemId,
            toLocationId: target.locationId,
            pickProductVariantId: target.productVariantId,
          })
          .catch(() => null);
      }
      const claimOwnsConversion = Boolean(claimConversionSource || plannedConversion);
      // Owned (including pooled) conversions execute through the canonical
      // claim. Only unplanned inline replenishment uses the other service.
      if (!claimOwnsConversion && typeof this.replenishment?.checkReplenNeeded === "function") {
        prePickReplen = await this.tryInlineReplenBeforePick({
          productVariantId: target.productVariantId,
          locationId: target.locationId,
          item: { ...input.beforeItem, status: input.status, pickedQuantity: input.effectivePickedQuantity },
          order: await this.storage.getOrderById(input.beforeItem.orderId),
          userId: input.userId,
          replenSourceLocationId: expectedReplenSourceLocationId,
          commandKey: input.commandKey,
          minDestinationQty: remainingPickQuantity - currentBinQty,
        });
        if (prePickReplen && typeof this.inventoryCore?.getLevel === "function") {
          const refreshed = await this.inventoryCore.getLevel(target.productVariantId, target.locationId);
          currentBinQty = Number(refreshed?.variantQty ?? currentBinQty);
        }
      }

      const hasOtherBinStock = resolved.levels.some(
        (l: any) => l.warehouseLocationId !== target.locationId && Number(l.variantQty ?? 0) > 0,
      );
      if (input.pickMethod !== "scan" && !claimOwnsConversion && currentBinQty < remainingPickQuantity && !hasOtherBinStock) {
        if (input.confirmFoundOnShelf === false) {
          return {
            item: input.beforeItem,
            idempotentReplay: false,
            deductResult: {
              success: false,
              error: "found_on_shelf_confirmation_required",
              message: `System shows ${currentBinQty} on hand in ${target.locationCode}. Confirm found in ${target.locationCode} & Pick?`,
              productVariantId: target.productVariantId,
              locationId: target.locationId,
              locationCode: target.locationCode,
              systemQty: currentBinQty,
              pickerBlocking: true,
              shipmentBlocking: false,
            },
          };
        }
      }
    }

    // The reason is stored on the claim command and any warehouse review, so an
    // auditor can tell a retrospective confirmation from a live scan.
    const reason = input.pickMethod === "missed_pick_confirmation"
      ? `Missed-pick confirmation recorded order item ${input.itemId} as picked to ${input.effectivePickedQuantity} from ${target.locationCode} after shipment`
      : `Picker advanced order item ${input.itemId} to ${input.effectivePickedQuantity} from ${target.locationCode}`;
    const canRecoverScanClaim = Boolean(input.commandKey && input.pickMethod === "scan"
      && !input.pickCorrectionId && input.confirmFoundOnShelf !== true
      && input.confirmCaseBreak == null && expectedReplenSourceLocationId == null && !prePickReplen
      && locationIsPickerSafe && (input.status === "in_progress" || input.status === "completed"));
    const wmsProgress = {
      ...(canRecoverScanClaim ? { expectedLineQuantity: input.beforeItem.quantity } : {}),
      expectedStatus: input.beforeItem.status as "pending" | "in_progress" | "short",
      expectedPickedQuantity: alreadyPickedQuantity,
      expectedFulfilledQuantity: alreadyFulfilledQuantity,
      targetStatus: input.status,
      targetPickedQuantity: input.effectivePickedQuantity,
      ...(input.pickCorrectionId ? { pickCorrectionId: input.pickCorrectionId,
        pickCorrectionRevision: input.pickCorrectionRevision } : {}),
      targetShortReason: input.status === "short"
        ? input.shortReason ?? input.beforeItem.shortReason ?? null
        : null,
    };
    const run = async (locationStrategy: "strict" | "reconcile_recorded_stock" | "reconcile_picker_observation",
      claimRefresh?: { fromClaimId: string; toClaimId: string; occurredAt: Date }) => {
      const baseEvidence = {
        claimId: claim.claimId,
        orderId: input.beforeItem.orderId,
        orderItemId: input.itemId,
        warehouseLocationId: target.locationId,
        quantity: remainingPickQuantity,
        actor,
        wmsProgress,
        pickMovementCursor: claim.pickMovementCursor,
        ...(skipCanonicalConversion ? { skipPackageConversions: true } : {}),
        ...(!skipCanonicalConversion && expectedReplenSourceLocationId != null
          ? { preferredConversionSourceLocationId: expectedReplenSourceLocationId }
          : {}),
      };
      const request = {
        claimId: claim.claimId,
        orderItemId: input.itemId,
        warehouseLocationId: target.locationId,
        quantity: String(remainingPickQuantity),
        locationStrategy,
        ...(skipCanonicalConversion ? { skipPackageConversions: true as const } : {}),
        ...(!skipCanonicalConversion && expectedReplenSourceLocationId != null
          ? { preferredConversionSourceLocationId: expectedReplenSourceLocationId }
          : {}),
        ...(locationStrategy === "reconcile_picker_observation" ? {
          observation: {
            kind: input.pickMethod === "scan"
              ? "validated_item_scan" as const
              : "picker_confirmed_physical_stock" as const,
            observedPhysicalQty: String(remainingPickQuantity),
            locationCode: target.locationCode,
            ...(input.deviceType ? { deviceType: input.deviceType } : {}),
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          },
        } : {}),
        wmsProgress,
        idempotencyKey: input.commandKey ?? canonicalPickerCommandKey(PICK_KEY_OPERATION[locationStrategy], baseEvidence),
        actor,
        reason,
      };
      return context.canonical.pickClaimLine(input.commandKey
        ? await freezeCanonicalPickingRequest(this.db, input.commandKey, request, claimRefresh) : request);
    };

    // A line claimed short (no stock at order time) stays short until something
    // re-plans it. Re-reserve from current stock once, then retry the same pick.
    let retriedStaleScan = false;
    const runStrict = async () => {
      try {
        return await run("strict");
      } catch (overageError) {
        const code = structuredErrorCode(overageError);
        if (canRecoverScanClaim && (code === "ACTIVE_CLAIM_NOT_FOUND" || code === "ACTIVE_CLAIM_CHANGED")) {
          const original = claim;
          const commandRecord = await readPickingCommand(this.db, input.commandKey!);
          const frozen = commandRecord?.canonical_request;
          const latest = await context.getLatestClaim(input.beforeItem.orderId);
          const lineKey = "order-item:" + input.itemId;
          const oldLine = original.plan.lines.find(line => line.lineKey === lineKey);
          const newLine = latest?.plan.lines.find(line => line.lineKey === lineKey);
          const sameDirectBin = latest?.plan.resourceClaims.some(resource =>
            resource.lineKey === lineKey && resource.consumerOperationKey == null
            && resource.sourceVariantId === target.productVariantId && resource.warehouseLocationId === target.locationId);
          if (!frozen || commandRecord?.physical_receipt || frozen.claimId !== original.claimId
            || !latest || latest.status !== "active" || latest.revision !== original.revision + 1 || latest.supersedesClaimId !== original.claimId
            || !oldLine || !newLine || oldLine.requestedQty !== newLine.requestedQty
            || oldLine.targetVariantId !== target.productVariantId || newLine.targetVariantId !== target.productVariantId
            || !sameDirectBin || latest.plan.operations.some(op => op.lineKey === lineKey)
            || latest.plan.pooledOperations?.some(op => op.lineKey === lineKey)) {
            throw new IntegrityError("The reservation changed. Refresh this order and verify the bin and quantity before scanning again.",
              { reason: "scan_reservation_changed", orderId: input.beforeItem.orderId, orderItemId: input.itemId });
          }
          // Rebind audit verifies every frozen field apart from the claim id;
          // the strict writer still checks locked custody and exact WMS quantity.
          claim = { ...claim, claimId: latest.claimId, revision: latest.revision, plan: latest.plan };
          retriedStaleScan = true;
          return run("strict", { fromClaimId: original.claimId, toClaimId: latest.claimId, occurredAt: this.clock() });
        }
        if (code !== "CLAIM_LINE_PICK_OVERAGE") throw overageError;
        const refresh = await refreshCanonicalClaimSupply(context, {
          orderId: input.beforeItem.orderId,
          claimId: claim.claimId,
          actor,
          reason: `Re-reserve short order ${input.beforeItem.orderId} before picking item ${input.itemId}`,
          pickingAssignmentRevision: input.pickingAssignmentRevision,
        });
        const unreserved = (code: string) => new IntegrityError(
          shortClaimMessage(code, input.beforeItem.sku, target.locationCode), {
            reason: "claim_line_unreserved",
            orderId: input.beforeItem.orderId,
            orderItemId: input.itemId,
            locationCode: target.locationCode,
            refreshDeclinedCode: code,
          });
        // Another writer (the short-claim sweeper) replaced the claim first: just use the new one.
        if (refresh.outcome === "declined" && refresh.code !== "ACTIVE_CLAIM_CHANGED") {
          // No free stock, but a confirmed shipment already used units that
          // newer, unstarted orders still hold on paper: take them back.
          if (refresh.code !== "CLAIM_SUPPLY_REFRESH_NO_IMPROVEMENT" || !recordsConfirmedShipment(input)) {
            throw unreserved(refresh.code);
          }
          const displaced = await displaceClaimsForConfirmedShipment(context, {
            orderId: input.beforeItem.orderId,
            claimId: claim.claimId,
            orderItemId: input.itemId,
            quantity: remainingPickQuantity,
            actor,
            reason: `Record shipped item ${input.itemId} of order ${input.beforeItem.orderId} from stock held by unstarted orders`,
          });
          if (displaced.outcome === "declined" && displaced.code !== "ACTIVE_CLAIM_CHANGED") {
            throw unreserved(displaced.code);
          }
        }
        const previousClaimId = claim.claimId;
        claim = await loadActiveClaim();
        return run("strict", input.commandKey && claim.claimId !== previousClaimId
          ? { fromClaimId: previousClaimId, toClaimId: claim.claimId, occurredAt: this.clock() } : undefined);
      }
    };

    let canonicalResult;
    if (skipCanonicalConversion && !confirmedObservation) {
      canonicalResult = await run("reconcile_recorded_stock");
    } else {
      try {
        canonicalResult = await runStrict();
      } catch (strictError) {
        if (retriedStaleScan || structuredErrorCode(strictError) !== "CLAIM_PICK_LOCATION_SHORTFALL") throw strictError;
        try {
          canonicalResult = await run("reconcile_recorded_stock");
        } catch (recordedError) {
          if (structuredErrorCode(recordedError) === "CLAIM_PICK_TARGET_STOCK_SHORTFALL" && recordsConfirmedShipment(input)) {
            const displaced = await displaceClaimsForConfirmedShipment(context, {
              orderId: input.beforeItem.orderId,
              claimId: claim.claimId,
              orderItemId: input.itemId,
              quantity: remainingPickQuantity,
              actor,
              reason: `Record shipped item ${input.itemId} of order ${input.beforeItem.orderId} from stock held by unstarted orders`,
            });
            if (displaced.outcome === "displaced" || displaced.code === "ACTIVE_CLAIM_CHANGED") {
              const previousClaimId = claim.claimId;
              claim = await loadActiveClaim();
              const refreshMeta = input.commandKey && claim.claimId !== previousClaimId
                ? { fromClaimId: previousClaimId, toClaimId: claim.claimId, occurredAt: this.clock() }
                : undefined;
              try {
                canonicalResult = await run("strict", refreshMeta);
              } catch (postDisplaceStrictError) {
                if (structuredErrorCode(postDisplaceStrictError) !== "CLAIM_PICK_LOCATION_SHORTFALL") {
                  throw postDisplaceStrictError;
                }
                canonicalResult = await run("reconcile_recorded_stock", refreshMeta);
              }
            } else {
              throw recordedError;
            }
          } else {
            const observationEligibleCodes = new Set([
              "CLAIM_PICK_LOCATION_INVENTORY_MISSING",
              "CLAIM_RESOURCE_CONFLICT",
              "CLAIM_LOT_SHORTFALL",
              "CLAIM_LEVEL_CONFLICT",
              "CLAIM_LOT_CONFLICT",
            ]);
            // A missed-pick Yes uses the same reconciliation as a live scan: the item
            // physically shipped, and the order's own reserved units (often booked in a
            // reserve bin such as K-09 while the card shows the pick face) are moved
            // into the directed bin by a costed transfer plus a warehouse review. No
            // stock is created. Refusing here left such corrections stuck forever.
            if (confirmedObservation || !observationEligibleCodes.has(structuredErrorCode(recordedError) ?? "")) throw recordedError;
            canonicalResult = await run("reconcile_picker_observation");
          }
        }
      }
    }

    const item = await this.storage.getOrderItemById(input.itemId);
    if (!item || item.status !== input.status || item.pickedQuantity !== input.effectivePickedQuantity) {
      throw new IntegrityError("Canonical pick committed but its WMS progress projection could not be verified", {
        reason: "canonical_wms_pick_readback_failed",
        orderId: input.beforeItem.orderId,
        orderItemId: input.itemId,
      });
    }
    if (canonicalResult.idempotentReplay === true) {
      return { item, deductResult: null, idempotentReplay: true };
    }
    const updatedLevel = await this.inventoryCore.getLevel(target.productVariantId, target.locationId);
    const systemQtyAfter = Number(updatedLevel?.variantQty ?? 0);
    const observedRelocated = canonicalResult.outcome === "picked_with_observation"
      ? Number(canonicalResult.observedRelocatedQuantity)
      : 0;
    return {
      item,
      idempotentReplay: false,
      deductResult: {
        success: true,
        productVariantId: target.productVariantId,
        locationId: target.locationId,
        locationCode: target.locationCode,
        systemQtyAfter,
        authority: "canonical",
        reviewRecorded: canonicalResult.outcome === "picked_with_observation",
        ...(prePickReplen ? { prePickReplen } : {}),
        ...(foundOnShelfResolved
          ? { autoResolved: foundOnShelfResolved }
          : canonicalResult.outcome === "picked_with_observation"
          ? {
              autoResolved: {
                code: input.pickMethod === "scan"
                  ? "picker_scan_bin_shortage" as const
                  : "picker_confirmed_bin_shortage" as const,
                adjustment: observedRelocated,
                systemQtyBefore: Math.max(0, systemQtyAfter + remainingPickQuantity - observedRelocated),
                pickedQty: remainingPickQuantity,
                message: `Picker observation reconciled ${observedRelocated} claim-owned unit(s) into ${target.locationCode} before pick.`,
              },
            }
          : {}),
      },
    };
  }

  private async applyInventoryPickProgress(
    input: {
      commandKey?: string;
      pickingAssignmentRevision?: string;
      itemId: number;
      beforeItem: OrderItem;
      status: ItemStatus;
      effectivePickedQuantity: number;
      shortReason?: string;
      warehouseLocationId?: number;
      warehouseId?: number | null;
      userId?: string;
      deviceType?: string;
      sessionId?: string;
      pickMethod?: string;
      replenSourceLocationId?: number;
      confirmFoundOnShelf?: boolean;
      foundOnShelfObservation?: FoundOnShelfObservation;
      confirmCaseBreak?: boolean;
      pickCorrectionId?: number;
      pickCorrectionRevision?: number;
    },
  ): Promise<PickProgressAtomicResult> {
    if (!this.runtimeClaimExecutor) {
      return this.db.transaction((tx: any) => this.applyLegacyPickProgressTransaction(tx, {
        ...input,
        inventoryCore: typeof this.inventoryCore.withTx === "function"
          ? this.inventoryCore.withTx(tx)
          : this.inventoryCore,
      }));
    }
    return this.runtimeClaimExecutor.execute((context) => {
      if (context.authority === "canonical") return this.applyCanonicalPickProgress(context, input);
      if (!context.legacyDb) {
        throw new IntegrityError("Legacy picker authority transaction is unavailable", {
          reason: "legacy_picker_transaction_missing",
          orderId: input.beforeItem.orderId,
          orderItemId: input.itemId,
        });
      }
      return this.applyLegacyPickProgressTransaction(context.legacyDb, {
        ...input,
        inventoryCore: typeof this.inventoryCore.withTx === "function"
          ? this.inventoryCore.withTx(context.legacyDb)
          : this.inventoryCore,
      });
    });
  }

  // -------------------------------------------------------------------------
  // 1. pickItem — THE CORE METHOD
  // -------------------------------------------------------------------------

  async pickItem(itemId: number, params: Parameters<PickingUseCases["performPickItem"]>[1], assignmentActor?: string): Promise<PickItemResult> {
    if (!params.commandId) return this.performPickItem(itemId, params);
    const key = pickingCommandKey("pick", params.commandId);
    await preparePickingCommand(this.db, key, { action: "pick", itemId,
      actor: canonicalPickerActor(params.userId), params: JSON.parse(JSON.stringify(params)) }, this.clock, assignmentActor);
    return executePickingCommand(this.db, key, async command => {
      if (command.physical_receipt) return this.respondToCommittedPick(command);
      try {
        if (assignmentActor !== undefined) await requirePreparedPickingAssignment(this.db, command);
        return await this.performPickItem(itemId, params, command);
      } catch (error) {
        const committed = await readPickingCommand(this.db, key);
        if (committed?.physical_receipt) return this.respondToCommittedPick(committed);
        throw error;
      }
    });
  }

  private async performPickItem(itemId: number, params: {
    commandId?: string;
    status: string;
    pickedQuantity?: number;
    shortReason?: string;
    pickMethod?: string;
    warehouseLocationId?: number;
    replenSourceLocationId?: number;
    confirmFoundOnShelf?: boolean;
    foundOnShelfObservation?: FoundOnShelfObservation;
    confirmCaseBreak?: boolean;
    userId?: string;
    deviceType?: string;
    sessionId?: string;
    /** Server-owned correction authorization; never accepted by the ordinary HTTP pick route. */
    pickCorrectionId?: number;
    pickCorrectionRevision?: number;
  }, command?: PickingCommandRecord): Promise<PickItemResult> {
    const {
      status,
      pickedQuantity,
      shortReason: rawShortReason,
      pickMethod,
      warehouseLocationId,
      replenSourceLocationId,
      confirmFoundOnShelf,
      foundOnShelfObservation,
      confirmCaseBreak,
      userId,
      deviceType,
      sessionId,
    } = params;

    if (rawShortReason !== undefined && rawShortReason !== null && typeof rawShortReason !== "string") {
      throw new ValidationError("shortReason must be a string when provided");
    }
    const shortReason = rawShortReason == null ? undefined : rawShortReason.trim();
    if (shortReason !== undefined && (shortReason.length === 0 || shortReason.length > 1000)) {
      throw new ValidationError("shortReason must contain between 1 and 1000 characters");
    }

    // Validate status enum
    if (!itemStatusEnum.includes(status as any)) {
      throw new ValidationError(`Status must be one of: ${itemStatusEnum.join(", ")}`);
    }
    if (shortReason !== undefined && status !== "short") {
      throw new ValidationError("shortReason may only be provided for short pick progress");
    }

    // Load item before update
    const beforeItem = command ? pickingCommandBeforeItem(command) : await this.storage.getOrderItemById(itemId);
    if (!beforeItem) {
      throw new IntegrityError(`Item ${itemId} not found`);
    }
    // Held lines (line-item hold) live in their own held shipment and must not be
    // picked until released (LINE-ITEM-HOLD-DESIGN.md P2). Refuse a pick attempt,
    // except the record of units a picker confirmed ShipStation already shipped.
    const confirmsShippedUnits = recordsConfirmedShipment(params);
    if (beforeItem.onHold && status !== "pending" && !confirmsShippedUnits) {
      throw new IntegrityError(`Item ${itemId} is on hold and cannot be picked`, {
        reason: "line_on_hold",
        itemId,
      });
    }
    const orderForPick = await this.storage.getOrderById(beforeItem.orderId);
    if (params.pickCorrectionId) {
      await requireCorrectivePick(this.db, { correctionId: params.pickCorrectionId, orderItemId: itemId,
        targetPickedQuantity: Number(pickedQuantity), actor: userId,
        expectedRevision: params.pickCorrectionRevision });
    } else if (Number(beforeItem.fulfilledQuantity ?? 0) > Number(beforeItem.pickedQuantity ?? 0)) {
      throw new PickCorrectionError("PICK_CORRECTION_REQUIRED", "Answer the missing-pick confirmation before recording this pick.");
    }

    if ((orderForPick?.onHold === 1 || orderForPick?.orderEditOperationId != null) && !confirmsShippedUnits) {
      const message = `Cannot pick item ${itemId}: order ${beforeItem.orderId} is on hold`;
      await this.logRejectedPickCommand({
        beforeItem,
        order: orderForPick,
        status,
        pickedQuantity,
        shortReason,
        pickMethod,
        userId,
        deviceType,
        sessionId,
        rejectionCode: "order_on_hold",
        message,
      });
      return { success: false, error: "order_on_hold", message };
    }

    if (orderForPick && (orderForPick.warehouseStatus === "cancelled"
      || (orderForPick.warehouseStatus === "shipped" && !params.pickCorrectionId))) {
      const message = `Cannot pick item ${itemId}: order ${beforeItem.orderId} is ${orderForPick.warehouseStatus}`;
      await this.logRejectedPickCommand({
        beforeItem,
        order: orderForPick,
        status,
        pickedQuantity,
        shortReason,
        pickMethod,
        userId,
        deviceType,
        sessionId,
        rejectionCode: "order_not_pickable",
        message,
      });
      return { success: false, error: "order_not_pickable", message };
    }

    const currentPickedQuantity = beforeItem.pickedQuantity || 0;

    let requestedPickedQuantity: number | undefined;

    // Validate pickedQuantity bounds
    if (pickedQuantity !== undefined) {
      const qty = Number(pickedQuantity);
      if (!Number.isInteger(qty) || qty < 0 || qty > beforeItem.quantity) {
        throw new ValidationError(`pickedQuantity must be an integer between 0 and ${beforeItem.quantity}`);
      }
      requestedPickedQuantity = qty;
    }

    if (status === "completed" && requestedPickedQuantity !== undefined && requestedPickedQuantity !== beforeItem.quantity) {
      const message = `Completed picks must set pickedQuantity to the full item quantity (${beforeItem.quantity})`;
      await this.logRejectedPickCommand({
        beforeItem,
        order: orderForPick,
        status,
        pickedQuantity: requestedPickedQuantity,
        shortReason,
        pickMethod,
        userId,
        deviceType,
        sessionId,
        rejectionCode: "completion_requires_full_quantity",
        message,
      });
      return {
        success: false,
        error: "completion_requires_full_quantity",
        message,
      };
    }

    const effectivePickedQuantity = status === "completed"
      ? beforeItem.quantity
      : requestedPickedQuantity ?? currentPickedQuantity;

    if (command && confirmFoundOnShelf === true) {
      const observation = foundOnShelfObservationSchema.safeParse(foundOnShelfObservation);
      if (!observation.success || observation.data.orderId !== beforeItem.orderId
        || observation.data.orderItemId !== beforeItem.id || observation.data.sku !== beforeItem.sku
        || observation.data.lineQuantity !== beforeItem.quantity
        || observation.data.previousPickedQuantity !== currentPickedQuantity
        || observation.data.previousFulfilledQuantity !== Number(beforeItem.fulfilledQuantity ?? 0)
        || observation.data.targetPickedQuantity !== effectivePickedQuantity
        || observation.data.assignmentRevision !== (preparedPickingAssignmentRevision(command) ?? null)
        || effectivePickedQuantity <= currentPickedQuantity || status === "short" || status === "pending") {
        throw new IntegrityError("The found-stock confirmation is stale. Refresh the order and confirm the current bin and quantity.", {
          reason:"picker_found_stock_observation_changed",
        });
      }
    }

    if (status === "pending" && effectivePickedQuantity !== 0) {
      const message = "Pending picks must have zero picked quantity; use the inventory-aware unpick action to reduce progress";
      await this.logRejectedPickCommand({
        beforeItem,
        order: orderForPick,
        status,
        pickedQuantity: requestedPickedQuantity,
        shortReason,
        pickMethod,
        userId,
        deviceType,
        sessionId,
        rejectionCode: "pending_requires_zero_quantity",
        message,
      });
      return {
        success: false,
        error: "pending_requires_zero_quantity",
        message,
      };
    }

    if (status === "in_progress" && effectivePickedQuantity === 0) {
      const message = "In-progress picks must have a positive pickedQuantity";
      await this.logRejectedPickCommand({
        beforeItem,
        order: orderForPick,
        status,
        pickedQuantity: requestedPickedQuantity,
        shortReason,
        pickMethod,
        userId,
        deviceType,
        sessionId,
        rejectionCode: "in_progress_requires_positive_quantity",
        message,
      });
      return {
        success: false,
        error: "in_progress_requires_positive_quantity",
        message,
      };
    }

    if (["in_progress", "short"].includes(status) && effectivePickedQuantity >= beforeItem.quantity) {
      const message = `In-progress and short picks must remain below the full item quantity (${beforeItem.quantity}); use completed for a full pick`;
      await this.logRejectedPickCommand({
        beforeItem,
        order: orderForPick,
        status,
        pickedQuantity: requestedPickedQuantity,
        shortReason,
        pickMethod,
        userId,
        deviceType,
        sessionId,
        rejectionCode: "active_pick_requires_partial_quantity",
        message,
      });
      return {
        success: false,
        error: "active_pick_requires_partial_quantity",
        message,
      };
    }

    // A completed row is terminal and idempotent only when its persisted
    // counter already proves a full pick. Do not bless a malformed terminal row.
    if (status === "completed" && beforeItem.status === "completed"
      && currentPickedQuantity === beforeItem.quantity) {
      platformLogger.info("orders.picking_use_cases", { message: `[Pick] Item ${itemId} is already fully picked - returning success (idempotent)` });
      return { success: true, item: beforeItem as any, inventory: emptyPickInventoryContext(beforeItem.sku) };
    }

    // Legacy code could advance the WMS counter without inventory/lot custody.
    // A zero-delta completion cannot distinguish that historical state from a
    // backed pick, so require the operator to unpick and rescan rather than
    // silently certifying custody that this command did not create.
    if (status === "completed" && beforeItem.status !== "completed"
      && beforeItem.quantity > 0
      && currentPickedQuantity === beforeItem.quantity) {
      const message = "This line already has a full picked counter without completed custody; unpick it and rescan the physical units";
      await this.logRejectedPickCommand({
        beforeItem,
        order: orderForPick,
        status,
        pickedQuantity: requestedPickedQuantity,
        shortReason,
        pickMethod,
        userId,
        deviceType,
        sessionId,
        rejectionCode: "pick_custody_reconfirmation_required",
        message,
      });
      return {
        success: false,
        error: "pick_custody_reconfirmation_required",
        message,
      };
    }

    const effectiveShortReason = status === "short"
      ? shortReason ?? beforeItem.shortReason ?? null
      : null;
    if (effectivePickedQuantity < currentPickedQuantity) {
      const message = "Picked quantity decreases must use the inventory-aware unpick action";
      await this.logRejectedPickCommand({
        beforeItem,
        order: orderForPick,
        status,
        pickedQuantity: requestedPickedQuantity,
        shortReason,
        pickMethod,
        userId,
        deviceType,
        sessionId,
        rejectionCode: "pick_quantity_decrease_requires_unpick",
        message,
      });
      return {
        success: false,
        error: "pick_quantity_decrease_requires_unpick",
        message,
      };
    }

    if (
      status === beforeItem.status &&
      effectivePickedQuantity === currentPickedQuantity &&
      effectiveShortReason === beforeItem.shortReason
    ) {
      if (currentPickedQuantity > 0 && ["in_progress", "short"].includes(status)) {
        platformLogger.info("orders.picking_use_cases", { message: `[Pick] Item ${itemId} already has the requested progress - returning success (idempotent)` });
        return { success: true, item: beforeItem as any, inventory: emptyPickInventoryContext(beforeItem.sku) };
      }
      const message = `Pick request did not change item ${itemId}`;
      await this.logRejectedPickCommand({
        beforeItem,
        order: orderForPick,
        status,
        pickedQuantity: requestedPickedQuantity,
        shortReason,
        pickMethod,
        userId,
        deviceType,
        sessionId,
        rejectionCode: "no_pick_progress",
        message,
      });
      return {
        success: false,
        error: "no_pick_progress",
        message,
      };
    }

    const pickedQuantityDelta = effectivePickedQuantity - currentPickedQuantity;
    // A zero-movement Short Pick does not run the ordinary stock pick resolver.
    // Do not commit a new shortage against a stale explicit source assignment.
    // Unassigned/non-inventory lines can still be shorted without a stock action.
    const assignedLocation = beforeItem.location?.trim().toUpperCase();
    if (status === "short" && pickedQuantityDelta === 0 && warehouseLocationId !== undefined
      && assignedLocation && !["U", "UNASSIGNED"].includes(assignedLocation)
      && beforeItem.inventoryTracking !== false && !isUnmappedOrderLine(beforeItem)) {
      if (!await this.resolveShortPickTarget(beforeItem, orderForPick, warehouseLocationId)) {
        throw new IntegrityError("The short-pick bin or SKU changed. Refresh the order before recording this shortage.", {
          reason: "short_pick_source_changed", orderItemId: itemId, orderId: beforeItem.orderId,
        });
      }
    }
    let pickDeductResult:
      | Awaited<ReturnType<PickingUseCases["_deductInventory"]>>
      | null = null;

    let item: OrderItem | null = null;
    let forcePostPickStatus: string | null = null;

    if (pickedQuantityDelta > 0) {
      const atomicResult = await this.applyInventoryPickProgress({
        commandKey: command?.command_key,
        pickingAssignmentRevision: preparedPickingAssignmentRevision(command),
        itemId,
        beforeItem,
        status: status as ItemStatus,
        effectivePickedQuantity,
        shortReason,
        warehouseLocationId,
        warehouseId: orderForPick?.warehouseId ?? null,
        userId,
        deviceType,
        sessionId,
        pickMethod,
        replenSourceLocationId,
        confirmFoundOnShelf,
        foundOnShelfObservation,
        confirmCaseBreak,
        pickCorrectionId: params.pickCorrectionId,
        pickCorrectionRevision: params.pickCorrectionRevision,
      });

      if (atomicResult.idempotentReplay) {
        platformLogger.info("orders.picking_use_cases", { message: `[Pick] Item ${itemId} reached the requested progress while waiting for its lock - returning success (idempotent)` });
        return { success: true, item: atomicResult.item as any, inventory: emptyPickInventoryContext(beforeItem.sku) };
      }

      if (
        atomicResult.deductResult &&
        !atomicResult.deductResult.success &&
        atomicResult.deductResult.error === "found_on_shelf_confirmation_required"
      ) {
        return {
          success: false,
          error: atomicResult.deductResult.error,
          message: atomicResult.deductResult.message,
          locationId: atomicResult.deductResult.locationId,
          locationCode: atomicResult.deductResult.locationCode,
          systemQty: atomicResult.deductResult.systemQty,
          foundOnShelfObservation: foundOnShelfObservationSchema.parse({
            orderId: beforeItem.orderId, orderItemId: itemId,
            productVariantId: atomicResult.deductResult.productVariantId,
            warehouseLocationId: atomicResult.deductResult.locationId,
            sku: beforeItem.sku, locationCode: atomicResult.deductResult.locationCode,
            systemQty: atomicResult.deductResult.systemQty,
            lineQuantity: beforeItem.quantity,
            previousPickedQuantity: Number(beforeItem.pickedQuantity ?? 0),
            previousFulfilledQuantity: Number(beforeItem.fulfilledQuantity ?? 0),
            targetPickedQuantity: effectivePickedQuantity,
            assignmentRevision: preparedPickingAssignmentRevision(command) ?? null,
          }),
        };
      }

      item = atomicResult.item;
      pickDeductResult = atomicResult.deductResult;
    } else {
      // Status/reason-only progress still locks and verifies the exact WMS
      // snapshot. A status guard alone can overwrite a concurrent quantity
      // increment when both requests started from the same status.
      const atomicResult = await this.persistWmsOnlyPickProgress({
        commandKey: command?.command_key,
        pickingAssignmentRevision: preparedPickingAssignmentRevision(command),
        itemId,
        beforeItem,
        status: status as ItemStatus,
        effectivePickedQuantity,
        shortReason,
        userId,
      });
      if (atomicResult.idempotentReplay) {
        platformLogger.info("orders.picking_use_cases", { message: `[Pick] Item ${itemId} reached the requested status while waiting for its lock - returning success (idempotent)` });
        return { success: true, item: atomicResult.item as any, inventory: emptyPickInventoryContext(beforeItem.sku) };
      }
      item = atomicResult.item;
    }

    if (!item) {
      // A guarded status-only update lost its optimistic race.
      platformLogger.error("orders.picking_use_cases", { message: `[Pick] status_conflict on item ${itemId}: status='${beforeItem.status}', requested='${status}', pickedQty=${requestedPickedQuantity}` });
      return { success: false, error: "status_conflict", message: `Item ${itemId} status conflict` };
    }

    if (command) {
      const committed = await readPickingCommand(this.db, command.command_key);
      if (committed?.physical_receipt) return this.respondToCommittedPick(committed);
    }
    return this.finishCommittedPick({ beforeItem, item, pickDeductResult, params });
  }

  private async respondToCommittedPick(command: PickingCommandRecord): Promise<PickItemResult> {
    const request = canonicalAvailabilityClaimPickCommandSchema.safeParse(command.physical_receipt?.canonicalRequest);
    if (command.completed_at || !request.success || request.data.locationStrategy !== "strict"
      || request.data.assemblyWork || request.data.wmsProgress?.pickCorrectionId
      || !["in_progress", "completed"].includes(request.data.wmsProgress?.targetStatus ?? "")) {
      return this.resumePickingCommand(command);
    }
    // The receipt is also the durable worker worklist. An HTTP timeout or web
    // process restart cannot lose the remaining replenishment/projection work.
    const delivered = await waitForPickFollowup(this.resumePickingCommand(command)).catch(error => {
      platformLogger.warn("orders.pick_confirmation.followup_deferred", {
        outcome: "retry_pending", error_code: "PICK_FOLLOWUP_PENDING", error_class: "transient",
        command_key: command.command_key, wms_order_id: command.order_id, order_item_id: command.order_item_id,
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    return delivered ?? this.pendingPickingResult(command);
  }

  private resumePickingCommand(command: PickingCommandRecord): Promise<PickItemResult> {
    const running = this.deliveringPickingFollowups.get(command.command_key);
    if (running) return running;
    const attemptId = newWorkflowAttemptId();
    const started = performance.now();
    const eventContext = { version: 1 as const, workflow: "wms.order" as const, owner: "wms" as const,
      orderId: command.order_id, orderItemId: command.order_item_id, operationId: command.command_key, attemptId };
    if (command.physical_receipt && command.committed_at) {
      emitWorkflowEvent({ ...eventContext, event: "wms.pick.receipt_observed", outcome: "committed" });
      if (!command.completed_at) emitWorkflowEvent({ ...eventContext, event: "wms.pick.followup_started", outcome: "started" });
    }
    const elapsed = () => Math.min(86_400_000, Math.max(0, Math.round(performance.now() - started)));
    const pending = this.deliverCommittedPickingCommand(command)
      .then(result => {
        if (result.success && result.followupPending) {
          emitWorkflowEvent({ ...eventContext, event: "wms.pick.followup_pending", outcome: "pending", reason: "FOLLOWUP_UNCONFIRMED", durationMs: elapsed() });
        } else if (result.success) {
          // This is an observation after the durable follow-up transaction returns.
          emitWorkflowEvent({ ...eventContext, event: "wms.pick.followup_completed", outcome: "completed", durationMs: elapsed() });
        }
        return result;
      }, error => {
        emitWorkflowEvent({ ...eventContext, event: "wms.pick.followup_pending", outcome: "pending", reason: "FOLLOWUP_WAIT_FAILED", durationMs: elapsed() });
        throw error;
      })
      .finally(() => this.deliveringPickingFollowups.delete(command.command_key));
    this.deliveringPickingFollowups.set(command.command_key, pending);
    return pending;
  }

  private async deliverCommittedPickingCommand(command: PickingCommandRecord): Promise<PickItemResult> {
    const followupOrder = await this.storage.getOrderById(command.before_item.orderId);
    const followupSettings = await this.getPickSettings(followupOrder?.warehouseId ?? undefined);
    const delivered = await deliverPickingFollowup(this.db, command.command_key, async current => {
      const beforeItem = pickingCommandBeforeItem(current);
      const receipt = current.physical_receipt!;
      let item: OrderItem;
      let deductResult: DeductInventoryResult | null = null;
      if (receipt.canonicalRequest) {
        const request = (current.request_payload.action === "pick" ? canonicalAvailabilityClaimPickCommandSchema : canonicalAvailabilityClaimUnpickCommandSchema).parse(receipt.canonicalRequest);
        const result = canonicalAvailabilityClaimPickResultSchema.parse(receipt.canonicalResult);
        if (result.orderId !== beforeItem.orderId || result.orderItemId !== beforeItem.id || request.orderItemId !== beforeItem.id) throw new IntegrityError("Picking receipt identity differs from its command", { commandKey: current.command_key });
        const progress = request.wmsProgress;
        if (!progress) throw new IntegrityError("Picking command receipt has no WMS progress", { commandKey: current.command_key });
        item = { ...beforeItem, status: progress.targetStatus, pickedQuantity: progress.targetPickedQuantity,
          shortReason: progress.targetShortReason ?? null };
        if (current.request_payload.action === "pick") {
          const locations = await this.storage.getAllWarehouseLocations();
          const sourceRequest = canonicalAvailabilityClaimPickCommandSchema.parse(receipt.canonicalRequest);
          const location = locations.find(candidate => candidate.id === sourceRequest.warehouseLocationId);
          if (!location) throw new IntegrityError("Committed pick source is missing", { commandKey: current.command_key });
          item.location = location.code;
          const productVariantId = z.number().int().positive().parse(receipt.productVariantId);
          const level = await this.inventoryCore.getLevel(productVariantId, location.id);
          if (!level) throw new IntegrityError("Committed pick level is missing", { commandKey: current.command_key });
          deductResult = { success: true, productVariantId, locationId: location.id,
            locationCode: location.code, systemQtyAfter: z.number().int().nonnegative().parse(level.variantQty), authority: "canonical",
            reviewRecorded: result.outcome === "picked_with_observation" };
        }
      } else {
        item = pickingReceiptItemSchema.parse(receipt.item) as OrderItem;
        if (item.id !== beforeItem.id || item.orderId !== beforeItem.orderId) throw new IntegrityError("Picking receipt line identity differs from its command");
        deductResult = physicalDeductionReceiptSchema.parse(receipt.deductResult);
      }
      if (current.request_payload.action === "unpick") {
        await createPickingCommandLog(this.db as any, `${current.command_key}:item_unpicked`, {
          actionType: "item_unpicked", pickerId: current.request_payload.actor, orderId: beforeItem.orderId,
          orderItemId: beforeItem.id, sku: beforeItem.sku, itemName: beforeItem.name, locationCode: beforeItem.location,
          qtyBefore: beforeItem.pickedQuantity, qtyAfter: item.pickedQuantity, qtyDelta: item.pickedQuantity-beforeItem.pickedQuantity,
          reason: String(current.request_payload.params.reason ?? "Picker unpick"), itemStatusBefore: beforeItem.status, itemStatusAfter: item.status });
        const inventory = receipt.inventory ? pickingInventoryContextSchema.parse(receipt.inventory) : emptyPickInventoryContext(beforeItem.sku);
        if (receipt.canonicalRequest) {
          const result = canonicalAvailabilityClaimPickResultSchema.parse(receipt.canonicalResult);
          const locations = await this.storage.getAllWarehouseLocations();
          const location = result.warehouseLocationIds.length === 1 ? locations.find(candidate => candidate.id === result.warehouseLocationIds[0]) : undefined;
          inventory.locationId = location?.id ?? null;
          inventory.locationCode = location?.code ?? null;
          inventory.resolution.autoResolved = true;
          inventory.resolution.code = "unpick_reversed";
          inventory.resolution.message = "Canonical picked inventory was returned through exact claim lineage";
        }
        return { success: true, item, inventory };
      }
      const params = storedPickParamsSchema.parse(current.request_payload.params);
      return this.finishCommittedPick({ beforeItem, item, pickDeductResult: deductResult, params, commandKey: current.command_key });
    }, committedPickingResultSchema, this.clock, async (tx, current) => {
      await reconcileWmsPickingProgress(tx, current.before_item.orderId, followupSettings.postPickStatus as OrderStatus,
        current.request_payload.actor, this.clock);
    });
    if (delivered) {
      const result = committedPickingResultSchema.parse(delivered);
      const order = await this.storage.getOrderById(result.item.orderId);
      if (order && ["ready_to_ship","picked","staged"].includes(order.warehouseStatus)) this.triggerCartonizationShadow(order.id);
      return result;
    }
    return this.pendingPickingResult(command);
  }

  private async pendingPickingResult(command: PickingCommandRecord): Promise<PickItemResult> {
    const item = await this.storage.getOrderItemById(command.request_payload.itemId);
    if (!item) throw new IntegrityError("Committed picking command item is missing", { commandKey: command.command_key });
    const inventory = emptyPickInventoryContext(item.sku);
    const receipt = command.physical_receipt!;
    const canonical = receipt.canonicalRequest ? z.object({ warehouseLocationId: z.number().int().positive().optional() }).passthrough().parse(receipt.canonicalRequest) : null;
    const deduction = receipt.deductResult ? physicalDeductionReceiptSchema.parse(receipt.deductResult) : null;
    if (command.request_payload.action === "pick" && (canonical?.warehouseLocationId || deduction?.success && !deduction.noVariant)) {
      inventory.deducted = true;
      inventory.locationId = canonical?.warehouseLocationId ?? deduction!.locationId;
      inventory.locationCode = deduction?.locationCode ?? item.location;
      inventory.systemQtyAfter = deduction?.systemQtyAfter ?? null;
    }
    return { success: true, item, inventory, followupPending: true,
      message: "Physical work is recorded. Operational follow-up is pending and will retry automatically." };
  }

  async recoverPendingPickingCommands(): Promise<void> {
    for (const key of await pendingPickingCommandKeys(this.db)) {
      const command = await readPickingCommand(this.db, key);
      if (command) await this.resumePickingCommand(command);
    }
  }

  private async finishCommittedPick(input: { beforeItem: OrderItem; item: OrderItem; pickDeductResult: DeductInventoryResult | null;
    params: Parameters<PickingUseCases["performPickItem"]>[1]; commandKey?: string }): Promise<PickItemResult> {
    const { beforeItem, item, pickDeductResult, params, commandKey } = input;
    const { userId, deviceType, sessionId, warehouseLocationId, shortReason, pickMethod } = params;
    const currentPickedQuantity = beforeItem.pickedQuantity;
    const pickedQuantityDelta = item.pickedQuantity - currentPickedQuantity;
    const orderForPick = await this.storage.getOrderById(item.orderId);
    let forcePostPickStatus: string | null = null;
    const createLog = (log: any) => commandKey ? createPickingCommandLog(this.db as any, `${commandKey}:${log.actionType}`, log)
      : this.storage.createPickingLog(log);
    // Stable command logs are required before follow-up can complete.
    const order = orderForPick ?? await this.storage.getOrderById(item.orderId);
    const pickerId = userId || order?.assignedPickerId;
    const picker = pickerId ? await this.storage.getUser(pickerId) : null;

    const actualPickedQuantityDelta = item.pickedQuantity - currentPickedQuantity;
    const actualProgressChanged = actualPickedQuantityDelta !== 0
      || item.status !== beforeItem.status
      || item.shortReason !== beforeItem.shortReason;
    if (actualProgressChanged) {
      let actionType = "item_quantity_adjusted";
      if (item.status === "completed") actionType = "item_picked";
      else if (item.status === "short" && beforeItem.status !== "short") actionType = "item_shorted";

      await createLog({
        actionType,
        pickerId: pickerId || undefined,
        pickerName: picker?.displayName || picker?.username || pickerId || undefined,
        pickerRole: picker?.role,
        orderId: item.orderId,
        orderNumber: order?.orderNumber,
        orderItemId: item.id,
        sku: item.sku,
        itemName: item.name,
        locationCode: item.location,
        qtyRequested: item.quantity,
        qtyBefore: currentPickedQuantity,
        qtyAfter: item.pickedQuantity,
        qtyDelta: actualPickedQuantityDelta,
        reason: shortReason,
        itemStatusBefore: beforeItem.status,
        itemStatusAfter: item.status,
        deviceType: deviceType || "desktop",
        sessionId,
        pickMethod: pickMethod || "manual",
      });
    }

    // Build inventory context for picker UI
    const inventoryCtx: PickInventoryContext = emptyPickInventoryContext(item.sku);

    if (item.inventoryTracking !== false && item.status === "short" && beforeItem.status !== "short") {
      await this.reconcileShortPickPhantomStockAndHold({
        item,
        beforeItem,
        order,
        warehouseLocationId,
        shortReason,
        userId,
        deviceType,
        sessionId,
        commandKey,
        inventoryCtx,
      });

      try {
        const queued = await this.queueShortPickReplen({
          item,
          order,
          warehouseLocationId,
          userId,
          operationKey: commandKey ? `${commandKey}:short-replen` : undefined,
          commandKey,
        });

        if (queued) {
          const taskStatus = queued.result.task?.status ?? null;
          inventoryCtx.locationId = queued.location.id;
          inventoryCtx.locationCode = queued.location.code;
          inventoryCtx.replen.triggered = true;
          inventoryCtx.replen.taskId = queued.result.task?.id ?? null;
          inventoryCtx.replen.taskStatus = taskStatus;
          inventoryCtx.replen.autoExecuted = false;
          inventoryCtx.replen.autoExecutedMoved = null;
          inventoryCtx.replen.autoExecutedFailed = taskStatus === "blocked";
          inventoryCtx.replen.autoExecuteFailReason = taskStatus === "blocked"
            ? queued.result.task?.exceptionReason || "blocked"
            : null;
          inventoryCtx.replen.stockout = false;
          inventoryCtx.replen.sourceLocationCode = queued.result.guidance?.sourceLocationCode ?? null;
          inventoryCtx.replen.sourceVariantSku = queued.result.guidance?.sourceVariantSku ?? null;
          inventoryCtx.replen.sourceVariantName = queued.result.guidance?.sourceVariantName ?? null;
          inventoryCtx.replen.qtyToMove = queued.result.task?.qtyTargetUnits ?? queued.result.guidance?.qtyTargetUnits ?? null;
        }
      } catch (replenErr: any) {
        const failReason = replenErr?.message || "unknown_error";
        platformLogger.warn("orders.picking_use_cases", { message: `[Replen] Short-pick queue failed for item=${item.id} sku=${item.sku}: ${failReason}` });
        inventoryCtx.replen.triggered = true;
        inventoryCtx.replen.autoExecuted = false;
        inventoryCtx.replen.autoExecutedFailed = true;
        inventoryCtx.replen.autoExecuteFailReason = failReason;
        await createLog({
          actionType: "short_pick_replen_queue_failed",
          pickerId: pickerId || undefined,
          pickerName: picker?.displayName || picker?.username || pickerId || undefined,
          orderId: item.orderId,
          orderNumber: order?.orderNumber,
          orderItemId: item.id,
          sku: item.sku,
          itemName: item.name,
          locationCode: item.location,
          reason: failReason,
          deviceType: deviceType || "desktop",
          sessionId,
        }).catch(() => {});
      }
    }

    // Every positive picker delta was committed with its inventory movement.
    // Build the same operator feedback for partial and final increments.
    if (pickDeductResult) {
      const deductResult = pickDeductResult;

      if (deductResult.success && !deductResult.noVariant) {
        // Deduction succeeded — check replen
        inventoryCtx.deducted = true;
        inventoryCtx.systemQtyAfter = deductResult.systemQtyAfter;
        inventoryCtx.locationId = deductResult.locationId;
        inventoryCtx.locationCode = deductResult.locationCode;

        if (deductResult.autoResolved) {
          inventoryCtx.resolution = {
            autoResolved: true,
            code: deductResult.autoResolved.code,
            reviewRequired: true,
            pickerBlocking: false,
            shipmentBlocking: false,
            message: deductResult.autoResolved.message,
          };

          if (!deductResult.reviewRecorded) {
            await this.recordInlineInventoryReview({
              item,
              order,
              commandKey,
              productVariantId: deductResult.productVariantId,
              locationId: deductResult.locationId,
              locationCode: deductResult.locationCode,
              resolution: deductResult.autoResolved,
              userId,
              deviceType,
              sessionId,
            });
          }
        }

        // Execute rule-owned inline replenishment before channel publication.
        // Capture committed movement for picker feedback; a failure retains
        // durable follow-up intent without reversing an already recorded pick.
        try {
          const replenResult = deductResult.prePickReplen ?? await this.replenishment.createAndExecuteReplen(
            deductResult.productVariantId,
            deductResult.locationId,
            userId,
            {
              orderId: item.orderId,
              orderItemId: item.id,
              orderNumber: order?.orderNumber ?? null,
              blocksShipment: false,
              ...(commandKey ? { operationKey: `${commandKey}:replen` } : {}),
            },
          );

          if (replenResult) {
            const taskStatus = replenResult.task?.status ?? null;
            const moved = Number(replenResult.moved ?? 0);
            const autoExecuted = taskStatus === "completed";
            const movedForPickBin = autoExecuted
              ? await this.describeInlineReplenMove(replenResult.task, deductResult.productVariantId, moved)
              : null;
            platformLogger.info("orders.picking_use_cases", { detail: `[Replen] Replen task for variant=${deductResult.productVariantId} loc=${deductResult.locationId}: ` +
              `status=${taskStatus ?? "none"} moved=${moved} base units` });
            inventoryCtx.replen.triggered = true;
            inventoryCtx.replen.taskId = replenResult.task?.id ?? null;
            inventoryCtx.replen.taskStatus = taskStatus;
            inventoryCtx.replen.autoExecuted = autoExecuted;
            inventoryCtx.replen.autoExecutedMoved = movedForPickBin?.pickQty ?? null;
            inventoryCtx.replen.autoExecutedMovedBaseUnits = movedForPickBin?.baseUnits ?? null;
            inventoryCtx.replen.autoExecutedMovedUom = movedForPickBin?.uom ?? null;
            inventoryCtx.replen.autoExecutedFailed = taskStatus === "blocked";
            inventoryCtx.replen.autoExecuteFailReason = taskStatus === "blocked"
              ? replenResult.task?.exceptionReason || "blocked"
              : null;
            inventoryCtx.replen.qtyToMove = autoExecuted
              ? movedForPickBin?.pickQty ?? null
              : replenResult.task?.qtyTargetUnits ?? null;

            // Fix: The "Zero Collision"
            // If the bin hit zero, it initially flipped binCountNeeded to true.
            // But if auto-replenishment immediately refilled it inline, we MUST suppress the bin count,
            // otherwise the picker receives a redundant count prompt that overlaps and crashes replen!
            if (autoExecuted && (movedForPickBin?.pickQty ?? 0) > 0) {
              inventoryCtx.binCountNeeded = false;
            }
          } else {
            // createAndExecuteReplen returned null — guidance check says no replen needed
            // (threshold not met, or no source stock). Nothing to do — this is the normal case.
            platformLogger.info("orders.picking_use_cases", { message: `[Replen] No replen needed after pick for variant=${deductResult.productVariantId} loc=${deductResult.locationId}` });
          }
        } catch (replenErr: any) {
          // Replen failed — never brick committed pick follow-ups; log durably and surface alert
          const failReason = replenErr?.message || "unknown_error";
          platformLogger.warn("orders.picking_use_cases", { message: `[Replen] Auto-execute failed for variant=${deductResult.productVariantId} loc=${deductResult.locationId}: ${failReason}` });

          // Still show replen triggered so UI surfaces the failure alert
          inventoryCtx.replen.triggered = true;
          inventoryCtx.replen.autoExecuted = false;
          inventoryCtx.replen.autoExecutedFailed = true;
          inventoryCtx.replen.autoExecuteFailReason = failReason.startsWith("execute_failed:") ? "execute_failed" : failReason;

          await createLog({
            actionType: "replen_auto_execute_failed",
            pickerId: pickerId || undefined,
            pickerName: picker?.displayName || picker?.username || pickerId || undefined,
            orderId: item.orderId,
            orderNumber: order?.orderNumber,
            orderItemId: item.id,
            sku: item.sku,
            itemName: item.name,
            locationCode: inventoryCtx.locationCode || item.location,
            reason: failReason,
            deviceType: deviceType || "desktop",
            sessionId,
          }).catch((err: any) => platformLogger.warn("orders.picking_use_cases", { message: "[PickingLog] replen failure log failed:", error: err.message }));
        }

        // The pick and required replenishment have committed. Channel publication
        // is downstream and never gates a physical pick (#64414): this call only
        // marks the product changed for the publication worker, which isolates
        // broken listings. If even the mark fails, log it; the scheduled sweep
        // republishes current quantities.
        if (this.channelSync) {
          try {
            await this.channelSync.queueSyncAfterInventoryChange(deductResult.productVariantId);
          } catch (publicationError) {
            platformLogger.error("pick_channel_publication_deferred", {
              outcome: "deferred_to_publication_sweep",
              error_code: (publicationError as { code?: unknown })?.code ?? "PICK_CHANNEL_PUBLICATION_FAILED",
              error_class: "transient",
              wms_order_id: item.orderId,
              order_item_id: item.id,
              product_variant_id: deductResult.productVariantId,
              command_key: commandKey ?? null,
              message: publicationError instanceof Error ? publicationError.message : String(publicationError),
            });
          }
        }

      } else if (!deductResult.success) {
        // The inventory movement failed, so the guarded legacy transaction kept
        // WMS progress at its prior state. Surface the shipment block without
        // logging a pick/short transition that did not commit.
        inventoryCtx.deducted = false;
        inventoryCtx.systemQtyAfter = deductResult.systemQty;
        inventoryCtx.locationId = deductResult.locationId;
        inventoryCtx.locationCode = deductResult.locationCode;
        inventoryCtx.binCountNeeded = false; // No bin count modal — picker shouldn't count inventory
        inventoryCtx.resolution = {
          autoResolved: false,
          code: deductResult.error,
          reviewRequired: true,
          pickerBlocking: deductResult.pickerBlocking ?? false,
          shipmentBlocking: deductResult.shipmentBlocking ?? true,
          message: deductResult.message,
        };
        if (inventoryCtx.resolution.shipmentBlocking) {
          forcePostPickStatus = "exception";
          await this.recordShipmentBlockingInventoryException({
            item,
            order,
            productVariantId: deductResult.productVariantId,
            locationId: deductResult.locationId,
            locationCode: deductResult.locationCode,
            systemQty: deductResult.systemQty,
            requestedQty: pickedQuantityDelta,
            error: deductResult.error,
            message: deductResult.message,
            userId,
            deviceType,
            sessionId,
          });
        }

        // Run the SAME replen check as the success path — picker needs full
        // guidance (source location, qty, method), not just a "no stock" boolean.
        if (deductResult.locationId) {
          const replenGuidance = await this.replenishment
            .checkReplenNeeded(deductResult.productVariantId, deductResult.locationId)
            .catch((err: any) => { platformLogger.warn("orders.picking_use_cases", { message: "[Replen] guidance check failed (deduct fail path):", error: err.message }); return null; });

          if (replenGuidance?.needed) {
            inventoryCtx.replen.triggered = true;
            inventoryCtx.replen.stockout = replenGuidance.stockout;
            inventoryCtx.replen.sourceLocationCode = replenGuidance.sourceLocationCode;
            inventoryCtx.replen.sourceVariantSku = replenGuidance.sourceVariantSku;
            inventoryCtx.replen.sourceVariantName = replenGuidance.sourceVariantName;
            inventoryCtx.replen.qtyToMove = replenGuidance.qtyTargetUnits || null;
          } else {
            // Replen not needed or can't be determined — fall back to reserve check
            const hasReserve = await this._hasReserveStock(deductResult.productVariantId);
            inventoryCtx.replen.stockout = !hasReserve;
          }
        } else {
          // No location context — can't check replen, just check reserve
          const hasReserve = await this._hasReserveStock(deductResult.productVariantId);
          inventoryCtx.replen.stockout = !hasReserve;
        }

        // Log discrepancy to picking_logs (fire-and-forget)
        await createLog({
          actionType: "inventory_discrepancy",
          pickerId: pickerId || undefined,
          pickerName: picker?.displayName || picker?.username || pickerId || undefined,
          orderId: item.orderId,
          orderNumber: order?.orderNumber,
          orderItemId: item.id,
          sku: item.sku,
          itemName: item.name,
          locationCode: inventoryCtx.locationCode || item.location,
          qtyRequested: pickedQuantityDelta,
          qtyBefore: deductResult.systemQty,
          qtyAfter: deductResult.systemQty,
          reason: deductResult.message,
          deviceType: deviceType || "desktop",
          sessionId,
        });
      }
      // else: noVariant = true (non-inventory item) — no deduction needed, inventoryCtx stays default
    }

    // ALWAYS update order progress (regardless of deduction result)
    const settings = await this.getPickSettings(orderForPick?.warehouseId ?? undefined);
    const postPickStatus = forcePostPickStatus ?? settings.postPickStatus;
    // Corrective work is a child of the original order, not a reversal of shipment history.
    if (!params.pickCorrectionId && !commandKey) {
      const projectedOrder = await this.storage.updateOrderProgress(item.orderId, postPickStatus);
      if (projectedOrder && ["ready_to_ship","picked","staged"].includes(projectedOrder.warehouseStatus)) this.triggerCartonizationShadow(projectedOrder.id);
    }

    if (pickDeductResult && !pickDeductResult.success) {
      return { success: false, error: pickDeductResult.error, message: pickDeductResult.message };
    }
    return { success: true, item, inventory: inventoryCtx };
  }

  /**
   * Planned shipment rows can be created before a picker has chosen the real
   * source bin. Once the pick ledger records the actual location, carry that
   * location onto any still-unresolved shipment items so downstream package /
   * ShipStation processing does not treat the early placeholder as final truth.
   */
  private async backfillPlannedShipmentItemPickLocation(
    db: Pick<DrizzleDb, "execute">,
    params: { orderItemId: number; productVariantId: number; locationId: number },
  ): Promise<void> {
    await backfillPlannedShipmentItemPickLocationInWms(db, params);
  }

  /** A delayed committed short is evidence of prior work, not authority to
   * release a reopened line's reservations or choose its current stock.
   * This early check does not replace the physical owner's commit-time locks. */
  private async isShortPickFollowupCurrent(item: OrderItem, order: Order | undefined, commandKey?: string): Promise<boolean> {
    if (!commandKey) return true; // legacy synchronous internal path
    const current = await this.storage.getOrderItemById(item.id);
    const same = order != null && order.id === item.orderId && order.onHold !== 1
      && order.orderEditOperationId == null && !["cancelled","shipped"].includes(order.warehouseStatus)
      && current != null && current.status === "short" && current.orderId === item.orderId
      && current.sku === item.sku && current.productId === item.productId
      && current.catalogProductId === item.catalogProductId && current.inventoryTracking === item.inventoryTracking
      && current.requiresShipping === item.requiresShipping
      && current.location === item.location && current.quantity === item.quantity
      && current.pickedQuantity === item.pickedQuantity && current.fulfilledQuantity === item.fulfilledQuantity
      && current.shortReason === item.shortReason && !current.onHold;
    if (!same) platformLogger.warn("orders.picking_use_cases", {
      message: "Short-pick follow-up skipped because its committed line is no longer current.",
      orderId: item.orderId, orderItemId: item.id, commandKey,
    });
    return same;
  }

  /** A short receipt is not permission to choose a different source. Reuse
   * the ordinary picker identity/eligibility resolver for both follow-ups.
   * No assigned bin or a changed/ambiguous source leaves the discrepancy
   * for review; the already-committed short itself remains valid. */
  private async resolveShortPickTarget(item: OrderItem, order: Order | undefined, warehouseLocationId?: number) {
    const skip = (reason: string) => {
      platformLogger.warn("orders.picking_use_cases", {
        message: "Short-pick stock follow-up skipped because its assigned source is no longer valid.",
        orderId: item.orderId, orderItemId: item.id, reason,
      });
      return null;
    };
    const assigned = item.location?.trim().toUpperCase();
    if (!assigned || ["U", "UNASSIGNED"].includes(assigned) || !order?.warehouseId || order.id !== item.orderId) return skip("short_pick_no_exact_source");
    try {
      const resolved = await this.resolvePickTarget(item, Math.max(1, item.quantity - item.pickedQuantity), {
        warehouseLocationId, warehouseId: order.warehouseId,
      });
      if (resolved.nonInventory) return skip("short_pick_non_inventory");
      if (resolved.target.warehouseId !== order.warehouseId || resolved.variant.isActive === false
        || !item.sku || resolved.variant.sku !== item.sku) return skip("short_pick_ineligible_source");
      const location = resolved.locations.find(candidate => candidate.id === resolved.target.locationId);
      return location ? { variant: resolved.variant, pickLocation: location } : skip("short_pick_source_missing");
    } catch (error) {
      if (!(error instanceof IntegrityError)) throw error;
      return skip(String(error.context?.reason ?? "short_pick_source_changed"));
    }
  }

  private async queueShortPickReplen(params: {
    operationKey?: string;
    commandKey?: string;
    item: OrderItem;
    order: Order | undefined;
    warehouseLocationId?: number;
    userId?: string;
  }): Promise<{ result: { task: any; moved: number; guidance?: any }; location: WarehouseLocation } | null> {
    const { item, order, warehouseLocationId, userId } = params;
    if (!await this.isShortPickFollowupCurrent(item, order, params.commandKey)) return null;
    const source = await this.resolveShortPickTarget(item, order, warehouseLocationId);
    if (!source) return null;
    const { variant, pickLocation } = source;

    const result = await this.replenishment.ensureQueuedReplenForShortPick(
      variant.id,
      pickLocation.id,
      userId,
      {
        orderId: item.orderId,
        orderItemId: item.id,
        orderNumber: order?.orderNumber ?? null,
        blocksShipment: false,
        operationKey: params.operationKey,
      },
    );

    return result ? { result, location: pickLocation } : null;
  }

  private async recordInlineInventoryReview(params: {
    commandKey?: string;
    item: OrderItem;
    order: Order | undefined;
    productVariantId: number;
    locationId: number;
    locationCode: string;
    resolution: InventoryAutoResolved;
    userId?: string;
    deviceType?: string;
    sessionId?: string;
  }): Promise<void> {
    const existing = async () => params.commandKey ? (await this.db.select().from(allocationExceptions).where(and(
      eq(allocationExceptions.orderItemId,params.item.id),sql`${allocationExceptions.metadata}->>'pickingCommandKey'=${params.commandKey}`)).limit(1))[0] : undefined;
    const [inserted] = await insertWmsAllocationExceptionReturningInWms(
      this.db,
      {
        orderId: params.item.orderId,
        orderItemId: params.item.id,
        orderNumber: params.order?.orderNumber ?? null,
        sku: params.item.sku,
        productVariantId: params.productVariantId,
        exceptionType: "inventory_auto_resolved",
        status: "needs_review",
        requestedQty: params.resolution.pickedQty,
        selectedLocationId: params.locationId,
        selectedLocationCode: params.locationCode,
        resolution: params.resolution.code === "picker_scan_bin_shortage"
          ? "picker_scan_count_correction"
          : "picker_confirmed_count_correction",
        autoFixedSetup: false,
        reviewReason: params.resolution.message,
        resolvedBy: params.userId || null,
        resolvedAt: this.clock(),
        metadata: {
          pickingCommandKey: params.commandKey,
          pickerNonBlocking: true,
          shipmentBlocking: false,
          observation: params.resolution.code === "picker_scan_bin_shortage"
            ? "validated_item_scan"
            : "picker_confirmed_physical_stock",
          adjustment: params.resolution.adjustment,
          systemQtyBefore: params.resolution.systemQtyBefore,
          pickedQty: params.resolution.pickedQty,
          deviceType: params.deviceType || null,
          sessionId: params.sessionId || null,
        },
      },
      { onConflictDoNothing: true },
    );
    const exception = inserted ?? await existing();
    if (!exception) throw new IntegrityError("Inline inventory review was not recorded", {commandKey:params.commandKey,orderItemId:params.item.id});

    const log = {
      actionType: "inventory_auto_resolved",
      pickerId: params.userId || undefined,
      orderId: params.item.orderId,
      orderNumber: params.order?.orderNumber,
      orderItemId: params.item.id,
      productId: params.item.productId,
      sku: params.item.sku,
      itemName: params.item.name,
      locationCode: params.locationCode,
      qtyRequested: params.resolution.pickedQty,
      qtyBefore: params.resolution.systemQtyBefore,
      qtyAfter: Math.max(0, params.resolution.systemQtyBefore + params.resolution.adjustment - params.resolution.pickedQty),
      qtyDelta: params.resolution.adjustment,
      reason: params.resolution.message,
      deviceType: params.deviceType || "desktop",
      sessionId: params.sessionId,
      pickMethod: params.resolution.code === "picker_scan_bin_shortage" ? "scan" : "manual",
      itemStatusBefore: params.item.status,
      itemStatusAfter: params.item.status,
      metadata: {
        exceptionId: exception.id,
        pickerNonBlocking: true,
        shipmentBlocking: false,
        resolutionCode: params.resolution.code,
      },
    };
    if (params.commandKey) await createPickingCommandLog(this.db as any,`${params.commandKey}:inventory_auto_resolved`,log);
    else await this.storage.createPickingLog(log);

    try {
      const { notify } = await import("../../notifications/in-app-notifications.api");
      await notify("allocation_review_needed", {
        title: `Inventory review needed: ${params.item.sku}`,
        message: params.resolution.message,
        data: {
          orderId: params.item.orderId,
          orderNumber: params.order?.orderNumber,
          orderItemId: params.item.id,
          sku: params.item.sku,
          selectedLocationId: params.locationId,
          selectedLocationCode: params.locationCode,
          exceptionId: exception.id,
          pickerNonBlocking: true,
        },
      });
    } catch (notifyErr: any) {
      platformLogger.warn("orders.picking_use_cases", { message: `[Pick] inline inventory review notification failed: ${notifyErr.message}` });
    }
  }

  private async recordShipmentBlockingInventoryException(params: {
    item: OrderItem;
    order: Order | undefined;
    productVariantId: number;
    locationId: number | null;
    locationCode: string | null;
    systemQty: number;
    requestedQty: number;
    error: string;
    message: string;
    userId?: string;
    deviceType?: string;
    sessionId?: string;
  }): Promise<void> {
    const { exception } = await this.createBlockingAllocationException({
      item: params.item,
      order: params.order,
      productVariantId: params.productVariantId,
      exceptionType: "inventory_deduction_failed",
      requestedQty: params.requestedQty,
      selectedLocationId: params.locationId,
      selectedLocationCode: params.locationCode,
      reviewReason: params.message,
      metadata: {
        pickerNonBlocking: true,
        shipmentBlocking: true,
        error: params.error,
        systemQty: params.systemQty,
        requestedQty: params.requestedQty,
        deviceType: params.deviceType || null,
        sessionId: params.sessionId || null,
        observedBy: params.userId || null,
      },
    });

    await this.storage.createPickingLog({
      actionType: "inventory_shipment_blocked",
      pickerId: params.userId || undefined,
      orderId: params.item.orderId,
      orderNumber: params.order?.orderNumber,
      orderItemId: params.item.id,
      productId: params.item.productId,
      sku: params.item.sku,
      itemName: params.item.name,
      locationCode: params.locationCode || params.item.location,
      qtyRequested: params.requestedQty,
      qtyBefore: params.systemQty,
      qtyAfter: params.systemQty,
      qtyDelta: 0,
      reason: params.message,
      deviceType: params.deviceType || "desktop",
      sessionId: params.sessionId,
      itemStatusBefore: params.item.status,
      itemStatusAfter: params.item.status,
      metadata: {
        exceptionId: exception.id,
        pickerNonBlocking: true,
        shipmentBlocking: true,
      },
    });
  }

  /** Internal: resolve pick location and deduct inventory via inventoryCore. */
  private async _deductInventory(
    item: OrderItem,
    beforeItem: OrderItem,
    opts: {
      quantity?: number;
      expectedPriorPickedQuantity?: number;
      warehouseLocationId?: number;
      warehouseId?: number | null;
      userId?: string;
      inventoryCore?: InventoryCore;
      pickMethod?: string;
      replenSourceLocationId?: number;
      confirmFoundOnShelf?: boolean;
      foundOnShelfObservation?: FoundOnShelfObservation;
      pickingAssignmentRevision?: string;
      confirmCaseBreak?: boolean;
      commandKey?: string;
    },
  ): Promise<DeductInventoryResult> {
    const pickedQty = opts.quantity ?? (item.pickedQuantity || item.quantity);
    if (!Number.isSafeInteger(pickedQty) || pickedQty <= 0) {
      throw new IntegrityError("Inventory pick quantity must be a positive safe integer", {
        reason: "inventory_pick_quantity_invalid",
        orderId: item.orderId,
        orderItemId: item.id,
        pickedQty,
      });
    }
    let resolved: Awaited<ReturnType<PickingUseCases["resolvePickTarget"]>>;
    try { resolved = await this.resolvePickTarget(beforeItem, pickedQty, opts); }
    catch (error) {
      if (!(error instanceof IntegrityError) || error.context?.reason !== "pick_location_unavailable") throw error;
      const evidence = error.context;
      return { success: false, error: "no_inventory", productVariantId: z.number().int().positive().parse(evidence.productVariantId),
        message: evidence.locationId ? error.message : `No pickable location has any stock for ${item.sku}`,
        locationId: evidence.locationId ?? null, locationCode: evidence.locationCode ?? null, systemQty: evidence.systemQty ?? 0,
        pickerBlocking: false, shipmentBlocking: true };
    }
    if (resolved.nonInventory) {
      if (opts.confirmFoundOnShelf === true && opts.commandKey) throw new IntegrityError(
        "The confirmed SKU is no longer inventory tracked. Refresh the order.", {reason:"picker_found_stock_observation_changed"});
      return { success: true, noVariant: true, productVariantId: 0, locationId: 0, locationCode: null, systemQtyAfter: 0 };
    }
    const { variant: productVariant, locations: allLocations, levels } = resolved;
    const pickLocationId = resolved.target.locationId;
    const assignedLocationCode = resolved.target.locationCode;
    const locationResolution = opts.warehouseLocationId !== undefined ? "explicit"
      : beforeItem.location && !["U", "UNASSIGNED"].includes(beforeItem.location.toUpperCase()) ? "assigned" : "fallback";
    const inventoryCore = opts.inventoryCore ?? this.inventoryCore;
    const pickLocation = allLocations.find(location => location.id === pickLocationId);
    const currentLevel = levels.find((l: any) => l.warehouseLocationId === pickLocationId);
    const systemQtyBeforePick = currentLevel?.variantQty ?? 0;
    const observation = opts.confirmFoundOnShelf === true && (opts.commandKey || opts.foundOnShelfObservation)
      ? this.requireFoundStockObservation({
        ...opts, beforeItem, effectivePickedQuantity: Number(item.pickedQuantity),
      }, resolved.target) : undefined;
    if (observation && observation.systemQty !== systemQtyBeforePick) throw new IntegrityError(
      "The displayed stock count changed. Refresh the order before confirming found stock.",
      {reason:"picker_found_stock_observation_changed"});

    let systemQtyAvailableForPick = systemQtyBeforePick;
    let autoResolvedInventory: InventoryAutoResolved | undefined;
    let prePickReplen: PrePickReplenResult | undefined;

    if (systemQtyAvailableForPick < pickedQty) {
      // A retrospective Yes is not an observation of stock presently in this bin.
      if (opts.pickMethod === "missed_pick_confirmation") {
        throw new PickCorrectionError("SOURCE_INVENTORY_REVIEW_REQUIRED",
          "The recorded source bin cannot cover this missed pick. Inventory review is required; no stock was added.");
      }
      const isScanVerified = opts.pickMethod === "scan";
      const canTrustLocation = locationResolution === "assigned" || locationResolution === "explicit";
      const locationIsPickerSafe =
        pickLocation?.isPickable === 1 &&
        pickLocation?.isActive === 1 &&
        !pickLocation?.cycleCountFreezeId;

      if (canTrustLocation && locationIsPickerSafe) {
        const locationCode = pickLocation?.code || assignedLocationCode || String(pickLocationId);
        const guidance =
          typeof this.replenishment?.checkReplenNeeded === "function"
            ? await this.replenishment
                .checkReplenNeeded(productVariant.id, pickLocationId, {
                  forceWhenAtOrBelowZero: true,
                  minDestinationQty: pickedQty - systemQtyAvailableForPick,
                })
                .catch((err: any) => {
                  platformLogger.warn("orders.picking_use_cases", {
                    message: `[Replen] pre-pick guidance failed for item=${item.id} sku=${item.sku}:`,
                    error: err?.message || err,
                  });
                  return null;
                })
            : null;

        if (
          guidance?.needed &&
          !guidance.stockout &&
          guidance.executionMode === "inline" &&
          guidance.sourceLocationCode
        ) {
          // Preserve configured inline replenishment without making the
          // picker answer a question. An old "No" retry cannot open a case.
          if (opts.confirmCaseBreak !== false && opts.confirmFoundOnShelf !== true) {
            prePickReplen = await this.tryInlineReplenBeforePick({
              productVariantId: productVariant.id,
              locationId: pickLocationId,
              item,
              order: await this.storage.getOrderById(item.orderId),
              userId: opts.userId,
              replenSourceLocationId: opts.replenSourceLocationId,
              commandKey: opts.commandKey,
              minDestinationQty: pickedQty - systemQtyAvailableForPick,
              precheckedGuidance: guidance,
            });
            if (prePickReplen) {
              const afterReplenLevel = await inventoryCore.getLevel(productVariant.id, pickLocationId);
              systemQtyAvailableForPick = afterReplenLevel?.variantQty ?? systemQtyAvailableForPick;
            }
          }
        }
      }

      if (systemQtyAvailableForPick < pickedQty) {
        if (canTrustLocation && locationIsPickerSafe) {
          const locationCode = pickLocation?.code || assignedLocationCode || String(pickLocationId);
          if (opts.confirmFoundOnShelf === false) {
            return {
              success: false,
              error: "found_on_shelf_confirmation_required",
              message: `System shows ${systemQtyAvailableForPick} on hand in ${locationCode}. Confirm found in ${locationCode} & Pick?`,
              productVariantId: productVariant.id,
              locationId: pickLocationId,
              locationCode,
              systemQty: systemQtyAvailableForPick,
              pickerBlocking: true,
              shipmentBlocking: false,
            };
          }
          const adjustment = pickedQty - systemQtyAvailableForPick;
          const resolutionCode = isScanVerified ? "picker_scan_bin_shortage" : "picker_confirmed_bin_shortage";
          const observationLabel = isScanVerified ? "Picker scan" : "Picker confirmation";
          const prefix = opts.confirmFoundOnShelf === true ? "found_at_pick: " : "";
          const message =
            `${prefix}${observationLabel} found ${pickedQty} ${productVariant.sku} at ${locationCode}; ` +
            `system had ${systemQtyAvailableForPick}. Added ${adjustment} before pick and queued review.`;

          await adjustOrReconcileStock(inventoryCore, {
            productVariantId: productVariant.id,
            warehouseLocationId: pickLocationId,
            qtyDelta: adjustment,
            ...(observation ? {pickerCountBasis:observation.systemQty} : {}),
            reason: message,
            userId: opts.userId,
            commandKey: pickerAdjustmentKey("found-on-shelf-adjustment", opts.commandKey, {
              orderItemId: item.id,
              productVariantId: productVariant.id,
              warehouseLocationId: pickLocationId,
              qtyDelta: adjustment,
              systemQtyBefore: systemQtyAvailableForPick,
              pickedQuantity: item.pickedQuantity,
            }),
          });

          autoResolvedInventory = {
            code: resolutionCode,
            adjustment,
            systemQtyBefore: systemQtyAvailableForPick,
            pickedQty,
            message,
          };
          systemQtyAvailableForPick += adjustment;
        } else {
          const locationCode = pickLocation?.code || assignedLocationCode || null;
          return {
            success: false,
            error: "insufficient_inventory",
            message: `Bin ${locationCode || pickLocationId} has ${systemQtyBeforePick} for ${item.sku}, but ${pickedQty} is needed`,
            productVariantId: productVariant.id,
            locationId: pickLocationId,
            locationCode,
            systemQty: systemQtyBeforePick,
            pickerBlocking: false,
            shipmentBlocking: true,
          };
        }
      }
    }

    const picked = await inventoryCore.pickItem({
      productVariantId: productVariant.id,
      warehouseLocationId: pickLocationId,
      qty: pickedQty,
      orderId: item.orderId,
      orderItemId: item.id,
      expectedPriorPickedQuantity:
        opts.expectedPriorPickedQuantity ?? Number(beforeItem.pickedQuantity ?? 0),
      userId: opts.userId,
    });

    if (!picked) {
      const level = await inventoryCore.getLevel(productVariant.id, pickLocationId);
      const loc = allLocations.find(l => l.id === pickLocationId);
      return {
        success: false,
        error: "insufficient_inventory",
        message: `Concurrent pick claimed stock for ${item.sku}`,
        productVariantId: productVariant.id,
        locationId: pickLocationId,
        locationCode: loc?.code || assignedLocationCode,
        systemQty: level?.variantQty ?? 0,
        pickerBlocking: false,
        shipmentBlocking: true,
      };
    }

    // Read back updated level for accurate systemQtyAfter
    const updatedLevel = await inventoryCore.getLevel(productVariant.id, pickLocationId);
    const loc = allLocations.find(l => l.id === pickLocationId);

    platformLogger.info("orders.picking_use_cases", { message: `[Inventory] Picked: ${pickedQty} variant units of ${productVariant.id} from location ${pickLocationId}` });

    return {
      success: true,
      productVariantId: productVariant.id,
      locationId: pickLocationId,
      locationCode: loc?.code || assignedLocationCode || "",
      systemQtyAfter: updatedLevel?.variantQty ?? 0,
      autoResolved: autoResolvedInventory,
      prePickReplen,
    };
  }

  private async tryInlineReplenBeforePick(params: {
    productVariantId: number;
    locationId: number;
    item: OrderItem;
    order: Order | undefined;
    userId?: string;
    replenSourceLocationId?: number;
    minDestinationQty?: number;
    precheckedGuidance?: any;
    commandKey?: string;
  }): Promise<PrePickReplenResult | undefined> {
    const guidance =
      params.precheckedGuidance ??
      (await this.replenishment
        .checkReplenNeeded(params.productVariantId, params.locationId, {
          forceWhenAtOrBelowZero: true,
          minDestinationQty: params.minDestinationQty,
        })
        .catch((err: any) => {
          platformLogger.warn("orders.picking_use_cases", {
            message: `[Replen] pre-pick guidance failed for item=${params.item.id} sku=${params.item.sku}:`,
            error: err?.message || err,
          });
          return null;
        }));

    if (
      !guidance?.needed ||
      guidance.stockout ||
      guidance.executionMode !== "inline" ||
      !guidance.sourceLocationCode
    ) {
      if (params.replenSourceLocationId != null && guidance?.executionMode !== "queue") {
        throw new IntegrityError("The designated replenishment bin cannot supply this pick. Refresh the order and verify the bin.", {reason:"replen_source_unavailable", orderItemId:params.item.id});
      }
      return undefined;
    }

    const replenResult = await this.replenishment.createAndExecuteReplen(
      params.productVariantId,
      params.locationId,
      params.userId,
      {
        orderId: params.item.orderId,
        orderItemId: params.item.id,
        orderNumber: params.order?.orderNumber ?? null,
        blocksShipment: false,
        forceWhenAtOrBelowZero: true,
        triggeredBy: `pick_shortage_${guidance.replenMethod}`,
        ...(params.commandKey ? {operationKey:`${params.commandKey}:pre-replen`} : {}),
        ...(params.minDestinationQty != null ? { minDestinationQty: params.minDestinationQty } : {}),
        ...(params.replenSourceLocationId != null
          ? { preferredSourceLocationId: params.replenSourceLocationId }
          : {}),
      },
    );

    if (!replenResult || replenResult.task?.status !== "completed") {
      return undefined;
    }

    return replenResult;
  }

  /** Check if any non-pick location has stock for this variant OR its fungible source (e.g. case variant) */
  private async _hasReserveStock(productVariantId: number): Promise<boolean> {
    const locations = await this.storage.getAllWarehouseLocations();
    const hasNonPick = (varId: number) =>
      this.inventoryCore.getLevelsByVariant(varId).then(levels =>
        levels.some(l => {
          const loc = locations.find(wl => wl.id === l.warehouseLocationId);
          return loc && loc.locationType !== "pick" && l.variantQty > 0;
        }),
      );

    // Check exact variant first
    if (await hasNonPick(productVariantId)) return true;

    // Check fungible source variants (e.g. C800 case for P25 pack)
    const variant = await this.storage.getProductVariantById(productVariantId);
    if (!variant?.productId) return false;

    const siblings = await this.storage.getProductVariantsByProductId(variant.productId);
    const sources = siblings.filter(v => v.id !== productVariantId && v.hierarchyLevel > variant.hierarchyLevel && v.isActive);
    for (const src of sources) {
      if (await hasNonPick(src.id)) return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // 2. claimOrder
  // -------------------------------------------------------------------------

  private async completeCanonicalUnpick(
    context: InventoryAvailabilityRuntimeClaimContext,
    input: {
      commandKey?: string;
      beforeItem: OrderItem;
      claim: CanonicalClaimCursor;
      variantId?: number;
      requestedQty: number;
      userId?: string;
      reason?: string;
    },
  ): Promise<{
    item: OrderItem;
    inventory: PickInventoryContext;
    qtyBefore: number;
    qtyAfter: number;
    qtyDelta: number;
    idempotentReplay: boolean;
  }> {
    if (!context.getClaimLinePickMovementCursor) {
      throw new IntegrityError("Canonical claim pick-movement cursor lookup is not configured", {
        reason: "canonical_pick_movement_cursor_lookup_missing",
        orderId: input.beforeItem.orderId,
        orderItemId: input.beforeItem.id,
      });
    }
    const pickMovementCursor = await context.getClaimLinePickMovementCursor(
      input.claim.claimId,
      input.beforeItem.id,
    );
    const qtyBefore = Number(input.beforeItem.pickedQuantity ?? 0);
    const fulfilledQuantity = Number(input.beforeItem.fulfilledQuantity ?? 0);
    if (!Number.isSafeInteger(fulfilledQuantity) || fulfilledQuantity < 0 || fulfilledQuantity > qtyBefore) {
      throw new IntegrityError("Canonical unpick progress has invalid fulfilled custody", {
        reason: "canonical_fulfilled_custody_invalid",
        orderId: input.beforeItem.orderId,
        orderItemId: input.beforeItem.id,
        pickedQuantity: qtyBefore,
        fulfilledQuantity,
      });
    }
    const quantity = Math.min(input.requestedQty, qtyBefore - fulfilledQuantity);
    const qtyAfter = qtyBefore - quantity;
    const actor = canonicalPickerActor(input.userId);
    const reason = input.reason?.trim() || "Picker unpick";
    const wmsProgress = {
      expectedStatus: input.beforeItem.status as "completed" | "in_progress" | "short",
      expectedPickedQuantity: qtyBefore,
      expectedFulfilledQuantity: fulfilledQuantity,
      targetStatus: qtyAfter === 0 ? "pending" as const : "in_progress" as const,
      targetPickedQuantity: qtyAfter,
    };
    const request = {
      claimId: input.claim.claimId,
      orderItemId: input.beforeItem.id,
      quantity: String(quantity),
      wmsProgress,
      idempotencyKey: input.commandKey ?? canonicalPickerCommandKey("unpick", {
        claimId: input.claim.claimId,
        orderId: input.beforeItem.orderId,
        orderItemId: input.beforeItem.id,
        quantity,
        actor,
        wmsProgress,
        pickMovementCursor,
      }),
      actor,
      reason,
    };
    const canonicalResult = await context.canonical.unpickClaimLine(input.commandKey
      ? await freezeCanonicalPickingRequest(this.db, input.commandKey, request) : request);

    const item = await this.storage.getOrderItemById(input.beforeItem.id);
    if (!item || item.status !== wmsProgress.targetStatus || item.pickedQuantity !== qtyAfter) {
      throw new IntegrityError("Canonical unpick committed but its WMS progress projection could not be verified", {
        reason: "canonical_wms_unpick_readback_failed",
        orderId: input.beforeItem.orderId,
        orderItemId: input.beforeItem.id,
      });
    }
    if (canonicalResult.idempotentReplay === true) {
      return {
        item,
        inventory: emptyPickInventoryContext(input.beforeItem.sku),
        qtyBefore: item.pickedQuantity,
        qtyAfter: item.pickedQuantity,
        qtyDelta: 0,
        idempotentReplay: true,
      };
    }
    const locations = await this.storage.getAllWarehouseLocations();
    const restoredLocationIds = new Set(canonicalResult.warehouseLocationIds);
    const assignedLocationCode = input.beforeItem.location?.trim().toUpperCase() ?? "";
    const location = locations.find((candidate) =>
      restoredLocationIds.has(candidate.id)
      && candidate.code?.trim().toUpperCase() === assignedLocationCode)
      ?? locations.find((candidate) => restoredLocationIds.has(candidate.id));
    const inventory = emptyPickInventoryContext(input.beforeItem.sku);
    if (location && input.variantId != null) {
      const level = await this.inventoryCore.getLevel(input.variantId, location.id);
      inventory.locationId = location.id;
      inventory.locationCode = location.code;
      inventory.systemQtyAfter = Number(level?.variantQty ?? 0);
      inventory.resolution.autoResolved = true;
      inventory.resolution.code = "unpick_reversed";
      inventory.resolution.message = "Canonical picked inventory was returned through exact claim lineage";
    }
    return { item, inventory, qtyBefore, qtyAfter, qtyDelta: -quantity, idempotentReplay: false };
  }

  async reconcilePendingCommand(params: {
    action: "pick" | "unpick";
    itemId: number;
    commandId: string;
    checkOnly?: boolean;
    userId?: string;
  }): Promise<PickingCommandReconciliationResult> {
    const key = pickingCommandKey(params.action, params.commandId);
    // The old client may omit checkOnly. A lookup is never a cancellation:
    // an unseen request may still arrive, and a prepared request can still commit.
    // Keep the legacy response field false and expose only the same actor's receipt.
    if (!params.userId?.trim()) return { status: "missing", canRelease: false, completed: false };
    const command = await readPickingCommand(this.db, key);
    if (!command || command.order_item_id !== params.itemId || command.request_payload.actor !== canonicalPickerActor(params.userId)) {
      return { status: "missing", canRelease: false, completed: false };
    }
    return {
      status: command.physical_receipt ? "committed" : "uncommitted",
      canRelease: false,
      completed: Boolean(command.completed_at),
    };
  }

  async unpickItem(itemId: number, params: Parameters<PickingUseCases["performUnpickItem"]>[1], assignmentActor?: string): Promise<UnpickItemResult> {
    if (!params.commandId) return this.performUnpickItem(itemId, params);
    const key = pickingCommandKey("unpick", params.commandId);
    await preparePickingCommand(this.db, key, { action: "unpick", itemId, actor: canonicalPickerActor(params.userId),
      params: JSON.parse(JSON.stringify(params)) }, this.clock, assignmentActor);
    return executePickingCommand(this.db, key, async command => {
      if (command.physical_receipt) return this.resumePickingCommand(command);
      try {
        if (assignmentActor !== undefined) await requirePreparedPickingAssignment(this.db, command);
        const result = await this.performUnpickItem(itemId, params, command);
        const committed = await readPickingCommand(this.db, key);
        return committed?.physical_receipt ? this.resumePickingCommand(committed) : result;
      } catch (error) {
        const committed = await readPickingCommand(this.db, key);
        if (committed?.physical_receipt) return this.resumePickingCommand(committed);
        throw error;
      }
    });
  }

  private async performUnpickItem(itemId: number, params: {
    commandId?: string;
    qty: number;
    userId?: string;
    reason?: string;
    deviceType?: string;
    sessionId?: string;
  }, command: PickingCommandRecord | null = null): Promise<UnpickItemResult> {
    const requestedQty = Number(params.qty);
    if (!Number.isSafeInteger(requestedQty) || requestedQty <= 0 || requestedQty > 2_147_483_647) {
      throw new ValidationError("qty must be a positive integer");
    }

    const beforeItem = command ? pickingCommandBeforeItem(command) : await this.storage.getOrderItemById(itemId);
    if (!beforeItem) {
      throw new IntegrityError(`Item ${itemId} not found`);
    }

    const orderBefore = await this.storage.getOrderById(beforeItem.orderId);
    if (!orderBefore) {
      throw new IntegrityError(`Order ${beforeItem.orderId} not found`);
    }

    if (orderBefore.onHold === 1 || orderBefore.orderEditOperationId != null) {
      return {
        success: false,
        error: "order_on_hold",
        message: `Cannot unpick item ${itemId}: order ${beforeItem.orderId} is on hold`,
      };
    }

    if (!["ready", "in_progress"].includes(orderBefore.warehouseStatus)) {
      return {
        success: false,
        error: "order_not_unpickable",
        message: `Cannot unpick item ${itemId}: order ${beforeItem.orderId} is ${orderBefore.warehouseStatus}`,
      };
    }

    const beforePickedQty = beforeItem.pickedQuantity || 0;
    const beforeFulfilledQty = beforeItem.fulfilledQuantity || 0;
    if (!Number.isSafeInteger(beforePickedQty) || beforePickedQty < 0
      || !Number.isSafeInteger(beforeFulfilledQty) || beforeFulfilledQty < 0
      || beforeFulfilledQty > beforePickedQty) {
      throw new IntegrityError(`Cannot unpick item ${itemId}: fulfilled custody is invalid`, {
        reason: "fulfilled_custody_invalid",
        orderId: beforeItem.orderId,
        orderItemId: beforeItem.id,
        pickedQuantity: beforePickedQty,
        fulfilledQuantity: beforeFulfilledQty,
      });
    }
    if (beforePickedQty - beforeFulfilledQty <= 0) {
      return { success: true, item: beforeItem, inventory: emptyPickInventoryContext(beforeItem.sku) };
    }

    let variant: any | undefined;
    let location: WarehouseLocation | undefined;
    let inventoryTracked = false;

    if (["completed", "in_progress", "short"].includes(beforeItem.status)) {
      variant = beforeItem.catalogProductId != null && beforeItem.productId != null
        ? await this.storage.getProductVariantById(beforeItem.productId)
        : await this.storage.getProductVariantBySku(beforeItem.sku);
      this.assertTrackedSnapshotMatchesVariant(beforeItem, variant);
      inventoryTracked = !(beforeItem.inventoryTracking === false && beforeItem.catalogProductId != null)
        && beforeItem.requiresShipping === 1
        && variant?.requiresShipping !== false
        && variant?.trackInventory !== false;
    }

    const executeLegacyUnpick = async (tx: any) => {
      const lockedOrder = await tx.execute(sql`
        SELECT warehouse_status, on_hold, order_edit_operation_id
        FROM wms.orders
        WHERE id = ${beforeItem.orderId}
          AND warehouse_id IS NOT DISTINCT FROM ${orderBefore.warehouseId ?? null}
        FOR UPDATE
      `);

      if (!lockedOrder.rows?.length) {
        throw new IntegrityError(`Order ${beforeItem.orderId} not found`);
      }

      const orderState = lockedOrder.rows[0];
      await assertCurrentPickingAssignment(tx, beforeItem.orderId, preparedPickingAssignmentRevision(command));
      if (Number(orderState.on_hold) === 1 || orderState.order_edit_operation_id != null) {
        throw new IntegrityError(
          `Cannot unpick item ${itemId}: order ${beforeItem.orderId} is on hold`,
          { reason: "order_on_hold", orderId: beforeItem.orderId, orderItemId: itemId },
        );
      }
      if (!["ready", "in_progress"].includes(orderState.warehouse_status)) {
        throw new IntegrityError(
          `Cannot unpick item ${itemId}: order ${beforeItem.orderId} is ${orderState.warehouse_status}`,
          { reason: "order_not_unpickable", orderId: beforeItem.orderId, orderItemId: itemId },
        );
      }

      const lockedItem = await tx.execute(sql`
        SELECT id, status, picked_quantity, COALESCE(fulfilled_quantity, 0) AS fulfilled_quantity,
          quantity, short_reason, picked_at
        FROM wms.order_items
        WHERE id = ${itemId}
          AND order_id = ${beforeItem.orderId}
          AND sku = ${beforeItem.sku}
          AND product_id IS NOT DISTINCT FROM ${beforeItem.productId ?? null}
          AND catalog_product_id IS NOT DISTINCT FROM ${beforeItem.catalogProductId ?? null}
          AND inventory_tracking IS NOT DISTINCT FROM ${beforeItem.inventoryTracking ?? null}
          AND location IS NOT DISTINCT FROM ${beforeItem.location ?? null}
          AND requires_shipping = ${beforeItem.requiresShipping}
        FOR UPDATE
      `);

      if (!lockedItem.rows?.length) {
        throw new IntegrityError(`Item ${itemId} inventory identity changed before unpick`, {
          reason: "unpick_identity_changed", orderId: beforeItem.orderId, orderItemId: itemId,
        });
      }

      const itemState = lockedItem.rows[0];
      const lockedProjection = projectLockedPickProgress(beforeItem, itemState);
      const lockedPickedQty = lockedProjection.pickedQuantity;
      const lockedFulfilledQty = Number(itemState.fulfilled_quantity);
      if (!Number.isSafeInteger(lockedFulfilledQty) || lockedFulfilledQty < 0
        || lockedFulfilledQty > lockedPickedQty) {
        throw new IntegrityError(`Cannot unpick item ${itemId}: locked fulfilled custody is invalid`, {
          reason: "locked_fulfilled_custody_invalid",
          orderId: beforeItem.orderId,
          orderItemId: itemId,
          pickedQuantity: lockedPickedQty,
          fulfilledQuantity: itemState.fulfilled_quantity,
        });
      }
      const lockedReversibleQty = lockedPickedQty - lockedFulfilledQty;
      if (lockedReversibleQty <= 0) {
        return {
          item: { ...lockedProjection, fulfilledQuantity: lockedFulfilledQty },
          inventory: emptyPickInventoryContext(beforeItem.sku),
          qtyBefore: lockedPickedQty,
          qtyAfter: lockedPickedQty,
          qtyDelta: 0,
          idempotentReplay: true,
        };
      }
      const lockedQuantity = Number(itemState.quantity);
      if (lockedProjection.status !== beforeItem.status
        || lockedPickedQty !== beforePickedQty
        || lockedFulfilledQty !== beforeFulfilledQty
        || lockedQuantity !== Number(beforeItem.quantity)) {
        throw new IntegrityError(`Item ${itemId} pick progress changed while waiting for its unpick lock`, {
          reason: "unpick_progress_conflict",
          orderId: beforeItem.orderId,
          orderItemId: itemId,
          expectedStatus: beforeItem.status,
          actualStatus: lockedProjection.status,
          expectedPickedQuantity: beforePickedQty,
          actualPickedQuantity: lockedPickedQty,
          expectedFulfilledQuantity: beforeFulfilledQty,
          actualFulfilledQuantity: lockedFulfilledQty,
          expectedQuantity: beforeItem.quantity,
          actualQuantity: lockedQuantity,
        });
      }

      const lockedActualUnpickQty = Math.min(requestedQty, lockedReversibleQty);
      const newPickedQty = lockedPickedQty - lockedActualUnpickQty;

      if (inventoryTracked) {
        if (!variant?.id) {
          throw new IntegrityError(`Tracked picker SKU ${beforeItem.sku} has no active catalog variant`, {
            reason: "legacy_picker_variant_missing",
            orderId: beforeItem.orderId,
            orderItemId: beforeItem.id,
            sku: beforeItem.sku,
          });
        }
        const txInventoryCore =
          typeof this.inventoryCore.withTx === "function"
            ? this.inventoryCore.withTx(tx)
            : this.inventoryCore;

        if (typeof txInventoryCore.unpickItem !== "function") {
          throw new IntegrityError("Inventory unpick service is not configured");
        }

        if (typeof txInventoryCore.getOrderItemPickedCostQuantity !== "function") {
          throw new IntegrityError("Inventory lot-cost custody lookup is not configured", {
            reason: "picked_cost_custody_lookup_unavailable",
            orderId: beforeItem.orderId,
            orderItemId: itemId,
          });
        }
        const backedPickedQuantity = await txInventoryCore.getOrderItemPickedCostQuantity({
          orderId: beforeItem.orderId,
          orderItemId: beforeItem.id,
          productVariantId: variant.id,
        });
        if (!Number.isSafeInteger(backedPickedQuantity)
          || backedPickedQuantity < 0
          || backedPickedQuantity > lockedPickedQty) {
          throw new IntegrityError(`Cannot unpick item ${itemId}: lot-cost custody does not match WMS progress`, {
            reason: "picked_cost_custody_mismatch",
            orderId: beforeItem.orderId,
            orderItemId: itemId,
            wmsPickedQuantity: lockedPickedQty,
            costCustodyQuantity: backedPickedQuantity,
          });
        }
        const physicalUnpickQuantity = Math.max(0, backedPickedQuantity - newPickedQty);
        if (physicalUnpickQuantity > 0) {
          const locationCode = (beforeItem.location || "").trim().toUpperCase();
          if (!locationCode || ["U", "UNASSIGNED"].includes(locationCode)) {
            throw new IntegrityError("Recorded physical work has no exact bin assignment to reverse", {
              reason: "unpick_location_missing", orderId: beforeItem.orderId, orderItemId: itemId,
            });
          }
          // Keep lookup and reversal on this connection. The shared source owner
          // rejects ambiguity; it never chooses a new bin for recorded work.
          const candidates = await tx.select().from(warehouseLocations)
            .where(sql`upper(trim(${warehouseLocations.code})) = ${locationCode}`).for("share");
          let source: ReturnType<typeof selectPickingSource>;
          try {
            source = selectPickingSource({ assignedCode: locationCode,
              warehouseId: orderBefore.warehouseId ?? null, quantity: physicalUnpickQuantity,
              locations: candidates, levels: [] });
          } catch (error) {
            if (!(error instanceof PickingSourcePlanError)) throw error;
            throw new IntegrityError(error.message, { reason: error.code,
              orderId: beforeItem.orderId, orderItemId: itemId });
          }
          location = candidates.find((candidate: WarehouseLocation) => candidate.id === source.id);
          const reversed = await txInventoryCore.unpickItem({
            productVariantId: variant.id,
            warehouseLocationId: source.id,
            qty: physicalUnpickQuantity,
            orderId: beforeItem.orderId,
            orderItemId: beforeItem.id,
            userId: params.userId,
            reason: params.reason || "Picker unpick",
          });

          if (!reversed) {
            throw new IntegrityError(
              `Cannot unpick item ${itemId}: picked inventory was not available to reverse`,
              { reason: "picked_inventory_unavailable", orderId: beforeItem.orderId, orderItemId: itemId },
            );
          }
        }
      }

      const newStatus: ItemStatus = newPickedQty <= 0 ? "pending" : "in_progress";
      const itemUpdates: Record<string, any> = {
        status: newStatus,
        pickedQuantity: newPickedQty,
      };
      if (newStatus === "pending") {
        itemUpdates.pickedAt = null;
      }

      const updatedItem = await persistWmsOrderItemPickProgress(tx, {
        itemId,
        status: itemUpdates.status as ItemStatus,
        pickedQuantity: itemUpdates.pickedQuantity,
        shortReason: itemState.status === "short" ? null : undefined,
        pickedAt: itemUpdates.pickedAt,
      });

      if (!updatedItem) throw new IntegrityError(`Item ${itemId} not found`);
      await this.recordConfirmationOnlyPick(tx, beforeItem, updatedItem as OrderItem, params.userId);

      await reconcileWmsPickingProgress(tx, beforeItem.orderId, "ready_to_ship",
        params.userId || "system:picker_unpick", () => new Date());

      const inventory = emptyPickInventoryContext(beforeItem.sku);
      if (variant?.id && location?.id) {
        inventory.locationId = location.id;
        inventory.locationCode = location.code;
        inventory.resolution.autoResolved = true;
        inventory.resolution.code = "unpick_reversed";
        inventory.resolution.message = "Picked inventory was returned to on-hand";
      }

      if (command) await commitPickingReceipt(tx, command.command_key, { item: updatedItem, deductResult: null, inventory }, this.clock());
      return {
        item: updatedItem as OrderItem,
        inventory,
        qtyBefore: lockedPickedQty,
        qtyAfter: newPickedQty,
        qtyDelta: -lockedActualUnpickQty,
        idempotentReplay: false,
      };
    };

    const result = ["completed", "in_progress", "short"].includes(beforeItem.status) && this.runtimeClaimExecutor
      ? await this.runtimeClaimExecutor.execute(async (context) => {
          if (context.authority === "canonical" && inventoryTracked) {
            if (!context.getClaimOwningPickedLine) {
              throw new IntegrityError("Canonical picked-claim lookup is not configured", {
                reason: "canonical_pick_claim_lookup_missing",
                orderId: beforeItem.orderId,
                orderItemId: beforeItem.id,
              });
            }
            const claim = await context.getClaimOwningPickedLine(beforeItem.orderId, beforeItem.id);
            if (!claim) {
              if (["in_progress", "short"].includes(beforeItem.status)) {
                return this.db.transaction(executeLegacyUnpick);
              }
              throw new IntegrityError("The completed WMS item has no canonical picked claim line to reverse", {
                reason: "canonical_picked_claim_missing",
                orderId: beforeItem.orderId,
                orderItemId: beforeItem.id,
              });
            }
            return this.completeCanonicalUnpick(context, {
              commandKey: command?.command_key,
              beforeItem,
              claim,
              variantId: variant?.id == null ? undefined : Number(variant.id),
              requestedQty,
              userId: params.userId,
              reason: params.reason,
            });
          }
          if (context.authority === "canonical") {
              return this.db.transaction(executeLegacyUnpick);
          }
          if (!context.legacyDb) {
            throw new IntegrityError("Legacy picker authority transaction is unavailable", {
              reason: "legacy_picker_transaction_missing",
              orderId: beforeItem.orderId,
              orderItemId: itemId,
            });
          }
          return executeLegacyUnpick(context.legacyDb);
        })
      : await this.db.transaction(executeLegacyUnpick);

    if (command) {
      const committed = await readPickingCommand(this.db, command.command_key);
      if (committed?.physical_receipt) return this.resumePickingCommand(committed);
    }

    if (result.idempotentReplay) {
      return { success: true, item: result.item, inventory: result.inventory };
    }

    const actorId = params.userId || orderBefore.assignedPickerId || undefined;
    const actor = actorId ? await this.storage.getUser(actorId) : null;
    await this.storage.createPickingLog({
      actionType: "item_unpicked",
      pickerId: actorId,
      pickerName: actor?.displayName || actor?.username || actorId,
      pickerRole: actor?.role,
      orderId: beforeItem.orderId,
      orderNumber: orderBefore.orderNumber,
      orderItemId: beforeItem.id,
      sku: beforeItem.sku,
      itemName: beforeItem.name,
      locationCode: beforeItem.location,
      qtyRequested: beforeItem.quantity,
      qtyBefore: result.qtyBefore,
      qtyAfter: result.qtyAfter,
      qtyDelta: result.qtyDelta,
      reason: params.reason || "Picker unpick",
      itemStatusBefore: beforeItem.status,
      itemStatusAfter: result.item.status,
      deviceType: params.deviceType || "desktop",
      sessionId: params.sessionId,
      pickMethod: "unpick",
    });

    return { success: true, item: result.item, inventory: result.inventory };
  }

  async claimOrder(
    orderId: number,
    pickerId: string,
    deviceType?: string,
    sessionId?: string,
    claimSource?: string,
  ): Promise<{ order: Order; items: OrderItem[] }> {
    if (!pickerId) throw new ValidationError("pickerId is required");

    const orderBefore = await this.storage.getOrderById(orderId);

    const order = await this.storage.claimOrder(orderId, pickerId);
    if (!order) {
      // Claim was rejected by the guarded UPDATE. Classify WHY so the UI can
      // tell the picker the truth instead of always blaming "another picker".
      const current = await this.storage.getOrderById(orderId);
      if (!current) {
        throw new NotFoundError(`Order ${orderId} not found`, { reason: "not_found", orderId });
      }
      if (current.orderEditOperationId != null) {
        throw new IntegrityError("Order is locked by an order edit. Resolve the edit before picking.", {
          reason: "order_edit_locked",
          orderId,
        });
      }
      if (current.onHold === 1) {
        throw new IntegrityError("Order is on hold and cannot be picked", {
          reason: "on_hold",
          orderId,
        });
      }
      if (
        current.warehouseStatus === "in_progress" &&
        current.assignedPickerId &&
        current.assignedPickerId !== pickerId
      ) {
        const holder = await this.storage.getUser(current.assignedPickerId);
        const holderName = holder?.displayName || holder?.username || "another picker";
        throw new IntegrityError(`Order is currently being picked by ${holderName}`, {
          reason: "in_progress_other",
          orderId,
          assignedPickerId: current.assignedPickerId,
          pickerName: holderName,
        });
      }
      throw new IntegrityError(
        `Order is not available to pick (status: ${current.warehouseStatus})`,
        { reason: "not_claimable", orderId, warehouseStatus: current.warehouseStatus },
      );
    }

    // Audit log (fire-and-forget)
    const picker = await this.storage.getUser(pickerId);
    await this.storage.createPickingLog({
      actionType: "order_claimed",
      pickerId,
      pickerName: picker?.displayName || picker?.username || pickerId,
      pickerRole: picker?.role,
      orderId,
      orderNumber: order.orderNumber,
      orderStatusBefore: orderBefore?.warehouseStatus,
      orderStatusAfter: order.warehouseStatus,
      deviceType: deviceType || "desktop",
      sessionId,
      metadata: claimSource ? { claimSource } : undefined,
    });

    // Only shipping lines go to the gun, as in the queue and getPickerOrder.
    // Since 6a9f050c (2026-10-03) the gun merges this response over its queue
    // order, so returning every line put digital items (CLUB-ANNUAL-US on
    // #64031) on the pick screen.
    const items = (await this.storage.getOrderItems(orderId)).filter(item => item.requiresShipping === 1);
    const scanDisplay = await this.loadScanDisplay(items);
    const plannedItems = (await this.planPickingItems(items, order.warehouseId ?? null))
      .map(item => withScanDisplay(item, scanDisplay));
    // The gun shows this order's lines from this response, so include their
    // replen hints here instead of waiting for a queue read to supply them.
    const predictions = await this._buildReplenPredictions(plannedItems);
    const itemsWithHints = plannedItems.map(item => {
      const prediction = item.status === "pending" ? predictions.get(item.id) : undefined;
      return prediction ? { ...item, replenPrediction: pickerReplenPrediction(prediction) } : item;
    });
    validatePickerOrder({ ...order, items: itemsWithHints });
    return { order, items: itemsWithHints };
  }

  // -------------------------------------------------------------------------
  // 3. releaseOrder
  // -------------------------------------------------------------------------

  async releaseOrder(orderId: number, options?: {
    resetProgress?: boolean;
    expectedAssignment?: PickingAssignmentSnapshot;
    reason?: string;
    userId?: string;
    deviceType?: string;
    sessionId?: string;
  }): Promise<Order> {
    return releasePickingAssignment(createPickingAssignmentReleaseRepository(this.db), {
      ...options, orderId,
    });
  }

  // -------------------------------------------------------------------------
  // 4. markReadyToShip
  // -------------------------------------------------------------------------

  async markReadyToShip(orderId: number, userId?: string, deviceType?: string, sessionId?: string): Promise<Order | null> {
    const orderBefore = await this.storage.getOrderById(orderId);
    if (!orderBefore) return null;

    const order = await this.db.transaction(async tx => {
      const projected = await reconcileWmsPickingProgress(tx, orderId, "ready_to_ship",
        userId || "system:picker_ready", this.clock);
      if (projected.warehouseStatus !== "ready_to_ship") {
        throw new ValidationError(`Order cannot be marked ready to ship from ${projected.warehouseStatus}`);
      }
      return projected;
    });
    this.triggerCartonizationShadow(orderId);

    const pickerId = order.assignedPickerId;
    const picker = pickerId ? await this.storage.getUser(pickerId) : null;
    await this.storage.createPickingLog({
      actionType: "order_completed",
      pickerId: pickerId || undefined,
      pickerName: picker?.displayName || picker?.username || pickerId || undefined,
      pickerRole: picker?.role,
      orderId,
      orderNumber: order.orderNumber,
      orderStatusBefore: orderBefore?.warehouseStatus,
      orderStatusAfter: order.warehouseStatus,
      deviceType: deviceType || "desktop",
      sessionId,
    });

    return order;
  }

  /**
   * An order lands in "exception" when its last pick still had a ready-to-ship
   * blocker, and only another pick re-evaluates it. A blocker that clears
   * without a pick (a resolved allocation exception, a finished replen task, a
   * corrected blocker rule) left the order in exception for good: it never got
   * a shipment and never reached ShipStation (#63721, 2026-10-03).
   *
   * This runs the same projection a pick runs (reconcileWmsPickingProgress), but
   * only where no person is involved: no lead decision, not held, every active
   * shippable line completed and fully picked. The projection stays the rule; an
   * order with any blocker left is not changed.
   */
  async releaseClearedPickExceptions(limit: number): Promise<ClearedPickExceptionTotals> {
    if (!Number.isInteger(limit) || limit <= 0 || limit > MAX_PICK_EXCEPTION_RECHECK_BATCH) {
      throw new ValidationError(`limit must be an integer from 1 to ${MAX_PICK_EXCEPTION_RECHECK_BATCH}`);
    }
    // Pre-filter only. Skipping orders that still have an open blocker keeps a
    // backlog of blocked orders from filling the batch.
    const candidates = await this.db.execute(sql`
      SELECT wo.id, wo.warehouse_id
      FROM wms.orders wo
      WHERE wo.warehouse_status = 'exception'
        AND wo.exception_resolution IS NULL
        AND wo.on_hold = 0
        AND wo.order_edit_operation_id IS NULL
        AND wo.cancelled_at IS NULL
        AND EXISTS (
          SELECT 1 FROM wms.order_items active
          WHERE active.order_id = wo.id AND active.requires_shipping = 1
            AND COALESCE(active.on_hold, false) = false AND active.status <> 'cancelled'
        )
        AND NOT EXISTS (
          SELECT 1 FROM wms.order_items open_line
          WHERE open_line.order_id = wo.id AND open_line.requires_shipping = 1
            AND COALESCE(open_line.on_hold, false) = false AND open_line.status <> 'cancelled'
            AND (open_line.status <> 'completed'
              OR COALESCE(open_line.picked_quantity, 0) <> COALESCE(open_line.quantity, 0))
        )
        AND NOT EXISTS (
          SELECT 1 FROM wms.allocation_exceptions blocking
          WHERE blocking.order_id = wo.id
            AND blocking.status NOT IN ('resolved', 'resolved_inline', 'cancelled')
            AND (blocking.status = 'blocked' OR COALESCE(blocking.metadata->>'shipmentBlocking', 'false') = 'true')
            AND NOT ${UNMAPPED_LINE_MISSING_VARIANT}
        )
        AND NOT EXISTS (
          SELECT 1 FROM inventory.replen_tasks replen
          WHERE replen.order_id = wo.id
            AND replen.blocks_shipment = TRUE
            AND replen.status NOT IN ('completed', 'cancelled')
        )
        AND NOT EXISTS (
          SELECT 1 FROM wms.picking_commands pending
          WHERE pending.order_id = wo.id
            AND pending.physical_receipt IS NOT NULL AND pending.completed_at IS NULL
        )
      ORDER BY wo.id ASC
      LIMIT ${limit}
    `);
    const rows = (candidates.rows ?? []) as Array<{ id: unknown; warehouse_id: unknown }>;
    const totals: ClearedPickExceptionTotals = { checked: rows.length, released: 0, stillBlocked: 0, failed: 0 };

    for (const row of rows) {
      const orderId = Number(row.id);
      try {
        const settings = await this.getPickSettings(row.warehouse_id == null ? undefined : Number(row.warehouse_id));
        const outcome = await this.releaseClearedPickException(orderId, settings.postPickStatus);
        if (outcome === "released") totals.released++;
        if (outcome === "blocked") totals.stillBlocked++;
      } catch (error: any) {
        // One order's failure must not stop the others; the caller surfaces the
        // count, and the next pass retries it.
        totals.failed++;
        platformLogger.error("pick_exception_recheck", { outcome: "failed", wms_order_id: orderId, error_code: error?.code ?? null, error: error?.message ?? String(error) });
      }
    }

    if (rows.length === limit) {
      // Visible, not silent: a full batch can delay orders behind it.
      platformLogger.warn("pick_exception_recheck", { outcome: "batch_full", limit, released: totals.released, still_blocked: totals.stillBlocked });
    }
    return totals;
  }

  private async releaseClearedPickException(
    orderId: number,
    postPickStatus: string,
  ): Promise<"released" | "blocked" | "changed"> {
    const projected = await this.db.transaction(async (tx: any) => {
      // Re-read under the row lock: a lead's decision or a hold placed since the
      // scan wins, and nothing is written.
      const locked = await tx.execute(sql`
        SELECT id FROM wms.orders
        WHERE id = ${orderId}
          AND warehouse_status = 'exception'
          AND exception_resolution IS NULL
          AND on_hold = 0
          AND order_edit_operation_id IS NULL
          AND cancelled_at IS NULL
        FOR UPDATE
      `);
      if (!locked.rows?.[0]) return null;
      // Same projection as a pick; it audits the transition (wms.picking_progress_projected).
      return reconcileWmsPickingProgress(tx, orderId, postPickStatus, PICK_EXCEPTION_RECHECK_ACTOR, this.clock);
    });
    if (!projected) return "changed";
    if (projected.warehouseStatus === "exception") return "blocked";
    this.triggerCartonizationShadow(orderId);
    platformLogger.info("pick_exception_recheck", { outcome: "released", wms_order_id: orderId, before: "exception", after: projected.warehouseStatus });
    return "released";
  }

  async closeResolvedShipmentBlockers(orderId: number, params: {
    resolution: string;
    userId?: string;
    notes?: string;
  }): Promise<CloseShipmentBlockersResult> {
    if (params.resolution === "hold") {
      return { allocationExceptionsClosed: 0, replenTasksClosed: 0 };
    }

    const closedStatus = params.resolution === "cancelled" ? "cancelled" : "resolved";
    const resolutionLabel = `order_exception_${params.resolution}`;
    const blockerNote = `Closed by order exception resolution '${params.resolution}'${params.userId ? ` by ${params.userId}` : ""}${params.notes ? `: ${params.notes}` : ""}`;

    const allocationResult = await closeOrderShipmentBlockingAllocationExceptionsInWms(this.db, {
      orderId,
      closedStatus,
      resolutionLabel,
      resolvedBy: params.userId ?? null,
    });

    const replenResult = await cancelShipmentBlockingReplenTasksForOrderInInventory(
      this.db,
      orderId,
      blockerNote,
    );

    return {
      allocationExceptionsClosed: allocationResult.rows?.length ?? 0,
      replenTasksClosed: replenResult.rows?.length ?? 0,
    };
  }

  /**
   * Observe the common WMS packing handoff without participating in it.
   * This is deliberately fire-and-forget: even a stalled planner must never
   * delay, change, or block an order status transition.
   */
  private triggerCartonizationShadow(orderId: number): void {
    if (!this.cartonizationShadowEnabled || !this.cartonization) return;

    void this.cartonization.ensurePackPlan({ wmsOrderId: orderId })
      .then((plan) => {
        if (!plan?.complete) {
          platformLogger.warn("orders.picking_use_cases", { message: `[CartonizationShadow] order ${orderId}: no verified plan; WMS handoff unchanged` });
        }
      })
      .catch((error) => {
        platformLogger.warn("orders.picking_use_cases", { message: `[CartonizationShadow] order ${orderId}: execution failed; WMS handoff unchanged`, error: error });
      });
  }

  // -------------------------------------------------------------------------
  // 5. CONSOLIDATED BIN COUNT
  // -------------------------------------------------------------------------

  /**
   * Reconciles a picker-entered bin count.
   * Picker input is evidence, not replen authority: this method never creates,
   * executes, or cancels replen tasks based only on a picker yes/no answer.
   */
  async handleBinCount(params: {
    sku: string;
    locationId: number;
    binCount: number;
    didReplen: boolean;
    userId?: string;
  }): Promise<BinCountResult> {
    const { sku, locationId, binCount, didReplen, userId } = params;

    // Guard: reject obviously wrong counts (e.g. barcode scanned into number field)
    const MAX_BIN_COUNT = 10_000;
    if (binCount < 0 || binCount > MAX_BIN_COUNT) {
      throw new Error(
        `Bin count ${binCount} is outside the valid range (0–${MAX_BIN_COUNT}). ` +
        `If a barcode was scanned into the count field, please clear it and type the actual quantity.`,
      );
    }

    const variant = await this.storage.getProductVariantBySku(sku);
    if (!variant) {
      throw new Error(`No variant found for SKU ${sku}`);
    }

    const binLoc = await this.storage.getWarehouseLocationById?.(locationId);
    if (binLoc?.cycleCountFreezeId != null) {
      throw new FreezeViolationError(locationId);
    }

    if (didReplen) {
      platformLogger.info("orders.picking_use_cases", { message: `[BinCount] picker reported replen for ${sku} at location ${locationId}; recording count only` });
    }

    // Step 1: Re-read current system qty. Any replen movement must already be system-recorded.
    const level = await this.inventoryCore.getLevel(variant.id, locationId);
    const systemQty = level?.variantQty ?? 0;

    // Step 2: Reconcile the entered count. Any surplus becomes a count/review
    // signal; this path does not infer or post replen movements.
    const postLevel = level;
    const postSystemQty = systemQty;
    const adjustment = binCount - postSystemQty;

    if (adjustment !== 0 && postLevel) {
      // Use adjustInventory for bin count corrections — handles sync triggers,
      // audit trail, negative guards, and lot tracking automatically
      const reason = didReplen
        ? `Bin count after picker-reported replen: system=${postSystemQty}, actual=${binCount}, adjustment=${adjustment}`
        : `Bin count: system=${postSystemQty}, actual=${binCount}, adjustment=${adjustment}`;

      await this.inventoryCore.adjustInventory({
        productVariantId: variant.id,
        warehouseLocationId: locationId,
        qtyDelta: adjustment,
        reason,
        userId: userId || undefined,
        commandKey: pickerAdjustmentKey("bin-count-adjustment", undefined, {
          productVariantId: variant.id,
          warehouseLocationId: locationId,
          binCount,
          systemQtyBefore: postSystemQty,
          levelUpdatedAt: postLevel.updatedAt ? new Date(postLevel.updatedAt).toISOString() : null,
          userId: userId ?? null,
        }),
      });

      // If positive adjustment (more stock than expected), an unrecorded case
      // break may have occurred. Notify leads to verify source bins.
      if (adjustment > 0) {
        try {
          const { notify } = await import("../../notifications/in-app-notifications.api");
          await notify("cycle_count_needed", {
            title: `Bin variance: ${variant.sku}`,
            message: `Bin has +${adjustment} more than expected ` +
              `(system: ${postSystemQty}, actual: ${binCount}). ` +
              `Possible unrecorded case break — verify source bins.`,
            data: {
              targetLocationId: locationId,
              variantId: variant.id,
              adjustment,
              systemQty: postSystemQty,
              actualBinQty: binCount,
            },
          });
        } catch (notifyErr: any) {
          platformLogger.warn("orders.picking_use_cases", { message: `[BinCount] Cycle count notification failed: ${notifyErr.message}` });
        }
      }
    } else {
      // No remaining adjustment — log for audit trail
      await this.inventoryCore.logTransaction({
        productVariantId: variant.id,
        toLocationId: locationId,
        transactionType: "cycle_count",
        variantQtyDelta: 0,
        variantQtyBefore: postSystemQty,
        variantQtyAfter: binCount,
        sourceState: "on_hand",
        targetState: "on_hand",
        referenceType: didReplen ? "picker_bin_count_reported_replen" : "picker_bin_count",
        referenceId: `${sku}:${locationId}`,
        notes: `Bin count verified: system=${postSystemQty}, actual=${binCount} (match)${didReplen ? ", picker reported replen" : ""}`,
        userId: userId || null,
      });
    }

    return {
      success: true,
      systemQtyBefore: systemQty,
      actualBinQty: binCount,
      adjustment,
      replenTriggered: false,
      replenTaskStatus: null,
      replenFailReason: null,
      inferredReplen: false,
      inferredReplenMoved: null,
    };
  }

  // -------------------------------------------------------------------------
  // 6. getPickQueue
  // -------------------------------------------------------------------------

  async repairPickingProgress(mode: "counts" | "stuck", actor: string) {
    const candidates = mode === "stuck"
      ? await this.db.select().from(orders).where(eq(orders.warehouseStatus, "in_progress"))
      : await this.db.select().from(orders);
    const fixed: string[] = [];
    for (const candidate of candidates) {
      const settings = await this.getPickSettings(candidate.warehouseId ?? undefined);
      const updated = await this.db.transaction(tx => reconcileWmsPickingProgress(tx, candidate.id,
        settings.postPickStatus as OrderStatus, actor, this.clock, mode === "counts" ? "counts" : "picking"));
      if (updated.warehouseStatus !== candidate.warehouseStatus || updated.pickedCount !== candidate.pickedCount
        || updated.unitCount !== candidate.unitCount || updated.itemCount !== candidate.itemCount) fixed.push(candidate.orderNumber);
    }
    return { rowsUpdated: fixed.length, fixed };
  }

  async getPickerOrder(orderId: number) {
    const order = await this.storage.getOrderById(orderId);
    if (!order) throw new NotFoundError("Picker order not found", { orderId });
    const items = (await this.storage.getOrderItems(orderId)).filter(item => item.requiresShipping === 1);
    const scanDisplay = await this.loadScanDisplay(items);
    return validatePickerOrder({ ...order, items: (await this.planPickingItems(items, order.warehouseId ?? null))
      .map(item => withScanDisplay(item, scanDisplay)) });
  }

  private async reconcileShortPickPhantomStockAndHold(params: {
    item: OrderItem;
    beforeItem: OrderItem;
    order: Order | undefined;
    warehouseLocationId?: number;
    shortReason?: string;
    userId?: string;
    deviceType?: string;
    sessionId?: string;
    commandKey?: string;
    inventoryCtx: PickInventoryContext;
  }): Promise<void> {
    const { item, order, warehouseLocationId, shortReason, userId, deviceType, sessionId, commandKey, inventoryCtx } = params;
    if (!await this.isShortPickFollowupCurrent(item, order, commandKey)) return;
    const shortfallQty = Math.max(0, Number(item.quantity ?? 0) - Number(item.pickedQuantity ?? 0));

    // 1. Release this shorted order item's remaining open reservation first so
    //    `reserved_qty` on this order never blocks zeroing phantom pick-bin stock.
    if (shortfallQty > 0 && this.reservation?.releaseOrderItemReservation) {
      try {
        await this.reservation.releaseOrderItemReservation({
          orderId: item.orderId,
          orderItemId: item.id,
          quantity: shortfallQty,
          sourceEventId: commandKey
            ? `${commandKey}:short-release`
            : `short-pick:${item.orderId}:${item.id}:${item.pickedQuantity}`,
          reason: `short_pick_release:${shortReason || "out_of_stock"}`,
          userId,
          deferChannelSync: true,
        });
      } catch (releaseErr: any) {
        platformLogger.warn("orders.picking_use_cases", {
          message: `[ShortPick] Failed to release shorted reservation for order=${item.orderId} item=${item.id}:`,
          error: releaseErr?.message || releaseErr,
        });
      }
    }

    // 2. Zero unreserved phantom stock in the pick bin when shortage indicates missing stock (`2=A`).
    const shouldZeroBin =
      !shortReason || !["damaged", "wrong_item"].includes(shortReason.toLowerCase());
    if (
      shouldZeroBin &&
      item.sku &&
      typeof this.inventoryCore?.getLevel === "function" &&
      typeof this.inventoryCore?.adjustInventory === "function"
    ) {
      try {
        const source = await this.resolveShortPickTarget(item, order, warehouseLocationId);
        if (source) {
          const { variant, pickLocation } = source;
          const level = await this.inventoryCore.getLevel(variant.id, pickLocation.id);
          const systemQtyBefore = Number(level?.variantQty ?? 0);
          const totalReservedQty = Math.max(0, Number(level?.reservedQty ?? 0));

          // Under Canonical Authority, `releaseOrderItemReservation` is unsupported,
          // so this shorted order's own active claim may still hold part of `totalReservedQty`
          // on `pickLocation`. Read this shorted order's open claim qty on this bin so
          // `reconcileCycleCountInventory` can atomically displace it and zero phantom stock!
          let thisOrderOpenClaimQty = 0;
          if (totalReservedQty > 0 && typeof this.db?.execute === "function") {
            try {
              const claimReg = await this.db.execute(
                sql`SELECT to_regclass('inventory.availability_claims') AS reg`,
              );
              if ((claimReg?.rows?.[0] as any)?.reg) {
                const openRes = await this.db.execute(sql`
                  SELECT COALESCE(SUM(
                    GREATEST(cr.claimed_qty - cr.released_qty - cr.consumed_qty - cr.picked_qty, 0)
                  ), 0)::int AS open_qty
                  FROM inventory.availability_claims c
                  JOIN inventory.availability_claim_resources cr ON cr.claim_id = c.id
                  WHERE c.order_id = ${item.orderId}
                    AND c.status = 'active'
                    AND cr.warehouse_location_id = ${pickLocation.id}
                    AND cr.source_variant_id = ${variant.id}
                `);
                thisOrderOpenClaimQty = Math.max(0, Number((openRes?.rows?.[0] as any)?.open_qty ?? 0));
              }
            } catch {
              thisOrderOpenClaimQty = 0;
            }
          }

          const otherOrdersReservedQty = Math.max(0, totalReservedQty - thisOrderOpenClaimQty);
          const phantomQty = Math.max(0, systemQtyBefore - otherOrdersReservedQty);
          if (phantomQty > 0) {
            const reasonMsg =
              `short_pick_zeroed: Picker reported short pick (${shortReason || "out_of_stock"}) ` +
              `for order ${order?.orderNumber || item.orderId} at ${pickLocation.code}; zeroed ${phantomQty} phantom unit(s).`;

            let reconciledViaCanonicalSpotCount = false;
            if (
              thisOrderOpenClaimQty > 0 &&
              this.reservation?.reconcileCycleCountInventory &&
              typeof (this.db as any)?.insert === "function" &&
              typeof this.db?.execute === "function"
            ) {
              const spotCount = await createInProgressShortPickSpotCountInInventory(this.db as any, {
                name: `Short-pick zero: ${variant.sku} @ ${pickLocation.code}`,
                description: reasonMsg,
                warehouseId: pickLocation.warehouseId ?? order?.warehouseId ?? null,
                warehouseLocationId: pickLocation.id,
                locationCode: pickLocation.code,
                productVariantId: variant.id,
                productId: variant.productId ?? null,
                sku: item.sku,
                expectedQty: systemQtyBefore,
                countedQty: otherOrdersReservedQty,
                varianceReason: "short_pick_out_of_stock",
                varianceNotes: reasonMsg,
                actor: userId,
              });
              if (spotCount) {
                await this.reservation.reconcileCycleCountInventory({
                  cycleCountId: spotCount.cycleCountId,
                  cycleCountItemId: spotCount.cycleCountItemId,
                  productVariantId: variant.id,
                  warehouseLocationId: pickLocation.id,
                  countedQty: otherOrdersReservedQty,
                  reasonCode: "short_pick_out_of_stock",
                  actor: canonicalPickerActor(userId),
                  reason: reasonMsg,
                });
                await finalizeShortPickSpotCountInInventory(this.db as any, spotCount.cycleCountId).catch(() => {});
                reconciledViaCanonicalSpotCount = true;
              }
            }

            if (!reconciledViaCanonicalSpotCount) {
              const safeUnreservedPhantom = Math.max(0, systemQtyBefore - totalReservedQty);
              if (safeUnreservedPhantom > 0) {
                await adjustOrReconcileStock(this.inventoryCore, {
                  productVariantId: variant.id,
                  warehouseLocationId: pickLocation.id,
                  qtyDelta: -safeUnreservedPhantom,
                  reason: reasonMsg,
                  userId,
                  commandKey: pickerAdjustmentKey("short-pick-phantom-adjustment", commandKey, {
                    orderItemId: item.id,
                    productVariantId: variant.id,
                    warehouseLocationId: pickLocation.id,
                    qtyDelta: -safeUnreservedPhantom,
                    systemQtyBefore,
                  }),
                });
              }
            }

            const afterLevel = await this.inventoryCore.getLevel(variant.id, pickLocation.id);
            inventoryCtx.locationId = pickLocation.id;
            inventoryCtx.locationCode = pickLocation.code;
            inventoryCtx.systemQtyAfter = Number(afterLevel?.variantQty ?? (systemQtyBefore - phantomQty));
            inventoryCtx.resolution = {
              autoResolved: true,
              code: "picker_confirmed_bin_shortage",
              reviewRequired: true,
              pickerBlocking: false,
              shipmentBlocking: false,
              message: reasonMsg,
            };
            await this.recordInlineInventoryReview({
              item,
              order,
              commandKey: commandKey ? `${commandKey}:short-zero` : undefined,
              productVariantId: variant.id,
              locationId: pickLocation.id,
              locationCode: pickLocation.code,
              resolution: {
                code: "picker_confirmed_bin_shortage",
                adjustment: -phantomQty,
                systemQtyBefore,
                pickedQty: Math.max(1, Number(item.pickedQuantity ?? 0) || 1),
                message: reasonMsg,
              },
              userId,
              deviceType,
              sessionId,
            }).catch(() => {});

            if (this.channelSync) {
              await this.channelSync
                .queueSyncAfterInventoryChange(variant.id)
                .catch(() => {});
            }
          }

          // If Echelon thought a Reserve source bin still had cases when the picker
          // confirmed an `out_of_stock` short pick, queue a non-freezing `draft` Cycle Count on it.
          const claimSource =
            typeof this.replenishment?.loadActiveClaimInlineConversionSource === "function"
              ? await this.replenishment
                  .loadActiveClaimInlineConversionSource(item.orderId, item.id, variant.id)
                  .catch(() => null)
              : null;
          const dedicatedReserve =
            !claimSource && typeof this.replenishment?.resolveDedicatedReplenBin === "function"
              ? await this.replenishment.resolveDedicatedReplenBin(variant.id, pickLocation.id).catch(() => null)
              : null;
          const reserveCodeToCount = claimSource?.locationCode ?? dedicatedReserve?.locationCode ?? null;
          if (reserveCodeToCount && reserveCodeToCount !== pickLocation.code) {
            await this.queueDraftDiscrepancyCycleCount({
              name: `Short-pick reserve check: ${variant.sku}`,
              description: `Picker shorted ${variant.sku} (${shortReason || "out_of_stock"}) at ${pickLocation.code} while system showed stock in ${reserveCodeToCount}.`,
              warehouseId: pickLocation.warehouseId ?? order?.warehouseId ?? null,
              locationCodes: [reserveCodeToCount],
              createdBy: userId,
            });
          }
        }
      } catch (zeroErr: any) {
        platformLogger.warn("orders.picking_use_cases", {
          message: `[ShortPick] Failed to zero phantom stock for item=${item.id} sku=${item.sku}:`,
          error: zeroErr?.message || zeroErr,
        });
      }
    }

    // 3. Place ShipStation Hold on the shorted exception order (`2=A`).
    if (typeof this.db?.execute === "function" && typeof this.db?.insert === "function") {
      await enqueueShipStationHoldSyncRetry(
        this.db,
        item.orderId,
        "hold",
        "ShortPickException",
      ).catch((holdErr: any) => {
        platformLogger.warn("orders.picking_use_cases", {
          message: `[ShortPick] Failed to enqueue ShipStation hold sync for order=${item.orderId}:`,
          error: holdErr?.message || holdErr,
        });
      });
    }
  }

  async getReplenGuidance(itemId: number) {
    z.number().int().positive().max(2_147_483_647).parse(itemId);
    const item = await this.storage.getOrderItemById(itemId);
    if (!item) throw new NotFoundError("Picker item not found", { itemId });
    const order = await this.storage.getOrderById(item.orderId);
    if (!order) throw new NotFoundError("Picker order not found", { orderId: item.orderId });
    const { target } = await this.resolvePickTarget(item, Math.max(1, item.quantity-item.pickedQuantity), { warehouseId: order.warehouseId });
    return target ? this.replenishment.getReplenGuidance(target.productVariantId, target.locationId) : { action: "true_short_pick" as const };
  }

  async getCaseBreakSources(itemId: number) {
    z.number().int().positive().max(2_147_483_647).parse(itemId);
    const item = await this.storage.getOrderItemById(itemId);
    if (!item) throw new NotFoundError("Picker item not found", { itemId });
    const order = await this.storage.getOrderById(item.orderId);
    if (!order) throw new NotFoundError("Picker order not found", { orderId: item.orderId });
    const remainingNeeded = Math.max(1, item.quantity - item.pickedQuantity);
    const { target } = await this.resolvePickTarget(item, remainingNeeded, { warehouseId: order.warehouseId });
    if (!target || typeof this.replenishment.listEligibleReplenSources !== "function") {
      return { pickLocationId: target?.locationId ?? null, pickLocationCode: target?.locationCode ?? null, sources: [] };
    }
    const sources = await this.replenishment.listEligibleReplenSources(
      target.productVariantId,
      target.locationId,
      remainingNeeded,
    );
    return {
      pickLocationId: target.locationId,
      pickLocationCode: target.locationCode,
      sources,
    };
  }

  async resolveOrderException(
    orderId: number,
    params: {
      resolution: "ship_partial" | "hold" | "resolved" | "cancelled";
      userId: string;
      notes?: string;
    },
  ): Promise<{
    order: Order | null;
    closedBlockers: CloseShipmentBlockersResult;
    unpickedItems: number;
    amendedShipments: number;
    cancelledShipments: number;
  }> {
    const { resolution, userId, notes } = params;
    const orderBefore = await this.storage.getOrderById(orderId);
    if (!orderBefore) {
      return {
        order: null,
        closedBlockers: { allocationExceptionsClosed: 0, replenTasksClosed: 0 },
        unpickedItems: 0,
        amendedShipments: 0,
        cancelledShipments: 0,
      };
    }

    const items = await this.storage.getOrderItems(orderId);
    const activeShippable = items.filter(
      (it) => it.requiresShipping === 1 && !it.onHold && it.status !== "cancelled",
    );

    let unpickedItems = 0;
    let amendedShipments = 0;
    let cancelledShipments = 0;

    if (resolution === "ship_partial") {
      const totalPicked = activeShippable.reduce(
        (sum, it) => sum + Math.max(0, Number(it.pickedQuantity ?? 0)),
        0,
      );
      if (totalPicked <= 0) {
        throw new ValidationError(
          "Cannot ship partial when zero units have been picked; use Cancel or Hold instead",
          { reason: "ship_partial_requires_picked_units", orderId },
        );
      }

      for (const line of activeShippable) {
        if ((line.pickedQuantity ?? 0) < (line.quantity ?? 0) && line.status !== "short") {
          await persistWmsOrderItemPickProgress(this.db as any, {
            itemId: line.id,
            status: "short",
            pickedQuantity: line.pickedQuantity ?? 0,
            shortReason: line.shortReason || "ship_partial",
            pickedAt: line.pickedAt ?? null,
          });
        }
      }
    } else if (resolution === "cancelled") {
      for (const line of items) {
        const unshippedPicked = Math.max(
          0,
          Number(line.pickedQuantity ?? 0) - Number(line.fulfilledQuantity ?? 0),
        );
        if (line.requiresShipping === 1 && unshippedPicked > 0) {
          const unpickRes = await this.unpickItem(line.id, {
            qty: unshippedPicked,
            userId,
            reason: "Order cancelled during exception resolution",
          });
          if (unpickRes.success) unpickedItems++;
        }
      }
    }

    if (!this.storage.resolveException) {
      throw new IntegrityError("Order storage resolveException is not configured", { orderId });
    }
    const order = await this.storage.resolveException(orderId, resolution, userId, notes);
    if (!order) {
      return {
        order: null,
        closedBlockers: { allocationExceptionsClosed: 0, replenTasksClosed: 0 },
        unpickedItems,
        amendedShipments,
        cancelledShipments,
      };
    }

    if (resolution === "ship_partial") {
      if (this.reservation?.releaseOrderReservation) {
        await this.reservation
          .releaseOrderReservation(orderId, "exception_ship_partial", userId, {
            disposition: "release",
          })
          .catch((err: any) =>
            platformLogger.warn("orders.picking_use_cases", {
              message: `[ResolveException:ship_partial] Reservation release failed for order ${orderId}:`,
              error: err?.message || err,
            }),
          );
      }

      if (typeof this.db?.execute === "function") {
        await amendPreLabelShipmentItemsForShipPartialInWms(this.db, { orderId });
        const shipmentResult = await finalizePreLabelShipmentsForShipPartialInWms(this.db, {
          orderId,
          now: this.clock(),
        });
        amendedShipments = shipmentResult.pushShipmentIds.length;
        cancelledShipments = shipmentResult.cancelShipmentIds.length;

        if (typeof this.db?.insert === "function") {
          for (const shipmentId of shipmentResult.pushShipmentIds) {
            await enqueueShipStationShipmentPushRetry(
              this.db,
              shipmentId,
              "ResolveExceptionShipPartialPush",
            ).catch(() => {});
          }
          for (const shipmentId of shipmentResult.cancelShipmentIds) {
            await enqueueShipStationShipmentCancelRetry(
              this.db,
              shipmentId,
              "ResolveExceptionShipPartialCancelEmpty",
            ).catch(() => {});
          }
          await enqueueShipStationHoldSyncRetry(
            this.db,
            orderId,
            "release",
            "ResolveExceptionShipPartialReleaseHold",
          ).catch(() => {});
        }
      }
    } else if (resolution === "cancelled") {
      if (typeof this.db?.execute === "function") {
        await clearWmsOrderAssignedPickerInWms(this.db, orderId).catch(() => {});
      }
      if (this.reservation?.releaseOrderReservation) {
        await this.reservation
          .releaseOrderReservation(orderId, "exception_cancelled", userId, {
            disposition: "cancel",
          })
          .catch((err: any) =>
            platformLogger.warn("orders.picking_use_cases", {
              message: `[ResolveException:cancelled] Reservation release failed for order ${orderId}:`,
              error: err?.message || err,
            }),
          );
      }
      if (typeof this.db?.execute === "function") {
        const cancelledRes = await cancelOpenPreLabelShipmentsForOrderInWms(this.db, {
          orderId,
          reason: "order_exception_cancelled",
          now: this.clock(),
        });
        cancelledShipments = cancelledRes.cancelledShipmentIds.length;
        if (typeof this.db?.insert === "function") {
          for (const shipmentId of cancelledRes.pushedShipmentIds) {
            await enqueueShipStationShipmentCancelRetry(
              this.db,
              shipmentId,
              "ResolveExceptionOrderCancelled",
            ).catch(() => {});
          }
        }
      }
    } else if (resolution === "resolved") {
      if (this.reservation?.reserveOrder) {
        await this.reservation.reserveOrder(orderId, userId).catch(() => {});
      }
      if (typeof this.db?.execute === "function" && typeof this.db?.insert === "function") {
        await enqueueShipStationHoldSyncRetry(
          this.db,
          orderId,
          "release",
          "ResolveExceptionResolved",
        ).catch(() => {});
      }
    } else if (resolution === "hold") {
      if (typeof this.db?.execute === "function" && typeof this.db?.insert === "function") {
        await enqueueShipStationHoldSyncRetry(
          this.db,
          orderId,
          "hold",
          "ResolveExceptionHold",
        ).catch(() => {});
      }
    }

    const closedBlockers = await this.closeResolvedShipmentBlockers(orderId, {
      resolution,
      userId,
      notes,
    });

    return {
      order,
      closedBlockers,
      unpickedItems,
      amendedShipments,
      cancelledShipments,
    };
  }

  /**
   * Stock-Arrival Auto-Wakeup (`4=A`):
   * When Putaway, Manual Transfer, Express Receive, or Replen places stock into
   * an active unfrozen Pick / Reserve / Pallet location (excluding `receiving` dock!),
   * automatically reopen matching shorted `exception` orders back to `ready` / `in_progress`,
   * re-reserve available stock, and release the ShipStation Hold.
   */
  async wakeShortedExceptionOrdersForVariant(
    productVariantId: number,
    triggeredBy: string = "stock_arrival",
  ): Promise<{ checked: number; wokenOrderIds: number[] }> {
    if (
      !Number.isInteger(productVariantId) ||
      productVariantId <= 0 ||
      typeof this.db?.execute !== "function"
    ) {
      return { checked: 0, wokenOrderIds: [] };
    }
    const triggerLower = String(triggeredBy || "").toLowerCase();
    if (triggerLower.startsWith("pick") || triggerLower.startsWith("reserve")) {
      return { checked: 0, wokenOrderIds: [] };
    }

    const variant = await this.storage.getProductVariantById(productVariantId);
    if (!variant) return { checked: 0, wokenOrderIds: [] };

    const familyVariants = variant.productId
      ? await this.storage.getProductVariantsByProductId(variant.productId)
      : [variant];
    const activeFamily = familyVariants.filter((v: any) => v && v.isActive !== false);
    const variantIds = activeFamily.map((v: any) => Number(v.id)).filter((id: number) => id > 0);
    const skusUpper = activeFamily
      .map((v: any) => String(v.sku ?? "").trim().toUpperCase())
      .filter(Boolean);
    if (variantIds.length === 0 || skusUpper.length === 0) {
      return { checked: 0, wokenOrderIds: [] };
    }

    const readAvailableWarehouseBaseUnits = async (warehouseId?: number | null): Promise<number> => {
      const stockRes = await this.db.execute(sql`
        SELECT COALESCE(SUM(
          GREATEST(il.variant_qty - il.reserved_qty, 0) * GREATEST(COALESCE(pv.units_per_variant, 1), 1)
        ), 0)::int AS free_base_units
        FROM inventory.inventory_levels il
        JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
        JOIN warehouse.warehouse_locations wl ON wl.id = il.warehouse_location_id
        WHERE il.product_variant_id IN (${sql.join(variantIds.map((id) => sql`${id}`), sql`, `)})
          AND il.variant_qty - il.reserved_qty > 0
          AND wl.is_active = 1
          AND wl.cycle_count_freeze_id IS NULL
          AND wl.location_type IN ('pick', 'reserve', 'pallet')
          AND (${warehouseId ?? null}::int IS NULL OR wl.warehouse_id = ${warehouseId ?? null} OR wl.warehouse_id IS NULL)
      `);
      return Number(stockRes?.rows?.[0]?.free_base_units ?? 0);
    };

    if ((await readAvailableWarehouseBaseUnits(null)) <= 0) {
      return { checked: 0, wokenOrderIds: [] };
    }

    const candidatesRes = await this.db.execute(sql`
      SELECT DISTINCT wo.id, wo.warehouse_id, wo.sort_rank
      FROM wms.orders wo
      JOIN wms.order_items oi ON oi.order_id = wo.id
      WHERE wo.warehouse_status = 'exception'
        AND wo.exception_resolution IS NULL
        AND wo.on_hold = 0
        AND wo.order_edit_operation_id IS NULL
        AND wo.cancelled_at IS NULL
        AND oi.status = 'short'
        AND oi.requires_shipping = 1
        AND COALESCE(oi.on_hold, false) = false
        AND UPPER(oi.sku) IN (${sql.join(skusUpper.map((s) => sql`${s}`), sql`, `)})
      ORDER BY wo.sort_rank ASC NULLS LAST, wo.id ASC
      LIMIT 50
    `);

    const candidates = (candidatesRes?.rows ?? []) as Array<{
      id: unknown;
      warehouse_id: unknown;
    }>;
    const wokenOrderIds: number[] = [];

    for (const row of candidates) {
      const orderId = Number(row.id);
      const warehouseId = row.warehouse_id == null ? null : Number(row.warehouse_id);
      if (!Number.isInteger(orderId) || orderId <= 0) continue;

      const freeBaseUnits = await readAvailableWarehouseBaseUnits(warehouseId);
      if (freeBaseUnits <= 0) break;

      try {
        const wokenOrder = await this.db.transaction(async (tx: any) => {
          const locked = await tx.execute(sql`
            SELECT id, assigned_picker_id, order_number
            FROM wms.orders
            WHERE id = ${orderId}
              AND warehouse_status = 'exception'
              AND exception_resolution IS NULL
              AND on_hold = 0
              AND order_edit_operation_id IS NULL
              AND cancelled_at IS NULL
            FOR UPDATE
          `);
          const lockedOrder = locked?.rows?.[0];
          if (!lockedOrder) return null;

          await reopenShortWmsOrderItemsForRepick(tx, { orderId });
          const itemsAfter: OrderItem[] = typeof tx.select === "function"
            ? await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId))
            : [];
          const activeLines = itemsAfter.filter(
            (it) => it.requiresShipping === 1 && !it.onHold && it.status !== "cancelled",
          );
          const allCompleted =
            activeLines.length > 0 &&
            activeLines.every(
              (it) => it.status === "completed" && (it.pickedQuantity ?? 0) >= (it.quantity ?? 0),
            );
          const hasProgress =
            Boolean(lockedOrder.assigned_picker_id) ||
            activeLines.some((it) => (it.pickedQuantity ?? 0) > 0 || it.status === "in_progress");
          const targetStatus: OrderStatus = allCompleted
            ? "ready_to_ship"
            : hasProgress
              ? "in_progress"
              : "ready";

          const updated = await transitionWmsOrderStatusByMatrixReturningInWms(
            tx,
            orderId,
            targetStatus as any,
            {},
          );
          return updated[0] ?? null;
        });

        if (!wokenOrder) continue;
        wokenOrderIds.push(orderId);

        await this.closeResolvedShipmentBlockers(orderId, {
          resolution: "resolved",
          userId: "system:stock-arrival-wakeup",
          notes: `Auto-woken by stock arrival (${triggeredBy})`,
        }).catch(() => {});

        if (this.reservation?.reserveOrder) {
          await this.reservation
            .reserveOrder(orderId, "system:stock-arrival-wakeup")
            .catch(() => {});
        }

        if (typeof this.db?.insert === "function") {
          await enqueueShipStationHoldSyncRetry(
            this.db,
            orderId,
            "release",
            "StockArrivalWakeup",
          ).catch(() => {});
        }

        await this.storage
          .createPickingLog({
            actionType: "exception_auto_woken",
            pickerId: "system:stock-arrival-wakeup",
            orderId,
            orderNumber: wokenOrder.orderNumber,
            orderStatusBefore: "exception",
            orderStatusAfter: wokenOrder.warehouseStatus,
            reason: `stock_arrival:${triggeredBy}`,
            notes: `Shorted order automatically reopened when stock arrived for variant #${productVariantId} (${variant.sku}).`,
          })
          .catch(() => {});
      } catch (err: any) {
        platformLogger.warn("orders.picking_use_cases", {
          message: `[StockArrivalWakeup] Failed to wake order ${orderId}:`,
          error: err?.message || err,
        });
      }
    }

    return { checked: candidates.length, wokenOrderIds };
  }

  async getDedicatedReplenBins(itemIds: readonly number[]) {
    const replenBins: Record<string, { locationCode: string }> = {};
    // The gun asks for these right after claiming; share the per-line lookups.
    const planCache = createPickPlanReadCache();
    for (const id of z.array(z.number().int().positive()).max(100).parse(itemIds)) {
      const item = await this.storage.getOrderItemById(id);
      if (!item || item.requiresShipping !== 1) continue;
      const order = await this.storage.getOrderById(item.orderId);
      if (!order) continue;
      try {
        const { target } = await this.resolvePickTarget(item, Math.max(1, item.quantity - item.pickedQuantity), { warehouseId: order.warehouseId, readCache: planCache });
        if (!target) continue;
        const bin = await this.replenishment.resolveDedicatedReplenBin?.(target.productVariantId, target.locationId);
        if (bin && bin.locationId !== target.locationId) replenBins[String(id)] = { locationCode: bin.locationCode };
      } catch (error) {
        platformLogger.warn("picker_replen_hint_unavailable", { event: "picker_replen_hint_unavailable", orderItemId: id, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { replenBins };
  }

  private readonly pendingQueueReads = new Map<number | undefined, Promise<PickQueueOrder[]>>();

  getPickQueue(warehouseId?: number): Promise<PickQueueOrder[]> {
    // Share concurrent reads, never retain a snapshot after the read settles.
    // Picks and replenishment commands remain independent of this read model.
    const pending = this.pendingQueueReads.get(warehouseId);
    if (pending) return pending;
    const read = this.loadPickQueue(warehouseId).finally(() => {
      if (this.pendingQueueReads.get(warehouseId) === read) this.pendingQueueReads.delete(warehouseId);
    });
    this.pendingQueueReads.set(warehouseId, read);
    return read;
  }

  private async loadPickQueue(warehouseId?: number): Promise<PickQueueOrder[]> {
    const startedAt = Date.now();
    const allOrders = await this.storage.getPickQueueOrders();
    const ordersLoadedAt = Date.now();
    const delegated = this.assemblyWorkload ? await this.assemblyWorkload.handedOffOrderIds(
      allOrders.filter((order: Order) => order.onHold !== 1 && order.orderEditOperationId == null && order.warehouseStatus === "in_progress"),
    ) : new Set<number>();

    // Filter to orders with shippable items
    const filteredOrders = allOrders.filter((order: any) => {
      return (warehouseId === undefined || order.warehouseId === warehouseId) &&
        !delegated.has(order.id) && order.items.some((item: any) => item.requiresShipping === 1);
    });

    // Batch resolve picker names
    const pickerIds = Array.from(new Set(filteredOrders.map((o: any) => o.assignedPickerId).filter(Boolean))) as string[];
    const pickerMap = new Map<string, string>();
    for (const pickerId of pickerIds) {
      const picker = await this.storage.getUser(pickerId);
      if (picker) pickerMap.set(pickerId, picker.displayName || picker.username);
    }

    // Batch resolve channel info
    const channelIds = Array.from(new Set(filteredOrders.map((o: any) => o.channelId).filter(Boolean))) as number[];
    const channelMap = new Map<number, { name: string; provider: string }>();
    for (const channelId of channelIds) {
      const channel = await this.storage.getChannelById(channelId);
      if (channel) channelMap.set(channelId, { name: channel.name, provider: channel.provider });
    }

    const scanDisplay = await this.loadScanDisplay(filteredOrders.flatMap((order: any) => order.items));
    const planStartedAt = Date.now();
    // One cache for the whole read: every line of every order shares the
    // location table, product variants and stock levels instead of reloading
    // them per line.
    const planCache = createPickPlanReadCache();
    const plannedOrders = await Promise.all(filteredOrders.map(async order => ({ ...order,
      items: (await this.planPickingItems(order.items, order.warehouseId ?? null, planCache))
        .map(item => withScanDisplay(item, scanDisplay)) })));
    const plannedAt = Date.now();
    // Replen hints are only shown on the pick screen of an order being picked
    // (warehouse_status in_progress), so only those orders' lines are
    // predicted. On 11/30 predicting every queue line took 18-46s per read:
    // ~770 lines, with 241 of 243 orders idle. A newly claimed order gets its
    // hints in the claim response.
    const predictedItems = plannedOrders
      .filter((order: any) => order.warehouseStatus === "in_progress")
      .flatMap(order => order.items);
    const replenPredictionMap = await this._buildReplenPredictions(predictedItems);
    const predictedAt = Date.now();

    // Assemble response with metadata
    const queue = plannedOrders.map((order: any) => {
      let c2pMs: number | null = null;
      if (order.completedAt && order.shopifyCreatedAt) {
        c2pMs = new Date(order.completedAt).getTime() - new Date(order.shopifyCreatedAt).getTime();
      }

      const channelInfo = order.channelId ? channelMap.get(order.channelId) : null;
      const shippableItems = order.items.filter((item: any) => item.requiresShipping === 1);

      const itemsWithFreshLocations = shippableItems.map((item: any) => {
        let updatedItem = { ...item };
        if (item.inventoryTracking === false && item.catalogProductId != null) return updatedItem;

        // Guidance retains the operation-owned source. Catalog enrichment cannot relocate a pick.

        // Replen prediction
        if (item.status === "pending" && item.sku) {
          const prediction = replenPredictionMap.get(item.id);
          if (prediction) {
            updatedItem.replenPrediction = pickerReplenPrediction(prediction);
          }
        }

        return updatedItem;
      });

      const { orderEditOperationId, ...queueOrder } = order;
      return validatePickerOrder({
        ...queueOrder,
        orderEditLocked: orderEditOperationId != null,
        items: itemsWithFreshLocations,
        pickerName: order.assignedPickerId ? pickerMap.get(order.assignedPickerId) || null : null,
        c2pMs,
        channelName: channelInfo?.name || null,
        channelProvider: channelInfo?.provider || order.source || null,
      });
    });

    // One line per read, so the queue's size and where its time goes show up
    // in the logs instead of having to be inferred from router latency.
    const ordersByStatus: Record<string, number> = {};
    let lines = 0;
    let pendingLines = 0;
    for (const order of plannedOrders as any[]) {
      const status = String(order.warehouseStatus ?? "unknown");
      ordersByStatus[status] = (ordersByStatus[status] ?? 0) + 1;
      lines += order.items.length;
      pendingLines += order.items.filter((item: any) => item.status === "pending").length;
    }
    const finishedAt = Date.now();
    platformLogger.info("orders.pick_queue_read", {
      outcome: "loaded",
      warehouseId: warehouseId ?? null,
      orders: plannedOrders.length,
      ordersByStatus,
      lines,
      pendingLines,
      predictedLines: predictedItems.length,
      distinctVariants: planCache.variants.size,
      ms: {
        loadOrders: ordersLoadedAt - startedAt,
        metadata: planStartedAt - ordersLoadedAt,
        plan: plannedAt - planStartedAt,
        replenPredictions: predictedAt - plannedAt,
        assemble: finishedAt - predictedAt,
        total: finishedAt - startedAt,
      },
    });
    return queue;
  }

  /**
   * Barcode and photo per SKU for the gun, from the same catalog lookup the queue
   * used before #1672. That rewrite rightly stopped this lookup from moving a
   * pick's bin, but it also dropped the barcode and photo it supplied, so scans of
   * product barcodes stopped matching and the gun showed no pictures
   * (2026-10-05). Display only: the source plan still owns the bin.
   */
  private async loadScanDisplay(items: readonly OrderItem[]): Promise<Map<string, ScanDisplay>> {
    const skus = new Set<string>();
    for (const item of items) {
      if (!item.sku || item.requiresShipping !== 1) continue;
      if (item.inventoryTracking === false && item.catalogProductId != null) continue;
      if (isUnmappedOrderLine(item)) continue;
      skus.add(item.sku);
    }
    const display = new Map<string, ScanDisplay>();
    if (skus.size === 0) return display;
    let bySku: Map<string, ScanDisplay>;
    try {
      // One read for the whole queue: per-SKU lookups made every refresh slow
      // enough to fill the page-read limit (503s) on 2026-10-05.
      bySku = await this.storage.getScanDisplayBySkus(Array.from(skus));
    } catch (error) {
      // Barcode and photo are display only; never let them fail the pick queue.
      platformLogger.warn("picker_scan_display", { outcome: "skipped", error: error instanceof Error ? error.message : String(error) });
      return display;
    }
    for (const sku of Array.from(skus)) {
      const found = bySku.get(sku.trim().toUpperCase());
      if (found) display.set(sku, found);
    }
    return display;
  }

  private async loadLocationHierarchyMap(locationIds: readonly number[]): Promise<Map<number, Pick<WarehouseLocation, "id" | "zone" | "aisle" | "bay" | "level" | "bin">>> {
    if (locationIds.length === 0 || typeof (this.db as any)?.select !== "function") {
      return new Map();
    }
    try {
      const rows = await this.db
        .select({
          id: warehouseLocations.id,
          zone: warehouseLocations.zone,
          aisle: warehouseLocations.aisle,
          bay: warehouseLocations.bay,
          level: warehouseLocations.level,
          bin: warehouseLocations.bin,
        })
        .from(warehouseLocations)
        .where(inArray(warehouseLocations.id, [...locationIds]));
      return new Map(
        rows.map((loc: Pick<WarehouseLocation, "id" | "zone" | "aisle" | "bay" | "level" | "bin">) => [loc.id, loc]),
      );
    } catch {
      return new Map();
    }
  }

  private async planPickingItems<T extends OrderItem>(
    items: readonly T[],
    warehouseId: number | null,
    readCache?: PickPlanReadCache,
  ): Promise<Array<T & { sourcePlan: PickingSourcePlan }>> {
    const planned: Array<T & { sourcePlan: PickingSourcePlan }> = [];
    for (const item of items) {
      try {
        const result = await this.resolvePickTarget(item, Math.max(1, item.quantity - item.pickedQuantity), { warehouseId, readCache });
        const target = result.target;
        planned.push({ ...item, ...(target ? { location: target.locationCode } : {}), sourcePlan: target
          ? { status: "ready", productVariantId: target.productVariantId, warehouseLocationId: target.locationId,
            warehouseId: target.warehouseId, locationCode: target.locationCode } : { status: "confirmation_only" } });
      } catch (error) {
        if (!(error instanceof IntegrityError)) throw error;
        planned.push({ ...item, sourcePlan: { status: "blocked", reason: String(error.context?.reason ?? "pick_source_invalid"), message: error.message } });
      }
    }
    if (planned.length <= 1) return planned;
    const readyLocationIds = Array.from(
      new Set(
        planned
          .filter((it): it is T & { sourcePlan: Extract<PickingSourcePlan, { status: "ready" }> } => it.sourcePlan.status === "ready")
          .map((it) => it.sourcePlan.warehouseLocationId),
      ),
    );
    const locationById = await this.loadLocationHierarchyMap(readyLocationIds);
    return sortByWalkPath(planned, (item) => {
      const loc = item.sourcePlan.status === "ready"
        ? locationById.get(item.sourcePlan.warehouseLocationId)
        : undefined;
      const code = item.sourcePlan.status === "ready" ? item.sourcePlan.locationCode : item.location;
      return {
        id: item.id,
        sku: item.sku,
        code,
        zone: loc?.zone ?? item.zone,
        aisle: loc?.aisle,
        bay: loc?.bay,
        level: loc?.level,
        bin: loc?.bin,
        isUnassigned: item.sourcePlan.status !== "ready" && (!code || code === "UNASSIGNED"),
      };
    });
  }

  /** Predictions use the operation's exact variant/location, never a SKU/code lookup. */
  private async _buildReplenPredictions(items: Array<OrderItem & { sourcePlan: PickingSourcePlan }>): Promise<Map<number, any>> {
    const results = new Map<number, any>();
    const predictions = new Map<string, Awaited<ReturnType<ReplenishmentService["predictReplenAfterPick"]>>>();
    // Lines with an order are predicted one by one with their own order
    // context, so they share this read's scope: lines on the same bin and
    // quantity reuse one bin level and replen evaluation. Without it every line
    // on the queue re-ran the evaluation. (Lines without an order already
    // de-duplicate through their key.)
    const readScope = {};
    for (const item of items) {
      if (item.status !== "pending" || item.requiresShipping !== 1 || item.sourcePlan.status !== "ready") continue;
      const { productVariantId, warehouseLocationId } = item.sourcePlan;
      const remainingQuantity = item.quantity - item.pickedQuantity;
      const key = JSON.stringify([productVariantId, warehouseLocationId, remainingQuantity, item.orderId ?? null, item.orderId != null ? item.id : null]);
      try {
        if (!predictions.has(key)) {
          predictions.set(
            key,
            item.orderId != null
              ? await this.replenishment.predictReplenAfterPick(productVariantId, warehouseLocationId, remainingQuantity, {
                  orderId: item.orderId,
                  orderItemId: item.id,
                }, readScope)
              : await this.replenishment.predictReplenAfterPick(productVariantId, warehouseLocationId, remainingQuantity),
          );
        }
        const prediction = predictions.get(key);
        if (prediction) results.set(item.id, prediction);
      } catch (error) {
        platformLogger.warn("orders.picking_use_cases", { message: "[PickQueue] replen prediction unavailable", orderItemId: item.id, productVariantId, warehouseLocationId, error });
      }
    }
    return results;
  }

}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createPickingService(
  db: DrizzleDb,
  inventoryCore: InventoryCore,
  replenishment: ReplenishmentService,
  storage: Storage,
  channelSync?: ChannelSyncLike,
  cartonization: CartonizationLike = { ensurePackPlan },
  cartonizationShadowEnabled = isWmsCartonizationShadowEnabled(),
  runtimeClaimExecutor?: InventoryAvailabilityRuntimeClaimExecutor,
  assemblyWorkload?: { handedOffOrderIds(orders: readonly { id: number; items: OrderItem[] }[]): Promise<Set<number>> },
  reservation?: PickingReservationPort,
) {
  return new PickingUseCases(
    db,
    inventoryCore,
    replenishment,
    storage,
    channelSync,
    cartonization,
    cartonizationShadowEnabled,
    runtimeClaimExecutor,
    assemblyWorkload,
    undefined,
    reservation,
  );
}

export type { PickingUseCases as PickingService };
