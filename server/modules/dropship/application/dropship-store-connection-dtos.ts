import { z } from "zod";
import { dropshipSupportedStorePlatforms } from "../domain/store-connection";

export const dropshipStoreConnectionLifecycleStatusSchema = z.enum([
  "connected",
  "needs_reauth",
  "refresh_failed",
  "grace_period",
  "paused",
  "disconnected",
]);

export const startDropshipStoreConnectionOAuthInputSchema = z.object({
  platform: z.enum(dropshipSupportedStorePlatforms),
  intent: z.enum(["connect", "refresh_connection", "change_store"]).default("connect"),
  storeConnectionId: z.number().int().positive().optional(),
  shopDomain: z.string().trim().min(1).max(255).optional(),
  returnTo: z.string().trim().max(500).optional(),
}).superRefine((input, context) => {
  if (input.intent !== "connect" && input.storeConnectionId === undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["storeConnectionId"],
      message: "A specific store connection is required when refreshing or changing a store.",
    });
  }
  if (input.intent === "connect" && input.storeConnectionId !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["storeConnectionId"],
      message: "A new store connection cannot target an existing store connection.",
    });
  }
});

export type StartDropshipStoreConnectionOAuthInput = z.infer<
  typeof startDropshipStoreConnectionOAuthInputSchema
>;

export const completeDropshipStoreConnectionOAuthInputSchema = z.object({
  // Reserved for the server's session binding, never an unsigned client override.
  expectedMemberId: z.never().optional(),
  platform: z.enum(dropshipSupportedStorePlatforms).optional(),
  code: z.string().trim().min(1).max(4096).optional(),
  state: z.string().trim().min(1).max(4096),
  error: z.string().trim().max(500).optional(),
  shop: z.string().trim().max(255).optional(),
  hmac: z.string().trim().max(255).optional(),
}).catchall(z.string().trim().min(1).max(4096));

export type CompleteDropshipStoreConnectionOAuthInput = z.infer<
  typeof completeDropshipStoreConnectionOAuthInputSchema
>;

export const disconnectDropshipStoreConnectionInputSchema = z.object({
  reason: z.string().trim().min(1).max(500),
  confirmed: z.literal(true),
  withdrawManagedListings: z.literal(true).optional(),
  recheckWithdrawalId: z.never().optional(),
  idempotencyKey: z.string().trim().min(8).max(200),
});

// Use a separate URL for this command so an older process cannot silently
// discard an unfamiliar recheck field and initiate a disconnect instead.
export const recheckDropshipWithdrawalInputSchema = disconnectDropshipStoreConnectionInputSchema.extend({
  withdrawManagedListings: z.literal(true),
  recheckWithdrawalId: z.number().int().positive().max(2_147_483_647),
});

export type DisconnectDropshipStoreConnectionInput = z.infer<
  typeof disconnectDropshipStoreConnectionInputSchema
>;

export const listDropshipAdminStoreConnectionsInputSchema = z.object({
  statuses: z.array(dropshipStoreConnectionLifecycleStatusSchema).min(1).max(6).optional(),
  platform: z.enum(dropshipSupportedStorePlatforms).optional(),
  vendorId: z.number().int().positive().optional(),
  search: z.string().trim().min(1).max(255).optional(),
  page: z.number().int().positive().max(10_000).default(1),
  limit: z.number().int().positive().max(200).default(50),
}).strict();

export type ListDropshipAdminStoreConnectionsInput = z.infer<
  typeof listDropshipAdminStoreConnectionsInputSchema
>;

export const updateDropshipStoreOrderProcessingConfigInputSchema = z.object({
  defaultWarehouseId: z.number().int().positive().nullable(),
  idempotencyKey: z.string().trim().min(8).max(200),
}).strict();

export type UpdateDropshipStoreOrderProcessingConfigInput = z.infer<
  typeof updateDropshipStoreOrderProcessingConfigInputSchema
>;

export const repairDropshipStoreWebhooksRequestSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
}).strict();

export type RepairDropshipStoreWebhooksRequest = z.infer<
  typeof repairDropshipStoreWebhooksRequestSchema
>;
