import assert from "node:assert/strict";
import test from "node:test";
import { withHostDatabases } from "../../scripts/dropship-stage0/postgres.mjs";

// Use the JS driver with explicit connection settings, never libpq service files.
if (process.env.NODE_PG_FORCE_NATIVE) throw new Error("Stage 0 requires the JavaScript PostgreSQL driver");
const { Client, DatabaseError } = await import("pg");
const applications = ["echelon", "club", "archon"];
const insufficientPrivilege = "42501";

// Compare the server's SQLSTATE. Bad credentials, missing databases and dropped
// connections must fail the rehearsal without printing diagnostics or secrets.
async function requireDenial(operation) {
  try {
    await operation();
  } catch (error) {
    assert.ok(error instanceof DatabaseError, "Expected a PostgreSQL server refusal");
    assert.equal(error.code, insufficientPrivilege);
    return;
  }
  assert.fail("PostgreSQL unexpectedly granted access");
}

test("G02 isolates disposable application logins and the Echelon monitor", async t => {
  await withHostDatabases(async connectionFor => {
    assert.throws(() => connectionFor("stage0_owner", "echelon"), /Unknown Stage 0/);
    assert.throws(() => connectionFor("club", "postgresql://invalid.example/club"), /Unknown Stage 0/);

    async function session(user, database, check) {
      const client = new Client(connectionFor(user, database));
      try {
        await check(client);
      } catch (error) {
        if (error instanceof assert.AssertionError) throw error;
        throw new Error(`Stage 0 PostgreSQL check failed for ${user} on ${database}`);
      } finally {
        await client.end();
      }
    }

    for (const app of applications) {
      await t.test(`${app} writes and reads only its own synthetic fixture`, async () => {
        await session(app, app, async client => {
          await client.connect();
          await client.query("INSERT INTO public.fixture VALUES ($1, false)", [app]);
          await client.query("UPDATE public.fixture SET healthy = true WHERE marker = $1", [app]);
          const { rows } = await client.query("SELECT current_user, current_database(), marker, healthy FROM public.fixture");
          assert.deepEqual(rows, [{ current_user: app, current_database: app, marker: app, healthy: true }]);
        });
      });
    }

    for (const role of [...applications, "monitor"]) {
      const allowed = role === "monitor" ? "echelon" : role;
      for (const database of [...applications, "postgres", "template1"]) {
        if (database === allowed) continue;
        await t.test(`${role} cannot connect to ${database}`, () =>
          session(role, database, client => requireDenial(() => client.connect())));
      }
    }

    await t.test("monitor can read the probe alone even if it overrides read-only defaults", async () => {
      await session("monitor", "echelon", async client => {
        await client.connect();
        const { rows } = await client.query(`
          SELECT current_database(), current_user, current_setting('transaction_read_only') AS read_only
          FROM pg_roles WHERE rolname = current_user AND NOT (
            rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
          )`);
        assert.deepEqual(rows, [{ current_database: "echelon", current_user: "monitor", read_only: "on" }]);
        assert.deepEqual((await client.query("SELECT * FROM public.probe")).rows, [{ healthy: true }]);
        await client.query("SET default_transaction_read_only = off");
        for (const sql of [
          "SELECT * FROM public.fixture",
          "UPDATE public.fixture SET healthy = false",
          "UPDATE public.probe SET healthy = false",
          "CREATE TABLE public.unexpected (id integer)",
          "CREATE TEMP TABLE unexpected (id integer)",
          "SET ROLE echelon",
        ]) {
          await requireDenial(() => client.query(sql));
        }
      });
    });
  });
});
