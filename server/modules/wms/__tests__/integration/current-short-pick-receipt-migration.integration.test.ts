import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createInventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
const url=process.env.ECHELON_TEST_DATABASE_URL;
const disposable=process.env.ECHELON_TEST_DATABASE_DISPOSABLE==="true";
const suite=url&&disposable?describe:describe.skip;
const migration=readFileSync("migrations/900000097000022670001_current_short_pick_receipts.sql","utf8");
const ddl=`CREATE SCHEMA wms; CREATE TABLE wms.order_items(
 id integer PRIMARY KEY,order_id int,status text,quantity int,picked_quantity int,fulfilled_quantity int,
 sku text,product_id int,catalog_product_id int,inventory_tracking boolean,location text,requires_shipping int,
 on_hold boolean,short_reason text);
 INSERT INTO wms.order_items VALUES(1,1,'short',3,1,0,'SKU',10,20,true,'PICK',1,false,'partial');`;

suite("online sparse short receipt marker migration",()=>{
  it("does not wait for a read-only order_items transaction or synthesize a marker for old shorts",async()=>{
    const db=await createInventoryCutoverTestDatabase(url,disposable,ddl);
    const reader=await db.pool.connect(), migrationWriter=await db.pool.connect();
    try{
      await reader.query("BEGIN READ ONLY");
      await reader.query("SELECT * FROM wms.order_items");
      await migrationWriter.query("BEGIN");
      await migrationWriter.query(migration);
      await migrationWriter.query("COMMIT");
      expect((await reader.query("SELECT * FROM wms.order_items")).rows[0]).toMatchObject({id:1,status:"short",picked_quantity:1});
      expect((await db.pool.query("SELECT * FROM wms.current_short_pick_receipts")).rows).toHaveLength(0);
      await reader.query("COMMIT");
      // Older application SQL can update the line without knowing the marker table.
      await db.pool.query("INSERT INTO wms.current_short_pick_receipts VALUES(1,'fixture-short'); UPDATE wms.order_items SET status='pending' WHERE id=1");
      expect((await db.pool.query("SELECT * FROM wms.current_short_pick_receipts")).rows).toHaveLength(0);
      await db.pool.query("UPDATE wms.order_items SET status='short' WHERE id=1; INSERT INTO wms.current_short_pick_receipts VALUES(1,'fixture-short'); UPDATE wms.order_items SET id=2 WHERE id=1");
      expect((await db.pool.query("SELECT * FROM wms.current_short_pick_receipts")).rows).toHaveLength(0);
      await db.pool.query("INSERT INTO wms.current_short_pick_receipts VALUES(2,'fixture-short'); DELETE FROM wms.order_items WHERE id=2");
      expect((await db.pool.query("SELECT * FROM wms.current_short_pick_receipts")).rows).toHaveLength(0);
    }finally{await reader.query("ROLLBACK").catch(()=>{});await migrationWriter.query("ROLLBACK").catch(()=>{});reader.release();migrationWriter.release();await db.close();}
  });
  it("times out behind an active writer, rolls back all DDL and permits a clean retry",async()=>{
    const db=await createInventoryCutoverTestDatabase(url,disposable,ddl);
    const writer=await db.pool.connect(), migrationWriter=await db.pool.connect();
    try{
      await writer.query("BEGIN");
      await writer.query("UPDATE wms.order_items SET quantity=4 WHERE id=1");
      await migrationWriter.query("BEGIN");
      await expect(migrationWriter.query(migration)).rejects.toMatchObject({code:"55P03"});
      await migrationWriter.query("ROLLBACK");
      expect((await db.pool.query("SELECT to_regclass('wms.current_short_pick_receipts') AS relation")).rows[0].relation).toBeNull();
      await writer.query("COMMIT");
      await migrationWriter.query("BEGIN");
      await migrationWriter.query(migration);
      await migrationWriter.query("COMMIT");
      expect((await db.pool.query("SELECT quantity FROM wms.order_items WHERE id=1")).rows[0].quantity).toBe(4);
      expect((await db.pool.query("SELECT * FROM wms.current_short_pick_receipts")).rows).toHaveLength(0);
    }finally{await writer.query("ROLLBACK").catch(()=>{});await migrationWriter.query("ROLLBACK").catch(()=>{});writer.release();migrationWriter.release();await db.close();}
  });
});
