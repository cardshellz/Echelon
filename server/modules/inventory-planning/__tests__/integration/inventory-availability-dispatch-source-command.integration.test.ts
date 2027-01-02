import { createHash } from "node:crypto";
import type { ReadReviewedShipStationConfirmedSource } from "../../../shipping/reviewed-shipstation-confirmed-source.api";
import { createHistoricalDispatchTool, parseFlags } from "../../../../../scripts/repair-historical-picked-dispatch";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { buildHistoricalPickedDispatchBundle } from "../../../../../script/server-build-artifacts";
import { resolve } from "node:path";
import type { Pool } from "pg";
import { cutoverCompositionBaseSql } from "../fixtures/inventory-cutover-composition-database.fixture";
import { installWalmartPublicationInventoryFixture, activateWalmartPublicationInventoryFixture } from "../fixtures/walmart-publication-inventory.fixture";
import { installPublicationSelectionWorkFixture } from "../fixtures/publication-selection-work.fixture";
import { createAuthorityAwareInventoryPublicationService } from "../../infrastructure/inventory-availability-runtime-publication.repository";
import { prepareHistoricalCustodyPublicationFence } from "../../infrastructure/inventory-availability-dispatch-publication";
import { prepareHistoricalShipmentProjectionPublicationFence } from "../../historical-shipment-projection-publication.api";
import { sealDropshipMapping } from "../fixtures/dropship-ebay-stock.fixture";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalClaimDispatchBeforeCommit } from "../../application/inventory-availability-dispatch.port";
import { PostgresCanonicalClaimDispatchRepository } from "../../infrastructure/inventory-availability-dispatch.repository";
import { PostgresCanonicalClaimDispatchSourceCommandResolver } from "../../infrastructure/inventory-availability-dispatch-source-command.repository";
import { PostgresCanonicalClaimInventoryRepository } from "../../../inventory/infrastructure/canonical-claim-inventory.repository";
import { WmsCanonicalClaimDispatchSourceOwner } from "../../../wms/infrastructure/canonical-claim-dispatch-source";
import { ReviewedHistoricalShipmentProjectionRepository } from "../../../wms/infrastructure/reviewed-historical-shipment-projection.repository";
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
const historicalOmsBaseSql = `
  CREATE TABLE oms.oms_orders(id bigint PRIMARY KEY,status text,fulfillment_status text,financial_status text DEFAULT 'paid',cancelled_at timestamp,refunded_at timestamp);
  CREATE TABLE oms.oms_order_lines(id bigint PRIMARY KEY,order_id bigint,product_variant_id integer,fulfillment_status text,
    authority_fulfillable_quantity integer,cancelled_quantity integer,refunded_quantity integer);
`;
const historicalEvidenceSql = `
  CREATE TABLE wms.package_allocation_groups(id bigint PRIMARY KEY,current_version integer);
  CREATE TABLE wms.package_allocation_package_bindings(id bigint PRIMARY KEY,package_allocation_group_id bigint,provider text,provider_physical_shipment_id text);
  CREATE TABLE wms.shipping_provider_labels(id bigint PRIMARY KEY,provider text,provider_label_id text,tracking_number text,
    label_status text,voided_at timestamptz,label_direction text,normalized_tracking_number text);
  CREATE TABLE wms.carrier_dispatch_commands(id bigint PRIMARY KEY,shipping_provider_label_id bigint,carrier_tracking_event_id bigint,status text,lease_expires_at timestamptz,lease_owner text,last_error_code text,source text,created_by text,result_evidence jsonb DEFAULT '{}',next_attempt_at timestamptz,succeeded_at timestamptz,attempt_count integer DEFAULT 0,consecutive_failure_count integer DEFAULT 0);
  CREATE TABLE wms.shipping_provider_label_links(shipping_provider_label_id bigint,legacy_wms_shipment_id integer,source text);
  CREATE TABLE wms.carrier_tracking_events(id bigint PRIMARY KEY,dispatch_evidence text,normalized_tracking_number text,event_hash text);
  CREATE TABLE wms.carrier_tracking_event_matches(id bigint PRIMARY KEY,carrier_tracking_event_id bigint,shipping_provider_label_id bigint,
    match_status text,created_at timestamptz);

  CREATE TABLE oms.shopify_label_void_work(id bigint PRIMARY KEY,physical_shipment_id bigint,oms_order_id bigint);
  CREATE TABLE oms.channel_fulfillment_pushes(id bigint PRIMARY KEY,oms_order_id bigint,push_status text);
  CREATE TABLE oms.channel_fulfillment_push_items(id bigint PRIMARY KEY,channel_fulfillment_push_id bigint,physical_shipment_item_id bigint,
    oms_order_line_id bigint,quantity_pushed integer);
  CREATE TABLE oms.package_allocation_commercial_fulfillment_activations(id bigint PRIMARY KEY,package_allocation_plan_id bigint,channel_fulfillment_push_id bigint);
`;
const historicalReturnEvidenceSql = `
  CREATE SCHEMA returns;
  CREATE TABLE returns.customer_return_claimed_quantities(wms_order_item_id integer PRIMARY KEY,claimed_quantity bigint);
  CREATE TABLE returns.return_cases(id bigint PRIMARY KEY,oms_order_id bigint);
  CREATE TABLE returns.return_case_items(id bigint PRIMARY KEY,return_case_id bigint,oms_order_line_id bigint,wms_order_item_id integer);
  CREATE TABLE wms.returns(id bigint PRIMARY KEY,order_id integer);
  CREATE TABLE wms.return_items(id bigint PRIMARY KEY,return_id bigint,order_item_id integer,oms_order_line_id bigint);
`;
const historicalRefundAttributionSql = `
  CREATE SCHEMA IF NOT EXISTS channels;
  CREATE TABLE IF NOT EXISTS channels.channels(id integer PRIMARY KEY,name text NOT NULL,provider text NOT NULL,status text NOT NULL DEFAULT 'pending_setup',sync_enabled boolean DEFAULT false,sync_mode text DEFAULT 'dry_run');
  CREATE TABLE IF NOT EXISTS channels.channel_connections(id integer PRIMARY KEY,channel_id integer NOT NULL);
  ALTER TABLE channels.channel_connections ADD COLUMN IF NOT EXISTS shop_domain text;
  ALTER TABLE oms.oms_orders ADD COLUMN IF NOT EXISTS channel_id integer,ADD COLUMN IF NOT EXISTS external_order_id text,ADD COLUMN IF NOT EXISTS refund_amount_cents bigint DEFAULT 0;
  ALTER TABLE oms.oms_order_lines ADD COLUMN IF NOT EXISTS external_line_item_id text;
  CREATE TABLE oms.oms_order_events(id bigint PRIMARY KEY,order_id bigint,event_type text,details jsonb);
  CREATE TABLE oms.order_line_adjustments(id bigint PRIMARY KEY,order_id bigint,order_line_id bigint,external_line_item_id text,source_event_id text,source text,adjustment_type text,quantity integer,restock_policy text);
  CREATE TABLE oms.webhook_inbox(id integer PRIMARY KEY,provider text,topic text,status text,processed_at timestamptz,payload jsonb,source_domain text);
`;
const historicalRefundAttributionSeedSql = `
  INSERT INTO channels.channels(id,name,provider,status) VALUES(999,'Refund proof Shopify','shopify','paused') ON CONFLICT(id) DO UPDATE SET provider='shopify';
  INSERT INTO channels.channel_connections(id,channel_id,shop_domain) VALUES(999,999,'fixture.myshopify.com') ON CONFLICT(id) DO UPDATE SET shop_domain='fixture.myshopify.com';
  UPDATE oms.oms_orders SET channel_id=999,external_order_id='9000',refund_amount_cents=100,financial_status='partially_refunded',refunded_at=NOW() WHERE id=900;
  UPDATE oms.oms_order_lines SET external_line_item_id='9001' WHERE id=800;
  UPDATE oms.oms_order_lines SET external_line_item_id='9002' WHERE id=801;
  INSERT INTO oms.oms_order_events VALUES(901,900,'refunded','{"source":"shopify_webhook","refundId":"9900","thisRefundCents":100,"cumulativeRefundCents":100,"refundedLineItems":1}');
  INSERT INTO oms.order_line_adjustments VALUES(901,900,801,'9002','9900','shopify_webhook','refund',1,'no_restock');
  INSERT INTO oms.webhook_inbox VALUES(901,'shopify','refunds/create','succeeded',NOW(),'{"id":9900,"order_id":9000,"refund_line_items":[{"line_item_id":9002,"quantity":1,"restock_type":"no_restock"}]}','fixture.myshopify.com');
`;
const historicalFixtureSql = `${dispatchRuntimeFixtureSql}
  ALTER TABLE wms.orders ADD COLUMN oms_fulfillment_order_id text, ADD COLUMN source text, ADD COLUMN source_table_id text;
  ALTER TABLE wms.order_items ADD COLUMN oms_order_line_id bigint, ADD COLUMN quantity integer,
    ADD COLUMN picked_quantity integer, ADD COLUMN fulfilled_quantity integer;
  ALTER TABLE wms.outbound_shipment_items ADD COLUMN split_root_shipment_item_id integer, ADD COLUMN tracking_id text, ADD COLUMN commercial_requested_qty integer;
  ALTER TABLE wms.outbound_shipments ADD COLUMN external_fulfillment_id text, ADD COLUMN tracking_number text,
    ADD COLUMN review_reason text, ADD COLUMN shipping_engine text, ADD COLUMN shipstation_order_id integer, ADD COLUMN engine_order_ref text;
  ALTER TABLE wms.physical_shipments ADD COLUMN provider text, ADD COLUMN provider_physical_shipment_id text, ADD COLUMN tracking_number text;
  ALTER TABLE wms.physical_shipment_items ADD COLUMN shipment_request_item_id bigint;
  ALTER TABLE inventory.inventory_transactions ADD COLUMN voided_at timestamptz;
  CREATE TABLE inventory.operational_shipment_dispatch_receipts(id bigint PRIMARY KEY,source_shipment_item_id integer,physical_shipment_item_id bigint);
  ${historicalOmsBaseSql}
  ${historicalEvidenceSql}
  ALTER TABLE wms.outbound_shipments ADD COLUMN address_changed_after_label boolean NOT NULL DEFAULT false,
    ADD COLUMN returned_at timestamp,ADD COLUMN lost_at timestamptz,ADD COLUMN tracking_url text,ADD COLUMN carrier text,
    ADD COLUMN service_code text,ADD COLUMN shipped_at timestamp,ADD COLUMN shopify_fulfillment_id text,
    ADD COLUMN carrier_cost_cents bigint,ADD COLUMN carrier_cost_source text,ADD COLUMN carrier_cost_recorded_at timestamp,
    ADD COLUMN dunnage_cost_cents bigint,ADD COLUMN updated_at timestamp;
  ALTER TABLE wms.physical_shipments ADD COLUMN carrier text,ADD COLUMN service_code text,ADD COLUMN ship_date timestamptz,
    ADD COLUMN shipment_request_id bigint,ADD COLUMN shipping_engine_order_id bigint;
  ALTER TABLE wms.shipping_provider_labels ADD COLUMN provider_order_id text,ADD COLUMN carrier text,ADD COLUMN service_code text;
  ALTER TABLE wms.shipping_provider_label_links ADD COLUMN id bigint GENERATED ALWAYS AS IDENTITY,
    ADD COLUMN shipment_request_id bigint,ADD COLUMN shipping_engine_order_id bigint,ADD COLUMN physical_shipment_id bigint;
  ALTER TABLE oms.channel_fulfillment_pushes ADD COLUMN physical_shipment_id bigint;
  CREATE TABLE wms.shipment_requests (id bigint PRIMARY KEY,wms_order_id integer,request_status text,legacy_wms_shipment_id integer);
  CREATE TABLE wms.shipment_request_items (id bigint PRIMARY KEY,shipment_request_id bigint);
  CREATE TABLE wms.shipping_engine_orders (id bigint PRIMARY KEY,shipment_request_id bigint,provider text,provider_order_id text);
  CREATE TABLE oms.shipstation_label_recovery_work (provider_label_id bigint PRIMARY KEY,state text);
  CREATE TABLE wms.ebay_label_replacement_work (shipping_provider_label_id bigint PRIMARY KEY,state text);
  ${historicalReturnEvidenceSql}
  ${historicalRefundAttributionSql}
  ${readFileSync("migrations/900000099000022980001_historical_shipment_projection_receipts.sql","utf8")}`;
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
    hook.mockReset().mockImplementation(async () => undefined);
    await pool.query(`TRUNCATE inventory.operational_shipment_dispatch_receipts, wms.package_allocation_source_lines,wms.package_allocation_group_source_lines,
      wms.package_allocation_groups,wms.package_allocation_plans,wms.package_allocation_package_bindings,wms.package_allocation_entries,
      wms.shipping_provider_labels,wms.shipping_provider_label_links,wms.carrier_dispatch_commands,wms.carrier_tracking_events,wms.carrier_tracking_event_matches,
      oms.oms_orders,oms.oms_order_lines,oms.oms_order_events,oms.order_line_adjustments,oms.webhook_inbox,oms.shopify_label_void_work,oms.channel_fulfillment_pushes,
      oms.channel_fulfillment_push_items,oms.package_allocation_commercial_fulfillment_activations,
      wms.historical_shipment_projection_receipts,wms.shipment_request_items,wms.shipment_requests,wms.shipping_engine_orders,oms.shipstation_label_recovery_work,wms.ebay_label_replacement_work,
      returns.customer_return_claimed_quantities,returns.return_case_items,returns.return_cases,wms.return_items,wms.returns;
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
      INSERT INTO wms.carrier_dispatch_commands VALUES(1200,1000,1100,'succeeded',NULL,NULL,NULL);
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
  async function siblingCorrectionWait(targetPool = pool) {
    await targetPool.query(`INSERT INTO wms.order_items(id,order_id,product_id,quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
        VALUES(72,70,105,2,0,2,'completed',false,1);
      INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,wms_order_item_id,product_variant_id,quantity_shipped)
        VALUES(702,700,72,105,2);
      INSERT INTO wms.pick_corrections(order_item_id,physical_shipment_id,declared_quantity,state,created_at,updated_at)
        VALUES(72,700,2,'confirmation_required',NOW(),NOW());
      UPDATE wms.carrier_tracking_events SET event_hash=repeat('e',64);
      UPDATE wms.carrier_dispatch_commands SET status='retry_scheduled',last_error_code='PICK_CORRECTION_REQUIRED',
        lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=NOW(),attempt_count=10;`);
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
  function normalDispatch(input = request()) {
    const owner = new WmsCanonicalClaimDispatchSourceOwner();
    const resolver = new PostgresCanonicalClaimDispatchSourceCommandResolver(owner);
    const repository = new PostgresCanonicalClaimDispatchRepository(pool, owner, new PostgresCanonicalClaimInventoryRepository(), hook, () => DISPATCH_TIME);
    return repository.dispatchPrepared((client) => resolver.resolve(client, input));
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
  async function partitionFixture(settleSecond = true, targetPool = pool, settleFirst = true) {
    // Post both child receipts before physical allocation materialization, so
    // their immutable physical pointers are NULL, exactly like older history.
    await targetPool.query(`UPDATE wms.outbound_shipment_items SET qty=1,tracking_id='12345' WHERE id=101;
      UPDATE wms.outbound_shipments SET external_fulfillment_id='shipstation_shipment:12345',tracking_number='TRACK1' WHERE id=90;
      UPDATE wms.outbound_shipment_items SET qty=2,split_root_shipment_item_id=101,tracking_id='12346' WHERE id=102;
      UPDATE wms.outbound_shipments SET external_fulfillment_id='shipstation_shipment:12346',tracking_number='TRACK2' WHERE id=91;
      INSERT INTO wms.outbound_shipments(id,order_id,external_fulfillment_id,tracking_number) VALUES(92,70,'shipstation_shipment:12347','TRACK3');
      INSERT INTO wms.outbound_shipment_items(id,shipment_id,order_item_id,product_variant_id,qty,from_location_id,split_root_shipment_item_id,tracking_id)
        VALUES(103,92,71,105,2,50,101,'12347');`);
    const owner = new WmsCanonicalClaimDispatchSourceOwner();
    const resolver = new PostgresCanonicalClaimDispatchSourceCommandResolver(owner);
    const store = new PostgresCanonicalClaimDispatchRepository(targetPool, owner,new PostgresCanonicalClaimInventoryRepository(),async()=>undefined,()=>DISPATCH_TIME);
    if(settleFirst) await store.dispatchPrepared((client)=>resolver.resolve(client,{...request(),sourceShipmentItemId:102,outboundShipmentId:91,quantity:"2"}));
    if(settleSecond) await store.dispatchPrepared((client)=>resolver.resolve(client,{...request(),sourceShipmentItemId:103,outboundShipmentId:92,quantity:"2"}));
    await targetPool.query(`INSERT INTO wms.package_allocation_source_lines VALUES(200,101,5,71,105,'customer_fulfillment',NULL,NULL,300);
      INSERT INTO wms.package_allocation_groups VALUES(201,3);
      INSERT INTO wms.package_allocation_group_source_lines VALUES(201,200);
      INSERT INTO wms.package_allocation_plans VALUES(202,201,1,'proposed'),(205,201,2,'proposed'),(206,201,3,'proposed');
      INSERT INTO wms.package_allocation_package_bindings VALUES(203,201,'shipstation','12345'),(213,201,'shipstation','12346'),(223,201,'shipstation','12347');
      INSERT INTO wms.package_allocation_entries VALUES
        (204,202,201,200,203,1,'primary_transfer','package',1000,'stable-root','entry-root'),
        (214,205,201,200,213,2,'primary_transfer','package',1001,'stable-child1','entry-child1'),
        (224,206,201,200,223,2,'primary_transfer','package',1002,'stable-child2','entry-child2'),
        (234,206,201,200,203,1,'primary_transfer','package',1000,'stable-root','entry-root'),
        (244,206,201,200,213,2,'primary_transfer','package',1001,'stable-child1','entry-child1');
      INSERT INTO wms.physical_shipments(id,status,provider,provider_physical_shipment_id,tracking_number) VALUES(710,'shipped','shipstation','12346','TRACK2'),(720,'shipped','shipstation','12347','TRACK3');
      UPDATE wms.physical_shipment_items SET physical_shipment_id=710,legacy_wms_shipment_item_id=NULL,package_allocation_entry_id=214,
        shipment_request_item_id=300,quantity_shipped=2 WHERE id=701;
      INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,package_allocation_entry_id,shipment_request_item_id,
        wms_order_item_id,product_variant_id,quantity_shipped) VALUES(702,720,224,300,71,105,2),(703,700,204,300,71,105,1);
      INSERT INTO wms.shipping_provider_labels VALUES(1001,'shipstation','12346','TRACK2','active',NULL,'outbound','TRACK2'),
        (1002,'shipstation','12347','TRACK3','active',NULL,'outbound','TRACK3');
      INSERT INTO wms.shipping_provider_label_links VALUES(1001,91,'legacy_provider_physical_identity'),(1002,92,'legacy_provider_physical_identity');
      UPDATE wms.carrier_dispatch_commands SET status='review_required',last_error_code='CARRIER_DISPATCH_APPLICATION_FAILED' WHERE id=1200;
      INSERT INTO wms.carrier_tracking_events VALUES(1101,'confirmed','TRACK2'),(1102,'confirmed','TRACK3');
      INSERT INTO wms.carrier_dispatch_commands VALUES(1201,1001,1101,'succeeded',NULL,NULL,NULL),(1202,1002,1102,'succeeded',NULL,NULL,NULL);
      INSERT INTO wms.carrier_tracking_event_matches VALUES(1301,1101,1001,'matched',NOW()),(1302,1102,1002,'matched',NOW());
      INSERT INTO oms.channel_fulfillment_pushes VALUES(1400,900,'success');
      INSERT INTO oms.channel_fulfillment_push_items VALUES(1401,1400,703,800,1);
      INSERT INTO oms.package_allocation_commercial_fulfillment_activations VALUES(1402,202,1400);`);
  }
  async function unpostedPartitionFixture(targetPool=pool) {
    await partitionFixture(false,targetPool,false);
    await targetPool.query(`UPDATE wms.carrier_dispatch_commands SET status='review_required',last_error_code='CARRIER_DISPATCH_APPLICATION_FAILED';
      UPDATE wms.carrier_tracking_events SET event_hash=repeat('e',64);
      INSERT INTO oms.channel_fulfillment_pushes VALUES(1403,900,'success'),(1404,900,'success');
      INSERT INTO oms.channel_fulfillment_push_items VALUES(1405,1403,701,800,2),(1406,1404,702,800,2);
      INSERT INTO oms.package_allocation_commercial_fulfillment_activations VALUES(1407,205,1403),(1408,206,1404);`);
  }
  async function seedPostRefundCancelled(targetPool=pool) {
    await targetPool.query(`ALTER TABLE wms.outbound_shipments ADD COLUMN IF NOT EXISTS engine_shipment_ref text,
        ADD COLUMN IF NOT EXISTS address_changed_after_label boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS returned_at timestamp,ADD COLUMN IF NOT EXISTS lost_at timestamptz,ADD COLUMN IF NOT EXISTS shipped_at timestamp;
      ALTER TABLE wms.physical_shipments ADD COLUMN IF NOT EXISTS ship_date timestamptz,ADD COLUMN IF NOT EXISTS shipment_request_id bigint,ADD COLUMN IF NOT EXISTS shipping_engine_order_id bigint;
      ALTER TABLE wms.shipping_provider_labels ADD COLUMN IF NOT EXISTS provider_order_id text;
      ALTER TABLE wms.shipping_provider_label_links ADD COLUMN IF NOT EXISTS id bigint GENERATED ALWAYS AS IDENTITY,
        ADD COLUMN IF NOT EXISTS shipment_request_id bigint,ADD COLUMN IF NOT EXISTS shipping_engine_order_id bigint,ADD COLUMN IF NOT EXISTS physical_shipment_id bigint;
      ALTER TABLE oms.channel_fulfillment_pushes ADD COLUMN IF NOT EXISTS physical_shipment_id bigint;
      CREATE TABLE IF NOT EXISTS wms.shipment_requests (id bigint PRIMARY KEY,wms_order_id integer,request_status text,legacy_wms_shipment_id integer);
      CREATE TABLE IF NOT EXISTS wms.shipment_request_items (id bigint PRIMARY KEY,shipment_request_id bigint);
      CREATE TABLE IF NOT EXISTS wms.shipping_engine_orders (id bigint PRIMARY KEY,shipment_request_id bigint,provider text,provider_order_id text);
      CREATE TABLE IF NOT EXISTS oms.shipstation_label_recovery_work (provider_label_id bigint PRIMARY KEY,state text);
      CREATE TABLE IF NOT EXISTS wms.ebay_label_replacement_work (shipping_provider_label_id bigint PRIMARY KEY,state text);
      UPDATE wms.outbound_shipments SET status='cancelled',cancelled_at=(SELECT refunded_at FROM oms.oms_orders WHERE id=900),
        shipping_engine='shipstation',shipstation_order_id=998,engine_order_ref='998' WHERE id=90;
      UPDATE wms.outbound_shipments SET status='cancelled' WHERE id=91;
      INSERT INTO wms.outbound_shipments(id,order_id,status,shipping_engine,shipstation_order_id,engine_order_ref,engine_shipment_ref,external_fulfillment_id)
        VALUES(92,70,'queued','shipstation',998,'998','echelon-wms-shp-90','shipstation_combined:12345:order:70');
      INSERT INTO wms.outbound_shipment_items(id,shipment_id,order_item_id,product_variant_id,qty,from_location_id)
        VALUES(103,90,72,105,1,50);
      INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,legacy_wms_shipment_item_id,wms_order_item_id,product_variant_id,quantity_shipped)
        VALUES(702,700,103,72,105,1);
      UPDATE wms.physical_shipments SET ship_date=(SELECT refunded_at-interval '1 hour' FROM oms.oms_orders WHERE id=900),shipping_engine_order_id=7000;
      INSERT INTO wms.shipment_requests VALUES(7001,70,'shipped',90);
      INSERT INTO wms.shipping_engine_orders VALUES(7000,7001,'shipstation','998');
      UPDATE wms.shipping_provider_labels SET provider_order_id='998';
      INSERT INTO wms.shipping_provider_label_links(shipping_provider_label_id,legacy_wms_shipment_id,source,physical_shipment_id,shipping_engine_order_id)
        VALUES(1000,90,'legacy_provider_order_key',NULL,NULL),(1000,92,'legacy_provider_physical_identity',NULL,NULL),
          (1000,NULL,'provider_physical_identity',700,NULL),(1000,NULL,'provider_order_identity',NULL,7000);
      ALTER TABLE wms.carrier_tracking_events ADD COLUMN IF NOT EXISTS event_occurred_at timestamptz,
        ADD COLUMN IF NOT EXISTS event_time_source text,ADD COLUMN IF NOT EXISTS canonical_status text,
        ADD COLUMN IF NOT EXISTS actual_delivery_at timestamptz,ADD COLUMN IF NOT EXISTS received_at timestamptz;
      ALTER TABLE wms.carrier_dispatch_commands ADD COLUMN IF NOT EXISTS dispatch_occurred_at timestamptz;
      UPDATE wms.carrier_tracking_events SET event_hash=repeat('d',64),event_time_source='carrier_event',canonical_status='in_transit',
        event_occurred_at=(SELECT refunded_at-interval '30 minutes' FROM oms.oms_orders WHERE id=900),
        received_at=(SELECT refunded_at-interval '29 minutes' FROM oms.oms_orders WHERE id=900);
      UPDATE wms.carrier_dispatch_commands SET dispatch_occurred_at=(SELECT event_occurred_at FROM wms.carrier_tracking_events WHERE id=1100),
        status='review_required',source='carrier_tracking_reconciler',
        last_error_code='CARRIER_DISPATCH_PACKAGE_NOT_RESOLVED',lease_owner=NULL,lease_expires_at=NULL;`);
  }
  async function seedPostRefundLaterDelivery(targetPool=pool) {
    await targetPool.query(`UPDATE wms.carrier_tracking_events SET event_occurred_at=(SELECT refunded_at+interval '1 hour' FROM oms.oms_orders),
        received_at=(SELECT refunded_at+interval '2 hours' FROM oms.oms_orders);
      UPDATE wms.carrier_dispatch_commands SET dispatch_occurred_at=(SELECT event_occurred_at FROM wms.carrier_tracking_events);
      INSERT INTO wms.carrier_tracking_events(id,dispatch_evidence,normalized_tracking_number,event_hash,event_time_source,canonical_status,event_occurred_at,actual_delivery_at,received_at)
        SELECT 1101,'confirmed','TRACK1',repeat('f',64),'carrier_event','delivered',refunded_at+interval '2 days',refunded_at+interval '2 days',refunded_at+interval '3 days' FROM oms.oms_orders WHERE id=900;
      INSERT INTO wms.carrier_tracking_event_matches VALUES(1301,1101,1000,'matched',NOW());`);
  }
  const closedFlags={...flags,custodyOnly:true,shipStationClosedSource:true};
  const providerClosedObservation={provider:"shipstation",orderId:998,orderKey:"echelon-wms-shp-90",orderNumber:"#closed-fixture",
    status:"shipped",modifiedAt:"2026-11-01T17:00:00Z",shipmentCount:0,
    items:[{sourceId:101,sku:"FIXTURE-105",quantity:5}]} as const;
  const readClosedOrder=async(id:number)=>{expect(id).toBe(998);return structuredClone({...providerClosedObservation,items:[...providerClosedObservation.items]})};
  async function seedProviderClosed(targetPool=pool){
    await targetPool.query(`ALTER TABLE wms.orders ADD COLUMN IF NOT EXISTS order_number text, ADD COLUMN IF NOT EXISTS combined_group_id integer;
      ALTER TABLE wms.order_items ADD COLUMN IF NOT EXISTS sku text;
      ALTER TABLE wms.outbound_shipments ADD COLUMN IF NOT EXISTS shipstation_order_key text,ADD COLUMN IF NOT EXISTS engine_shipment_ref text,
        ADD COLUMN IF NOT EXISTS address_changed_after_label boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS returned_at timestamp,ADD COLUMN IF NOT EXISTS lost_at timestamptz,ADD COLUMN IF NOT EXISTS shipped_at timestamp;
      ALTER TABLE wms.shipping_provider_labels ADD COLUMN IF NOT EXISTS provider_order_id text;
      CREATE TABLE IF NOT EXISTS wms.shipment_requests (id bigint PRIMARY KEY,wms_order_id integer,request_status text,legacy_wms_shipment_id integer);
      DELETE FROM wms.carrier_tracking_event_matches;DELETE FROM wms.carrier_dispatch_commands;DELETE FROM wms.carrier_tracking_events;
      DELETE FROM wms.shipping_provider_label_links;DELETE FROM wms.shipping_provider_labels;
      DELETE FROM wms.physical_shipment_items;DELETE FROM wms.physical_shipments;
      DELETE FROM wms.outbound_shipment_items WHERE id=102;DELETE FROM wms.outbound_shipments WHERE id=91;
      UPDATE wms.orders SET warehouse_status='completed',order_number='#closed-fixture',combined_group_id=NULL WHERE id=70;
      UPDATE wms.order_items SET sku='FIXTURE-105',fulfilled_quantity=0,status='completed' WHERE id=71;
      UPDATE wms.outbound_shipments SET status='queued',shipstation_order_id=998,shipstation_order_key='echelon-wms-shp-90',
        shipping_engine='shipstation',engine_order_ref='998',engine_shipment_ref='echelon-wms-shp-90' WHERE id=90;
      UPDATE oms.oms_orders SET financial_status='paid' WHERE id=900;`);
  }
  const confirmedFlags={...flags,custodyOnly:true,shipStationConfirmedSource:true};
  const confirmedOrder={orderId:998,orderKey:"echelon-wms-shp-90",orderNumber:"#confirmed-fixture",status:"shipped" as const,modifiedAt:"2026-12-01T12:00:00Z"};
  const readConfirmedSource:ReadReviewedShipStationConfirmedSource=async scope=>{
    expect(scope).toMatchObject({orderId:998,orderNumber:"#confirmed-fixture",shipmentId:12345,sourceId:101,sku:"FIXTURE-105",quantity:5,
      trackingHash:createHash("sha256").update("TRACK1").digest("hex")});
    return {provider:"shipstation",order:confirmedOrder,closedOrders:[confirmedOrder],shipmentId:scope.shipmentId,
      sourceId:scope.sourceId,trackingHash:scope.trackingHash,items:[{sourceId:scope.sourceId,sku:scope.sku,quantity:scope.quantity}]};
  };
  async function seedConfirmedSource(targetPool=pool,partial=false){
    await targetPool.query(`ALTER TABLE wms.orders ADD COLUMN IF NOT EXISTS order_number text;
      ALTER TABLE wms.order_items ADD COLUMN IF NOT EXISTS sku text;
      UPDATE wms.orders SET warehouse_status='shipped',order_number='#confirmed-fixture' WHERE id=70;
      UPDATE wms.order_items SET sku='FIXTURE-105',status='completed' WHERE id=71;
      UPDATE wms.outbound_shipment_items SET from_location_id=50 WHERE id=101;
      DELETE FROM wms.outbound_shipment_items WHERE id=102; DELETE FROM wms.outbound_shipments WHERE id=91;
      ALTER TABLE wms.shipping_provider_labels ADD COLUMN IF NOT EXISTS provider_order_id text;
      UPDATE wms.shipping_provider_labels SET provider_order_id='998' WHERE id=1000;
      UPDATE wms.carrier_tracking_events SET event_hash=repeat('a',64) WHERE id=1100;
      UPDATE wms.carrier_dispatch_commands SET status='review_required',source='carrier_tracking_reconciler',
        last_error_code='${partial?"CARRIER_DISPATCH_APPLICATION_FAILED":"CARRIER_DISPATCH_PROVIDER_LOOKUP_FAILED"}',
        lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=NULL,succeeded_at=NULL WHERE id=1200;
      UPDATE oms.oms_orders SET financial_status='paid',fulfillment_status='${partial?"partial":"fulfilled"}' WHERE id=900;`);
  }
  it.each([false,true])("explicit confirmed provider source preview preserves physical and commercial authority (partial=%s)",async partial=>{
    await seedConfirmedSource(pool,partial);const before=await projectionSnapshot();
    await expect(createHistoricalDispatchTool(pool,hook).run({...flags,custodyOnly:true})).rejects.toMatchObject({code:partial?"HISTORICAL_DISPATCH_COMMERCIAL_CONFLICT":"WMS_DISPATCH_CARRIER_PROOF_REQUIRED"});
    const result=await createHistoricalDispatchTool(pool,hook,undefined,readConfirmedSource).run(confirmedFlags);
    expect(result).toMatchObject({status:"ready",plan:{quantity:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0",command:{physicalShipmentId:"700",physicalShipmentItemId:"701"}},
      reviewedShipStationConfirmedSource:{policy:"historical_shipstation_confirmed_physical_source_v1",carrier:{command_id:"1200"}}});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it.each([
    ["held order","UPDATE wms.orders SET on_hold=1"],
    ["missing original bin","UPDATE wms.outbound_shipment_items SET from_location_id=NULL WHERE id=101"],
    ["unmapped physical package member","INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,wms_order_item_id,product_variant_id,quantity_shipped) VALUES(702,700,71,105,1)"],
    ["provider identity changed","UPDATE wms.shipping_provider_labels SET provider_order_id='999' WHERE id=1000"],
    ["open picker correction","INSERT INTO wms.pick_corrections(order_item_id,physical_shipment_id,declared_quantity,state,created_at,updated_at) VALUES(71,700,5,'confirmation_required',NOW(),NOW())"],
    ["leased command","UPDATE wms.carrier_dispatch_commands SET lease_owner='active'"],
    ["wrong event","UPDATE wms.carrier_tracking_events SET dispatch_evidence='not_confirmed'"],
    ["void label","UPDATE wms.shipping_provider_labels SET label_status='voided'"],
    ["actual refund","UPDATE oms.oms_order_lines SET refunded_quantity=1"],
    ["unfulfilled target line","UPDATE oms.oms_order_lines SET fulfillment_status='partial'"],
  ])("confirmed provider source refuses %s",async(_name,patch)=>{
    await seedConfirmedSource(pool,false);await pool.query(patch);const before=await projectionSnapshot();
    await expect(createHistoricalDispatchTool(pool,hook,undefined,readConfirmedSource).run(confirmedFlags)).rejects.toBeDefined();
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("fences changed provider proof without overwriting original parked carrier command",async()=>{
    await seedConfirmedSource(pool,false);
    let modified=confirmedOrder.modifiedAt;
    const reader:ReadReviewedShipStationConfirmedSource=async scope=>{
      const result=await readConfirmedSource(scope);return {...result,order:{...result.order,modifiedAt:modified},closedOrders:[{...result.order,modifiedAt:modified}]};
    };
    const t=createHistoricalDispatchTool(pool,hook,undefined,reader),ready=await t.run(confirmedFlags);
    if(!("reviewHash" in ready))throw Error("Expected reviewed provider source");
    modified="2026-12-01T12:01:00Z";const before=await projectionSnapshot();
    await expect(t.run({...confirmedFlags,mode:"execute",reviewHash:ready.reviewHash})).rejects.toMatchObject({code:"CLAIM_DISPATCH_REVIEW_CHANGED"});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("requires explicit confirmed-provider mode with custody-only and no other review mode",()=>{
    const exact=["--source-item-id=101","--actor=a","--reason=b"];
    expect(()=>parseFlags(["--shipstation-confirmed-source",...exact])).toThrow();
    expect(()=>parseFlags(["--shipstation-confirmed-source","--custody-only"])).toThrow();
    for(const other of ["--shipstation-closed-source","--post-refund-cancelled-source","--partition-member"])
      expect(()=>parseFlags(["--shipstation-confirmed-source","--custody-only",other,...exact])).toThrow();
    expect(parseFlags(["--shipstation-confirmed-source","--custody-only",...exact])).toMatchObject({shipStationConfirmedSource:true,custodyOnly:true});
  });
  const cancelledConfirmedFlags={...flags,custodyOnly:true,shipStationConfirmedCancelledSource:true};
  const readCancelledConfirmed:ReadReviewedShipStationConfirmedSource=async scope=>{
    const result=await readConfirmedSource(scope),order={...result.order,orderKey:"echelon-wms-shp-91"};
    return {...result,order,closedOrders:[order]};
  };
  async function seedCancelledConfirmedSource(targetPool=pool){
    await seedConfirmedSource(targetPool,false);
    await targetPool.query(`ALTER TABLE wms.outbound_shipments ADD COLUMN IF NOT EXISTS shipstation_order_key text,
        ADD COLUMN IF NOT EXISTS shipped_at timestamp,ADD COLUMN IF NOT EXISTS returned_at timestamp,ADD COLUMN IF NOT EXISTS lost_at timestamp,
        ADD COLUMN IF NOT EXISTS address_changed_after_label boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS held_at timestamp,ADD COLUMN IF NOT EXISTS on_hold_reason text,ADD COLUMN IF NOT EXISTS shipstation_order_id integer;
      ALTER TABLE wms.physical_shipments ADD COLUMN IF NOT EXISTS ship_date timestamptz,ADD COLUMN IF NOT EXISTS shipping_engine_order_id bigint;
      ALTER TABLE wms.carrier_dispatch_commands ADD COLUMN IF NOT EXISTS dispatch_occurred_at timestamptz;
      ALTER TABLE wms.carrier_tracking_events ADD COLUMN IF NOT EXISTS event_occurred_at timestamptz;
      ALTER TABLE wms.shipping_provider_label_links ADD COLUMN IF NOT EXISTS id bigint GENERATED ALWAYS AS IDENTITY,
        ADD COLUMN IF NOT EXISTS shipment_request_id bigint,ADD COLUMN IF NOT EXISTS shipping_engine_order_id bigint,ADD COLUMN IF NOT EXISTS physical_shipment_id bigint;
      CREATE TABLE IF NOT EXISTS wms.shipment_requests (id bigint PRIMARY KEY,wms_order_id integer,request_status text,legacy_wms_shipment_id integer);
      CREATE TABLE IF NOT EXISTS wms.shipment_request_items (id bigint PRIMARY KEY,shipment_request_id bigint);
      ALTER TABLE wms.shipment_request_items ADD COLUMN IF NOT EXISTS wms_order_item_id integer,ADD COLUMN IF NOT EXISTS quantity_requested integer,ADD COLUMN IF NOT EXISTS quantity_cancelled integer;
      CREATE TABLE IF NOT EXISTS wms.shipping_engine_orders (id bigint PRIMARY KEY,shipment_request_id bigint,provider text,provider_order_id text);
      UPDATE wms.outbound_shipments SET status='cancelled',cancelled_at='2026-12-01T10:00Z',shipped_at=NULL,tracking_number=NULL,external_fulfillment_id=NULL WHERE id=90;
      INSERT INTO wms.outbound_shipments(id,order_id,status,shipstation_order_key) VALUES(91,70,'queued','echelon-wms-shp-91');
      UPDATE wms.physical_shipments SET ship_date='2026-12-01T09:00Z',shipping_engine_order_id=500 WHERE id=700;
      UPDATE wms.physical_shipment_items SET shipment_request_item_id=600 WHERE id=701;
      UPDATE wms.carrier_dispatch_commands SET dispatch_occurred_at='2026-12-01T12:00Z',last_error_code='CARRIER_DISPATCH_PACKAGE_NOT_RESOLVED' WHERE id=1200;
      UPDATE wms.carrier_tracking_events SET event_occurred_at='2026-12-01T12:00Z' WHERE id=1100;
      INSERT INTO wms.shipment_requests(id,wms_order_id,request_status,legacy_wms_shipment_id) VALUES(400,70,'shipped',90);
      INSERT INTO wms.shipment_request_items(id,shipment_request_id,wms_order_item_id,quantity_requested,quantity_cancelled) VALUES(600,400,71,5,0);
      INSERT INTO wms.shipping_engine_orders(id,shipment_request_id,provider,provider_order_id) VALUES(500,400,'shipstation','998');
      INSERT INTO wms.shipping_provider_label_links(shipping_provider_label_id,legacy_wms_shipment_id,physical_shipment_id,shipment_request_id,shipping_engine_order_id,source) VALUES
        (1000,90,NULL,NULL,NULL,'provider_line_item_identity'),(1000,91,NULL,NULL,NULL,'legacy_provider_order_key'),
        (1000,NULL,700,NULL,NULL,'provider_physical_identity'),(1000,NULL,NULL,400,NULL,'canonical_request_identity'),(1000,NULL,NULL,NULL,500,'provider_order_identity');`);
  }
  it("proved cancelled provider line projection is explicit and does not change either header",async()=>{
    await seedCancelledConfirmedSource();
    const before=await projectionSnapshot(),t=createHistoricalDispatchTool(pool,hook,undefined,readCancelledConfirmed);
    await expect(t.run(confirmedFlags)).rejects.toMatchObject({code:"HISTORICAL_CONFIRMED_PROVIDER_SOURCE_UNPROVEN"});
    const ready=await t.run(cancelledConfirmedFlags);
    expect(ready).toMatchObject({status:"ready",reviewedShipStationConfirmedSource:{cancelledProjection:{
      cancelled_header:90,original_order_key_header:91,request_item_id:"600",request_id:"400",engine_id:"500"}}});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("accepts a proved cancelled projection's exact allocated physical source rather than requiring a legacy pointer",async()=>{
    await seedCancelledConfirmedSource();await allocation();
    // Historical physical request line is the exact cancelled source request.
    await pool.query("UPDATE wms.physical_shipment_items SET shipment_request_item_id=600 WHERE id=701; UPDATE wms.package_allocation_source_lines SET shipment_request_item_id=NULL WHERE id=200");
    const before=await projectionSnapshot();
    const ready=await createHistoricalDispatchTool(pool,hook,undefined,readCancelledConfirmed).run(cancelledConfirmedFlags);
    expect(ready).toMatchObject({status:"ready",reviewedShipStationConfirmedSource:{cancelledProjection:{cancelled_header:90,request_item_id:"600"}}});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("binds a pre-label administrative hold and closed split provider identity without clearing the hold",async()=>{
    await seedCancelledConfirmedSource();
    await pool.query(`UPDATE wms.outbound_shipments SET held=true,held_at='2026-11-28T09:00',on_hold_reason='historical manual hold' WHERE id=90;
      UPDATE wms.outbound_shipments SET shipstation_order_id=999 WHERE id=91;
      UPDATE wms.shipping_engine_orders SET provider_order_id='999' WHERE id=500;`);
    const reader:ReadReviewedShipStationConfirmedSource=async scope=>{
      const result=await readCancelledConfirmed(scope);
      return {...result,closedOrders:[result.order,{...result.order,orderId:999}]};
    };
    const before=await projectionSnapshot();
    await expect(createHistoricalDispatchTool(pool,hook,undefined,readCancelledConfirmed).run(cancelledConfirmedFlags)).rejects.toBeDefined();
    const ready=await createHistoricalDispatchTool(pool,hook,undefined,reader).run(cancelledConfirmedFlags);
    expect(ready).toMatchObject({status:"ready",reviewedShipStationConfirmedSource:{cancelledProjection:{
      held:true,holdReasonHash:expect.stringMatching(/^[a-f0-9]{64}$/),engine_provider_order_id:"999"}}});
    expect(await projectionSnapshot()).toEqual(before);
    expect(JSON.stringify(ready)).not.toContain("historical manual hold");
  });
  it.each([
    ["no exact historical line link","DELETE FROM wms.shipping_provider_label_links WHERE source='provider_line_item_identity'"],
    ["post-label hold","UPDATE wms.outbound_shipments SET held=true,held_at='2026-12-01T09:30',on_hold_reason='late hold' WHERE id=90"],
    ["undated hold","UPDATE wms.outbound_shipments SET held=true,held_at=NULL,on_hold_reason='legacy hold' WHERE id=90"],
    ["unexplained hold","UPDATE wms.outbound_shipments SET held=true,held_at='2026-11-28T09:00',on_hold_reason=NULL WHERE id=90"],
    ["cancelled request","UPDATE wms.shipment_requests SET request_status='cancelled'"],
    ["wrong provider key","UPDATE wms.outbound_shipments SET shipstation_order_key='different' WHERE id=91"],
    ["cancellation before label","UPDATE wms.outbound_shipments SET cancelled_at='2026-12-01T08:00Z' WHERE id=90"],
    ["carrier event before administrative cancellation","UPDATE wms.carrier_dispatch_commands SET dispatch_occurred_at='2026-12-01T09:30Z' WHERE id=1200"],
    ["actual refund","UPDATE oms.oms_orders SET refunded_at=NOW(),financial_status='partially_refunded'"],
  ])("cancelled provider source refuses %s",async(_name,patch)=>{
    await seedCancelledConfirmedSource();await pool.query(patch);const before=await projectionSnapshot();
    await expect(createHistoricalDispatchTool(pool,hook,undefined,readCancelledConfirmed).run(cancelledConfirmedFlags)).rejects.toBeDefined();
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("previews exact provider operational closure without fabricated physical package or writes",async()=>{
    await seedProviderClosed();
    const before=await projectionSnapshot();
    await expect(tool().run({...flags,custodyOnly:true})).rejects.toMatchObject({code:"WMS_DISPATCH_NOT_AUTHORIZED"});
    const reviewed=await createHistoricalDispatchTool(pool,hook,readClosedOrder).run(closedFlags);
    expect(reviewed).toMatchObject({status:"ready",plan:{quantity:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0",createsPick:false,createsCogs:false,
      command:{physicalShipmentId:null,physicalShipmentItemId:null}},reviewedShipStationClosedOrder:{policy:"historical_shipstation_closed_order_custody_v1",
      authority:"provider_order_closed_not_carrier_possession"}});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it.each([
    ["missing persisted source bin","UPDATE wms.outbound_shipment_items SET from_location_id=NULL","HISTORICAL_SHIPSTATION_CLOSED_SOURCE_UNPROVEN"],
    ["other provider order","UPDATE wms.outbound_shipments SET shipstation_order_key='different'","HISTORICAL_SHIPSTATION_CLOSED_SOURCE_UNPROVEN"],
    ["incomplete commercial quantity","UPDATE oms.oms_order_lines SET authority_fulfillable_quantity=4","HISTORICAL_SHIPSTATION_CLOSED_COMMERCIAL_CONFLICT"],
    ["unfulfilled commercial order","UPDATE oms.oms_orders SET fulfillment_status='partial'","HISTORICAL_SHIPSTATION_CLOSED_COMMERCIAL_CONFLICT"],
    ["actual refund","UPDATE oms.oms_order_lines SET refunded_quantity=1","HISTORICAL_SHIPSTATION_CLOSED_COMMERCIAL_CONFLICT"],
    ["held order","UPDATE wms.orders SET on_hold=1","WMS_DISPATCH_HELD"],
    ["competing physical evidence","INSERT INTO wms.physical_shipments VALUES(700,'shipped','shipstation','12345','TRACK1'); INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,legacy_wms_shipment_item_id,wms_order_item_id,product_variant_id,quantity_shipped) VALUES(701,700,101,71,105,5)","HISTORICAL_SHIPSTATION_CLOSED_SOURCE_UNPROVEN"],
    ["actual return","INSERT INTO returns.customer_return_claimed_quantities VALUES(71,1)","HISTORICAL_DISPATCH_RETURN_EVIDENCE_CONFLICT"],
  ])("provider closure fails closed for %s",async(_name,patch,code)=>{
    await seedProviderClosed();await pool.query(patch);const before=await projectionSnapshot();
    await expect(createHistoricalDispatchTool(pool,hook,readClosedOrder).run(closedFlags)).rejects.toMatchObject({code});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it.each(["wrong-sku","wrong-quantity","extra-member"])("refuses changed whole provider membership (%s)",async(mode)=>{
    await seedProviderClosed();
    const before=await projectionSnapshot();
    const different=async(id:number)=>{
      const proof=await readClosedOrder(id);
      return {...proof,items:mode==="wrong-sku"?[{...proof.items[0],sku:"OTHER"}]:
        mode==="wrong-quantity"?[{...proof.items[0],quantity:4}]:[...proof.items,{sourceId:102,sku:"EXTRA",quantity:1}]};
    };
    await expect(createHistoricalDispatchTool(pool,hook,different).run(closedFlags)).rejects.toMatchObject({code:"HISTORICAL_SHIPSTATION_CLOSED_SOURCE_UNPROVEN"});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("does not allow the provider operational closure for an order that returns to current work",async()=>{
    await seedProviderClosed();const reviewed=await createHistoricalDispatchTool(pool,hook,readClosedOrder).run(closedFlags);
    if(!("reviewHash" in reviewed))throw Error("Expected review");
    await pool.query("UPDATE wms.orders SET warehouse_status='ready' WHERE id=70");
    const before=await projectionSnapshot();
    await expect(createHistoricalDispatchTool(pool,hook,readClosedOrder).run({...closedFlags,mode:"execute",reviewHash:reviewed.reviewHash})).rejects.toMatchObject({code:"HISTORICAL_SHIPSTATION_CLOSED_SOURCE_UNPROVEN"});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("review hash fences provider observation change without a write",async()=>{
    await seedProviderClosed();
    const ready=await createHistoricalDispatchTool(pool,hook,readClosedOrder).run(closedFlags);
    if(!("reviewHash" in ready))throw Error("Expected review");
    const before=await projectionSnapshot(),changed=async(id:number)=>({...await readClosedOrder(id),modifiedAt:"2026-11-02T17:00:00Z"});
    await expect(createHistoricalDispatchTool(pool,hook,changed).run({...closedFlags,mode:"execute",reviewHash:ready.reviewHash})).rejects.toMatchObject({code:"CLAIM_DISPATCH_REVIEW_CHANGED"});
    expect(await projectionSnapshot()).toEqual(before);
  });
  async function fullPublicationFixture(mode: string) {
    const db = await createInventoryCutoverTestDatabase(databaseUrl, disposable, cutoverCompositionBaseSql);
    const real = db.pool;
    try {
      await installWalmartPublicationInventoryFixture(real);
      await activateWalmartPublicationInventoryFixture(real);
      await installPublicationSelectionWorkFixture(real);
await real.query(migration);
      await real.query(`
        ALTER TABLE wms.orders ADD COLUMN IF NOT EXISTS cancelled_at timestamp, ADD COLUMN IF NOT EXISTS order_edit_operation_id uuid, ADD COLUMN IF NOT EXISTS source_table_id text;
        ALTER TABLE wms.outbound_shipments ADD COLUMN IF NOT EXISTS shipment_purpose text DEFAULT 'customer_fulfillment',
          ADD COLUMN IF NOT EXISTS replaces_shipment_id integer,ADD COLUMN IF NOT EXISTS cancelled_at timestamp,ADD COLUMN IF NOT EXISTS voided_at timestamp,
          ADD COLUMN IF NOT EXISTS external_fulfillment_id text,ADD COLUMN IF NOT EXISTS tracking_number text,
          ADD COLUMN IF NOT EXISTS review_reason text,ADD COLUMN IF NOT EXISTS shipping_engine text,
          ADD COLUMN IF NOT EXISTS shipstation_order_id integer,ADD COLUMN IF NOT EXISTS engine_order_ref text;
        ALTER TABLE wms.outbound_shipments ALTER COLUMN status SET DEFAULT 'shipped';
        ALTER TABLE wms.outbound_shipment_items ADD COLUMN IF NOT EXISTS provider_membership_state text DEFAULT 'authoritative',
          ADD COLUMN IF NOT EXISTS split_root_shipment_item_id integer,ADD COLUMN IF NOT EXISTS tracking_id text,ADD COLUMN IF NOT EXISTS commercial_requested_qty integer;
        ALTER TABLE wms.physical_shipments ADD COLUMN IF NOT EXISTS provider text,ADD COLUMN IF NOT EXISTS provider_physical_shipment_id text,ADD COLUMN IF NOT EXISTS tracking_number text;
        ALTER TABLE wms.physical_shipment_items ADD COLUMN IF NOT EXISTS label_replacement_source_item_id integer,ADD COLUMN IF NOT EXISTS shipment_request_item_id bigint;
        ALTER TABLE oms.oms_orders ADD COLUMN IF NOT EXISTS fulfillment_status text, ADD COLUMN IF NOT EXISTS financial_status text DEFAULT 'paid',
          ADD COLUMN IF NOT EXISTS cancelled_at timestamp,ADD COLUMN IF NOT EXISTS refunded_at timestamp;
        ALTER TABLE oms.oms_order_lines ADD COLUMN IF NOT EXISTS fulfillment_status text,ADD COLUMN IF NOT EXISTS cancelled_quantity integer,ADD COLUMN IF NOT EXISTS refunded_quantity integer;
        ${historicalEvidenceSql}
        CREATE TABLE wms.package_allocation_source_lines(id bigint PRIMARY KEY,source_wms_shipment_item_id integer,source_quantity integer,
          order_item_id integer,product_variant_id integer,shipment_item_purpose text,replacement_for_order_item_id integer,correction_for_shipment_item_id integer,shipment_request_item_id bigint);
        CREATE TABLE wms.package_allocation_group_source_lines(package_allocation_group_id bigint,package_allocation_source_line_id bigint PRIMARY KEY);
        CREATE TABLE wms.package_allocation_plans(id bigint PRIMARY KEY,package_allocation_group_id bigint,plan_version integer,outcome text);
        CREATE TABLE wms.package_allocation_entries(id bigint PRIMARY KEY,package_allocation_plan_id bigint,package_allocation_group_id bigint,
          package_allocation_source_line_id bigint,package_allocation_package_binding_id bigint,quantity integer,allocation_kind text,target_kind text,shipping_provider_label_id bigint,allocation_key text,entry_key text);
      `);
      await real.query(readFileSync("migrations/0703_corrective_picking.sql","utf8"));
      await real.query(`
        -- Pre-opening quantity authority, matching the reduced dispatch fixture.
        CREATE TABLE IF NOT EXISTS inventory.quantity_ledger_opening(singleton_key boolean PRIMARY KEY,command_id bigint NOT NULL);
        INSERT INTO warehouse.warehouse_locations(id,warehouse_id) VALUES(50,1);
        INSERT INTO wms.orders(id,warehouse_id,warehouse_status,on_hold,source,oms_fulfillment_order_id) VALUES(70,1,'shipped',0,'oms','900');
        INSERT INTO wms.order_items(id,order_id,oms_order_line_id,product_id,quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
          VALUES(71,70,800,105,5,5,5,'completed',false,1);
        INSERT INTO oms.oms_orders(id,status,fulfillment_status) VALUES(900,'shipped','fulfilled');
        INSERT INTO oms.oms_order_lines(id,order_id,product_variant_id,fulfillment_status,authority_fulfillable_quantity,cancelled_quantity,refunded_quantity)
          VALUES(800,900,105,'fulfilled',5,0,0);
        INSERT INTO wms.outbound_shipments(id,order_id,status) VALUES(90,70,'shipped'),(91,70,'shipped');
        INSERT INTO wms.outbound_shipment_items(id,shipment_id,order_item_id,product_variant_id,qty,from_location_id) VALUES(101,90,71,105,5,50),(102,91,71,105,5,50);
        INSERT INTO inventory.inventory_levels(id,warehouse_location_id,product_variant_id,variant_qty,reserved_qty,picked_qty,packed_qty)
          VALUES(60,50,105,10,4,8,0);
        INSERT INTO inventory.inventory_lots(id,warehouse_location_id,product_variant_id,qty_on_hand,qty_reserved,qty_picked,status,received_at,unit_cost_mills,po_unit_cost_mills,packaging_cost_mills,landed_cost_mills,total_unit_cost_mills)
          VALUES(401,50,105,4,1,4,'active',now(),999,999,0,0,999),(402,50,105,6,3,2,'active',now(),888,888,0,0,888),(403,50,105,0,0,2,'active',now(),777,777,0,0,777);
        INSERT INTO oms.order_item_costs(id,order_id,order_item_id,product_variant_id,inventory_lot_id,qty,unit_cost_cents,total_cost_cents,unit_cost_mills,total_cost_mills,created_at)
          VALUES(301,70,71,105,401,3,1,3,100,300,NOW()),(302,70,71,105,402,2,2,4,200,400,NOW());
        INSERT INTO inventory.availability_claims(id,claim_key,order_id,revision,status,plan_status,scope_kind,scope_warehouse_id,
          activation_run_id,runtime_authority_revision,request_hash,plan_hash,snapshot_fingerprint,request_payload,plan_payload,model_evidence,requested_by,reason,reserved_at)
          OVERRIDING SYSTEM VALUE SELECT 10,'root',70,1,'active','satisfied','warehouse',1,activation_run_id,revision,repeat('a',64),repeat('a',64),repeat('a',64),
          '{"requestKey":"root"}',jsonb_build_object('requestKey','root','status','satisfied','snapshotFingerprint',repeat('a',64)),'[]','fixture','historical split',now()
          FROM inventory.availability_runtime_authority;
        INSERT INTO inventory.availability_claim_lines(id,claim_id,line_key,order_item_id,target_variant_id,requested_qty,planned_qty,shortfall_qty,picked_target_qty)
          OVERRIDING SYSTEM VALUE VALUES(20,10,'line',71,105,5,5,0,5);
        INSERT INTO inventory.availability_claim_resources(id,claim_id,claim_line_id,warehouse_id,warehouse_location_id,inventory_level_id,source_variant_id,claimed_qty,picked_qty)
          OVERRIDING SYSTEM VALUE VALUES(30,10,20,1,50,60,105,5,5);
        INSERT INTO inventory.availability_claim_lot_allocations(id,claim_id,claim_resource_id,inventory_lot_id,claimed_qty,picked_qty,unit_cost_mills)
          OVERRIDING SYSTEM VALUE VALUES(40,10,30,401,3,3,100),(41,10,30,402,2,2,200);
        INSERT INTO inventory.availability_claim_commands(id,claim_id,order_id,command_type,idempotency_key,request_hash,result_hash,request_payload,result_payload,actor,reason,occurred_at)
          OVERRIDING SYSTEM VALUE VALUES(100,10,70,'pick','original-pick',repeat('a',64),repeat('a',64),'{}','{}','fixture','original pick',now());
        INSERT INTO inventory.availability_claim_pick_movements(id,claim_id,claim_line_id,claim_resource_id,claim_lot_allocation_id,inventory_lot_id,command_id,order_item_cost_id,movement_type,quantity,unit_cost_mills,total_cost_mills,occurred_at)
          OVERRIDING SYSTEM VALUE VALUES(50,10,20,30,40,401,100,301,'pick',3,100,300,now()),(51,10,20,30,41,402,100,302,'pick',2,200,400,now());
        INSERT INTO wms.physical_shipments(id,status,provider,provider_physical_shipment_id,tracking_number) VALUES(700,'shipped','shipstation','12345','TRACK1');
        INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,legacy_wms_shipment_item_id,wms_order_item_id,product_variant_id,quantity_shipped)
          VALUES(701,700,101,71,105,5);
        INSERT INTO wms.shipping_provider_labels VALUES(1000,'shipstation','12345','TRACK1','active',NULL,'outbound','TRACK1');
        INSERT INTO wms.carrier_tracking_events VALUES(1100,'confirmed','TRACK1');
        INSERT INTO wms.carrier_dispatch_commands VALUES(1200,1000,1100,'succeeded',NULL,NULL,NULL);
        INSERT INTO wms.carrier_tracking_event_matches VALUES(1300,1100,1000,'matched',NOW());
        INSERT INTO channels.channel_feeds(channel_id,product_variant_id,channel_sku,channel_inventory_item_id) VALUES(36,105,'FUTURE','FUTURE');
      `);
      await sealDropshipMapping(real, 2, 105, "FUTURE");
      // Exercise the real projection publication fence, not just a mock callback.
      // A terminal commercial line and unchanged picked/physical custody make
      // the historical WMS status projection neutral to canonical publication.
      const projectionTx=await real.connect();
      try{
        await projectionTx.query("BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE");
        await projectionTx.query("UPDATE wms.outbound_shipments SET status='queued' WHERE id=90");
        const check=await prepareHistoricalShipmentProjectionPublicationFence(projectionTx,[105,105]);
        await projectionTx.query("UPDATE wms.outbound_shipments SET status='shipped' WHERE id=90");
        await check();
      }finally{await projectionTx.query("ROLLBACK");projectionTx.release();}
      if(mode==="custody-only-shipstation-confirmed-source"||mode==="custody-only-shipstation-confirmed-cancelled-source"){
        const cancelled=mode==="custody-only-shipstation-confirmed-cancelled-source";
        if(cancelled)await seedCancelledConfirmedSource(real);else await seedConfirmedSource(real,true);
        const selectedFlags=cancelled?cancelledConfirmedFlags:confirmedFlags;
        const fullTool=createHistoricalDispatchTool(real,undefined,undefined,cancelled?readCancelledConfirmed:readConfirmedSource);
        const durable=async()=>Promise.all(["inventory.inventory_publication_outbox","inventory.publication_selection_work","oms.order_item_costs",
          "wms.outbound_shipments","wms.outbound_shipment_items","wms.orders","wms.order_items","wms.physical_shipments","wms.carrier_dispatch_commands","oms.oms_orders","oms.oms_order_lines"].map(async table=>(await real.query(`SELECT to_jsonb(row) value FROM ${table} row ORDER BY to_jsonb(row)::text`)).rows));
        const before=await durable(),review=await fullTool.run(selectedFlags);
        if(!("reviewHash" in review))throw Error("Expected confirmed provider review");
        expect(await durable()).toEqual(before);
        const apply=()=>fullTool.run({...selectedFlags,mode:"execute",reviewHash:review.reviewHash});
        const receipt=await apply();
        expect(receipt).toMatchObject({plan:{quantity:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0",command:{physicalShipmentId:"700",physicalShipmentItemId:"701"}}});
        expect(await durable()).toEqual(before);
        expect(await apply()).toEqual(receipt);
        expect((await real.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE id=60")).rows).toEqual([{variant_qty:10,reserved_qty:4,picked_qty:3}]);
        const events=(await real.query("SELECT evidence_payload FROM inventory.availability_claim_events WHERE event_type='historical_shipstation_confirmed_source'")).rows;
        expect(events).toHaveLength(1);expect(events[0].evidence_payload).toMatchObject({reviewHash:review.reviewHash,authority:"provider_closed_and_matched_carrier_possession",sourceShipmentItemId:101,
          proof:{wmsProof:{shipStationConfirmedSource:{provider:{shipmentId:12345,sourceId:101},carrier:{command_id:"1200"}}}}});
        return;
      }
      if(mode==="custody-only-shipstation-closed-order"){
        await real.query(historicalReturnEvidenceSql);
        await seedProviderClosed(real);
        const fullTool=createHistoricalDispatchTool(real,undefined,readClosedOrder);
        const durable=async()=>Promise.all(["inventory.inventory_publication_outbox","inventory.publication_selection_work","oms.order_item_costs",
          "wms.outbound_shipments","wms.outbound_shipment_items","wms.orders","wms.order_items","wms.physical_shipments","wms.carrier_dispatch_commands","oms.oms_orders","oms.oms_order_lines"].map(async table=>(await real.query(`SELECT to_jsonb(row) value FROM ${table} row ORDER BY to_jsonb(row)::text`)).rows));
        const before=await durable(),review=await fullTool.run(closedFlags);
        if(!("reviewHash" in review))throw Error("Expected external closure review");
        expect(review).toMatchObject({status:"ready",plan:{quantity:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0",command:{physicalShipmentId:null,physicalShipmentItemId:null}}});
        expect(await durable()).toEqual(before);
        const apply=()=>fullTool.run({...closedFlags,mode:"execute",reviewHash:review.reviewHash});
        const receipt=await apply();
        expect(receipt).toMatchObject({plan:{quantity:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0"}});
        expect(await durable()).toEqual(before);
        expect(await apply()).toEqual(receipt);
        expect((await real.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE id=60")).rows).toEqual([{variant_qty:10,reserved_qty:4,picked_qty:3}]);
        expect((await real.query("SELECT source_shipment_item_id,physical_shipment_item_id::text,quantity::text FROM inventory.availability_claim_dispatch_receipts")).rows).toEqual([{source_shipment_item_id:101,physical_shipment_item_id:null,quantity:"5"}]);
        const events=(await real.query("SELECT evidence_payload FROM inventory.availability_claim_events WHERE event_type='historical_shipstation_order_closed'")).rows;
        expect(events).toHaveLength(1);expect(events[0].evidence_payload).toMatchObject({reviewHash:review.reviewHash,authority:"provider_order_closed_not_carrier_possession",sourceShipmentItemId:101,
          proof:{wmsProof:{shipStationClosedOrder:{provider:{orderId:998,status:"shipped",shipmentCount:0}}}}});
        return;
      }
      if (mode==="custody-only-partition-member" || mode==="custody-only-partition-member-reviewed-root") {
        await unpostedPartitionFixture(real);
        const reviewedRoot=mode==="custody-only-partition-member-reviewed-root";
        if (reviewedRoot) await flagHistoricalSource("shipstation_duplicate_order_key_repaired",90,real);
        const fullTool=createHistoricalDispatchTool(real);
        const durable=async()=>Promise.all(["inventory.inventory_publication_outbox","inventory.publication_selection_work","oms.order_item_costs",
          "wms.carrier_dispatch_commands","wms.outbound_shipments","wms.outbound_shipment_items","wms.physical_shipment_items",
          "wms.orders","wms.order_items","wms.pick_corrections","wms.pick_correction_events","oms.oms_orders","oms.oms_order_lines"].map(async(table)=>
          (await real.query(`SELECT to_jsonb(row) value FROM ${table} row ORDER BY to_jsonb(row)::text`)).rows));
        const before=await durable();
        const base={...flags,custodyOnly:true,partitionMember:true};
        const rootBefore=await fullTool.run(base);
        if(!("reviewHash" in rootBefore))throw new Error("Expected initial root review");
        const selected=await fullTool.run({...base,sourceItemId:103});
        if(!("reviewHash" in selected))throw new Error("Expected child review");
        expect(selected).toMatchObject({plan:{quantity:"2",pickedTargetQtyBefore:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0"},
          reviewedPartitionMember:{policy:"historical_partition_member_custody_v1",rootId:101}});
        if (reviewedRoot) expect(selected).toMatchObject({reviewedPartitionMember:{members:expect.arrayContaining([
          expect.objectContaining({sourceShipmentItemId:101,physicalShipmentItemId:"703",
            shipmentReview:expect.objectContaining({review_reason:"shipstation_duplicate_order_key_repaired",source_id:101,physical_item_id:"703"})}),
          expect.objectContaining({sourceShipmentItemId:103,shipmentReview:null}),
        ])}});
        const first=await fullTool.run({...base,sourceItemId:103,mode:"execute",reviewHash:selected.reviewHash});
        expect(first).toMatchObject({plan:{quantity:"2"}}); expect(await durable()).toEqual(before);
        // A concurrent/earlier member commit invalidates every previously
        // reviewed remaining plan; re-preview under the new picked amount.
        await expect(fullTool.run({...base,mode:"execute",reviewHash:rootBefore.reviewHash})).rejects.toMatchObject({code:"CLAIM_DISPATCH_REVIEW_CHANGED"});
        expect(await durable()).toEqual(before);
        const root=await fullTool.run(base);
        if(!("reviewHash" in root))throw new Error("Expected current root review");
        expect(root.plan.pickedTargetQtyBefore).toBe("3");
        await fullTool.run({...base,mode:"execute",reviewHash:root.reviewHash});
        const last=await fullTool.run({...base,sourceItemId:102});
        if(!("reviewHash" in last))throw new Error("Expected last child review");
        expect(last.plan.pickedTargetQtyBefore).toBe("2");
        await fullTool.run({...base,sourceItemId:102,mode:"execute",reviewHash:last.reviewHash});
        expect(await fullTool.run({...base,sourceItemId:103,mode:"execute",reviewHash:selected.reviewHash})).toEqual(first);
        expect(await durable()).toEqual(before);
        expect((await real.query("SELECT source_shipment_item_id,physical_shipment_item_id::text,quantity::text FROM inventory.availability_claim_dispatch_receipts ORDER BY source_shipment_item_id")).rows)
          .toEqual([{source_shipment_item_id:101,physical_shipment_item_id:"703",quantity:"1"},
            {source_shipment_item_id:102,physical_shipment_item_id:"701",quantity:"2"},{source_shipment_item_id:103,physical_shipment_item_id:"702",quantity:"2"}]);
        expect((await real.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE id=60")).rows)
          .toEqual([{variant_qty:10,reserved_qty:4,picked_qty:3}]);
        return;
      }
      if (mode==="custody-only-sibling-correction") {
        await siblingCorrectionWait(real);
        const fullTool=createHistoricalDispatchTool(real);
        const durable=async()=>Promise.all(["inventory.inventory_publication_outbox","inventory.publication_selection_work","oms.order_item_costs",
          "wms.carrier_dispatch_commands","wms.pick_corrections","wms.pick_correction_events","wms.order_items","wms.physical_shipment_items"].map(async(table)=>
          (await real.query(`SELECT to_jsonb(row) value FROM ${table} row ORDER BY to_jsonb(row)::text`)).rows));
        const before=await durable();
        const reviewed=await fullTool.run({...flags,custodyOnly:true});
        if(!("reviewHash" in reviewed))throw new Error("Expected custody-only sibling preview");
        expect(await durable()).toEqual(before);
        const apply=()=>fullTool.run({...flags,custodyOnly:true,mode:"execute",reviewHash:reviewed.reviewHash});
        const receipt=await apply();
        expect(receipt).toMatchObject({plan:{quantity:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0"}});
        expect(await durable()).toEqual(before);
        expect(await apply()).toEqual(receipt);
        expect(await durable()).toEqual(before);
        expect((await real.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE id=60")).rows)
          .toEqual([{variant_qty:10,reserved_qty:4,picked_qty:3}]);
        return;
      }
      if (mode==="custody-only-partial-refund"||mode==="custody-only-post-refund-cancelled"||mode==="custody-only-post-refund-delivered-later") {
        await real.query(historicalReturnEvidenceSql);
        await real.query(historicalRefundAttributionSql);
        // Full production publication stack, a whole source and a separate
        // refunded line: previously only the reduced fixture exercised this proof.
        await real.query(`UPDATE oms.oms_orders SET financial_status='partially_refunded',refunded_at=NOW() WHERE id=900;
          UPDATE wms.outbound_shipments SET status='cancelled' WHERE id=91;
          INSERT INTO oms.oms_order_lines(id,order_id,product_variant_id,quantity,fulfillment_status,authority_fulfillable_quantity,cancelled_quantity,refunded_quantity)
            VALUES(801,900,105,1,'fulfilled',1,0,1);
          INSERT INTO wms.order_items(id,order_id,oms_order_line_id,product_id,quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
            VALUES(72,70,801,105,1,1,1,'completed',false,1);
          INSERT INTO wms.returns VALUES(1,70);
          INSERT INTO wms.return_items VALUES(10,1,72,801);
          INSERT INTO returns.return_cases VALUES(1,900);
          INSERT INTO returns.return_case_items VALUES(1,1,801,72);`);
        await real.query(historicalRefundAttributionSeedSql);
        const postRefundCancelledSource=mode!=="custody-only-partial-refund";
        if(postRefundCancelledSource)await seedPostRefundCancelled(real);
        if(mode==="custody-only-post-refund-delivered-later")await seedPostRefundLaterDelivery(real);
        const base={...flags,custodyOnly:true,postRefundCancelledSource};
        const fullTool=createHistoricalDispatchTool(real);
        const review=await fullTool.run(base);
        if(!("reviewHash" in review))throw new Error("Expected custody-only partial-refund preview");
        expect(review.plan).toMatchObject({quantity:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0",createsPick:false,createsCogs:false});
        const durable=async()=>Promise.all(["inventory.inventory_publication_outbox","inventory.publication_selection_work","oms.order_item_costs","wms.carrier_dispatch_commands",
          "oms.oms_orders","oms.oms_order_lines","returns.customer_return_claimed_quantities","wms.return_items","returns.return_case_items",
          "wms.outbound_shipments","wms.outbound_shipment_items","wms.physical_shipments","wms.physical_shipment_items","wms.shipping_provider_label_links"].map(async(table)=>
          (await real.query(`SELECT to_jsonb(row) value FROM ${table} row ORDER BY to_jsonb(row)::text`)).rows));
        const before=await durable();
        const apply=()=>fullTool.run({...base,mode:"execute",reviewHash:review.reviewHash});
        const applied=await apply();
        expect(applied).toMatchObject({plan:{quantity:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0"}});
        expect(await durable()).toEqual(before);
        expect(await apply()).toEqual(applied);
        expect(await durable()).toEqual(before);
        expect((await real.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE id=60")).rows)
          .toEqual([{variant_qty:10,reserved_qty:4,picked_qty:3}]);
        expect((await real.query("SELECT source_shipment_item_id,physical_shipment_item_id::text,quantity::text FROM inventory.availability_claim_dispatch_receipts")).rows)
          .toEqual([{source_shipment_item_id:101,physical_shipment_item_id:"701",quantity:"5"}]);
        return;
      }
      await partitionFixture(true,real);
      await flagHistoricalSource("shipstation_duplicate_order_key_repaired",90,real);
      const reviewedTool = createHistoricalDispatchTool(real);
      const ready = await reviewedTool.run(flags);
      if(!("reviewHash" in ready)) throw new Error("Expected preview");
      let apply = () => reviewedTool.run({...flags, mode:"execute",reviewHash:ready.reviewHash});
      const state = async () => Promise.all(["inventory.inventory_levels","inventory.inventory_lots","oms.order_item_costs","inventory.availability_claim_dispatch_receipts",
        "inventory.inventory_transactions","inventory.inventory_publication_outbox","inventory.publication_selection_work",
        "inventory.availability_claim_lines","inventory.availability_claim_resources","inventory.availability_claim_lot_allocations",
        "inventory.availability_claim_commands","inventory.availability_claim_events","wms.carrier_dispatch_commands"].map(async(table)=>
        (await real.query(`SELECT to_jsonb(row) value FROM ${table} row ORDER BY to_jsonb(row)::text`)).rows));
      // Seed current positive desired quantities through the actual publication owner.
      const published = await createAuthorityAwareInventoryPublicationService(real).publishProduct({productId:20,dryRun:false,triggeredBy:"fixture",blockedTargets:"isolate"},async()=>null);
      expect(published.authority).toBe("canonical");
      if(published.authority !== "canonical") throw new Error("Expected canonical");
      expect(published.publication.blockedTargets ?? []).toEqual([]);
      const initial = await state();
      const busy = await real.connect();
      try {
        await busy.query("SELECT pg_advisory_lock(2,105)");
        await expect(apply()).rejects.toMatchObject({code:"INVENTORY_PUBLICATION_TARGET_BUSY"});
        expect(await state()).toEqual(initial);
      } finally { await busy.query("SELECT pg_advisory_unlock(2,105)"); busy.release(); }
      await real.query("UPDATE inventory.inventory_levels SET variant_qty=variant_qty+1 WHERE id=10; UPDATE inventory.inventory_lots SET qty_on_hand=qty_on_hand+1 WHERE id=4");
      const drifted = await state();
      await expect(apply()).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_PUBLICATION_WORK_REQUIRED"});
      expect(await state()).toEqual(drifted);
      if (mode!=="strict") {
        // A real ATP change AFTER capturing the projection must roll back.
        const client=await real.connect();
        try {
          await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
          const check=await prepareHistoricalCustodyPublicationFence(client,105);
          await client.query("UPDATE inventory.inventory_levels SET variant_qty=variant_qty+1 WHERE id=10; UPDATE inventory.inventory_lots SET qty_on_hand=qty_on_hand+1 WHERE id=4");
          await expect(check()).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_EXPOSURE_CHANGED"});
        } finally { await client.query("ROLLBACK"); client.release(); }
        expect(await state()).toEqual(drifted);
        if (mode==="custody-only-blocked-mapping") {
          await real.query("UPDATE inventory.publication_variant_mapping_heads SET active_mapping_id=NULL,revision=revision+1 WHERE publication_target_id=2 AND product_variant_id=105");
          const blocked=await createAuthorityAwareInventoryPublicationService(real).publishProduct({productId:20,dryRun:true,triggeredBy:"fixture",blockedTargets:"isolate"},async()=>null);
          expect(blocked.authority).toBe("canonical");
          if(blocked.authority!=="canonical") throw new Error("Expected canonical");
          expect(blocked.publication.blockedTargets).toEqual(expect.arrayContaining([expect.objectContaining({errorCode:"CANONICAL_PUBLICATION_MAPPING_MISSING"})]));
          const blockedBefore=await state();
          const blockedTx=await real.connect();
          try {
            await blockedTx.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
            const check=await prepareHistoricalCustodyPublicationFence(blockedTx,105);
            await blockedTx.query("UPDATE inventory.inventory_levels SET variant_qty=variant_qty+1 WHERE id=60; UPDATE inventory.inventory_lots SET qty_on_hand=qty_on_hand+1 WHERE id=401");
            await expect(check()).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_EXPOSURE_CHANGED"});
          } finally { await blockedTx.query("ROLLBACK"); blockedTx.release(); }
          expect(await state()).toEqual(blockedBefore);
        }
        const policyBefore=await state();
        await expect(reviewedTool.run({...flags,custodyOnly:true,mode:"execute",reviewHash:ready.reviewHash})).rejects.toMatchObject({code:"CLAIM_DISPATCH_REVIEW_CHANGED"});
        const reviewed=await reviewedTool.run({...flags,custodyOnly:true});
        if(!("reviewHash" in reviewed))throw new Error("Expected custody-only preview");
        expect(reviewed.reviewHash).not.toBe(ready.reviewHash);
        expect(await state()).toEqual(policyBefore);
        await expect(reviewedTool.run({...flags,mode:"execute",reviewHash:reviewed.reviewHash})).rejects.toMatchObject({code:"CLAIM_DISPATCH_REVIEW_CHANGED"});
        expect(await state()).toEqual(policyBefore);
        // Existing drift/blocker remains an independent publication-owner
        // issue. The explicit proof mode must not enqueue work for it.
        apply=()=>reviewedTool.run({...flags,custodyOnly:true,mode:"execute",reviewHash:reviewed.reviewHash});
      } else {
        // Reconcile the separately drifted sibling in the disposable fixture.
        await real.query("UPDATE inventory.inventory_levels SET variant_qty=variant_qty-1 WHERE id=10; UPDATE inventory.inventory_lots SET qty_on_hand=qty_on_hand-1 WHERE id=4");
      }
      const before = await state();
      const done = await apply();
      expect(done).toMatchObject({plan:{quantity:"1",physicalOnHandDelta:"0",reservedQuantityDelta:"0"}});
      const after = await state();
      expect(after[5]).toEqual(before[5]); expect(after[6]).toEqual(before[6]);
      expect(after[2]).toEqual(before[2]);
      expect(await apply()).toEqual(done); expect(await state()).toEqual(after);
      expect((await real.query("SELECT source_shipment_item_id,physical_shipment_item_id::text,quantity::text FROM inventory.availability_claim_dispatch_receipts ORDER BY source_shipment_item_id")).rows)
        .toEqual([{source_shipment_item_id:101,physical_shipment_item_id:"703",quantity:"1"},
          {source_shipment_item_id:102,physical_shipment_item_id:null,quantity:"2"},{source_shipment_item_id:103,physical_shipment_item_id:null,quantity:"2"}]);
      expect((await real.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE id=60")).rows)
        .toEqual([{variant_qty:10,reserved_qty:4,picked_qty:3}]);
      expect((await real.query("SELECT status FROM wms.carrier_dispatch_commands WHERE id=1200")).rows).toEqual([{status:"review_required"}]);
    } finally { await db.close(); }
  }
  it.each(["strict","custody-only-stale-desired","custody-only-blocked-mapping","custody-only-partial-refund"])("settles exact historical custody with no new provider work (%s)", fullPublicationFixture,60_000);
  it("settles externally closed ShipStation order with durable authority and neutral publication",()=>fullPublicationFixture("custody-only-shipstation-closed-order"),60_000);
  it("settles post-refund cancelled source with no new provider work",()=>fullPublicationFixture("custody-only-post-refund-cancelled"),60_000);
  it("settles later-delivered unaffected post-refund source with no new provider work",()=>fullPublicationFixture("custody-only-post-refund-delivered-later"),60_000);
  it("settles reviewed exact confirmed provider source on partial historical order with real publication fence",()=>fullPublicationFixture("custody-only-shipstation-confirmed-source"),60_000);
  it("settles proved cancelled provider projection with real publication fence and unchanged headers",()=>fullPublicationFixture("custody-only-shipstation-confirmed-cancelled-source"),60_000);
  it("settles sibling historical custody through the real publication fence without changing correction or carrier command",()=>fullPublicationFixture("custody-only-sibling-correction"),60_000);
  it("settles an exact fully shipped partition member at a time with conservation and real publication fence",()=>fullPublicationFixture("custody-only-partition-member"),60_000);
  it("settles a proven duplicate-order-key reviewed root partition without clearing review or changing other owners",()=>fullPublicationFixture("custody-only-partition-member-reviewed-root"),60_000);
  it("fences a root review mapping change between partition child preview and apply",async()=>{
    await unpostedPartitionFixture();
    await flagHistoricalSource("shipstation_duplicate_order_key_repaired");
    await expect(normalDispatch()).rejects.toMatchObject({code:"WMS_DISPATCH_NOT_AUTHORIZED"});
    const base={...flags,custodyOnly:true,partitionMember:true,sourceItemId:102};
    const reviewed=await tool().run(base);
    if(!("reviewHash" in reviewed))throw new Error("Expected exact review proof");
    // Both identities remain valid but the reviewed mapping has changed.
    await pool.query("UPDATE wms.outbound_shipments SET shipstation_order_id=999,engine_order_ref='999' WHERE id=90");
    const before=await snapshot();
    await expect(tool().run({...base,mode:"execute",reviewHash:reviewed.reviewHash})).rejects.toMatchObject({code:"CLAIM_DISPATCH_REVIEW_CHANGED"});
    expect(await snapshot()).toEqual(before);expect(hook).not.toHaveBeenCalled();
  });
  it.each([
    ["unknown root review reason","UPDATE wms.outbound_shipments SET review_reason='unknown' WHERE id=90","WMS_DISPATCH_SPLIT_SOURCE_CONFLICT"],
    ["nonduplicate known root review reason","UPDATE wms.outbound_shipments SET review_reason='shipstation_push_retry_exhausted' WHERE id=90","WMS_DISPATCH_SPLIT_SOURCE_CONFLICT"],
    ["root review mapping mismatch","UPDATE wms.outbound_shipments SET engine_order_ref='999' WHERE id=90","WMS_DISPATCH_HISTORICAL_REVIEW_UNPROVEN"],
    ["reviewed child even with matching mapping", "UPDATE wms.outbound_shipments SET requires_review=true,review_reason='shipstation_duplicate_order_key_repaired',shipping_engine='shipstation',shipstation_order_id=998,engine_order_ref='998' WHERE id=91","WMS_DISPATCH_SPLIT_SOURCE_CONFLICT"],
  ])("partition-member refuses an unproved or out-of-scope review (%s)",async(_name,sql,code)=>{
    await unpostedPartitionFixture();
    await flagHistoricalSource("shipstation_duplicate_order_key_repaired");
    await pool.query(sql);
    const before=await snapshot();
    await expect(tool().run({...flags,custodyOnly:true,partitionMember:true,sourceItemId:102})).rejects.toMatchObject({code});
    expect(await snapshot()).toEqual(before);expect(hook).not.toHaveBeenCalled();
  });
  it("previews a selected child against the complete unposted partition without changing inventory or carrier commands",async()=>{
    await unpostedPartitionFixture();
    const before=await snapshot();
    await expect(tool().run({...flags,custodyOnly:true})).rejects.toMatchObject({code:"WMS_DISPATCH_SPLIT_CARRIER_PROOF_REQUIRED"});
    const reviewed=await tool().run({...flags,custodyOnly:true,partitionMember:true,sourceItemId:102});
    expect(reviewed).toMatchObject({plan:{quantity:"2",pickedTargetQtyBefore:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0",
      command:{sourceShipmentItemId:102,physicalShipmentItemId:"701"}},reviewedPartitionMember:{policy:"historical_partition_member_custody_v1",rootId:101,members:expect.any(Array)}});
    expect(await snapshot()).toEqual(before);expect(hook).not.toHaveBeenCalled();
  });
  it.each([
    ["competing direct physical pointer","INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,legacy_wms_shipment_item_id,wms_order_item_id,product_variant_id,quantity_shipped) VALUES(704,720,103,71,105,2)","WMS_DISPATCH_SPLIT_IDENTITY_CHANGED"],
    ["excess picked owner","UPDATE wms.outbound_shipment_items SET qty=1 WHERE id=103; UPDATE wms.physical_shipment_items SET quantity_shipped=1 WHERE id=702; UPDATE wms.package_allocation_entries SET quantity=1 WHERE id=224; UPDATE wms.package_allocation_source_lines SET source_quantity=4 WHERE id=200; UPDATE wms.order_items SET quantity=4,picked_quantity=4,fulfilled_quantity=4 WHERE id=71; UPDATE oms.oms_order_lines SET authority_fulfillable_quantity=4 WHERE id=800; UPDATE oms.channel_fulfillment_push_items SET quantity_pushed=1 WHERE id=1406","HISTORICAL_DISPATCH_SPLIT_PICKED_CONSERVATION"],
    ["queued sibling","UPDATE wms.outbound_shipments SET status='queued' WHERE id=92","WMS_DISPATCH_SPLIT_SOURCE_CONFLICT"],
    ["unconfirmed sibling","UPDATE wms.carrier_tracking_events SET dispatch_evidence='not_confirmed' WHERE id=1102","WMS_DISPATCH_SPLIT_CARRIER_PROOF_REQUIRED"],
    ["leased sibling","UPDATE wms.carrier_dispatch_commands SET lease_owner='worker',lease_expires_at=NOW()+interval '1 minute' WHERE id=1202","WMS_DISPATCH_SPLIT_CARRIER_PROOF_REQUIRED"],
    ["missing sibling event hash","UPDATE wms.carrier_tracking_events SET event_hash=NULL WHERE id=1102","WMS_DISPATCH_SPLIT_CARRIER_PROOF_REQUIRED"],
    ["missing exact child link","DELETE FROM wms.shipping_provider_label_links WHERE legacy_wms_shipment_id=92","WMS_DISPATCH_SPLIT_CARRIER_PROOF_REQUIRED"],
    ["missing sibling activation","DELETE FROM oms.package_allocation_commercial_fulfillment_activations WHERE package_allocation_plan_id=206","HISTORICAL_DISPATCH_ACTIVATION_MISSING"],
  ])("partition-member review rejects an unproved sibling (%s)",async (_name,sql,code)=>{
    await unpostedPartitionFixture(); await pool.query(sql);
    const before=await snapshot();
    await expect(tool().run({...flags,custodyOnly:true,partitionMember:true,sourceItemId:102})).rejects.toMatchObject({code});
    expect(await snapshot()).toEqual(before);expect(hook).not.toHaveBeenCalled();
  });
  it("repairs the retained split root by exact provider identity, never the first physical row or prior child receipts", async () => {
    await partitionFixture();
    const before = await snapshot();
    const result = await preview();
    expect(result.plan).toMatchObject({quantity:"1",physicalOnHandDelta:"0",reservedQuantityDelta:"0",
      command:{sourceShipmentItemId:101,physicalShipmentId:"700",physicalShipmentItemId:"703"}});
    expect(await snapshot()).toEqual(before);
    const discovery = await tool().run({...flags,sourceItemId:null,actor:null,reason:null});
    expect(discovery).toMatchObject({cohorts:expect.arrayContaining([
      expect.objectContaining({cohort:"existing_dispatch_receipt",physical_units:"4"}),
      expect.objectContaining({cohort:"requires_exact_source_preview",physical_units:"1"}),
    ]),samples:expect.arrayContaining([expect.objectContaining({source_shipment_item_id:101,physical_id:"703",cohort:"requires_exact_source_preview"})])});
    const committed = await execute(result.reviewHash);
    expect(await execute(result.reviewHash)).toEqual(committed);
    expect((await pool.query("SELECT source_shipment_item_id,physical_shipment_item_id::text,quantity::text FROM inventory.availability_claim_dispatch_receipts ORDER BY source_shipment_item_id")).rows).toEqual([
      {source_shipment_item_id:101,physical_shipment_item_id:"703",quantity:"1"},
      {source_shipment_item_id:102,physical_shipment_item_id:null,quantity:"2"},
      {source_shipment_item_id:103,physical_shipment_item_id:null,quantity:"2"}]);
    expect((await pool.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE id=60")).rows)
      .toEqual([{variant_qty:10,reserved_qty:4,picked_qty:3}]);
    expect((await snapshot())[3]).toEqual(before[3]); expect(hook).toHaveBeenCalledOnce();
  });
  it.each(["HISTORICAL_DISPATCH_PUBLICATION_WORK_REQUIRED","INVENTORY_PUBLICATION_TARGET_BUSY"])(
    "rolls back retained-root owner posting when transactional publication reports %s", async (code) => {
      await partitionFixture();
      const before = await snapshot();
      const result = await preview();
      hook.mockRejectedValue(Object.assign(new Error("publication admission refused"), {code}));
      await expect(execute(result.reviewHash)).rejects.toMatchObject({code});
      expect(await snapshot()).toEqual(before);
      expect((await pool.query("SELECT status,last_error_code FROM wms.carrier_dispatch_commands WHERE id=1200")).rows)
        .toEqual([{status:"review_required",last_error_code:"CARRIER_DISPATCH_APPLICATION_FAILED"}]);
      expect(hook).toHaveBeenCalledTimes(code === "INVENTORY_PUBLICATION_TARGET_BUSY" ? 3 : 1);
    });
  it.each([
    ["wrong root tracking","UPDATE wms.outbound_shipment_items SET tracking_id='12346' WHERE id=101","WMS_DISPATCH_SPLIT_SOURCE_CONFLICT"],
    ["wrong header tracking","UPDATE wms.outbound_shipments SET tracking_number='WRONG' WHERE id=90","WMS_DISPATCH_SPLIT_IDENTITY_CHANGED"],
    ["active root carrier","UPDATE wms.carrier_dispatch_commands SET status='processing',lease_owner='worker',lease_expires_at=NOW()+interval '1 hour' WHERE id=1200","WMS_DISPATCH_SPLIT_CARRIER_PROOF_REQUIRED"],
    ["root provider lookup failure","UPDATE wms.carrier_dispatch_commands SET last_error_code='CARRIER_DISPATCH_PROVIDER_LOOKUP_FAILED' WHERE id=1200","WMS_DISPATCH_SPLIT_CARRIER_PROOF_REQUIRED"],
    ["root no current match","INSERT INTO wms.carrier_tracking_event_matches VALUES(1303,1100,NULL,'ambiguous',NOW())","WMS_DISPATCH_SPLIT_CARRIER_PROOF_REQUIRED"],
    ["child link missing","DELETE FROM wms.shipping_provider_label_links WHERE shipping_provider_label_id=1001","WMS_DISPATCH_SPLIT_CARRIER_PROOF_REQUIRED"],
    ["child voided","UPDATE wms.outbound_shipments SET voided_at=NOW() WHERE id=91","WMS_DISPATCH_SPLIT_SOURCE_CONFLICT"],
    ["partition differs","UPDATE wms.outbound_shipment_items SET qty=3 WHERE id=102","WMS_DISPATCH_SPLIT_ALLOCATION_CONFLICT"],
    ["additional current allocation","INSERT INTO wms.package_allocation_entries VALUES(254,206,201,200,203,1,'additional_physical_consumption','package',1000,'extra','extra-entry')","WMS_DISPATCH_SPLIT_ALLOCATION_CONFLICT"],
  ])("rejects unresolved split evidence: %s", async (_name,sql,code) => {
    await partitionFixture(); await pool.query(sql); const before=await snapshot();
    await expect(preview()).rejects.toMatchObject({code}); expect(await snapshot()).toEqual(before); expect(hook).not.toHaveBeenCalled();
  });
  it("retains root custody if any split sibling has not been dispatched", async () => {
    await partitionFixture(false); const before=await snapshot();
    await expect(preview()).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_PARTIAL_PICKED_SCOPE"});
    expect(await snapshot()).toEqual(before);
  });
  it("the actual bundled release CLI handles offline flags and read-only history without starting background work", async () => {
    // The same production esbuild helper/externals are used, but a fresh
    // workspace-local output keeps this test independent of existing builds.
    const directory = mkdtempSync(resolve(process.cwd(), ".test-picked-dispatch-"));
    const artifact = resolve(directory, "repair-historical-picked-dispatch.cjs");
    const env = { ...process.env };
    for (const key of ["DATABASE_URL", "EXTERNAL_DATABASE_URL", "ECHELON_TEST_DATABASE_URL", "VITEST", "VITEST_WORKER_ID"]) delete env[key];
    function run(args: string[], withDatabase = false) {
      return spawnSync(process.execPath, [artifact, ...args], {
        env: { ...env, ...(withDatabase ? { DATABASE_URL: database.connectionString, DATABASE_SSL: "false", PG_POOL_MAX: "2" } : {}) },
        encoding: "utf8", timeout: 20_000, windowsHide: true,
      });
    }
    try {
      await buildHistoricalPickedDispatchBundle({ outfile: artifact, define: {
        "process.env.NODE_ENV": '"production"',
        __ECHELON_PACKAGED_SOURCE_COMMIT__: '"synthetic-bundle-test"',
      }, logLevel: "silent" });
      const help = run(["--help"]);
      expect(help.error).toBeUndefined(); expect(help.status).toBe(0);
      expect(help.stdout).toContain("node dist/repair-historical-picked-dispatch.cjs");
      expect(help.stderr).toBe("");
      for (const args of [["--execute"], ["--dry-run", "--source-item-id=0"], ["--execute", "--dry-run"]]) {
        const invalid = run(args);
        expect(invalid.error).toBeUndefined(); expect(invalid.status).toBe(1);
        expect(invalid.stdout).toBe(""); expect(invalid.stderr.trim()).toBe("INVALID_ARGUMENT");
      }
      await partitionFixture();
      const before = await snapshot();
      const discovery = run([], true); // Default mode is dry-run.
      expect(discovery.error).toBeUndefined(); expect(discovery.status).toBe(0);
      expect(JSON.parse(discovery.stdout)).toMatchObject({ status: "discovery_only", total_picked_units: "1" });
      expect(await snapshot()).toEqual(before);
      const preview = run(["--dry-run", "--source-item-id=101", "--actor=fixture", "--reason=review"], true);
      expect(preview.error).toBeUndefined(); expect(preview.status).toBe(0);
      expect(JSON.parse(preview.stdout)).toMatchObject({ status: "ready", plan: {quantity:"1", command:{physicalShipmentItemId:"703"}},
        publicationEffect: {mode: "canonical_replan_on_apply", physicalOnHandDelta:"0",reservedQuantityDelta:"0",
          synchronousProviderCall:false,mayEnqueueProviderWork:false} });
      expect(await snapshot()).toEqual(before);
      await pool.query("UPDATE wms.orders SET on_hold=1");
      const blockedBefore = await snapshot();
      const blocked = run(["--dry-run", "--source-item-id=101", "--actor=fixture", "--reason=review"], true);
      expect(blocked.error).toBeUndefined(); expect(blocked.status).toBe(1);
      expect(blocked.stdout).toBe(""); expect(blocked.stderr.trim()).toBe("WMS_DISPATCH_HELD");
      expect(await snapshot()).toEqual(blockedBefore);
      expect((await pool.query("SELECT on_hold FROM wms.orders WHERE id=70")).rows).toEqual([{on_hold:1}]);
    } finally { rmSync(directory, { recursive:true, force:true }); }
  }, 60_000);
  it("normal last-root carrier execution uses the exact partition and existing siblings before the root command succeeds", async () => {
    await partitionFixture();
    await pool.query("UPDATE wms.orders SET warehouse_status='ready_to_ship'; UPDATE wms.carrier_dispatch_commands SET status='processing',last_error_code=NULL,lease_owner='worker',lease_expires_at=NOW()+interval '1 hour' WHERE id=1200");
    const committed=await normalDispatch({...request(),quantity:"1"});
    expect(committed.plan.command).toMatchObject({sourceShipmentItemId:101,physicalShipmentItemId:"703"});
    expect((await pool.query("SELECT status FROM wms.carrier_dispatch_commands WHERE id=1200")).rows).toEqual([{status:"processing"}]);
    expect(await normalDispatch({...request(),quantity:"1"})).toEqual(committed);
    expect(hook).toHaveBeenCalledOnce();
  });
  it("normal root arriving early with an unposted split child remains retryable and creates no receipt", async () => {
    await partitionFixture(false);
    await pool.query("UPDATE wms.carrier_dispatch_commands SET status='processing',last_error_code=NULL,lease_owner='worker',lease_expires_at=NOW()+interval '1 hour' WHERE id=1200");
    const before=await snapshot();
    await expect(normalDispatch({...request(),quantity:"1"})).rejects.toMatchObject({code:"WMS_DISPATCH_SPLIT_SIBLING_PENDING"});
    expect(await snapshot()).toEqual(before); expect(hook).not.toHaveBeenCalled();
  });
  async function flagHistoricalSource(reason: string, shipmentId = 90, targetPool = pool) {
    await targetPool.query(`UPDATE wms.outbound_shipments SET requires_review=true,review_reason=$1,
      shipping_engine='shipstation',shipstation_order_id=998,engine_order_ref='998',
      external_fulfillment_id='shipstation_shipment:12345',tracking_number='TRACK1' WHERE id=$2;
      `, [reason,shipmentId]);
    await targetPool.query("UPDATE wms.outbound_shipment_items SET tracking_id='12345' WHERE shipment_id=$1",[shipmentId]);
  }
  it.each([
    "shipstation_duplicate_order_key_repaired",
    "shipstation_push_retry_exhausted",
    'could not obtain lock on row in relation "cutover_admission_fence"',
  ])("settles known historical review reason %s without clearing the flag or changing ordinary admission",async(reason)=>{
    await allocation(); await flagHistoricalSource(reason);
    const before=await snapshot();
    const headerBefore=(await pool.query("SELECT * FROM wms.outbound_shipments WHERE id=90")).rows;
    await expect(normalDispatch()).rejects.toMatchObject({code:"WMS_DISPATCH_NOT_AUTHORIZED"});
    const result=await preview(); expect(await snapshot()).toEqual(before);
    expect(result.plan).toMatchObject({quantity:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0",createsPick:false,createsCogs:false});
    await execute(result.reviewHash);
    expect((await pool.query("SELECT * FROM wms.outbound_shipments WHERE id=90")).rows).toEqual(headerBefore);
    const after=await snapshot(); expect(after[3]).toEqual(before[3]);
    expect((await pool.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE id=60")).rows)
      .toEqual([{variant_qty:10,reserved_qty:4,picked_qty:3}]);
    expect((await pool.query("SELECT count(*)::int AS count FROM inventory.availability_claim_dispatch_receipts")).rows).toEqual([{count:1}]);
  });
  it.each([
    ["unrelated flag","UPDATE wms.outbound_shipments SET review_reason='physical_shipment_exceeds_current_line_authority'","WMS_DISPATCH_HISTORICAL_REVIEW_UNPROVEN"],
    ["wrong provider order","UPDATE wms.outbound_shipments SET engine_order_ref='997'","WMS_DISPATCH_HISTORICAL_REVIEW_UNPROVEN"],
    ["wrong provider shipment","UPDATE wms.outbound_shipments SET external_fulfillment_id='shipstation_shipment:12346'","WMS_DISPATCH_HISTORICAL_REVIEW_UNPROVEN"],
    ["wrong source tracking identity","UPDATE wms.outbound_shipment_items SET tracking_id='12346'","WMS_DISPATCH_HISTORICAL_REVIEW_UNPROVEN"],
    ["wrong tracking number","UPDATE wms.outbound_shipments SET tracking_number='OTHER'","WMS_DISPATCH_HISTORICAL_REVIEW_UNPROVEN"],
    ["label only","UPDATE wms.carrier_tracking_events SET dispatch_evidence='not_confirmed'","WMS_DISPATCH_CARRIER_PROOF_REQUIRED"],
    ["actual hold","UPDATE wms.outbound_shipments SET held=true","WMS_DISPATCH_HELD"],
    ["actual partial order","UPDATE oms.oms_order_lines SET fulfillment_status='partial'","HISTORICAL_DISPATCH_COMMERCIAL_CONFLICT"],
  ])("keeps the flagged historical source untouched on %s",async(_name,sql,code)=>{
    await allocation(); await flagHistoricalSource("shipstation_duplicate_order_key_repaired"); await pool.query(sql);
    const before=await snapshot(); await expect(preview()).rejects.toMatchObject({code});
    expect(await snapshot()).toEqual(before); expect(hook).not.toHaveBeenCalled();
  });
  it("hash-fences a changed historical review reason and provider mapping",async()=>{
    await allocation(); await flagHistoricalSource("shipstation_duplicate_order_key_repaired");
    const result=await preview(); await flagHistoricalSource("shipstation_push_retry_exhausted");
    const before=await snapshot();await expect(execute(result.reviewHash)).rejects.toMatchObject({code:"CLAIM_DISPATCH_REVIEW_CHANGED"});
    expect(await snapshot()).toEqual(before); expect(hook).not.toHaveBeenCalled();
    const refreshed=await preview();
    await pool.query("UPDATE wms.outbound_shipments SET engine_order_ref='999',shipstation_order_id=999");
    await expect(execute(refreshed.reviewHash)).rejects.toMatchObject({code:"CLAIM_DISPATCH_REVIEW_CHANGED"});
    expect(await snapshot()).toEqual(before);
  });
  it("checks the flagged retained split while leaving the existing child receipts and review flags intact",async()=>{
    await partitionFixture();await flagHistoricalSource("shipstation_duplicate_order_key_repaired");
    const headerBefore=(await pool.query("SELECT * FROM wms.outbound_shipments ORDER BY id")).rows;
    const result=await preview(); expect(result.plan.quantity).toBe("1");
    await execute(result.reviewHash);
    expect((await pool.query("SELECT * FROM wms.outbound_shipments ORDER BY id")).rows).toEqual(headerBefore);
    expect((await pool.query("SELECT count(*)::int AS count FROM inventory.availability_claim_dispatch_receipts")).rows).toEqual([{count:3}]);
  });
  async function partiallyRefundedOrder() {
    await allocation();
    await pool.query(`INSERT INTO oms.oms_order_lines(id,order_id,product_variant_id,fulfillment_status,authority_fulfillable_quantity,cancelled_quantity,refunded_quantity)
      VALUES(801,900,105,'fulfilled',1,0,1);
      INSERT INTO wms.order_items(id,order_id,oms_order_line_id,product_id,quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
      VALUES(72,70,801,105,1,1,1,'completed',false,1);`);
    await pool.query(historicalRefundAttributionSeedSql);
  }
  async function unaffectedLinePreview() {
    const result=await tool().run({...flags,custodyOnly:true});
    if(!("status" in result)||result.status!=="ready"||!("reviewHash" in result)) throw new Error("Expected reviewed unaffected-line preview");
    return result;
  }
  async function postRefundCancelledFixture(){
    await partiallyRefundedOrder();
    await seedPostRefundCancelled();
  }
  const postRefundFlags={...flags,custodyOnly:true,postRefundCancelledSource:true};
  it("post-refund cancelled source requires an explicit independent package proof, retains ordinary guards",async()=>{
    await postRefundCancelledFixture();
    const before=await projectionSnapshot();
    await expect(tool().run({...flags,custodyOnly:true})).rejects.toMatchObject({code:"WMS_DISPATCH_NOT_AUTHORIZED"});
    const review=await tool().run(postRefundFlags);
    expect(review).toMatchObject({status:"ready",plan:{quantity:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0",createsPick:false,createsCogs:false},
      reviewedPostRefundCancelledSource:{policy:"historical_post_refund_cancelled_source_v1",scope:{original_header_id:90,shadow_header_id:92}}});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it.each([
    ["cancelled before shipment","UPDATE wms.outbound_shipments SET cancelled_at=(SELECT ship_date-interval '1 minute' FROM wms.physical_shipments WHERE id=700) WHERE id=90","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["not cancelled at exact refund","UPDATE wms.outbound_shipments SET cancelled_at=cancelled_at+interval '1 second' WHERE id=90","HISTORICAL_POST_REFUND_COMMERCIAL_CONFLICT"],
    ["active hold","UPDATE wms.outbound_shipments SET held=true WHERE id=90","WMS_DISPATCH_HELD"],
    ["wrong empty combined external identity","UPDATE wms.outbound_shipments SET external_fulfillment_id='wrong' WHERE id=92","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["wrong combined engine order","UPDATE wms.outbound_shipments SET engine_shipment_ref='echelon-wms-shp-91' WHERE id=92","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["nonempty shadow","UPDATE wms.outbound_shipment_items SET shipment_id=92 WHERE id=102","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["unknown link","INSERT INTO wms.shipping_provider_label_links(shipping_provider_label_id,source,legacy_wms_shipment_id) VALUES(1000,'wrong',91)","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["different engine order","UPDATE wms.shipping_engine_orders SET provider_order_id='999'","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["package sibling quantity mismatch","UPDATE wms.physical_shipment_items SET quantity_shipped=2 WHERE id=702","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["competing current source","UPDATE wms.outbound_shipments SET status='queued' WHERE id=91","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["carrier event not confirmed","UPDATE wms.carrier_tracking_events SET dispatch_evidence='unknown'","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["label-date fallback instead of carrier occurrence","UPDATE wms.carrier_tracking_events SET event_time_source='ship_date'","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["command timestamp disagrees with carrier occurrence","UPDATE wms.carrier_dispatch_commands SET dispatch_occurred_at=dispatch_occurred_at+interval '1 second'","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["first confirmation after refund without proven delivery","UPDATE wms.carrier_tracking_events SET event_occurred_at=(SELECT refunded_at+interval '1 hour' FROM oms.oms_orders),received_at=(SELECT refunded_at+interval '2 hours' FROM oms.oms_orders); UPDATE wms.carrier_dispatch_commands SET dispatch_occurred_at=(SELECT event_occurred_at FROM wms.carrier_tracking_events)","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["carrier live lease","UPDATE wms.carrier_dispatch_commands SET lease_owner='worker',lease_expires_at=NOW()+interval '1 hour'","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["different command reason","UPDATE wms.carrier_dispatch_commands SET last_error_code='CARRIER_DISPATCH_APPLICATION_FAILED'","HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"],
    ["target refund","UPDATE oms.oms_order_lines SET refunded_quantity=1 WHERE id=800","HISTORICAL_DISPATCH_COMMERCIAL_CONFLICT"],
    ["target return","INSERT INTO returns.customer_return_claimed_quantities VALUES(71,1)","HISTORICAL_DISPATCH_RETURN_EVIDENCE_CONFLICT"],
    ["unattributed refund","UPDATE oms.webhook_inbox SET status='failed'","HISTORICAL_DISPATCH_REFUND_ATTRIBUTION_UNPROVEN"]
  ])("post-refund cancelled source refuses %s",async(_name,mutation,code)=>{
    await postRefundCancelledFixture();await pool.query(mutation);
    const before=await projectionSnapshot();
    await expect(tool().run(postRefundFlags)).rejects.toMatchObject({code});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("post-refund cancelled source distinguishes a label date from later confirmed actual delivery",async()=>{
    await postRefundCancelledFixture();
    await seedPostRefundLaterDelivery();
    const before=await projectionSnapshot();
    expect(await tool().run(postRefundFlags)).toMatchObject({status:"ready",reviewedPostRefundCancelledSource:{chronology:{
      kind:"carrier_confirmed_after_refund_and_delivered",deliveredEvidence:[expect.objectContaining({event_id:"1101"})]}}});
    expect(await projectionSnapshot()).toEqual(before);
    await pool.query("UPDATE wms.carrier_tracking_events SET event_time_source='ship_date' WHERE id=1101");
    await expect(tool().run(postRefundFlags)).rejects.toMatchObject({code:"HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"});
  });
  it("post-refund cancelled source accepts only an exact complete canonical request link",async()=>{
    await postRefundCancelledFixture();
    await pool.query(`INSERT INTO wms.shipment_request_items VALUES(300,7001),(301,7001);
      UPDATE wms.physical_shipment_items SET shipment_request_item_id=301 WHERE id=702;
      INSERT INTO wms.shipping_provider_label_links(shipping_provider_label_id,source,shipment_request_id)
        VALUES(1000,'canonical_request_identity',7001);`);
    const before=await projectionSnapshot();
    expect(await tool().run(postRefundFlags)).toMatchObject({status:"ready"});
    expect(await projectionSnapshot()).toEqual(before);
    await pool.query("UPDATE wms.physical_shipment_items SET shipment_request_item_id=300 WHERE id=702");
    const duplicate=await projectionSnapshot();
    await expect(tool().run(postRefundFlags)).rejects.toMatchObject({code:"HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"});
    expect(await projectionSnapshot()).toEqual(duplicate);
  });
  it("post-refund cancelled source revalidates exact proof before apply",async()=>{
    await postRefundCancelledFixture();
    const ready=await tool().run(postRefundFlags);
    if(!("reviewHash" in ready))throw new Error("Expected historical post-refund preview");
    await pool.query("UPDATE wms.outbound_shipments SET external_fulfillment_id='changed' WHERE id=92");
    const before=await projectionSnapshot();
    await expect(tool().run({...postRefundFlags,mode:"execute",reviewHash:ready.reviewHash})).rejects.toMatchObject({code:"HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("admits an unrefunded complete whole line on a partially refunded terminal order only to explicit custody-neutral preview",async()=>{
    await partiallyRefundedOrder();
    const before=await snapshot();
    await expect(preview()).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_COMMERCIAL_CONFLICT"});
    const ready=await unaffectedLinePreview();
    expect(ready.plan).toMatchObject({quantity:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0",createsPick:false,createsCogs:false});
    expect(await snapshot()).toEqual(before);
    await expect(tool().run({...flags,mode:"execute",reviewHash:ready.reviewHash})).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_COMMERCIAL_CONFLICT"});
    expect(await snapshot()).toEqual(before);
  });
  it.each([
    ["actual line refund","UPDATE oms.oms_order_lines SET refunded_quantity=1"],
    ["actual cancellation","UPDATE oms.oms_order_lines SET cancelled_quantity=1"],
    ["fully refunded order","UPDATE oms.oms_orders SET financial_status='refunded'"],
    ["partial authority","UPDATE oms.oms_order_lines SET authority_fulfillable_quantity=4"],
    ["current unshipped portion","UPDATE oms.oms_orders SET fulfillment_status='partial'"],
  ])("retains commercial guard for %s",async(_name,patch)=>{
    await partiallyRefundedOrder();await pool.query(patch);
    const before=await snapshot();
    await expect(unaffectedLinePreview()).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_COMMERCIAL_CONFLICT"});
    expect(await snapshot()).toEqual(before);
  });
  it.each([
    ["claimed return","INSERT INTO returns.customer_return_claimed_quantities VALUES(71,1)"],
    ["exact WMS return","INSERT INTO wms.returns VALUES(1,70); INSERT INTO wms.return_items VALUES(10,1,71,800)"],
    ["exact OMS return","INSERT INTO returns.return_cases VALUES(1,900); INSERT INTO returns.return_case_items VALUES(1,1,800)"],
    ["direct return journal","INSERT INTO inventory.inventory_transactions(transaction_type,variant_qty_delta,order_id,order_item_id) VALUES('return',1,70,71)"],
    ["unallocated journal","INSERT INTO inventory.inventory_transactions(transaction_type,variant_qty_delta,order_id) VALUES('return',1,70)"],
    ["unallocated warehouse return","INSERT INTO wms.returns VALUES(1,70)"],
    ["unallocated warehouse item","INSERT INTO wms.returns VALUES(1,70); INSERT INTO wms.return_items VALUES(10,1,NULL,NULL)"],
    ["unallocated commercial case","INSERT INTO returns.return_cases VALUES(1,900)"],
    ["commercial case exact WMS item without OMS line","INSERT INTO returns.return_cases VALUES(1,900); INSERT INTO returns.return_case_items VALUES(1,1,NULL,71)"],
    ["unallocated commercial case item","INSERT INTO returns.return_cases VALUES(1,900); INSERT INTO returns.return_case_items VALUES(1,1,NULL,NULL)"],
    ["warehouse item foreign identity","INSERT INTO wms.returns VALUES(1,70); INSERT INTO wms.return_items VALUES(10,1,999,999)"],
    ["commercial item foreign identity","INSERT INTO returns.return_cases VALUES(1,900); INSERT INTO returns.return_case_items VALUES(1,1,999,999)"],
  ])("refuses historical partial-refund exception on %s",async(_name,patch)=>{
    await partiallyRefundedOrder();await pool.query(patch);
    const before=await snapshot();
    await expect(unaffectedLinePreview()).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_RETURN_EVIDENCE_CONFLICT"});
    expect(await snapshot()).toEqual(before);
  });
  it.each([
    ["provider partial refund with no line detail (eBay)","UPDATE channels.channels SET provider='ebay' WHERE id=999; DELETE FROM oms.order_line_adjustments; DELETE FROM oms.oms_order_events; DELETE FROM oms.webhook_inbox"],
    ["Shopify order total without attributed events","DELETE FROM oms.oms_order_events"],
    ["money-only refund without line attribution","UPDATE oms.oms_order_events SET details=jsonb_set(details,'{refundedLineItems}','0'); UPDATE oms.webhook_inbox SET payload=jsonb_set(payload,'{refund_line_items}','[]'); DELETE FROM oms.order_line_adjustments"],
    ["provider inbox not successfully applied","UPDATE oms.webhook_inbox SET status='failed'"],
    ["duplicate provider receipt","INSERT INTO oms.webhook_inbox SELECT 902,provider,topic,status,processed_at,payload,source_domain FROM oms.webhook_inbox WHERE id=901"],
    ["unknown sibling disposition","UPDATE oms.order_line_adjustments SET restock_policy='unknown'; UPDATE oms.webhook_inbox SET payload=payload #- '{refund_line_items,0,restock_type}'"],
    ["wrong store receipt","UPDATE oms.webhook_inbox SET source_domain='other.myshopify.com'"],
    ["wrong external order receipt","UPDATE oms.webhook_inbox SET payload=jsonb_set(payload,'{order_id}','1234')"],
    ["missing canonical adjustment","DELETE FROM oms.order_line_adjustments"],
    ["canonical sibling quantity differs from provider","UPDATE oms.order_line_adjustments SET quantity=2"],
    ["provider line points to reviewed target","UPDATE oms.webhook_inbox SET payload=jsonb_set(payload,'{refund_line_items,0,line_item_id}','9001')"],
    ["refund event amount differs from order","UPDATE oms.oms_orders SET refund_amount_cents=200"],
    ["unattributed additional local refunded quantity","UPDATE oms.oms_order_lines SET refunded_quantity=2 WHERE id=801"],
  ])("cannot infer unaffected refund attribution: %s",async(_name,patch)=>{
    await partiallyRefundedOrder();await pool.query(patch);
    const before=await snapshot();
    await expect(unaffectedLinePreview()).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_REFUND_ATTRIBUTION_UNPROVEN"});
    expect(await snapshot()).toEqual(before);
  });
  it("rechecks provider refund attribution under the apply transaction",async()=>{
    await partiallyRefundedOrder();const ready=await unaffectedLinePreview();
    await pool.query("UPDATE oms.webhook_inbox SET status='failed'");const before=await snapshot();
    await expect(tool().run({...flags,custodyOnly:true,mode:"execute",reviewHash:ready.reviewHash})).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_REFUND_ATTRIBUTION_UNPROVEN"});
    expect(await snapshot()).toEqual(before);
  });
  it("rechecks newly recorded return evidence inside the exact locked apply transaction",async()=>{
    await partiallyRefundedOrder();
    const ready=await unaffectedLinePreview();
    await pool.query("INSERT INTO returns.customer_return_claimed_quantities VALUES(71,1)");
    const before=await snapshot();
    await expect(tool().run({...flags,custodyOnly:true,mode:"execute",reviewHash:ready.reviewHash})).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_RETURN_EVIDENCE_CONFLICT"});
    expect(await snapshot()).toEqual(before);
  });
  it("does not extend the partial-refund exception to historical partition sources",async()=>{
    await partitionFixture();await pool.query("UPDATE oms.oms_orders SET financial_status='partially_refunded',refunded_at=NOW()");
    const before=await snapshot();
    await expect(unaffectedLinePreview()).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_COMMERCIAL_CONFLICT"});
    expect(await snapshot()).toEqual(before);
  });
  it("whole-source historical application-failed command can prove carrier without pretending application succeeded", async () => {
    await allocation();
    await pool.query("UPDATE wms.carrier_dispatch_commands SET status='review_required',last_error_code='CARRIER_DISPATCH_APPLICATION_FAILED'");
    const result=await preview(); expect(result.plan.command.physicalShipmentItemId).toBe("701");
    await execute(result.reviewHash); expect((await pool.query("SELECT status FROM wms.carrier_dispatch_commands")).rows).toEqual([{status:"review_required"}]);
  });
  async function parkReviewedCarrierEvidence() {
    const eventHash = "a".repeat(64);
    await pool.query("UPDATE wms.carrier_tracking_events SET event_hash=$1 WHERE id=1100",[eventHash]);
    await pool.query(`UPDATE wms.carrier_dispatch_commands SET status='review_required',
      last_error_code='HISTORICAL_CUSTODY_EVIDENCE_ONLY',source='reviewed_historical_tracking',
      created_by='warehouse-audit',result_evidence=$1::jsonb,lease_owner=NULL,lease_expires_at=NULL,
      next_attempt_at=NULL,succeeded_at=NULL,attempt_count=0,consecutive_failure_count=0 WHERE id=1200`,
      [JSON.stringify({reviewPolicy:"historical_custody_evidence_v1",eventHash,operator:"warehouse-audit",reason:"historical custody review"})]);
  }
  const projectionInput={shipmentId:90,labelId:1000,actor:"warehouse-audit",reason:"reviewed whole package"};
  async function queuedProjectionFixture(allocated=false){
    if(allocated) await allocation();
    await parkReviewedCarrierEvidence();
    await pool.query(`UPDATE wms.outbound_shipments SET status='queued',shipping_engine='shipstation',shipstation_order_id=998,
      engine_order_ref='998',carrier_cost_cents=502,dunnage_cost_cents=99,carrier_cost_source='provider',carrier_cost_recorded_at=NOW(),
      tracking_url='https://example.invalid/track' WHERE id=90;
      UPDATE wms.outbound_shipments SET status='cancelled' WHERE id=91;
      UPDATE wms.physical_shipments SET carrier='ups',service_code='ground',ship_date='2026-12-01T09:00:00Z';
      UPDATE wms.shipping_provider_labels SET provider_order_id='998',carrier='ups',service_code='ground';
      INSERT INTO wms.shipping_provider_label_links(shipping_provider_label_id,legacy_wms_shipment_id,source)
        VALUES(1000,90,'legacy_provider_physical_identity');
      UPDATE oms.channel_fulfillment_pushes SET physical_shipment_id=700;`);
  }
  async function projectionSnapshot(){
    return {custody:await snapshot(),header:(await pool.query("SELECT * FROM wms.outbound_shipments ORDER BY id")).rows,
      physical:(await pool.query("SELECT * FROM wms.physical_shipments ORDER BY id")).rows,
      commands:(await pool.query("SELECT * FROM wms.carrier_dispatch_commands ORDER BY id")).rows,
      pushes:(await pool.query("SELECT * FROM oms.channel_fulfillment_pushes ORDER BY id")).rows,
      receipts:(await pool.query("SELECT * FROM wms.historical_shipment_projection_receipts")).rows};
  }
  const splitProjectionInput={shipmentId:91,labelId:1001,actor:"warehouse-audit",reason:"reviewed split child package",splitChildProjection:true as const};
  async function queuedSplitProjectionFixture(){
    await unpostedPartitionFixture();
    // Reduce the existing three-part fixture to the exact two-part structure
    // observed in the legacy duplicate-order-key incident.
    await pool.query(`DELETE FROM oms.package_allocation_commercial_fulfillment_activations WHERE id=1408;
      DELETE FROM oms.channel_fulfillment_push_items WHERE id=1406;
      DELETE FROM oms.channel_fulfillment_pushes WHERE id=1404;
      DELETE FROM wms.carrier_tracking_event_matches WHERE id=1302;
      DELETE FROM wms.carrier_dispatch_commands WHERE id=1202;
      DELETE FROM wms.carrier_tracking_events WHERE id=1102;
      DELETE FROM wms.shipping_provider_label_links WHERE shipping_provider_label_id=1002;
      DELETE FROM wms.shipping_provider_labels WHERE id=1002;
      DELETE FROM wms.physical_shipment_items WHERE id=702;
      DELETE FROM wms.physical_shipments WHERE id=720;
      DELETE FROM wms.package_allocation_entries WHERE id=224;
      DELETE FROM wms.package_allocation_package_bindings WHERE id=223;
      DELETE FROM wms.outbound_shipment_items WHERE id=103;
      DELETE FROM wms.outbound_shipments WHERE id=92;
      UPDATE wms.outbound_shipment_items SET qty=3 WHERE id=101;
      UPDATE wms.physical_shipment_items SET quantity_shipped=3 WHERE id=703;
      UPDATE wms.package_allocation_entries SET quantity=3 WHERE id IN (204,234);
      UPDATE oms.channel_fulfillment_push_items SET quantity_pushed=3 WHERE id=1401;
      UPDATE wms.outbound_shipments SET requires_review=true,review_reason='shipstation_duplicate_order_key_repaired',
        shipping_engine='shipstation',shipstation_order_id=998,engine_order_ref='998' WHERE id=90;
      UPDATE wms.outbound_shipments SET status='queued',tracking_number=NULL,shipping_engine='shipstation',
        shipstation_order_id=999,engine_order_ref='999' WHERE id=91;
      UPDATE wms.physical_shipments SET carrier='ups',service_code='ground',ship_date='2026-12-01T09:00:00Z';
      UPDATE wms.shipping_provider_labels SET provider_order_id='999',carrier='ups',service_code='ground' WHERE id=1001;
      INSERT INTO wms.shipping_provider_label_links(shipping_provider_label_id,legacy_wms_shipment_id,source)
        VALUES(1001,90,'legacy_provider_order_key');
      UPDATE wms.carrier_dispatch_commands SET result_evidence='{"sourceCode":"23505"}' WHERE id=1201;
      UPDATE oms.channel_fulfillment_pushes SET physical_shipment_id=710 WHERE id=1403;
      -- The same package also has a complete, ordinary source on a different
      -- line; the entire package must be proved, not just the split member.
      INSERT INTO wms.order_items(id,order_id,product_id,quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping,oms_order_line_id)
        VALUES(72,70,105,1,1,1,'completed',false,1,801);
      INSERT INTO oms.oms_order_lines(id,order_id,product_variant_id,authority_fulfillable_quantity,fulfillment_status,cancelled_quantity,refunded_quantity)
        VALUES(801,900,105,1,'fulfilled',0,0);
      INSERT INTO wms.outbound_shipment_items(id,shipment_id,order_item_id,product_variant_id,qty,from_location_id,tracking_id)
        VALUES(104,91,72,105,1,50,'12346');
      INSERT INTO wms.package_allocation_source_lines VALUES(209,104,1,72,105,'customer_fulfillment',NULL,NULL,301);
      INSERT INTO wms.package_allocation_group_source_lines VALUES(201,209);
      INSERT INTO wms.package_allocation_entries VALUES(254,205,201,209,213,1,'primary_transfer','package',1001,'stable-ordinary','entry-ordinary'),
        (255,206,201,209,213,1,'primary_transfer','package',1001,'stable-ordinary','entry-ordinary');
      INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,package_allocation_entry_id,shipment_request_item_id,wms_order_item_id,product_variant_id,quantity_shipped)
        VALUES(704,710,254,301,72,105,1);`);
  }
  it("projects an explicit mixed package with one exact queued split child and reviewed shipped root",async()=>{
    await queuedSplitProjectionFixture();
    const guard=vi.fn(async()=>undefined), fence=vi.fn(async()=>guard);
    const repo=new ReviewedHistoricalShipmentProjectionRepository(pool,fence);
    const before=await projectionSnapshot();
    const {splitChildProjection: _split,...ordinary}=splitProjectionInput;
    await expect(repo.run(ordinary)).rejects.toMatchObject({code:"HISTORICAL_PROJECTION_SOURCE_UNPROVEN"});
    const preview=await repo.run(splitProjectionInput);
    expect(preview.status).toBe("ready");
    expect(preview).toMatchObject({status:"ready",proof:{policy:"historical_split_child_header_projection_v1",members:[
      {source_id:102,physical_item_id:"701",quantity:2},{source_id:104,physical_item_id:"704",quantity:1}]}});
    expect(await projectionSnapshot()).toEqual(before);
    await expect(repo.run(splitProjectionInput,preview.reviewHash)).resolves.toMatchObject({status:"projected",shipmentId:91});
    const after=await projectionSnapshot();
    expect(after.header[0]).toEqual(before.header[0]);
    expect(after.header[1]).toMatchObject({status:"shipped",tracking_number:"TRACK2",external_fulfillment_id:"shipstation_shipment:12346"});
    expect(after.custody).toEqual(before.custody);expect(after.physical).toEqual(before.physical);
    expect(after.commands).toEqual(before.commands);expect(after.pushes).toEqual(before.pushes);
    expect(guard).toHaveBeenCalledOnce();expect(after.receipts).toHaveLength(1);
    await expect(repo.run(splitProjectionInput,preview.reviewHash)).resolves.toMatchObject({status:"already_projected"});
    await expect(repo.run(ordinary,preview.reviewHash)).rejects.toMatchObject({code:"HISTORICAL_PROJECTION_RECEIPT_CONFLICT"});
  });
  it("rechecks the split header projection hash under the apply transaction",async()=>{
    await queuedSplitProjectionFixture();
    const repo=new ReviewedHistoricalShipmentProjectionRepository(pool,async()=>async()=>undefined);
    const ready=await repo.run(splitProjectionInput);
    expect(ready.status).toBe("ready");
    await pool.query("UPDATE wms.outbound_shipments SET tracking_url='https://example.invalid/new' WHERE id=91");
    const before=await projectionSnapshot();
    await expect(repo.run(splitProjectionInput,ready.reviewHash)).rejects.toMatchObject({code:"HISTORICAL_PROJECTION_REVIEW_CHANGED"});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it.each([
    ["root not reviewed","UPDATE wms.outbound_shipments SET requires_review=false WHERE id=90","HISTORICAL_PROJECTION_SPLIT_UNPROVEN"],
    ["root not shipped","UPDATE wms.outbound_shipments SET status='queued' WHERE id=90","HISTORICAL_PROJECTION_SPLIT_UNPROVEN"],
    ["competing exact physical link","UPDATE wms.shipping_provider_label_links SET source='legacy_provider_physical_identity' WHERE shipping_provider_label_id=1001 AND legacy_wms_shipment_id=90","HISTORICAL_PROJECTION_LABEL_UNPROVEN"],
    ["wrong commercial quantity","UPDATE oms.oms_order_lines SET authority_fulfillable_quantity=4 WHERE id=800","HISTORICAL_PROJECTION_COMMERCIAL_UNPROVEN"],
    ["missing provider identity","UPDATE wms.outbound_shipments SET external_fulfillment_id=NULL WHERE id=91","HISTORICAL_PROJECTION_PACKAGE_UNPROVEN"],
    ["missing source identity","UPDATE wms.outbound_shipment_items SET tracking_id=NULL WHERE id=104","HISTORICAL_PROJECTION_SOURCE_UNPROVEN"],
    ["missing provider order","UPDATE wms.shipping_provider_labels SET provider_order_id=NULL WHERE id=1001","HISTORICAL_PROJECTION_LABEL_UNPROVEN"],
    ["different error","UPDATE wms.carrier_dispatch_commands SET result_evidence='{}' WHERE id=1201","HISTORICAL_PROJECTION_CARRIER_UNPROVEN"],
    ["extra physical source","INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,legacy_wms_shipment_item_id,wms_order_item_id,product_variant_id,quantity_shipped) VALUES(705,700,102,71,105,1)","WMS_DISPATCH_SPLIT_IDENTITY_CHANGED"],
    ["carrier unconfirmed","UPDATE wms.carrier_tracking_events SET dispatch_evidence='not_confirmed' WHERE id=1101","WMS_DISPATCH_SPLIT_CARRIER_PROOF_REQUIRED"],
  ])("refuses split projection: %s",async(_name,patch,code)=>{
    await queuedSplitProjectionFixture();await pool.query(patch);
    const before=await projectionSnapshot();
    const repo=new ReviewedHistoricalShipmentProjectionRepository(pool,async()=>async()=>undefined);
    await expect(repo.run(splitProjectionInput)).rejects.toMatchObject({code});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it.each([false,true])("projects only the complete historical header, allocation=%s",async(allocated)=>{
    await queuedProjectionFixture(allocated);
    const fenceCheck=vi.fn(async()=>undefined);const fence=vi.fn(async()=>fenceCheck);
    const repo=new ReviewedHistoricalShipmentProjectionRepository(pool,fence);
    const before=await projectionSnapshot();
    const ready=await repo.run(projectionInput);
    expect(ready.status).toBe("ready"); expect(await projectionSnapshot()).toEqual(before);expect(fence).not.toHaveBeenCalled();
    await expect(preview()).rejects.toMatchObject({code:"WMS_DISPATCH_NOT_AUTHORIZED"});
    const result=await repo.run(projectionInput,ready.reviewHash);
    expect(result.status).toBe("projected");expect(fence).toHaveBeenCalledOnce();expect(fenceCheck).toHaveBeenCalledOnce();
    const after=await projectionSnapshot();
    expect(after.header[0]).toMatchObject({status:"shipped",carrier:"ups",service_code:"ground",tracking_number:"TRACK1",
      shipped_at:new Date("2026-12-01T09:00:00Z"),carrier_cost_cents:"502",dunnage_cost_cents:"99",tracking_url:"https://example.invalid/track",external_fulfillment_id:null});
    expect(after.receipts).toHaveLength(1);
    expect(after.custody).toEqual(before.custody);expect(after.physical).toEqual(before.physical);
    expect(after.commands).toEqual(before.commands);expect(after.pushes).toEqual(before.pushes);
    expect((await repo.run(projectionInput,ready.reviewHash)).status).toBe("already_projected");expect(await projectionSnapshot()).toEqual(after);
    const source=await preview();expect(source.plan.quantity).toBe("5"); // custody remains a separate owner action
    await expect(repo.run({...projectionInput,reason:"different"},ready.reviewHash)).rejects.toMatchObject({code:"HISTORICAL_PROJECTION_RECEIPT_CONFLICT"});
  });
  it.each([
    ["current order","UPDATE wms.orders SET warehouse_status='ready_to_ship'","HISTORICAL_PROJECTION_ORDER_NOT_TERMINAL"],
    ["held header","UPDATE wms.outbound_shipments SET held=true","HISTORICAL_PROJECTION_HEADER_UNPROVEN"],
    ["review flag","UPDATE wms.outbound_shipments SET requires_review=true","HISTORICAL_PROJECTION_HEADER_UNPROVEN"],
    ["partial source","UPDATE wms.outbound_shipment_items SET commercial_requested_qty=3","HISTORICAL_PROJECTION_SOURCE_UNPROVEN"],
    ["conflicting provider order","UPDATE wms.shipping_provider_labels SET provider_order_id='999'","HISTORICAL_PROJECTION_LABEL_UNPROVEN"],
    ["competing source header","UPDATE wms.outbound_shipments SET status='shipped' WHERE id=91","HISTORICAL_PROJECTION_SOURCE_UNPROVEN"],
    ["competing header link","INSERT INTO wms.shipping_provider_label_links(shipping_provider_label_id,legacy_wms_shipment_id,source) VALUES(1000,91,'legacy_provider_physical_identity')","HISTORICAL_PROJECTION_LABEL_UNPROVEN"],
    ["foreign package link","INSERT INTO wms.shipping_provider_label_links(shipping_provider_label_id,physical_shipment_id,source) VALUES(1000,999,'physical')","HISTORICAL_PROJECTION_LABEL_UNPROVEN"],
    ["open request","INSERT INTO wms.shipment_requests VALUES(300,70,'planned')","HISTORICAL_PROJECTION_ORDER_NOT_TERMINAL"],
    ["already tracking conflict","UPDATE wms.outbound_shipments SET tracking_number='OTHER'","HISTORICAL_PROJECTION_PACKAGE_UNPROVEN"],
    ["package partial","UPDATE wms.physical_shipment_items SET quantity_shipped=3","HISTORICAL_PROJECTION_SOURCE_UNPROVEN"],
    ["replacement recovery","INSERT INTO wms.ebay_label_replacement_work VALUES(1000,'waiting')","HISTORICAL_PROJECTION_PROVIDER_WORK_OPEN"],
    ["pending writeback","INSERT INTO oms.channel_fulfillment_pushes(id,oms_order_id,physical_shipment_id,push_status) VALUES(1500,900,700,'pending')","HISTORICAL_PROJECTION_PROVIDER_WORK_OPEN"],
    ["cancelled commercial line","UPDATE oms.oms_order_lines SET cancelled_quantity=1","HISTORICAL_PROJECTION_COMMERCIAL_UNPROVEN"],
    ["carrier label only","UPDATE wms.carrier_tracking_events SET dispatch_evidence='not_confirmed'","WMS_DISPATCH_CARRIER_PROOF_REQUIRED"],
  ])("refuses %s without any mutation",async(_name,patch,code)=>{
    await queuedProjectionFixture();
    await pool.query(patch);
    const before=await projectionSnapshot();
    const fence=vi.fn(async()=>async()=>undefined);
    const repo=new ReviewedHistoricalShipmentProjectionRepository(pool,fence);
    await expect(repo.run(projectionInput)).rejects.toMatchObject({code});
    expect(await projectionSnapshot()).toEqual(before);expect(fence).not.toHaveBeenCalled();
  });
  it.each([true,false])("accepts retained canonical request link only with exact member and legacy header: %s",async(exact)=>{
    await queuedProjectionFixture(true);
    // A legacy physical package header may retain a different compatibility
    // request pointer; the current physical member remains authoritative.
    await pool.query(`INSERT INTO wms.shipment_requests VALUES(8000,70,'shipped',90),(8001,70,'shipped',90);
      INSERT INTO wms.shipment_request_items VALUES(300,8001);
      UPDATE wms.physical_shipments SET shipment_request_id=8000;`);
    await pool.query("INSERT INTO wms.shipping_provider_label_links(shipping_provider_label_id,shipment_request_id,source) VALUES(1000,$1,'canonical_request_identity')",[exact?8001:8000]);
    if(!exact)await pool.query("UPDATE wms.physical_shipments SET shipment_request_id=NULL WHERE id=700");
    const repo=new ReviewedHistoricalShipmentProjectionRepository(pool,async()=>async()=>undefined);
    const before=await projectionSnapshot();
    if(exact)expect((await repo.run(projectionInput)).status).toBe("ready");
    else await expect(repo.run(projectionInput)).rejects.toMatchObject({code:"HISTORICAL_PROJECTION_LABEL_UNPROVEN"});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("rejects an unexpected provider-work write inside the projection transaction",async()=>{
    await queuedProjectionFixture();
    const before=await projectionSnapshot();
    const repo=new ReviewedHistoricalShipmentProjectionRepository(pool,async client=>{
      await client.query("INSERT INTO oms.channel_fulfillment_pushes(id,oms_order_id,physical_shipment_id,push_status) VALUES(1500,900,700,'pending')");
      return async()=>undefined;
    });
    const ready=await repo.run(projectionInput);
    await expect(repo.run(projectionInput,ready.reviewHash)).rejects.toMatchObject({code:"HISTORICAL_PROJECTION_EFFECT_CHANGED"});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("hash-fences a valid but changed carrier review before projection",async()=>{
    await queuedProjectionFixture();
    const repo=new ReviewedHistoricalShipmentProjectionRepository(pool,async()=>async()=>undefined);
    const ready=await repo.run(projectionInput);
    await pool.query("UPDATE wms.carrier_dispatch_commands SET result_evidence=result_evidence||'{\"reason\":\"new review\"}'::jsonb");
    const before=await projectionSnapshot();
    await expect(repo.run(projectionInput,ready.reviewHash)).rejects.toMatchObject({code:"HISTORICAL_PROJECTION_REVIEW_CHANGED"});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("concurrent approved projection attempts cannot commit two receipts",async()=>{
    await queuedProjectionFixture();
    let release!:()=>void;let reached!:()=>void;
    const resume=new Promise<void>(resolve=>{release=resolve}),entered=new Promise<void>(resolve=>{reached=resolve});
    const firstRepo=new ReviewedHistoricalShipmentProjectionRepository(pool,async()=>{reached();await resume;return async()=>undefined});
    const secondRepo=new ReviewedHistoricalShipmentProjectionRepository(pool,async()=>async()=>undefined);
    const ready=await firstRepo.run(projectionInput);
    const first=firstRepo.run(projectionInput,ready.reviewHash);
    let second:Promise<Awaited<ReturnType<typeof secondRepo.run>>|{code:unknown}>|undefined;
    try{
      await entered;
      second=secondRepo.run(projectionInput,ready.reviewHash).catch(error=>({code:error?.code}));
      // Allow a genuine overlapping lock attempt, then release the winner.
      for(let i=0;i<30;i++){
        const wait=(await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0].n;
        if(wait>0)break;
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      release();
      expect((await first).status).toBe("projected");
      const result=await second;
      if("status" in result) expect(result.status).toBe("already_projected");
      else expect(["40001","55P03","HISTORICAL_PROJECTION_HEADER_UNPROVEN"]).toContain(result.code);
      expect((await pool.query("SELECT count(*)::int AS n FROM wms.historical_shipment_projection_receipts")).rows).toEqual([{n:1}]);
    }finally{release();await first.catch(()=>undefined);await second;}
  });
  it("rolls back header and receipt when publication proof or review hash changes",async()=>{
    await queuedProjectionFixture();
    const fence=vi.fn(async()=>async()=>{throw Object.assign(new Error("Exposure changed"),{code:"HISTORICAL_DISPATCH_EXPOSURE_CHANGED"})});
    const repo=new ReviewedHistoricalShipmentProjectionRepository(pool,fence);
    const before=await projectionSnapshot();const ready=await repo.run(projectionInput);
    await expect(repo.run(projectionInput,"b".repeat(64))).rejects.toMatchObject({code:"HISTORICAL_PROJECTION_REVIEW_CHANGED"});
    expect(await projectionSnapshot()).toEqual(before);expect(fence).not.toHaveBeenCalled();
    await expect(repo.run(projectionInput,ready.reviewHash)).rejects.toMatchObject({code:"HISTORICAL_DISPATCH_EXPOSURE_CHANGED"});
    expect(await projectionSnapshot()).toEqual(before);
  });
  it("admits exact reviewed parked carrier proof only to a historical whole-source command",async()=>{
    await allocation(); await parkReviewedCarrierEvidence();
    const before=await snapshot();
    const parked=(await pool.query("SELECT * FROM wms.carrier_dispatch_commands WHERE id=1200")).rows;
    await expect(normalDispatch()).rejects.toMatchObject({code:"WMS_DISPATCH_CARRIER_PROOF_REQUIRED"});
    const reviewed=await preview(); expect(await snapshot()).toEqual(before);
    await execute(reviewed.reviewHash);
    expect((await pool.query("SELECT * FROM wms.carrier_dispatch_commands WHERE id=1200")).rows).toEqual(parked);
    expect((await pool.query("SELECT count(*)::int AS count FROM inventory.availability_claim_dispatch_receipts")).rows).toEqual([{count:1}]);
  });
  it.each([
    ["unknown source","UPDATE wms.carrier_dispatch_commands SET source='other'"],
    ["wrong policy","UPDATE wms.carrier_dispatch_commands SET result_evidence=result_evidence||'{\"reviewPolicy\":\"other\"}'::jsonb"],
    ["wrong immutable event hash","UPDATE wms.carrier_tracking_events SET event_hash=repeat('b',64)"],
    ["wrong operator","UPDATE wms.carrier_dispatch_commands SET created_by='other'"],
    ["incomplete reason","UPDATE wms.carrier_dispatch_commands SET result_evidence=result_evidence||'{\"reason\":\"\"}'::jsonb"],
    ["scheduled","UPDATE wms.carrier_dispatch_commands SET next_attempt_at=NOW()"],
    ["leased","UPDATE wms.carrier_dispatch_commands SET lease_owner='worker'"],
    ["prior attempted dispatch","UPDATE wms.carrier_dispatch_commands SET attempt_count=1"],
    ["invalid succeeded state","UPDATE wms.carrier_dispatch_commands SET status='succeeded'"],
  ])("rejects malformed reviewed parked evidence: %s",async(_name,patch)=>{
    await allocation(); await parkReviewedCarrierEvidence(); await pool.query(patch);
    const before=await snapshot();
    await expect(preview()).rejects.toMatchObject({code:"WMS_DISPATCH_CARRIER_PROOF_REQUIRED"});
    expect(await snapshot()).toEqual(before);
  });
  it("binds the complete parked review evidence into the historical review hash",async()=>{
    await allocation(); await parkReviewedCarrierEvidence();
    const reviewed=await preview();
    await pool.query("UPDATE wms.carrier_dispatch_commands SET result_evidence=result_evidence||'{\"reason\":\"changed review\"}'::jsonb");
    const before=await snapshot();
    await expect(execute(reviewed.reviewHash)).rejects.toMatchObject({code:"CLAIM_DISPATCH_REVIEW_CHANGED"});
    expect(await snapshot()).toEqual(before);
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
  it("custody-only previews a confirmed whole source independently of a different open corrective pick without changing that correction or command", async () => {
    await allocation();
    await siblingCorrectionWait();
    const before = await snapshot();
    const correction = async () => (await pool.query("SELECT to_jsonb(c) AS row FROM wms.pick_corrections c")).rows;
    const command = async () => (await pool.query("SELECT to_jsonb(c) AS row FROM wms.carrier_dispatch_commands c")).rows;
    const beforeCorrection = await correction(), beforeCommand = await command();
    await expect(preview()).rejects.toMatchObject({code:"WMS_DISPATCH_CARRIER_PROOF_REQUIRED"});
    await expect(normalDispatch()).rejects.toMatchObject({code:"WMS_DISPATCH_CARRIER_PROOF_REQUIRED"});
    const reviewed = await tool().run({...flags,custodyOnly:true});
    if(!("reviewHash" in reviewed)) throw new Error("Expected reviewed source");
    expect(reviewed.plan).toMatchObject({quantity:"5",physicalOnHandDelta:"0",reservedQuantityDelta:"0",createsPick:false,createsCogs:false});
    expect(reviewed).toMatchObject({reviewedSiblingCorrectionWait:{policy:"historical_custody_sibling_correction_wait_v1",eventHash:"e".repeat(64),matchId:"1300",sibling:{order_item_id:72,physical_item_id:"702",revision:1}}});
    expect(await snapshot()).toEqual(before);
    expect(await correction()).toEqual(beforeCorrection); expect(await command()).toEqual(beforeCommand);
    expect(hook).not.toHaveBeenCalled();
  });
  it.each([
    ["resolved correction","UPDATE wms.pick_corrections SET state='resolved'","WMS_DISPATCH_CARRIER_PROOF_REQUIRED"],
    ["different correction package","INSERT INTO wms.physical_shipments VALUES(710,'shipped','shipstation','12346','TRACK2'); UPDATE wms.pick_corrections SET physical_shipment_id=710","WMS_DISPATCH_SIBLING_CORRECTION_PROOF_REQUIRED"],
    ["different same-package order","INSERT INTO wms.orders(id,warehouse_id) VALUES(75,1); UPDATE wms.order_items SET order_id=75 WHERE id=72","WMS_DISPATCH_SIBLING_CORRECTION_PROOF_REQUIRED"],
    ["adjusted sibling","INSERT INTO wms.physical_shipment_item_quantity_adjustments VALUES(1,702)","WMS_DISPATCH_CARRIER_PROOF_REQUIRED"],
    ["ambiguous package","INSERT INTO wms.physical_shipments VALUES(710,'shipped','shipstation','12345','TRACK1')","WMS_DISPATCH_CARRIER_PROOF_REQUIRED"],
    ["multiple other corrections","INSERT INTO wms.order_items(id,order_id,product_id,quantity,picked_quantity,fulfilled_quantity) VALUES(73,70,105,1,0,1); INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,wms_order_item_id,product_variant_id,quantity_shipped) VALUES(703,700,73,105,1); INSERT INTO wms.pick_corrections(order_item_id,physical_shipment_id,declared_quantity,state,created_at,updated_at) VALUES(73,700,1,'confirmation_required',NOW(),NOW())","WMS_DISPATCH_SIBLING_CORRECTION_PROOF_REQUIRED"],
    ["leased retry","UPDATE wms.carrier_dispatch_commands SET lease_owner='worker',lease_expires_at=NOW()+interval '1 minute'","WMS_DISPATCH_CARRIER_PROOF_REQUIRED"],
    ["noncorrection retry","UPDATE wms.carrier_dispatch_commands SET last_error_code='TRANSPORT_ERROR'","WMS_DISPATCH_CARRIER_PROOF_REQUIRED"],
    ["missing event hash","UPDATE wms.carrier_tracking_events SET event_hash=NULL","WMS_DISPATCH_CARRIER_PROOF_REQUIRED"],
    ["target correction","INSERT INTO wms.pick_corrections(order_item_id,physical_shipment_id,declared_quantity,state,created_at,updated_at) VALUES(71,700,5,'confirmation_required',NOW(),NOW())","PICK_CORRECTION_REQUIRED"],
  ])("custody-only refuses sibling wait lacking exact evidence (%s)",async (_name,sql,code)=>{
    await allocation();await siblingCorrectionWait();await pool.query(sql);
    const before=await snapshot();await expect(tool().run({...flags,custodyOnly:true})).rejects.toMatchObject({code});
    expect(await snapshot()).toEqual(before);expect(hook).not.toHaveBeenCalled();
  });
  it("binds the other correction revision in the reviewed hash and rolls back changes",async()=>{
    await allocation(); await siblingCorrectionWait();
    const reviewed=await tool().run({...flags,custodyOnly:true});
    if(!("reviewHash" in reviewed))throw new Error("Expected reviewed source");
    await pool.query("UPDATE wms.pick_corrections SET revision=revision+1");
    const before=await snapshot();
    await expect(tool().run({...flags,custodyOnly:true,mode:"execute",reviewHash:reviewed.reviewHash})).rejects.toMatchObject({code:"CLAIM_DISPATCH_REVIEW_CHANGED"});
    expect(await snapshot()).toEqual(before);expect(hook).not.toHaveBeenCalled();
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
  it("admits historical partition-member policy only with an exact custody-only source review",()=>{
    expect(()=>parseFlags(["--partition-member","--dry-run","--source-item-id=101","--actor=a","--reason=b"])).toThrow();
    expect(()=>parseFlags(["--partition-member","--custody-only"])).toThrow();
    expect(parseFlags(["--partition-member","--custody-only","--dry-run","--source-item-id=101","--actor=a","--reason=b"]))
      .toMatchObject({partitionMember:true,custodyOnly:true,sourceItemId:101,mode:"dry-run"});
  });
  it("post-refund cancelled source flag requires whole custody-only scope",()=>{
    expect(()=>parseFlags(["--post-refund-cancelled-source","--source-item-id=101","--actor=a","--reason=b"])).toThrow();
    expect(()=>parseFlags(["--post-refund-cancelled-source","--partition-member","--custody-only","--source-item-id=101","--actor=a","--reason=b"])).toThrow();
    expect(parseFlags(["--post-refund-cancelled-source","--custody-only","--source-item-id=101","--actor=a","--reason=b"])).toMatchObject({postRefundCancelledSource:true,custodyOnly:true});
  });
  it("provider closure mode requires one exact whole custody-only source",()=>{
    const flags=["--source-item-id=101","--actor=a","--reason=b"];
    expect(()=>parseFlags(["--shipstation-closed-source",...flags])).toThrow();
    expect(()=>parseFlags(["--shipstation-closed-source","--custody-only"])).toThrow();
    expect(()=>parseFlags(["--shipstation-closed-source","--custody-only","--partition-member",...flags])).toThrow();
    expect(()=>parseFlags(["--shipstation-closed-source","--custody-only","--post-refund-cancelled-source",...flags])).toThrow();
    expect(parseFlags(["--shipstation-closed-source","--custody-only",...flags])).toMatchObject({shipStationClosedSource:true,custodyOnly:true,sourceItemId:101});
  });
  it("admits custody-only policy only with an exact source review",()=>{
    expect(()=>parseFlags(["--custody-only"])).toThrow();
    expect(parseFlags(["--custody-only","--dry-run","--source-item-id=101","--actor=a","--reason=b"])).toMatchObject({custodyOnly:true,mode:"dry-run",sourceItemId:101});
  });
  it("admits only the exact source, actor/reason and review hash for execute", () => {
    expect(parseFlags(["--execute","--source-item-id=101","--actor=a","--reason=b","--review-hash="+"a".repeat(64)]))
      .toMatchObject({mode:"execute",sourceItemId:101,actor:"a",reason:"b",reviewHash:"a".repeat(64)});
  });
});
