import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as schema from "@shared/schema";
import {
  createInventoryCutoverTestDatabase,
  type InventoryCutoverTestDatabase,
} from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import { warehouseHolds } from "../../application/warehouse-holds.service";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const suite = url && disposable ? describe : describe.skip;
const logs = readFileSync("migrations/baseline/schema.sql", "utf8")
  .replaceAll("\r", "")
  .match(/CREATE TABLE wms\.picking_logs \([\s\S]*?\n\);/)![0]
  .replace("id integer NOT NULL", "id serial PRIMARY KEY");
const foundation = `
CREATE SCHEMA identity;
CREATE TABLE identity.users(id text PRIMARY KEY, active int, display_name text, username text);
CREATE TABLE identity.auth_roles(id int PRIMARY KEY, name text, is_system int);
CREATE TABLE identity.auth_user_roles(id int, role_id int, user_id text);
CREATE TABLE identity.auth_permissions(id int, resource text, action text);
CREATE TABLE identity.auth_role_permissions(id int, role_id int, permission_id int, constraints jsonb);
INSERT INTO identity.users VALUES ('picker',1,'Picker'),('lead',1,'Supervisor'),('admin',1,'Administrator');
INSERT INTO identity.auth_roles VALUES (1,'Picker',1),(2,'Team Lead',1),(3,'Administrator',1);
INSERT INTO identity.auth_user_roles VALUES (1,1,'picker'),(2,2,'lead'),(3,3,'admin');
INSERT INTO identity.auth_permissions VALUES (1,'orders','hold'),(2,'orders','resolve_exception');
INSERT INTO identity.auth_role_permissions VALUES (1,1,1),(2,2,1),(3,2,2),(4,3,1),(5,3,2);
CREATE SCHEMA wms;
${logs}
CREATE UNIQUE INDEX picking_log_operation ON wms.picking_logs(operation_key) WHERE operation_key IS NOT NULL;
CREATE TABLE wms.orders(id int PRIMARY KEY, order_number text, warehouse_status text, order_edit_operation_id uuid,
  on_hold int DEFAULT 0, held_at timestamp, cancelled_at timestamp, exception_notes text, exception_at timestamp,
  priority int DEFAULT 0, sla_due_at timestamp, order_placed_at timestamp, assigned_picker_id text, combined_group_id int,
  sort_rank varchar(32), updated_at timestamp);
CREATE TABLE wms.order_items(id int PRIMARY KEY, order_id int REFERENCES wms.orders, sku text, quantity int,
  status text DEFAULT 'pending', on_hold boolean DEFAULT false, hold_reason text, picked_quantity int DEFAULT 0,
  fulfilled_quantity int DEFAULT 0, requires_shipping int DEFAULT 1);
CREATE TABLE wms.outbound_shipments(id serial PRIMARY KEY, order_id int REFERENCES wms.orders, status text, source text,
  channel_id int, held boolean DEFAULT false, held_at timestamp, on_hold_reason text, requires_review boolean DEFAULT false,
  review_reason text, shipstation_order_id int, shipping_engine text, engine_order_ref text, voided_reason text,
  updated_at timestamp, cancelled_at timestamp);
CREATE TABLE wms.outbound_shipment_items(id serial PRIMARY KEY, shipment_id int REFERENCES wms.outbound_shipments,
  order_item_id int REFERENCES wms.order_items, replacement_for_order_item_id int, qty int NOT NULL,
  commercial_requested_qty int, shipment_item_purpose text DEFAULT 'customer_fulfillment',
  provider_membership_state text DEFAULT 'authoritative');
CREATE SCHEMA oms;
CREATE TABLE oms.webhook_retry_queue(id serial PRIMARY KEY, topic text, provider text, payload jsonb, status text,
  next_retry_at timestamptz, attempts int, created_at timestamptz, updated_at timestamptz);
`;

suite("warehouse hold commands and review queue", () => {
  let database: InventoryCutoverTestDatabase;
  let service: ReturnType<typeof warehouseHolds>;
  let now: Date;
  beforeAll(async () => {
    database = await createInventoryCutoverTestDatabase(url, disposable, foundation);
    service = warehouseHolds(drizzle(database.pool, { schema }), () => now);
  });
  afterAll(async () => {
    await database?.close();
  });
  beforeEach(async () => {
    now = new Date("2026-09-24T12:00:00Z");
    await database.pool.query(`
      TRUNCATE wms.orders,wms.picking_logs,oms.webhook_retry_queue RESTART IDENTITY CASCADE;
      INSERT INTO wms.orders(id,order_number,warehouse_status,order_placed_at) VALUES (1,'#TEST','ready','2026-09-23');
      INSERT INTO wms.order_items(id,order_id,sku,quantity) VALUES (10,1,'BLUE',3),(11,1,'RED',2);
      INSERT INTO wms.outbound_shipments(order_id,status,source,shipstation_order_id) VALUES (1,'queued','order',44);
      INSERT INTO wms.outbound_shipment_items(shipment_id,order_item_id,qty) VALUES (1,10,3),(1,11,2);`);
  });
  const detail = () => service.detail(1, ["orders:hold", "orders:resolve_exception"], "lead");
  const target = async () => ({ commandId: randomUUID(), version: (await detail()).version });
  const line = { actorId: "picker", orderId: 1, itemId: 10 };
  const whole = { ...line, itemId: null };
  const clearJobs = () => database.pool.query("UPDATE oms.webhook_retry_queue SET status='success'");

  it("serializes repeated submissions and records one split, one amendment and one audit event", async () => {
    const command = { ...line, input: { ...(await target()), reason: "missing" as const } };
    const results = await Promise.all([service.change(command), service.change(command)]);
    expect(results.map((r) => r.replayed).sort()).toEqual([false, true]);
    expect((await detail()).holds).toMatchObject([
      { itemId: 10, placedBy: "Picker", owner: "warehouse", sync: "queued" },
    ]);
    expect((await database.pool.query("SELECT id,held FROM wms.outbound_shipments ORDER BY id")).rows).toEqual([
      { id: 1, held: false },
      { id: 2, held: true },
    ]);
    expect((await database.pool.query("SELECT topic,payload FROM oms.webhook_retry_queue")).rows).toEqual([
      { topic: "shipstation_shipment_push", payload: { shipmentId: 1 } },
    ]);
    expect((await database.pool.query("SELECT picker_id,metadata FROM wms.picking_logs")).rows).toMatchObject([
      { picker_id: "picker", metadata: { before: null, affected: [{ id: 10, sku: "BLUE", quantity: 3 }] } },
    ]);
    await expect(service.change({ ...command, itemId: 11 })).rejects.toMatchObject({ code: "HOLD_CONFLICT" });
  });

  it("rejects a stale quantity and rolls the entire split back when a push is pending", async () => {
    const original = await target();
    await database.pool.query("UPDATE wms.order_items SET quantity=5 WHERE id=10");
    await expect(service.change({ ...line, input: { ...original, reason: "damaged" } })).rejects.toMatchObject({
      code: "HOLD_CONFLICT",
    });
    expect((await detail()).items[0].eligible).toBe(false);
    await database.pool.query("UPDATE wms.outbound_shipment_items SET qty=5 WHERE order_item_id=10");
    await database.pool.query(`INSERT INTO oms.webhook_retry_queue(provider,topic,status,payload)
      VALUES ('internal','shipstation_shipment_push','pending','{"shipmentId":1}')`);
    await expect(
      service.change({ ...line, input: { ...(await target()), reason: "damaged" } }),
    ).rejects.toMatchObject({ code: "HOLD_SYNC_PENDING" });
    expect((await detail()).holds).toEqual([]);
    expect((await database.pool.query("SELECT id FROM wms.outbound_shipments")).rows).toEqual([{ id: 1 }]);
    expect((await database.pool.query("SELECT id FROM wms.picking_logs")).rows).toEqual([]);
  });

  it("rejects an amended package even when the customer line quantity stays the same", async () => {
    const original = await target();
    await database.pool.query(
      "UPDATE wms.outbound_shipment_items SET commercial_requested_qty=1 WHERE order_item_id=10",
    );
    await expect(service.change({ ...line, input: { ...original, reason: "missing" } })).rejects.toMatchObject({
      code: "HOLD_CONFLICT",
    });
    expect((await detail()).items[0].eligible).toBe(false);
    expect((await detail()).holds).toEqual([]);
  });

  it("preserves a separate whole-order hold and defers the split push until the last block clears", async () => {
    await service.change({ ...line, input: { ...(await target()), reason: "missing" } });
    await clearJobs();
    await service.change({ ...whole, input: { ...(await target()), reason: "address" } });
    const input = { ...(await target()), action: "release" as const, note: "Issue resolved" };
    await expect(service.change({ ...whole, input })).rejects.toMatchObject({ code: "HOLD_FORBIDDEN" });
    await expect(service.change({ ...whole, actorId: "lead", input })).rejects.toMatchObject({
      code: "HOLD_CONFLICT",
    });
    await clearJobs();
    await service.change({
      ...line,
      actorId: "lead",
      input: { ...(await target()), action: "release", note: "Found stock" },
    });
    expect((await detail()).holds).toMatchObject([{ itemId: null, owner: "service" }]);
    expect(
      (await database.pool.query("SELECT * FROM oms.webhook_retry_queue WHERE status='pending'")).rows,
    ).toEqual([]);
    await service.change({
      ...whole,
      actorId: "lead",
      input: { ...(await target()), action: "release", note: "Address verified" },
    });
    expect((await detail()).wholeHeld).toBe(false);
    expect((await service.page(0, false)).rows).toMatchObject([{ kind: "system", sync: "queued" }]);
    await database.pool.query(
      "UPDATE oms.webhook_retry_queue SET status='dead' WHERE status='pending' AND topic='shipstation_hold_sync'",
    );
    expect((await service.page(0, false)).rows).toMatchObject([{ kind: "system", sync: "failed", overdue: true }]);
    await database.pool.query("UPDATE oms.webhook_retry_queue SET status='pending' WHERE status='dead'");
    expect(
      (await database.pool.query("SELECT payload FROM oms.webhook_retry_queue WHERE status='pending' ORDER BY id"))
        .rows,
    ).toEqual([
      { payload: { wmsOrderId: 1, requestedMode: "release" } },
      { payload: { wmsOrderId: 1 } },
      { payload: { shipmentId: 2 } },
    ]);
  });

  it("escalates without releasing, supports reassignment and extension, and protects administrator decisions", async () => {
    await service.change({ ...whole, input: { ...(await target()), reason: "other", note: "Review packing" } });
    await clearJobs();
    now = new Date("2026-09-24T12:30:00Z");
    expect(await service.page(0, true)).toEqual({ total: 1, overdue: 1, rows: [] });
    const review = { ...whole, actorId: "lead" };
    await service.change({
      ...review,
      input: { ...(await target()), action: "assign", team: "service", note: "Check request" },
    });
    await service.change({
      ...review,
      input: { ...(await target()), action: "extend", reviewAt: "2026-09-25T10:00:00Z", note: "Waiting" },
    });
    expect((await service.page(0, false)).rows).toMatchObject([
      { owner: "service", overdue: false, placedBy: "Picker" },
    ]);
    const input = { ...(await target()), action: "override" as const, note: "Verified manually" };
    await expect(service.change({ ...review, input })).rejects.toMatchObject({ code: "HOLD_FORBIDDEN" });
    await service.change({ ...review, actorId: "admin", input });
    expect((await detail()).wholeHeld).toBe(false);
  });

  it("does not turn a picker with extra grants into a supervisor or silently bypass a shipment review", async () => {
    await database.pool.query("UPDATE wms.outbound_shipments SET requires_review=true");
    expect((await detail()).items.every((i) => !i.eligible)).toBe(true);
    await service.change({ ...whole, input: { ...(await target()), reason: "missing" } });
    await clearJobs();
    const input = { ...(await target()), action: "release" as const, note: "Verified" };
    await database.pool.query("INSERT INTO identity.auth_role_permissions VALUES (6,1,2)");
    try {
      await expect(service.change({ ...whole, input })).rejects.toMatchObject({ code: "HOLD_FORBIDDEN" });
    } finally {
      await database.pool.query("DELETE FROM identity.auth_role_permissions WHERE id=6");
    }
    await service.change({ ...whole, actorId: "lead", input });
    expect((await service.page(0, false)).rows).toMatchObject([
      { kind: "system", reason: "Shipment 1 · Shipping review required" },
    ]);
    expect(
      (await database.pool.query("SELECT id FROM oms.webhook_retry_queue WHERE status='pending'")).rows,
    ).toEqual([]);
  });

  it("surfaces existing unreviewed holds without treating edit or recipe holds as manual", async () => {
    await database.pool
      .query(`UPDATE wms.orders SET on_hold=1,held_at='2026-09-01',order_edit_operation_id='11111111-1111-4111-8111-111111111111';
      UPDATE wms.order_items SET on_hold=true,hold_reason='recipe_build_required:12' WHERE id=11`);
    expect(await service.page(0, false)).toMatchObject({ total: 3, overdue: 1 });
    const release = {
      ...whole,
      actorId: "admin",
      input: { ...(await target()), action: "override" as const, note: "Review" },
    };
    await expect(service.change(release)).rejects.toMatchObject({ code: "HOLD_CONFLICT" });
    await database.pool.query("UPDATE wms.orders SET order_edit_operation_id=NULL");
    await expect(
      service.change({ ...release, itemId: 11, input: { ...release.input, ...(await target()) } }),
    ).rejects.toMatchObject({ code: "HOLD_CONFLICT" });
    expect((await detail()).holds).toMatchObject([
      { kind: "legacy", overdue: true },
      { kind: "system", itemId: 11 },
    ]);
  });
});
