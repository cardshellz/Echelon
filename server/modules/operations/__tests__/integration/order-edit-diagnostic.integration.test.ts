import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import type {Pool} from "pg";
import {createInventoryCutoverTestDatabase,type InventoryCutoverTestDatabase} from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import {readOrderEditDiagnostic} from "../../application/order-edit-diagnostic.service";

const url=process.env.ECHELON_TEST_DATABASE_URL,disposable=process.env.ECHELON_TEST_DATABASE_DISPOSABLE==="true";
const suite=url&&disposable?describe:describe.skip;
const A="00000000-0000-4000-8000-000000000101",B="00000000-0000-4000-8000-000000000102",C="00000000-0000-4000-8000-000000000103",D="00000000-0000-4000-8000-000000000104";
const ddl=`CREATE SCHEMA oms; CREATE SCHEMA wms;
CREATE TABLE oms.order_edit_operations(id uuid PRIMARY KEY,oms_order_id bigint NOT NULL,status text,version integer,document jsonb,created_at timestamptz,updated_at timestamptz);
CREATE TABLE oms.order_edit_paid_projections(oms_order_id bigint PRIMARY KEY,operation_id uuid,snapshot jsonb);
CREATE TABLE oms.order_edit_provider_holds(operation_id uuid,shipment_id integer,provider_order_id bigint,was_held boolean,released_at timestamptz,PRIMARY KEY(operation_id,shipment_id));
CREATE TABLE wms.orders(id integer PRIMARY KEY,warehouse_id integer,warehouse_status text,on_hold integer,order_edit_operation_id uuid,order_number text);
CREATE INDEX orders_active_order_edit ON wms.orders(order_edit_operation_id) WHERE order_edit_operation_id IS NOT NULL;
INSERT INTO oms.order_edit_operations VALUES('${A}',9007199254740993,'review_required',7,
 '{"status":"review_required","commitStartedAt":"2026-12-22T00:00:00Z","refundIntent":{"private":"refund-secret"},"lastSnapshot":{"customer":"private-customer"},"error":{"code":"ORDER_EDIT_SHIPMENT_NOT_EDITABLE","message":"private-error"}}',now(),now()),
 ('${B}',9007199254740994,'completed',8,'{"status":"completed","error":null}',now(),now()),('${C}',9007199254740993,'recovered',2,'{"status":"recovered","error":null}',now(),now());
INSERT INTO oms.order_edit_paid_projections VALUES(9007199254740993,'${A}','{"private":"payment-secret"}'),(9007199254740994,'${A}','{"private":"other-payment-secret"}');
INSERT INTO oms.order_edit_provider_holds VALUES('${A}',31,987654321,true,NULL),('${A}',32,987654322,false,'2026-12-22T00:00:00Z'),('${B}',33,987654333,true,NULL);
INSERT INTO wms.orders VALUES(11,1,'ready',0,'${A}','private-number'),(12,2,'on_hold',1,'${A}','private-number'),(13,2,'ready',1,'${B}','private-number'),(14,1,'ready',0,NULL,'private-number');`;

suite.sequential("exact order-edit diagnostic evidence",()=>{
 let database:InventoryCutoverTestDatabase;
 beforeAll(async()=>{database=await createInventoryCutoverTestDatabase(url,disposable,ddl);});
 afterAll(async()=>await database?.close());
 it("separates stored edit status, current WMS lock ownership and recorded provider hold receipts",async()=>{
   const e=await readOrderEditDiagnostic(database.pool,A);
   expect(e).toMatchObject({operation:{operationId:A,omsOrderId:"9007199254740993",status:"review_required",version:7,documentStatusMatches:true,commitIntentRecorded:true,refundIntentRecorded:true,providerSnapshotRecorded:true,errorCode:"ORDER_EDIT_SHIPMENT_NOT_EDITABLE",paidProjection:"same_operation"},
     currentWarehouseLocks:[{wmsOrderId:11,warehouseId:1,status:"ready",manualHold:false},{wmsOrderId:12,warehouseId:2,status:"on_hold",manualHold:true}],
     providerHoldReceipts:[{shipmentId:31,wasHeldBeforeEdit:true,releasedAt:null},{shipmentId:32,wasHeldBeforeEdit:false,releasedAt:"2026-12-22T00:00:00.000Z"}],
     coverage:{currentWarehouseLocks:"bounded_snapshot",providerHoldReceipts:"bounded_snapshot",eventHistory:"not_covered",externalProviderAcceptance:"not_covered",financialSettlement:"not_covered"}});
   expect(JSON.stringify(e)).not.toMatch(/private|secret|987654321|987654322|987654333|9007199254740994/);
 });
 it("does not infer absence or ownership from a different edit of the same source",async()=>{
   const b=await readOrderEditDiagnostic(database.pool,B);
   expect(b).toMatchObject({operation:{status:"completed",paidProjection:"other_operation",errorCode:null},currentWarehouseLocks:[{wmsOrderId:13}],providerHoldReceipts:[{shipmentId:33}]});
   expect(JSON.stringify(b)).not.toContain(A);
   expect(await readOrderEditDiagnostic(database.pool,C)).toMatchObject({operation:{operationId:C,status:"recovered",paidProjection:"other_operation"},currentWarehouseLocks:[],providerHoldReceipts:[]});
   expect(await readOrderEditDiagnostic(database.pool,D)).toBeNull();
 });
 it("classifies unknown errors and inconsistent status without exporting the raw persisted string",async()=>{
   await database.pool.query(`UPDATE oms.order_edit_operations SET document='{"status":"completed","error":{"code":"private-error-code","message":"private-message"}}' WHERE id=$1`,[B]);
   try{const b=await readOrderEditDiagnostic(database.pool,B);expect(b).toMatchObject({operation:{status:"completed",documentStatusMatches:true,errorCode:"unclassified"}});expect(JSON.stringify(b)).not.toMatch(/private-error-code|private-message/);
     await database.pool.query(`UPDATE oms.order_edit_operations SET document=jsonb_set(document,'{status}','"review_required"') WHERE id=$1`,[B]);
     expect(await readOrderEditDiagnostic(database.pool,B)).toMatchObject({operation:{status:"completed",documentStatusMatches:false}});
   }finally{await database.pool.query(`UPDATE oms.order_edit_operations SET document='{"status":"completed","error":null}' WHERE id=$1`,[B]);}
 });
 it("keeps edit status and lock ownership in the same read-only snapshot across a concurrent commit",async()=>{
   const client=await database.pool.connect(),query=client.query.bind(client);let changed=false;
   const spy=vi.spyOn(client,"query").mockImplementation((async (...args:any[])=>{
     if(typeof args[0]==="string"&&args[0].includes("FROM wms.orders")&&!changed){
       changed=true;expect((await query("SHOW transaction_read_only")).rows[0].transaction_read_only).toBe("on");
       await database.pool.query(`BEGIN;UPDATE oms.order_edit_operations SET status='completed',version=8 WHERE id='${A}';UPDATE wms.orders SET order_edit_operation_id=NULL WHERE id=11;COMMIT`);
     }
     return (query as any)(...args);
   }) as any);
   try{const e=await readOrderEditDiagnostic({connect:async()=>client} as unknown as Pick<Pool,"connect">,A);
     expect(changed).toBe(true);expect(e).toMatchObject({operation:{status:"review_required",version:7},currentWarehouseLocks:[{wmsOrderId:11},{wmsOrderId:12}]});
     spy.mockRestore();expect(await readOrderEditDiagnostic(database.pool,A)).toMatchObject({operation:{status:"completed",version:8},currentWarehouseLocks:[{wmsOrderId:12}]});
   }finally{spy.mockRestore();await database.pool.query(`UPDATE oms.order_edit_operations SET status='review_required',version=7 WHERE id='${A}';UPDATE wms.orders SET order_edit_operation_id='${A}' WHERE id=11`);}
 });
 it("bounds lock and hold evidence, while marking partial coverage explicitly",async()=>{
   await database.pool.query(`INSERT INTO wms.orders SELECT n,1,'ready',0,'${A}'::uuid,'private' FROM generate_series(100,155)n;
     INSERT INTO oms.order_edit_provider_holds SELECT '${A}'::uuid,n,987654321,false,NULL FROM generate_series(100,155)n`);
   try{const e=await readOrderEditDiagnostic(database.pool,A);expect(e?.currentWarehouseLocks).toHaveLength(50);expect(e?.providerHoldReceipts).toHaveLength(50);expect(e?.coverage).toMatchObject({currentWarehouseLocks:"partial",providerHoldReceipts:"partial"});}
   finally{await database.pool.query("DELETE FROM wms.orders WHERE id>=100;DELETE FROM oms.order_edit_provider_holds WHERE shipment_id>=100");}
 });
});
