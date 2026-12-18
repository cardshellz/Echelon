import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { withCluster } from "../../scripts/dropship-stage0/postgres.mjs";

const sql = readFileSync(new URL("../../scripts/dropship-reset-audit/stop-return.sql", import.meta.url), "utf8");

// Synthetic projections only. No application connections, migrations or operational data.
const schema = `
  CREATE SCHEMA dropship;
  CREATE SCHEMA oms;
  CREATE SCHEMA returns;
  SET search_path = dropship;
  CREATE TABLE dropship_audit_events (
    id integer PRIMARY KEY, vendor_id integer, entity_type text, entity_id text,
    event_type text, actor_type text, actor_id text, created_at timestamptz, payload jsonb
  );
  CREATE TABLE dropship_order_intake (
    id integer PRIMARY KEY, vendor_id integer, store_connection_id integer,
    received_at timestamptz, accepted_at timestamptz, external_order_id text, external_order_number text,
    source_order_id text, payload_hash text, oms_order_id bigint
  );
  CREATE TABLE dropship_rmas (
    id integer PRIMARY KEY, vendor_id integer, intake_id integer, store_connection_id integer,
    rma_number text, status text, requested_at timestamptz, updated_at timestamptz,
    oms_order_id bigint, received_at timestamptz, inspected_at timestamptz, credited_at timestamptz,
    no_inspection_evidence jsonb, idempotency_key text, request_hash text, channel_return_id text,
    channel_evidence jsonb, label_source text, return_tracking_number text, return_carrier text,
    return_expected_delivery_at timestamptz
  );
  CREATE TABLE dropship_rma_items (rma_id integer, source text, created_at timestamptz);
  CREATE TABLE dropship_rma_inspections (rma_id integer);
  CREATE TABLE dropship_carrier_claims (rma_id integer);
  CREATE TABLE dropship_insurance_pool_ledger (rma_id integer);
  CREATE TABLE dropship_wallet_ledger (vendor_id integer, reference_type text, reference_id text, metadata jsonb);
  CREATE TABLE dropship_rma_status_updates (
    rma_id integer, vendor_id integer, previous_status text, status text, actor_type text,
    actor_id text, created_at timestamptz, idempotency_key text, request_hash text, id integer GENERATED ALWAYS AS IDENTITY
  );
  CREATE TABLE dropship_admin_config_commands (
    entity_type text, entity_id text, command_type text, actor_type text, actor_id text,
    created_at timestamptz, completed_at timestamptz, idempotency_key text
  );
  CREATE TABLE oms.oms_orders (id bigint);
  CREATE TABLE returns.return_cases (id bigint, oms_order_id bigint);
  CREATE TABLE returns.return_case_vendor_settlements (return_case_id bigint);
`;

async function report(client) {
  const results = await client.query(sql);
  assert.deepEqual(results.map(result => result.command), ["BEGIN","SET","SET","SET","SET","SELECT","ROLLBACK"]);
  const result = results.at(-2);
  assert.equal(result.rowCount, 1);
  assert.equal(result.fields.length, 60);
  assert.equal(Object.keys(result.rows[0]).length, result.fields.length);
  assert.ok(result.fields.every(field => field.dataTypeID === 20)); // COUNT returns bigint
  assert.ok(Object.values(result.rows[0]).every(value => /^\d+$/.test(value)));
  return result.rows[0];
}

test("stop return uses bounded, read-only SQL", () => {
  assert.match(sql, /^BEGIN READ ONLY;$/m);
  assert.match(sql, /^SET LOCAL statement_timeout = '3s';$/m);
  assert.match(sql, /^SET LOCAL lock_timeout = '500ms';$/m);
  assert.match(sql, /^SET LOCAL search_path = pg_catalog;$/m);
  assert.match(sql, /^SET LOCAL row_security = off;$/m);
  assert.match(sql, /ROLLBACK;\s*$/);
});

test("stop return counts retained evidence per linked pair in disposable PostgreSQL", async t => {
  const directory = mkdtempSync(join(tmpdir(), "stop-return-"));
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
        await client.query(`
          INSERT INTO dropship_order_intake VALUES
            (21,11,31,'2026-01-01','2026-01-01','test-1','contest',NULL,NULL);
          INSERT INTO dropship_audit_events VALUES
            (1,11,'dropship_order_intake','21','order_accepted_stopped_by_qa_test_reset','admin',NULL,'2026-01-02',NULL),
            (2,11,'dropship_rma','41','rma_closed_by_qa_test_reset','admin',NULL,'2026-01-02',
             '{"previousStatus":"requested","status":"closed"}'),
            (3,12,'dropship_rma','41','rma_created','admin',NULL,'2026-01-01',NULL);
          INSERT INTO dropship_rmas VALUES
            (41,11,21,31,'smoke-1','closed','2026-01-01','2026-01-02'),
            (42,12,21,31,'smoke-2','closed','2026-01-01','2026-01-02');
          INSERT INTO dropship_rma_items VALUES (41,'legacy','2026-01-01'),(41,'legacy','2026-01-01');
          INSERT INTO dropship_rma_inspections VALUES (42);
          INSERT INTO dropship_admin_config_commands VALUES
            ('dropship_vendor','11','vendor_lifecycle_reset_test','admin',NULL,'2026-01-02','2026-01-02','example-key');
          INSERT INTO dropship_rma_status_updates VALUES (41,11,'requested','closed','admin',NULL,'2026-01-02',
            'qa-reset-rma-close:example-key:41', encode(sha256(convert_to('qa-reset-rma-close:example-key:41','UTF8')),'hex'));
        `);
        const marked = {
          ...empty, stop_events: "1", linked_pairs: "2", unverified_pairs: "1", owned_pairs: "1", same_store: "1",
          same_intake_accept_request_clock: "1", ordered_clocks: "1", closed_at_stop_clock: "1",
          marked_order_id: "1", marked_rma_number: "1", absent_intake_hash: "1", with_items: "1",
          same_clock_items: "1", reset_closure_audits: "1", matching_reset_closures: "1",
        };
        await t.test("same-clock marked pair, unrelated vendor and repeated item rows", async () => {
          assert.deepEqual(await report(client), marked);
        });

        await t.test("corrupt hash, different actor and ambiguous commands never verify a closure", async () => {
          await client.query("UPDATE dropship_rma_status_updates SET request_hash = repeat('0',64)");
          const unmatched = { ...marked, matching_reset_closures: "0" };
          assert.deepEqual(await report(client), unmatched);
          await client.query(`
            UPDATE dropship_rma_status_updates SET request_hash = encode(sha256(convert_to(idempotency_key,'UTF8')),'hex');
            UPDATE dropship_audit_events SET actor_id = 'other' WHERE id = 2;
          `);
          assert.deepEqual(await report(client), unmatched);
          await client.query(`
            UPDATE dropship_audit_events SET actor_id = NULL WHERE id = 2;
            INSERT INTO dropship_admin_config_commands VALUES
              ('dropship_vendor','11','vendor_lifecycle_reset_test','admin',NULL,'2026-01-02',NULL,'another-key');
          `);
          assert.deepEqual(await report(client), { ...unmatched, ambiguous_reset_commands: "1" });
        });

        await t.test("channel key, fulfillment, processing and independent settlement leads", async () => {
          await client.query(`
            UPDATE dropship_order_intake SET oms_order_id = 51, source_order_id = 'qa-1',
              external_order_number = 'Test', payload_hash = repeat('b',64);
            UPDATE dropship_rmas SET
              rma_number = 'RMA-CH-31-' || upper(left(encode(sha256(convert_to('31:fixture-1','UTF8')),'hex'),16)),
              channel_return_id = 'fixture-1', channel_evidence = '{"labelCostCents":0}', label_source = 'channel',
              return_tracking_number = 'simulated', return_carrier = 'simulated', received_at = '2026-01-01',
              idempotency_key = 'dropship:return-intake:31:fixture-1', request_hash = repeat('a',64),
              oms_order_id = 52, no_inspection_evidence = '{}' WHERE id = 41;
            INSERT INTO dropship_audit_events
              SELECT 4,11,'dropship_rma','41','rma_created_from_channel_return','system',NULL,requested_at,
                jsonb_build_object('rmaNumber',rma_number,'idempotencyKey',idempotency_key)
              FROM dropship_rmas WHERE id = 41;
            INSERT INTO dropship_audit_events VALUES
              (5,11,'dropship_order_intake','21','order_accepted','system',NULL,'2026-01-01');
            INSERT INTO dropship_rma_status_updates VALUES (41,11,'requested','in_transit','system',NULL,'2026-01-01');
            INSERT INTO dropship_rma_items VALUES (41,'manual_exception','2026-01-01');
            INSERT INTO dropship_rma_inspections VALUES (41);
            INSERT INTO dropship_carrier_claims VALUES (41);
            INSERT INTO dropship_insurance_pool_ledger VALUES (41);
            INSERT INTO dropship_wallet_ledger VALUES
              (11,'dropship_rma','41:credit',NULL),(11,'dropship_rma','41:fee',NULL),(12,'other','other','{"rmaId":41}');
            INSERT INTO oms.oms_orders VALUES (52);
            INSERT INTO returns.return_cases VALUES (61,52);
            INSERT INTO returns.return_case_vendor_settlements VALUES (61);
          `);
          assert.deepEqual(await report(client), {
            ...marked, marked_order_number: "1", marked_source_id: "1", marked_rma_number: "0", marked_channel_case: "1",
            absent_intake_hash: "0", keyed_return: "1", channel_key_pair: "1", channel_cases: "1",
            stored_channel_evidence: "1", label_sources: "1", label_cost_fields: "1", tracking_numbers: "1",
            shipping_details: "1", received_clocks: "1", received_at_request_clock: "1", no_inspection_records: "1", manual_item_exceptions: "1",
            inspections: "1", claims: "1", pool_entries: "1", wallet_entries: "1", wallet_owner_conflicts: "1",
            intake_oms_links: "1", return_oms_links: "1", conflicting_oms: "1", retained_oms: "1",
            acceptance_audits: "1", oms_settlement_leads: "1", channel_creation_audits: "1", matching_creation_keys: "1",
            ambiguous_reset_commands: "1", matching_reset_closures: "0", other_rma_audits: "1", updates_before_stop: "1", updates_without_unique_status_audit: "1",
          });
        });

        await t.test("separate clocks, a keyed admin receipt before stop and another keyed update after it", async () => {
          await client.query(`
            UPDATE dropship_rmas SET received_at = '2026-01-01T01:00Z', inspected_at = '2026-01-01T02:00Z',
              credited_at = '2026-01-03' WHERE id = 41;
            INSERT INTO dropship_rma_status_updates VALUES
              (41,11,'in_transit','received','admin','reviewer','2026-01-01T01:00Z','before-key'),
              (41,11,'received','inspecting','admin','reviewer','2026-01-03','after-key');
            INSERT INTO dropship_audit_events
              SELECT 100+id,vendor_id,'dropship_rma',rma_id::text,'rma_status_updated',actor_type,actor_id,created_at,
                jsonb_build_object('statusUpdateId',id,'previousStatus',previous_status,'status',status,
                                   'idempotencyKey',idempotency_key)
              FROM dropship_rma_status_updates WHERE actor_id = 'reviewer';
          `);
          const counts = await report(client);
          assert.equal(counts.received_clocks, "1");
          assert.equal(counts.inspected_clocks, "1");
          assert.equal(counts.credited_clocks, "1");
          assert.equal(counts.received_at_request_clock, "0");
          assert.equal(counts.keyed_updates_before_stop, "1");
          assert.equal(counts.keyed_updates_after_stop, "1");
          assert.equal(counts.received_update_at_clock, "1");
          assert.equal(counts.keyed_admin_received_before_stop, "1");
          assert.equal(counts.keyed_system_received_before_stop, "0");
          await client.query(`
            UPDATE dropship_rma_status_updates SET idempotency_key = 'different' WHERE idempotency_key = 'before-key';
            UPDATE dropship_audit_events SET actor_id = 'different' WHERE payload->>'idempotencyKey' = 'after-key';
          `);
          const conflicts = await report(client);
          assert.equal(conflicts.keyed_admin_received_before_stop, "0");
          assert.equal(conflicts.keyed_updates_before_stop, "0");
          assert.equal(conflicts.keyed_updates_after_stop, "0");
          assert.equal(conflicts.updates_after_stop, "1");
        });

        await t.test("missing intake owner, malformed audit and second RMA stay distinct", async () => {
          await client.query(`
            INSERT INTO dropship_audit_events VALUES
              (6,12,'dropship_order_intake','21','order_accepted_stopped_by_qa_test_reset','admin',NULL,'2026-01-02',NULL),
              (7,11,'dropship_order_intake','_%','order_accepted_stopped_by_qa_test_reset','admin',NULL,'2026-01-02',NULL),
              (8,11,'dropship_rma','43','rma_created','admin',NULL,'2026-01-03','{}');
            INSERT INTO dropship_rmas VALUES (43,11,21,NULL,'RMA-00000001','requested','2026-01-03','2026-01-03');
          `);
          const counts = await report(client);
          assert.equal(counts.stop_events, "3");
          assert.equal(counts.linked_pairs, "6");
          assert.equal(counts.unverified_pairs, "4");
          assert.equal(counts.owned_pairs, "2");
          assert.equal(counts.sequence_shaped_number, "1");
          assert.equal(counts.missing_return_store, "1");
          assert.equal(counts.ordered_clocks, "1");
          assert.equal(counts.creation_audits, "1");
          assert.equal(counts.matching_creation_keys, "1");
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
