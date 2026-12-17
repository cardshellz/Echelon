import { z } from "zod";
import { SHIPMENT_COST_ALLOCATION_METHODS, SHIPMENT_COST_TYPES, shipmentCostResourceIdSchema as id } from "./shipment-cost-command";

const cents = z.number().int().safe();
const text = z.string().trim().min(1).regex(/^[^\u0000-\u001f\u007f]+$/);

export const shipmentRevisionChargeSchema = z.object({
  chargeId: id.nullable(),
  invoiceLineId: id.nullable(),
  costType: z.enum(SHIPMENT_COST_TYPES),
  amountCents: cents.refine(value => value !== 0, "Enter the charge or reduction in cents."),
  description: text.max(500),
  performedByName: text.max(200).nullable(),
  invoiceDate: z.string().date().nullable(),
  allocationMethod: z.enum(SHIPMENT_COST_ALLOCATION_METHODS).nullable(),
}).strict();

export const shipmentRevisionOptionSchema = shipmentRevisionChargeSchema.extend({
  chargeId: id,
  vendorId: id.nullable(),
  vendorName: text.nullable(),
  linked: z.boolean(),
});

export const shipmentRevisionImpactSchema = z.object({
  allocatedCents: cents,
  totalCents: cents,
  previousTotalCents: cents,
  lineCount: z.number().int().nonnegative(),
  state: z.enum(["pending_finalization", "applied", "shipment_only", "review_required"]),
  retainedChargeIds: z.array(id),
  issues: z.array(text),
}).strict();

export type ShipmentRevisionCharge = z.infer<typeof shipmentRevisionChargeSchema>;
export type ShipmentRevisionOption = z.infer<typeof shipmentRevisionOptionSchema>;
export type ShipmentRevisionImpact = z.infer<typeof shipmentRevisionImpactSchema>;
