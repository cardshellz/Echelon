import { z } from "zod";

const positiveInt = z.number().int().positive().max(2_147_483_647);
const commandKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{7,199}$/);
const taskVersion = z.string().regex(/^[a-f0-9]{64}$/);

// Older writers ignore taskVersion and use a different inventory command key.
// Use a distinct URL so no retry can be executed by an old writer.
export const PUTAWAY_COMMAND_ROUTE = "/api/receiving/v1/lines/:lineId/putaway";
export function putawayCommandPath(receivingLineId: number): string {
  return PUTAWAY_COMMAND_ROUTE.replace(":lineId", String(positiveInt.parse(receivingLineId)));
}

export const putawayConflict = z.object({
  commandKey,
  taskVersion,
  error: z.string().trim().min(1),
  code: z.enum([
    "PUTAWAY_KEY_CONFLICT", "PUTAWAY_TASK_NOT_PENDING", "PUTAWAY_VERSION_CONFLICT",
    "PUTAWAY_BLOCKED", "PUTAWAY_INVALID_DESTINATION", "PUTAWAY_QUANTITY_EXCEEDED",
  ]),
  maximum: z.number().int().nonnegative().optional(),
}).strict();

// Pin the reviewed dock and task version. Neither a missing quantity nor an
// empty dock authorizes moving the entire outstanding balance.
export const putawayBody = z.object({
  fromLocationId: positiveInt,
  toLocationId: positiveInt,
  qty: positiveInt,
  taskVersion,
  method: z.enum(["manual", "scan"]),
  commandKey: commandKey.optional(),
}).strict();

export const putawayCommand = putawayBody.extend({
  receivingLineId: positiveInt,
  commandKey,
});

export const putawayResult = z.object({
  commandKey,
  taskVersion,
  alreadyComplete: z.literal(false),
  receivingLineId: positiveInt,
  receivingOrderId: positiveInt,
  transferReceiptId: positiveInt,
  putawayComplete: z.union([z.literal(0), z.literal(1)]),
  movedQty: positiveInt,
  remainingQty: positiveInt.or(z.literal(0)),
  fromLocationId: positiveInt,
  toLocationId: positiveInt,
  toLocationCode: z.string().min(1),
}).strict().refine(row => row.putawayComplete === Number(row.remainingQty === 0));

export type PutawayCommand = z.infer<typeof putawayCommand>;
export type PutawayResult = z.infer<typeof putawayResult>;

const queueItem = z.object({
  taskVersion,
  blockedReason: z.string().min(1).nullable(),
  receivingLineId: positiveInt,
  receivingOrderId: positiveInt,
  receiptNumber: z.string().min(1),
  poNumber: z.string().nullable(),
  warehouseId: positiveInt,
  productId: positiveInt.nullable(),
  productVariantId: positiveInt,
  sku: z.string().nullable(),
  barcode: z.string().nullable(),
  productName: z.string().nullable(),
  unitsPerVariant: positiveInt.nullable(),
  netReceivedQty: positiveInt,
  alreadyPutAwayQty: z.number().int().nonnegative(),
  remainingQty: z.number().int().nonnegative(),
  availableOnDockQty: z.number().int().nonnegative(),
  dockLocationId: positiveInt,
  dockLocationCode: z.string().min(1),
  dockLocationType: z.string().nullable(),
  suggestedLocationId: positiveInt.nullable(),
  suggestedLocationCode: z.string().nullable(),
  suggestedLocationType: z.string().nullable(),
  suggestionReason: z.enum(["primary_pick_hungry", "primary_pick_slot", "consolidate_reserve", "empty_reserve", "manual_required"]),
  closedDate: z.string().nullable(),
}).refine(row => !!row.blockedReason || (
  row.unitsPerVariant !== null && row.availableOnDockQty > 0 && row.remainingQty > 0 &&
    row.remainingQty + row.alreadyPutAwayQty === row.netReceivedQty
));
export const putawayQueue = z.array(queueItem).refine(rows => new Set(rows.map(row => row.receivingLineId)).size === rows.length);
export type PutawayQueueItemDto = z.infer<typeof queueItem>;
