import { z } from "zod";

const id = z.number().int().positive().max(2_147_483_647);
const version = z.string().regex(/^[0-9a-f]{64}$/);

export const receiptAssignmentConflict = z.object({
  code: z.literal("PO_RECEIPT_ASSIGNED_TO_SHIPMENT"),
  purchaseOrderId: id,
  shipmentIds: z.array(id).nonempty(),
});

export const receiptCloseOptions = z.object({
  allowOverReceipt: z.boolean().default(false),
  reviewVersion: version.optional(),
}).strict().refine(input => input.allowOverReceipt || !input.reviewVersion, "Review requires explicit confirmation");

export const receiptExcessReview = z.object({
  code: z.literal("SHIPMENT_OVER_RECEIPT_CONFIRMATION_REQUIRED"),
  receivingOrderId: id,
  reviewVersion: version,
  overLines: z.array(z.object({
    lineId: id,
    purchaseOrderLineId: id,
    inboundShipmentLineId: id.nullable(),
    sku: z.string().nullable(),
    expectedQty: z.number().int().nonnegative().max(2_147_483_647),
    receivedQty: id,
  }).refine(line => line.receivedQty > line.expectedQty)).nonempty(),
});
export type ReceiptExcessReview = z.infer<typeof receiptExcessReview>;
