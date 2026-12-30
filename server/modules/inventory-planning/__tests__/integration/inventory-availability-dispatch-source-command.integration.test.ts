import { createHistoricalDispatchTool, parseFlags } from "../../../../../scripts/repair-historical-picked-dispatch";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalClaimDispatchBeforeCommit } from "../../application/inventory-availability-dispatch.port";
import { PostgresCanonicalClaimDispatchRepository } from "../../infrastructure/inventory-availability-dispatch.repository";
import { PostgresCanonicalClaimDispatchSourceCommandResolver } from "../../infrastructure/inventory-availability-dispatch-source-command.repository";
import { PostgresCanonicalClaimInventoryRepository } from "../../../inventory/infrastructure/canonical-claim-inventory.repository";
import { WmsCanonicalClaimDispatchSourceOwner } from "../../../wms/infrastructure/canonical-claim-dispatch-source";
import { createInventoryCutoverTestDatabase, type InventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import { DISPATCH_TIME, dispatchPlan } from "../../../inventory/__tests__/fixtures/canonical-claim-dispatch";
import { dispatchRuntimeFixtureSql, dispatchRuntimeSeedSql } from "../fixtures/inventory-availability-dispatch-runtime-fixture";

const databaseUrl = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const describeDatabase = databaseUrl && disposable ? describe : describe.skip;
const migration = readFileSync(resolve(process.cwd(), "migrations/0662_inventory_availability_claim_dispatch.sql"), "utf8");
function request() {
  const { orderId, orderItemId, outboundShipmentId, sourceShipmentItemId, productVariantId, quantity, actor, reason } = dispatchPlan().command;
  return { orderId, orderItemId, outboundShipmentId, sourceShipmentItemId, productVariantId, quantity, actor, reason };
}

/** Actual resolver, WMS/inventory owners and0662 in a dedicated disposable database. */
describeDatabase.sequential("canonical source command preparation PostgreSQL", () => {
  let database: InventoryCutoverTestDatabase;
  let pool: Pool;
  const owner = new WmsCanonicalClaimDispatchSourceOwner();
  const resolver = new PostgresCanonicalClaimDispatchSourceCommandResolver(owner);
  const store = (hook: CanonicalClaimDispatchBeforeCommit = async () => undefined) =>
    new PostgresCanonicalClaimDispatchRepository(pool, owner, new PostgresCanonicalClaimInventoryRepository(), hook, () => DISPATCH_TIME);
  const dispatch = (input = request(), hook?: CanonicalClaimDispatchBeforeCommit) =>
    store(hook).dispatchPrepared((client) => resolver.resolve(client, input));
  const materialize = () => pool.query(`INSERT INTO wms.physical_shipments VALUES(700,'shipped');
    INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,legacy_wms_shipment_item_id,wms_order_item_id,product_variant_id,quantity_shipped)
    VALUES(701,700,101,71,105,5)`);

  beforeAll(async () => {
    database = await createInventoryCutoverTestDatabase(databaseUrl, disposable, dispatchRuntimeFixtureSql);
    pool = database.pool; await pool.query(migration);
  });
  beforeEach(async () => { await pool.query(dispatchRuntimeSeedSql); });
  afterAll(async () => { await database?.close(); });
  async function state() {
    return {
      bins: (await pool.query("SELECT id,from_location_id FROM wms.outbound_shipment_items ORDER BY id")).rows,
      claim: (await pool.query("SELECT id::text,picked_target_qty::text,consumed_target_qty::text FROM inventory.availability_claim_lines ORDER BY id")).rows,
      levels: (await pool.query("SELECT id,variant_qty,picked_qty FROM inventory.inventory_levels ORDER BY id")).rows,
      receipts: (await pool.query("SELECT * FROM inventory.availability_claim_dispatch_receipts ORDER BY id")).rows,
      commands: (await pool.query("SELECT * FROM inventory.availability_claim_commands ORDER BY id")).rows,
    };
  }
  it("fills only a NULL source bin from exact picked lineage and dispatches in the same transaction", async () => {
    await pool.query("UPDATE wms.outbound_shipment_items SET from_location_id=NULL WHERE id=101");
    const receipt = await dispatch(request(), async ({ client }) => {
      expect((await client.query("SELECT from_location_id FROM wms.outbound_shipment_items WHERE id=101")).rows[0].from_location_id).toBe(50);
      expect((await pool.query("SELECT from_location_id FROM wms.outbound_shipment_items WHERE id=101")).rows[0].from_location_id).toBeNull();
    });
    expect(receipt.plan.command).toMatchObject({ claimId: "10", warehouseId: 1, warehouseLocationId: 50,
      physicalShipmentId: null, physicalShipmentItemId: null, idempotencyKey: "canonical-dispatch:source:101:v1" });
    expect((await state()).bins[0].from_location_id).toBe(50);
  });
  it.each([false, true])("replays original actor/reason and physical identity, physical first=%s", async (physicalFirst) => {
    if (physicalFirst) await materialize();
    const hook = vi.fn<CanonicalClaimDispatchBeforeCommit>(async () => undefined);
    const original = await dispatch(request(), hook);
    if (!physicalFirst) await materialize();
    await pool.query("UPDATE wms.orders SET on_hold=1; UPDATE inventory.availability_runtime_authority SET authority='legacy',activation_run_id=NULL");
    const before = await state();
    expect(await dispatch({ ...request(), actor: "other-ingress-retry", reason: "Physical projection now exists" }, hook)).toEqual(original);
    expect(original.plan.command.physicalShipmentItemId).toBe(physicalFirst ? "701" : null);
    expect(await state()).toEqual(before); expect(hook).toHaveBeenCalledOnce();
  });
  it("recovers the original committed source command with an older caller's different key", async () => {
    const original = await store().dispatch(dispatchPlan().command);
    expect(await dispatch({ ...request(), actor: "new-worker" })).toEqual(original);
    expect((await state()).commands).toHaveLength(1);
  });
  it("fails source quantity replay changes without reauthorizing or changing custody", async () => {
    await dispatch(); const before = await state();
    await expect(dispatch({ ...request(), quantity: "4" })).rejects.toMatchObject({ code: "CLAIM_DISPATCH_SOURCE_REPLAY_CONFLICT" });
    expect(await state()).toEqual(before);
  });
  it("rolls back inferred source bin and every dispatch change on downstream failure", async () => {
    await pool.query("UPDATE wms.outbound_shipment_items SET from_location_id=NULL WHERE id=101"); const before = await state();
    await expect(dispatch(request(), async () => { throw new Error("outbox unavailable"); })).rejects.toThrow("outbox unavailable");
    expect(await state()).toEqual(before);
    await expect(dispatch()).resolves.toMatchObject({ plan: { quantity: "5" } });
  });
  it("reruns source preparation after a serialization failure, without persisting an intermediate bin or command", async () => {
    await pool.query("UPDATE wms.outbound_shipment_items SET from_location_id=NULL WHERE id=101");
    const hook = vi.fn<CanonicalClaimDispatchBeforeCommit>(async () => {
      if (hook.mock.calls.length === 1) throw Object.assign(new Error("serializable conflict"), { code: "40001" });
    });
    await dispatch(request(), hook);
    expect(hook).toHaveBeenCalledTimes(2); expect((await state()).commands).toHaveLength(1);
    expect((await state()).bins[0].from_location_id).toBe(50);
  });
  it("does not overwrite a stale persisted source bin when picked custody belongs elsewhere", async () => {
    await pool.query("INSERT INTO warehouse.warehouse_locations VALUES(51,1); UPDATE wms.outbound_shipment_items SET from_location_id=51 WHERE id=101");
    const before = await state();
    await expect(dispatch()).rejects.toMatchObject({ code: "CLAIM_DISPATCH_SOURCE_BIN_MISMATCH" }); expect(await state()).toEqual(before);
  });
  it("recognizes complete unpick as no remaining owner despite historic picks and source bin", async () => {
    await pool.query(`INSERT INTO inventory.availability_claim_pick_movements VALUES
      (52,10,20,30,40,401,301,'unpick',3,50),(53,10,20,30,41,402,302,'unpick',2,51);
      UPDATE inventory.availability_claim_lot_allocations SET picked_qty=0;
      UPDATE inventory.availability_claim_resources SET picked_qty=0;
      UPDATE inventory.availability_claim_lines SET picked_target_qty=0`);
    const before = await state();
    await expect(dispatch()).rejects.toMatchObject({ code: "CLAIM_DISPATCH_SOURCE_PICKED_MISSING" }); expect(await state()).toEqual(before);
  });
  it("rejects the reproduced pick-A, unpick-A, repick-B lineage without rewriting persisted source A", async () => {
    await pool.query(`INSERT INTO warehouse.warehouse_locations VALUES(51,1);
      INSERT INTO inventory.inventory_levels VALUES(61,51,105,0,0,5,0,0,'2026-09-07T12:00:00Z');
      INSERT INTO inventory.inventory_lots VALUES(404,51,105,0,0,5,0,'active','2026-09-01T00:00:00Z',100,100);
      INSERT INTO oms.order_item_costs VALUES(303,70,71,105,404,5,1,5,100,500,'2026-09-07T12:00:00Z');
      INSERT INTO inventory.availability_claim_pick_movements VALUES
        (52,10,20,30,40,401,301,'unpick',3,50),(53,10,20,30,41,402,302,'unpick',2,51);
      UPDATE inventory.availability_claim_lot_allocations SET picked_qty=0;
      UPDATE inventory.availability_claim_resources SET picked_qty=0;
      INSERT INTO inventory.availability_claim_resources(id,claim_id,claim_line_id,warehouse_id,warehouse_location_id,inventory_level_id,source_variant_id,claimed_qty,picked_qty)
        VALUES(31,10,20,1,51,61,105,5,5);
      INSERT INTO inventory.availability_claim_lot_allocations(id,claim_id,claim_resource_id,inventory_lot_id,claimed_qty,picked_qty) VALUES(42,10,31,404,5,5);
      INSERT INTO inventory.availability_claim_pick_movements VALUES(54,10,20,31,42,404,303,'pick',5,NULL)`);
    const before = await state();
    await expect(dispatch()).rejects.toMatchObject({ code: "CLAIM_DISPATCH_SOURCE_BIN_MISMATCH" }); expect(await state()).toEqual(before);
  });
  it("serializes duplicate source arrivals and replays the winning original command on the losing retry", async () => {
    let releaseWinner!: () => void; let arrived!: () => void;
    const release = new Promise<void>((done) => { releaseWinner = done; });
    const reached = new Promise<void>((done) => { arrived = done; });
    const hook = vi.fn<CanonicalClaimDispatchBeforeCommit>(async () => { arrived(); await release; });
    const winner = dispatch(request(), hook);
    let observed: Promise<{ receipt?: Awaited<ReturnType<typeof dispatch>>; error?: unknown }> | undefined;
    try {
      await reached;
      observed = dispatch({ ...request(), actor: "second-arrival", reason: "Concurrent retry" }, hook)
        .then((receipt) => ({ receipt }), (error: unknown) => ({ error }));
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const result = (await pool.query("SELECT count(*)::integer AS total FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0];
        if (result.total > 0) { blocked = true; break; }
        await new Promise<void>((done) => setTimeout(done, 10));
      }
      expect(blocked).toBe(true); releaseWinner();
      const original = await winner; expect(await observed).toEqual({ receipt: original });
      expect(hook).toHaveBeenCalledOnce(); expect((await state()).commands).toHaveLength(1);
    } finally { releaseWinner(); await winner.catch(() => undefined); await observed; }
  });
  it("rejects two remaining picked claims instead of choosing the latest or the first sufficient claim", async () => {
    await pool.query(`INSERT INTO inventory.availability_claims VALUES(11,70,'active');
      INSERT INTO inventory.availability_claim_lines(id,claim_id,order_item_id,target_variant_id,planned_qty,picked_target_qty) VALUES(21,11,71,105,1,1);
      INSERT INTO inventory.availability_claim_resources(id,claim_id,claim_line_id,warehouse_id,warehouse_location_id,inventory_level_id,source_variant_id,claimed_qty,picked_qty)
        VALUES(31,11,21,1,50,60,105,1,1);
      INSERT INTO inventory.availability_claim_lot_allocations(id,claim_id,claim_resource_id,inventory_lot_id,claimed_qty,picked_qty) VALUES(42,11,31,401,1,1);
      INSERT INTO inventory.availability_claim_pick_movements VALUES(52,11,21,31,42,401,301,'pick',1,NULL)`);
    const before = await state();
    await expect(dispatch()).rejects.toMatchObject({ code: "CLAIM_DISPATCH_SOURCE_PICKED_AMBIGUOUS" }); expect(await state()).toEqual(before);
  });
  it.each(["reship", "concession", "omission_correction"])("rejects unsupported source purpose %s before any inferred bin write", async (purpose) => {
    await pool.query("UPDATE wms.outbound_shipment_items SET shipment_item_purpose=$1,from_location_id=NULL WHERE id=101", [purpose]);
    const before = await state();
    await expect(dispatch()).rejects.toMatchObject({ code: "WMS_DISPATCH_NOT_AUTHORIZED" }); expect(await state()).toEqual(before);
  });
  it("rejects new dispatch under legacy authority before a NULL source bin can be assigned", async () => {
    await pool.query("UPDATE inventory.availability_runtime_authority SET authority='legacy',activation_run_id=NULL; UPDATE wms.outbound_shipment_items SET from_location_id=NULL WHERE id=101");
    const before = await state();
    await expect(dispatch()).rejects.toMatchObject({ code: "CANONICAL_AUTHORITY_NOT_ACTIVE" }); expect(await state()).toEqual(before);
  });
  it("requires caller-owned SERIALIZABLE transaction even for source preparation", async () => {
    const client = await pool.connect();
    try { await expect(resolver.resolve(client, request())).rejects.toMatchObject({ code: "CLAIM_DISPATCH_SOURCE_TRANSACTION_REQUIRED" }); }
    finally { client.release(); }
  });
});
/** Additional historical repair facts are isolated to this fixture. */
const historicalFixtureSql = `${dispatchRuntimeFixtureSql}
  ALTER TABLE wms.orders ADD COLUMN oms_fulfillment_order_id text, ADD COLUMN source text, ADD COLUMN source_table_id text;
  ALTER TABLE wms.order_items ADD COLUMN oms_order_line_id bigint, ADD COLUMN quantity integer,
    ADD COLUMN picked_quantity integer, ADD COLUMN fulfilled_quantity integer;
  ALTER TABLE wms.physical_shipments ADD COLUMN provider text, ADD COLUMN provider_physical_shipment_id text, ADD COLUMN tracking_number text;
  ALTER TABLE wms.physical_shipment_items ADD COLUMN shipment_request_item_id bigint;
  ALTER TABLE inventory.inventory_transactions ADD COLUMN voided_at timestamptz;
  CREATE TABLE inventory.operational_shipment_dispatch_receipts(id bigint PRIMARY KEY,source_shipment_item_id integer,physical_shipment_item_id bigint);
  CREATE TABLE wms.package_allocation_groups(id bigint PRIMARY KEY,current_version integer);
  CREATE TABLE wms.package_allocation_package_bindings(id bigint PRIMARY KEY,package_allocation_group_id bigint,provider text,provider_physical_shipment_id text);
  CREATE TABLE wms.shipping_provider_labels(id bigint PRIMARY KEY,provider text,provider_label_id text,tracking_number text,
    label_status text,voided_at timestamptz,label_direction text,normalized_tracking_number text);
  CREATE TABLE wms.carrier_dispatch_commands(id bigint PRIMARY KEY,shipping_provider_label_id bigint,carrier_tracking_event_id bigint,status text,lease_expires_at timestamptz);
  CREATE TABLE wms.carrier_tracking_events(id bigint PRIMARY KEY,dispatch_evidence text,normalized_tracking_number text);
  CREATE TABLE wms.carrier_tracking_event_matches(id bigint PRIMARY KEY,carrier_tracking_event_id bigint,shipping_provider_label_id bigint,
    match_status text,created_at timestamptz);
  CREATE TABLE oms.oms_orders(id bigint PRIMARY KEY,status text,fulfillment_status text,financial_status text DEFAULT 'paid',cancelled_at timestamp,refunded_at timestamp);
  CREATE TABLE oms.oms_order_lines(id bigint PRIMARY KEY,order_id bigint,product_variant_id integer,fulfillment_status text,
    authority_fulfillable_quantity integer,cancelled_quantity integer,refunded_quantity integer);
  CREATE TABLE oms.shopify_label_void_work(id bigint PRIMARY KEY,physical_shipment_id bigint,oms_order_id bigint);
  CREATE TABLE oms.channel_fulfillment_pushes(id bigint PRIMARY KEY,oms_order_id bigint,push_status text);
  CREATE TABLE oms.channel_fulfillment_push_items(id bigint PRIMARY KEY,channel_fulfillment_push_id bigint,physical_shipment_item_id bigint,
    oms_order_line_id bigint,quantity_pushed integer);
  CREATE TABLE oms.package_allocation_commercial_fulfillment_activations(id bigint PRIMARY KEY,package_allocation_plan_id bigint,channel_fulfillment_push_id bigint);
`;
describeDatabase.sequential("reviewed historical picked dispatch PostgreSQL owner", () => {
  let database: InventoryCutoverTestDatabase;
  let pool: Pool;
  const flags = { help: false, mode: "dry-run" as const, sourceItemId: 101, actor: "historical-test", reason: "Reviewed exact history", reviewHash: null, limit: 50 };
  const hook = vi.fn<CanonicalClaimDispatchBeforeCommit>(async () => undefined);
  const tool = () => createHistoricalDispatchTool(pool, hook);
  const preview = async () => {
    const result = await tool().run(flags);
    if (!("status" in result) || result.status !== "ready" || !("reviewHash" in result)) throw new Error("Expected exact reviewed plan");
    return result as { status: "ready"; reviewHash: string; plan: ReturnType<typeof dispatchPlan> };
  };
  const execute = (reviewHash: string) => tool().run({ ...flags, mode: "execute", reviewHash });

  beforeAll(async () => {
    database = await createInventoryCutoverTestDatabase(databaseUrl, disposable, historicalFixtureSql);
    pool = database.pool; await pool.query(migration);
  });
  beforeEach(async () => {
    hook.mockClear();
    await pool.query(`TRUNCATE inventory.operational_shipment_dispatch_receipts, wms.package_allocation_source_lines,wms.package_allocation_group_source_lines,
      wms.package_allocation_groups,wms.package_allocation_plans,wms.package_allocation_package_bindings,wms.package_allocation_entries,
      wms.shipping_provider_labels,wms.carrier_dispatch_commands,wms.carrier_tracking_events,wms.carrier_tracking_event_matches,
      oms.oms_orders,oms.oms_order_lines,oms.shopify_label_void_work,oms.channel_fulfillment_pushes,
      oms.channel_fulfillment_push_items,oms.package_allocation_commercial_fulfillment_activations;
      ${dispatchRuntimeSeedSql}
      UPDATE wms.orders SET warehouse_status='shipped',oms_fulfillment_order_id='900',source='oms';
      UPDATE wms.order_items SET oms_order_line_id=800,quantity=5,picked_quantity=5,fulfilled_quantity=5;
      INSERT INTO oms.oms_orders VALUES(900,'shipped','fulfilled');
      INSERT INTO oms.oms_order_lines VALUES(800,900,105,'fulfilled',5,0,0);
      INSERT INTO wms.physical_shipments VALUES(700,'shipped','shipstation','12345','TRACK1');
      INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,legacy_wms_shipment_item_id,wms_order_item_id,product_variant_id,quantity_shipped)
        VALUES(701,700,101,71,105,5);
      INSERT INTO wms.shipping_provider_labels VALUES(1000,'shipstation','12345','TRACK1','active',NULL,'outbound','TRACK1');
      INSERT INTO wms.carrier_tracking_events VALUES(1100,'confirmed','TRACK1');
      INSERT INTO wms.carrier_dispatch_commands VALUES(1200,1000,1100,'succeeded',NULL);
      INSERT INTO wms.carrier_tracking_event_matches VALUES(1300,1100,1000,'matched',NOW());`);
  });
  afterAll(async () => { await database?.close(); });

  async function allocation() {
    await pool.query(`INSERT INTO wms.package_allocation_source_lines VALUES(200,101,5,71,105,'customer_fulfillment',NULL,NULL,300);
      INSERT INTO wms.package_allocation_groups VALUES(201,1);
      INSERT INTO wms.package_allocation_group_source_lines VALUES(201,200);
      INSERT INTO wms.package_allocation_plans VALUES(202,201,1,'proposed');
      INSERT INTO wms.package_allocation_package_bindings VALUES(203,201,'shipstation','12345');
      INSERT INTO wms.package_allocation_entries VALUES(204,202,201,200,203,5,'primary_transfer','package',1000,'stable-source','stable-entry');
      UPDATE wms.physical_shipment_items SET legacy_wms_shipment_item_id=NULL,package_allocation_entry_id=204,shipment_request_item_id=300;
      INSERT INTO oms.channel_fulfillment_pushes VALUES(1400,900,'success');
      INSERT INTO oms.channel_fulfillment_push_items VALUES(1401,1400,701,800,5);
      INSERT INTO oms.package_allocation_commercial_fulfillment_activations VALUES(1402,202,1400);`);
  }
  async function snapshot() {
    return Promise.all(["wms.outbound_shipment_items","inventory.inventory_levels","inventory.inventory_lots","oms.order_item_costs",
      "inventory.availability_claim_lines","inventory.availability_claim_resources","inventory.availability_claim_lot_allocations",
      "inventory.availability_claim_dispatch_receipts","inventory.availability_claim_commands","inventory.inventory_transactions"].map(async (table) =>
        (await pool.query(`SELECT to_jsonb(row) value FROM ${table} row ORDER BY id`)).rows));
  }
  it.each([false,true])("previews without bin binding or side effects and settles exactly once, allocation=%s", async (allocated) => {
    if (allocated) await allocation();
    await pool.query("UPDATE wms.outbound_shipment_items SET from_location_id=NULL WHERE id=101");
    const before = await snapshot();
    const result = await preview();
    expect(result.plan).toMatchObject({ quantity: "5", physicalOnHandDelta: "0", reservedQuantityDelta: "0", createsPick: false, createsCogs: false,
      command: { physicalShipmentId: "700", physicalShipmentItemId: "701", warehouseLocationId: 50 } });
    expect(await snapshot()).toEqual(before); expect(hook).not.toHaveBeenCalled();
    const receipt = await execute(result.reviewHash);
    const after = await snapshot();
    expect(await execute(result.reviewHash)).toEqual(receipt);
    expect(await snapshot()).toEqual(after);
    expect(hook).toHaveBeenCalledOnce();
    expect((await pool.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE id=60")).rows)
      .toEqual([{ variant_qty: 10,reserved_qty: 4,picked_qty: 3 }]);
    expect((await pool.query("SELECT qty_on_hand,qty_reserved,qty_picked FROM inventory.inventory_lots ORDER BY id")).rows).toEqual([
      {qty_on_hand:4,qty_reserved:1,qty_picked:1},{qty_on_hand:6,qty_reserved:3,qty_picked:0},{qty_on_hand:0,qty_reserved:0,qty_picked:2}]);
    expect(after[3]).toEqual(before[3]);
    expect((await pool.query("SELECT variant_qty_delta,reserved_qty_delta,source_state,target_state FROM inventory.inventory_transactions WHERE transaction_type='ship'")).rows)
      .toEqual([{variant_qty_delta:0,reserved_qty_delta:0,source_state:"picked",target_state:"shipped"}]);
    expect((await pool.query("SELECT physical_shipment_item_id::text,quantity::text FROM inventory.availability_claim_dispatch_receipts")).rows)
      .toEqual([{physical_shipment_item_id:"701",quantity:"5"}]);
  });
  it("uses the same owner replay if an older exact-key scheduler receipt won", async () => {
    const result = await preview(); const owner = new WmsCanonicalClaimDispatchSourceOwner();
    const repo = new PostgresCanonicalClaimDispatchRepository(pool, owner, new PostgresCanonicalClaimInventoryRepository(), hook, () => DISPATCH_TIME);
    const original = await repo.dispatch({ ...dispatchPlan().command, physicalShipmentId:"700",physicalShipmentItemId:"701" });
    const before = await snapshot();
    expect(await execute(result.reviewHash)).toEqual(original);
    expect(await snapshot()).toEqual(before); expect(hook).toHaveBeenCalledOnce();
  });
  function normalDispatch() {
    const owner = new WmsCanonicalClaimDispatchSourceOwner();
    const resolver = new PostgresCanonicalClaimDispatchSourceCommandResolver(owner);
    const repository = new PostgresCanonicalClaimDispatchRepository(pool, owner, new PostgresCanonicalClaimInventoryRepository(), hook, () => DISPATCH_TIME);
    return repository.dispatchPrepared((client) => resolver.resolve(client, request()));
  }
  it("normal carrier execution binds the existing whole allocation before the command can succeed", async () => {
    await allocation();
    await pool.query("UPDATE wms.orders SET warehouse_status='ready_to_ship'; UPDATE wms.carrier_dispatch_commands SET status='processing',lease_expires_at=NOW()+interval '1 hour'");
    const receipt = await normalDispatch();
    expect(receipt.plan.command).toMatchObject({ physicalShipmentId:"700",physicalShipmentItemId:"701" });
    expect((await pool.query("SELECT status FROM wms.carrier_dispatch_commands")).rows).toEqual([{status:"processing"}]);
    expect(await normalDispatch()).toEqual(receipt); expect(hook).toHaveBeenCalledOnce();
  });
  it("normal carrier dispatch accepts immutable originating physical identity retained exactly by the current plan", async () => {
    await allocation();
    await pool.query(`INSERT INTO wms.package_allocation_plans VALUES(205,201,2,'proposed');
      INSERT INTO wms.package_allocation_entries VALUES(206,205,201,200,203,5,'primary_transfer','package',1000,'stable-source','stable-entry');
      UPDATE wms.package_allocation_groups SET current_version=2;
      UPDATE wms.orders SET warehouse_status='ready_to_ship';
      UPDATE wms.carrier_dispatch_commands SET status='processing',lease_expires_at=NOW()+interval '1 hour'`);
    expect((await normalDispatch()).plan.command).toMatchObject({physicalShipmentItemId:"701"});
    expect(hook).toHaveBeenCalledOnce();
  });
  it.each([
    ["label-only", "DELETE FROM wms.carrier_dispatch_commands", "WMS_DISPATCH_CARRIER_PROOF_REQUIRED"],
    ["not leased", "UPDATE wms.carrier_dispatch_commands SET status='pending'", "WMS_DISPATCH_CARRIER_PROOF_REQUIRED"],
    ["lease expired", "UPDATE wms.carrier_dispatch_commands SET status='processing',lease_expires_at=NOW()-interval '1 second'", "WMS_DISPATCH_CARRIER_PROOF_REQUIRED"],
    ["split", "UPDATE wms.package_allocation_entries SET quantity=2; UPDATE wms.physical_shipment_items SET quantity_shipped=2", "WMS_DISPATCH_PHYSICAL_CONFLICT"],
  ])("normal path fails closed for %s instead of falling back to an unbound legacy source", async (_name, sql, code) => {
    await allocation(); await pool.query(sql);
    const before = await snapshot();
    await expect(normalDispatch()).rejects.toMatchObject({ code });
    expect(await snapshot()).toEqual(before); expect(hook).not.toHaveBeenCalled();
  });
  it("serializes a historical apply overlapping normal dispatch and replays the winning receipt", async () => {
    await allocation();
    const result = await preview();
    let reached!: () => void; let release!: () => void;
    const entered = new Promise<void>((resolve) => { reached=resolve; });
    const resume = new Promise<void>((resolve) => { release=resolve; });
    hook.mockImplementationOnce(async () => { reached(); await resume; });
    const historical = execute(result.reviewHash);
    let normal: Promise<Awaited<ReturnType<typeof normalDispatch>>> | undefined;
    try {
      await entered; normal = normalDispatch();
      // The normal owner must wait on the same exact WMS/claim/source locks.
      let blocked = false;
      for (let attempt=0; attempt<100; attempt++) {
        const wait = (await pool.query("SELECT count(*)::int AS total FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0];
        if (wait.total>0) { blocked=true; break; }
        await new Promise<void>((resolve) => setTimeout(resolve,10));
      }
      expect(blocked).toBe(true); release();
      expect(await normal).toEqual(await historical);
      expect(hook).toHaveBeenCalledOnce();
      expect((await pool.query("SELECT count(*)::int count FROM inventory.availability_claim_dispatch_receipts")).rows[0].count).toBe(1);
    } finally { release(); await historical.catch(() => undefined); await normal?.catch(() => undefined); }
  });
  it("preview transaction refuses a write even from an accidentally mutating review callback", async () => {
    const owner = new WmsCanonicalClaimDispatchSourceOwner(true);
    const resolver = new PostgresCanonicalClaimDispatchSourceCommandResolver(owner);
    const repository = new PostgresCanonicalClaimDispatchRepository(pool, owner, new PostgresCanonicalClaimInventoryRepository(), hook, () => DISPATCH_TIME);
    const before = await snapshot();
    await expect(repository.previewPrepared((client)=>resolver.preview(client,request()),async(client)=>{
      await client.query("UPDATE wms.outbound_shipment_items SET from_location_id=NULL WHERE id=101");
      return {};
    })).rejects.toMatchObject({code:"25006"});
    expect(await snapshot()).toEqual(before); expect(hook).not.toHaveBeenCalled();
  });
  it("historical review does not settle a currently processing carrier command", async () => {
    await allocation();
    await pool.query("UPDATE wms.carrier_dispatch_commands SET status='processing',lease_expires_at=NOW()+interval '1 hour'");
    await expect(preview()).rejects.toMatchObject({code:"WMS_DISPATCH_CARRIER_PROOF_REQUIRED"});
    expect(hook).not.toHaveBeenCalled();
  });
  it("cannot use a commercial label or stale match as a carrier receipt", async () => {
    await allocation();
    await pool.query("UPDATE wms.carrier_tracking_events SET dispatch_evidence='not_confirmed'");
    const before = await snapshot();
    await expect(preview()).rejects.toMatchObject({ code: "WMS_DISPATCH_CARRIER_PROOF_REQUIRED" });
    expect(await snapshot()).toEqual(before);
    await pool.query("UPDATE wms.carrier_tracking_events SET dispatch_evidence='confirmed'; INSERT INTO wms.carrier_tracking_event_matches VALUES(1301,1100,NULL,'ambiguous',NOW())");
    await expect(preview()).rejects.toMatchObject({ code: "WMS_DISPATCH_CARRIER_PROOF_REQUIRED" });
  });
  it.each([
    ["other source entry","INSERT INTO wms.package_allocation_entries VALUES(205,202,201,200,203,1,'additional_physical_consumption','package',1000,'additional','additional-entry')","WMS_DISPATCH_ALLOCATION_CONFLICT"],
    ["changed group","UPDATE wms.package_allocation_groups SET current_version=2","WMS_DISPATCH_ALLOCATION_CONFLICT"],
    ["not whole","UPDATE wms.package_allocation_entries SET quantity=2; UPDATE wms.physical_shipment_items SET quantity_shipped=2","WMS_DISPATCH_PHYSICAL_CONFLICT"],
    ["missing activation","DELETE FROM oms.package_allocation_commercial_fulfillment_activations","HISTORICAL_DISPATCH_ACTIVATION_MISSING"],
    ["queued","UPDATE wms.outbound_shipments SET status='queued' WHERE id=90","WMS_DISPATCH_NOT_AUTHORIZED"],
    ["cancelled","UPDATE wms.outbound_shipments SET status='cancelled' WHERE id=90","WMS_DISPATCH_NOT_AUTHORIZED"],
    ["voided", "UPDATE wms.shipping_provider_labels SET label_status='voided',voided_at=NOW()","WMS_DISPATCH_CARRIER_PROOF_REQUIRED"],
    ["wrong OMS","UPDATE wms.orders SET oms_fulfillment_order_id='901'","HISTORICAL_DISPATCH_COMMERCIAL_CONFLICT"],
    ["partial OMS","UPDATE oms.oms_order_lines SET fulfillment_status='partial'","HISTORICAL_DISPATCH_COMMERCIAL_CONFLICT"],
    ["open warehouse","UPDATE wms.orders SET warehouse_status='ready_to_ship'","HISTORICAL_DISPATCH_ORDER_NOT_TERMINAL"],
    ["hold","UPDATE wms.orders SET on_hold=1","WMS_DISPATCH_HELD"],
    ["edit","UPDATE wms.orders SET order_edit_operation_id='00000000-0000-4000-8000-000000000001'","WMS_DISPATCH_HELD"],
    ["open corrective pick","INSERT INTO wms.pick_corrections(order_item_id,physical_shipment_id,declared_quantity,state,created_at,updated_at) VALUES(71,700,5,'confirmation_required',NOW(),NOW())","PICK_CORRECTION_REQUIRED"],
    ["correction","INSERT INTO wms.physical_shipment_item_quantity_adjustments VALUES(1,701)","WMS_DISPATCH_PHYSICAL_CORRECTION"],
    ["legacy exact", "INSERT INTO inventory.inventory_transactions(transaction_type,variant_qty_delta,order_id,order_item_id,shipment_id,shipment_item_id) VALUES('ship',-5,70,71,90,101)","CLAIM_DISPATCH_SOURCE_ALREADY_POSTED"],
    ["legacy older void", "INSERT INTO inventory.inventory_transactions(transaction_type,variant_qty_delta,order_id,order_item_id,shipment_id,voided_at) VALUES('ship',-5,70,71,91,NOW())","HISTORICAL_DISPATCH_PRIOR_SHIPMENT_POSTING"],
    ["operational", "INSERT INTO inventory.operational_shipment_dispatch_receipts VALUES(1,101,701)","HISTORICAL_DISPATCH_PRIOR_SHIPMENT_POSTING"],
  ])("blocks %s without mutation", async (_name, sql, code) => {
    await allocation(); await pool.query(sql);
    const before = await snapshot();
    await expect(preview()).rejects.toMatchObject({ code });
    expect(await snapshot()).toEqual(before); expect(hook).not.toHaveBeenCalled();
  });
  it("fences changed proof after review and rolls back any inferred bin", async () => {
    await allocation(); await pool.query("UPDATE wms.outbound_shipment_items SET from_location_id=NULL WHERE id=101");
    const result = await preview();
    await pool.query("UPDATE wms.carrier_dispatch_commands SET carrier_tracking_event_id=1101; INSERT INTO wms.carrier_tracking_events VALUES(1101,'confirmed','TRACK1'); INSERT INTO wms.carrier_tracking_event_matches VALUES(1301,1101,1000,'matched',NOW())");
    const before = await snapshot();
    await expect(execute(result.reviewHash)).rejects.toMatchObject({ code: "CLAIM_DISPATCH_REVIEW_CHANGED" });
    expect(await snapshot()).toEqual(before); expect(hook).not.toHaveBeenCalled();
  });
  it("discovery uses read-only snapshot and reports split versus unproved versus whole-source candidates", async () => {
    await allocation(); const before = await snapshot();
    const ready = await tool().run({ ...flags, sourceItemId:null, actor:null, reason:null });
    expect(ready).toMatchObject({ status:"discovery_only",total_picked_units:"5",cohorts:[{cohort:"requires_exact_source_preview",physical_units:"5",lines:1}] });
    await pool.query("DELETE FROM wms.carrier_dispatch_commands");
    expect(await tool().run({ ...flags, sourceItemId:null,actor:null,reason:null })).toMatchObject({cohorts:[{cohort:"no_current_carrier_proof"}]});
    await pool.query("UPDATE wms.physical_shipment_items SET quantity_shipped=1");
    expect(await tool().run({ ...flags, sourceItemId:null,actor:null,reason:null })).toMatchObject({cohorts:[{cohort:"split_or_partial_source"}]});
    expect((await snapshot()).slice(0,7)).toEqual(before.slice(0,7));
  });
});

describe("historical repair CLI admission", () => {
  it("defaults discovery to read-only and never accepts bulk apply", () => {
    expect(parseFlags([])).toMatchObject({mode:"dry-run", sourceItemId:null, limit:50});
    expect(() => parseFlags(["--execute", "--review-hash="+"a".repeat(64), "--actor=a", "--reason=b"])).toThrow();
  });
  it.each([
    ["--source-item-id=101"],
    ["--source-item-id=1.4", "--actor=a", "--reason=b"],
    ["--limit=all"],
    ["--execute", "--dry-run"],
    ["--source-item-id=101", "--source-item-id=102", "--actor=a", "--reason=b"],
    ["--execute", "--source-item-id=101", "--actor=a", "--reason=b", "--review-hash=not-reviewed"],
  ].map(args => [args]))("rejects incomplete or ambiguous arguments %j", (args) => {
    expect(() => parseFlags(args)).toThrow();
  });
  it("admits only the exact source, actor/reason and review hash for execute", () => {
    expect(parseFlags(["--execute","--source-item-id=101","--actor=a","--reason=b","--review-hash="+"a".repeat(64)]))
      .toMatchObject({mode:"execute",sourceItemId:101,actor:"a",reason:"b",reviewHash:"a".repeat(64)});
  });
});
