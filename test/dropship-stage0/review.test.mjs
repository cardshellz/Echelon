import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { withCluster } from "../../scripts/dropship-stage0/postgres.mjs";

const followUp = readFileSync(new URL("../../scripts/dropship-reset-audit/follow-up.sql", import.meta.url), "utf8");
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
  CREATE TABLE dropship_order_acceptance_stages (
    vendor_id integer, intake_id integer, oms_order_id bigint, warehouse_id integer,
    wms_order_id integer, submitted_idempotency_key text
  );
  CREATE TABLE dropship_order_acceptance_claim_attempts (
    intake_id integer, oms_order_id bigint, warehouse_id integer, wms_order_id integer, state text
  );
  CREATE TABLE dropship_order_economics_snapshots (vendor_id integer, intake_id integer, oms_order_id bigint);
  CREATE TABLE dropship_listing_previous_marketplace_ids (vendor_id integer);
  CREATE TABLE oms.oms_orders (id bigint, status text, shipped_at timestamptz);
  CREATE TABLE wms.orders (id integer, source text, oms_fulfillment_order_id text);
  CREATE TABLE wms.outbound_shipments (
    order_id integer, status text, shipped_at timestamp, delivered_at timestamp, voided_at timestamp
  );
  CREATE TABLE dropship_wallet_ledger (
    id integer, vendor_id integer, wallet_account_id integer, currency text, type text, status text,
    amount_cents bigint, reference_type text, reference_id text, idempotency_key text,
    created_at timestamptz, external_transaction_id text, metadata jsonb
  );
  CREATE TABLE dropship_wallet_accounts (
    vendor_id integer, available_balance_cents bigint, pending_balance_cents bigint, rewards_balance_cents bigint
  );
  CREATE TABLE dropship_rmas (vendor_id integer, status text);
  CREATE TABLE dropship_store_connections (id integer, vendor_id integer, provider_environment text, last_order_sync_at timestamptz);
  CREATE TABLE dropship_vendor_listings (
    vendor_id integer, status text, external_listing_id text, external_offer_id text, marketplace_ended_at timestamptz,
    id integer, store_connection_id integer
  );
  CREATE TABLE dropship_listing_end_requests (
    vendor_id integer, state text, withdraw_returned_at timestamptz, store_connection_id integer,
    listing_id integer, withdraw_requested_at timestamptz
  );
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
        const followUpBaseline = await counters(client, followUp);
        assert.equal(Object.keys(followUpBaseline).length, 22);
        assert.ok(Object.values(followUpBaseline).every(value => value === "0"));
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
        await checkFollowUp(client, followUpBaseline);
      } finally {
        await client.end();
      }
    });
  } finally {
    if (existsSync(join(directory, "data/postmaster.pid"))) throw new Error("Inspect running cluster in " + directory);
    rmSync(directory, { recursive: true, maxRetries: 3 });
  }
});

async function checkFollowUp(client, empty) {
  // The intake's OMS link is absent. Two claims survive, including an earlier
  // released attempt no longer pointed to by the stage. Only that attempt shipped.
  await client.query(`
    INSERT INTO dropship_order_acceptance_stages VALUES (11,23,41,51,82,'test-submission');
    INSERT INTO dropship_order_economics_snapshots VALUES (11,23,41), (12,23,42);
    INSERT INTO oms.oms_orders VALUES (41,'cancelled');
    INSERT INTO dropship_order_acceptance_claim_attempts VALUES
      (23,41,51,81,'released'), (23,41,51,82,'finalized'), (23,41,52,83,'released'), (23,42,51,84,'released');
    INSERT INTO wms.orders VALUES (81,'oms','41'), (82,'oms','41');
    INSERT INTO wms.outbound_shipments VALUES (81,'voided','2025-01-01',NULL,'2025-01-02');
    INSERT INTO dropship_wallet_ledger
      (id,vendor_id,wallet_account_id,currency,type,status,amount_cents,reference_type,reference_id,idempotency_key)
    SELECT id,11,41,'USD',kind,'settled',-1,ref,'23',
      'order:23:' || left(encode(sha256(convert_to('test-submission','UTF8')), 'hex'), 32) || suffix
    FROM (VALUES (9,'order_debit','order_intake',''),
                 (10,'rewards_spent','order_intake_rewards',':rewards'),
                 (11,'advance_fee','order_intake_advance_fee',':advance-fee')) x(id,kind,ref,suffix);
    INSERT INTO dropship_listing_end_requests VALUES
      (11,'superseded',NULL,51,61,'2025-01-01'), (11,'superseded',NULL,53,61,'2025-01-01');
    UPDATE dropship_store_connections SET last_order_sync_at='2025-01-03' WHERE id=51;
    INSERT INTO dropship_listing_marketplace_sales VALUES
      (51,'2025-01-02','2025-01-02',61), (51,'2025-01-04','2025-01-04',61),
      (53,'2025-01-04','2025-01-04',61), (51,'2025-01-04','2025-01-04',62);
  `);
  const linked = {
    ...empty, stop_events:"1", stops_with_alternate_oms:"1", stops_with_retained_oms:"1",
    linked_claim_attempts:"2", stops_with_wms_link:"1", stops_with_shipment_rows:"1",
    stops_with_dispatch_evidence:"1", stops_with_void_evidence:"1", stops_with_owned_debit_key:"1",
    identified_ends_without_timestamp:"1", ends_without_later_cursor:"1", ends_with_unanswered_withdrawal:"1",
    sale_lines_after_first_reset:"2", sale_lines_after_last_reset:"1", sale_lines_crossing_last_reset:"1",
  };
  assert.deepEqual(await counters(client, followUp), linked);
  await client.query(`
    UPDATE dropship_order_acceptance_stages SET wms_order_id=NULL;
    UPDATE dropship_order_economics_snapshots SET oms_order_id=42 WHERE vendor_id=11;
    UPDATE wms.orders SET oms_fulfillment_order_id=NULL WHERE id=81;
    UPDATE dropship_wallet_ledger SET reference_id='21' WHERE id=9;
    UPDATE dropship_wallet_ledger SET status='pending' WHERE id=10;
    UPDATE dropship_wallet_ledger SET idempotency_key='order:23:' || repeat('b',32) || ':advance-fee' WHERE id=11;
    INSERT INTO dropship_wallet_ledger VALUES
      (12,12,42,'USD','order_debit','settled',-1,'order_intake','22','order:23:' || repeat('a',32));
    UPDATE dropship_listing_end_requests SET withdraw_returned_at='2025-01-04' WHERE store_connection_id=51;
    UPDATE dropship_store_connections SET last_order_sync_at='2025-01-04' WHERE id=51;
  `);
  assert.deepEqual(await counters(client, followUp), {
    ...linked, stops_with_conflicting_oms:"1", stops_with_unverified_wms:"1", stops_with_other_owner_key:"1",
    stops_with_debit_reference_mismatch:"1", stops_with_invalid_debit_state:"1", stops_with_stage_digest_mismatch:"1",
    ends_without_later_cursor:"0", ends_with_unanswered_withdrawal:"0",
  });
  // A mismatched store must never contribute sales or a successful cursor.
  // Malformed and longer keys must not match, even without an intake or a stage.
  await client.query(`
    UPDATE dropship_store_connections SET vendor_id=12 WHERE id=51;
    UPDATE dropship_audit_events SET entity_id='9' WHERE id=2;
    INSERT INTO dropship_wallet_ledger VALUES
      (13,11,41,'USD','order_debit','settled',-1,'order_intake','9','order:9:' || repeat('a',32) || ':unexpected'),
      (14,11,41,'USD','order_debit','settled',-1,'order_intake','99','order:99:' || repeat('a',32)),
      (15,11,41,'USD','order_debit','settled',-1,'order_intake','9','order:9:' || repeat('a',31));
  `);
  const unlinked = { ...empty, stop_events:"1", identified_ends_without_timestamp:"1",
    ends_without_owned_store:"1", ends_without_later_cursor:"1" };
  assert.deepEqual(await counters(client, followUp), unlinked);
  await client.query("UPDATE dropship_wallet_ledger SET idempotency_key='order:9:' || repeat('a',32) WHERE id=15");
  assert.deepEqual(await counters(client, followUp), { ...unlinked, stops_with_owned_debit_key:"1" });
  await client.query("UPDATE dropship_audit_events SET entity_id='(9|99)' WHERE id=2");
  assert.deepEqual(await counters(client, followUp), unlinked);
}
