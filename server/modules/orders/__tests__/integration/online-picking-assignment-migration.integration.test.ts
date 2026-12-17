import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { activeMigrationFiles, ONLINE_PICKER_ASSIGNMENT, RETIRED_PICKER_ASSIGNMENT } from "../../../../../scripts/migrations/active-migrations.mjs";
import { createInventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";

const databaseUrl = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const describeDatabase = databaseUrl && disposable ? describe.sequential : describe.skip;
const original = readFileSync("migrations/" + RETIRED_PICKER_ASSIGNMENT, "utf8");
const successor = readFileSync("migrations/" + ONLINE_PICKER_ASSIGNMENT, "utf8");
const schema = `
  CREATE SCHEMA wms;
  CREATE TABLE wms.orders (id integer PRIMARY KEY, assigned_picker_id text, started_at timestamptz,
    warehouse_id integer NOT NULL, picked_count integer NOT NULL DEFAULT 0);
  CREATE TABLE wms.picking_commands (command_key text PRIMARY KEY);
  INSERT INTO wms.orders (id, assigned_picker_id, started_at, warehouse_id) VALUES (1,'picker','2026-01-01',1);
`;

it("executes the successor but does not record the old migration on a fresh database", () => {
  const active = activeMigrationFiles("migrations");
  expect(active).not.toContain(RETIRED_PICKER_ASSIGNMENT);
  expect(active).toContain(ONLINE_PICKER_ASSIGNMENT);
});

describeDatabase("online picker assignment migration on disposable PostgreSQL", () => {
  it("installs while the exact orders reader that blocks the old migration remains open", async () => {
    const db = await createInventoryCutoverTestDatabase(databaseUrl, disposable, schema);
    const reader = await db.pool.connect();
    const migration = await db.pool.connect();
    try {
      await reader.query("BEGIN READ ONLY; SELECT count(*) FROM wms.orders");
      await migration.query("BEGIN; SET LOCAL lock_timeout='150ms'");
      await expect(migration.query(original)).rejects.toMatchObject({ code: "55P03" });
      await migration.query("ROLLBACK");
      await migration.query("BEGIN");
      await migration.query(successor);
      await migration.query("COMMIT");
      expect((await reader.query("SELECT count(*)::int AS n FROM wms.orders")).rows[0]).toEqual({ n: 1 });
      expect((await migration.query("SELECT wms.current_order_picking_assignment_revision(1) AS rev")).rows[0]).toEqual({ rev: "0" });
    } finally {
      await reader.query("ROLLBACK");
      await migration.query("ROLLBACK");
      reader.release();
      migration.release();
      await db.close();
    }
  });

  it("rotates the revision for a narrowly granted order writer without side-table grants", async () => {
    const db = await createInventoryCutoverTestDatabase(databaseUrl, disposable, schema + successor);
    const client = await db.pool.connect();
    const role = "online_picker_fixture_writer_" + process.pid;
    try {
      await client.query(`BEGIN; CREATE ROLE ${role}; GRANT USAGE ON SCHEMA wms TO ${role};
        GRANT SELECT (id), UPDATE (assigned_picker_id) ON wms.orders TO ${role}; SET LOCAL ROLE ${role};`);
      expect((await client.query("SELECT has_table_privilege('wms.order_picking_assignment_revisions','INSERT') AS allowed")).rows[0].allowed).toBe(false);
      await client.query("UPDATE wms.orders SET assigned_picker_id=NULL WHERE id=1");
      await client.query("RESET ROLE");
      expect((await client.query("SELECT wms.current_order_picking_assignment_revision(1) AS rev")).rows[0].rev).toBe("1");
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await db.close();
    }
  });

  it("preserves nonzero generations in a database that genuinely applied the prior migration", async () => {
    const db = await createInventoryCutoverTestDatabase(databaseUrl, disposable, schema + original);
    try {
      await db.pool.query("UPDATE wms.orders SET assigned_picker_id=NULL WHERE id=1");
      await db.pool.query("UPDATE wms.orders SET assigned_picker_id='picker' WHERE id=1");
      await db.pool.query(successor);
      const read = async () => (await db.pool.query("SELECT wms.current_order_picking_assignment_revision(1) AS rev")).rows[0].rev;
      expect(await read()).toBe("2");
      await db.pool.query("UPDATE wms.orders SET warehouse_id=2 WHERE id=1");
      expect(await read()).toBe("3");
      expect((await db.pool.query("SELECT count(*)::int AS n FROM wms.order_picking_assignment_revisions")).rows[0].n).toBe(0);
    } finally {
      await db.close();
    }
  });
});
