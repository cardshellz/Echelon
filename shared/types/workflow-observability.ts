import { z } from "zod";

// Shared, versioned vocabulary. Extend this registry with reviewed event names
// as each owner is instrumented; never pass free-text messages or payloads.
export const workflowEventNames = [
  "wms.pick.receipt_observed",
  "wms.pick.followup_started",
  "wms.pick.followup_completed",
  "wms.pick.followup_pending",
  "inventory.replenishment.decision",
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
export const workflowEventSchema = z.discriminatedUnion("event", [
  receipt, followupStart, followupCompleted, followupPending, replenish,
]);
export type WorkflowEvent = z.infer<typeof workflowEventSchema>;
