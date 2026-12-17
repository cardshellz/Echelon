import pg from "pg";
import { expect, it, vi } from "vitest";
import { DropshipAdminVendorLifecycleService } from "../../application/dropship-admin-vendor-lifecycle-service";
import { PgDropshipAdminVendorLifecycleRepository } from "../../infrastructure/dropship-admin-vendor-lifecycle.repository";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));

const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";

// Use the same names as production to exercise the unmodified query. All fixtures
// are transaction-local, and CREATE SCHEMA refuses to reuse existing data.
it.runIf(url && disposable)("reports only the selected partner's local reset risks on PostgreSQL", async () => {
  if (!url || !disposable || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(url)) {
    throw new Error("Requires a distinct disposable PostgreSQL cluster.");
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "postgresql:" || parsed.hostname !== "127.0.0.1" || !parsed.port
    || parsed.search || parsed.hash) {
    throw new Error("Run with a disposable loopback PostgreSQL database.");
  }
  const pool = new pg.Pool({ connectionString: url, ssl: false, max: 1, connectionTimeoutMillis: 3_000 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      CREATE SCHEMA dropship;
      CREATE SCHEMA oms;
      CREATE SCHEMA wms;
      CREATE TABLE dropship.dropship_vendors (
        id integer PRIMARY KEY, member_id text, business_name text, contact_name text, email text,
        status text DEFAULT 'active', standing_reason text, paused_at timestamptz, entitlement_status text,
        listing_hold_state text, metadata jsonb, created_at timestamptz, updated_at timestamptz
      );
      CREATE TABLE dropship.dropship_store_connections (vendor_id integer, status text);
      CREATE TABLE dropship.dropship_vendor_listings (vendor_id integer, status text);
      CREATE TABLE dropship.dropship_listing_end_requests (vendor_id integer, state text);
      CREATE TABLE dropship.dropship_vendor_selected_variants (vendor_id integer);
      CREATE TABLE dropship.dropship_order_intake (
        vendor_id integer, status text, cancellation_status text, oms_order_id bigint
      );
      CREATE TABLE dropship.dropship_unmatched_marketplace_orders (vendor_id integer, status text);
      CREATE TABLE dropship.dropship_rmas (vendor_id integer, status text);
      CREATE TABLE dropship.dropship_wallet_accounts (
        vendor_id integer, available_balance_cents bigint, pending_balance_cents bigint, rewards_balance_cents bigint
      );
      CREATE TABLE dropship.dropship_auto_reload_settings (vendor_id integer, enabled boolean);
      CREATE TABLE dropship.dropship_admin_config_commands (
        command_type text, entity_type text, entity_id text, request_hash text, completed_at timestamptz,
        idempotency_key text PRIMARY KEY
      );
      CREATE TABLE oms.oms_orders (id bigint, status text, shipped_at timestamptz, updated_at timestamptz);
      CREATE TABLE wms.orders (id integer, source text, oms_fulfillment_order_id text);
      CREATE TABLE wms.outbound_shipments (order_id integer, status text, shipped_at timestamptz);
      INSERT INTO dropship.dropship_vendors (id, member_id, metadata)
        VALUES (1, 'fixture-1', '{"isQaTestAccount":true}'), (2, 'fixture-2', '{}');
      INSERT INTO dropship.dropship_store_connections VALUES (1, 'connected'), (2, 'connected');
      INSERT INTO dropship.dropship_vendor_listings VALUES (1, 'active'), (1, 'ended'), (2, 'active');
      INSERT INTO dropship.dropship_listing_end_requests VALUES (1, 'failed'), (2, 'pending');
      INSERT INTO dropship.dropship_unmatched_marketplace_orders VALUES (1, 'open'), (1, 'relinked'), (2, 'open');
      INSERT INTO dropship.dropship_rmas VALUES
        (1, 'received'), (1, 'closed'), (2, 'requested'), (1, 'disputed'), (1, 'no_inspection_review'),
        (1, 'approved'), (1, 'rejected'), (1, 'credited');
      INSERT INTO dropship.dropship_wallet_accounts VALUES (1, 12000, 200, 500);
      INSERT INTO oms.oms_orders (id, status) VALUES (10, 'cancelled'), (11, 'cancelled'), (12, 'pending');
      INSERT INTO dropship.dropship_order_intake VALUES
        (1, 'accepted', NULL, 10), (1, 'accepted', 'marketplace_cancel_stopped', 11),
        (1, 'accepted', NULL, 12), (2, 'received', NULL, NULL);
    `);
    const service = new DropshipAdminVendorLifecycleService({
      repository: new PgDropshipAdminVendorLifecycleRepository(client as unknown as pg.Pool, {
        refundStripePaymentIntent: async () => { throw new Error("No transfers allowed."); },
      }),
      clock: { now: () => new Date("2026-12-17T12:00:00Z") },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    const before = await service.previewTestReset({ vendorId: 1 });
    expect(before.canReset).toBe(false);
    expect(before.blockers.map(({ code, count }) => [code, count])).toEqual([
      ["RESET_DISABLED", undefined], ["STORES", 1], ["LISTINGS", 2], ["PENDING_ENDS", 1],
      ["ORDERS", 1], ["UNSETTLED_STOPS", 1], ["UNMATCHED_LINES", 1], ["RETURNS", 6], ["WALLET", undefined],
    ]);
    await expect(service.resetTestVendor({
      vendorId: 1, confirmation: "RESET", cancelOpenTestOrdersAndRmas: true, wipeTestWalletBalance: true,
      idempotencyKey: "qa-review-test", reason: "Legacy request", actor: { actorType: "admin", actorId: "fixture" },
    })).rejects.toMatchObject({ code: "DROPSHIP_VENDOR_TEST_RESET_DISABLED" });
    expect(await service.previewTestReset({ vendorId: 1 })).toEqual(before);
    expect((await client.query("SELECT * FROM dropship.dropship_admin_config_commands")).rowCount).toBe(0);
  } finally {
    try {
      await client.query("ROLLBACK");
    } finally {
      client.release();
      await pool.end();
    }
  }
});
