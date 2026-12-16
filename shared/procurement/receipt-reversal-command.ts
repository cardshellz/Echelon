import { z } from "zod";

export const RECEIPT_REVERSAL_MAX_QUANTITY = 2_147_483_647;
export const receiptReversalIdSchema = z.number().int().min(1).max(RECEIPT_REVERSAL_MAX_QUANTITY);
// The inventory quantity journal allows 1000 characters. Reserve 100 for the
// existing reversal/receipt audit prefix (receipt number <=50, numeric ID <=10).
export const RECEIPT_REVERSAL_MAX_REASON_LENGTH = 900;
const reason = z.string().trim().min(1).max(RECEIPT_REVERSAL_MAX_REASON_LENGTH);
const reviewVersion = z.string().regex(/^[0-9a-f]{64}$/);
const quantity = z.number().int().nonnegative().safe();
export const receiptCorrectionReviewSchema = z.object({
  action: z.enum(["line", "order"]), targetId: receiptReversalIdSchema,
  receivingOrderId: receiptReversalIdSchema, reviewVersion,
  requiresConsumptionReview: z.boolean(), canReviewConsumption: z.boolean(),
  lines: z.array(z.object({
    lineId: receiptReversalIdSchema, remainingQty: receiptReversalIdSchema, availableQty: quantity,
    consumedQty: quantity, unitsPerVariant: receiptReversalIdSchema.nullable(),
    linkedInvoiceCount: quantity,
  }).strict()).min(1),
}).strict();
export type ReceiptCorrectionReview = z.infer<typeof receiptCorrectionReviewSchema>;
export const consumptionReviewSchema = z.object({
  confirmed: z.literal(true), evidenceReference: z.string().trim().min(3).max(500),
}).strict();
export const receiptReversalOrderBodySchema = z.object({
  reason, allowNegative: z.boolean().optional(),
  reviewVersion: reviewVersion.optional(), consumptionReview: consumptionReviewSchema.optional(),
}).strict();
export const receiptReversalLineBodySchema = receiptReversalOrderBodySchema.extend({ qty: receiptReversalIdSchema }).strict();
/** Additional supplier-return history guard; existing permissions, available
 * stock and receipt state remain independently required at execution. */
export const receiptReversalCapabilitySchema = z.discriminatedUnion("allowed", [
  z.object({ allowed: z.literal(true), code: z.null(), reason: z.null() }).strict(),
  z.object({ allowed: z.literal(false), code: z.literal("RECEIPT_REVERSAL_SUPPLIER_RETURN_HISTORY"), reason: z.string().min(1) }).strict(),
]);
export type ReceiptReversalCapability = z.infer<typeof receiptReversalCapabilitySchema>;

export type ReceiptReversalAction = "line" | "order";
export type ReceiptReversalLineInput = z.infer<typeof receiptReversalLineBodySchema>;
export type ReceiptReversalOrderInput = z.infer<typeof receiptReversalOrderBodySchema>;

export const receiptReversalLineResultSchema = z.object({
  reversalId: receiptReversalIdSchema,
  receivingOrderId: receiptReversalIdSchema,
  receivingLineId: receiptReversalIdSchema,
  qty: receiptReversalIdSchema,
  baseUnitsReversed: receiptReversalIdSchema,
  lotUnitCostMills: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  apReconciliationReopened: z.boolean(),
  idempotentReplay: z.boolean(),
}).strict();
export const receiptReversalOrderResultSchema = z.object({
  receivingOrderId: receiptReversalIdSchema,
  reversals: z.array(receiptReversalLineResultSchema).min(1),
  poStatusUpdate: z.object({ purchaseOrderId: receiptReversalIdSchema, legacyStatus: z.string().min(1), physicalStatus: z.string().min(1) }).strict().nullable(),
}).strict();
const identity = {
  targetId: receiptReversalIdSchema,
  actorId: z.string().min(1).max(100),
  idempotencyKey: z.string().min(8).max(200),
};
// Add identity to the existing flat response; old consumers retain their fields.
export const receiptReversalCommandResultSchema = z.discriminatedUnion("action", [
  receiptReversalLineResultSchema.extend({ ...identity, action: z.literal("line") }).strict(),
  receiptReversalOrderResultSchema.extend({ ...identity, action: z.literal("order") }).strict(),
]).superRefine((value, context) => {
  if (value.action === "line" && value.targetId !== value.receivingLineId) context.addIssue({ code: "custom", message: "Reversal line identity disagrees with its target" });
  if (value.action === "order") {
    if (value.targetId !== value.receivingOrderId) context.addIssue({ code: "custom", message: "Reversal order identity disagrees with its target" });
    const seen = new Set<number>();
    for (const line of value.reversals) {
      if (line.receivingOrderId !== value.receivingOrderId || seen.has(line.receivingLineId)) context.addIssue({ code: "custom", message: "Reversal group has contradictory or duplicate line identity" });
      seen.add(line.receivingLineId);
    }
  }
});
export type ReceiptReversalCommandResult = z.infer<typeof receiptReversalCommandResultSchema>;
