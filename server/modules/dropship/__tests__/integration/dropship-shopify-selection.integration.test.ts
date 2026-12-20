import { readFileSync } from "node:fs";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { readShopifySelection, writeShopifySelection } from "../../infrastructure/dropship-shopify-selection";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const write = {
  vendorId: 1, revisionId: 55, actor: { actorType: "vendor" as const, actorId: "member-1" },
  now: new Date("2026-11-23T01:02:03Z"), repickedIds: [], removals: [],
};

// Reduced owners and the actual withdrawal migration inside one roll-back-only
// transaction. No schema is reused and no CREATE DATABASE privilege is required.
async function fixture(test: (client: pg.PoolClient) => Promise<void>): Promise<void> {
  if (!url || !disposable || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(url)
      || new URL(url).hostname !== "127.0.0.1") throw new Error("Use a distinct disposable loopback database.");
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      CREATE SCHEMA dropship;
      CREATE SCHEMA catalog;
      CREATE TABLE catalog.product_variants (id integer PRIMARY KEY, product_id integer, sku text);
      CREATE TABLE dropship.dropship_vendors (id integer PRIMARY KEY);
      CREATE TABLE dropship.dropship_store_connections (id integer PRIMARY KEY, vendor_id integer, platform text,
        status text, shop_domain text, external_account_id text, provider_environment text,
        external_account_identity_scheme text, external_account_verified_at timestamptz, UNIQUE(id,vendor_id));
      CREATE TABLE dropship.dropship_vendor_listings (id integer PRIMARY KEY, vendor_id integer, store_connection_id integer,
        platform text, product_variant_id integer, external_listing_id text, external_offer_id text,
        status text, last_pushed_at timestamptz);
      CREATE TABLE dropship.dropship_listing_push_jobs (id integer PRIMARY KEY, store_connection_id integer, status text);
      CREATE TABLE dropship.dropship_listing_push_job_items (id integer PRIMARY KEY, job_id integer, listing_id integer,
        status text, result jsonb);
      CREATE TABLE dropship.dropship_audit_events (vendor_id integer, store_connection_id integer, entity_type text,
        entity_id text, event_type text, actor_type text, actor_id text, severity text, payload jsonb, created_at timestamptz);
      INSERT INTO dropship.dropship_vendors VALUES (1), (2);
      INSERT INTO dropship.dropship_store_connections VALUES
        (10,1,'shopify','connected','shop.myshopify.com','5','production','provider_user_id','2026-01-01'),
        (20,2,'shopify','connected','other.myshopify.com','6','production','provider_user_id','2026-01-01');
      INSERT INTO catalog.product_variants VALUES (101,1,'A'),(102,1,'B'),(103,2,'C');
      INSERT INTO dropship.dropship_vendor_listings VALUES
        (11,1,10,'shopify',101,'gid://shopify/Product/21','gid://shopify/ProductVariant/31','active',NULL),
        (12,1,10,'shopify',102,'gid://shopify/Product/22','gid://shopify/ProductVariant/32','active',NULL),
        (13,1,10,'shopify',103,NULL,NULL,'not_listed',NULL),
        (14,2,20,'shopify',101,'gid://shopify/Product/24','gid://shopify/ProductVariant/34','active',NULL);
      INSERT INTO dropship.dropship_listing_push_jobs VALUES (1,10,'completed');
      INSERT INTO dropship.dropship_listing_push_job_items VALUES (501,1,11,'completed',NULL),(502,1,12,'completed',NULL);
    `);
    await client.query(readFileSync("migrations/900000092000022380001_dropship_store_withdrawal.sql", "utf8"));
    await test(client);
  } finally {
    try { await client.query("ROLLBACK"); } finally { client.release(); await pool.end(); }
  }
}

describe.skipIf(!url || !disposable)("Shopify selection withdrawal in PostgreSQL", () => {
  it("captures only explicit managed variants and supersedes re-picks one at a time", () => fixture(async client => {
    const preview = await readShopifySelection(client, 1, [101, 102, 103], false);
    const removals = await readShopifySelection(client, 1, [101, 102, 103], true);
    expect(preview).toEqual(removals);
    expect(preview.map(row => row.listingId)).toEqual([11, 12]);
    await writeShopifySelection(client, { ...write, removals });
    const states = async () => (await client.query(`
      SELECT w.scope, w.account_id, w.state AS request, w.version, i.state, i.listing_id, i.push_job_item_id
      FROM dropship.dropship_store_withdrawals w JOIN dropship.dropship_store_withdrawal_items i ON i.request_id=w.id
      ORDER BY i.listing_id`)).rows;
    expect(await states()).toMatchObject([
      { scope: "selection", account_id: "5", request: "pending", state: "pending", listing_id: 11, push_job_item_id: 501 },
      { scope: "selection", account_id: "5", request: "pending", state: "pending", listing_id: 12, push_job_item_id: 502 },
    ]);
    await writeShopifySelection(client, { ...write, revisionId: 56, repickedIds: [101] });
    expect(await states()).toMatchObject([
      { state: "superseded", request: "pending", version: 1 }, { state: "pending", request: "pending" },
    ]);
    await writeShopifySelection(client, { ...write, revisionId: 57, repickedIds: [102] });
    expect(await states()).toMatchObject([
      { state: "superseded", request: "finished", version: 2 }, { state: "superseded", request: "finished" },
    ]);
    expect((await client.query("SELECT * FROM dropship.dropship_audit_events")).rowCount).toBe(3);
  }));

  it("preserves send evidence and prevents republishing until a sent withdrawal is settled", () => fixture(async client => {
    const removals = await readShopifySelection(client, 1, [101], true);
    await writeShopifySelection(client, { ...write, removals });
    await client.query("UPDATE dropship.dropship_store_withdrawal_items SET sent_at=$1", [write.now]);
    await expect(writeShopifySelection(client, { ...write, revisionId: 56, repickedIds: [101] }))
      .rejects.toMatchObject({ code: "DROPSHIP_WITHDRAWAL_CONFLICT" });
    await client.query("UPDATE dropship.dropship_listing_push_job_items SET status='queued' WHERE listing_id=12");
    await expect(client.query("UPDATE dropship.dropship_listing_push_job_items SET status='queued' WHERE listing_id=11"))
      .rejects.toMatchObject({ code: "23514" });
  }));

  it("refuses and rolls back a newly completed push after confirmation", () => fixture(async client => {
    const removals = await readShopifySelection(client, 1, [101], true);
    await client.query("INSERT INTO dropship.dropship_listing_push_job_items VALUES (505,1,11,'completed',NULL)");
    await client.query("SAVEPOINT selection_save");
    await expect(writeShopifySelection(client, { ...write, removals })).rejects.toMatchObject({ code: "DROPSHIP_WITHDRAWAL_CONFLICT" });
    await client.query("ROLLBACK TO SAVEPOINT selection_save");
    expect((await client.query("SELECT * FROM dropship.dropship_store_withdrawals")).rowCount).toBe(0);
    expect((await client.query("SELECT * FROM dropship.dropship_audit_events")).rowCount).toBe(0);
  }));
});
