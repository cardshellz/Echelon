import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { withCluster } from "../../scripts/dropship-stage0/postgres.mjs";

const sql = readFileSync(new URL("../../scripts/dropship-reset-audit/listing-history.sql", import.meta.url), "utf8");

// Keep projections small so tests can inject broken historical references.
const schema = `
  CREATE SCHEMA dropship;
  SET search_path = dropship;
  CREATE TABLE dropship_vendors (id integer);
  CREATE TABLE dropship_admin_config_commands (
    entity_id text, created_at timestamptz, completed_at timestamptz, actor_id text, actor_type text,
    entity_type text DEFAULT 'dropship_vendor', command_type text DEFAULT 'vendor_lifecycle_reset_test'
  );
  CREATE TABLE dropship_audit_events (
    vendor_id integer, entity_id text, created_at timestamptz, actor_id text, actor_type text,
    entity_type text DEFAULT 'dropship_vendor', event_type text DEFAULT 'vendor_test_account_reset'
  );
  CREATE TABLE dropship_vendor_listings (
    id integer, vendor_id integer, store_connection_id integer, external_listing_id text,
    created_at timestamptz, updated_at timestamptz, external_offer_id text, pushed_quantity integer DEFAULT 0,
    status text DEFAULT 'ended', platform text DEFAULT 'ebay', last_pushed_at timestamptz,
    last_marketplace_sync_at timestamptz, observed_marketplace_quantity_at timestamptz, marketplace_ended_at timestamptz
  );
  CREATE TABLE dropship_store_connections (
    id integer, vendor_id integer, platform text, status text, disconnected_at timestamptz,
    disconnect_reason text, provider_environment text, external_account_identity_scheme text,
    external_account_verified_at timestamptz, last_order_sync_at timestamptz
  );
  CREATE TABLE dropship_store_connection_tokens (store_connection_id integer);
  CREATE TABLE dropship_listing_previous_marketplace_ids (
    vendor_id integer, store_connection_id integer, listing_id integer, external_listing_id text
  );
  CREATE TABLE dropship_order_intake (
    id integer, vendor_id integer, store_connection_id integer, platform text, received_at timestamptz, normalized_payload jsonb,
    status text, oms_order_id bigint, external_order_id text
  );
  CREATE TABLE dropship_wallet_ledger (vendor_id integer, reference_id text, reference_type text, status text, amount_cents bigint,
    currency text, wallet_account_id integer, type text);
  CREATE TABLE dropship_order_acceptance_stages (
    vendor_id integer, intake_id integer, store_connection_id integer, oms_order_id bigint, state text, finalized_at timestamptz,
    total_debit_cents bigint, currency text, wallet_account_id integer, wms_order_id integer
  );
  CREATE TABLE dropship_order_economics_snapshots (
    vendor_id integer, intake_id integer, store_connection_id integer, oms_order_id bigint, total_debit_cents bigint, currency text
  );
  CREATE SCHEMA wms;
  CREATE TABLE wms.orders (id integer, source text, oms_fulfillment_order_id text);
  CREATE TABLE wms.outbound_shipments (order_id integer, shipped_at timestamp, delivered_at timestamp, voided_at timestamp);
  CREATE TABLE dropship_marketplace_tracking_pushes (
    intake_id integer, vendor_id integer, store_connection_id integer, platform text, oms_order_id bigint,
    external_order_id text, status text, completed_at timestamptz
  );
  CREATE TABLE dropship_rmas (vendor_id integer, intake_id integer);
  CREATE TABLE dropship_listing_end_requests (
    vendor_id integer, store_connection_id integer, listing_id integer, withdraw_returned_at timestamptz
  );
  CREATE TABLE dropship_listing_marketplace_sales (store_connection_id integer, listing_id integer);
  CREATE TABLE dropship_unmatched_marketplace_orders (
    vendor_id integer, store_connection_id integer, candidate_listing_id integer, external_listing_id text
  );
`;

async function readCounts(client) {
  const results = await client.query(sql);
  assert.deepEqual(results.map(r => r.command), ["BEGIN", "SET", "SET", "SET", "SET", "SELECT", "ROLLBACK"]);
  const result = results.at(-2);
  assert.equal(result.rowCount, 1);
  assert.equal(result.fields.length, 41);
  assert.equal(Object.keys(result.rows[0]).length, result.fields.length);
  assert.ok(result.fields.every(f => f.dataTypeID === 20 && /^\d+$/.test(result.rows[0][f.name])));
  return result.rows[0];
}

test("listing history distinguishes local clocks from seller evidence", async t => {
  const dir = mkdtempSync(join(tmpdir(), "listing-history-"));
  const env = { TEMP: dir, TMP: dir, TMPDIR: dir, TZ: "UTC" };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  try {
    await withCluster(dir, env, async ({ ECHELON_TEST_DATABASE_URL: connectionString }) => {
      const client = new pg.Client({ connectionString, ssl: false, connectionTimeoutMillis: 3000 });
      await client.connect();
      try {
        await client.query(schema);
        const empty = await readCounts(client);
        assert.ok(Object.values(empty).every(count => count === "0"));
        const local = { ...empty, local_ends: "2", without_item: "1", stores: "1", disconnected_stores: "1",
          production_stores: "1", updated_on_reset_clock: "2", updated_on_unique_pair: "2",
          distinct_matched_clocks: "1", local_reset_signature: "2", created_after_first_reset: "2" };
        await t.test("multiple resets and listings sharing a request time, with unrelated activity", async () => {
          await client.query(`
            INSERT INTO dropship_vendors VALUES (1),(2);
            INSERT INTO dropship_admin_config_commands VALUES
              ('1','2026-01-01','2026-01-01',NULL,'staff'), ('1','2026-01-03','2026-01-03','a','staff');
            INSERT INTO dropship_audit_events VALUES (1,'1','2026-01-03','a','staff');
            INSERT INTO dropship_store_connections VALUES
              (3,1,'ebay','disconnected','2026-01-03','Internal test reset: synthetic','production');
            INSERT INTO dropship_vendor_listings VALUES
              (4,1,3,'item','2026-01-02','2026-01-03',NULL),(5,1,3,' ','2026-01-02','2026-01-03','offer'),
              (6,2,3,'item','2026-01-02','2026-01-03',NULL),(7,1,3,NULL,'2026-01-02','2026-01-03',' ');
            INSERT INTO dropship_order_intake VALUES
              (8,2,3,'ebay','2026-01-04','{"lines":[{"externalListingId":"item"}]}'),
              (9,1,3,'shopify','2026-01-04','{"lines":[{"externalListingId":"item"}]}');
            INSERT INTO dropship_unmatched_marketplace_orders VALUES (2,3,4,'item'), (1,9,4,'item');
            INSERT INTO dropship_listing_marketplace_sales VALUES (9,4);
          `);
          assert.deepEqual(await readCounts(client), local);
        });
        await t.test("duplicate or wrong-actor evidence and a missing completion lose attribution", async () => {
          const ambiguous = { ...local, local_reset_signature: "0", updated_on_unique_pair: "0", distinct_matched_clocks: "0" };
          for (const change of [
            "INSERT INTO dropship_audit_events SELECT * FROM dropship_audit_events",
            "DELETE FROM dropship_audit_events; INSERT INTO dropship_audit_events VALUES (1,'1','2026-01-03','b','staff')",
            "UPDATE dropship_audit_events SET actor_id='a'; UPDATE dropship_admin_config_commands SET completed_at=NULL",
            "UPDATE dropship_admin_config_commands SET completed_at=created_at; INSERT INTO dropship_admin_config_commands SELECT * FROM dropship_admin_config_commands",
          ]) {
            await client.query(change);
            assert.deepEqual(await readCounts(client), ambiguous);
          }
          await client.query("TRUNCATE dropship_admin_config_commands; INSERT INTO dropship_admin_config_commands VALUES ('1','2026-01-01',NULL,NULL,'staff'),('1','2026-01-03','2026-01-03','a','staff')");
        });
        await t.test("previous IDs, duplicate lines, invalid shapes, late orders and withdrawal responses", async () => {
          await client.query(`
            INSERT INTO dropship_listing_previous_marketplace_ids VALUES (1,3,4,'prior'),(2,3,4,'foreign-id');
            INSERT INTO dropship_order_intake VALUES
              (10,1,3,'ebay','2026-01-04','{"lines":[{"externalListingId":"prior"},{"externalListingId":"item"}]}'),
              (11,1,3,'ebay','2026-01-02','{"lines":[{"externalListingId":"foreign-id"}]}'),
              (12,1,3,'ebay','2026-01-03','{"lines":false}'),(13,1,3,'ebay','2026-01-02','{"lines":[]}'),
              (14,1,3,'ebay','2026-01-03','{"lines":[{"externalListingId":12}]}');
            INSERT INTO dropship_audit_events VALUES
              (1,'10','2026-01-05',NULL,'staff','dropship_order_intake','order_accepted_stopped_by_qa_test_reset');
            INSERT INTO dropship_listing_end_requests VALUES (1,3,4,'2026-01-03'), (1,3,4,'2026-01-04');
            INSERT INTO dropship_unmatched_marketplace_orders VALUES (1,3,NULL,'prior'),(1,3,5,'other');
            INSERT INTO dropship_listing_marketplace_sales VALUES (3,4);
            INSERT INTO dropship_store_connection_tokens VALUES (3);
            UPDATE dropship_store_connections SET last_order_sync_at='2026-01-04';
          `);
          assert.deepEqual(await readCounts(client), { ...local, store_intakes: "5", intakes_with_incomplete_items: "3",
            store_intakes_after_any_end_update: "1", matched_intakes: "1", matched_stopped_intakes: "1",
            matched_later_intakes: "1", unmatched_order_leads: "2", recorded_sales_by_listing: "1",
            withdrawal_response_rows_by_listing: "1", stores_synced_later_by_listing: "2", stores_with_token_rows: "1" });
        });
        await t.test("a later disconnect does not hide an earlier order or conflate financial and tracking signals", async () => {
          await client.query(`
            INSERT INTO dropship_admin_config_commands VALUES ('1','2026-01-07','2026-01-07','a','staff');
            UPDATE dropship_store_connections SET disconnected_at='2026-01-07';
            UPDATE dropship_order_intake SET status='accepted',oms_order_id=10 WHERE id=10;
            INSERT INTO dropship_wallet_ledger VALUES (2,'10','order_intake','settled',-1),(1,'10','order_intake','pending',-5);
            INSERT INTO dropship_order_acceptance_stages VALUES (1,10);
            INSERT INTO dropship_marketplace_tracking_pushes VALUES (10);
            INSERT INTO dropship_rmas VALUES (1,10);
          `);
          const counts = await readCounts(client);
          assert.equal(counts.local_reset_signature, "0");
          assert.equal(counts.disconnected_on_later_reset_clock, "2");
          assert.equal(counts.matched_settled_debit, "0");
          for (const field of ["matched_accepted", "matched_oms_link", "matched_tracking", "matched_acceptance_stage", "matched_return"]) {
            assert.equal(counts[field], "1");
          }
          await client.query("UPDATE dropship_wallet_ledger SET status='settled' WHERE vendor_id=1");
          assert.equal((await readCounts(client)).matched_settled_debit, "1");
        });
        await t.test("reconcile principal separately from fees, duplicate debits and voided shipments", async () => {
          await client.query(`
            UPDATE dropship_order_intake SET external_order_id='order' WHERE id=10;
            UPDATE dropship_order_acceptance_stages SET store_connection_id=3, oms_order_id=10, state='finalized',
              finalized_at='2026-01-04', total_debit_cents=8, currency='USD', wallet_account_id=5, wms_order_id=20;
            INSERT INTO dropship_order_economics_snapshots VALUES (1,10,3,10,8,'USD');
            UPDATE dropship_wallet_ledger SET currency='USD',wallet_account_id=5,type='order_debit';
            INSERT INTO dropship_wallet_ledger VALUES
              (1,'10','order_intake_rewards','settled',-3,'USD',5,'rewards_spent'),
              (1,'10','order_intake_advance_fee','settled',-1,'USD',5,'advance_fee');
            INSERT INTO wms.orders VALUES (20,'oms','10');
            INSERT INTO wms.outbound_shipments VALUES (20,'2026-01-06',NULL,NULL);
            UPDATE dropship_marketplace_tracking_pushes SET vendor_id=1,store_connection_id=3,platform='ebay',oms_order_id=10,
              external_order_id='order', status='succeeded',completed_at='2026-01-06';
          `);
          const counts = await readCounts(client);
          for (const field of ["matched_principal_reconciled","matched_advance_fee_reference","matched_dispatch_clock","matched_tracking_completed"]) {
            assert.equal(counts[field], "1");
          }
          await client.query(`
            UPDATE dropship_wallet_ledger SET amount_cents=-4 WHERE vendor_id=1 AND reference_type='order_intake';
            INSERT INTO dropship_wallet_ledger VALUES
              (1,'10','order_intake','settled',-1,'USD',5,'order_debit'),
              (1,'10','order_marketplace_cancel_refund','settled',5,'USD',5,'refund_credit');
            UPDATE wms.outbound_shipments SET voided_at='2026-01-07';
            UPDATE dropship_marketplace_tracking_pushes SET vendor_id=2;
          `);
          const duplicate = await readCounts(client);
          assert.equal(duplicate.matched_principal_reconciled, "0");
          assert.equal(duplicate.matched_dispatch_clock, "0");
          assert.equal(duplicate.matched_tracking_completed, "0");
          assert.equal(duplicate.matched_cancellation_credit_reference, "1");
        });
        await t.test("mismatched store owner blocks all evidence from that store", async () => {
          await client.query("UPDATE dropship_store_connections SET vendor_id=2");
          assert.deepEqual(await readCounts(client), { ...local, without_owned_store: "2", stores: "0",
            disconnected_stores: "0", production_stores: "0", local_reset_signature: "0" });
        });
      } finally {
        await client.end();
      }
    });
  } finally {
    if (!existsSync(join(dir, "data", "postmaster.pid"))) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
