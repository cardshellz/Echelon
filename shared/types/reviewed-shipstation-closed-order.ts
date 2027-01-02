import { z } from "zod";
const positive = z.number().int().positive().max(2_147_483_647);
export const reviewedShipStationClosedOrderSchema = z.object({
  provider: z.literal("shipstation"),
  orderId: positive,
  orderKey: z.string().min(1).max(200),
  orderNumber: z.string().min(1).max(100),
  status: z.literal("shipped"),
  modifiedAt: z.string().min(1).max(100),
  shipmentCount: z.literal(0),
  items: z.array(z.object({ sourceId: positive, sku: z.string().min(1).max(100), quantity: positive }).strict()).min(1).max(100),
}).strict().superRefine((o,ctx)=>{
  if(new Set(o.items.map(i=>i.sourceId)).size!==o.items.length)ctx.addIssue({code:"custom",message:"Duplicate provider source identity"});
});
export type ReviewedShipStationClosedOrder = z.infer<typeof reviewedShipStationClosedOrderSchema>;
