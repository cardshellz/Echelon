import { z } from "zod";
import { poAmendmentIdSchema as id } from "./po-quantity-amendment";

const timestamp = z.string().datetime({ offset: true });
const version = z.string().regex(/^[a-f0-9]{64}$/);
export const poReopenRequest = z.object({
  expectedUpdatedAt: timestamp,
  reason: z.string().trim().min(10).max(1000),
}).strict();
export const poReopenApply = poReopenRequest.extend({ previewVersion: version });
export const poReopenPreview = z.object({
  purchaseOrderId: id, poNumber: z.string().trim().min(1), expectedUpdatedAt: timestamp,
  previewVersion: version, revisionNumber: id, lineCount: id,
  totalCents: z.number().int().nonnegative().safe(), currency: z.literal("USD"),
}).strict();
export const poReopenResult = z.object({
  purchaseOrderId: id, status: z.literal("draft"), revisionNumber: id, updatedAt: timestamp, previewVersion: version,
}).strict();
export type PoReopenRequest = z.infer<typeof poReopenRequest>;
export type PoReopenPreview = z.infer<typeof poReopenPreview>;
