import { z } from "zod";
import { pickingOperationKey, positiveWorkflowId } from "./workflow-observability";

/** A recorded short-count review is evidence of an operator/workflow decision,
 * not a quantity-owner receipt or the live status of a cycle count. */
export const shortPickReviewEvidenceSchema = z.object({
  logId: positiveWorkflowId,
  operationId: pickingOperationKey,
  orderItemId: positiveWorkflowId,
  variantId: positiveWorkflowId,
  locationId: positiveWorkflowId,
  systemQtyAtReview: z.number().int().nonnegative().max(2147483647),
  observation: z.literal("line_shortage_not_physical_count"),
  stockAdjustmentApplied: z.literal(false),
  countRequestStatusAtReview: z.enum(["queued", "pending"]),
  cycleCountId: positiveWorkflowId.nullable(),
  countDeduplicated: z.boolean(),
  recordedAt: z.string().datetime(),
}).strict().superRefine((value, context) => {
  if ((value.countRequestStatusAtReview === "queued") !== (value.cycleCountId !== null)
    || (value.countDeduplicated && value.cycleCountId === null)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Count request evidence does not match its recorded ID" });
  }
});
export type ShortPickReviewEvidence = z.infer<typeof shortPickReviewEvidenceSchema>;
