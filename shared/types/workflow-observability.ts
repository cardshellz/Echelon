import { z } from "zod";

// Shared, versioned vocabulary. Extend this registry with reviewed event names
// as each owner is instrumented; never pass free-text messages or payloads.
export const workflowEventNames = [
  "wms.pick.receipt_observed",
  "wms.pick.followup_started",
  "wms.pick.followup_completed",
  "wms.pick.followup_pending",
  "inventory.replenishment.decision",
  "oms.shipment.publication_snapshot_observed",
  "oms.shipment.publication_admission_refused",
  "oms.shipment.provider_response_observed",
  "oms.shipment.provider_response_unconfirmed",
  "oms.shipment.local_linkage_committed",
  "procurement.receiving.close_receipt_observed",
  "procurement.receiving.close_receipt_replayed",
  "procurement.receiving.followup_unconfirmed",
  "procurement.receiving.cost_queue_observed",
  "procurement.receiving.cost_queue_unconfirmed",
] as const;
export const positiveWorkflowId = z.number().int().positive().max(2147483647);
export const pickingOperationKey = z.string().regex(/^wms-(pick|unpick):[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
/** Platform-wide envelope. Runtime emission must use the strict, reviewed
 * event registry below (not this base schema by itself). Owners can extend
 * the registry with their own constrained identities and evidence fields. */
export const workflowEventEnvelopeSchema = z.object({
  version: z.literal(1),
  workflow: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/).max(80),
  owner: z.string().regex(/^[a-z][a-z0-9_]*$/).max(50),
  event: z.string().regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/).max(100),
  operationId: z.string().min(1).max(120),
  attemptId: z.string().uuid(),
  outcome: z.enum(["started", "observed", "committed", "completed", "pending", "rejected", "failed", "replayed"]),
  durationMs: z.number().int().nonnegative().max(86_400_000).optional(),
});
const common = workflowEventEnvelopeSchema.extend({
  workflow: z.literal("wms.order"),
  orderId: positiveWorkflowId,
  orderItemId: positiveWorkflowId,
  operationId: pickingOperationKey,
});
const receipt = common.extend({
  event: z.literal("wms.pick.receipt_observed"),
  owner: z.literal("wms"),
  outcome: z.literal("committed"),
}).strict();
const followupStart = common.extend({
  event: z.literal("wms.pick.followup_started"),
  owner: z.literal("wms"),
  outcome: z.literal("started"),
}).strict();
const followupCompleted = common.extend({
  event: z.literal("wms.pick.followup_completed"),
  owner: z.literal("wms"),
  outcome: z.literal("completed"),
}).strict();
const followupPending = common.extend({
  event: z.literal("wms.pick.followup_pending"),
  owner: z.literal("wms"),
  outcome: z.literal("pending"),
  reason: z.enum(["FOLLOWUP_UNCONFIRMED", "FOLLOWUP_WAIT_FAILED"]),
}).strict();
const replenish = common.extend({
  event: z.literal("inventory.replenishment.decision"),
  owner: z.literal("inventory"),
  outcome: z.literal("observed"),
  reason: z.enum(["NO_REPLEN_REQUIRED", "SOURCE_UNAVAILABLE", "SOURCE_UNRESOLVED", "QUEUE_ONLY", "SOURCE_SELECTED", "RECORDED_TASK_REUSED", "RECORDED_NO_TASK", "ACTIVE_TASK_REUSED"]),
  targetVariantId: positiveWorkflowId,
  targetLocationId: positiveWorkflowId,
  sourceVariantId: positiveWorkflowId.optional(),
  sourceLocationId: positiveWorkflowId.optional(),
}).strict();
const shipmentPublication = workflowEventEnvelopeSchema.extend({
  workflow: z.literal("wms.order"),
  owner: z.literal("oms"),
  orderId: positiveWorkflowId,
  shipmentId: positiveWorkflowId,
  operationId: z.string().regex(/^shipstation-push:[1-9][0-9]{0,9}$/),
});
const publicationSnapshot = shipmentPublication.extend({
  event: z.literal("oms.shipment.publication_snapshot_observed"),
  outcome: z.literal("observed"),
  // Counts only; no customer, address, SKU, price or raw provider contents.
  lineCount: z.number().int().positive().safe(),
  unitCount: z.number().int().nonnegative().safe(),
  membershipChangedSinceInput: z.boolean(),
}).strict();
const publicationRefused = shipmentPublication.extend({
  event: z.literal("oms.shipment.publication_admission_refused"),
  outcome: z.enum(["pending", "rejected", "failed"]),
  reason: z.enum(["EDIT_OWNED", "SOURCE_REJECTED", "SOURCE_UNAVAILABLE", "ORDER_IDENTITY_CHANGED"]),
}).strict();
const publicationResponse = shipmentPublication.extend({
  event: z.literal("oms.shipment.provider_response_observed"),
  outcome: z.literal("observed"),
  providerOrderId: positiveWorkflowId,
}).strict();
const publicationUnconfirmed = shipmentPublication.extend({
  event: z.literal("oms.shipment.provider_response_unconfirmed"),
  outcome: z.literal("pending"),
}).strict();
const publicationLinked = shipmentPublication.extend({
  event: z.literal("oms.shipment.local_linkage_committed"),
  outcome: z.literal("committed"),
  providerOrderId: positiveWorkflowId,
  linkageKind: z.enum(["queued", "adopted"]),
}).strict();
const receivingPublication = workflowEventEnvelopeSchema.extend({
  workflow: z.literal("procurement.receiving"),
  owner: z.literal("procurement"),
  receivingOrderId: positiveWorkflowId,
  operationId: z.string().regex(/^receiving-(?:close|cost):[1-9][0-9]{0,9}$/),
});
const receiptClose = receivingPublication.extend({operationId:z.string().regex(/^receiving-close:[1-9][0-9]{0,9}$/)});
const receiptCosts = receivingPublication.extend({operationId:z.string().regex(/^receiving-cost:[1-9][0-9]{0,9}$/)});
const receiptCloseObserved = receiptClose.extend({
  event: z.literal("procurement.receiving.close_receipt_observed"), outcome: z.literal("committed"),
}).strict();
const receiptCloseReplayed = receiptClose.extend({
  event: z.literal("procurement.receiving.close_receipt_replayed"), outcome: z.literal("replayed"),
}).strict();
const receiptFollowupUnconfirmed = receiptClose.extend({
  event: z.literal("procurement.receiving.followup_unconfirmed"), outcome: z.literal("pending"),
}).strict();
const receiptCostQueueObserved = receiptCosts.extend({
  event: z.literal("procurement.receiving.cost_queue_observed"), outcome: z.literal("observed"),
  state:z.enum(["applied","review_required","retry_required","not_applicable"]),
  requestCount:z.number().int().nonnegative().safe(),
  requestsWithRecordedAttempt:z.number().int().nonnegative().safe(),
}).strict();
const receiptCostQueueUnconfirmed = receiptCosts.extend({
  event: z.literal("procurement.receiving.cost_queue_unconfirmed"), outcome: z.literal("pending"),
}).strict();
export const workflowEventSchema = z.discriminatedUnion("event", [
  receipt, followupStart, followupCompleted, followupPending, replenish,
  publicationSnapshot, publicationRefused, publicationResponse, publicationUnconfirmed, publicationLinked,
  receiptCloseObserved, receiptCloseReplayed, receiptFollowupUnconfirmed, receiptCostQueueObserved, receiptCostQueueUnconfirmed,
]);
export type WorkflowEvent = z.infer<typeof workflowEventSchema>;
