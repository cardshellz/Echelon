import { z } from "zod";

const id = z.number().int().positive().max(2_147_483_647);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const evidence = z.string().trim().min(1).max(500);
const address = z.string().trim().email().max(320);
export const supplierDispatchKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{7,199}$/);
const intent = z.enum(["initial", "amended", "resend"]);
const state = z.enum(["queued", "sent", "failed", "unknown", "delivered"]);
const channel = z.enum(["email", "external"]);

const issue = {
  reviewVersion: hash, documentId: id, intent, confirmed: z.literal(true),
};
export const supplierDispatchCommand = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("approve_copy"), reviewVersion: hash, confirmed: z.literal(true) }).strict(),
  z.object({ kind: z.literal("skip_sending"), reviewVersion: hash, confirmed: z.literal(true) }).strict(),
  z.object({ kind: z.literal("email"), ...issue, toEmail: address, ccEmail: address.optional(),
    message: z.string().trim().max(10_000).optional() }).strict(),
  z.object({ kind: z.literal("external"), ...issue, evidenceReference: evidence }).strict(),
  z.object({ kind: z.enum(["resolve_sent", "resolve_failed", "delivered"]), reviewVersion: hash,
    channel, dispatchId: id, confirmed: z.literal(true), evidenceReference: evidence }).strict(),
]);
export type SupplierDispatchCommand = z.infer<typeof supplierDispatchCommand>;

export const supplierDispatchEntry = z.object({
  id, channel, state, intent: intent.nullable(), documentId: id.nullable(),
  sourceRevision: hash.nullable(), actorId: z.string().nullable(),
  destination: z.string().nullable(), requestedAt: z.string().datetime(),
  sentAt: z.string().datetime().nullable(), deliveredAt: z.string().datetime().nullable(),
  reference: z.string().nullable(), reason: z.string().nullable(),
}).strict();
export type SupplierDispatchEntry = z.infer<typeof supplierDispatchEntry>;

export const supplierDispatchHistory = z.object({
  purchaseOrderId: id, entries: z.array(supplierDispatchEntry), sendingSkipped: z.boolean().optional(),
}).strict();
export const supplierDispatchedCopy = z.object({ html: z.string().min(1), hash, revision: hash }).strict();
export const supplierDispatchReview = z.object({
  purchaseOrderId: id, reviewVersion: hash,
  document: z.object({
    id: id.nullable(), sourceRevision: hash, revisionNumber: z.number().int().nonnegative(),
    approvedBy: z.string().nullable(), html: z.string().min(1),
  }).strict().nullable(),
  intent, entries: z.array(supplierDispatchEntry),
  canSkipSending: z.boolean().optional(),
  sendingSkipped: z.boolean().optional(),
  blocked: z.string().nullable(),
}).strict();
export type SupplierDispatchReview = z.infer<typeof supplierDispatchReview>;

export const supplierDispatchReceipt = z.object({
  id, purchaseOrderId: id, commandKey: supplierDispatchKey,
  kind: z.enum(["approve_copy","skip_sending","email","external","resolve_sent","resolve_failed","delivered"]),
  recordedAt: z.string().datetime(), emailId: id.nullable(), documentId: id.nullable(),
}).strict().refine(receipt => receipt.kind !== "skip_sending" || receipt.emailId === null,
  { message: "Skipping a send cannot produce a supplier email." });
export type SupplierDispatchReceipt = z.infer<typeof supplierDispatchReceipt>;
