import { z } from "zod";
import { paymentCorrectionPlanSchema, revisionPaymentSchema } from "./payment-correction";
import { shipmentRevisionChargeSchema, shipmentRevisionImpactSchema, shipmentRevisionOptionSchema } from "./shipment-charge-revision";

const id = z.number().int().positive().max(2_147_483_647);
const cents = z.number().int().nonnegative().safe();
const version = z.string().regex(/^[0-9a-f]{64}$/);
const revisionId = z.string().regex(/^[1-9]\d{0,18}$/);
const note = z.string().trim().min(1).regex(/^[^\u0000-\u001f\u007f]+$/);
const evidence = note.max(200);
const reason = note.max(500);

const revisionBody = z.object({
  sourceVersion: version,
  charges: z.array(shipmentRevisionChargeSchema).min(1).max(250).nullable(),
  paymentPlan: paymentCorrectionPlanSchema,
  reason,
  evidenceReference: evidence,
}).strict();

function validatePlan(body: z.infer<typeof revisionBody>, ctx: z.RefinementCtx): void {
  if (!body.charges && !body.paymentPlan.payments.length) {
    ctx.addIssue({ code: "custom", message: "Choose an invoice or payment change." });
  }
  for (const key of ["invoiceLineId", "chargeId"] as const) {
    const seen = new Set<number>();
    body.charges?.forEach((charge, index) => {
      const value = charge[key];
      if (value === null) return;
      if (seen.has(value)) ctx.addIssue({ code: "custom", path: ["charges", index, key], message: "Choose each item only once." });
      seen.add(value);
    });
  }
}

export const invoiceRevisionInputSchema = revisionBody.superRefine(validatePlan);
export const invoiceRevisionApprovalSchema = revisionBody.extend({
  previewVersion: version,
  approvalConfirmed: z.literal(true),
}).strict().superRefine(validatePlan);

const totals = z.object({
  amountCents: cents,
  paidCents: cents,
  balanceCents: cents,
  overpaidCents: cents,
  status: note,
}).strict();

export const invoiceRevisionPreviewSchema = z.object({
  invoiceId: id,
  invoiceNumber: note,
  vendorName: note,
  previewVersion: version,
  before: totals,
  after: totals,
  changes: z.array(z.string().min(1)).min(1),
  impact: shipmentRevisionImpactSchema.nullable(),
}).strict();

export const invoiceRevisionResultSchema = z.object({
  revisionId,
  preview: invoiceRevisionPreviewSchema,
  recordedPaymentIds: z.array(id).max(2),
}).strict();

export const invoiceRevisionHistorySchema = invoiceRevisionResultSchema.extend({
  actorId: note,
  approvedAt: z.string().datetime(),
  reason,
  evidenceReference: evidence,
  retiredPaymentId: id.nullable(),
}).strict();

export const invoiceRevisionContextSchema = z.object({
  invoiceId: id,
  invoiceNumber: note,
  vendorId: id,
  vendorName: note,
  shipmentId: id.nullable(),
  status: note,
  amountCents: cents,
  paidCents: cents,
  balanceCents: cents,
  sourceVersion: version,
  lines: z.array(z.object({
    invoiceLineId: id,
    description: z.string(),
    amountCents: z.number().int().safe(),
    chargeId: id.nullable(),
  }).strict()),
  charges: z.array(shipmentRevisionOptionSchema),
  payments: z.array(revisionPaymentSchema),
  history: z.array(invoiceRevisionHistorySchema),
  canReviseCharges: z.boolean(),
  chargeReason: z.string().nullable(),
  canCorrectPayments: z.boolean(),
  paymentReason: z.string().nullable(),
}).strict();

export type InvoiceRevisionInput = z.infer<typeof invoiceRevisionInputSchema>;
export type InvoiceRevisionApproval = z.infer<typeof invoiceRevisionApprovalSchema>;
export type InvoiceRevisionPreview = z.infer<typeof invoiceRevisionPreviewSchema>;
export type InvoiceRevisionResult = z.infer<typeof invoiceRevisionResultSchema>;
export type InvoiceRevisionHistory = z.infer<typeof invoiceRevisionHistorySchema>;
export type InvoiceRevisionContext = z.infer<typeof invoiceRevisionContextSchema>;
