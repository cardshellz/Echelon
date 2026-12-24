import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {drizzle,type NodePgDatabase} from "drizzle-orm/node-postgres";
import {createInventoryCutoverTestDatabase,type InventoryCutoverTestDatabase} from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import {ensurePackPlan,type PackPlanDeps} from "../../application/wms-pack-plan.service";
import type {CartonizeBox,CartonizeItem} from "../../domain/cartonize";
let actualDb:NodePgDatabase;
vi.mock("../../../../db",()=>({db:{select:(...args:any[]) => (actualDb.select as any)(...args),transaction:(...args:any[]) => (actualDb.transaction as any)(...args)},pool:{}}));
const url=process.env.ECHELON_TEST_DATABASE_URL;
const disposable=process.env.ECHELON_TEST_DATABASE_DISPOSABLE==="true";
const suite=url&&disposable?describe:describe.skip;
const ddl=`
CREATE SCHEMA channels; CREATE SCHEMA wms; CREATE SCHEMA shipping;
CREATE TABLE channels.channels(id int primary key,name text,type text,provider text,shipping_config jsonb);
CREATE TABLE wms.orders(id int PRIMARY KEY,warehouse_id int,channel_id int,source text,warehouse_status text,on_hold int NOT NULL DEFAULT 0,order_edit_operation_id uuid);
CREATE TABLE wms.order_items(id int PRIMARY KEY,order_id int NOT NULL REFERENCES wms.orders(id),sku text,quantity int,fulfilled_quantity int,requires_shipping int,on_hold boolean);
CREATE TABLE shipping.pack_plans(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,wms_order_id int REFERENCES wms.orders(id),shipment_request_id bigint,status text,engine_version text,input_hash text,warnings jsonb,packaging_snapshot jsonb,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now());
CREATE UNIQUE INDEX shipping_pack_plans_active_request_idx ON shipping.pack_plans(shipment_request_id) WHERE status='active' AND shipment_request_id IS NOT NULL;
CREATE TABLE shipping.pack_plan_parcels(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,pack_plan_id bigint REFERENCES shipping.pack_plans(id),parcel_sequence int,box_id int,sioc_product_variant_id int,est_weight_grams int,billable_weight_grams int,length_mm numeric,width_mm numeric,height_mm numeric,placements jsonb,actual_box_id int,actual_weight_grams int,packed_at timestamptz,packed_by text,created_at timestamptz DEFAULT now(),UNIQUE(pack_plan_id,parcel_sequence));
CREATE TABLE shipping.pack_plan_parcel_items(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,parcel_id bigint REFERENCES shipping.pack_plan_parcels(id),product_variant_id int,quantity int CHECK(quantity>0),is_rider boolean,created_at timestamptz DEFAULT now(),UNIQUE(parcel_id,product_variant_id));
INSERT INTO channels.channels VALUES(4,'fixture','internal','shopify',NULL);
INSERT INTO wms.orders VALUES(10,1,4,'shopify','ready_to_ship',0,NULL);
INSERT INTO wms.order_items VALUES(20,10,'SKU',1,0,1,false);
`;
const item:CartonizeItem={productVariantId:101,sku:"SKU",quantity:0,weightGrams:100,lengthMm:100,widthMm:60,heightMm:20,shippingGroupCode:"protection",shipsInOwnContainer:false,riderEligible:false,riderVoidCm3:null,riderVoidMaxWeightGrams:null,riderVoidMaxItems:null};
const box:CartonizeBox={id:1,code:"BOX",kind:"box",lengthMm:200,widthMm:150,heightMm:100,outerLengthMm:210,outerWidthMm:160,outerHeightMm:110,tareWeightGrams:50,maxWeightGrams:10000,costCents:50,fillFactorBps:10000,isActive:true};
const deps:Partial<PackPlanDeps>={resolveVariantIdsBySku:async()=>new Map([["SKU",101]]),loadPackingInputs:async()=>new Map([[101,item]]),loadActiveBoxes:async()=>[box]};
function gate(){let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});return {wait,release};}
suite.sequential("pack plan owner and current WMS projection",()=>{
 let fixture:InventoryCutoverTestDatabase;
 beforeEach(async()=>{fixture=await createInventoryCutoverTestDatabase(url,disposable,ddl);actualDb=drizzle(fixture.pool);});
 afterEach(async()=>await fixture?.close());
 const active=async()=> (await fixture.pool.query(`SELECT p.id::int,p.status,sum(i.quantity)::int AS qty FROM shipping.pack_plans p
   JOIN shipping.pack_plan_parcels x ON x.pack_plan_id=p.id JOIN shipping.pack_plan_parcel_items i ON i.parcel_id=x.id
   WHERE p.status='active' GROUP BY p.id,p.status ORDER BY p.id`)).rows;
 it("does not allow an old prepared plan to supersede a newer order quantity",async()=>{
   const entered=gate(),finish=gate();
   const old=ensurePackPlan({wmsOrderId:10},{...deps,loadActiveBoxes:async()=>{entered.release();await finish.wait;return [box];}});
   await entered.wait;
   try{
     await fixture.pool.query("UPDATE wms.order_items SET quantity=3 WHERE id=20");
     const current=await ensurePackPlan({wmsOrderId:10},deps);
     expect(current).not.toBeNull();
     expect(await active()).toEqual([{id:current!.plan.id,status:"active",qty:3}]);
     finish.release();
     expect(await old).toBeNull();
     expect(await active()).toEqual([{id:current!.plan.id,status:"active",qty:3}]);
   }finally{finish.release();await old;}
 });
 it.each(["hold","edit","cancelled"])("refuses a plan prepared before a %s is acquired",async(kind)=>{
   const entered=gate(),finish=gate();
   const pending=ensurePackPlan({wmsOrderId:10},{...deps,loadActiveBoxes:async()=>{entered.release();await finish.wait;return [box];}});
   await entered.wait;
   try{
     if(kind==="hold")await fixture.pool.query("UPDATE wms.orders SET on_hold=1 WHERE id=10");
     else if(kind==="edit") await fixture.pool.query("UPDATE wms.orders SET order_edit_operation_id='00000000-0000-4000-8000-000000000001' WHERE id=10");
     else await fixture.pool.query("UPDATE wms.orders SET warehouse_status='cancelled' WHERE id=10");
     finish.release();
     expect(await pending).toBeNull();
     expect(await active()).toEqual([]);
   }finally{finish.release();await pending;}
 });
 it("waits for a competing WMS order edit to commit and rejects the old snapshot",async()=>{
   const entered=gate(),finish=gate(),writer=await fixture.pool.connect();
   const pending=ensurePackPlan({wmsOrderId:10},{...deps,loadActiveBoxes:async()=>{entered.release();await finish.wait;return [box];}});
   await entered.wait;
   try{
     await writer.query("BEGIN");
     const pid=(await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
     await writer.query("SELECT id FROM wms.orders WHERE id=10 FOR UPDATE");
     await writer.query("UPDATE wms.order_items SET quantity=7 WHERE id=20");
     finish.release();
     await vi.waitFor(async()=>expect((await fixture.pool.query("SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))",[pid])).rowCount).toBeGreaterThan(0),{timeout:1500});
     await writer.query("COMMIT");
     expect(await pending).toBeNull();
     expect(await active()).toEqual([]);
   }finally{await writer.query("ROLLBACK").catch(()=>{});writer.release();finish.release();await pending;}
 });
 it("concurrent identical plans converge on one active owner and one parcel set",async()=>{
   const first=gate(),second=gate(),finish=gate();
   const a=ensurePackPlan({wmsOrderId:10},{...deps,loadActiveBoxes:async()=>{first.release();await finish.wait;return [box];}});
   const b=ensurePackPlan({wmsOrderId:10},{...deps,loadActiveBoxes:async()=>{second.release();await finish.wait;return [box];}});
   await Promise.all([first.wait,second.wait]);finish.release();
   const [one,two]=await Promise.all([a,b]);
   expect(one?.plan.id).toBe(two?.plan.id);
   expect(one).not.toBeNull();
   expect(await active()).toEqual([{id:one!.plan.id,status:"active",qty:1}]);
   expect((await fixture.pool.query("SELECT count(*)::int AS count FROM shipping.pack_plans")).rows[0].count).toBe(1);
 });
 it("does not silently select or supersede historical conflicting active plans",async()=>{
   const first=await ensurePackPlan({wmsOrderId:10},deps);
   expect(first).not.toBeNull();
   await fixture.pool.query(`INSERT INTO shipping.pack_plans(wms_order_id,status,engine_version,input_hash)
     VALUES(10,'active','older','ambiguous')`);
   expect(await ensurePackPlan({wmsOrderId:10},deps)).toBeNull();
   expect((await fixture.pool.query("SELECT count(*)::int AS count FROM shipping.pack_plans WHERE wms_order_id=10 AND status='active'")).rows[0].count).toBe(2);
 });
 it("uses measured outer dimensions in the pack-plan hash and stored calibration data",async()=>{
   const first=await ensurePackPlan({wmsOrderId:10},deps);
   const second=await ensurePackPlan({wmsOrderId:10},{...deps,loadActiveBoxes:async()=>[{...box,outerLengthMm:220}]});
   expect(first).not.toBeNull();expect(second).not.toBeNull();
   expect(second!.plan.id).not.toBe(first!.plan.id);
   expect(second!.parcels[0].lengthMm).toBe(220);
   const observed=await fixture.pool.query("SELECT length_mm FROM shipping.pack_plan_parcels WHERE pack_plan_id=$1",[second!.plan.id]);
   expect(Number(observed.rows[0].length_mm)).toBe(220);
 });
});
