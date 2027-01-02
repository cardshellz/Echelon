import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createReviewedShipStationConfirmedSourceReader } from "../../infrastructure/reviewed-shipstation-confirmed-source.client";

const line={lineItemKey:"wms-item-101",sku:"SKU",quantity:5};
const order={orderId:998,orderKey:"echelon-wms-shp-90",orderNumber:"#fixture",orderStatus:"shipped",modifyDate:"2026-12-01T12:00:00Z",items:[line],shipTo:{name:"private"}};
const other={...order,orderId:999,orderKey:"other",items:[{lineItemKey:"wms-item-102",sku:"SKU2",quantity:1}]};
const shipment={shipmentId:12345,orderId:998,voided:false,trackingNumber:"TRACK1",shipmentItems:[line]};
const scope={orderId:998,orderNumber:"#fixture",shipmentId:12345,sourceId:101,sku:"SKU",quantity:5,trackingHash:createHash("sha256").update("TRACK1").digest("hex")};
function reader(responses:unknown[]){
  const fetchImpl=vi.fn(async()=>new Response(JSON.stringify(responses.shift()),{status:200}));
  return {fetchImpl,run:createReviewedShipStationConfirmedSourceReader({key:"test",secret:"test",fetchImpl})};
}
const listing={orders:[other,order],total:2,pages:1};
const packages={shipments:[shipment],total:1,pages:1};
describe("reviewed confirmed ShipStation source reader",()=>{
  it("proves exact closed order and nonvoid source shipment, preserving no personal payload",async()=>{
    const r=reader([order,listing,packages]);
    const p=await r.run(scope);
    expect(p).toMatchObject({provider:"shipstation",sourceId:101,shipmentId:12345,trackingHash:scope.trackingHash,
      order:{orderId:998,status:"shipped"},closedOrders:[{orderId:998,status:"shipped"},{orderId:999,status:"shipped"}],
      items:[{sourceId:101,sku:"SKU",quantity:5}]});
    expect(JSON.stringify(p)).not.toMatch(/TRACK1|private|shipTo/);
    expect(r.fetchImpl).toHaveBeenCalledTimes(3);
    for(const [,opts] of r.fetchImpl.mock.calls as unknown as [string,RequestInit][])expect(opts.method).toBe("GET");
  });
  it.each([
    ["open sibling",order,{...listing,orders:[order,{...other,orderStatus:"awaiting_shipment"}]},packages],
    ["partial order listing",order,{...listing,total:3},packages],
    ["wrong order modified revision",order,{...listing,orders:[{...order,modifyDate:"changed"},other]},packages],
    ["wrong exact order", {...order,orderId:999},listing,packages],
    ["void label",order,listing,{...packages,shipments:[{...shipment,voided:true}]}],
    ["wrong tracking",order,listing,{...packages,shipments:[{...shipment,trackingNumber:"OTHER"}]}],
    ["wrong source quantity",order,listing,{...packages,shipments:[{...shipment,shipmentItems:[{...line,quantity:1}]}]}],
    ["ambiguous extra package",order,listing,{...packages,shipments:[shipment,{...shipment,shipmentId:12346}],total:2}],
  ])("refuses %s",async(_name,a,b,c)=>{
    const r=reader([a,b,c]);
    await expect(r.run(scope)).rejects.toMatchObject({code:expect.stringMatching(/^HISTORICAL_CONFIRMED_PROVIDER_/)});
  });
});
