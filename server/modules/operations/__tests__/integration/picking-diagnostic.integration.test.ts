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
CREATE TABLE inventory.availability_claim_commands(id bigint PRIMARY KEY, order_id int, claim_id bigint, idempotency_key text UNIQUE);
CREATE TABLE inventory.availability_claim_resources(id bigint PRIMARY KEY, claim_id bigint, warehouse_location_id int, source_variant_id int, warehouse_id int);
CREATE TABLE inventory.availability_claim_pick_movements(id bigint PRIMARY KEY, command_id bigint, claim_id bigint, claim_resource_id bigint,
 movement_type text, quantity bigint, inventory_lot_id int, occurred_at timestamptz DEFAULT now(), unit_cost_mills bigint, total_cost_mills bigint);
CREATE TABLE inventory.replen_trigger_receipts(operation_key text PRIMARY KEY, task_id int, created_at timestamptz DEFAULT now());
CREATE TABLE inventory.replen_tasks(id int PRIMARY KEY, order_id int, order_item_id int, operation_key text, from_location_id int, to_location_id int,
 source_product_variant_id int, pick_product_variant_id int, qty_target_units int, qty_completed int, status text, created_at timestamp DEFAULT now());
CREATE TABLE inventory.inventory_transactions(id int PRIMARY KEY, from_location_id int, to_location_id int, product_variant_id int, voided_at timestamptz);
CREATE TABLE inventory.replen_transfer_credits(transfer_id int, task_id int, variant_quantity int, base_quantity int, occurred_at timestamptz DEFAULT now());
INSERT INTO wms.orders VALUES (1),(2);
INSERT INTO inventory.availability_claim_resources VALUES (100,1,10,20,30),(200,2,99,99,99);
`;
suite("picking diagnostic projection on disposable PostgreSQL", () => {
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
      // Commit a receipt and one movement; assume the HTTP result is lost.
      await client.query("BEGIN");
      await client.query("UPDATE wms.picking_commands SET committed_at=now(),physical_receipt='{\"canonicalRequest\":{},\"secret\":\"synthetic-sentinel\"}' WHERE command_key=$1", [key]);
      await client.query("INSERT INTO inventory.availability_claim_commands VALUES(1,1,1,$1),(2,2,2,$2)", [key,other]);
      await client.query("INSERT INTO inventory.availability_claim_pick_movements(id,command_id,claim_id,claim_resource_id,movement_type,quantity,inventory_lot_id,unit_cost_mills,total_cost_mills) VALUES(1,1,1,100,'pick',3,40,12345,37035),(2,2,2,200,'pick',999,99,55,66)");
      await client.query("COMMIT");
      // Link a reused task originally associated with another order; the task
      // receipt binds it to this operation without exposing the other line ID.
      await client.query("INSERT INTO inventory.replen_tasks(id,order_id,order_item_id,operation_key,from_location_id,to_location_id,source_product_variant_id,pick_product_variant_id,qty_target_units,qty_completed,status) VALUES(5,2,22,$1,10,11,20,20,6,6,'completed')", [other + ":replen"]);
      await client.query("INSERT INTO inventory.replen_trigger_receipts(operation_key,task_id) VALUES($1,5),($2,NULL)", [key + ":replen",key + ":short-replen"]);
      await client.query("INSERT INTO inventory.inventory_transactions VALUES(9,12,11,20,NULL); INSERT INTO inventory.replen_transfer_credits(transfer_id,task_id,variant_quantity,base_quantity) VALUES(9,5,6,30)");
      const pending = await readPickingDiagnostic(db.pool, 1);
      expect(pending?.commands[0]).toMatchObject({ commandState: "committed", followupState: "pending", movements: [{ quantity: "3", locationId: 10 }] });
      expect(pending?.replenishment[0]).toMatchObject({ taskId: 5, orderItemId: null, operationId: null, plannedSourceLocationId: 10, transferCredits: [{ actualSourceLocationId: 12, creditedVariantQuantity: 6, voided: false }] });
      expect(pending?.replenTriggers).toEqual(expect.arrayContaining([expect.objectContaining({ taskId: null }),expect.objectContaining({ taskId: 5 })]));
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
