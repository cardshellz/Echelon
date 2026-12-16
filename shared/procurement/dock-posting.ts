import { z } from "zod";
import { receiptExcessReview } from "./receipt-close";
import { workspaceCommandError, workspaceCommandKey, workspaceVersion } from "./workspace";

export const dockId = z.number().int().positive().max(2_147_483_647);
export const receivingPathId = z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number).pipe(dockId);
const quantity = z.number().int().nonnegative().safe();
const location = z.object({ id: dockId, code: z.string().trim().min(1) }).strict();
export const dockDestinations = z.object({
  receivingOrderId: dockId,
  defaultDock: location.nullable(),
  destinations: z.array(location.extend({
    locationType: z.enum(["receiving", "pick", "reserve"]),
    primaryForLineIds: z.array(dockId),
  })),
}).strict().superRefine((value, ctx) => {
  const ids = new Set(value.destinations.map(item => item.id));
  if (ids.size !== value.destinations.length || (value.defaultDock &&
      !value.destinations.some(item => item.locationType === "receiving" &&
        item.id === value.defaultDock?.id && item.code === value.defaultDock.code))) {
    ctx.addIssue({ code: "custom", message: "Inconsistent warehouse locations" });
  }
});

export const dockReviewLine = z.object({
  lineId: dockId, purchaseOrderId: dockId.nullable(), purchaseOrderLineId: dockId.nullable(),
  inboundShipmentLineId: dockId.nullable(), sku: z.string().nullable(),
  receivedQty: quantity.optional(), unitsPerVariant: dockId.nullable().optional(),
  productName: z.string().nullable().optional(), poNumber: z.string().trim().min(1).nullable().optional(),
  orderLineNumber: dockId.nullable().optional(),
  expectedPieces: quantity.nullable(), acceptedPieces: quantity, destinationId: dockId.nullable(),
  destinationCode: z.string().trim().min(1).nullable(), staged: z.boolean(),
}).strict().refine(line => (line.destinationId === null) === (line.destinationCode === null)
  && (line.acceptedPieces === 0 || line.destinationId !== null)
  && (line.receivedQty === undefined ? line.unitsPerVariant === undefined :
    line.unitsPerVariant ? line.receivedQty * line.unitsPerVariant === line.acceptedPieces :
      line.acceptedPieces === 0 && line.receivedQty === 0)
  && (!line.staged || line.acceptedPieces > 0), "Invalid destination for counted pieces");

const quantities = {
  receivingOrderId: dockId, acceptedPieces: quantity, heldPieces: quantity,
  // A completely returned hold is still documented physical intake. Closing
  // that receipt must neither pretend it is empty nor count the goods twice.
  resolvedHoldIds: z.array(dockId).nonempty().optional(),
  // Unknown pack conversions are observations in the supplier's unit. Never
  // turn a case or a pallet into one piece just to produce a numeric total.
  unconvertedHolds: z.array(z.object({
    observationId: dockId, quantity: dockId, unitLabel: z.string().nullable(),
  }).strict()),
};

export const dockReview = z.object({
  ...quantities, reviewVersion: workspaceVersion, defaultDock: location.nullable(),
  lines: z.array(dockReviewLine), overLines: z.array(receiptExcessReview.shape.overLines.element),
}).strict().superRefine((value, ctx) => {
  const ids = new Set(value.lines.map(line => line.lineId));
  if (ids.size !== value.lines.length || value.lines.reduce((n, line) => n + line.acceptedPieces, 0) !== value.acceptedPieces ||
      value.overLines.some(item => !ids.has(item.lineId))) {
    ctx.addIssue({ code: "custom", message: "Inconsistent receipt review" });
  }
});

export const dockPost = z.object({ allowOverReceipt: z.boolean() }).strict();
export const dockReceipt = z.object({
  ...quantities, outcome: z.literal("succeeded"), commandKey: workspaceCommandKey,
  status: z.literal("closed"), linesProcessed: quantity, dockStagedCount: quantity,
}).strict().refine(value => value.dockStagedCount <= value.linesProcessed &&
  (value.acceptedPieces > 0 || value.heldPieces > 0 || value.unconvertedHolds.length > 0 || !!value.resolvedHoldIds?.length),
"Invalid posted receipt");

export const dockCommandError = workspaceCommandError.extend({
  context: z.object({
    refresh: z.string().regex(/^\/api\/v1\/receiving\/orders\/[1-9]\d*\/review$/).optional(),
    fields: z.array(z.string().min(1)).optional(),
  }).strict(),
});
export type DockReview = z.infer<typeof dockReview>;
export type DockReceipt = z.infer<typeof dockReceipt>;
export type DockDestinations = z.infer<typeof dockDestinations>;
export type DockCommandError = z.infer<typeof dockCommandError>;
