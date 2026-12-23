import { z } from "zod";
const quantity = z.number().int().nonnegative().max(2_147_483_647);
export const foundOnShelfObservationSchema = z.object({
  orderId: quantity.positive(),
  orderItemId: quantity.positive(),
  productVariantId: quantity.positive(),
  warehouseLocationId: quantity.positive(),
  sku: z.string().min(1),
  locationCode: z.string().min(1),
  systemQty: quantity,
  lineQuantity: quantity.positive(),
  previousPickedQuantity: quantity,
  previousFulfilledQuantity: quantity,
  targetPickedQuantity: quantity,
  assignmentRevision: z.string().regex(/^(0|[1-9][0-9]*)$/).nullable(),
}).strict();
export type FoundOnShelfObservation = z.infer<typeof foundOnShelfObservationSchema>;
export const pickingCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    status: z.enum(["pending", "in_progress", "completed", "short"]),
    pickedQuantity: quantity.optional(),
    shortReason: z.string().trim().min(1).max(1000).optional(),
    pickMethod: z
      .enum(["scan", "manual", "pick_all", "button", "short"])
      .optional(),
    warehouseLocationId: quantity.positive().optional(),
    replenSourceLocationId: quantity.positive().optional(),
    confirmFoundOnShelf: z.boolean().optional(),
    foundOnShelfObservation: foundOnShelfObservationSchema.optional(),
    confirmCaseBreak: z.boolean().optional(),
  })
  .strict();
export const unpickingCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    qty: quantity.positive(),
    reason: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();
