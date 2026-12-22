import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { migration } from "../../../../../test/dropship-stage0/database";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const schema = "capacity_fixture";

describe.skipIf(!url || !disposable)("Dropship store capacity (PostgreSQL)", () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    if (!url || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(url)) {
      throw new Error("A separate disposable database is required.");
    }
    pool = new pg.Pool({ connectionString: url, statement_timeout: 5000 });
    const tables = migration("0086_dropship_v2_foundation.sql",
      "CREATE TABLE IF NOT EXISTS dropship.dropship_store_connections",
      "CREATE TABLE IF NOT EXISTS dropship.dropship_store_setup_checks");
    const capacity = migration("900000095000022490002_dropship_store_capacity.sql");
    // Exercise the real connection DDL and migration without modifying any shared fixture.
    await pool.query(`
      BEGIN;
      CREATE SCHEMA capacity_fixture;
      CREATE TABLE capacity_fixture.dropship_vendors (
        id integer PRIMARY KEY, included_store_connections integer NOT NULL DEFAULT 1
      );
      ${tables.replaceAll("dropship.", schema + ".")}
      INSERT INTO capacity_fixture.dropship_vendors(id) VALUES (1), (2), (3), (4);
      INSERT INTO capacity_fixture.dropship_store_connections(vendor_id, platform, status)
        VALUES (1, 'ebay', 'connected'), (2, 'ebay', 'connected');
      ${capacity.replaceAll("dropship.", schema + ".")}
      COMMIT;
    `);
  });
  afterAll(async () => { await pool?.end(); });

  const insert = `INSERT INTO capacity_fixture.dropship_store_connections(vendor_id, platform, status)
    VALUES ($1, $2, $3)`;
  const exceeded = { code: "23514", constraint: "dropship_store_capacity_chk" };

  it("raises the standard allowance once, audits it and protects the two-store transition", async () => {
    const upgrade = migration("900000096000022510001_dropship_two_store_testing.sql")
      .replaceAll("dropship.", schema + ".");
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query(`
        ALTER TABLE capacity_fixture.dropship_vendors ADD COLUMN updated_at timestamptz;
        CREATE TABLE capacity_fixture.dropship_audit_events (
          vendor_id integer, entity_type text, entity_id text, event_type text, actor_type text,
          actor_id text, severity text, payload jsonb, created_at timestamptz NOT NULL
        );
        INSERT INTO capacity_fixture.dropship_vendors (id, included_store_connections)
          VALUES (10, 1), (11, 3);
      `);
      await db.query(insert, [10, "ebay", "connected"]);
      await db.query(upgrade);
      await db.query(upgrade);
      await db.query("INSERT INTO capacity_fixture.dropship_vendors (id) VALUES (12)");
      const limits = await db.query(`SELECT id, included_store_connections AS slots
        FROM capacity_fixture.dropship_vendors WHERE id >= 10 ORDER BY id`);
      expect(limits.rows).toEqual([{ id: 10, slots: 2 }, { id: 11, slots: 3 }, { id: 12, slots: 2 }]);
      const audit = await db.query(`SELECT vendor_id, event_type, payload
        FROM capacity_fixture.dropship_audit_events WHERE vendor_id >= 10`);
      expect(audit.rows).toEqual([{
        vendor_id: 10, event_type: "vendor_store_allowance_changed",
        payload: { reason: "two_store_testing", before: { includedStoreConnections: 1 }, after: { includedStoreConnections: 2 } },
      }]);
      await db.query(insert, [10, "shopify", "connected"]);
      await db.query(insert, [12, "shopify", "connected"]);
      await db.query(insert, [12, "ebay", "connected"]);
      await expect(db.query("UPDATE capacity_fixture.dropship_vendors SET included_store_connections=1 WHERE id=10"))
        .rejects.toMatchObject(exceeded);
    } finally {
      try { await db.query("ROLLBACK"); } finally { db.release(); }
    }
  });

  it("preserves the default and checks restoration as well as new stores", async () => {
    await expect(pool.query(insert, [1, "shopify", "connected"])).rejects.toMatchObject(exceeded);
    await pool.query(insert, [1, "shopify", "disconnected"]);
    const change = `UPDATE capacity_fixture.dropship_store_connections
      SET status = $1 WHERE vendor_id = 1 AND platform = $2`;
    for (const status of ["paused", "refresh_failed", "needs_reauth", "grace_period"]) {
      await pool.query(change, [status, "ebay"]);
      await expect(pool.query(change, ["connected", "shopify"])).rejects.toMatchObject(exceeded);
    }
    await pool.query(change, ["disconnected", "ebay"]);
    expect((await pool.query(change, ["connected", "shopify"])).rowCount).toBe(1);
  });

  it("permits distinct platforms only and rejects reductions below current occupancy", async () => {
    const resize = "UPDATE capacity_fixture.dropship_vendors SET included_store_connections = $1 WHERE id = 2";
    await pool.query(resize, [2]);
    await expect(pool.query(insert, [2, "ebay", "paused"])).rejects.toMatchObject({ code: "23505" });
    await pool.query(insert, [2, "shopify", "connected"]);
    await expect(pool.query(resize, [1])).rejects.toMatchObject(exceeded);
    await expect(pool.query(insert, [2, "tiktok", "connected"])).rejects.toMatchObject(exceeded);
  });

  it.each([[3, "READ COMMITTED", "23514"], [4, "REPEATABLE READ", "40001"]] as const)(
    "serializes simultaneous grants for vendor %i under %s", async (id, isolation, code) => {
      const stale = await pool.connect();
      try {
        await stale.query("BEGIN ISOLATION LEVEL " + isolation);
        await stale.query("SELECT id FROM capacity_fixture.dropship_vendors WHERE id = $1", [id]);
        await pool.query(insert, [id, "ebay", "connected"]);
        await expect(stale.query(insert, [id, "shopify", "connected"])).rejects.toMatchObject({ code });
      } finally {
        await stale.query("ROLLBACK");
        stale.release();
      }
    },
  );
});
