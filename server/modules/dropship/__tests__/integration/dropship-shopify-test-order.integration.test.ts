import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "dotenv";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDropshipReturnIntakeRepository } from "../../infrastructure/dropship-return-intake.repository";
import type { RecordShopifyTestOrderInput } from "../../application/dropship-shopify-test-order-service";
import { PostgresDropshipShopifyTestOrderRepository } from "../../infrastructure/dropship-shopify-test-order.repository";

vi.mock("../../../../db", () => ({ pool: {} }));
config({ path: resolve(process.cwd(), ".env.test") });
const testUrl = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const describeDatabase = testUrl && disposable ? describe : describe.skip;
const migration = "900000094000022490001_dropship_shopify_test_orders.sql";
const input: RecordShopifyTestOrderInput = {
  vendorId: 10, storeConnectionId: 21,
  grant: {
    shopDomain: "qa.myshopify.com", externalAccountId: "123",
    accessTokenRef: "fixture-grant", partnerDevelopment: true,
  },
  externalOrderId: "gid://shopify/Order/100",
  lines: [{ sku: "ABC", quantity: 2 }, { sku: null, quantity: 1 }],
  receivedAt: new Date("2026-12-01T14:00:00.000Z"),
};

describeDatabase("Isolated Shopify test order receipts", () => {
  const schema = `dropship_shopify_test_${process.pid}`;
  const qualify = (sql: string) => sql.replaceAll("dropship.", `"${schema}".`);
  let pool: pg.Pool;
  let repository: PostgresDropshipShopifyTestOrderRepository;
  let returns: PgDropshipReturnIntakeRepository;
  let created = false;

  beforeAll(async () => {
    if (!testUrl || !disposable || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(testUrl)) {
      throw new Error("Shopify receipt tests require a distinct disposable PostgreSQL database.");
    }
    pool = new pg.Pool({
      connectionString: testUrl, max: 5, connectionTimeoutMillis: 3_000,
      ssl: /localhost|127\.0\.0\.1/.test(testUrl) ? false : { rejectUnauthorized: true },
    });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    await pool.query(qualify(`
      CREATE TABLE dropship.dropship_vendors (
        id integer PRIMARY KEY, status text, standing_reason text, entitlement_status text, metadata jsonb
      );
      CREATE TABLE dropship.dropship_store_connections (
        id integer PRIMARY KEY, vendor_id integer REFERENCES dropship.dropship_vendors,
        platform text, status text, setup_status text, shop_domain text, external_account_id varchar(255),
        access_token_ref text, config jsonb, last_return_sync_at timestamptz, UNIQUE(id, vendor_id)
      );
      ${readFileSync(resolve("migrations", migration), "utf8")}
    `));
    const scopedPool = {
      query: (sql: string, values: unknown[]) => pool.query(qualify(sql), values),
    } as unknown as pg.Pool;
    repository = new PostgresDropshipShopifyTestOrderRepository(scopedPool);
    returns = new PgDropshipReturnIntakeRepository(scopedPool);
  });

  beforeEach(async () => {
    await pool.query(qualify(`
      TRUNCATE dropship.dropship_shopify_test_orders, dropship.dropship_store_connections, dropship.dropship_vendors;
      INSERT INTO dropship.dropship_vendors VALUES
        (10, 'active', NULL, 'active', '{"isQaTestAccount":true}'),
        (11, 'active', NULL, 'active', '{"isQaTestAccount":true}');
      INSERT INTO dropship.dropship_store_connections VALUES
        (21, 10, 'shopify', 'connected', 'ready', 'qa.myshopify.com', '123', 'fixture-grant',
         '{"tokenMetadata":{"partnerDevelopment":true}}');
    `));
  });

  afterAll(async () => {
    try {
      if (created) await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await pool?.end();
    }
  });

  afterEach(() => vi.unstubAllEnvs());

  it("filters development and pinned shops before the live return batch limit and preserves eBay", async () => {
    vi.stubEnv("DROPSHIP_SHOPIFY_TEST_STORE", "10:pinned.myshopify.com:456");
    await pool.query(qualify(`
      INSERT INTO dropship.dropship_store_connections VALUES
        (22, 10, 'shopify', 'connected', 'ready', 'pinned.myshopify.com', NULL, 'domain', '{}'),
        (23, 11, 'shopify', 'connected', 'ready', 'renamed.myshopify.com', '456', 'id', '{}'),
        (24, 11, 'shopify', 'connected', 'ready', 'regular.myshopify.com', '789', 'regular',
          '{"tokenMetadata":{"partnerDevelopment":false}}'),
        (25, 11, 'shopify', 'connected', 'ready', 'legacy.myshopify.com', NULL, 'legacy', NULL),
        (26, 10, 'ebay', 'connected', 'ready', NULL, '456', 'ebay', '{}');
    `));
    expect(await returns.listPollableStoreConnections({ platform: "shopify", limit: 2 }))
      .toMatchObject([{ storeConnectionId: 24 }, { storeConnectionId: 25 }]);
    expect(await returns.listPollableStoreConnections({ platform: "ebay", limit: 1 }))
      .toMatchObject([{ storeConnectionId: 26 }]);
  });

  it("preserves development returns for isolated sandbox rehearsals only", async () => {
    const input = { platform: "shopify" as const, limit: 1 };
    expect(await returns.listPollableStoreConnections(input)).toEqual([]);
    vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", "true");
    expect(await returns.listPollableStoreConnections(input)).toMatchObject([{ storeConnectionId: 21 }]);
  });

  it("records a single minimal receipt across concurrent created and paid deliveries", async () => {
    expect(await repository.isEligible(10)).toBe(true);
    const results = await Promise.all(Array.from({ length: 8 }, () => repository.record(input)));
    expect(results.filter(result => result === "recorded")).toHaveLength(1);
    expect(results.filter(result => result === "duplicate")).toHaveLength(7);
    expect(await repository.record({ ...input, lines: [{ sku: "changed", quantity: 3 }] })).toBe("duplicate");
    expect(await repository.list(10)).toEqual([{
      storeConnectionId: 21, shopDomain: input.grant.shopDomain, externalOrderId: input.externalOrderId,
      lines: input.lines, receivedAt: input.receivedAt.toISOString(),
    }]);
    expect(await repository.list(11)).toEqual([]);
  });

  it("accepts test receipts during onboarding only with active entitlement", async () => {
    await pool.query(qualify("UPDATE dropship.dropship_vendors SET status = 'onboarding'"));
    expect(await repository.isEligible(10)).toBe(true);
    expect(await repository.record(input)).toBe("recorded");
    await pool.query(qualify("UPDATE dropship.dropship_vendors SET entitlement_status = 'expired'"));
    expect(await repository.isEligible(10)).toBe(false);
    expect(await repository.record(input)).toBe("ineligible");
  });

  it.each([
    "metadata = '{}'", "metadata = '{\"isQaTestAccount\":\"true\"}'", "status = 'paused'",
    "standing_reason = 'membership_grace'", "entitlement_status = 'expired'",
  ])("rechecks vendor eligibility after %s", async change => {
    expect(await repository.record(input)).toBe("recorded");
    await pool.query(qualify(`UPDATE dropship.dropship_vendors SET ${change} WHERE id = 10`));
    expect(await repository.isEligible(10)).toBe(false);
    expect(await repository.record(input)).toBe("ineligible");
    expect(await repository.list(10)).toEqual([]);
  });

  it.each([
    "platform = 'ebay'", "status = 'disconnected'", "setup_status = 'pending'",
    "external_account_id = '444'", "shop_domain = 'other.myshopify.com'", "access_token_ref = NULL",
    "config = '{}'", "config = '{\"tokenMetadata\":{\"partnerDevelopment\":false}}'",
  ])("rejects stale delivery and hides history after %s", async change => {
    expect(await repository.record(input)).toBe("recorded");
    await pool.query(qualify(`UPDATE dropship.dropship_store_connections SET ${change}`));
    expect(await repository.record(input)).toBe("ineligible");
    expect(await repository.list(10)).toEqual([]);
  });

  it("does not move a receipt across owners when the same shop is reconnected", async () => {
    expect(await repository.record({ ...input, vendorId: 11 })).toBe("ineligible");
    expect(await repository.record(input)).toBe("recorded");
    await pool.query(qualify(`
      UPDATE dropship.dropship_store_connections SET status = 'disconnected';
      INSERT INTO dropship.dropship_store_connections
        SELECT 22, 11, platform, 'connected', setup_status, shop_domain, external_account_id, 'new', config
        FROM dropship.dropship_store_connections WHERE id = 21;
    `));
    expect(await repository.record({
      ...input, storeConnectionId: 22, vendorId: 11, grant: { ...input.grant, accessTokenRef: "new" },
    })).toBe("duplicate");
    expect(await repository.list(11)).toEqual([]);
    expect(await repository.list(10)).toEqual([]);
  });

  it("waits for concurrent grant rotation and refuses the previous grant", async () => {
    const writer = await pool.connect();
    let pending: Promise<string> | undefined;
    try {
      await writer.query("BEGIN");
      await writer.query(qualify("UPDATE dropship.dropship_store_connections SET access_token_ref = 'rotated'"));
      pending = repository.record(input);
      await expect.poll(async () => {
        const result = await writer.query(`
          SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
        `);
        return result.rowCount;
      }).toBe(1);
      await writer.query("COMMIT");
      expect(await pending).toBe("ineligible");
      expect(await repository.list(10)).toEqual([]);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
  });

  it("rolls back on an after-insert fault and permits retry", async () => {
    await pool.query(qualify(`
      CREATE FUNCTION dropship.fail_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'receipt fault'; END;
      $$;
      CREATE TRIGGER receipt_fault AFTER INSERT ON dropship.dropship_shopify_test_orders
        FOR EACH ROW EXECUTE FUNCTION dropship.fail_receipt();
    `));
    try {
      await expect(repository.record(input)).rejects.toThrow("receipt fault");
      expect(await repository.list(10)).toEqual([]);
    } finally {
      await pool.query(qualify("DROP TRIGGER receipt_fault ON dropship.dropship_shopify_test_orders"));
    }
    expect(await repository.record(input)).toBe("recorded");
  });
});
