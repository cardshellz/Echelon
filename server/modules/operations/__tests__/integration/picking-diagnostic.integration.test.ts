import { describe, expect, it } from "vitest";
import { createInventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import { readPickingDiagnostic } from "../../application/picking-diagnostic.service";
const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const suite = url && disposable ? describe : describe.skip;
const key = "wms-pick:00000000-0000-4000-8000-000000000001";
const other = "wms-pick:00000000-0000-4000-8000-000000000002";
// Reduced projection-schema fixture. It proves actual PostgreSQL read and
// transaction visibility, not the complete production mutation workflow.
const ddl = `
CREATE SCHEMA wms; CREATE SCHEMA inventory;
CREATE TABLE wms.orders(id integer PRIMARY KEY);
CREATE TABLE wms.picking_commands(command_key text PRIMARY KEY, order_id int, order_item_id int,
 created_at timestamptz DEFAULT now(), committed_at timestamptz, completed_at timestamptz,
 physical_receipt jsonb, attempt_count int DEFAULT 0, last_error text);
CREATE TABLE wms.picking_logs(id integer PRIMARY KEY, operation_key text, order_id int, order_item_id int,
  action_type text, timestamp timestamptz DEFAULT now(), metadata jsonb, reason text);
CREATE TABLE inventory.availability_claim_commands(id bigint PRIMARY KEY, order_id int, claim_id bigint, idempotency_key text UNIQUE);
CREATE TABLE inventory.availability_claim_resources(id bigint PRIMARY KEY, claim_id bigint, warehouse_location_id int, source_variant_id int, warehouse_id int);
CREATE TABLE inventory.availability_claim_pick_movements(id bigint PRIMARY KEY, command_id bigint, claim_id bigint, claim_resource_id bigint,
 movement_type text, quantity bigint, inventory_lot_id int, occurred_at timestamptz DEFAULT now(), unit_cost_mills bigint, total_cost_mills bigint);
CREATE TABLE inventory.replen_trigger_receipts(operation_key text PRIMARY KEY, task_id int, created_at timestamptz DEFAULT now());
CREATE TABLE inventory.replen_tasks(id int PRIMARY KEY, order_id int, order_item_id int, operation_key text, from_location_id int, to_location_id int,
 source_product_variant_id int, pick_product_variant_id int, qty_target_units int, qty_completed int, status text, created_at timestamp DEFAULT now());
CREATE TABLE inventory.inventory_transactions(id int PRIMARY KEY, from_location_id int, to_location_id int, product_variant_id int, voided_at timestamptz,
 order_id int,order_item_id int,reference_type text,reference_id text,transaction_type text,variant_qty_delta int,
 variant_qty_before int,variant_qty_after int,created_at timestamptz DEFAULT now());
CREATE TABLE inventory.quantity_operation_receipts(idempotency_key text PRIMARY KEY,quantity_command_id text,result jsonb);
CREATE TABLE inventory.replen_transfer_credits(transfer_id int, task_id int, variant_quantity int, base_quantity int, occurred_at timestamptz DEFAULT now());
INSERT INTO wms.orders VALUES (1),(2);
INSERT INTO inventory.availability_claim_resources VALUES (100,1,10,20,30),(200,2,99,99,99);
`;
suite("picking diagnostic projection on disposable PostgreSQL", () => {
  it("bounds linked short review observations independently of command count and refuses malformed evidence",async()=>{
    const db=await createInventoryCutoverTestDatabase(url,disposable,ddl);
    try {
      await db.pool.query(`INSERT INTO wms.picking_commands(command_key,order_id,order_item_id,committed_at,physical_receipt)
        SELECT 'wms-pick:00000000-0000-4000-8000-'||lpad(g::text,12,'0'),1,g,now(),'{}'::jsonb
        FROM generate_series(1,51) g;
        INSERT INTO wms.picking_logs(id,operation_key,order_id,order_item_id,action_type,metadata)
        SELECT row_number() OVER (),c.command_key||':short-count-review:'||s.state,1,c.order_item_id,'short_pick_bin_count_review',
          jsonb_build_object('pickingCommandKey',c.command_key,'observation','line_shortage_not_physical_count','stockAdjustmentApplied',false,
            'countStatus',s.state,'cycleCountId',CASE WHEN s.state='queued' THEN c.order_item_id ELSE NULL END,
            'countDeduplicated',false,'warehouseLocationId',11,'productVariantId',20,'systemQty',25)
        FROM wms.picking_commands c CROSS JOIN (VALUES ('pending'),('queued')) s(state)`);
      const value=await readPickingDiagnostic(db.pool,1);
      expect(value?.commands).toHaveLength(51);
      expect(value?.shortPickCountReviews).toHaveLength(100);
      expect(value?.coverage).toMatchObject({commandHistory:"bounded_snapshot",shortPickCountReviews:"partial",currentShortPickCycleCountStatus:"not_covered"});
      await db.pool.query(`UPDATE wms.picking_logs SET metadata=jsonb_set(metadata,'{cycleCountId}','null') WHERE metadata->>'countStatus'='queued'`);
      await expect(readPickingDiagnostic(db.pool,1)).rejects.toThrow("Count request evidence does not match its recorded ID");
    } finally { await db.close(); }
  });
  it("distinguishes rolled-back commit from lost response, and retains one logical command across follow-up", async () => {
    const db = await createInventoryCutoverTestDatabase(url, disposable, ddl);
    const client = await db.pool.connect();
    try {
      await client.query("INSERT INTO wms.picking_commands(command_key,order_id,order_item_id) VALUES($1,1,11),($2,2,22)", [key, other]);
      await client.query("BEGIN");
      await client.query("UPDATE wms.picking_commands SET committed_at=now(),physical_receipt='{\"canonicalRequest\":{}}' WHERE command_key=$1", [key]);
      await client.query("INSERT INTO inventory.availability_claim_commands VALUES(1,1,1,$1)", [key]);
      await client.query("INSERT INTO inventory.availability_claim_pick_movements(id,command_id,claim_id,claim_resource_id,movement_type,quantity,inventory_lot_id,unit_cost_mills,total_cost_mills) VALUES(1,1,1,100,'pick',3,40,12345,37035)");
      // An independent reader must not observe uncommitted state.
      const attempting = await readPickingDiagnostic(db.pool, 1);
      expect(attempting?.commands[0].commandState).toBe("not_committed_as_of_snapshot");
      await client.query("ROLLBACK");
      const rolled = await readPickingDiagnostic(db.pool, 1);
      expect(rolled?.commands[0].movements).toEqual([]);
      // Independently posted found-stock adjustment before the pick receipt.
      await client.query(`INSERT INTO inventory.inventory_transactions(id,to_location_id,product_variant_id,order_id,order_item_id,reference_type,reference_id,transaction_type,variant_qty_delta,variant_qty_before,variant_qty_after)
        VALUES(10,11,20,1,11,'wms_picking_command',$1,'adjustment',2,3,5),(20,99,99,2,22,'wms_picking_command',$2,'adjustment',99,1,100)`,[key,other]);
      await client.query(`INSERT INTO inventory.quantity_operation_receipts VALUES($1,'qty-10','{"adjustmentTransactionId":10}'),($2,'qty-20','{"adjustmentTransactionId":20}')`,[key+":found-on-shelf-adjustment",other+":found-on-shelf-adjustment"]);
      const separatelyCommitted=await readPickingDiagnostic(db.pool,1);
      expect(separatelyCommitted?.commands[0].commandState).toBe("not_committed_as_of_snapshot");
      expect(separatelyCommitted?.foundStockAdjustments).toEqual([expect.objectContaining({operationId:key,transactionId:10,quantityDelta:2,quantityBefore:3,quantityAfter:5,quantityReceiptLinked:true})]);
      expect(separatelyCommitted?.coverage.historicalUnlinkedStockAdjustments).toBe("not_covered");
      // Commit a receipt and one movement; assume the HTTP result is lost.
      await client.query("BEGIN");
      await client.query("UPDATE wms.picking_commands SET committed_at=now(),physical_receipt='{\"canonicalRequest\":{},\"secret\":\"synthetic-sentinel\"}' WHERE command_key=$1", [key]);
      await client.query("INSERT INTO inventory.availability_claim_commands VALUES(1,1,1,$1),(2,2,2,$2)", [key,other]);
      await client.query("INSERT INTO inventory.availability_claim_pick_movements(id,command_id,claim_id,claim_resource_id,movement_type,quantity,inventory_lot_id,unit_cost_mills,total_cost_mills) VALUES(1,1,1,100,'pick',3,40,12345,37035),(2,2,2,200,'pick',999,99,55,66)");
      await client.query("COMMIT");
      // Link a reused task originally associated with another order; the task
      // receipt binds it to this operation without exposing the other line ID.
      await client.query("INSERT INTO inventory.replen_tasks(id,order_id,order_item_id,operation_key,from_location_id,to_location_id,source_product_variant_id,pick_product_variant_id,qty_target_units,qty_completed,status) VALUES(5,2,22,$1,10,11,20,20,6,6,'completed')", [other + ":replen"]);
      await client.query("INSERT INTO inventory.replen_trigger_receipts(operation_key,task_id) VALUES($1,5),($2,NULL)", [key + ":pre-replen",key + ":short-replen"]);
      await client.query("INSERT INTO inventory.inventory_transactions(id,from_location_id,to_location_id,product_variant_id,voided_at) VALUES(9,12,11,20,NULL); INSERT INTO inventory.replen_transfer_credits(transfer_id,task_id,variant_quantity,base_quantity) VALUES(9,5,6,30)");
      const reviewMetadata = (operationId:string,countStatus:"pending"|"queued",cycleCountId:number|null)=>({
        pickingCommandKey:operationId,observation:"line_shortage_not_physical_count",stockAdjustmentApplied:false,
        countStatus,cycleCountId,countDeduplicated:false,warehouseLocationId:11,productVariantId:20,systemQty:25,
        privateMetadata:"synthetic-private-review"});
      // Pending then queued are both historical evidence; mismatched line or
      // another order cannot appear in this exact-order diagnostic.
      for(const [id,orderId,itemId,operationId,state,countId] of [
        [31,1,11,key,"pending",null],[32,1,11,key,"queued",7],[33,2,22,other,"queued",8],[34,1,99,key,"queued",9],
      ] as const){
        await client.query(`INSERT INTO wms.picking_logs(id,operation_key,order_id,order_item_id,action_type,metadata,reason)
          VALUES($1,$2,$3,$4,'short_pick_bin_count_review',$5,'synthetic-private-reason')`,
          [id,`${operationId}:short-count-review:${state}`,orderId,itemId,JSON.stringify(reviewMetadata(operationId,state,countId))]);
      }
      const pending = await readPickingDiagnostic(db.pool, 1);
      expect(pending?.commands[0]).toMatchObject({ commandState: "committed", followupState: "pending", movements: [{ quantity: "3", locationId: 10 }] });
      expect(pending?.replenishment[0]).toMatchObject({ taskId: 5, orderItemId: null, operationId: null, plannedSourceLocationId: 10, transferCredits: [{ actualSourceLocationId: 12, creditedVariantQuantity: 6, voided: false }] });
      expect(pending?.shortPickCountReviews).toEqual([
        expect.objectContaining({logId:32,operationId:key,orderItemId:11,systemQtyAtReview:25,countRequestStatusAtReview:"queued",cycleCountId:7,stockAdjustmentApplied:false}),
        expect.objectContaining({logId:31,operationId:key,countRequestStatusAtReview:"pending",cycleCountId:null,stockAdjustmentApplied:false}),
      ]);
      expect(pending?.coverage.currentShortPickCycleCountStatus).toBe("not_covered");
      expect(JSON.stringify(pending)).not.toContain("synthetic-private-review");
      expect(JSON.stringify(pending)).not.toContain("synthetic-private-reason");
      expect(pending?.replenTriggers).toEqual(expect.arrayContaining([expect.objectContaining({ taskId: null }),expect.objectContaining({ taskId: 5,kind:"pre-replen" })]));
      expect(JSON.stringify(pending)).not.toContain("synthetic-sentinel");
      expect(JSON.stringify(pending)).not.toContain(other);
      expect(JSON.stringify(pending)).not.toContain("12345");
      await client.query("UPDATE wms.picking_commands SET completed_at=now(),attempt_count=2 WHERE command_key=$1", [key]);
      const complete = await readPickingDiagnostic(db.pool, 1);
      expect(complete?.commands).toHaveLength(1);
      expect(complete?.commands[0]).toMatchObject({ followupState: "completed", attempts: 2, movements: [{ quantity: "3" }] });
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
      await db.close();
    }
  });
});
