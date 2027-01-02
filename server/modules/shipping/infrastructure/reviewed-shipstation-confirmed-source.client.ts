import { createHash } from "node:crypto";
import { z } from "zod";
import { readBoundedResponseText } from "../application/shipstation-tracking-http";
import { reviewedShipStationConfirmedSourceSchema, type ReviewedShipStationConfirmedSource } from "@shared/types/reviewed-shipstation-confirmed-source";

const positive = z.number().int().positive().max(2_147_483_647);
const line=z.object({lineItemKey:z.string().regex(/^wms-item-[1-9][0-9]*$/),sku:z.string().min(1).max(100),quantity:positive});
const closed=z.object({orderId:positive,orderKey:z.string().min(1).max(200),orderNumber:z.string().min(1).max(100),orderStatus:z.literal("shipped"),modifyDate:z.string().min(1).max(100)});
const exactOrder=closed.extend({items:z.array(line).min(1).max(100)});
const list=z.object({orders:z.array(closed).min(1).max(100),total:positive.max(100),pages:z.literal(1)});
const packageList=z.object({shipments:z.array(z.object({shipmentId:positive,orderId:positive,voided:z.literal(false),trackingNumber:z.string().min(1).max(200),shipmentItems:z.array(line).min(1).max(100)})).length(1),total:z.literal(1),pages:z.literal(1)});
const metadata=(o:z.infer<typeof closed>)=>({orderId:o.orderId,orderKey:o.orderKey,orderNumber:o.orderNumber,status:o.orderStatus,modifiedAt:o.modifyDate});
const members=(items:z.infer<typeof line>[])=>items.map(i=>({sourceId:Number(i.lineItemKey.slice(9)),sku:i.sku,quantity:i.quantity})).sort((a,b)=>a.sourceId-b.sourceId);
const digest=(v:string)=>createHash("sha256").update(v).digest("hex");
function refusal(code:string):never {throw Object.assign(new Error("Reviewed confirmed ShipStation source evidence unavailable"),{code});}

export type ReadReviewedShipStationConfirmedSource=(scope:{orderId:number;orderNumber:string;shipmentId:number;sourceId:number;sku:string;quantity:number;trackingHash:string})=>Promise<ReviewedShipStationConfirmedSource>;

/** Only GET. Require one complete same-number closed-order page and one exact, nonvoid physical shipment with a whole-item bijection. */
export function createReviewedShipStationConfirmedSourceReader(config:{key?:string;secret?:string;fetchImpl?:typeof fetch}={}):ReadReviewedShipStationConfirmedSource {
  const key=config.key??process.env.SHIPSTATION_API_KEY,secret=config.secret??process.env.SHIPSTATION_API_SECRET;
  if(!key||!secret)refusal("HISTORICAL_CONFIRMED_PROVIDER_CONFIG");
  const authorization="Basic "+Buffer.from(key+":"+secret).toString("base64"),fetchImpl=config.fetchImpl??fetch;
  async function get(path:string){
    try{
      const response=await fetchImpl("https://ssapi.shipstation.com"+path,{method:"GET",headers:{Authorization:authorization,Accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(20_000)});
      if(!response.ok)refusal("HISTORICAL_CONFIRMED_PROVIDER_HTTP_"+response.status);
      return JSON.parse(await readBoundedResponseText(response));
    }catch(error){
      if(error&&typeof error==="object"&&"code" in error&&String(error.code).startsWith("HISTORICAL_CONFIRMED_PROVIDER_HTTP_"))throw error;
      refusal("HISTORICAL_CONFIRMED_PROVIDER_READ_FAILED");
    }
  }
  return async scope=>{
    if(!positive.safeParse(scope.orderId).success||!positive.safeParse(scope.shipmentId).success||
      !positive.safeParse(scope.sourceId).success||!positive.safeParse(scope.quantity).success||!scope.orderNumber||
      scope.orderNumber.length>100||!scope.sku||!/^[a-f0-9]{64}$/.test(scope.trackingHash))refusal("HISTORICAL_CONFIRMED_PROVIDER_SCOPE_INVALID");
    const order=exactOrder.safeParse(await get("/orders/"+scope.orderId));
    if(!order.success||order.data.orderId!==scope.orderId||order.data.orderNumber!==scope.orderNumber)refusal("HISTORICAL_CONFIRMED_PROVIDER_ORDER_UNPROVEN");
    const same=list.safeParse(await get("/orders?orderNumber="+encodeURIComponent(scope.orderNumber)+"&pageSize=100&page=1"));
    if(!same.success||same.data.orders.length!==same.data.total||same.data.orders.some(o=>o.orderNumber!==scope.orderNumber))
      refusal("HISTORICAL_CONFIRMED_PROVIDER_ORDER_SCOPE_UNPROVEN");
    const packages=packageList.safeParse(await get("/shipments?orderId="+scope.orderId+"&includeShipmentItems=true&page=1&pageSize=100"));
    if(!packages.success)refusal("HISTORICAL_CONFIRMED_PROVIDER_SHIPMENT_UNPROVEN");
    const shipment=packages.data.shipments[0],items=members(order.data.items);
    if(shipment.shipmentId!==scope.shipmentId||shipment.orderId!==scope.orderId||digest(shipment.trackingNumber)!==scope.trackingHash||
      JSON.stringify(items)!==JSON.stringify(members(shipment.shipmentItems))||
      !items.some(i=>i.sourceId===scope.sourceId&&i.sku===scope.sku&&i.quantity===scope.quantity))
      refusal("HISTORICAL_CONFIRMED_PROVIDER_SOURCE_UNPROVEN");
    const proof=reviewedShipStationConfirmedSourceSchema.safeParse({provider:"shipstation",order:metadata(order.data),
      closedOrders:same.data.orders.map(metadata).sort((a,b)=>a.orderId-b.orderId),shipmentId:shipment.shipmentId,
      trackingHash:scope.trackingHash,sourceId:scope.sourceId,items});
    if(!proof.success)refusal("HISTORICAL_CONFIRMED_PROVIDER_ORDER_SCOPE_UNPROVEN");
    return proof.data;
  };
}
