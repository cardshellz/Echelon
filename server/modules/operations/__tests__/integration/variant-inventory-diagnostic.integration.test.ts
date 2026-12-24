import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import type {Pool} from "pg";
import {createInventoryCutoverTestDatabase,type InventoryCutoverTestDatabase} from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import {readVariantInventoryDiagnostic} from "../../application/variant-inventory-diagnostic.service";

const url=process.env.ECHELON_TEST_DATABASE_URL;
const disposable=process.env.ECHELON_TEST_DATABASE_DISPOSABLE==="true";
const suite=url&&disposable?describe:describe.skip;
const ddl=`
CREATE SCHEMA warehouse; CREATE SCHEMA inventory;
CREATE TABLE warehouse.warehouse_locations(id integer PRIMARY KEY,warehouse_id integer,location_type text,is_pickable integer,cycle_count_freeze_id integer,code text);
CREATE TABLE inventory.inventory_levels(id integer PRIMARY KEY,warehouse_location_id integer,product_variant_id integer,variant_qty integer,reserved_qty integer,picked_qty integer,packed_qty integer,backorder_qty integer);
CREATE TABLE inventory.inventory_lots(id integer PRIMARY KEY,warehouse_location_id integer,product_variant_id integer,status text,qty_on_hand integer,qty_reserved integer,qty_picked integer,qty_packed integer,cost_provisional integer,cost_precision_version integer,total_unit_cost_mills bigint,lot_number text);
CREATE TABLE inventory.inventory_transactions(id integer PRIMARY KEY,product_variant_id integer,transaction_type text,from_location_id integer,to_location_id integer,inventory_lot_id integer,variant_qty_delta integer,reserved_qty_delta integer,voided_at timestamp,created_at timestamp,notes text,total_cost_mills bigint);
CREATE TABLE inventory.availability_runtime_authority(singleton_key boolean,authority text,revision bigint,activation_run_id bigint,changed_by text,change_reason text);
CREATE TABLE inventory.availability_claims(id bigint PRIMARY KEY,status text,order_id int,request_payload jsonb);
CREATE TABLE inventory.availability_claim_resources(id bigint PRIMARY KEY,claim_id bigint,inventory_level_id int,warehouse_location_id int,warehouse_id int,source_variant_id int,claimed_qty bigint,released_qty bigint,consumed_qty bigint);
CREATE TABLE inventory.availability_claim_lot_allocations(id bigint PRIMARY KEY,claim_resource_id bigint,inventory_lot_id int,claimed_qty bigint,released_qty bigint,consumed_qty bigint,unit_cost_mills bigint);
INSERT INTO warehouse.warehouse_locations VALUES(1,10,'pick',1,9,'private location'),(2,10,'reserve',0,NULL,'private reserve'),(3,11,'pick',1,NULL,'other warehouse');
INSERT INTO inventory.inventory_levels VALUES(100,1,50,20,3,2,1,0),(101,2,50,40,4,0,0,0),(102,3,50,333,0,0,0,0),(103,1,51,444,0,0,0,0);
INSERT INTO inventory.inventory_lots VALUES(200,1,50,'active',20,3,2,1,1,1,912345,'private lot'),(201,2,50,'active',40,4,0,0,0,1,987654,'private lot'),(202,3,50,'active',333,0,0,0,0,1,123456,'private lot'),(203,1,51,'active',444,0,0,0,0,1,123456,'private lot'),(204,1,50,'depleted',0,0,0,0,0,1,123456,'private lot');
INSERT INTO inventory.inventory_transactions VALUES(300,50,'pick',1,NULL,200,-2,-2,NULL,now(),'private note',123456),(301,50,'receipt',NULL,2,201,40,NULL,NULL,now(),'private note',123456),
 (302,50,'receipt',NULL,3,202,333,NULL,NULL,now(),'elsewhere private note',123456),(303,51,'receipt',NULL,1,203,444,NULL,NULL,now(),'elsewhere private note',123456),
 (304,50,'adjustment',2,NULL,201,-1,NULL,now(),now(),'private note',123456);
INSERT INTO inventory.availability_runtime_authority VALUES(true,'canonical',9007199254740993,9007199254740994,'private actor','private reason');
INSERT INTO inventory.availability_claims VALUES(9007199254741001,'active',929292,'{"private":"customer payload"}'),(9007199254741002,'released',929293,'{"private":"customer payload"}');
INSERT INTO inventory.availability_claim_resources VALUES
 (9007199254741010,9007199254741001,100,1,10,50,8,2,3),
 (9007199254741011,9007199254741001,101,2,10,50,4,0,0),
 (9007199254741012,9007199254741002,100,1,10,50,2,2,0),
 (9007199254741013,9007199254741001,102,3,11,50,333,0,0),
 (9007199254741014,9007199254741001,103,1,10,51,444,0,0);
INSERT INTO inventory.availability_claim_lot_allocations VALUES(9007199254741020,9007199254741010,200,8,2,3,987654),
 (9007199254741021,9007199254741011,201,4,0,0,987654),
 (9007199254741022,9007199254741013,202,333,0,0,987654);
`;

suite.sequential("exact variant and warehouse evidence",()=>{
 let database:InventoryCutoverTestDatabase;
 beforeAll(async()=>{database=await createInventoryCutoverTestDatabase(url,disposable,ddl);});
 afterAll(async()=>await database?.close());
 it("keeps custody, lot, claim, authority and movement evidence separate with exact durable IDs",async()=>{
   const e=await readVariantInventoryDiagnostic(database.pool,50,10);
   expect(e).toMatchObject({variantId:50,warehouseId:10,authority:{authority:"canonical",liveAllocator:"inventory_exposure",revision:"9007199254740993",activationRunId:"9007199254740994"},
     levels:[{levelId:100,onHand:20,reserved:3,picked:2,packed:1,countFrozen:true},{levelId:101,onHand:40,reserved:4,pickable:false}],
     lots:[{lotId:200,costProvisional:true,costPrecisionVersion:1},{lotId:201,costProvisional:false}],
     outstandingClaimResources:[{resourceId:"9007199254741010",claimed:"8",released:"2",consumed:"3",remaining:"3"},{resourceId:"9007199254741011",remaining:"4"}],
     lotAllocations:[{allocationId:"9007199254741020",remaining:"3",lotId:200},{allocationId:"9007199254741021",remaining:"4",lotId:201}],
     recentMovements:[{transactionId:304,voided:true},{transactionId:301,reservedDelta:null},{transactionId:300,variantDelta:-2,reservedDelta:-2}],
     coverage:{levels:"bounded_snapshot",lots:"bounded_snapshot",outstandingClaimResources:"bounded_snapshot",lotAllocations:"bounded_snapshot",currentATP:"not_covered",valuationAmounts:"not_covered",immutableQuantityJournal:"not_covered"}});
   expect(JSON.stringify(e)).not.toMatch(/private|912345|987654|123456|929292|929293/);
 });
 it("reports observed empty arrays, not a claim that catalog identity or ATP was verified",async()=>{
   const e=await readVariantInventoryDiagnostic(database.pool,999,10);
   expect(e).toMatchObject({levels:[],lots:[],outstandingClaimResources:[],lotAllocations:[],recentMovements:[],
     coverage:{catalogIdentity:"not_covered",currentATP:"not_covered"}});
 });
 it("preserves the same authority revision and quantities when a concurrent owner commits mid-read",async()=>{
   const client=await database.pool.connect();
   const realQuery=client.query.bind(client);
   let changed=false;
   const spy=vi.spyOn(client,"query").mockImplementation((async (...args:any[])=>{
     if(typeof args[0]==="string"&&args[0].includes("availability_runtime_authority")&&!changed){
       changed=true;
       await database.pool.query("BEGIN; UPDATE inventory.availability_runtime_authority SET revision=9007199254740995; UPDATE inventory.inventory_levels SET variant_qty=21 WHERE id=100; COMMIT");
     }
     return (realQuery as any)(...args);
   }) as any);
   try{
     const e=await readVariantInventoryDiagnostic({connect:async()=>client} as unknown as Pick<Pool,"connect">,50,10);
     expect(changed).toBe(true);
     expect(e.authority.revision).toBe("9007199254740993");
     expect(e.levels[0].onHand).toBe(20);
     spy.mockRestore();
     const current=await readVariantInventoryDiagnostic(database.pool,50,10);
     expect(current.authority.revision).toBe("9007199254740995");
     expect(current.levels[0].onHand).toBe(21);
   }finally{spy.mockRestore();await database.pool.query("UPDATE inventory.availability_runtime_authority SET revision=9007199254740993; UPDATE inventory.inventory_levels SET variant_qty=20 WHERE id=100");}
 });
 it("makes truncation explicit and never treats the latest 50 movements as a full ledger",async()=>{
   await database.pool.query(`
     INSERT INTO warehouse.warehouse_locations SELECT i,10,'reserve',0,NULL,'private' FROM generate_series(600,700) i;
     INSERT INTO inventory.inventory_levels SELECT i,i,52,1,0,0,0,0 FROM generate_series(600,700) i;
     INSERT INTO inventory.inventory_lots SELECT i,i,52,'active',1,0,0,0,0,1,123456,'private' FROM generate_series(600,700) i;
     INSERT INTO inventory.availability_claim_resources SELECT i,9007199254741001,i,i,10,52,1,0,0 FROM generate_series(600,700) i;
     INSERT INTO inventory.availability_claim_lot_allocations SELECT i,i,i,1,0,0,123456 FROM generate_series(600,700) i;
     INSERT INTO inventory.inventory_transactions SELECT i,52,'receipt',NULL,600,600,1,NULL,NULL,now(),'private',123456 FROM generate_series(600,700) i`);
   const e=await readVariantInventoryDiagnostic(database.pool,52,10);
   expect(e.coverage).toMatchObject({levels:"partial",lots:"partial",outstandingClaimResources:"partial",lotAllocations:"partial",recentMovements:"latest_50_only"});
   expect([e.levels.length,e.lots.length,e.outstandingClaimResources.length,e.lotAllocations.length,e.recentMovements.length]).toEqual([100,100,100,100,50]);
   expect(e.recentMovements[0].transactionId).toBe(700);
 });
 it("refuses invalid lineage rather than defaulting to legacy authority",async()=>{
   await database.pool.query("UPDATE inventory.availability_runtime_authority SET activation_run_id=NULL");
   try{await expect(readVariantInventoryDiagnostic(database.pool,50,10)).rejects.toThrow();}
   finally{await database.pool.query("UPDATE inventory.availability_runtime_authority SET activation_run_id=9007199254740994");}
 });
});
