import { describe, expect, it, vi } from "vitest";
import { createReviewedShipStationClosedOrderReader } from "../../infrastructure/reviewed-shipstation-closed-order.client";
const id=998;
const order={orderId:id,orderKey:"echelon-wms-shp-90",orderNumber:"#fixture",orderStatus:"shipped",
  modifyDate:"2026-12-01T01:00:00Z",items:[{lineItemKey:"wms-item-101",sku:"FIXTURE",quantity:5}],customerEmail:"omit@example.invalid"};
const noShipments={shipments:[],total:0,pages:0};
function setup(a:unknown=order,b:unknown=noShipments){const fetchImpl=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(a)).mockResolvedValueOnce(Response.json(b));
  const read=createReviewedShipStationClosedOrderReader({key:"test",secret:"test",fetchImpl});return{read,fetchImpl};}
describe("direct provider closed-order observation",()=>{
  it("reads only exact GET and returns no customer or physical custody data",async()=>{
    const {read,fetchImpl}=setup();const evidence=await read(id);
    expect(evidence).toEqual({provider:"shipstation",orderId:id,orderKey:order.orderKey,orderNumber:order.orderNumber,status:"shipped",
      modifiedAt:order.modifyDate,shipmentCount:0,items:[{sourceId:101,sku:"FIXTURE",quantity:5}]});
    expect(fetchImpl.mock.calls.map(c=>[c[0],c[1]?.method])).toEqual([
      ["https://ssapi.shipstation.com/orders/998","GET"],
      ["https://ssapi.shipstation.com/shipments?orderId=998&includeShipmentItems=true&page=1&pageSize=100","GET"]]);
  });
  it.each(["awaiting_shipment","on_hold","awaiting_payment","pending_fulfillment","cancelled"])("rejects %s",async status=>{
    const {read,fetchImpl}=setup({...order,orderStatus:status});await expect(read(id)).rejects.toMatchObject({code:"HISTORICAL_SHIPSTATION_PROVIDER_ORDER_UNPROVEN"});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it.each([{...order,orderId:999},{...order,items:[{...order.items[0],lineItemKey:"unmapped"}]},
    {...order,items:[{...order.items[0],quantity:0}]},{...order,items:[...order.items,...order.items]}])("rejects invalid or duplicate exact identity",async a=>{
    await expect(setup(a).read(id)).rejects.toMatchObject({code:"HISTORICAL_SHIPSTATION_PROVIDER_ORDER_UNPROVEN"});
  });
  it.each([{shipments:[{shipmentId:77}],total:1,pages:1},{shipments:[],total:1,pages:1},
    {shipments:[],total:0,pages:2},{shipments:[],pages:0}])("refuses physical or incomplete shipment search",async b=>{
    await expect(setup(order,b).read(id)).rejects.toMatchObject({code:"HISTORICAL_SHIPSTATION_PROVIDER_PACKAGE_PRESENT_OR_UNPROVEN"});
  });
  it("does not retry a missing or rate-limited provider read",async()=>{
    for(const status of [404,429,500]){
      const fetchImpl=vi.fn<typeof fetch>().mockResolvedValue(new Response("not for logs",{status}));
      await expect(createReviewedShipStationClosedOrderReader({key:"test",secret:"test",fetchImpl})(id)).rejects.toMatchObject({code:"HISTORICAL_SHIPSTATION_PROVIDER_HTTP_"+status});
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });
});
