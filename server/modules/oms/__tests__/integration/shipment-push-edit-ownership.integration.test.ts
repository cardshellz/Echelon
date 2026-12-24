import { drizzle } from "drizzle-orm/node-postgres";
import { describe,expect,it,vi } from "vitest";
import { createInventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import { dispatchShipStationShipmentPushRetry } from "../../application/webhook-retry.worker";
import { ShipmentPushGuardError } from "../../../orders/application/shipment-push-payload";
vi.mock("../../../../db",()=>({db:{},pool:{}}));
const url=process.env.ECHELON_TEST_DATABASE_URL;
const disposable=process.env.ECHELON_TEST_DATABASE_DISPOSABLE==="true";
const suite=url&&disposable?describe:describe.skip;
const OP="00000000-0000-4000-8000-000000000001";
// Current projection columns only; the actual WMS assembler, OMS retry worker,
// review writer and transaction execute against this isolated PostgreSQL DB.
const fixture=`CREATE SCHEMA wms; CREATE SCHEMA oms;
CREATE TABLE wms.orders(id int PRIMARY KEY,order_number text,channel_id int,warehouse_id int,oms_fulfillment_order_id text,
 warehouse_status text,financial_status text,cancelled_at timestamptz,order_edit_operation_id uuid,on_hold int,sort_rank text,
 external_order_id text,customer_name text,customer_email text,shipping_name text,shipping_company text,shipping_address text,
 shipping_address2 text,shipping_city text,shipping_state text,shipping_postal_code text,shipping_country text,
 amount_paid_cents bigint,tax_cents bigint,shipping_cents bigint,discount_cents bigint,total_cents bigint,currency text,order_placed_at timestamptz);
CREATE TABLE wms.outbound_shipments(id int PRIMARY KEY,order_id int,status text,held boolean,requires_review boolean,review_reason text,
 shipping_engine text,engine_order_ref text,engine_shipment_ref text,shipstation_order_id int,shipstation_order_key text,shipment_purpose text,updated_at timestamptz);
CREATE TABLE wms.order_items(id int PRIMARY KEY,order_id int,sku text,name text,quantity int,requires_shipping int,paid_price_cents bigint,unit_price_cents bigint,total_price_cents bigint);
CREATE TABLE wms.outbound_shipment_items(id int PRIMARY KEY,shipment_id int,order_item_id int,replacement_for_order_item_id int,qty int,commercial_requested_qty int);
CREATE TABLE oms.webhook_retry_queue(id int PRIMARY KEY,provider text,topic text,payload jsonb,attempts int,status text,last_error text,next_retry_at timestamptz,updated_at timestamptz,source_inbox_id int);
INSERT INTO wms.orders(id,order_number,channel_id,warehouse_id,warehouse_status,financial_status,order_edit_operation_id,on_hold,
 amount_paid_cents,tax_cents,shipping_cents,discount_cents,total_cents,currency) VALUES(10,'#fixture',4,1,'ready','paid',NULL,0,100,0,0,0,100,'USD');
INSERT INTO wms.outbound_shipments(id,order_id,status,held,requires_review,shipment_purpose) VALUES(51,10,'queued',false,false,'customer_fulfillment');
INSERT INTO wms.order_items VALUES(40,10,'SKU','Fixture item',1,1,100,100,100);
INSERT INTO wms.outbound_shipment_items VALUES(61,51,40,NULL,1,1);
INSERT INTO oms.webhook_retry_queue(id,provider,topic,payload,attempts,status,next_retry_at) VALUES(1,'internal','shipstation_shipment_push','{"shipmentId":51}',4,'pending',now());`;
const item={id:1,provider:"internal",topic:"shipstation_shipment_push",payload:{shipmentId:51},attempts:4};
async function setup(){
  const database=await createInventoryCutoverTestDatabase(url,disposable,fixture);
  const upsertShipment=vi.fn(async(_payload:unknown)=>({}));
  const db=Object.assign(drizzle(database.pool),{__shippingEngine:{upsertShipment}});
  const state=async()=> (await database.pool.query(`SELECT q.status AS retry_status,q.attempts,q.last_error,s.requires_review,s.review_reason,o.order_edit_operation_id
    FROM oms.webhook_retry_queue q CROSS JOIN wms.outbound_shipments s JOIN wms.orders o ON o.id=s.order_id WHERE q.id=1 AND s.id=51`)).rows[0];
  return {database,db,upsertShipment,state};
}
suite.sequential("ordinary shipment-push retry versus edit ownership",()=>{
  it.each(["held","review","terminal"])("defers the actual engine assembler when an edit also has a %s flag; pushes the revised quantity only after release",async(flag)=>{
    const f=await setup();
    try{
      await f.database.pool.query("UPDATE wms.orders SET order_edit_operation_id=$1 WHERE id=10",[OP]);
      if(flag==="held") await f.database.pool.query("UPDATE wms.outbound_shipments SET held=true WHERE id=51");
      if(flag==="review") await f.database.pool.query("UPDATE wms.outbound_shipments SET requires_review=true,review_reason='existing_manual_review' WHERE id=51");
      if(flag==="terminal") await f.database.pool.query("UPDATE wms.outbound_shipments SET status='labeled' WHERE id=51");
      const before=await f.state();
      expect(await dispatchShipStationShipmentPushRetry(f.db,item)).toBe("pending");
      expect(await f.state()).toMatchObject({retry_status:"pending",attempts:4,requires_review:before.requires_review,review_reason:before.review_reason,order_edit_operation_id:OP});
      expect(f.upsertShipment).not.toHaveBeenCalled();
      await f.database.pool.query("UPDATE wms.order_items SET quantity=3,total_price_cents=300 WHERE id=40; UPDATE wms.outbound_shipment_items SET qty=3,commercial_requested_qty=3 WHERE id=61; UPDATE wms.outbound_shipments SET held=false,requires_review=false,review_reason=NULL,status='queued' WHERE id=51; UPDATE wms.orders SET order_edit_operation_id=NULL,amount_paid_cents=300,total_cents=300 WHERE id=10");
      expect(await dispatchShipStationShipmentPushRetry(f.db,item)).toBe("success");
      expect(f.upsertShipment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({shipmentId:51,items:[expect.objectContaining({sku:"SKU",quantity:3})]}));
      expect(await f.state()).toMatchObject({retry_status:"success",requires_review:false,order_edit_operation_id:null});
    }finally{await f.database.close();}
  });
  it.each(["permanent","transient"])("does not stamp new review if edit acquires ownership while a %s push failure is being returned",async(kind)=>{
    const f=await setup();
    try{
      f.upsertShipment.mockImplementationOnce(async()=>{
        await f.database.pool.query("UPDATE wms.orders SET order_edit_operation_id=$1 WHERE id=10",[OP]);
        if(kind==="permanent") throw new ShipmentPushGuardError("SHIPMENT_HELD","Fixture held during push",{shipmentId:51,field:"shipment.held",value:true});
        throw new Error("Fixture timeout");
      });
      expect(await dispatchShipStationShipmentPushRetry(f.db,item)).toBe("pending");
      expect(await f.state()).toMatchObject({retry_status:"pending",attempts:4,requires_review:false,review_reason:null,order_edit_operation_id:OP});
      expect(f.upsertShipment).toHaveBeenCalledOnce();
    }finally{await f.database.close();}
  });
  it("waits on the WMS order owner lock and observes an edit committed while the failure is classified",async()=>{
    const f=await setup(), writer=await f.database.pool.connect();
    try{
      await writer.query("BEGIN");
      const pid=(await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await writer.query("UPDATE wms.orders SET order_edit_operation_id=$1 WHERE id=10",[OP]);
      f.upsertShipment.mockRejectedValueOnce(new ShipmentPushGuardError("SHIPMENT_HELD","Fixture concurrent held error",{shipmentId:51,field:"shipment.held",value:true}));
      const pending=dispatchShipStationShipmentPushRetry(f.db,item);
      await vi.waitFor(async()=>{
        expect((await f.database.pool.query("SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))",[pid])).rowCount).toBeGreaterThan(0);
      },{timeout:5000});
      await writer.query("COMMIT");
      expect(await pending).toBe("pending");
      expect(await f.state()).toMatchObject({retry_status:"pending",attempts:4,requires_review:false,review_reason:null,order_edit_operation_id:OP});
    }finally{await writer.query("ROLLBACK").catch(()=>{});writer.release();await f.database.close();}
  });
  it.each(["permanent","transient"])("a stale lease cannot stamp review after a %s push failure",async(kind)=>{
    const f=await setup();
    try{
      const lease=(await f.database.pool.query("SELECT next_retry_at FROM oms.webhook_retry_queue WHERE id=1")).rows[0].next_retry_at as Date;
      f.upsertShipment.mockImplementationOnce(async()=>{
        await f.database.pool.query("UPDATE oms.webhook_retry_queue SET next_retry_at=next_retry_at+interval '60 seconds' WHERE id=1");
        if(kind==="permanent") throw new ShipmentPushGuardError("SHIPMENT_HELD","Fixture stale held failure",{shipmentId:51,field:"shipment.held",value:true});
        throw new Error("Fixture stale timeout");
      });
      expect(await dispatchShipStationShipmentPushRetry(f.db,{...item,claimLeaseUntil:lease})).toBe("pending");
      expect(await f.state()).toMatchObject({retry_status:"pending",attempts:4,requires_review:false,review_reason:null,last_error:null});
      expect((await f.database.pool.query("SELECT next_retry_at FROM oms.webhook_retry_queue WHERE id=1")).rows[0].next_retry_at.getTime()).toBe(lease.getTime()+60_000);
    }finally{await f.database.close();}
  });
  it("keeps a genuine permanent held shipment guard when no edit owns the order",async()=>{
    const f=await setup();
    try{
      await f.database.pool.query("UPDATE wms.outbound_shipments SET held=true WHERE id=51");
      expect(await dispatchShipStationShipmentPushRetry(f.db,item)).toBe("dead");
      expect(await f.state()).toMatchObject({retry_status:"dead",requires_review:true,order_edit_operation_id:null});
      expect(f.upsertShipment).not.toHaveBeenCalled();
    }finally{await f.database.close();}
  });
});
