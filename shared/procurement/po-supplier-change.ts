import { z } from "zod";
import { poAmendmentIdSchema as id } from "./po-quantity-amendment";

const timestamp = z.string().datetime({ offset: true });
const version = z.string().regex(/^[a-f0-9]{64}$/);
const cents = z.number().int().nonnegative().safe();
export const poSupplierChangeRequestSchema = z.object({
  expectedUpdatedAt: timestamp,
  vendorId: id,
  reason: z.string().trim().min(10).max(1000),
}).strict();
export const poSupplierChangeApplySchema = poSupplierChangeRequestSchema.extend({ previewVersion: version });
export const poSupplierChangePreviewSchema = z.object({
  purchaseOrderId: id, expectedUpdatedAt: timestamp, previewVersion: version,
  currentVendorId: id, vendorId: id, currency: z.literal("USD"),
  beforeTotalCents: cents, afterTotalCents: cents, requiresReapproval: z.boolean(),
  adjustments: z.array(z.object({
    lineId: id, lineNumber: id, description: z.string().trim().min(1), amountCents: z.number().int().safe(),
  }).strict()).optional(),
  lines: z.array(z.object({
    lineId: id, lineNumber: id, name: z.string(), vendorSku: z.string().nullable(),
    orderQty: id, oldTotalCents: cents, newTotalCents: cents,
  }).strict()),
}).strict();
export const poSupplierChangeResultSchema = z.object({
  purchaseOrderId: id, vendorId: id, previewVersion: version, status: z.literal("draft"),
  updatedAt: timestamp, revisionNumber: id,
}).strict();
export type PoSupplierChangeRequest = z.infer<typeof poSupplierChangeRequestSchema>;
export type PoSupplierChangePreview = z.infer<typeof poSupplierChangePreviewSchema>;
export type PoSupplierChangeResult = z.infer<typeof poSupplierChangeResultSchema>;
