import { z } from "zod";
import { shipmentCostResourceIdSchema, shipmentCostVersionSchema } from "./shipment-cost-command";

export const chargePreviewSchema = z.object({
  version: shipmentCostVersionSchema,
  pending: z.boolean(),
  lines: z.array(z.object({
    lineId: shipmentCostResourceIdSchema,
    sku: z.string().nullable(),
    cents: z.number().int().safe().nonnegative(),
  }).strict()),
}).strict();
export type ChargePreview = z.infer<typeof chargePreviewSchema>;
