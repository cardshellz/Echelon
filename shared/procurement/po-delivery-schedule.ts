import { z } from "zod";

const date = z.string().date().nullable();
const version = z.string().datetime({ offset: true });
export const deliveryScheduleCommand = z.object({
  expectedUpdatedAt: version,
  expectedDeliveryDate: date.optional(),
  confirmedDeliveryDate: date.optional(),
  notes: z.string().trim().max(500).optional(),
  approval: z.object({
    approveRequestedDate: z.literal(true),
    expectedTotalCents: z.number().int().nonnegative().safe(),
  }).strict().optional(),
}).strict()
  .refine(value => value.expectedDeliveryDate !== undefined || value.confirmedDeliveryDate !== undefined)
  .refine(value => !value.approval || (value.expectedDeliveryDate !== undefined && !!value.notes));

export type DeliveryScheduleCommand = z.infer<typeof deliveryScheduleCommand>;

export const deliveryScheduleResult = z.object({
  id: z.number().int().positive().max(2_147_483_647),
  status: z.string().min(1),
  updatedAt: version,
  revisionNumber: z.number().int().nonnegative(),
  expectedDeliveryDate: date,
  confirmedDeliveryDate: date,
}).strict();
