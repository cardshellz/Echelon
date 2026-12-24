import { randomUUID, createHash } from "node:crypto";
import { claimPlanSchema } from "@shared/types/inventory-availability-planner";
import { PostgresCanonicalClaimInventoryRepository } from "../../infrastructure/canonical-claim-inventory.repository";
import { readFileSync } from "node:fs";
import { preparePickingCommand, pickingCommandKey, assertCurrentPickingAssignment } from "../../../wms/picking-execution.api";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { PickingUseCases } from "../../../orders/application/picking.use-cases";
import { readFoundStockPickingEvidence } from "../../picking-diagnostic.api";
import { readShortPickReviewEvidence } from "../../../wms/picking-diagnostic.api";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { Pool, type PoolClient } from "pg";
import * as schema from "@shared/schema";
import {
  createQuantityLedgerTestContext,
  prepareQuantityLotCreationMetadata,
  type QuantityLedgerTestContext,
} from "../fixtures/quantity-ledger-database";
import { installWarehouseOperationMigration } from "../../../orders/__tests__/fixtures/install-warehouse-operation-migration";
import { InventoryUseCases } from "../../application/inventory.use-cases";
import { ReplenishmentUseCases } from "../../application/replenishment.use-cases";
import { createInventoryMethods } from "../../infrastructure/inventory.repository";
import { createInventoryLotService } from "../../application/lots.service";
import { PostgresTransformationExecutionAuthorityRepository } from "../../../inventory-planning/infrastructure/transformation-execution-authority.repository";

vi.mock("../../../../db", () => ({ db: {}, pool: {} }));
vi.mock("../../../notifications/in-app-notifications.api", () => ({
  notify: vi.fn(async () => undefined),
}));
const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const suite = url && disposable ? describe.sequential : describe.skip;
const clock = () => new Date("2026-10-04T12:00:00Z");

suite(
  "inline replenishment with actual quantity, FIFO, task and recovery owners",
  () => {
    let context: QuantityLedgerTestContext;
    let orm: ReturnType<typeof drizzle<typeof schema>>;
    let inventory: InventoryUseCases;
    let publication: Mock<
      (variantId: number, trigger: string) => Promise<void>
    >;
    const owner = () =>
      new ReplenishmentUseCases(
        orm as any,
        inventory,
        clock,
        new PostgresTransformationExecutionAuthorityRepository(orm),
      );
    const operation = () => ({
      operationKey: `test:inline:${randomUUID()}`,
      blocksShipment: false,
    });
    const readTask = async (id: number) =>
      (
        await context.pool.query(
          "SELECT * FROM inventory.replen_tasks WHERE id=$1",
          [id],
        )
      ).rows[0];
    const transfers = async () =>
      (
        await context.pool.query(
          "SELECT * FROM inventory.inventory_transactions WHERE transaction_type='transfer' ORDER BY id",
        )
      ).rows;
    beforeEach(async () => {
      context = await createQuantityLedgerTestContext(url, disposable);
      await prepareQuantityLotCreationMetadata(context.pool);
      await installWarehouseOperationMigration(context.pool, [
        schema.productVariants,
        schema.warehouseLocations,
        schema.productLocations,
        schema.locationReplenConfig,
        schema.replenRules,
        schema.replenTierDefaults,
        schema.warehouseSettings,
      ]);
      await context.pool
        .query(`UPDATE inventory.inventory_lots SET unit_cost_mills=5000,po_unit_cost_mills=5000,total_unit_cost_mills=5000 WHERE id=4;
      UPDATE oms.order_item_costs SET unit_cost_mills=5000,total_cost_mills=10000 WHERE id=9;
      UPDATE warehouse.warehouse_locations SET is_pickable=0,location_type='reserve',code='RESERVE' WHERE id=100;
      INSERT INTO warehouse.warehouse_locations(id,warehouse_id,code,is_active,is_pickable,location_type) VALUES(200,1,'CASE-PICK',1,1,'pick');
      INSERT INTO warehouse.warehouse_locations(id,warehouse_id,code,is_active,is_pickable,location_type) VALUES(300,1,'DISPLAYED-A',1,0,'reserve');
      INSERT INTO warehouse.warehouse_locations(id,warehouse_id,code,is_active,is_pickable,location_type,parent_location_id) VALUES(201,1,'DESIGNATED-PICK',1,1,'pick',300);
      INSERT INTO warehouse.product_locations(id,product_variant_id,warehouse_location_id,name,location) VALUES(8,101,200,'Case slot','CASE-PICK'),(9,101,201,'Designated case slot','DESIGNATED-PICK');
      INSERT INTO inventory.warehouse_settings(warehouse_id,warehouse_code,replen_mode) VALUES(1,'MAIN','inline');
      INSERT INTO inventory.replen_rules(product_id,pick_product_variant_id,source_product_variant_id,trigger_value,max_qty,replen_method,source_location_type,auto_replen)
        VALUES(20,101,101,0,2,'full_case','reserve',0);
      ALTER TABLE inventory.inventory_levels ALTER COLUMN variant_qty SET DEFAULT 0;
      ALTER TABLE inventory.inventory_levels ALTER COLUMN reserved_qty SET DEFAULT 0;
      ALTER TABLE inventory.inventory_levels ALTER COLUMN picked_qty SET DEFAULT 0;
      ALTER TABLE inventory.inventory_levels ALTER COLUMN packed_qty SET DEFAULT 0;
      ALTER TABLE inventory.inventory_levels ALTER COLUMN backorder_qty SET DEFAULT 0;`);
      await context.open();
      orm = drizzle(context.pool, { schema });
      inventory = new InventoryUseCases(
        orm as any,
        createInventoryMethods(orm),
        createInventoryLotService(orm),
        undefined,
        clock,
      );
      publication = vi.fn(
        async (_variantId: number, _trigger: string) => undefined,
      );
      inventory.onInventoryChange(publication);
    }, 30_000);
    afterEach(async () => {
      await context?.close();
    });
    async function seedTask(
      overrides: {
        method?: string;
        sourceQuantity?: number;
        targetQuantity?: number;
        status?: string;
        exception?: string;
        dependsOn?: number;
      } = {},
    ) {
      return (
        await context.pool.query(
          `INSERT INTO inventory.replen_tasks(from_location_id,to_location_id,warehouse_id,source_product_variant_id,pick_product_variant_id,
      product_id,qty_source_units,qty_target_units,replen_method,status,execution_mode,operation_key,exception_reason,depends_on_task_id)
      VALUES(100,200,1,101,101,20,$1,$2,$3,$4,'inline',$5,$6,$7) RETURNING id`,
          [
            overrides.sourceQuantity ?? 2,
            overrides.targetQuantity ?? 10,
            overrides.method ?? "full_case",
            overrides.status ?? "pending",
            randomUUID(),
            overrides.exception ?? null,
            overrides.dependsOn ?? null,
          ],
        )
      ).rows[0].id as number;
    }
    it("resolves Inline for a physical-only SKU and replays the same exact case transfer once", async () => {
      const input = operation();
      const result = await owner().createAndExecuteReplen(
        101,
        200,
        "picker",
        input,
      );
      expect(result).toMatchObject({
        moved: 5,
        task: {
          status: "completed",
          executionMode: "inline",
          replenMethod: "full_case",
          qtySourceUnits: 1,
          qtyTargetUnits: 5,
        },
      });
      const beforeReplay = await context.state();
      expect(
        await owner().createAndExecuteReplen(101, 200, "picker", input),
      ).toMatchObject({
        moved: 5,
        task: { id: result!.task.id, status: "completed" },
      });
      expect(await context.state()).toEqual(beforeReplay);
      expect(await transfers()).toHaveLength(1);
      expect((await transfers())[0]).toMatchObject({
        product_variant_id: 101,
        variant_qty_delta: 1,
        units_per_variant_snapshot: 5,
      });
      expect(
        (
          await context.pool.query(
            "SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE warehouse_location_id=100",
          )
        ).rows[0],
      ).toEqual({ variant_qty: 19, reserved_qty: 3, picked_qty: 2 });
      expect(
        (
          await context.pool.query(
            "SELECT variant_qty FROM inventory.inventory_levels WHERE warehouse_location_id=200",
          )
        ).rows[0].variant_qty,
      ).toBe(1);
      expect(
        (
          await context.pool.query(
            "SELECT unit_cost_mills,total_unit_cost_mills FROM inventory.inventory_lots WHERE warehouse_location_id=200",
          )
        ).rows[0],
      ).toMatchObject({
        unit_cost_mills: "5000",
        total_unit_cost_mills: "5000",
      });
      expect(
        (
          await context.pool.query(
            "SELECT source_lot_id FROM inventory.lot_cost_contributions WHERE output_lot_id IN (SELECT id FROM inventory.inventory_lots WHERE warehouse_location_id=200)",
          )
        ).rows,
      ).toEqual([{ source_lot_id: 4 }]);
    });
    it("rejects a previously eligible reserve source that became empty instead of moving another bin", async () => {
      await inventory.transfer({ commandKey: "fixture-source-fill", productVariantId: 101, fromLocationId: 100, toLocationId: 300, qty: 1, userId: "fixture" });
      const replen = owner();
      const candidates = await replen.listEligibleReplenSources(101, 200, 1);
      expect(candidates).toEqual(expect.arrayContaining([expect.objectContaining({locationId:300,variantId:101}),expect.objectContaining({locationId:100,variantId:101})]));
      await inventory.transfer({ commandKey: "fixture-source-drain", productVariantId: 101, fromLocationId: 300, toLocationId: 100, qty: 1, userId: "fixture" });
      const before = await context.state();
      const movementCount = (await transfers()).length;
      await expect(replen.createAndExecuteReplen(101, 200, "picker", { ...operation(), preferredSourceLocationId: 300, minDestinationQty: 1 })).rejects.toThrow();
      expect(await context.state()).toEqual(before);
      expect(await transfers()).toHaveLength(movementCount);
    });
    it("uses only the configured feeder even when another reserve has stock", async () => {
      const replen = owner();
      expect(await replen.listEligibleReplenSources(101, 201, 1)).toEqual([]);
      expect(await replen.checkReplenNeeded(101, 201, {forceWhenAtOrBelowZero:true,minDestinationQty:1})).toMatchObject({needed:true,stockout:true});
      const before = await context.state();
      await expect(replen.createAndExecuteReplen(101, 201, "picker", {...operation(), forceWhenAtOrBelowZero:true, preferredSourceLocationId:100, minDestinationQty:1})).rejects.toThrow("designated replenishment bin");
      expect(await context.state()).toEqual(before);
      expect(await transfers()).toHaveLength(0);
      await inventory.transfer({commandKey:"fixture-fill-designated",productVariantId:101,fromLocationId:100,toLocationId:300,qty:1,userId:"fixture"});
      expect(await replen.listEligibleReplenSources(101,201,1)).toEqual([expect.objectContaining({locationId:300,variantId:101})]);
      const input={...operation(),preferredSourceLocationId:300,minDestinationQty:1,forceWhenAtOrBelowZero:true};
      const result=await replen.createAndExecuteReplen(101,201,"picker",input);
      expect(result).toMatchObject({task:{fromLocationId:300,toLocationId:201,status:"completed"},moved:5});
      const posted=await context.state();
      expect(await replen.createAndExecuteReplen(101,201,"picker",input)).toMatchObject({task:{id:result!.task.id}});
      expect(await context.state()).toEqual(posted);
      await expect(replen.createAndExecuteReplen(101,201,"picker",{...input,preferredSourceLocationId:100})).rejects.toThrow("different input");
      expect(await context.state()).toEqual(posted);
    });
    it("retains the existing task when the displayed alternative is empty", async () => {
      const taskId=await seedTask({sourceQuantity:1,targetQuantity:5});
      const before=await context.state();
      const taskBefore=await readTask(taskId);
      await expect(owner().createAndExecuteReplen(101,200,"picker",{...operation(),preferredSourceLocationId:300,minDestinationQty:1})).rejects.toThrow("designated replenishment bin");
      expect(await readTask(taskId)).toEqual(taskBefore);
      expect(await context.state()).toEqual(before);
      expect(await transfers()).toHaveLength(0);
    });
    async function preparedReplenishment(sourceLocationId=100) {
      await context.pool.query(readFileSync("migrations/900000091000022290001_online_picker_assignment_fence.sql","utf8"));
      await context.pool.query("UPDATE wms.orders SET assigned_picker_id='picker',started_at=now(),warehouse_status='in_progress' WHERE id=1");
      await context.pool.query("UPDATE wms.order_items SET name='Fixture pack',unit_price_cents=100,paid_price_cents=100,total_price_cents=600,zone='P' WHERE id=11");
      const key=pickingCommandKey("pick",randomUUID());
      const prepared=await preparePickingCommand(orm as any,key,{action:"pick",itemId:11,actor:"picker",params:{status:"in_progress",pickedQuantity:3,warehouseLocationId:200,replenSourceLocationId:sourceLocationId}},clock,"picker");
      expect(prepared.assignment_revision).toBeDefined();
      return {operationKey:key+":pre-replen",orderId:1,orderItemId:11,triggeredBy:"pick_shortage_full_case",preferredSourceLocationId:sourceLocationId,forceWhenAtOrBelowZero:true,minDestinationQty:1};
    }
    it.each([
      ["reassignment", "UPDATE wms.orders SET assigned_picker_id='other',started_at=now() WHERE id=1", "picking_assignment_changed"],
      ["order hold", "UPDATE wms.orders SET on_hold=1 WHERE id=1", "order_on_hold"],
      ["changed line", "UPDATE wms.order_items SET quantity=7 WHERE id=11", "picker_replenishment_line_changed"],
    ])("rejects stale picker pre-replenishment after %s without moving stock", async (_case, change, reason) => {
      const input=await preparedReplenishment();
      await context.pool.query(change);
      const before=await context.state();
      await expect(owner().createAndExecuteReplen(101,200,"picker",input)).rejects.toMatchObject({context:{reason}});
      expect(await context.state()).toEqual(before);
      expect(await transfers()).toHaveLength(0);
    });
    it.each([100,300])("stale picker cannot mutate a shared pending task, requested source %s", async (source) => {
      const taskId=await seedTask({sourceQuantity:1,targetQuantity:5});
      if (source===300) {
        await inventory.transfer({commandKey:"fixture-fill-alt-reserve",productVariantId:101,fromLocationId:100,toLocationId:300,qty:1,userId:"fixture"});
      }
      const input=await preparedReplenishment(source);
      await context.pool.query("UPDATE wms.orders SET assigned_picker_id='other',started_at=now() WHERE id=1");
      const taskBefore=await readTask(taskId), before=await context.state(), count=(await transfers()).length;
      const triggerBefore=(await context.pool.query("SELECT * FROM inventory.replen_trigger_receipts")).rows;
      await expect(owner().createAndExecuteReplen(101,200,"picker",input)).rejects.toMatchObject({context:{reason:"picking_assignment_changed"}});
      expect(await readTask(taskId)).toEqual(taskBefore);
      expect((await context.pool.query("SELECT * FROM inventory.replen_trigger_receipts")).rows).toEqual(triggerBefore);
      expect(await context.state()).toEqual(before);
      expect(await transfers()).toHaveLength(count);
      await expect(owner().executeTask(taskId,"inventory-owner")).resolves.toEqual({moved:5});
      expect(await transfers()).toHaveLength(count+1);
      await expect(owner().executeTask(taskId,"inventory-owner")).resolves.toEqual({moved:5});
      expect(await transfers()).toHaveLength(count+1);
    });
    it.each([100,300])("current picker may reuse a shared pending task for admitted source %s once", async (source) => {
      const taskId=await seedTask({sourceQuantity:1,targetQuantity:5});
      if (source===300) await inventory.transfer({commandKey:"fixture-fill-current-alt",productVariantId:101,fromLocationId:100,toLocationId:300,qty:1,userId:"fixture"});
      const input=await preparedReplenishment(source), count=(await transfers()).length;
      const result=await owner().createAndExecuteReplen(101,200,"picker",input);
      expect(result).toMatchObject({task:{id:taskId,fromLocationId:source,status:"completed"},moved:5});
      expect(await transfers()).toHaveLength(count+1);
      expect(await owner().createAndExecuteReplen(101,200,"picker",input)).toMatchObject({task:{id:taskId},moved:5});
      expect(await transfers()).toHaveLength(count+1);
    });
    it("does not fail a shared task if assignment changes after the authorized trigger decision", async () => {
      const taskId=await seedTask({sourceQuantity:1,targetQuantity:5});
      const input=await preparedReplenishment();
      const authority=new PostgresTransformationExecutionAuthorityRepository(orm);
      const pin=authority.pinRuntime.bind(authority);
      let atPin!:()=>void, resume!:()=>void;
      const reached=new Promise<void>(resolve=>{atPin=resolve;});
      const allow=new Promise<void>(resolve=>{resume=resolve;});
      vi.spyOn(authority,"pinRuntime").mockImplementation(async (...args)=>{const pinned=await pin(...args);atPin();await allow;return pinned;});
      const replen=new ReplenishmentUseCases(orm as any,inventory,clock,authority);
      const before=await context.state(), taskBefore=await readTask(taskId);
      const pending=replen.createAndExecuteReplen(101,200,"picker",input);
      const rejected=expect(pending).rejects.toMatchObject({context:{reason:"picking_assignment_changed"}});
      try {
        await Promise.race([reached,pending.then(()=>{throw new Error("Replenishment finished before pin barrier");})]);
        await context.pool.query("UPDATE wms.orders SET assigned_picker_id='other',started_at=now() WHERE id=1");
        resume(); await rejected;
        expect(await context.state()).toEqual(before);
        expect(await readTask(taskId)).toEqual(taskBefore);
        expect(await transfers()).toHaveLength(0);
        await expect(owner().executeTask(taskId,"inventory-owner")).resolves.toEqual({moved:5});
        expect(await transfers()).toHaveLength(1);
      } finally {resume(); await pending.catch(()=>{});}
    });
    it("commits a current picker replenishment once and replays its receipt after a handoff", async () => {
      const input=await preparedReplenishment();
      const result=await owner().createAndExecuteReplen(101,200,"picker",input);
      expect(result).toMatchObject({task:{status:"completed",fromLocationId:100,toLocationId:200},moved:5});
      await context.pool.query("UPDATE wms.orders SET assigned_picker_id='other',started_at=now() WHERE id=1");
      const before=await context.state();
      expect(await owner().createAndExecuteReplen(101,200,"picker",input)).toMatchObject({task:{id:result!.task.id},moved:5});
      expect(await context.state()).toEqual(before);
      expect(await transfers()).toHaveLength(1);
    });
    it("rechecks the assignment at movement admission even if the preliminary command check passed", async () => {
      const input=await preparedReplenishment();
      const authority=new PostgresTransformationExecutionAuthorityRepository(orm);
      const pin=authority.pinRuntime.bind(authority);
      let atPin!:()=>void, resume!:()=>void;
      const reached=new Promise<void>(resolve=>{atPin=resolve;});
      const allow=new Promise<void>(resolve=>{resume=resolve;});
      vi.spyOn(authority,"pinRuntime").mockImplementation(async (...args)=>{const pinned=await pin(...args);atPin();await allow;return pinned;});
      const replen=new ReplenishmentUseCases(orm as any,inventory,clock,authority);
      const before=await context.state();
      const pending=replen.createAndExecuteReplen(101,200,"picker",input);
      // Install the rejection handler immediately; the assertion still verifies the actual failure.
      const rejected=expect(pending).rejects.toMatchObject({context:{reason:"picking_assignment_changed"}});
      try {
        await Promise.race([reached,pending.then(()=>{throw new Error("Replenishment finished before pin barrier");})]);
        await context.pool.query("UPDATE wms.orders SET assigned_picker_id='other',started_at=now() WHERE id=1");
        resume(); await rejected;
        expect(await context.state()).toEqual(before);
        expect(await transfers()).toHaveLength(0);
      } finally {resume(); await pending.catch(()=>{});}
    });
    it("holds the WMS assignment lock through the actual replenishment movement and receipt commit", async () => {
      const input=await preparedReplenishment();
      let atMovement!:()=>void, resume!:()=>void;
      const reached=new Promise<void>(resolve=>{atMovement=resolve;});
      const allow=new Promise<void>(resolve=>{resume=resolve;});
      const realWithTx=inventory.withTx.bind(inventory);
      const spy=vi.spyOn(inventory,"withTx").mockImplementation(tx=>{
        const scoped=realWithTx(tx);
        const move=scoped.executeReplenishmentMove.bind(scoped);
        vi.spyOn(scoped,"executeReplenishmentMove").mockImplementation(async args=>{atMovement();await allow;return move(args);});
        return scoped;
      });
      const replenishing=owner().createAndExecuteReplen(101,200,"picker",input);
      let contender: PoolClient | undefined;
      let reassign: Promise<unknown>|undefined;
      try {
        await Promise.race([reached,replenishing.then(()=>{throw new Error("Replenishment did not reach the movement barrier");})]);
        contender=await context.pool.connect();
        await contender.query("SET application_name='replen-assignment-contender'");
        reassign=contender.query("UPDATE wms.orders SET assigned_picker_id='other',started_at=now() WHERE id=1");
        await expect.poll(async()=>Number((await context.pool.query("SELECT count(*) AS n FROM pg_stat_activity WHERE application_name='replen-assignment-contender' AND wait_event_type='Lock'")).rows[0].n)).toBe(1);
        resume();
        const result=await replenishing; await reassign;
        expect(result).toMatchObject({task:{status:"completed"},moved:5});
        expect(await transfers()).toHaveLength(1);
        expect((await context.pool.query("SELECT assigned_picker_id FROM wms.orders WHERE id=1")).rows[0].assigned_picker_id).toBe("other");
      } finally {resume();await replenishing.catch(()=>{});await reassign?.catch(()=>{});contender?.release();spy.mockRestore();}
    });
    it("does not recover a pending picker replenishment after assignment release and reclaim", async () => {
      const input=await preparedReplenishment();
      await context.pool.query(`CREATE FUNCTION inventory.abort_picker_replen() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'temporary picker replen abort' USING ERRCODE='40001'; END $$;
        CREATE TRIGGER abort_picker_replen BEFORE INSERT ON inventory.replen_followups FOR EACH ROW EXECUTE FUNCTION inventory.abort_picker_replen()`);
      await expect(owner().createAndExecuteReplen(101,200,"picker",input)).rejects.toThrow("temporary picker replen abort");
      const taskId=(await context.pool.query("SELECT id FROM inventory.replen_tasks WHERE operation_key=$1",[input.operationKey])).rows[0].id;
      expect(await readTask(taskId)).toMatchObject({status:"pending",qty_completed:0});
      await context.pool.query("DROP TRIGGER abort_picker_replen ON inventory.replen_followups; UPDATE wms.orders SET assigned_picker_id=NULL, started_at=NULL, warehouse_status='ready' WHERE id=1; UPDATE wms.orders SET assigned_picker_id='picker', started_at=now(), warehouse_status='in_progress' WHERE id=1");
      const before=await context.state();
      await owner().recoverReplenishmentFollowups();
      expect(await context.state()).toEqual(before);
      expect(await transfers()).toHaveLength(0);
      expect(await readTask(taskId)).toMatchObject({status:"cancelled",qty_completed:0,exception_reason:"stale_picker_admission"});
      // The previous request remains in history, but does not strand the new picker.
      const newKey=pickingCommandKey("pick",randomUUID());
      await preparePickingCommand(orm as any,newKey,{action:"pick",itemId:11,actor:"picker",params:{status:"in_progress",pickedQuantity:3,warehouseLocationId:200,replenSourceLocationId:100}},clock,"picker");
      const replacement=await owner().createAndExecuteReplen(101,200,"picker",{...input,operationKey:newKey+":pre-replen"});
      expect(replacement).toMatchObject({task:{status:"completed"},moved:5});
      expect(replacement!.task.id).not.toBe(taskId);
      expect(await transfers()).toHaveLength(1);
    });
    it("serializes simultaneous executions and command replay without a second movement", async () => {
      const id = await seedTask();
      const results = await Promise.allSettled([
        owner().executeTask(id, "picker"),
        owner().executeTask(id, "worker"),
      ]);
      expect(
        results.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(2);
      expect(await transfers()).toHaveLength(1);
      const before = await context.state();
      expect(await owner().executeTask(id, "picker")).toEqual({ moved: 10 });
      expect(await context.state()).toEqual(before);
    });
    it("rolls levels, FIFO costs and journal back after a real serialization abort and recovers after restart", async () => {
      const id = await seedTask();
      const before = await context.state();
      await context.pool
        .query(`CREATE FUNCTION inventory.abort_replen_intent() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'temporary serialization abort' USING ERRCODE='40001'; END $$;
      CREATE TRIGGER abort_replen_intent BEFORE INSERT ON inventory.replen_followups FOR EACH ROW EXECUTE FUNCTION inventory.abort_replen_intent()`);
      await expect(owner().executeTask(id, "picker")).rejects.toThrow(
        "temporary serialization abort",
      );
      expect(await context.state()).toEqual(before);
      expect(await transfers()).toHaveLength(0);
      expect(await readTask(id)).toMatchObject({
        status: "pending",
        qty_completed: 0,
        exception_reason: "execution_retry_pending",
      });
      expect(
        (
          await context.pool.query(
            "SELECT context FROM public.audit_events WHERE action='inventory.replen_execution_failed'",
          )
        ).rows[0].context,
      ).toMatchObject({ code: "40001", retryable: true });
      await context.pool.query(
        "DROP TRIGGER abort_replen_intent ON inventory.replen_followups",
      );
      await owner().recoverReplenishmentFollowups();
      expect(await readTask(id)).toMatchObject({
        status: "completed",
        qty_completed: 10,
        exception_reason: null,
      });
      expect(await transfers()).toHaveLength(1);
    });
    it("keeps a real lock timeout executable for a later worker pass", async () => {
      const id = await seedTask();
      const locker = await context.pool.connect();
      const dedicatedUrl = context.database.connectionString;
      if (!dedicatedUrl)
        throw new Error("Fixture database connection is missing");
      const timedPool = new Pool({
        connectionString: dedicatedUrl,
        options: "-c lock_timeout=100ms",
        max: 1,
      });
      const before = await context.state();
      try {
        await locker.query("BEGIN");
        await locker.query(
          "SELECT id FROM inventory.replen_tasks WHERE id=$1 FOR UPDATE",
          [id],
        );
        const timedOrm = drizzle(timedPool, { schema });
        const timedInventory = new InventoryUseCases(
          timedOrm as any,
          createInventoryMethods(timedOrm),
          createInventoryLotService(timedOrm),
          undefined,
          clock,
        );
        const timedOwner = new ReplenishmentUseCases(
          timedOrm as any,
          timedInventory,
          clock,
          new PostgresTransformationExecutionAuthorityRepository(timedOrm),
        );
        // The row lock also prevents failure metadata being saved. Durable pending
        // intent must survive that outage without depending on the audit write.
        await expect(
          timedOwner.executeTask(id, "picker"),
        ).rejects.toMatchObject({ code: "55P03" });
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
        await timedPool.end();
      }
      expect(await context.state()).toEqual(before);
      expect(await readTask(id)).toMatchObject({
        status: "pending",
        qty_completed: 0,
      });
      await owner().recoverReplenishmentFollowups();
      expect(await readTask(id)).toMatchObject({
        status: "completed",
        qty_completed: 10,
      });
      expect(await transfers()).toHaveLength(1);
    });
    it("advances a frozen inline dependency before publication failure and retries delivery without moving twice", async () => {
      const parent = await seedTask();
      const child = await seedTask({ status: "blocked", dependsOn: parent });
      let offline = true;
      publication.mockImplementation(async () => {
        if (offline) throw new Error("channel publication offline");
      });
      expect(await owner().executeTask(parent, "picker")).toEqual({
        moved: 10,
      });
      expect(await readTask(child)).toMatchObject({
        status: "completed",
        qty_completed: 10,
      });
      expect(await transfers()).toHaveLength(2);
      expect(
        (
          await context.pool.query(
            "SELECT completed_at,last_error FROM inventory.replen_followups ORDER BY task_id",
          )
        ).rows,
      ).toEqual([
        { completed_at: null, last_error: "channel publication offline" },
        { completed_at: null, last_error: "channel publication offline" },
      ]);
      const before = await context.state();
      offline = false;
      await owner().recoverReplenishmentFollowups();
      expect(await context.state()).toEqual(before);
      expect(
        (
          await context.pool.query(
            "SELECT count(*)::int AS pending FROM inventory.replen_followups WHERE completed_at IS NULL",
          )
        ).rows[0].pending,
      ).toBe(0);
    });
    it("blocks inconsistent frozen units rather than retrying past an integrity guard", async () => {
      const id = await seedTask({ targetQuantity: 11 });
      const before = await context.state();
      await expect(owner().executeTask(id, "picker")).rejects.toThrow();
      expect(await readTask(id)).toMatchObject({
        status: "blocked",
        exception_reason: "execute_failed",
        qty_completed: 0,
      });
      await owner().recoverReplenishmentFollowups();
      await owner().reevaluateReplenForProduct(20);
      expect(await context.state()).toEqual(before);
      expect(await transfers()).toHaveLength(0);
      expect(await readTask(id)).toMatchObject({
        status: "blocked",
        exception_reason: "execute_failed",
        qty_target_units: 11,
      });
    });
    it("recovers an uncertain committed outcome through its task receipt without blocking or posting again", async () => {
      const id = await seedTask();
      const original = orm.transaction.bind(orm);
      vi.spyOn(orm, "transaction").mockImplementationOnce(async (work) => {
        await original(work);
        throw Object.assign(new Error("connection lost after COMMIT"), {
          code: "ECONNRESET",
        });
      });
      await expect(owner().executeTask(id, "picker")).rejects.toMatchObject({
        code: "ECONNRESET",
      });
      expect(await readTask(id)).toMatchObject({
        status: "completed",
        qty_completed: 10,
        exception_reason: null,
      });
      const before = await context.state();
      await owner().recoverReplenishmentFollowups();
      expect(await owner().executeTask(id, "picker")).toEqual({ moved: 10 });
      expect(await context.state()).toEqual(before);
      expect(await transfers()).toHaveLength(1);
      expect(
        (
          await context.pool.query(
            "SELECT completed_at FROM inventory.replen_followups WHERE task_id=$1",
            [id],
          )
        ).rows[0].completed_at,
      ).toBeInstanceOf(Date);
    });
    it("does not recover a pending child before its queued parent completes", async () => {
      const parent = await seedTask();
      await context.pool.query(
        "UPDATE inventory.replen_tasks SET execution_mode='queue' WHERE id=$1",
        [parent],
      );
      const child = await seedTask({ dependsOn: parent });
      await owner().recoverReplenishmentFollowups();
      expect(await transfers()).toHaveLength(0);
      expect(await readTask(child)).toMatchObject({
        status: "pending",
        qty_completed: 0,
      });
      await owner().executeTask(parent, "picker");
      expect(await readTask(child)).toMatchObject({
        status: "completed",
        qty_completed: 10,
      });
      expect(await transfers()).toHaveLength(2);
    });
    it("persists restart recovery for new automatic tasks without a caller command key", async () => {
      await context.pool
        .query(`CREATE FUNCTION inventory.abort_new_inline() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'temporary abort' USING ERRCODE='40001'; END $$;
      CREATE TRIGGER abort_new_inline BEFORE INSERT ON inventory.replen_followups FOR EACH ROW EXECUTE FUNCTION inventory.abort_new_inline()`);
      await expect(
        owner().createAndExecuteReplen(101, 200, "picker"),
      ).rejects.toThrow("temporary abort");
      const task = (
        await context.pool.query("SELECT * FROM inventory.replen_tasks")
      ).rows[0];
      expect(task).toMatchObject({
        status: "pending",
        exception_reason: "execution_retry_pending",
        operation_key: `replen:auto:${task.id}`,
      });
      expect(await transfers()).toHaveLength(0);
      await context.pool.query(
        "DROP TRIGGER abort_new_inline ON inventory.replen_followups",
      );
      await owner().recoverReplenishmentFollowups();
      expect(await readTask(task.id)).toMatchObject({
        status: "completed",
        qty_completed: 5,
      });
      expect(await transfers()).toHaveLength(1);
    });
    it("leaves historical commandless tasks outside automatic restart recovery", async () => {
      const id = await seedTask();
      await context.pool.query(
        "UPDATE inventory.replen_tasks SET operation_key=NULL WHERE id=$1",
        [id],
      );
      const before = await context.state();
      await owner().recoverReplenishmentFollowups();
      expect(await context.state()).toEqual(before);
      expect(await readTask(id)).toMatchObject({
        status: "pending",
        qty_completed: 0,
        operation_key: null,
      });
      expect(await transfers()).toHaveLength(0);
    });
  },
);


suite("picker stock observations with actual WMS admission and inventory quantity owners", () => {
    let context: QuantityLedgerTestContext;
    let orm: ReturnType<typeof drizzle<typeof schema>>;
    let inventory: InventoryUseCases;
    let inventoryStorage:ReturnType<typeof createInventoryMethods>;
    beforeEach(async () => {
      context=await createQuantityLedgerTestContext(url,disposable);
      await prepareQuantityLotCreationMetadata(context.pool);
      await installWarehouseOperationMigration(context.pool,[schema.productVariants,schema.warehouseLocations,schema.productLocations,schema.locationReplenConfig,schema.replenRules,schema.replenTierDefaults,schema.warehouseSettings,schema.cycleCounts,schema.cycleCountItems]);
      await context.pool.query(readFileSync("migrations/900000091000022290001_online_picker_assignment_fence.sql","utf8"));
      await context.pool.query(readFileSync("migrations/900000097000022670001_current_short_pick_receipts.sql","utf8"));
      await context.pool.query(`UPDATE inventory.inventory_lots SET unit_cost_mills=5000,po_unit_cost_mills=5000,total_unit_cost_mills=5000 WHERE id=4;
        UPDATE oms.order_item_costs SET unit_cost_mills=5000,total_cost_mills=10000 WHERE id=9;
        UPDATE warehouse.warehouse_locations SET is_pickable=1,is_active=1,location_type='pick',code='PICK' WHERE id=100;
        UPDATE catalog.product_variants SET is_active=true,requires_shipping=true,track_inventory=true WHERE id=101;
        INSERT INTO warehouse.warehouse_locations(id,warehouse_id,code,is_active,is_pickable,location_type) VALUES(200,1,'OTHER',1,1,'pick'),(300,1,'SHORT-RESERVE',1,0,'reserve');
        UPDATE warehouse.warehouse_locations SET parent_location_id=300 WHERE id=100;
        INSERT INTO warehouse.product_locations(id,product_variant_id,warehouse_location_id,name,location) VALUES(7,101,100,'Short pick face','PICK');
        INSERT INTO inventory.warehouse_settings(warehouse_id,warehouse_code,replen_mode) VALUES(1,'MAIN','inline');
        INSERT INTO inventory.replen_rules(product_id,pick_product_variant_id,source_product_variant_id,trigger_value,max_qty,replen_method,source_location_type,auto_replen)
          VALUES(20,101,101,0,2,'full_case','reserve',0);
        ALTER TABLE inventory.inventory_levels ALTER COLUMN variant_qty SET DEFAULT 0;
        ALTER TABLE inventory.inventory_levels ALTER COLUMN reserved_qty SET DEFAULT 0;
        ALTER TABLE inventory.inventory_levels ALTER COLUMN picked_qty SET DEFAULT 0;
        ALTER TABLE inventory.inventory_levels ALTER COLUMN packed_qty SET DEFAULT 0;
        ALTER TABLE inventory.inventory_levels ALTER COLUMN backorder_qty SET DEFAULT 0;`);
      await context.open();
      await context.pool.query(`UPDATE wms.orders SET assigned_picker_id='picker',started_at=now(),warehouse_status='in_progress' WHERE id=1;
        UPDATE wms.order_items SET name='Fixture pack',unit_price_cents=100,paid_price_cents=100,total_price_cents=2500,zone='P',
        quantity=25,status='in_progress',location='PICK',catalog_product_id=20,inventory_tracking=true WHERE id=11`);
      orm=drizzle(context.pool,{schema});
      inventoryStorage=createInventoryMethods(orm);
      inventory=new InventoryUseCases(orm as any,inventoryStorage,createInventoryLotService(orm),undefined,clock);
    },30000);
    afterEach(async()=>{await context?.close();});
    async function prepareFoundStock(confirmFoundOnShelf = true, warehouseLocationId = 100, originalObservation?: any) {
      const assignmentRevision = (await context.pool.query("SELECT wms.current_order_picking_assignment_revision(1) AS revision")).rows[0].revision;
      const observation = {
        orderId:1,orderItemId:11,productVariantId:101,warehouseLocationId:100,sku:"P5",locationCode:"PICK",
        systemQty:20,lineQuantity:25,previousFulfilledQuantity:0,previousPickedQuantity:2,targetPickedQuantity:24,assignmentRevision,
      };
      const key=pickingCommandKey("pick",randomUUID());
      const params={status:"in_progress",pickedQuantity:24,warehouseLocationId,confirmFoundOnShelf,pickMethod:"manual",userId:"picker",
        ...(confirmFoundOnShelf && originalObservation !== null ? {foundOnShelfObservation:originalObservation??observation} : {})};
      const prepared=await preparePickingCommand(orm as any,key,{action:"pick",itemId:11,actor:"picker",params},clock,"picker");
      const storage={
        getProductVariantById:async(id:number)=>(await orm.select().from(schema.productVariants).where(eq(schema.productVariants.id,id)))[0],
        getInventoryLevelsByProductVariantId:(id:number)=>inventory.getLevelsByVariant(id),
        getAllWarehouseLocations:async()=>orm.select().from(schema.warehouseLocations),
      };
      const picker=new PickingUseCases(orm as any,inventory as any,{} as any,storage as any);
      // The stock adjustment and assignment owner are real. Stub only the
      // subsequent canonical claim writer at its real assignment admission.
      const claimPick=vi.fn(async()=>{await assertCurrentPickingAssignment(orm as any,1,prepared.assignment_revision!);throw new Error("fixture stops after admission");});
      const runtime={getLatestClaim:async()=>({claimId:"1",revision:1,status:"active",plan:{lines:[],operations:[],resourceClaims:[]}}),
        getClaimLinePickMovementCursor:async()=>0,canonical:{pickClaimLine:claimPick}};
      const run=()=> (picker as any).applyCanonicalPickProgress(runtime,{
        ...params, commandKey:key,pickingAssignmentRevision:prepared.assignment_revision,
        itemId:11,beforeItem:prepared.before_item,effectivePickedQuantity:24,warehouseId:1,
      });
      const adjustment={commandKey:key+":found-on-shelf-adjustment",productVariantId:101,warehouseLocationId:100,qtyDelta:2,
        reason:"Fixture confirmed count",userId:"picker",pickerFoundStock:{commandKey:key,orderId:1,orderItemId:11,expectedOnHand:20}};
      return {key,run,claimPick,adjustment,observation};
    }
    function createShortPicker() {
      const order = {id:1,orderNumber:"fixture",warehouseId:1,warehouseStatus:"in_progress",onHold:0};
      const storage = {
        getProductVariantBySku:async(sku:string)=>(await orm.select().from(schema.productVariants).where(eq(schema.productVariants.sku,sku)))[0],
        getProductVariantById:async(id:number)=>(await orm.select().from(schema.productVariants).where(eq(schema.productVariants.id,id)))[0],
        getInventoryLevelsByProductVariantId:(id:number)=>inventory.getLevelsByVariant(id),
        getAllWarehouseLocations:async()=>orm.select().from(schema.warehouseLocations),
        getOrderById:async()=>order,
        getOrderItemById:async(id:number)=>(await orm.select().from(schema.orderItems).where(eq(schema.orderItems.id,id)))[0],
      };
      const replenishment = {ensureQueuedReplenForShortPick:vi.fn(async()=>null)};
      const reservation={releaseOrderItemReservation:vi.fn(async()=>undefined)};
      const picker = new PickingUseCases(orm as any,inventory as any,replenishment as any,storage as any,undefined,undefined,false,undefined,undefined,clock,reservation as any);
      return {picker,order,replenishment,storage,reservation};
    }
    async function prepareShortPick(warehouseLocationId?: number) {
      const key = pickingCommandKey("pick", randomUUID());
      const params = {status:"short",pickedQuantity:2,warehouseLocationId,shortReason:"out_of_stock",pickMethod:"short",userId:"picker"};
      const prepared = await preparePickingCommand(orm as any,key,{action:"pick",itemId:11,actor:"picker",params},clock,"picker");
      const {picker,order,replenishment,storage,reservation}=createShortPicker();
      // Simulate an already-committed receipt, including ones recorded before
      // the source guard was installed. The real WMS writer commits the line.
      const committed=await (picker as any).persistWmsOnlyPickProgress({
        ...params,commandKey:key,pickingAssignmentRevision:prepared.assignment_revision,itemId:11,
        beforeItem:prepared.before_item,effectivePickedQuantity:2,
      });
      const inventoryCtx={} as any;
      return {
        key,order,item:committed.item,inventoryCtx,replenishment,storage,reservation,
        reconcile:()=> (picker as any).recordShortPickDiscrepancyAndHold({
          ...params,commandKey:key,beforeItem:prepared.before_item,item:committed.item,order,inventoryCtx,
        }),
        queue:()=> (picker as any).queueShortPickReplen({
          item:committed.item,order,warehouseLocationId,userId:"picker",operationKey:key+":short-replen",commandKey:key,
        }),
      };
    }
    const realShortReplen=()=>new ReplenishmentUseCases(orm as any,inventory,clock,new PostgresTransformationExecutionAuthorityRepository(orm));
    const shortReplenContext=(key:string)=>({operationKey:key+":short-replen",orderId:1,orderItemId:11,blocksShipment:false});
    const taskEvidence=async()=> (await context.pool.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM inventory.replen_tasks t) AS tasks,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY operation_key) FROM inventory.replen_trigger_receipts r) AS triggers`)).rows[0];
    async function stockShortReserve(){
      await inventory.adjustInventory({commandKey:"fixture-short-reserve",productVariantId:101,warehouseLocationId:300,qtyDelta:10,reason:"Designated reserve stock",userId:"counter"});
    }
    it("queues actual designated-source work for the current short receipt and replays its existing decision",async()=>{
      await stockShortReserve();
      const short=await prepareShortPick(100);
      const owner=realShortReplen();
      const result=await owner.ensureQueuedReplenForShortPick(101,100,"picker",shortReplenContext(short.key));
      expect(result?.task).toMatchObject({fromLocationId:300,toLocationId:100,pickProductVariantId:101,status:"pending",executionMode:"queue"});
      const after=await taskEvidence();
      await context.pool.query("UPDATE wms.order_items SET status='in_progress',short_reason=NULL WHERE id=11");
      const replay=await owner.ensureQueuedReplenForShortPick(101,100,"picker",shortReplenContext(short.key));
      expect(replay?.task.id).toBe(result?.task.id);
      expect(await taskEvidence()).toEqual(after);
    });
    it("rejects a stale committed short at the task owner even when it already passed an earlier WMS read",async()=>{
      await stockShortReserve();
      const short=await prepareShortPick(100);
      const before=await taskEvidence();
      await context.pool.query("UPDATE wms.order_items SET status='in_progress',short_reason=NULL WHERE id=11");
      await expect(realShortReplen().ensureQueuedReplenForShortPick(101,100,"picker",shortReplenContext(short.key)))
        .rejects.toMatchObject({context:{reason:"short_pick_receipt_stale"}});
      expect(await taskEvidence()).toEqual(before);
    });
    it("invalidates the older receipt across same-state short/reopen/short even with the same clock",async()=>{
      await stockShortReserve();
      const first=await prepareShortPick(100);
      await context.pool.query("UPDATE wms.order_items SET status='in_progress',short_reason=NULL WHERE id=11");
      const second=await prepareShortPick(100);
      expect(second.key).not.toBe(first.key);
      expect(second.item).toMatchObject({status:first.item.status,pickedQuantity:first.item.pickedQuantity,shortReason:first.item.shortReason,location:first.item.location});
      expect((await context.pool.query("SELECT command_key FROM wms.current_short_pick_receipts WHERE order_item_id=11")).rows[0].command_key).toBe(second.key);
      const before=await taskEvidence();
      await expect(realShortReplen().ensureQueuedReplenForShortPick(101,100,"picker",shortReplenContext(first.key)))
        .rejects.toMatchObject({context:{reason:"short_pick_receipt_stale"}});
      expect(await taskEvidence()).toEqual(before);
      expect((await realShortReplen().ensureQueuedReplenForShortPick(101,100,"picker",shortReplenContext(second.key)))?.task.fromLocationId).toBe(300);
    });
    it("rejects old-writer same-state ABA without a new receipt marker, but a rolled-back reopen leaves the committed marker intact",async()=>{
      await stockShortReserve();
      const short=await prepareShortPick(100);
      const session=await context.pool.connect();
      try{
        await session.query("BEGIN");
        await session.query("UPDATE wms.order_items SET status='in_progress',short_reason=NULL WHERE id=11");
        expect((await session.query("SELECT command_key FROM wms.current_short_pick_receipts WHERE order_item_id=11")).rows).toHaveLength(0);
        await session.query("ROLLBACK");
      }finally{session.release();}
      expect((await context.pool.query("SELECT command_key FROM wms.current_short_pick_receipts WHERE order_item_id=11")).rows[0].command_key).toBe(short.key);
      await context.pool.query("UPDATE wms.order_items SET status='in_progress',short_reason=NULL WHERE id=11; UPDATE wms.order_items SET status='short',short_reason='out_of_stock' WHERE id=11");
      expect((await context.pool.query("SELECT command_key FROM wms.current_short_pick_receipts WHERE order_item_id=11")).rows).toHaveLength(0);
      const before=await taskEvidence();
      await expect(realShortReplen().ensureQueuedReplenForShortPick(101,100,"picker",shortReplenContext(short.key)))
        .rejects.toMatchObject({context:{reason:"short_pick_receipt_stale"}});
      expect(await taskEvidence()).toEqual(before);
    });
    it("does not bind or replan an existing shared task for a stale short",async()=>{
      await stockShortReserve();
      const short=await prepareShortPick(100);
      const owner=realShortReplen();
      const existing=await owner.ensureQueuedReplenForShortPick(101,100,"picker",{operationKey:"fixture-existing",orderId:1,orderItemId:11,blocksShipment:false});
      expect(existing?.task.fromLocationId).toBe(300);
      const before=await taskEvidence();
      await context.pool.query("UPDATE wms.order_items SET status='in_progress',short_reason=NULL WHERE id=11");
      await expect(owner.ensureQueuedReplenForShortPick(101,100,"picker",shortReplenContext(short.key)))
        .rejects.toMatchObject({context:{reason:"short_pick_receipt_stale"}});
      expect(await taskEvidence()).toEqual(before);
    });
    it("queues current short work without waiting behind an unrelated cost graph lock",async()=>{
      await stockShortReserve();
      const short=await prepareShortPick(100);
      const client=await context.pool.connect();
      try{
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext('inventory.cost_graph'),hashtext('version_1'))");
        const pending=realShortReplen().ensureQueuedReplenForShortPick(101,100,"picker",shortReplenContext(short.key));
        let timer:ReturnType<typeof setTimeout>|undefined;
        const first=await Promise.race([pending.then(result=>({result})),new Promise<{timeout:true}>(resolve=>{timer=setTimeout(()=>resolve({timeout:true}),2000);})]);
        if(timer)clearTimeout(timer);
        await client.query("ROLLBACK");
        const result=await pending;
        expect(first).not.toHaveProperty("timeout");
        expect(result?.task).toMatchObject({fromLocationId:300,toLocationId:100,status:"pending"});
      }finally{await client.query("ROLLBACK").catch(()=>{});client.release();}
    });
    it("does not bind a current short to a shared task from a non-designated bin",async()=>{
      await stockShortReserve();
      const short=await prepareShortPick(100);
      await context.pool.query(`INSERT INTO inventory.replen_tasks(from_location_id,to_location_id,warehouse_id,source_product_variant_id,pick_product_variant_id,
        product_id,qty_source_units,qty_target_units,replen_method,status,execution_mode,operation_key)
        VALUES(200,100,1,101,101,20,1,5,'full_case','pending','queue','other-source-task')`);
      const before=await taskEvidence();
      await expect(realShortReplen().ensureQueuedReplenForShortPick(101,100,"picker",shortReplenContext(short.key)))
        .rejects.toMatchObject({context:{reason:"replen_source_changed"}});
      expect(await taskEvidence()).toEqual(before);
    });
    it("detects a reopened short during task planning before inserting any task or trigger",async()=>{
      await stockShortReserve();
      const short=await prepareShortPick(100);
      const owner=realShortReplen(), original=owner.checkReplenNeeded.bind(owner);
      vi.spyOn(owner,"checkReplenNeeded").mockImplementationOnce(async(...args)=>{
        const guidance=await original(...args);
        expect(guidance.sourceLocationId).toBe(300);
        await context.pool.query("UPDATE wms.order_items SET status='in_progress',short_reason=NULL WHERE id=11");
        return guidance;
      });
      const before=await taskEvidence();
      await expect(owner.ensureQueuedReplenForShortPick(101,100,"picker",shortReplenContext(short.key)))
        .rejects.toMatchObject({context:{reason:"short_pick_receipt_stale"}});
      expect(await taskEvidence()).toEqual(before);
    });
    it("records current no-source decisions but rejects the same short key aimed at another bin",async()=>{
      const short=await prepareShortPick(100);
      const owner=realShortReplen(), before=await taskEvidence();
      await expect(owner.ensureQueuedReplenForShortPick(101,200,"picker",shortReplenContext(short.key)))
        .rejects.toMatchObject({context:{reason:"short_pick_receipt_stale"}});
      expect(await taskEvidence()).toEqual(before);
      expect(await owner.ensureQueuedReplenForShortPick(101,100,"picker",shortReplenContext(short.key))).toBeNull();
      const after=await taskEvidence();
      expect(after.triggers).toHaveLength(1);
      expect(after.triggers[0]).toMatchObject({operation_key:short.key+":short-replen",task_id:null});
      expect(after.tasks).toBeNull();
    });
    it("rejects a stale no-source short without persisting a no-work trigger",async()=>{
      const short=await prepareShortPick(100);
      const before=await taskEvidence();
      await context.pool.query("UPDATE wms.order_items SET status='in_progress',short_reason=NULL WHERE id=11");
      await expect(realShortReplen().ensureQueuedReplenForShortPick(101,100,"picker",shortReplenContext(short.key)))
        .rejects.toMatchObject({context:{reason:"short_pick_receipt_stale"}});
      expect(await taskEvidence()).toEqual(before);
    });
    it("rejects a new zero-movement short with an explicit bin different from its assigned pick face",async()=>{
      const {picker}=createShortPicker();
      const before=await context.state();
      await expect(picker.pickItem(11,{commandId:randomUUID(),status:"short",pickedQuantity:2,warehouseLocationId:200,
        shortReason:"out_of_stock",pickMethod:"short",userId:"picker"},"picker"))
        .rejects.toMatchObject({context:{reason:"short_pick_source_changed"}});
      expect(await context.state()).toEqual(before);
      expect((await context.pool.query("SELECT status,picked_quantity FROM wms.order_items WHERE id=11")).rows[0])
        .toEqual({status:"in_progress",picked_quantity:2});
    });
    it("does not zero or queue replenishment at an explicit short-pick bin other than the committed assigned bin",async()=>{
      await inventory.adjustInventory({commandKey:"fixture-other-bin-stock",productVariantId:101,warehouseLocationId:200,qtyDelta:5,reason:"Independent inventory at OTHER",userId:"counter"});
      const short=await prepareShortPick(200);
      expect(short.item).toMatchObject({status:"short",location:"PICK",pickedQuantity:2});
      const before=await context.state();
      await short.reconcile();
      expect(await context.state()).toEqual(before);
      await short.queue();
      expect(short.replenishment.ensureQueuedReplenForShortPick).not.toHaveBeenCalled();
    });
    it("preserves reserved and unreserved physical stock for a line-only short and still queues replenishment",async()=>{
      const short=await prepareShortPick(100);
      const before=await context.state();
      await short.reconcile();
      expect(await context.state()).toEqual(before);
      expect((await context.pool.query("SELECT variant_qty,reserved_qty FROM inventory.inventory_levels WHERE id=10")).rows[0])
        .toEqual({variant_qty:20,reserved_qty:3});
      expect(short.reservation.releaseOrderItemReservation).not.toHaveBeenCalled();
      expect((await context.pool.query("SELECT status,location_codes,counted_bins FROM inventory.cycle_counts")).rows)
        .toEqual([{status:"draft",location_codes:"PICK",counted_bins:0}]);
      expect((await context.pool.query("SELECT COUNT(*)::int AS n FROM inventory.cycle_count_items")).rows[0].n).toBe(0);
      expect(short.inventoryCtx.resolution).toMatchObject({autoResolved:false,reviewRequired:true,code:"short_pick_bin_count_queued"});
      const review=(await context.pool.query("SELECT metadata,qty_delta FROM wms.picking_logs WHERE action_type='short_pick_bin_count_review'")).rows[0];
      expect(review).toMatchObject({qty_delta:0,metadata:{observation:"line_shortage_not_physical_count",stockAdjustmentApplied:false,countStatus:"queued",systemQty:20}});
      await short.reconcile();
      expect((await context.pool.query("SELECT COUNT(*)::int AS n FROM inventory.cycle_counts")).rows[0].n).toBe(1);
      expect((await context.pool.query("SELECT COUNT(*)::int AS n FROM wms.picking_logs WHERE action_type='short_pick_bin_count_review'")).rows[0].n).toBe(1);
      await short.queue();
      expect(short.replenishment.ensureQueuedReplenForShortPick).toHaveBeenCalledWith(101,100,"picker",
        expect.objectContaining({orderId:1,orderItemId:11,operationKey:short.key+":short-replen"}));
    });
    it("reports a failed draft insert as pending, preserves stock, and records the later queued result on retry",async()=>{
      const short=await prepareShortPick(100);
      const before=await context.state();
      await context.pool.query(`CREATE FUNCTION inventory.fail_short_count() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture draft failed'; END $$;
        CREATE TRIGGER fail_short_count BEFORE INSERT ON inventory.cycle_counts FOR EACH ROW EXECUTE FUNCTION inventory.fail_short_count()`);
      await short.reconcile();
      expect(short.inventoryCtx.resolution).toMatchObject({autoResolved:false,reviewRequired:true,code:"short_pick_bin_count_pending"});
      expect(await context.state()).toEqual(before);
      expect((await context.pool.query("SELECT COUNT(*)::int AS n FROM inventory.cycle_counts")).rows[0].n).toBe(0);
      const reviews=async()=> (await context.pool.query("SELECT metadata,qty_delta FROM wms.picking_logs WHERE action_type='short_pick_bin_count_review' ORDER BY id")).rows;
      expect(await reviews()).toEqual([expect.objectContaining({qty_delta:0,metadata:expect.objectContaining({stockAdjustmentApplied:false,countStatus:"pending",cycleCountId:null})})]);
      await context.pool.query("DROP TRIGGER fail_short_count ON inventory.cycle_counts");
      await short.reconcile();
      expect(short.inventoryCtx.resolution.code).toBe("short_pick_bin_count_queued");
      expect(await context.state()).toEqual(before);
      expect(await reviews()).toEqual([
        expect.objectContaining({qty_delta:0,metadata:expect.objectContaining({countStatus:"pending"})}),
        expect.objectContaining({qty_delta:0,metadata:expect.objectContaining({countStatus:"queued",cycleCountId:expect.any(Number)})}),
      ]);
      // Read the real WMS command and log through its independent allowlisted
      // projection, not a reconstructed or test-supplied response.
      const projected=await readShortPickReviewEvidence(context.pool,1,[short.key]);
      expect(projected.truncated).toBe(false);
      expect(projected.reviews).toEqual([
        expect.objectContaining({operationId:short.key,orderItemId:11,variantId:101,locationId:100,
          systemQtyAtReview:20,observation:"line_shortage_not_physical_count",stockAdjustmentApplied:false,
          countRequestStatusAtReview:"queued",cycleCountId:expect.any(Number)}),
        expect.objectContaining({operationId:short.key,orderItemId:11,countRequestStatusAtReview:"pending",cycleCountId:null,stockAdjustmentApplied:false}),
      ]);
    });
    it("leaves actual same-order sibling and newer unrelated claim resources and lot allocations untouched",async()=>{
      await context.pool.query(`INSERT INTO wms.orders(id,order_number,warehouse_id,warehouse_status,on_hold) VALUES(2,'#OTHER',1,'ready',0);
        INSERT INTO wms.order_items(id,order_id,sku,name,location,product_id,catalog_product_id,inventory_tracking,
          quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping,unit_price_cents,paid_price_cents,total_price_cents,zone)
        VALUES(12,1,'P5','Sibling','PICK',101,20,true,4,0,0,'pending',false,1,100,100,400,'P'),
              (21,2,'P5','Other order','PICK',101,20,true,2,0,0,'pending',false,1,100,100,200,'P')`);
      const claimOwner = new PostgresCanonicalClaimInventoryRepository();
      await context.transaction(async client=>{
        for (const [orderId, lines] of [[1,[[11,3],[12,4]]],[2,[[21,2]]]] as const) {
          const key=`short-count-claim-${orderId}`;
          const lineAllocations=lines.map(([id,qty])=>({lineKey:`order-item:${id}`,targetVariantId:101,plannedQty:String(qty)}));
          const plan=claimPlanSchema.parse({requestKey:key,scope:{kind:"warehouse",warehouseId:1},status:"satisfied",
            lines:lineAllocations.map(line=>({...line,requestedQty:line.plannedQty,shortfallQty:"0"})),
            resourceClaims:lines.map(([id,qty])=>({lineKey:`order-item:${id}`,consumerOperationKey:null,warehouseId:1,
              warehouseLocationId:100,inventoryLevelId:10,sourceVariantId:101,claimedQty:String(qty)})),
            operations:[],fulfillmentGroups:[{groupKey:`${key}:1`,warehouseId:1,lineAllocations}],modelEvidence:[],blockers:[],snapshotFingerprint:"a".repeat(64)});
          const hash=createHash("sha256").update(JSON.stringify(plan)).digest("hex");
          const claimId=(await client.query(`INSERT INTO inventory.availability_claims(claim_key,order_id,revision,status,plan_status,scope_kind,scope_warehouse_id,
            activation_run_id,runtime_authority_revision,request_hash,plan_hash,snapshot_fingerprint,request_payload,plan_payload,model_evidence,requested_by,reason,reserved_at)
            SELECT $1,$2,1,'active','satisfied','warehouse',1,activation_run_id,revision,$3,$3,$4,$5,$5,'[]','picker','Fixture claim',$6
            FROM inventory.availability_runtime_authority RETURNING id`,[key,orderId,hash,plan.snapshotFingerprint,JSON.stringify(plan),new Date(clock().getTime()+orderId*1000)])).rows[0].id;
          for(const [itemId,qty] of lines){
            const lineId=(await client.query(`INSERT INTO inventory.availability_claim_lines(claim_id,line_key,order_item_id,target_variant_id,requested_qty,planned_qty,shortfall_qty)
              VALUES($1,$2,$3,101,$4,$4,0) RETURNING id`,[claimId,`order-item:${itemId}`,itemId,qty])).rows[0].id;
            const resourceId=(await client.query(`INSERT INTO inventory.availability_claim_resources(claim_id,claim_line_id,warehouse_id,warehouse_location_id,inventory_level_id,source_variant_id,claimed_qty)
              VALUES($1,$2,1,100,10,101,$3) RETURNING id`,[claimId,lineId,qty])).rows[0].id;
            // The original line already owns three reserved units in verified opening.
            // All extra reservations are posted by the actual canonical inventory owner.
            if(itemId===11){
              await client.query(`INSERT INTO inventory.availability_claim_lot_allocations(claim_id,claim_resource_id,inventory_lot_id,claimed_qty,unit_cost_mills,po_unit_cost_mills,packaging_unit_cost_mills,landed_unit_cost_mills)
                VALUES($1,$2,4,3,5000,5000,0,0)`,[claimId,resourceId]);
            }else{
              const allocations=await claimOwner.reserveResource({client,commandKey:`${key}:${itemId}`,claimId:BigInt(claimId),claimResourceId:BigInt(resourceId),
                inventoryLevelId:10,warehouseLocationId:100,sourceVariantId:101,claimedQty:qty,orderId,orderItemId:itemId,consumerOperationKey:null,actor:"fixture",occurredAt:clock()});
              for(const lot of allocations) await client.query(`INSERT INTO inventory.availability_claim_lot_allocations(claim_id,claim_resource_id,inventory_lot_id,claimed_qty,unit_cost_mills,po_unit_cost_mills,packaging_unit_cost_mills,landed_unit_cost_mills)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[claimId,resourceId,lot.inventoryLotId,lot.qty,lot.unitCostMills.toString(),lot.poUnitCostMills.toString(),lot.packagingUnitCostMills.toString(),lot.landedUnitCostMills.toString()]);
            }
          }
        }
      });
      const short=await prepareShortPick(100);
      const claims=async()=> (await context.pool.query(`SELECT
        (SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM inventory.availability_claims c) AS claims,
        (SELECT jsonb_agg(to_jsonb(l) ORDER BY id) FROM inventory.availability_claim_lines l) AS lines,
        (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM inventory.availability_claim_resources r) AS resources,
        (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM inventory.availability_claim_lot_allocations a) AS allocations`)).rows[0];
      const before=await context.state(), beforeClaims=await claims();
      expect(beforeClaims.resources).toHaveLength(3);
      expect((await context.pool.query("SELECT variant_qty,reserved_qty FROM inventory.inventory_levels WHERE id=10")).rows[0]).toEqual({variant_qty:20,reserved_qty:9});
      await short.reconcile(); await short.queue();
      expect(await context.state()).toEqual(before);
      expect(await claims()).toEqual(beforeClaims);
      expect(short.reservation.releaseOrderItemReservation).not.toHaveBeenCalled();
      expect(short.replenishment.ensureQueuedReplenForShortPick).toHaveBeenCalledOnce();
      expect((await context.pool.query("SELECT status,location_codes,counted_bins FROM inventory.cycle_counts")).rows).toEqual([{status:"draft",location_codes:"PICK",counted_bins:0}]);
    });
    it("does not zero stock received after a short receipt but before its inventory follow-up",async()=>{
      const short=await prepareShortPick(100);
      await inventory.adjustInventory({commandKey:"fixture-late-stock",productVariantId:101,warehouseLocationId:100,qtyDelta:5,reason:"Independent receipt after short",userId:"counter"});
      const before=await context.state();
      await short.reconcile();
      expect(await context.state()).toEqual(before);
      expect((await context.pool.query("SELECT variant_qty,reserved_qty FROM inventory.inventory_levels WHERE id=10")).rows[0])
        .toEqual({variant_qty:25,reserved_qty:3});
    });
    it.each(["inactive bin", "nonpickable bin", "inactive variant","wrong variant","changed sku","other warehouse","frozen bin"])("does not mutate or queue replenishment when the resolved source reports an %s",async(name)=>{
      const short=await prepareShortPick(100);
      // Cutover freezes configuration writes in this disposable ledger. Do
      // not bypass those guards; vary only the source read presented to the
      // real application and actual inventory owner.
      if (name==="inactive variant" || name==="wrong variant" || name==="changed sku") {
        const original=short.storage.getProductVariantById;
        vi.spyOn(short.storage,"getProductVariantById").mockImplementation(async(id)=>({...await original(id),...(name==="inactive variant"?{isActive:false}:name==="wrong variant"?{id:102}:{sku:"RENAMED"})}));
      } else {
        const original=short.storage.getAllWarehouseLocations;
        vi.spyOn(short.storage,"getAllWarehouseLocations").mockImplementation(async()=> (await original()).map(row=> row.id===100
          ? {...row,...(name==="inactive bin"?{isActive:0}:name==="nonpickable bin"?{isPickable:0}:name==="other warehouse"?{warehouseId:2}:{cycleCountFreezeId:999})} : row));
      }
      const before=await context.state();
      await short.reconcile();
      expect(await context.state()).toEqual(before);
      await short.queue();
      expect(short.replenishment.ensureQueuedReplenForShortPick).not.toHaveBeenCalled();
    });
    it("does not act on a delayed short receipt after the line has been reopened",async()=>{
      const short=await prepareShortPick(100);
      await context.pool.query("UPDATE wms.order_items SET status='in_progress',short_reason=NULL WHERE id=11");
      const before=await context.state();
      await short.reconcile(); await short.queue();
      expect(await context.state()).toEqual(before);
      expect(short.replenishment.ensureQueuedReplenForShortPick).not.toHaveBeenCalled();
      expect(short.reservation.releaseOrderItemReservation).not.toHaveBeenCalled();
    });
    it("skips a delayed short receipt after the order enters an edit hold",async()=>{
      const short=await prepareShortPick(100);
      Object.assign(short.order,{orderEditOperationId:"fixture-edit"});
      const before=await context.state();
      await short.reconcile(); await short.queue();
      expect(await context.state()).toEqual(before);
      expect(short.replenishment.ensureQueuedReplenForShortPick).not.toHaveBeenCalled();
      expect(short.reservation.releaseOrderItemReservation).not.toHaveBeenCalled();
    });
    it("does not guess a bin for an unassigned zero-movement short when stock exists",async()=>{
      await context.pool.query("UPDATE wms.order_items SET location='UNASSIGNED' WHERE id=11");
      const short=await prepareShortPick();
      const before=await context.state();
      await short.reconcile(); await short.queue();
      expect(await context.state()).toEqual(before);
      expect(short.replenishment.ensureQueuedReplenForShortPick).not.toHaveBeenCalled();
    });
    const reviews=async()=> (await context.pool.query("SELECT order_item_id,status,metadata FROM wms.allocation_exceptions WHERE metadata->>'pickingCommandKey' IS NOT NULL")).rows;
    const receipts=async()=> (await context.pool.query("SELECT idempotency_key,result FROM inventory.quantity_operation_receipts WHERE idempotency_key LIKE '%:found-on-shelf-adjustment'")).rows;
    it.each([
      ["assignment expired","UPDATE wms.orders SET assigned_picker_id='other',started_at=now() WHERE id=1","picking_assignment_changed"],
      ["order hold","UPDATE wms.orders SET on_hold=1 WHERE id=1","order_on_hold"],
      ["edited quantity","UPDATE wms.order_items SET quantity=26 WHERE id=11","picker_found_stock_line_changed"],
      ["edited SKU","UPDATE wms.order_items SET sku='CHANGED' WHERE id=11","picker_found_stock_line_changed"],
    ])("does not post found-on-shelf quantity after %s", async (_case,change,reason) => {
      const {run,claimPick}=await prepareFoundStock();
      await context.pool.query(change);
      const before=await context.state();
      await expect(run()).rejects.toMatchObject({context:{reason}});
      expect(await context.state()).toEqual(before);
      expect(await receipts()).toHaveLength(0);
      expect(await reviews()).toHaveLength(0);
      expect(claimPick).not.toHaveBeenCalled();
    });
    it("admits a current manual observation once even if the subsequent claim pick fails or is retried",async()=>{
      const {key,run}=await prepareFoundStock();
      await expect(run()).rejects.toThrow("fixture stops after admission");
      const after=await context.state();
      expect((await context.pool.query("SELECT variant_qty FROM inventory.inventory_levels WHERE id=10")).rows[0].variant_qty).toBe(22);
      expect(await receipts()).toEqual([{idempotency_key:key+":found-on-shelf-adjustment",result:expect.objectContaining({adjustmentTransactionId:expect.any(Number)})}]);
      expect((await context.pool.query("SELECT order_id,order_item_id,reference_type,reference_id,variant_qty_delta FROM inventory.inventory_transactions WHERE transaction_type='adjustment'")).rows)
        .toEqual([{order_id:1,order_item_id:11,reference_type:"wms_picking_command",reference_id:key,variant_qty_delta:2}]);
      expect(await reviews()).toEqual([{order_item_id:11,status:"needs_review",metadata:expect.objectContaining({pickingCommandKey:key,adjustment:2,adjustmentTransactionId:expect.any(Number),shipmentBlocking:false})}]);
      expect(await readFoundStockPickingEvidence(context.pool,1,[key])).toEqual({truncated:false,adjustments:[expect.objectContaining({
        operationId:key,quantityBefore:20,quantityAfter:22,quantityDelta:2,quantityReceiptLinked:true,voided:false,
      })]});
      await expect(run()).rejects.toThrow("fixture stops after admission");
      expect(await context.state()).toEqual(after);
      expect(await receipts()).toHaveLength(1);
      expect(await reviews()).toHaveLength(1);
    });
    it("rejects a Found on Shelf confirmation after the displayed stock basis changed before Confirm",async()=>{
      const prompt=await prepareFoundStock(false);
      expect((await prompt.run()).deductResult).toMatchObject({error:"found_on_shelf_confirmation_required",locationId:100,systemQty:20});
      await inventory.adjustInventory({commandKey:"fixture-independent-before-confirm",productVariantId:101,warehouseLocationId:100,qtyDelta:1,reason:"Independent count",userId:"counter"});
      const before=await context.state();
      const confirm=await prepareFoundStock(true,100,prompt.observation);
      await expect(confirm.run()).rejects.toMatchObject({context:{reason:"picker_found_stock_count_changed"}});
      expect(await context.state()).toEqual(before);
      expect(await receipts()).toHaveLength(0);
      expect(await reviews()).toHaveLength(0);
      expect(confirm.claimPick).not.toHaveBeenCalled();

    });
    it("fails closed on a retained legacy boolean-only confirmation",async()=>{
      const before=await context.state();
      const confirm=await prepareFoundStock(true,100,null);
      await expect(confirm.run()).rejects.toMatchObject({context:{reason:"picker_found_stock_observation_changed"}});
      expect(await context.state()).toEqual(before);
      expect(await receipts()).toHaveLength(0);
      expect(confirm.claimPick).not.toHaveBeenCalled();
    });
    it("does not silently pick when a competing stock change now covers the requested quantity",async()=>{
      const prompt=await prepareFoundStock(false);
      await prompt.run();
      await inventory.adjustInventory({commandKey:"fixture-new-sufficient-stock",productVariantId:101,warehouseLocationId:100,qtyDelta:5,reason:"Independent stock count",userId:"counter"});
      const before=await context.state(), confirm=await prepareFoundStock(true,100,prompt.observation);
      await expect(confirm.run()).rejects.toMatchObject({context:{reason:"picker_found_stock_count_changed"}});
      expect(await context.state()).toEqual(before);
      expect(await receipts()).toHaveLength(0);
      expect(confirm.claimPick).not.toHaveBeenCalled();
    });
    it("the transaction-scoped legacy count basis is compared under the quantity owner lock",async()=>{
      const before=await context.state(), params={commandKey:"legacy-found-count-fixture",productVariantId:101,
        warehouseLocationId:100,qtyDelta:2,reason:"Legacy count",userId:"picker"};
      await expect(inventory.adjustInventory({...params,pickerCountBasis:19})).rejects.toMatchObject({context:{reason:"picker_found_stock_count_changed"}});
      expect(await context.state()).toEqual(before);
      await expect(inventory.adjustInventory({...params,pickerCountBasis:20})).resolves.toMatchObject({adjustmentTransactionId:expect.any(Number)});
      expect((await context.pool.query("SELECT variant_qty FROM inventory.inventory_levels WHERE id=10")).rows[0].variant_qty).toBe(22);
    });
    it("does not retarget an open Found on Shelf confirmation after a new bin assignment",async()=>{
      const prompt=await prepareFoundStock(false);
      expect((await prompt.run()).deductResult).toMatchObject({error:"found_on_shelf_confirmation_required",locationId:100,systemQty:20});
      // A fresh plan now identifies a different bin; the original stock and
      // the original PICK/20 confirmation are still associated with PICK.
      await context.pool.query("UPDATE wms.order_items SET location='OTHER' WHERE id=11");
      const before=await context.state();
      const confirm=await prepareFoundStock(true,200,prompt.observation);
      await expect(confirm.run()).rejects.toMatchObject({context:{reason:"picker_found_stock_observation_changed"}});
      expect(await context.state()).toEqual(before);
      expect(await receipts()).toHaveLength(0);
      expect(await reviews()).toHaveLength(0);
      expect(confirm.claimPick).not.toHaveBeenCalled();
    });
    it("rejects an old prompt after the same picker is reassigned back to the order",async()=>{
      const prompt=await prepareFoundStock(false);
      await prompt.run();
      await context.pool.query(`UPDATE wms.orders SET assigned_picker_id='other',started_at=now() WHERE id=1;
        UPDATE wms.orders SET assigned_picker_id='picker',started_at=now() WHERE id=1;`);
      const before=await context.state(), confirm=await prepareFoundStock(true,100,prompt.observation);
      await expect(confirm.run()).rejects.toMatchObject({context:{reason:"picker_found_stock_observation_changed"}});
      expect(await context.state()).toEqual(before);
      expect(await receipts()).toHaveLength(0);
      expect(confirm.claimPick).not.toHaveBeenCalled();
    });
    it("rejects stale observed quantity if stock changes between the picker's read and adjustment",async()=>{
      const {run}=await prepareFoundStock();
      const adjust=inventory.adjustInventory.bind(inventory);
      let afterIndependent:Awaited<ReturnType<QuantityLedgerTestContext["state"]>>|undefined;
      vi.spyOn(inventory,"adjustInventory").mockImplementationOnce(async params=>{
        await adjust({commandKey:"fixture-independent-count",productVariantId:101,warehouseLocationId:100,qtyDelta:1,reason:"Independent count",userId:"counter"});
        afterIndependent=await context.state();
        return adjust(params);
      });
      await expect(run()).rejects.toMatchObject({context:{reason:"picker_found_stock_count_changed",expectedOnHand:20,actualOnHand:21}});
      expect(await context.state()).toEqual(afterIndependent);
      expect(await receipts()).toHaveLength(0);
    });
    it("the quantity owner rejects mismatched target or fabricated count and replays a valid receipt",async()=>{
      const {adjustment}=await prepareFoundStock();
      const before=await context.state();
      await expect(inventory.adjustInventory({...adjustment,qtyDelta:3})).rejects.toMatchObject({context:{reason:"picker_found_stock_admission_invalid"}});
      await expect(inventory.adjustInventory({...adjustment,warehouseLocationId:200})).rejects.toMatchObject({context:{reason:"picker_found_stock_admission_invalid"}});
      expect(await context.state()).toEqual(before);
      const result=await inventory.adjustInventory(adjustment);
      const after=await context.state();
      await context.pool.query("UPDATE wms.orders SET assigned_picker_id='other',started_at=now() WHERE id=1");
      expect(await inventory.adjustInventory(adjustment)).toEqual(result);
      expect(await context.state()).toEqual(after);
      expect(await receipts()).toHaveLength(1);
    });

    it("rolls the adjustment and receipt back if the durable review cannot be written",async()=>{
      const {adjustment}=await prepareFoundStock();
      await context.pool.query(`CREATE FUNCTION public.reject_found_review() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'review unavailable'; END $$;
        CREATE TRIGGER reject_found_review BEFORE INSERT ON wms.allocation_exceptions FOR EACH ROW EXECUTE FUNCTION public.reject_found_review()`);
      const before=await context.state();
      await expect(inventory.adjustInventory(adjustment)).rejects.toThrow("review unavailable");
      expect(await context.state()).toEqual(before);
      expect(await receipts()).toHaveLength(0);
      expect(await reviews()).toHaveLength(0);
      await context.pool.query("DROP TRIGGER reject_found_review ON wms.allocation_exceptions");
      await expect(inventory.adjustInventory(adjustment)).resolves.toMatchObject({adjustmentTransactionId:expect.any(Number)});
      expect(await receipts()).toHaveLength(1);
      expect(await reviews()).toHaveLength(1);
    });
    it("holds the WMS assignment through the adjustment and review commit",async()=>{
      const {adjustment}=await prepareFoundStock();
      let atLevel!:()=>void, resume!:()=>void;
      const reached=new Promise<void>(resolve=>{atLevel=resolve;});
      const allow=new Promise<void>(resolve=>{resume=resolve;});
      const upsert=inventoryStorage.upsertInventoryLevel.bind(inventoryStorage);
      const spy=vi.spyOn(inventoryStorage,"upsertInventoryLevel").mockImplementation(async (...args)=>{atLevel();await allow;return upsert(...args);});
      const posting=inventory.adjustInventory(adjustment);
      let contender:PoolClient|undefined, reassign:Promise<unknown>|undefined;
      try {
        await Promise.race([reached,posting.then(()=>{throw new Error("adjustment missed lock barrier");})]);
        contender=await context.pool.connect();
        await contender.query("SET application_name='found-stock-assignment-contender'");
        reassign=contender.query("UPDATE wms.orders SET assigned_picker_id='other',started_at=now() WHERE id=1");
        await expect.poll(async()=>Number((await context.pool.query("SELECT count(*) AS n FROM pg_stat_activity WHERE application_name='found-stock-assignment-contender' AND wait_event_type='Lock'")).rows[0].n)).toBe(1);
        resume();
        await posting;
        await reassign;
        expect(await receipts()).toHaveLength(1);
        expect(await reviews()).toHaveLength(1);
      } finally {resume();await posting.catch(()=>{});await reassign?.catch(()=>{});contender?.release();spy.mockRestore();}
    });
});
