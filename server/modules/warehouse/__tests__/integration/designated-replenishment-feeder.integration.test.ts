import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "@shared/schema";
import { fixtureTable, fixtureForeignKeys } from "../../../procurement/__tests__/integration/shipment-line-fixture";
import { createInventoryCutoverTestDatabase, type InventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";

const h = vi.hoisted(() => ({ database: undefined as any }));
vi.mock("../../../../db", () => ({ get db() { return h.database; }, pool: {} }));
import { createWarehouseLocation, setWarehouseReplenishmentFeeder, updateWarehouseLocation } from "../../infrastructure/warehouse.repository";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const migration = "migrations/900000100000023050001_designated_replenishment_feeder_guard.sql";
const suite = url && disposable ? describe : describe.skip;

suite.sequential("designated replenishment feeder ownership and admission", () => {
  let testDb: InventoryCutoverTestDatabase;
  let blockedMigration: { code:string; elapsedMs:number; functions:number };
  beforeAll(async () => {
    if (!url || !disposable || !["localhost","127.0.0.1","[::1]"].includes(new URL(url).hostname)
      || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(url)) {
      throw new Error("Feeder migration requires a separate explicitly disposable local PostgreSQL URL");
    }
    const tables = [schema.warehouses, schema.warehouseLocations, schema.replenTasks, schema.auditEvents];
    testDb = await createInventoryCutoverTestDatabase(url, disposable,
      ["CREATE SCHEMA warehouse; CREATE SCHEMA inventory",
        ...tables.map(fixtureTable), ...fixtureForeignKeys(tables),
        "CREATE TABLE inventory.availability_claim_operations(id bigint PRIMARY KEY,output_location_id integer,status text,planned_executions bigint,executed_executions bigint,released_executions bigint)"
      ].join(";\n"));
    // Real DDL contention: a live ordinary writer prevents the trigger lock.
    // The migration must fail within its lock timeout and roll back functions.
    const writer = await testDb.pool.connect(), migrator = await testDb.pool.connect();
    try {
      await writer.query("BEGIN; LOCK TABLE warehouse.warehouse_locations IN ROW EXCLUSIVE MODE");
      await migrator.query("BEGIN; SET LOCAL statement_timeout='5s'");
      const started=Date.now();
      const result=await migrator.query(readFileSync(migration,"utf8")).then(()=>({code:"unexpected_success"}),error=>({code:error.code}));
      const elapsedMs=Date.now()-started;
      await migrator.query("ROLLBACK");
      const functions=(await testDb.pool.query("SELECT count(*)::int n FROM pg_proc WHERE proname IN ('guard_designated_replenishment_feeder','guard_replenishment_task_designated_feeder')")).rows[0].n;
      blockedMigration={code:result.code,elapsedMs,functions};
    } finally { await migrator.query("ROLLBACK").catch(()=>{});await writer.query("ROLLBACK").catch(()=>{});migrator.release();writer.release(); }
    await testDb.pool.query("BEGIN;\n" + readFileSync(migration, "utf8") + "\nCOMMIT;");
    h.database = drizzle(testDb.pool, {schema});
  }, 30_000);
  afterAll(async () => { await testDb?.close(); });
  beforeEach(async () => {
    await testDb.pool.query(`TRUNCATE inventory.replen_tasks, inventory.availability_claim_operations, warehouse.warehouse_locations, warehouse.warehouses, public.audit_events RESTART IDENTITY CASCADE;
      INSERT INTO warehouse.warehouses(id,code,name) VALUES(1,'A','Operations A'),(2,'B','Operations B');
      INSERT INTO warehouse.warehouse_locations(id,code,warehouse_id,location_type,is_pickable,is_active,cycle_count_freeze_id)
      VALUES(11,'P1',1,'pick',1,1,NULL), (12,'R1',1,'reserve',0,1,NULL), (13,'R2',1,'reserve',0,1,NULL),
        (21,'R-CROSS',2,'reserve',0,1,NULL),(14,'R-FROZEN',1,'reserve',0,1,77),(15,'R-INACTIVE',1,'reserve',0,0,NULL),
        (16,'P2',1,'pick',1,1,NULL);`);
  });
  const set = (from: number|null, to: number|null) => setWarehouseReplenishmentFeeder(11,{expectedParentLocationId:from,parentLocationId:to},"test-operator", h.database);
  const taskSql = `INSERT INTO inventory.replen_tasks(from_location_id,to_location_id,qty_source_units,qty_target_units,replen_method,status) VALUES ($1,11,$2,$2,$3,$4)`;
  const task = (source:number, method="full_case", status="pending", units=1) => testDb.pool.query(taskSql,[source,units,method,status]);

  it("fails bounded DDL behind a live writer and rolls back the additive guard", () => {
    expect(blockedMigration.code).toBe("55P03");
    expect(blockedMigration.elapsedMs).toBeLessThan(4000);
    expect(blockedMigration.functions).toBe(0);
  });

  it("configures and clears one exact feeder via the owner with an atomic audit, not metadata", async () => {
    await expect(set(null,12)).resolves.toMatchObject({id:11,parentLocationId:12});
    expect((await testDb.pool.query("SELECT actor,action,changes FROM public.audit_events")).rows).toEqual([
      {actor:"test-operator",action:"warehouse.replenishment_feeder.changed",changes:{before:{parentLocationId:null},after:{parentLocationId:12}}}
    ]);
    await expect(set(null,13)).rejects.toMatchObject({code:"WAREHOUSE_REPLEN_FEEDER_STALE"});
    await expect(updateWarehouseLocation(11,{parentLocationId:13},h.database)).rejects.toThrow(/protected field/);
    await expect(createWarehouseLocation({code:"P-NEW",warehouseId:1,parentLocationId:12,locationType:"pick",isPickable:1},h.database)).rejects.toMatchObject({code:"WAREHOUSE_REPLEN_FEEDER_OWNER_REQUIRED"});
    await expect(set(12,12)).resolves.toMatchObject({parentLocationId:12});
    expect((await testDb.pool.query("SELECT count(*)::int n FROM public.audit_events")).rows[0].n).toBe(1);
    await expect(set(12,null)).resolves.toMatchObject({parentLocationId:null});
    expect((await testDb.pool.query("SELECT count(*)::int n FROM public.audit_events")).rows[0].n).toBe(2);
  });

  it.each([[11,"invalid source"],[21,"same warehouse"],[14,"frozen"],[15,"active"],[16,"reserve"]])("rejects an ineligible feeder %s",async (source,message) => {
    await expect(set(null,source as number)).rejects.toThrow();
    expect((await testDb.pool.query("SELECT parent_location_id FROM warehouse.warehouse_locations WHERE id=11")).rows[0].parent_location_id).toBeNull();
    expect((await testDb.pool.query("SELECT count(*)::int n FROM public.audit_events")).rows[0].n).toBe(0);
  });

  it("rejects mismatched new and reassigned tasks but permits ordinary matching work, pallet drops and zero-unit discrepancy evidence",async () => {
    await set(null,12);
    await expect(task(13)).rejects.toMatchObject({constraint:"inventory_replen_task_designated_feeder_mismatch"});
    await task(12);
    await task(13,"pallet_drop");
    await task(13,"full_case","blocked",0);
    await expect(testDb.pool.query("UPDATE inventory.replen_tasks SET from_location_id=13 WHERE qty_source_units=1 AND replen_method='full_case'"))
      .rejects.toMatchObject({constraint:"inventory_replen_task_designated_feeder_mismatch"});
    await expect(set(12,13)).rejects.toThrow();
    expect((await testDb.pool.query("SELECT parent_location_id FROM warehouse.warehouse_locations WHERE id=11")).rows[0].parent_location_id).toBe(12);
  });

  it("blocks feeder lifecycle bypass and preserves independent cycle-count freeze", async () => {
    await set(null,12);
    for(const sql of [
      "UPDATE warehouse.warehouse_locations SET is_active=0 WHERE id=12",
      "UPDATE warehouse.warehouse_locations SET warehouse_id=2 WHERE id=12",
      "UPDATE warehouse.warehouse_locations SET location_type='pick',is_pickable=1 WHERE id=12",
      "DELETE FROM warehouse.warehouse_locations WHERE id=12",
      "DELETE FROM warehouse.warehouse_locations WHERE id=11",
      "UPDATE warehouse.warehouse_locations SET location_type='reserve',is_pickable=0 WHERE id=11",
    ]) await expect(testDb.pool.query(sql)).rejects.toThrow();
    await testDb.pool.query("UPDATE warehouse.warehouse_locations SET cycle_count_freeze_id=99 WHERE id=12");
    expect((await testDb.pool.query("SELECT parent_location_id FROM warehouse.warehouse_locations WHERE id=11")).rows[0].parent_location_id).toBe(12);
    await set(12,null);
    expect((await testDb.pool.query("SELECT cycle_count_freeze_id FROM warehouse.warehouse_locations WHERE id=12")).rows[0].cycle_count_freeze_id).toBe(99);
  });

  it("rejects changes with open transformation claims and permits after their exact work closes", async () => {
    await testDb.pool.query("INSERT INTO inventory.availability_claim_operations VALUES(1,11,'pending',1,0,0)");
    await expect(set(null,12)).rejects.toThrow();
    await testDb.pool.query("UPDATE inventory.availability_claim_operations SET status='completed',executed_executions=1 WHERE id=1");
    await expect(set(null,12)).resolves.toMatchObject({parentLocationId:12});
  });

  it("serializes a stale replenishment planner behind a feeder edit", async () => {
    const editor=await testDb.pool.connect(), planner=await testDb.pool.connect();
    try {
      await editor.query("BEGIN");
      await editor.query("SELECT id FROM warehouse.warehouse_locations WHERE id IN (11,12) ORDER BY id FOR UPDATE");
      await editor.query("UPDATE warehouse.warehouse_locations SET parent_location_id=12 WHERE id=11");
      const pending=planner.query(taskSql,[13,1,"full_case","pending"]).then(()=>({ok:true}),error=>({ok:false,error}));
      expect(await Promise.race([pending,delay(75,"waiting")])).toBe("waiting");
      await editor.query("COMMIT");
      expect(await pending).toMatchObject({ok:false,error:{constraint:"inventory_replen_task_designated_feeder_mismatch"}});
      expect((await testDb.pool.query("SELECT count(*)::int n FROM inventory.replen_tasks")).rows[0].n).toBe(0);
    } finally {await editor.query("ROLLBACK").catch(()=>{});editor.release();planner.release();}
  });

  it("serializes a feeder edit behind an already-admitted task without overwriting it", async () => {
    const planner=await testDb.pool.connect();
    try {
      await planner.query("BEGIN");
      await planner.query(taskSql,[13,1,"full_case","pending"]);
      const change=set(null,12).then(()=>({ok:true}),error=>({ok:false,error}));
      expect(await Promise.race([change,delay(75,"waiting")])).toBe("waiting");
      await planner.query("COMMIT");
      expect(await change).toMatchObject({ok:false});
      expect((await testDb.pool.query("SELECT parent_location_id FROM warehouse.warehouse_locations WHERE id=11")).rows[0].parent_location_id).toBeNull();
      expect((await testDb.pool.query("SELECT from_location_id FROM inventory.replen_tasks")).rows).toEqual([{from_location_id:13}]);
    } finally {await planner.query("ROLLBACK").catch(()=>{});planner.release();}
  });
});