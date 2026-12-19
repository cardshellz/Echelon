import { z } from "zod";

const positiveIdSchema = z.number().int().positive();
const idempotencyKeySchema = z.string().trim().min(8).max(200);

export const dropshipOpsOrderIntakeStatusSchema = z.enum([
  "received",
  "processing",
  "accepted",
  "rejected",
  "retrying",
  "failed",
  "payment_hold",
  "cancelled",
  "exception",
]);

export const dropshipOpsOrderCancellationStatusSchema = z.enum([
  "payment_hold_expired",
  "order_intake_rejected",
  "store_recovery_review",
  "marketplace_cancellation_processing",
  "marketplace_cancellation_retrying",
  "marketplace_cancellation_failed",
  "marketplace_cancelled",
]);

export const dropshipOpsActorSchema = z.object({
  actorType: z.enum(["admin", "system"]),
  actorId: z.string().trim().min(1).max(255).optional(),
}).strict();

export const listDropshipOrderOpsIntakesInputSchema = z.object({
  statuses: z.array(dropshipOpsOrderIntakeStatusSchema).min(1).max(9).optional(),
  cancellationStatuses: z.array(dropshipOpsOrderCancellationStatusSchema).min(1).max(dropshipOpsOrderCancellationStatusSchema.options.length).optional(),
  vendorId: positiveIdSchema.optional(),
  storeConnectionId: positiveIdSchema.optional(),
  search: z.string().trim().min(1).max(255).optional(),
  page: z.number().int().positive().max(10_000).default(1),
  limit: z.number().int().positive().max(200).default(50),
}).strict();

export const getDropshipOrderOpsIntakeDetailInputSchema = z.object({
  intakeId: positiveIdSchema,
  vendorId: positiveIdSchema.optional(),
  storeConnectionId: positiveIdSchema.optional(),
}).strict();

export const getDropshipOrderOpsPaymentHoldSummaryInputSchema = z.object({
  vendorId: positiveIdSchema,
}).strict();

export const retryDropshipOrderOpsIntakeInputSchema = z.object({
  intakeId: positiveIdSchema,
  reason: z.string().trim().max(1000).optional(),
  idempotencyKey: idempotencyKeySchema,
  actor: dropshipOpsActorSchema,
}).strict();

export const retryDropshipOrderOpsCancellationInputSchema = z.object({
  intakeId: positiveIdSchema,
  reason: z.string().trim().max(1000).optional(),
  idempotencyKey: idempotencyKeySchema,
  actor: dropshipOpsActorSchema,
}).strict();

export const markDropshipOrderOpsExceptionInputSchema = z.object({
  intakeId: positiveIdSchema,
  reason: z.string().trim().min(1).max(1000),
  idempotencyKey: idempotencyKeySchema,
  actor: dropshipOpsActorSchema,
}).strict();

export const processDropshipOrderOpsIntakeInputSchema = z.object({
  intakeId: positiveIdSchema,
  reason: z.string().trim().max(1000).optional(),
  idempotencyKey: idempotencyKeySchema,
  actor: dropshipOpsActorSchema,
}).strict();

export const retryDropshipOrderOpsWmsSyncInputSchema = z.object({
  intakeId: positiveIdSchema,
  reason: z.string().trim().max(1000).optional(),
  idempotencyKey: idempotencyKeySchema,
  actor: dropshipOpsActorSchema,
}).strict();

export type DropshipOrderOpsCancellationStatus = z.infer<typeof dropshipOpsOrderCancellationStatusSchema>;
export type ListDropshipOrderOpsIntakesInput = z.infer<typeof listDropshipOrderOpsIntakesInputSchema>;
export type GetDropshipOrderOpsIntakeDetailInput = z.infer<typeof getDropshipOrderOpsIntakeDetailInputSchema>;
export type GetDropshipOrderOpsPaymentHoldSummaryInput = z.infer<typeof getDropshipOrderOpsPaymentHoldSummaryInputSchema>;
export type RetryDropshipOrderOpsIntakeInput = z.infer<typeof retryDropshipOrderOpsIntakeInputSchema>;
export type RetryDropshipOrderOpsCancellationInput = z.infer<typeof retryDropshipOrderOpsCancellationInputSchema>;
export type MarkDropshipOrderOpsExceptionInput = z.infer<typeof markDropshipOrderOpsExceptionInputSchema>;
export type ProcessDropshipOrderOpsIntakeInput = z.infer<typeof processDropshipOrderOpsIntakeInputSchema>;
export type RetryDropshipOrderOpsWmsSyncInput = z.infer<typeof retryDropshipOrderOpsWmsSyncInputSchema>;
