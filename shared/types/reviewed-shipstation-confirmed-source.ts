import { z } from "zod";

const positive = z.number().int().positive().max(2_147_483_647);
const item = z.object({ sourceId: positive, sku: z.string().min(1).max(100), quantity: positive }).strict();
const order = z.object({
  orderId: positive, orderKey: z.string().min(1).max(200), orderNumber: z.string().min(1).max(100),
  status: z.literal("shipped"), modifiedAt: z.string().min(1).max(100),
}).strict();

/** A separate reviewed, physical source proof. No actual tracking numbers, addresses or raw provider payloads. */
export const reviewedShipStationConfirmedSourceSchema = z.object({
  provider: z.literal("shipstation"),
  order,
  closedOrders: z.array(order).min(1).max(100),
  shipmentId: positive,
  trackingHash: z.string().regex(/^[a-f0-9]{64}$/),
  sourceId: positive,
  items: z.array(item).min(1).max(100),
}).strict().superRefine((p,ctx)=>{
  if(new Set(p.items.map(i=>i.sourceId)).size!==p.items.length ||
    !p.items.some(i=>i.sourceId===p.sourceId) ||
    new Set(p.closedOrders.map(o=>o.orderId)).size!==p.closedOrders.length ||
    p.closedOrders.some(o=>o.orderNumber!==p.order.orderNumber) ||
    !p.closedOrders.some(o=>o.orderId===p.order.orderId&&o.orderKey===p.order.orderKey&&o.modifiedAt===p.order.modifiedAt))
    ctx.addIssue({code:"custom",message:"Unproven exact provider source membership or closed-order scope"});
});
export type ReviewedShipStationConfirmedSource = z.infer<typeof reviewedShipStationConfirmedSourceSchema>;
