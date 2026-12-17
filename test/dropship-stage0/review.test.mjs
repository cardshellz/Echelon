import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { withCluster } from "../../scripts/dropship-stage0/postgres.mjs";

const diagnostics = readFileSync(new URL("../../scripts/dropship-reset-audit/diagnostics.sql", import.meta.url), "utf8");
const review = readFileSync(new URL("../../scripts/dropship-reset-audit/review.sql", import.meta.url), "utf8");

// Synthetic projections only. The real schema has additional constraints and triggers.
const fixture = `
  CREATE SCHEMA dropship;
  CREATE SCHEMA oms;
  CREATE SCHEMA wms;
  SET search_path = dropship;
  CREATE TABLE dropship_admin_config_commands (
    id integer, idempotency_key text, created_at timestamptz, completed_at timestamptz, actor_type text,
    actor_id text, entity_type text, entity_id text, command_type text DEFAULT 'vendor_lifecycle_reset_test'
  );
  CREATE TABLE dropship_vendors (id integer);
  CREATE TABLE dropship_audit_events (
    id integer, vendor_id integer, created_at timestamptz, actor_id text, actor_type text,
    entity_type text, entity_id text, event_type text, payload jsonb
  );
  CREATE TABLE dropship_order_intake (
    id integer, vendor_id integer, oms_order_id bigint, status text, cancellation_status text, received_at timestamptz,
    store_connection_id integer, external_order_id text
  );
  CREATE TABLE dropship_order_acceptance_stages (vendor_id integer, intake_id integer);
  CREATE TABLE dropship_order_economics_snapshots (vendor_id integer, intake_id integer);
  CREATE TABLE dropship_listing_previous_marketplace_ids (vendor_id integer);
  CREATE TABLE oms.oms_orders (id bigint, status text, shipped_at timestamptz);
  CREATE TABLE wms.orders (id integer, source text, oms_fulfillment_order_id text);
  CREATE TABLE wms.outbound_shipments (order_id integer, status text, shipped_at timestamptz);
  CREATE TABLE dropship_wallet_ledger (
    id integer, vendor_id integer, wallet_account_id integer, currency text, type text, status text,
    amount_cents bigint, reference_type text, reference_id text, idempotency_key text,
    created_at timestamptz, external_transaction_id text, metadata jsonb
  );
  CREATE TABLE dropship_wallet_accounts (
    vendor_id integer, available_balance_cents bigint, pending_balance_cents bigint, rewards_balance_cents bigint
  );
  CREATE TABLE dropship_rmas (vendor_id integer, status text);
  CREATE TABLE dropship_store_connections (id integer, vendor_id integer, provider_environment text);
  CREATE TABLE dropship_vendor_listings (
    vendor_id integer, status text, external_listing_id text, external_offer_id text, marketplace_ended_at timestamptz,
    id integer, store_connection_id integer
  );
  CREATE TABLE dropship_listing_end_requests (vendor_id integer, state text, withdraw_returned_at timestamptz);
  CREATE TABLE dropship_listing_marketplace_sales (store_connection_id integer, ordered_at timestamptz, first_seen_at timestamptz,
    listing_id integer, external_order_id text);
  CREATE TABLE dropship_unmatched_marketplace_orders (vendor_id integer, status text);
`;

const example = `
  INSERT INTO dropship_vendors VALUES (11),(12);
  INSERT INTO dropship_admin_config_commands VALUES
    (1,'key-A','2025-01-01','2025-01-01','admin','tester','dropship_vendor','11'),
    (2,'key-B','2025-01-03','2025-01-03','admin',NULL,'dropship_vendor','11');
  INSERT INTO dropship_audit_events VALUES
    (1,11,'2025-01-01','tester','admin','dropship_vendor','11','vendor_test_account_reset',
      '{"stoppedAcceptedOrders":1,"cancelledUnchargedOrders":0,"closedTestRmas":0,"refundedOrderCashCents":105,
        "refundedOrderRewardsCents":9,"wipedTestWalletCashCents":110,"wipedTestWalletRewardsCents":9,
        "preservedQaTestMode":true,"preservedImmutableLedgers":true}'),
    (2,11,'2025-01-01','tester','admin','dropship_order_intake','21','order_accepted_stopped_by_qa_test_reset',
      '{"refund":{"cashCents":105,"rewardsCents":9,"replayed":false}}'),
    (3,11,'2025-01-03',NULL,'admin','dropship_vendor','11','vendor_test_account_reset','{"closedTestRmas":"invalid"}');
  INSERT INTO dropship_order_intake VALUES
    (21,11,31,'accepted','marketplace_cancel_stopped','2024-12-31'),(22,12,32,'accepted',NULL,'2025-01-02');
  INSERT INTO oms.oms_orders VALUES (31,'cancelled'),(32,'cancelled');
  INSERT INTO dropship_wallet_ledger VALUES
    (1,11,41,'USD','order_debit','settled',-100,'order_intake','21');
  INSERT INTO dropship_wallet_ledger VALUES (2,11,41,'USD','advance_fee','settled',-5,'order_intake_advance_fee','21');
  INSERT INTO dropship_wallet_ledger VALUES (3,11,41,'USD','refund_credit','settled',105,'order_marketplace_cancel_refund','21');
  INSERT INTO dropship_wallet_ledger VALUES (4,11,41,'USD','rewards_spent','settled',-9,'order_intake_rewards','21');
  INSERT INTO dropship_wallet_ledger VALUES (5,11,41,'USD','rewards_reinstated','settled',9,'order_marketplace_cancel_rewards','21');
  INSERT INTO dropship_wallet_ledger VALUES (6,11,41,'USD','refund_credit','settled',-110,'wallet_closure_refund',NULL,
      'wallet-closure-refund:qa-reset-wallet-wipe:key-A','2025-01-01','qa-test-no-transfer-wipe');
  INSERT INTO dropship_wallet_ledger VALUES (7,11,41,'USD','rewards_expired','settled',-9,'wallet_rewards_lot_expiry',NULL,NULL,
      '2025-01-01',NULL,'{"closureForfeiture":true}');
  INSERT INTO dropship_wallet_ledger VALUES (8,12,42,'USD','order_debit','settled',-11,'order_intake','21');
  INSERT INTO dropship_store_connections VALUES (51,11,NULL),(52,12,'production');
  INSERT INTO dropship_listing_marketplace_sales VALUES (51,'2024-12-01','2025-01-04');
  INSERT INTO dropship_vendor_listings VALUES (11,'ended','test-listing',NULL,NULL),(12,'active','other',NULL,NULL);
`;

async function counters(client, sql = review) {
  const results = await client.query(sql);
  assert.deepEqual(results.map(result => result.command), ["BEGIN","SET","SET","SET","SELECT","ROLLBACK"]);
  const report = results[4];
  assert.equal(report.rowCount, 1);
  assert.ok(report.fields.every(field => field.dataTypeID === 20)); // COUNT returns int8
  assert.ok(Object.values(report.rows[0]).every(value => /^\d+$/.test(value)));
  return report.rows[0];
}

test("isolated reset review returns only counts and exposes uncertainty", async () => {
  const directory = mkdtempSync(join(tmpdir(), "reset-review-"));
  const env = { TEMP: directory, TMP: directory, TMPDIR: directory, TZ: "UTC" };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  try {
    await withCluster(directory, env, async ({ ECHELON_TEST_DATABASE_URL }) => {
      const client = new pg.Client({ connectionString: ECHELON_TEST_DATABASE_URL, ssl: false, connectionTimeoutMillis: 3000 });
      await client.connect();
      try {
        await client.query(fixture);
        const empty = await counters(client);
        const baseline = await counters(client, diagnostics);
        assert.ok(Object.values(baseline).every(value => value === "0"));
        assert.ok(Object.values(empty).every(value => value === "0"));
        await client.query(example);
        const expected = { ...empty, reset_commands:"2", distinct_targets:"1", reset_events:"2", unique_matches:"2",
          inconsistent_or_incomplete_payloads:"1", reported_cash_wipes:"1", reported_rewards_wipes:"1",
          accepted_stop_events:"1", stops_with_cash_credit:"1", stops_with_rewards_credit:"1",
          global_unsettled_stop_candidates:"1", target_intakes:"1", retained_stores:"1",
          production_or_unverified_stores:"1", retained_listings:"1", listings_with_external_identity:"1",
          ended_without_marketplace_timestamp:"1", sale_lines_seen_across_reset:"1", target_ledger_rows:"7",
          cash_wipe_marker_rows:"1", closure_forfeiture_rows:"1" };
        assert.deepEqual(await counters(client), expected);
        assert.deepEqual(await counters(client, diagnostics), { ...baseline, full_key_sets:"1",
          accepted_stopped:"1", stops_with_debit_reference:"1", stops_with_credit_reference:"1",
          unclassified_listings:"1" });
        await client.query(`
          UPDATE dropship_wallet_ledger SET amount_cents = 104 WHERE id = 3;
          INSERT INTO wms.orders VALUES (71,'oms','31');
          INSERT INTO wms.outbound_shipments VALUES (71,'shipped',NULL);
          INSERT INTO dropship_admin_config_commands VALUES
            (3,'key-C','2025-01-03',NULL,'admin',NULL,'dropship_vendor','11');
        `);
        assert.deepEqual(await counters(client), { ...expected, reset_commands:"3", incomplete_commands:"1",
          unique_matches:"1", stops_needing_ledger_review:"1", stops_with_shipment_evidence:"1" });
        // Keep all the original vendor's ledger activity while changing the event to a different intake.
        await client.query(`
          INSERT INTO dropship_order_intake VALUES
            (23,11,NULL,'accepted','marketplace_cancel_stopped','2024-12-31',51,'test-order');
          UPDATE dropship_audit_events SET entity_id='23',
            payload='{"omsOrderId":null,"refund":{"cashCents":0,"rewardsCents":0,"replayed":false}}' WHERE id=2;
          UPDATE dropship_audit_events SET payload=payload - 'wipedTestWalletCashCents' - 'wipedTestWalletRewardsCents'
            WHERE id=1;
          UPDATE dropship_vendor_listings SET id=61, store_connection_id=51 WHERE vendor_id=11;
          UPDATE dropship_listing_marketplace_sales SET listing_id=61,external_order_id='test-order';
          UPDATE dropship_store_connections SET provider_environment='production' WHERE id=51;
          INSERT INTO dropship_store_connections VALUES (53,11,'sandbox');
          INSERT INTO dropship_vendor_listings VALUES
            (11,'active','test-listing','offer',NULL,62,51), (11,'paused','test-listing','offer',NULL,63,53);
        `);
        assert.equal((await counters(client)).stops_without_ledger, "1");
        assert.deepEqual(await counters(client, diagnostics), { ...baseline, order_keys_without_wipe_keys:"1",
          accepted_stopped:"1", null_oms_link:"1", explicit_null_oms_in_audit:"1", zero_nonreplayed_refunds:"1",
          stops_with_sale:"1", production_listings:"2", sandbox_listings:"1", locally_active_offer_rows:"1",
          locally_nonended_offer_rows:"2", listings_with_sales:"1", rows_sharing_nonended_identity:"1" });
      } finally {
        await client.end();
      }
    });
  } finally {
    if (existsSync(join(directory, "data/postmaster.pid"))) throw new Error("Inspect running cluster in " + directory);
    rmSync(directory, { recursive: true, maxRetries: 3 });
  }
});
