import { z } from "zod";
import { readBoundedResponseText } from "../application/shipstation-tracking-http";
import { reviewedShipStationClosedOrderSchema, type ReviewedShipStationClosedOrder } from "@shared/types/reviewed-shipstation-closed-order";

const orderSchema=z.object({orderId:z.number().int().positive(),orderKey:z.string(),orderNumber:z.string(),orderStatus:z.literal("shipped"),
  modifyDate:z.string(),items:z.array(z.object({lineItemKey:z.string().regex(/^wms-item-[1-9][0-9]*$/),sku:z.string(),quantity:z.number().int().positive()})).min(1).max(100)});
const shipmentSchema=z.object({shipments:z.array(z.unknown()).length(0),total:z.literal(0),pages:z.number().int().min(0).max(1)});
function refusal(code:string):never {throw Object.assign(new Error("Reviewed terminal ShipStation order evidence unavailable"),{code});}
export type ReadReviewedShipStationClosedOrder=(id:number)=>Promise<ReviewedShipStationClosedOrder>;

/** Only GET, exact known provider order, bounded response, never log customer data. */
export function createReviewedShipStationClosedOrderReader(config:{key?:string;secret?:string;fetchImpl?:typeof fetch}={}):ReadReviewedShipStationClosedOrder {
  const key=config.key??process.env.SHIPSTATION_API_KEY,secret=config.secret??process.env.SHIPSTATION_API_SECRET;
  if(!key||!secret)refusal("HISTORICAL_SHIPSTATION_PROVIDER_CONFIG");
  const authorization="Basic "+Buffer.from(key+":"+secret).toString("base64"),fetchImpl=config.fetchImpl??fetch;
  async function get(path:string){
    try{
      const response=await fetchImpl("https://ssapi.shipstation.com"+path,{method:"GET",headers:{Authorization:authorization,Accept:"application/json"},
        redirect:"error",signal:AbortSignal.timeout(20_000)});
      if(!response.ok)refusal("HISTORICAL_SHIPSTATION_PROVIDER_HTTP_"+response.status);
      return JSON.parse(await readBoundedResponseText(response));
    }catch(error){if(error&&typeof error==="object"&&"code" in error&&String(error.code).startsWith("HISTORICAL_SHIPSTATION_PROVIDER_HTTP_"))throw error;
      refusal("HISTORICAL_SHIPSTATION_PROVIDER_READ_FAILED");}
  }
  return async id=>{
    if(!Number.isSafeInteger(id)||id<=0||id>2_147_483_647)refusal("HISTORICAL_SHIPSTATION_PROVIDER_ID_INVALID");
    const order=orderSchema.safeParse(await get("/orders/"+id));
    if(!order.success||order.data.orderId!==id)refusal("HISTORICAL_SHIPSTATION_PROVIDER_ORDER_UNPROVEN");
    const shipment=shipmentSchema.safeParse(await get("/shipments?orderId="+id+"&includeShipmentItems=true&page=1&pageSize=100"));
    if(!shipment.success)refusal("HISTORICAL_SHIPSTATION_PROVIDER_PACKAGE_PRESENT_OR_UNPROVEN");
    const proof=reviewedShipStationClosedOrderSchema.safeParse({provider:"shipstation",orderId:id,orderKey:order.data.orderKey,orderNumber:order.data.orderNumber,
      status:order.data.orderStatus,modifiedAt:order.data.modifyDate,shipmentCount:0,
      items:order.data.items.map(i=>({sourceId:Number(i.lineItemKey.substring("wms-item-".length)),sku:i.sku,quantity:i.quantity})).sort((a,b)=>a.sourceId-b.sourceId)});
    if(!proof.success)refusal("HISTORICAL_SHIPSTATION_PROVIDER_ORDER_UNPROVEN");
    return proof.data;
  };
}
