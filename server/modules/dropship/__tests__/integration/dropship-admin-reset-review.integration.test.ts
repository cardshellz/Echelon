import { createHash } from "node:crypto";
import { once } from "node:events";
import bcrypt from "bcrypt";
import express from "express";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { DropshipAdminVendorLifecycleService } from "../../application/dropship-admin-vendor-lifecycle-service";
import { PgDropshipAdminVendorLifecycleRepository } from "../../infrastructure/dropship-admin-vendor-lifecycle.repository";
import { registerDropshipAdminVendorLifecycleRoutes } from "../../interfaces/http/dropship-admin-vendor-lifecycle.routes";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));

vi.mock("../../../identity", () => ({
  hasPermission: async (id: string, resource: string, action: string) =>
    id === "fixture-staff" && resource === "dropship" && ["manage_operations", "manage_finance"].includes(action),
}));

const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";

// Use the same names as production to exercise the unmodified query. All fixtures
// are transaction-local, and CREATE SCHEMA refuses to reuse existing data.
async function withReviewFixture(
  check: (client: pg.PoolClient, service: DropshipAdminVendorLifecycleService) => Promise<void>,
): Promise<void> {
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
    const refundStripePaymentIntent = vi.fn(async () => { throw new Error("No transfers allowed."); });
    const service = new DropshipAdminVendorLifecycleService({
      repository: new PgDropshipAdminVendorLifecycleRepository(client as unknown as pg.Pool, {
        refundStripePaymentIntent,
      }),
      clock: { now: () => new Date("2026-12-17T12:00:00Z") },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    await check(client, service);
    expect(refundStripePaymentIntent).not.toHaveBeenCalled();
  } finally {
    try {
      await client.query("ROLLBACK");
    } finally {
      client.release();
      await pool.end();
    }
  }
}

const isolated = it.runIf(url && disposable);

isolated("reports only the selected partner's local reset risks on PostgreSQL", async () => {
  await withReviewFixture(async (client, service) => {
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
  });
});

// Capture complete synthetic rows, including the other vendor and the pending OMS order.
// Comparing counts alone would not detect a state change or a balance transfer.
async function protectedRows(client: pg.PoolClient) {
  const result = await client.query(`
    SELECT
      (SELECT jsonb_agg(v ORDER BY v.id) FROM dropship.dropship_vendors v) AS vendors,
      (SELECT jsonb_agg(c ORDER BY c.idempotency_key) FROM dropship.dropship_admin_config_commands c) AS commands,
      (SELECT jsonb_agg(s ORDER BY s.vendor_id) FROM dropship.dropship_store_connections s) AS stores,
      (SELECT jsonb_agg(l ORDER BY l.vendor_id, l.status) FROM dropship.dropship_vendor_listings l) AS listings,
      (SELECT jsonb_agg(e ORDER BY e.vendor_id) FROM dropship.dropship_listing_end_requests e) AS withdrawals,
      (SELECT jsonb_agg(i ORDER BY i.vendor_id, i.oms_order_id) FROM dropship.dropship_order_intake i) AS intakes,
      (SELECT jsonb_agg(o ORDER BY o.id) FROM oms.oms_orders o) AS orders,
      (SELECT jsonb_agg(r ORDER BY r.vendor_id, r.status) FROM dropship.dropship_rmas r) AS returns,
      (SELECT jsonb_agg(w ORDER BY w.vendor_id) FROM dropship.dropship_wallet_accounts w) AS wallets
  `);
  return result.rows[0];
}

isolated("refuses authenticated HTTP wipes after real password verification without touching either partner", async () => {
  await withReviewFixture(async (client, service) => {
    // Match the old PartnerLifecycleOpsTab request and the repository's historical hash order.
    const legacy = {
      confirmation: "RESET", cancelOpenTestOrdersAndRmas: true, wipeTestWalletBalance: true,
      reason: "Synthetic lifecycle replay",
    };
    const interruptedKey = "fixture-interrupted";
    const hash = createHash("sha256").update(JSON.stringify({ action: "reset_test", vendorId: 1, ...legacy })).digest("hex");
    await client.query(`
      INSERT INTO dropship.dropship_admin_config_commands
        (command_type, entity_type, entity_id, request_hash, completed_at, idempotency_key)
      VALUES ('vendor_lifecycle_reset_test', 'dropship_vendor', '1', $1, NULL, $2)
    `, [hash, interruptedKey]);
    const before = await protectedRows(client);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { session: { user: { id: "fixture-staff" } } });
      next();
    });
    // Public deterministic fixture only. Use the middleware's actual bcrypt comparison.
    const password = "synthetic-step-up";
    const passwordHash = await bcrypt.hash(password, "$2b$04$abcdefghijklmnopqrstuu");
    const loadStaff = vi.fn(async (id: string) => id === "fixture-staff"
      ? { id, active: 1, password: passwordHash, mustChangePassword: false }
      : null);
    registerDropshipAdminVendorLifecycleRoutes(app, service, {
      loadActiveUserFn: loadStaff,
      nowMs: () => Date.parse("2026-12-17T12:00:00Z"),
    });

    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a disposable HTTP listener.");
      const endpoint = `http://127.0.0.1:${address.port}/api/dropship/admin/vendors/1/reset-test`;
      const preview = await fetch(endpoint + "-preview");
      expect(preview.status).toBe(200);
      expect(preview.headers.get("cache-control")).toBe("no-store");
      expect(await preview.json()).toMatchObject({ vendorId: 1, canReset: false });

      const post = (body: object, headers: Record<string, string>) => fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
      });
      const query = vi.spyOn(client, "query");
      try {
        const denied = await post({ ...legacy, idempotencyKey: "fixture-rejected" }, {
          "X-Dropship-Admin-Password": "wrong-fixture-password",
        });
        expect(denied.status).toBe(403);
        expect(await denied.json()).toMatchObject({ error: { code: "DROPSHIP_FINANCE_STEP_UP_INVALID" } });
        expect(query).not.toHaveBeenCalled();

        const approved = { "X-Dropship-Admin-Password": password };
        const legacyKey = "fixture-legacy";
        const legacyPost = () => post({ ...legacy, idempotencyKey: legacyKey }, approved);
        const headerKey = "fixture-header";
        const responses = [
          await legacyPost(),
          await legacyPost(),
          await post({ confirmation: "RESET", reason: legacy.reason }, { ...approved, "Idempotency-Key": headerKey }),
          await post({ ...legacy, idempotencyKey: interruptedKey }, approved),
        ];
        for (const [index, response] of responses.entries()) {
          expect(response.status).toBe(409);
          expect(await response.json()).toMatchObject({
            error: {
              code: "DROPSHIP_VENDOR_TEST_RESET_DISABLED",
              context: { vendorId: 1, retryable: false, incompleteCommand: index === responses.length - 1 },
            },
          });
        }
        expect(loadStaff).toHaveBeenCalledTimes(1 + responses.length);
        // A rolled-back write or a premature OMS lookup also fails this assertion.
        const lookup = expect.stringMatching(/^SELECT\s+command_type, entity_type, entity_id, request_hash, completed_at\s+FROM dropship\.dropship_admin_config_commands WHERE idempotency_key = \$1$/);
        expect(query.mock.calls).toEqual([legacyKey, legacyKey, headerKey, interruptedKey].map(key => [lookup, [key]]));
      } finally {
        query.mockRestore();
      }
      expect(await protectedRows(client)).toEqual(before);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
