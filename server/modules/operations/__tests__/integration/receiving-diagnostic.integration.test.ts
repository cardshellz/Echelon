import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInventoryCutoverTestDatabase,type InventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import { readReceivingDiagnostic } from "../../application/receiving-diagnostic.service";

const url=process.env.ECHELON_TEST_DATABASE_URL;
const disposable=process.env.ECHELON_TEST_DATABASE_DISPOSABLE==="true";
const suite=url&&disposable?describe:describe.skip;
const ddl=`
CREATE SCHEMA procurement; CREATE SCHEMA inventory;
CREATE TABLE procurement.receiving_orders(id integer PRIMARY KEY,status text,source_type text,warehouse_id integer,purchase_order_id integer,inbound_shipment_id integer,closed_date timestamp,notes text,closed_by text);
CREATE TABLE procurement.receiving_lines(id integer PRIMARY KEY,receiving_order_id integer,product_variant_id integer,putaway_location_id integer,purchase_order_line_id integer,status text,expected_qty integer,received_qty integer,damaged_qty integer,reversed_qty integer,units_per_variant_snapshot integer,sku text,unit_cost_mills bigint);
CREATE TABLE procurement.receipt_cost_requests(id bigint PRIMARY KEY,receiving_order_id integer,purchase_order_line_id integer,requested_by text);
CREATE TABLE procurement.receipt_cost_attempts(id bigint PRIMARY KEY,request_id bigint,state text,result jsonb,recorded_by text);
CREATE TABLE inventory.inventory_transactions(id integer PRIMARY KEY,receiving_order_id integer,receiving_line_id integer,product_variant_id integer,inventory_lot_id integer,from_location_id integer,to_location_id integer,variant_qty_delta integer,units_per_variant_snapshot integer,transaction_type text,created_at timestamp,voided_at timestamp,notes text,total_cost_mills bigint);
INSERT INTO procurement.receiving_orders VALUES(50,'closed','po',1,100,NULL,'2026-12-22T00:00:00','private receipt notes','private actor'),(51,'open','blind',2,NULL,NULL,NULL,NULL,NULL);
INSERT INTO procurement.receiving_lines VALUES(60,50,10,99,101,'complete',525,525,0,0,1000,'private SKU',375000),
 (61,50,11,98,102,'partial',5,3,2,1,NULL,'legacy private SKU',123456),
 (70,51,12,97,NULL,'pending',5,0,0,0,1,'unrelated SKU',987654);
INSERT INTO procurement.receipt_cost_requests VALUES(9007199254740993,50,101,'private actor'),(9007199254740994,50,102,'private actor'),(9007199254740995,51,103,'private actor');
INSERT INTO procurement.receipt_cost_attempts VALUES(9007199254740997,9007199254740993,'retry_required','{"private":"supplier price"}','private actor'),
 (9007199254740998,9007199254740993,'applied','{"private":"supplier price"}','private actor');
INSERT INTO inventory.inventory_transactions VALUES
 (90,50,60,10,500,NULL,99,525,1000,'receipt','2026-12-22T00:00:00',NULL,'private stock notes',123456),
 (91,50,61,11,501,98,NULL,-1,NULL,'adjustment','2026-12-22T01:00:00','2026-12-22T02:00:00','private stock notes',123456),
 (92,50,NULL,10,500,NULL,99,1,NULL,'receipt','2026-12-22T00:00:00',NULL,'legacy private note',123456),
 (93,51,70,12,502,NULL,97,4,1,'receipt','2026-12-22T00:00:00',NULL,'unrelated private note',123456);
`;
suite.sequential("actual receiving evidence owner snapshot",()=>{
 let database:InventoryCutoverTestDatabase;
 beforeAll(async()=>{database=await createInventoryCutoverTestDatabase(url,disposable,ddl);});
 afterAll(async()=>await database?.close());
 it("keeps frozen quantities, exact linked movement and last cost attempt distinct without exposing private values",async()=>{
  const evidence=await readReceivingDiagnostic(database.pool,50);
  expect(evidence).toMatchObject({receipt:{id:50,status:"closed",purchaseOrderId:100},unlinkedMovementObserved:true,inconsistentMovementLinkObserved:false,
    lines:[{lineId:60,receivedVariantQuantity:525,unitsPerVariant:1000,receivedBasePieces:"525000",reversedBasePieces:"0"},
      {lineId:61,receivedVariantQuantity:3,damagedVariantQuantity:2,reversedVariantQuantity:1,unitsPerVariant:null,receivedBasePieces:null}],
    movements:[{transactionId:90,lineId:60,lotId:500,variantQuantityDelta:525,recordedBasePieceDelta:"525000",voided:false},
      {transactionId:91,lineId:61,lotId:501,variantQuantityDelta:-1,recordedBasePieceDelta:null,voided:true}],
    costRequests:[{requestId:"9007199254740993",latestAttemptId:"9007199254740998",recordedState:"applied"},
      {requestId:"9007199254740994",latestAttemptId:null,recordedState:"not_attempted"}],
    coverage:{receiptLines:"bounded_snapshot",exactLinkedMovements:"bounded_snapshot",costRequests:"bounded_snapshot",legacyUnlinkedMovements:"not_covered",supplierCostValuation:"not_covered"}});
  expect(JSON.stringify(evidence)).not.toMatch(/private|375000|123456|987654|unrelated SKU/);
  expect(await readReceivingDiagnostic(database.pool,999)).toBeNull();
 });
 it("reports contradictory receipt and line links without borrowing stock evidence",async()=>{
  await database.pool.query(`INSERT INTO inventory.inventory_transactions(id,receiving_order_id,receiving_line_id,product_variant_id,variant_qty_delta,units_per_variant_snapshot,transaction_type,created_at)
    VALUES(94,50,70,12,1,1,'receipt',now()),(95,51,60,10,1,1,'receipt',now())`);
  try {
    const evidence=await readReceivingDiagnostic(database.pool,50);
    expect(evidence?.inconsistentMovementLinkObserved).toBe(true);
    expect(evidence?.coverage.exactLinkedMovements).toBe("partial");
    expect(evidence?.movements.map(row=>row.transactionId)).toEqual([90,91]);
  } finally {await database.pool.query("DELETE FROM inventory.inventory_transactions WHERE id IN (94,95)");}
 });
 it("reports partial coverage rather than silently claiming every line, movement or cost request",async()=>{
  await database.pool.query(`INSERT INTO procurement.receiving_lines(id,receiving_order_id,product_variant_id,status,expected_qty,received_qty,damaged_qty,reversed_qty,units_per_variant_snapshot)
    SELECT i,51,12,'pending',0,0,0,0,1 FROM generate_series(100,200) i;
    INSERT INTO inventory.inventory_transactions(id,receiving_order_id,receiving_line_id,product_variant_id,variant_qty_delta,units_per_variant_snapshot,transaction_type,created_at)
    SELECT i,51,70,12,1,1,'receipt',now() FROM generate_series(300,400) i;
    INSERT INTO procurement.receipt_cost_requests SELECT i,51,103,'private' FROM generate_series(500,600) i`);
  const evidence=await readReceivingDiagnostic(database.pool,51);
  expect(evidence?.coverage).toMatchObject({receiptLines:"partial",exactLinkedMovements:"partial",costRequests:"partial"});
  expect(evidence?.lines).toHaveLength(100);
  expect(evidence?.movements).toHaveLength(100);
  expect(evidence?.costRequests).toHaveLength(100);
 });
 it("fails closed on malformed frozen quantity evidence",async()=>{
  await database.pool.query("UPDATE procurement.receiving_lines SET units_per_variant_snapshot=0 WHERE id=60");
  await expect(readReceivingDiagnostic(database.pool,50)).rejects.toThrow();
 });
});
