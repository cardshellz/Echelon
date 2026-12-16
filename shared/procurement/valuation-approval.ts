import { z } from "zod";
import { poAmendmentImpactSchema, poAmendmentReturnedCostSchema } from "./po-amendment-impact";

export const valuationOrderIdSchema = z.number().int().positive().max(2_147_483_647);
export const valuationVersionSchema = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.number().int().positive().safe();
const mills = z.number().int().safe();
const confirmation = z.enum(["all_confirmed", "no_charges"]);

export const valuationApprovalInputSchema = z.object({
  purchaseOrderId: valuationOrderIdSchema,
  previewVersion: valuationVersionSchema,
  chargeConfirmation: confirmation,
}).strict();

export const valuationPreviewSchema = z.object({
  purchaseOrderId: valuationOrderIdSchema,
  sourceVersion: valuationVersionSchema,
  previewVersion: valuationVersionSchema,
  state: z.enum(["ready", "finalized"]),
  previous: z.object({ id, approvedAt: z.string().datetime(), approverId: z.string().min(1) }).strict().nullable(),
  charges: z.array(z.object({
    chargeId: id, shipmentId: id.nullable(), kind: z.string().min(1), amountCents: mills.nonnegative(),
  }).strict()),
  sources: z.array(z.object({
    lineId: id, shipmentLineId: id.nullable(), revision: id, fingerprint: valuationVersionSchema,
    component: z.enum(["product", "packaging", "landed"]), totalMills: mills.nonnegative(),
    basePieces: mills.nonnegative(),
  }).strict()).min(2),
  inventory: z.array(z.object({
    lotId: id, lotNumber: z.string(), onHandUnits: mills.nonnegative(),
    beforeMills: mills.nonnegative(), afterMills: mills.nonnegative(),
  }).strict()),
  impact: poAmendmentImpactSchema.pick({ lots: true, orderCosts: true, historicalCosts: true }),
  returnedCosts: z.array(poAmendmentReturnedCostSchema),
  deltaMills: z.object({ stock: mills, costOfGoodsSold: mills, variance: mills, returns: mills }).strict(),
}).strict();

export const valuationApprovalResultSchema = z.object({
  approvalId: id,
  preview: valuationPreviewSchema,
}).strict();

export type ValuationApprovalInput = z.infer<typeof valuationApprovalInputSchema>;
export type ValuationPreview = z.infer<typeof valuationPreviewSchema>;
export type ValuationApprovalResult = z.infer<typeof valuationApprovalResultSchema>;
