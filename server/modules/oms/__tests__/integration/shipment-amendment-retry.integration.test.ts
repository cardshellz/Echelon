import { readFile } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInventoryCutoverTestDatabase, type InventoryCutoverTestDatabase,
} from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import {
  enqueueShippingEngineShipmentAmendRetry as enqueueAppend,
  enqueueShippingEngineShipmentQuantityAmendRetry as enqueueQuantity,
  SHIPPING_ENGINE_SHIPMENT_QUANTITY_AMEND_TOPIC as quantityTopic,
} from "../../application/webhook-retry.worker";

// Every query in this suite is executed on the isolated database below.
vi.mock("../../../../db", () => ({ db: {}, pool: {} }));

const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const fixture = `
  CREATE SCHEMA oms;
  CREATE TABLE oms.webhook_retry_queue (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider varchar(50) NOT NULL, topic varchar(100) NOT NULL, payload jsonb NOT NULL,
    attempts integer NOT NULL DEFAULT 0, status varchar(20) NOT NULL DEFAULT 'pending',
    last_error text, next_retry_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
    source_inbox_id integer, retry_key varchar(1000)
  );
`;

(url && disposable ? describe : describe.skip).sequential("shipment amendment retry ownership in PostgreSQL", () => {
  let database: InventoryCutoverTestDatabase;
  let migration: string;

  beforeAll(async () => {
    database = await createInventoryCutoverTestDatabase(url, disposable, fixture);
    migration = await readFile(new URL(
      "../../../../../migrations/900000096000022560001_shipment_amendment_retry_scope.sql", import.meta.url,
    ), "utf8");
  });
  afterAll(async () => { await database?.close(); });
  beforeEach(async () => {
    // Recreate the actual pre-upgrade guard to prove the migration replaces
    // it and preserves outstanding commands during a rolling deployment.
    await database.pool.query(`
      TRUNCATE oms.webhook_retry_queue RESTART IDENTITY;
      DROP INDEX IF EXISTS oms.uq_webhook_retry_pending_quantity_amend;
      DROP INDEX IF EXISTS oms.uq_webhook_retry_pending_append_amend;
    `);
    await database.pool.query(await readFile(new URL(
      "../../../../../migrations/0572_webhook_retry_queue_pending_dedup.sql", import.meta.url,
    ), "utf8"));
  });

  it("preserves outstanding work and commits three distinct quantity changes plus separate normalized append batches", async () => {
    const insert = `INSERT INTO oms.webhook_retry_queue(provider, topic, payload, attempts, last_error)
      VALUES ('internal',$1,$2,3,'pre-upgrade')`;
    const line = (id: number) => ({ shipmentId: 55, shipmentItemId: id, amendmentKey: `55:${id}` });
    await database.pool.query(insert, [quantityTopic, line(10)]);
    await expect(database.pool.query(insert, [quantityTopic, line(20)])).rejects.toMatchObject({
      code: "23505", constraint: "uq_webhook_retry_queue_pending_dedup",
    });
    await database.pool.query(migration);
    await drizzle(database.pool).transaction(async tx => {
      for (const item of [10, 20, 30, 40, 20]) await enqueueQuantity(tx, 55, item, "edit");
      await enqueueAppend(tx, 55, [51, 50, 51]);
      await enqueueAppend(tx, 55, [50, 51]);
      await enqueueAppend(tx, 55, [60]);
    });
    const { rows } = await database.pool.query(`
      SELECT topic, payload->>'amendmentKey' AS key, attempts, last_error
      FROM oms.webhook_retry_queue WHERE status = 'pending' ORDER BY id
    `);
    expect(rows).toEqual([
      { topic: quantityTopic, key: "55:10", attempts: 3, last_error: "pre-upgrade" },
      ...[20, 30, 40].map(id => ({ topic: quantityTopic, key: `55:${id}`, attempts: 0, last_error: "edit" })),
      ...["55:50,51", "55:60"].map(key => ({ topic: "shipping_engine_shipment_amend", key, attempts: 0, last_error: null })),
    ]);
  });

  it("retains ordinary shipment uniqueness and permits fresh work only after the earlier command is terminal", async () => {
    await database.pool.query(migration);
    const db = drizzle(database.pool);
    const push = `INSERT INTO oms.webhook_retry_queue(provider, topic, payload)
      VALUES ('internal','shipstation_shipment_push','{"shipmentId":55}')`;
    await database.pool.query(push);
    await expect(database.pool.query(push)).rejects.toMatchObject({
      code: "23505", constraint: "uq_webhook_retry_queue_pending_dedup",
    });
    await enqueueQuantity(db, 55, 10);
    await enqueueQuantity(db, 56, 10);
    await enqueueAppend(db, 55, [10]);
    await database.pool.query("UPDATE oms.webhook_retry_queue SET status='success' WHERE topic=$1", [quantityTopic]);
    await database.pool.query("UPDATE oms.webhook_retry_queue SET status='dead' WHERE topic='shipping_engine_shipment_amend'");
    await enqueueQuantity(db, 55, 10);
    await enqueueAppend(db, 55, [10]);
    const { rows } = await database.pool.query("SELECT status FROM oms.webhook_retry_queue ORDER BY id");
    expect(rows.map(row => row.status)).toEqual(["pending", "success", "success", "dead", "pending", "pending"]);
  });

  it("keeps the losing transaction usable when two writers enqueue the same pending line", async () => {
    await database.pool.query(migration);
    const owner = await database.pool.connect();
    try {
      await owner.query("BEGIN");
      const pid = (await owner.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await enqueueQuantity(drizzle(owner), 55, 10, "first writer");
      const competitor = drizzle(database.pool).transaction(async tx => {
        await enqueueQuantity(tx, 55, 10, "duplicate");
        await enqueueQuantity(tx, 55, 20, "second writer");
        return (await tx.execute(sql`SELECT count(*)::int AS count FROM oms.webhook_retry_queue`)).rows;
      });
      const result = expect(competitor).resolves.toEqual([{ count: 2 }]);
      await vi.waitFor(async () => {
        const blocked = await database.pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [pid],
        );
        expect(blocked.rowCount).toBeGreaterThan(0);
      }, { timeout: 5_000 });
      await owner.query("COMMIT");
      await result;
      const { rows } = await database.pool.query("SELECT last_error FROM oms.webhook_retry_queue ORDER BY id");
      expect(rows).toEqual([{ last_error: "first writer" }, { last_error: "second writer" }]);
    } finally {
      await owner.query("ROLLBACK");
      owner.release();
    }
  });

  it("rolls back every job if a later write in the coverage transaction fails", async () => {
    await database.pool.query(migration);
    await expect(drizzle(database.pool).transaction(async tx => {
      await enqueueQuantity(tx, 55, 10);
      await enqueueQuantity(tx, 55, 20);
      await enqueueAppend(tx, 55, [30]);
      throw new Error("audit failed");
    })).rejects.toThrow("audit failed");
    expect((await database.pool.query("SELECT id FROM oms.webhook_retry_queue")).rows).toEqual([]);
  });
});
