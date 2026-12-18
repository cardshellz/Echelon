import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { observeDropship } from "../../server/modules/dropship/application/dropship-monitor";
import { PgDropshipMonitorReader } from "../../server/modules/dropship/infrastructure/dropship-monitor.repository";

const guarded = "stage0Guard" in globalThis;
const url = process.env.ECHELON_TEST_DATABASE_URL;
const now = new Date("2026-12-01T12:00:00Z");
const minute = 60_000;

// Run only in the guarded Stage 0 harness. All fixture tables are temporary and session-local.
describe.skipIf(!guarded).sequential("dropship monitor aggregates (PostgreSQL)", () => {
  let pool: pg.Pool;
  let reader: PgDropshipMonitorReader;

  beforeAll(async () => {
    if (!url || process.env.ECHELON_TEST_DATABASE_DISPOSABLE !== "true" ||
        !/^postgresql:\/\/stage0:[a-f0-9]{64}@127\.0\.0\.1:\d+\/stage0$/.test(url) ||
        process.env.DATABASE_URL || process.env.EXTERNAL_DATABASE_URL) {
      throw new Error("Requires the isolated Stage 0 runner.");
    }
    pool = new pg.Pool({ connectionString: url, max: 1, statement_timeout: 2_000, connectionTimeoutMillis: 2_000 });
    const identity = await pool.query("SELECT current_database() AS db, inet_server_addr()::text AS address");
    expect(identity.rows).toEqual([{ db: "stage0", address: "127.0.0.1/32" }]);
    await pool.query(`
      CREATE TEMP TABLE dropship_store_connections (
        platform text, status text, setup_status text, access_token_ref text, refresh_token_ref text, last_order_sync_at timestamptz
      );
      CREATE TEMP TABLE dropship_order_intake (
        id integer PRIMARY KEY, vendor_id integer, status text, received_at timestamptz, updated_at timestamptz,
        next_processing_attempt_at timestamptz, payment_hold_expires_at timestamptz, marketplace_cancelled_at timestamptz
      );
      CREATE TEMP TABLE dropship_order_acceptance_stages (intake_id integer, state text);
      CREATE TEMP TABLE dropship_wallet_accounts (vendor_id integer, updated_at timestamptz);
    `);
    // Only redirect the schema qualifier. Run the real transaction and bound statement on this session.
    const isolated = {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: (sql: string, values?: unknown[]) => client.query(sql.replaceAll("dropship.", "pg_temp."), values),
          release: (destroy: boolean) => client.release(destroy),
        };
      },
    } as unknown as pg.Pool;
    reader = new PgDropshipMonitorReader(isolated, 30);
  });

  afterAll(async () => { await pool?.end(); });

  it("reports only pollable eBay stores and distinguishes unpolled from stale", async () => {
    await pool.query(`
      INSERT INTO pg_temp.dropship_store_connections VALUES
        ('ebay','connected','ready','a','r',NULL),
        ('ebay','connected','ready','a','r',$1::timestamptz - INTERVAL '7 minutes'),
        ('ebay','connected','ready','a','r',$1::timestamptz - INTERVAL '12 minutes'),
        ('ebay','connected','pending','a','r',NULL),
        ('shopify','connected','ready','a','r',NULL),
        ('ebay','disconnected','ready','a','r',NULL),
        ('ebay','connected','ready',NULL,'r',NULL),
        ('ebay','connected','ready','a',NULL,NULL)
    `, [now]);
    expect(await observeDropship(reader, () => now)).toEqual({
      version: 1, observedAtMs: now.getTime(), oldestDueOrderAgeMs: null,
      oldestPollAgeMs: 12 * minute, unpolledStores: 1, uncertainPayments: null,
    });
  });

  it.each([
    // status, last update age, retry age, expiry age, cancellation age, wallet age, blocked stage, expected due age
    ["received", 3, null, null, null, null, false, 60],
    ["retrying", 30, 7, null, null, null, false, 7],
    ["retrying", 30, -1, null, null, null, false, null],
    ["retrying", 30, null, null, null, null, false, 60],
    ["processing", 29, null, null, null, null, false, null],
    ["processing", 30, null, null, null, null, false, 0],
    ["processing", 35, null, null, null, null, false, 5],
    ["payment_hold", 25, null, -1, null, 26, false, null],
    ["payment_hold", 25, null, -1, null, 2, false, 2],
    ["payment_hold", 25, null, 5, null, null, true, null],
    ["payment_hold", 25, null, 5, null, null, false, 5],
    ["payment_hold", 25, null, -1, 3, null, false, 3],
    ["payment_hold", 25, -1, -1, 3, null, false, null],
    ["payment_hold", 25, 1, -1, 3, 4, false, 4],
    ["accepted", 50, null, null, null, null, false, null],
    ["failed", 50, null, null, null, null, false, null],
  ] as const)("computes due age for %s case %#", async (status, updated, retry, expires, cancelled, wallet, blocked, age) => {
    const ago = (minutes: number | null): Date | null => minutes === null ? null : new Date(now.getTime() - minutes * minute);
    await pool.query("TRUNCATE pg_temp.dropship_order_intake, pg_temp.dropship_order_acceptance_stages, pg_temp.dropship_wallet_accounts");
    await pool.query("INSERT INTO pg_temp.dropship_order_intake VALUES (1, 2, $1, $2, $3, $4, $5, $6)",
      [status, ago(60), ago(updated), ago(retry), ago(expires), ago(cancelled)]);
    if (wallet !== null) await pool.query("INSERT INTO pg_temp.dropship_wallet_accounts VALUES (2, $1)", [ago(wallet)]);
    if (blocked) await pool.query("INSERT INTO pg_temp.dropship_order_acceptance_stages VALUES (1, 'inventory_claimed')");
    const observation = await observeDropship(reader, () => now);
    expect(observation.oldestDueOrderAgeMs).toBe(age === null ? null : age * minute);
  });
});
