import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { withCluster } from "../../scripts/dropship-stage0/postgres.mjs";

const sql = readFileSync(new URL("../../scripts/dropship-reset-audit/stop-origin.sql", import.meta.url), "utf8");

// Synthetic projections only. No application connections, migrations or operational data.
const schema = `
  CREATE SCHEMA dropship;
  CREATE SCHEMA inventory;
  SET search_path = dropship;
  CREATE TABLE dropship_audit_events (
    id integer PRIMARY KEY, vendor_id integer, store_connection_id integer, entity_id text,
    event_type text, payload jsonb, created_at timestamptz, entity_type text DEFAULT 'dropship_order_intake'
  );
  CREATE TABLE dropship_order_intake (
    id integer PRIMARY KEY, vendor_id integer, store_connection_id integer, platform text,
    external_order_id varchar(255), received_at timestamptz, accepted_at timestamptz,
    status text, cancellation_status text, raw_payload jsonb, normalized_payload jsonb, payload_hash text,
    external_order_number text, source_order_id text, oms_order_id bigint
  );
  CREATE TABLE dropship_store_connections (id integer PRIMARY KEY, vendor_id integer, platform text, provider_environment text);
  CREATE TABLE dropship_wallet_ledger (vendor_id integer, reference_type text, reference_id text, metadata jsonb);
  CREATE TABLE dropship_listing_marketplace_sales (store_connection_id integer, external_order_id text);
  CREATE TABLE dropship_unmatched_marketplace_orders (vendor_id integer, store_connection_id integer, external_order_id text);
  CREATE TABLE inventory.inventory_transactions (reference_type text, reference_id text);
  CREATE TABLE dropship_marketplace_tracking_pushes (intake_id integer);
  CREATE TABLE dropship_shipment_shipping_allocations (intake_id integer);
  CREATE TABLE dropship_carrier_claims (intake_id integer);
  CREATE TABLE dropship_rmas (intake_id integer);
`;

async function report(client) {
  const results = await client.query(sql);
  assert.deepEqual(results.map(result => result.command), ["BEGIN","SET","SET","SET","SET","SELECT","ROLLBACK"]);
  const result = results.at(-2);
  assert.equal(result.rowCount, 1);
  assert.equal(result.fields.length, 32);
  assert.equal(Object.keys(result.rows[0]).length, result.fields.length);
  assert.ok(result.fields.every(field => field.dataTypeID === 20)); // COUNT returns bigint
  assert.ok(Object.values(result.rows[0]).every(value => /^\d+$/.test(value)));
  return result.rows[0];
}

test("stop origin uses bounded, read-only SQL", () => {
  assert.match(sql, /^BEGIN READ ONLY;$/m);
  assert.match(sql, /^SET LOCAL statement_timeout = '3s';$/m);
  assert.match(sql, /^SET LOCAL lock_timeout = '500ms';$/m);
  assert.match(sql, /^SET LOCAL search_path = pg_catalog;$/m);
  assert.match(sql, /^SET LOCAL row_security = off;$/m);
  assert.match(sql, /ROLLBACK;\s*$/);
});

test("stop origin counts retained evidence per event in disposable PostgreSQL", async t => {
  const directory = mkdtempSync(join(tmpdir(), "stop-origin-"));
  const env = { TEMP: directory, TMP: directory, TMPDIR: directory, TZ: "UTC" };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  try {
    await withCluster(directory, env, async ({ ECHELON_TEST_DATABASE_URL }) => {
      const client = new pg.Client({ connectionString: ECHELON_TEST_DATABASE_URL, ssl: false, connectionTimeoutMillis: 3000 });
      await client.connect();
      try {
        await client.query(schema);
        const empty = await report(client);
        assert.ok(Object.values(empty).every(value => value === "0"));
        const marked = {
          ...empty, stop_events: "1", sandbox_stores: "1", matching_stop_identities: "1",
          null_oms_zero_refund_stops: "1", ordered_intake_clocks: "1", equal_intake_clocks: "1",
          marked_references: "1", marked_ids_without_raw_or_hash: "1", sql_null_raw: "1",
        };
        await t.test("a marker and null inputs alone, with unrelated wallet, sale and inventory history", async () => {
          await client.query(`
            INSERT INTO dropship_store_connections VALUES (41,11,'ebay','sandbox'),(42,11,'shopify','production');
            INSERT INTO dropship_order_intake VALUES
              (21,11,41,'ebay','test-case','2026-01-01','2026-01-01','accepted','marketplace_cancel_stopped',
               NULL,'{"lines":false}');
            INSERT INTO dropship_audit_events VALUES
              (1,11,41,'21','order_accepted_stopped_by_qa_test_reset',
               '{"externalOrderId":"test-case","omsOrderId":null,"refund":{"cashCents":0,"rewardsCents":0,"replayed":false}}',
               '2026-01-02',DEFAULT),
              (2,12,41,'21','order_accepted',NULL,'2026-01-01',DEFAULT),
              (3,11,41,'21','order_accepted_stopped_by_qa_test_reset',NULL,'2026-01-02','other');
            INSERT INTO dropship_wallet_ledger VALUES (11,'order_intake','22',NULL),(11,'other','21',NULL);
            INSERT INTO dropship_listing_marketplace_sales VALUES (42,'test-case');
            INSERT INTO dropship_unmatched_marketplace_orders VALUES (12,41,'test-case');
            INSERT INTO inventory.inventory_transactions VALUES ('other','21');
          `);
          assert.deepEqual(await report(client), marked);
        });

        const activity = {
          ...marked, other_intake_audits: "1", acceptance_audits: "1", wallet_links: "1", stripe_links: "1",
          wallet_audits: "1", debit_audits: "1", wallet_owner_conflicts: "1", tracking_pushes: "1", sales: "1",
          unmatched_orders: "1", inventory_references: "1", shipment_allocations: "1", returns: "1", carrier_claims: "1",
        };
        await t.test("the same marker can coexist with activity, deduplicated across repeated links", async () => {
          await client.query(`
            INSERT INTO dropship_audit_events VALUES
              (4,11,41,'21','order_accepted',NULL,'2026-01-01',DEFAULT),
              (5,11,NULL,'31','wallet_order_debited','{"intakeId":21}','2026-01-01','dropship_wallet_ledger'),
              (6,11,NULL,'32','wallet_rewards_spent','{"intakeId":"21"}','2026-01-01','dropship_wallet_ledger'),
              (7,12,NULL,'33','wallet_order_debited','{"intakeId":21}','2026-01-01','dropship_wallet_ledger');
            INSERT INTO dropship_wallet_ledger VALUES (11,'stripe_payment_intent','synthetic','{"intakeId":21}'),
              (11,'order_intake','21',NULL),(12,'order_intake','21',NULL);
            INSERT INTO dropship_listing_marketplace_sales VALUES (41,'test-case'),(41,'test-case');
            INSERT INTO dropship_unmatched_marketplace_orders VALUES (11,41,'test-case');
            INSERT INTO inventory.inventory_transactions VALUES ('dropship_order_intake','21');
            INSERT INTO dropship_marketplace_tracking_pushes VALUES (21),(21);
            INSERT INTO dropship_shipment_shipping_allocations VALUES (21);
            INSERT INTO dropship_carrier_claims VALUES (21);
            INSERT INTO dropship_rmas VALUES (21);
          `);
          assert.deepEqual(await report(client), activity);
        });

        await t.test("ingest audit needs matching payload, store, reference and chronology", async () => {
          await client.query(`
            UPDATE dropship_order_intake SET raw_payload = '{"orderId":"test-case"}', payload_hash = repeat('a',64),
              normalized_payload = '{"lines":[{}],"shipTo":{}}';
            INSERT INTO dropship_audit_events VALUES
              (8,11,41,'21','order_intake_recorded',
               jsonb_build_object('payloadHash',repeat('a',64),'externalOrderId','test-case'),'2026-01-03');
          `);
          const withRaw = {
            ...activity, marked_ids_without_raw_or_hash: "0", sql_null_raw: "0", sha256_shaped_hashes: "1",
            normalized_line_arrays: "1", ship_to_objects: "1", matching_raw_ids: "1",
          };
          assert.deepEqual(await report(client), withRaw);
          await client.query("UPDATE dropship_audit_events SET created_at = '2026-01-01', store_connection_id = 42 WHERE id = 8");
          assert.deepEqual(await report(client), withRaw);
          await client.query("UPDATE dropship_audit_events SET store_connection_id = 41 WHERE id = 8");
          assert.deepEqual(await report(client), { ...withRaw, matching_ingest_audits: "1" });
        });

        await t.test("missing owners, malformed references, null JSON and repeated stop events remain visible", async () => {
          await client.query(`
            INSERT INTO dropship_order_intake VALUES
              (22,11,42,'shopify','gid://shopify/Order/7','2026-01-02','2026-01-01','accepted',NULL,'{"id":7}','null'),
              (23,11,42,'ebay','contest','2026-01-02',NULL,'accepted',NULL,'{}','{"lines":[]}');
            INSERT INTO dropship_audit_events VALUES
              (9,11,42,'22','order_accepted_stopped_by_qa_test_reset',NULL,'2026-01-03'),
              (10,11,42,'22','order_accepted_stopped_by_qa_test_reset',NULL,'2026-01-04'),
              (11,11,42,'23','order_accepted_stopped_by_qa_test_reset','[]','2026-01-03'),
              (12,12,41,'21','order_accepted_stopped_by_qa_test_reset',NULL,'2026-01-03'),
              (13,11,41,'9999999999999999999999999','order_accepted_stopped_by_qa_test_reset',NULL,'2026-01-03'),
              (14,11,41,'_%','order_accepted_stopped_by_qa_test_reset',NULL,'2026-01-03');
          `);
          const counts = await report(client);
          assert.equal(counts.stop_events, "7");
          assert.equal(counts.store_identity_gaps, "1");
          assert.equal(counts.production_stores, "2");
          assert.equal(counts.matching_raw_ids, "3");
          assert.equal(counts.ordered_intake_clocks, "1");
          assert.equal(counts.marked_references, "1");
          assert.equal(counts.empty_raw_objects, "1");
          assert.equal(counts.missing_owned_intake, "3");
          assert.equal(counts.matching_stop_identities, "1");
          assert.equal(counts.normalized_line_arrays, "1");
        });

        await t.test("row security that could hide evidence fails the report", async () => {
          await client.query("ALTER TABLE dropship_wallet_ledger ENABLE ROW LEVEL SECURITY");
          await client.query("ALTER TABLE dropship_wallet_ledger FORCE ROW LEVEL SECURITY");
          await assert.rejects(report(client), { code: "42501" });
        });
      } finally {
        await client.end();
      }
    });
  } finally {
    if (!existsSync(join(directory, "data", "postmaster.pid"))) rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
