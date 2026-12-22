import { resolve } from "node:path";
import { config } from "dotenv";
import pg, { type Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DropshipMarketplaceOrderCancellationProviderRouter } from "../../infrastructure/dropship-marketplace-order-cancellation.providers";
import { EbayDropshipOrderCancellationProvider } from "../../infrastructure/dropship-ebay-order-cancellation.provider";
import { PgDropshipOrderIntakeRepository } from "../../infrastructure/dropship-order-intake.repository";
import { DropshipOrderIntakeService } from "../../application/dropship-order-intake-service";
import { PgDropshipOrderOpsRepository } from "../../infrastructure/dropship-order-ops.repository";
import { DropshipError } from "../../domain/errors";
import { PgDropshipEbayOrderIntakeRepository } from "../../infrastructure/dropship-ebay-order-intake.repository";
import { PgDropshipNotificationRepository } from "../../infrastructure/dropship-notification.repository";
import { PgDropshipOrderIntakeHealthRepository } from "../../infrastructure/dropship-order-intake-health.repository";
import { PgDropshipStoreConnectionRepository } from "../../infrastructure/dropship-store-connection.repository";
import { PgDropshipOrderCancellationRepository } from "../../infrastructure/dropship-order-cancellation.repository";
import { hasOpenStoreSetupBlockers } from "../../infrastructure/dropship-store-setup-blockers";
import {
  DropshipOrderCancellationService,
  NON_DROPSHIP_LINES_CANCELLATION_CODE,
} from "../../application/dropship-order-cancellation-service";
import type { DropshipMarketplaceOrderCancellationRequest } from "../../application/dropship-marketplace-order-cancellation-provider";
import type { DropshipOrderIntakeHealthPolicy } from "../../domain/dropship-order-intake-health";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));
config({ path: resolve(process.cwd(), ".env.test") });
const testUrl = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const describeDatabase = testUrl && disposable ? describe : describe.skip;

const now = new Date("2026-10-02T12:00:00.000Z");
const lastSuccess = new Date("2026-10-01T23:17:29.000Z");
const policy: DropshipOrderIntakeHealthPolicy = {
  degradedAfterFailures: 2,
  stoppedAfterFailures: 6,
  degradedAfterMs: 15 * 60_000,
  stoppedAfterMs: 30 * 60_000,
};

/**
 * The incident this guards: a vendor's eBay store stopped taking dropship
 * orders after its intake failed on an order that was not dropship at all, and
 * stayed stopped because a stopped intake made the store "attention_required",
 * which the poll skipped. These run the real SQL against PostgreSQL.
 */
describeDatabase.sequential("eBay dropship order intake store selection and recovery (PostgreSQL)", () => {
  const schema = `dropship_intake_recovery_${process.pid}`;
  let pool: pg.Pool | undefined;
  let created = false;
  let intakeRepository: PgDropshipEbayOrderIntakeRepository;
  let healthRepository: PgDropshipOrderIntakeHealthRepository;
  let cancellationRepository: PgDropshipOrderCancellationRepository;
  // The catalog tables the poll reads custom labels from (eBay sync-back plan v4 §7.3) live in the same isolated schema.
  const qualify = (sql: string) => sql.replaceAll("dropship.", `"${schema}".`).replaceAll("catalog.", `"${schema}".`).replaceAll("channels.", `"${schema}".`);

  beforeAll(async () => {
    if (!testUrl || !disposable || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(testUrl)) {
      throw new Error("Order intake recovery tests require a distinct explicitly disposable PostgreSQL database.");
    }
    if (!/^dropship_intake_recovery_\d+$/.test(schema)) throw new Error("Invalid isolated intake recovery schema.");
    pool = new pg.Pool({ connectionString: testUrl, max: 4, connectionTimeoutMillis: 3_000,
      ssl: /localhost|127\.0\.0\.1/.test(testUrl) ? false : { rejectUnauthorized: true } });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    await pool.query(qualify(`
      CREATE TABLE channels.channels (id int PRIMARY KEY, name text, type text, provider text, status text);
      INSERT INTO channels.channels VALUES (1, 'Dropship OMS', 'internal', 'manual', 'active');
      CREATE TABLE dropship.dropship_vendors (id int PRIMARY KEY, status text, standing_reason text, entitlement_status text);
      INSERT INTO dropship.dropship_vendors VALUES (10, 'active', NULL, 'active');
      CREATE TABLE dropship.dropship_store_connections (
        id integer PRIMARY KEY, vendor_id integer NOT NULL, platform varchar(30) NOT NULL,
        external_display_name varchar(255), shop_domain varchar(255), external_account_id text, config jsonb,
        access_token_ref text, refresh_token_ref text,
        provider_environment text, external_account_identity_scheme text, external_account_verified_at timestamptz,
        token_expires_at timestamptz, disconnect_reason text, disconnected_at timestamptz, grace_ends_at timestamptz,
        last_inventory_sync_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
        status varchar(30) NOT NULL, setup_status varchar(30) NOT NULL DEFAULT 'pending',
        last_sync_at timestamptz, last_order_sync_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE dropship.dropship_vendor_listings (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        vendor_id integer NOT NULL, store_connection_id integer NOT NULL,
        product_variant_id integer NOT NULL, platform varchar(30) NOT NULL,
        external_listing_id varchar(255), status varchar(40) NOT NULL DEFAULT 'not_listed',
        UNIQUE (store_connection_id, product_variant_id)
      );
      CREATE TABLE dropship.dropship_listing_previous_marketplace_ids (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, listing_id integer NOT NULL, vendor_id integer NOT NULL,
        store_connection_id integer NOT NULL, external_listing_id varchar(255) NOT NULL
      );
      CREATE TABLE catalog.products (id integer PRIMARY KEY, sku varchar(100));
      CREATE TABLE catalog.product_variants (id integer PRIMARY KEY, product_id integer NOT NULL, sku varchar(100));
      CREATE TABLE dropship.dropship_store_setup_checks (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        vendor_id integer NOT NULL, store_connection_id integer, check_key varchar(100) NOT NULL,
        status varchar(30) NOT NULL, severity varchar(20) NOT NULL, message text, details jsonb,
        last_checked_at timestamptz, resolved_at timestamptz,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
      );
      CREATE UNIQUE INDEX setup_check_identity ON dropship.dropship_store_setup_checks
        (store_connection_id, check_key) WHERE store_connection_id IS NOT NULL;
      CREATE TABLE dropship.dropship_store_order_intake_health (
        store_connection_id integer PRIMARY KEY, mode varchar(20) NOT NULL, status varchar(20) NOT NULL,
        consecutive_failures integer NOT NULL DEFAULT 0,
        last_attempt_at timestamptz, last_success_at timestamptz, last_failure_at timestamptz,
        last_failure_code varchar(100), last_failure_message text,
        status_changed_at timestamptz NOT NULL, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
      );
      CREATE TABLE dropship.dropship_notification_events (
        id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, vendor_id int, event_type text, channel text, critical boolean,
        title text, message text, payload jsonb, status text, delivered_at timestamptz, read_at timestamptz,
        idempotency_key text, request_hash text, created_at timestamptz, UNIQUE (idempotency_key, channel)
      );
      CREATE TABLE dropship.dropship_notification_preferences (
        id int PRIMARY KEY, vendor_id int, event_type text, critical boolean, email_enabled boolean,
        in_app_enabled boolean, sms_enabled boolean, webhook_enabled boolean, created_at timestamptz, updated_at timestamptz
      );
      CREATE TABLE dropship.dropship_audit_events (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        vendor_id integer, store_connection_id integer, entity_type varchar(80) NOT NULL,
        entity_id varchar(255), event_type varchar(120) NOT NULL, actor_type varchar(40) NOT NULL,
        actor_id varchar(255), severity varchar(20) NOT NULL, payload jsonb, created_at timestamptz NOT NULL
      );
      CREATE TABLE dropship.dropship_unmatched_marketplace_orders (store_connection_id int, status text);
      CREATE TABLE dropship.dropship_order_economics_snapshots (intake_id int, total_debit_cents bigint, currency text);
      CREATE TABLE dropship.dropship_order_intake (
        accepted_at timestamptz, marketplace_cancelled_at timestamptz, payment_hold_expires_at timestamptz,
        id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, vendor_id integer NOT NULL, store_connection_id integer NOT NULL,
        channel_id int, payload_hash text, received_at timestamptz,
        platform varchar(30) NOT NULL, external_order_id varchar(255) NOT NULL,
        external_order_number varchar(255), source_order_id varchar(255),
        status varchar(30) NOT NULL, rejection_reason text, cancellation_status varchar(60),
        raw_payload jsonb, normalized_payload jsonb, oms_order_id bigint,
        cancellation_attempt_count integer NOT NULL DEFAULT 0,
        next_cancellation_attempt_at timestamptz,
        updated_at timestamptz NOT NULL
      );
      CREATE TABLE dropship.dropship_order_acceptance_stages (
        intake_id integer PRIMARY KEY,
        oms_order_id bigint NOT NULL,
        state varchar(30) NOT NULL
      );
      CREATE TABLE dropship.dropship_wallet_ledger (
        vendor_id int, currency text, amount_cents bigint,
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        reference_type varchar(80),
        reference_id varchar(255),
        type varchar(40) NOT NULL,
        status varchar(30) NOT NULL
      );
    `));
    const scopedPool = makeScopedPool(pool, qualify);
    intakeRepository = new PgDropshipEbayOrderIntakeRepository(scopedPool);
    healthRepository = new PgDropshipOrderIntakeHealthRepository(scopedPool);
    cancellationRepository = new PgDropshipOrderCancellationRepository(scopedPool);
  });

  beforeEach(async () => {
    await pool!.query(qualify(`TRUNCATE dropship.dropship_listing_previous_marketplace_ids, catalog.product_variants, catalog.products,
      dropship.dropship_store_connections, dropship.dropship_vendor_listings,
      dropship.dropship_store_setup_checks, dropship.dropship_store_order_intake_health,
      dropship.dropship_audit_events, dropship.dropship_order_acceptance_stages,
      dropship.dropship_notification_events, dropship.dropship_notification_preferences,
      dropship.dropship_unmatched_marketplace_orders, dropship.dropship_order_economics_snapshots,
      dropship.dropship_wallet_ledger, dropship.dropship_order_intake RESTART IDENTITY`));
  });

  afterAll(async () => {
    if (created && pool) await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await pool?.end();
  });

  it("polls ready stores with every listing each one published", async () => {
    await insertStore({ id: 22, vendorId: 10, setupStatus: "ready", lastOrderSyncAt: lastSuccess });
    // Two SKU variants on one eBay listing, an ended listing, a not-yet-listed
    // row, a blank id, and a row that names another vendor.
    await insertListing({ vendorId: 10, storeConnectionId: 22, variantId: 1, externalListingId: "168741367796", status: "active" });
    await insertListing({ vendorId: 10, storeConnectionId: 22, variantId: 2, externalListingId: "168741367796", status: "active" });
    await insertListing({ vendorId: 10, storeConnectionId: 22, variantId: 3, externalListingId: "111000111000", status: "ended" });
    await insertListing({ vendorId: 10, storeConnectionId: 22, variantId: 4, externalListingId: null, status: "not_listed" });
    await insertListing({ vendorId: 10, storeConnectionId: 22, variantId: 5, externalListingId: "  ", status: "failed" });
    await insertListing({ vendorId: 99, storeConnectionId: 22, variantId: 6, externalListingId: "999999999999", status: "active" });
    // Not polled: an order recorded for a store that is not ready is rejected.
    await insertStore({ id: 23, vendorId: 11, setupStatus: "attention_required" });
    await insertStore({ id: 25, vendorId: 13, status: "needs_reauth", setupStatus: "ready" });
    await insertStore({ id: 24, vendorId: 12, setupStatus: "ready" });
    // eBay sync-back (plan v4 §7.3): the ended listing had another item number before a relist, and every
    // size has a custom label (size 4 has none of its own and uses its product's).
    await pool!.query(qualify(`INSERT INTO dropship.dropship_listing_previous_marketplace_ids
      (listing_id, vendor_id, store_connection_id, external_listing_id) VALUES (3, 10, 22, '100000000001'), (6, 99, 22, '900000000009')`));
    await pool!.query(qualify(`INSERT INTO catalog.products (id, sku) VALUES (1, 'ENV');
      INSERT INTO catalog.product_variants (id, product_id, sku) VALUES (1, 1, 'SKU-1'), (2, 1, 'SKU-2'), (3, 1, 'SKU-3'), (4, 1, NULL),
        (5, 1, 'SKU-5'), (6, 1, 'SKU-6')`));

    const connections = await intakeRepository.listPollableStoreConnections({ limit: 25 });

    expect(connections).toEqual([
      {
        vendorId: 12,
        storeConnectionId: 24,
        platform: "ebay",
        lastOrderSyncAt: null,
        dropshipListingIds: [],
        itemNumbers: [],
        listingSkus: [],
      },
      {
        vendorId: 10,
        storeConnectionId: 22,
        platform: "ebay",
        lastOrderSyncAt: lastSuccess,
        dropshipListingIds: ["100000000001", "111000111000", "168741367796"],
        // The current numbers first, so a number a listing has now wins over one another listing had.
        itemNumbers: [
          { listingId: 3, externalListingId: "111000111000" },
          { listingId: 1, externalListingId: "168741367796" },
          { listingId: 2, externalListingId: "168741367796" },
          { listingId: 3, externalListingId: "100000000001" },
        ],
        // Only published listings (a not-listed size and a blank id have no eBay listing to copy).
        listingSkus: [
          { listingId: 1, sku: "SKU-1" },
          { listingId: 2, sku: "SKU-2" },
          { listingId: 3, sku: "SKU-3" },
        ],
      },
    ]);
  });

  it("does not let the intake health check block a store, while every other open blocker still does", async () => {
    await insertStore({ id: 22, vendorId: 10, setupStatus: "ready" });
    await insertStoppedHealth(22, 10);
    await insertStore({ id: 23, vendorId: 11, setupStatus: "ready" });
    await insertStoppedHealth(23, 11);
    await insertCheck({ storeConnectionId: 23, vendorId: 11, checkKey: "post_connect_setup", status: "failed", severity: "blocker" });
    // A warning and a resolved blocker do not block a store.
    await insertStore({ id: 26, vendorId: 14, setupStatus: "ready" });
    await insertCheck({ storeConnectionId: 26, vendorId: 14, checkKey: "store_auth_health", status: "failed", severity: "warning" });
    await insertCheck({ storeConnectionId: 26, vendorId: 14, checkKey: "post_connect_setup", status: "failed", severity: "blocker", resolvedAt: now });

    const client = await pool!.connect();
    try {
      const scoped = {
        query: (sql: string, values?: unknown[]) => client.query(qualify(sql), values),
      } as unknown as PoolClient;
      expect(await hasOpenStoreSetupBlockers(scoped, 22)).toBe(false);
      expect(await hasOpenStoreSetupBlockers(scoped, 23)).toBe(true);
      expect(await hasOpenStoreSetupBlockers(scoped, 26)).toBe(false);
    } finally {
      client.release();
    }
  });

  it("puts a store held only by its stopped intake back to ready before the poll lists stores, with an audit event", async () => {
    // The incident: stopped intake left the store "attention_required".
    await insertStore({ id: 22, vendorId: 10, setupStatus: "attention_required", lastOrderSyncAt: lastSuccess });
    await insertStoppedHealth(22, 10);
    await insertListing({ vendorId: 10, storeConnectionId: 22, variantId: 1, externalListingId: "168741367796", status: "active" });
    // Each of these stays as it is.
    await insertStore({ id: 23, vendorId: 11, setupStatus: "attention_required" });
    await insertStoppedHealth(23, 11);
    await insertCheck({ storeConnectionId: 23, vendorId: 11, checkKey: "post_connect_setup", status: "failed", severity: "blocker" });
    await insertStore({ id: 25, vendorId: 13, status: "needs_reauth", setupStatus: "attention_required" });
    await insertStoppedHealth(25, 13);
    await insertStore({ id: 26, vendorId: 14, setupStatus: "attention_required" });
    await insertStore({ id: 27, vendorId: 15, setupStatus: "pending" });
    await insertStoppedHealth(27, 15);

    const restored = await healthRepository.restoreStoresHeldOnlyByOrderIntakeHealth({ platform: "ebay", limit: 25, now });

    expect(restored.map((store) => store.storeConnectionId)).toEqual([22]);
    expect(await rows(`SELECT id, setup_status FROM dropship.dropship_store_connections ORDER BY id`)).toEqual([
      { id: 22, setup_status: "ready" },
      { id: 23, setup_status: "attention_required" },
      { id: 25, setup_status: "attention_required" },
      { id: 26, setup_status: "attention_required" },
      { id: 27, setup_status: "pending" },
    ]);
    // The health check itself is untouched: only a successful poll clears it.
    expect(await one(`SELECT status, severity, resolved_at FROM dropship.dropship_store_setup_checks
      WHERE store_connection_id = 22 AND check_key = 'order_intake_health'`))
      .toEqual({ status: "failed", severity: "blocker", resolved_at: null });
    expect(await rows(`SELECT store_connection_id, entity_type, event_type, actor_type, actor_id, severity, payload
      FROM dropship.dropship_audit_events ORDER BY id`)).toEqual([{
      store_connection_id: 22,
      entity_type: "dropship_store_connection",
      event_type: "store_setup_status_restored",
      actor_type: "system",
      actor_id: "dropship_order_intake_health",
      severity: "info",
      payload: {
        previousSetupStatus: "attention_required",
        setupStatus: "ready",
        reason: "order_intake_health_does_not_block",
        healthStatus: "stopped",
        consecutiveFailures: 21,
        lastFailureCode: "DROPSHIP_EBAY_ORDER_MONEY_INVALID",
      },
    }]);

    // Now the poll picks it up, and a second run changes nothing more.
    expect((await intakeRepository.listPollableStoreConnections({ limit: 25 })).map((store) => store.storeConnectionId))
      .toEqual([22]);
    expect(await healthRepository.restoreStoresHeldOnlyByOrderIntakeHealth({ platform: "ebay", limit: 25, now })).toEqual([]);
    expect(await rows(`SELECT 1 FROM dropship.dropship_audit_events`)).toHaveLength(1);
  });

  it("persists a single incident through concurrent successes and waits for delayed orders and their debits", async () => {
    await insertStore({ id: 22, vendorId: 10, setupStatus: "ready", lastOrderSyncAt: lastSuccess });
    const store = { vendorId: 10, storeConnectionId: 22, platform: "ebay", mode: "poll" as const, policy };
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
    const fail = (minutes: number) => healthRepository.recordPollFailed({
      ...store, now: at(minutes), failureCode: "UNAVAILABLE", failureMessage: "Synthetic outage",
    });
    const succeed = (minutes: number) => healthRepository.recordPollSucceeded({
      ...store, now: at(minutes), syncedThrough: at(minutes),
    });
    await fail(0);
    const outage = await fail(30);
    expect(outage.transition.current.incident).toMatchObject({
      startedMs: now.getTime(), statusDue: true, emailDue: true, reconciled: false,
    });
    await pool!.query(qualify(`INSERT INTO dropship.dropship_unmatched_marketplace_orders VALUES (22, 'open'), (99, 'open')`));
    const sameCheck = await Promise.all([succeed(35), succeed(35)]);
    for (const result of sameCheck) expect(result.transition.current.incident?.successfulChecks).toBe(1);
    expect((await succeed(40)).transition.current.incident).toMatchObject({ successfulChecks: 2, reconciled: false });
    expect(await one(`SELECT status, resolved_at FROM dropship.dropship_store_setup_checks
      WHERE store_connection_id = 22 AND check_key = 'order_intake_health'`))
      .toEqual({ status: "failed", resolved_at: null });

    await pool!.query(qualify(`UPDATE dropship.dropship_unmatched_marketplace_orders SET status = 'resolved' WHERE store_connection_id = 22;
      INSERT INTO dropship.dropship_order_intake
        (id, vendor_id, store_connection_id, platform, external_order_id, status, accepted_at, updated_at)
        VALUES (50, 10, 22, 'ebay', 'delayed', 'accepted', '2026-10-02T12:39:00Z', '2026-10-02T12:39:00Z');
      INSERT INTO dropship.dropship_order_economics_snapshots VALUES (50, 1200, 'USD')`));
    expect((await succeed(45)).transition.current.incident?.reconciled).toBe(false);
    await pool!.query(qualify(`INSERT INTO dropship.dropship_wallet_ledger
      (vendor_id, currency, amount_cents, reference_type, reference_id, type, status)
      VALUES (10, 'USD', -1200, 'order_intake', '50', 'order_debit', 'settled')`));
    expect((await succeed(50)).transition.current.incident?.reconciled).toBe(true);
    // Simulate exit after persisting recovery, before the notification insert.
    const replay = await succeed(52);
    expect(replay.transition.current.incident).toMatchObject({ startedMs: now.getTime(), reconciled: true });
    const notices = new PgDropshipNotificationRepository(makeScopedPool(pool!, qualify));
    const insert = (channel: "email" | "in_app") => notices.send({
      vendorId: 10, eventType: "dropship_order_intake_recovered", critical: false, channels: [channel],
      title: "Recovered", payload: { storeConnectionId: 22, startedAt: now.toISOString() },
      idempotencyKey: `order-intake-health:22:${now.getTime()}:${channel}:resolved`,
      now: at(52), requestHash: "a".repeat(64),
    });
    const attempts = await Promise.all([insert("email"), insert("email")]);
    expect(attempts.filter(attempt => !attempt.idempotentReplay)).toHaveLength(1);
    expect((await fail(55)).transition.current.incident).toMatchObject({
      startedMs: at(55).getTime(), statusDue: false, emailDue: false, reconciled: false,
    });
    // Late work for the old generation cannot notify or erase the relapse.
    expect((await insert("in_app")).events).toEqual([]);
    await healthRepository.completeResolution({ ...store, startedMs: now.getTime() });
    expect((await succeed(60)).transition.current.incident).toMatchObject({ startedMs: at(55).getTime() });
    expect((await succeed(65)).transition.current.incident?.reconciled).toBe(true);
    await healthRepository.completeResolution({ ...store, startedMs: at(55).getTime() });
    expect((await succeed(70)).transition.current.incident).toBeNull();
    expect(await rows(`SELECT channel, status FROM dropship.dropship_notification_events`))
      .toEqual([{ channel: "email", status: "pending" }]);
  });

  it("clears the intake check on the first successful poll and leaves the setup status alone", async () => {
    await insertStore({ id: 22, vendorId: 10, setupStatus: "ready", lastOrderSyncAt: lastSuccess });
    await insertStoppedHealth(22, 10);

    const result = await healthRepository.recordPollSucceeded({
      vendorId: 10, storeConnectionId: 22, platform: "ebay", mode: "poll",
      syncedThrough: now, now, policy,
    });

    expect(result.transition).toMatchObject({ previousStatus: "stopped", current: { status: "healthy" } });
    expect(await one(`SELECT setup_status, last_order_sync_at FROM dropship.dropship_store_connections WHERE id = 22`))
      .toEqual({ setup_status: "ready", last_order_sync_at: now });
    expect(await one(`SELECT status, severity, resolved_at FROM dropship.dropship_store_setup_checks
      WHERE store_connection_id = 22 AND check_key = 'order_intake_health'`))
      .toEqual({ status: "passed", severity: "info", resolved_at: now });
  });

  it("sends audited vendor rejections only for orders made entirely of dropship listings", async () => {
    await insertStore({ id: 22, vendorId: 10, setupStatus: "ready" });
    await insertStore({ id: 30, vendorId: 20, setupStatus: "ready" });
    await insertListing({ vendorId: 10, storeConnectionId: 22, variantId: 1, externalListingId: "168741367796", status: "active" });
    // The vendor's own item number is a dropship listing on another store only.
    await insertListing({ vendorId: 20, storeConnectionId: 30, variantId: 1, externalListingId: "vendor-own-item", status: "active" });
    const lines = (...itemIds: Array<string | null>) => ({
      lineItems: itemIds.map((itemId, index) => ({ lineItemId: `line-${index}`, ...(itemId ? { legacyItemId: itemId } : {}) })),
    });
    await insertRejectedIntake(1, "vendor-own-sale", lines("vendor-own-item"));
    await insertRejectedIntake(2, "dropship-only", lines("168741367796"));
    await insertRejectedIntake(3, "mixed-cart", lines("168741367796", "vendor-own-item"));
    await insertRejectedIntake(4, "no-lines-recorded", {});
    await insertRejectedIntake(5, "empty-lines", { lineItems: [] });
    await insertRejectedIntake(6, "lines-not-a-list", { lineItems: { lineItemId: "line-0" } });
    await insertRejectedIntake(7, "line-without-item-number", lines(null));

    await authorizeVendorRejections();

    const cancelled: DropshipMarketplaceOrderCancellationRequest[] = [];
    const service = new DropshipOrderCancellationService({
      repository: cancellationRepository,
      marketplaceCancellation: {
        cancelOrder: async (request) => {
          cancelled.push(request);
          return { status: "cancelled", externalCancellationId: `cancel-${request.intakeId}`, rawResult: {} };
        },
      },
      clock: { now: () => now },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    const result = await service.processPendingCancellations({ workerId: "worker-1" });

    expect(cancelled.map((request) => request.externalOrderId)).toEqual(["dropship-only"]);
    expect(result).toMatchObject({ claimed: 7, succeeded: 1, retrying: 0, failed: 6 });
    const intakes = await rows(`SELECT external_order_id, status, cancellation_status, rejection_reason
      FROM dropship.dropship_order_intake ORDER BY id`);
    expect(intakes).toEqual([
      refused("vendor-own-sale"),
      { external_order_id: "dropship-only", status: "cancelled", cancellation_status: "marketplace_cancelled",
        rejection_reason: "Vendor declined" },
      refused("mixed-cart"),
      refused("no-lines-recorded"),
      refused("empty-lines"),
      refused("lines-not-a-list"),
      refused("line-without-item-number"),
    ]);
    const failures = await rows(`SELECT entity_id, event_type, severity, payload->>'errorCode' AS error_code
      FROM dropship.dropship_audit_events WHERE event_type = 'order_marketplace_cancellation_failed' ORDER BY id`);
    expect(failures).toHaveLength(6);
    expect(failures.every((row) => row.error_code === NON_DROPSHIP_LINES_CANCELLATION_CODE && row.severity === "error"))
      .toBe(true);

    // Refused orders are terminal: a second sweep claims nothing.
    expect(await service.processPendingCancellations({ workerId: "worker-1" })).toMatchObject({ claimed: 0 });
    expect(cancelled).toHaveLength(1);

    function refused(externalOrderId: string) {
      return {
        external_order_id: externalOrderId,
        status: "exception",
        cancellation_status: "marketplace_cancellation_failed",
        rejection_reason: expect.stringContaining(NON_DROPSHIP_LINES_CANCELLATION_CODE),
      };
    }
  });

  it("keeps disconnection-only rejections on hold across recovery, including mixed carts", async () => {
    // Simulate an in-flight intake racing a disconnect. Fake references remain present
    // to isolate store status from missing credentials and setup failures.
    await insertStore({ id: 22, vendorId: 10, status: "disconnected", setupStatus: "ready" });
    const store = { vendorId: 10, storeConnectionId: 22 };
    await insertListing({ ...store, variantId: 1, externalListingId: "fixture-a", status: "ended" });
    await insertListing({ ...store, variantId: 2, externalListingId: "fixture-b", status: "ended" });
    const listed = { lineItemId: "one", legacyItemId: "fixture-a" };
    const unrelated = { lineItemId: "two", legacyItemId: "seller-owned" };
    await insertRejectedIntake(1, "recovery-single", { lineItems: [listed] });
    await insertRejectedIntake(2, "recovery-mixed", { lineItems: [listed, unrelated] });
    await pool!.query(qualify(`UPDATE dropship.dropship_order_intake
      SET rejection_reason = $1 WHERE vendor_id = 10 AND store_connection_id = 22`),
      ["Store connection status disconnected does not allow new dropship order intake."]);

    await insertRejectedIntake(3, "not-ready", { lineItems: [listed] });
    await insertRejectedIntake(4, "ambiguous-retry", { lineItems: [listed] });
    await insertRejectedIntake(5, "new-review", { lineItems: [listed] });
    await insertRejectedIntake(6, "legacy-reauth", { lineItems: [listed] });
    await pool!.query(qualify(`
      UPDATE dropship.dropship_order_intake SET status = 'cancelled',
        cancellation_status = 'marketplace_cancellation_retrying', cancellation_attempt_count = 1,
        rejection_reason = 'Order intake was rejected before marketplace cancellation completed.' WHERE id = 4;
      UPDATE dropship.dropship_order_intake SET cancellation_status = 'store_recovery_review' WHERE id = 5;
      UPDATE dropship.dropship_order_intake SET
        rejection_reason = 'Store connection status needs_reauth does not allow new dropship order intake.' WHERE id = 6;
      INSERT INTO dropship.dropship_audit_events
        (vendor_id, store_connection_id, entity_type, entity_id, event_type, actor_type, severity, payload, created_at)
      SELECT vendor_id, store_connection_id, 'dropship_order_intake', id::text, 'order_intake_rejected', 'system', 'warning',
        jsonb_build_object('externalOrderId', external_order_id, 'rejectionReason', rejection_reason), updated_at
      FROM dropship.dropship_order_intake WHERE id = 6;`));

    // Exercise the actual eBay adapter with an injected transport that only records requests.
    const attempts: Array<{ url: string; method: string; order: string }> = [];
    const clock = { now: () => now };
    const provider = new EbayDropshipOrderCancellationProvider({
      loadForStoreConnection: async () => fixtureCredentials(),
      replaceTokens: async () => { throw new Error("Unexpected fixture refresh"); },
    }, async (url, init) => {
      const body = JSON.parse(String(init?.body)) as { legacyOrderId?: unknown };
      attempts.push({ url: String(url), method: init?.method ?? "", order: String(body.legacyOrderId) });
      return Response.json({ cancelId: "test-receipt-only" });
    }, clock);
    const service = new DropshipOrderCancellationService({
      repository: cancellationRepository,
      marketplaceCancellation: provider,
      clock,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const sweep = () => service.processPendingCancellations({ workerId: "recovery-worker" });
    expect(await intakeRepository.listPollableStoreConnections({ limit: 25 })).toEqual([]);
    expect(await sweep()).toMatchObject({ claimed: 0, attempted: 0 });
    expect(attempts).toEqual([]);

    await pool!.query(qualify(`UPDATE dropship.dropship_store_connections
      SET status = 'connected' WHERE id = 22 AND vendor_id = 10`));
    expect(await intakeRepository.listPollableStoreConnections({ limit: 25 })).toMatchObject([
      { ...store, dropshipListingIds: ["fixture-a", "fixture-b"] },
    ]);
    expect(await sweep()).toMatchObject({ claimed: 5, failed: 5, retrying: 0 });
    expect(await sweep()).toMatchObject({ claimed: 0 });
    expect(attempts.map(call => call.order)).not.toContain("recovery-mixed");
    expect(attempts).toEqual([]);
    expect(await one(`SELECT cancellation_status, cancellation_attempt_count FROM dropship.dropship_order_intake WHERE id = 5`))
      .toEqual({ cancellation_status: "store_recovery_review", cancellation_attempt_count: 0 });
    expect(await rows(`SELECT entity_id FROM dropship.dropship_audit_events
      WHERE payload->>'errorCode' = 'DROPSHIP_ORDER_CANCELLATION_AUTHORIZATION_REQUIRED' ORDER BY entity_id`))
      .toEqual(["1", "3", "4", "6"].map(entity_id => ({ entity_id })));
    const ops = new PgDropshipOrderOpsRepository(makeScopedPool(pool!, qualify));
    for (const intakeId of [1, 2, 3, 4, 5, 6]) {
      const retry = retryInput(intakeId);
      await expect(ops.retryMarketplaceCancellation(retry)).rejects.toMatchObject({
        code: "DROPSHIP_ORDER_OPS_CANCELLATION_STATUS_NOT_RETRYABLE",
      });
      await expect(ops.retryIntake(retry)).rejects.toMatchObject({ code: "DROPSHIP_ORDER_OPS_STATUS_NOT_RETRYABLE" });
    }
    expect(await sweep()).toMatchObject({ claimed: 0 });
    expect(attempts).toEqual([]);
  });

  it.each(["success", "failure"] as const)("discards stale Shopify setup %s after a concurrent grant rotation", async outcome => {
    await pool!.query(qualify(`INSERT INTO dropship.dropship_store_connections
      (id, vendor_id, platform, status, setup_status, shop_domain, access_token_ref)
      VALUES (22, 10, 'shopify', 'connected', 'pending', 'vendor-a.myshopify.com', 'before-rotation')`));
    const connection = await pool!.connect();
    const repository = new PgDropshipStoreConnectionRepository(makeScopedPool(pool!, qualify));
    const scope = {
      vendorId: 10, storeConnectionId: 22, platform: "shopify" as const, expectedAccessTokenRef: "before-rotation",
    };
    try {
      await connection.query("BEGIN");
      const rotation = await connection.query(qualify(`
        UPDATE dropship.dropship_store_connections SET access_token_ref = 'after-rotation'
        WHERE id = 22 RETURNING pg_backend_pid() AS locker`));
      const write = outcome === "success"
        ? repository.recordPostConnectSetupSucceeded({ ...scope, completedAt: now })
        : repository.recordPostConnectSetupFailed({
          ...scope, failedAt: now, message: "test failure", errorCode: "G02_TEST", retryable: false,
        });
      // Observe real lock contention instead of assuming a timer scheduled
      // the callback before the rotation committed.
      const result = write.then(() => "unexpected_write", (error: unknown) => error);
      try {
        await vi.waitFor(async () => {
          const blockers = await pool!.query(`SELECT EXISTS (
            SELECT FROM pg_stat_activity WHERE datname = current_database()
              AND $1::int = ANY(pg_blocking_pids(pid))
          ) AS waiting`, [rotation.rows[0].locker]);
          expect(blockers.rows[0].waiting).toBe(true);
        }, { timeout: 3000, interval: 20 });
        await connection.query("COMMIT");
        expect(await result).toMatchObject({ code: "DROPSHIP_STORE_OAUTH_TARGET_CHANGED" });
      } catch (error) {
        await connection.query("ROLLBACK");
        await result;
        throw error;
      }
    } finally {
      connection.release(true);
    }
    expect(await one("SELECT setup_status, access_token_ref FROM dropship.dropship_store_connections WHERE id = 22"))
      .toEqual({ setup_status: "pending", access_token_ref: "after-rotation" });
    expect(await rows("SELECT id FROM dropship.dropship_store_setup_checks")).toEqual([]);
    expect(await rows("SELECT entity_id FROM dropship.dropship_audit_events")).toEqual([]);
  });

  it.each(["reauthorization", "development shop setup failure"] as const)(
    "stops a Shopify %s during intake and admits one order after a fresh lookup", async interruption => {
    const development = interruption === "development shop setup failure";
    const grant = {
      shopDomain: "vendor-a.myshopify.com", externalAccountId: "100",
      accessTokenRef: "original-ref", partnerDevelopment: development,
    };
    await pool!.query(qualify(`INSERT INTO dropship.dropship_store_connections
      (id, vendor_id, platform, status, setup_status, shop_domain, external_account_id, access_token_ref, config)
      VALUES (22, 10, 'shopify', 'connected', 'ready', $1, $2, $3, $4::jsonb)`),
    [grant.shopDomain, grant.externalAccountId, grant.accessTokenRef, { tokenMetadata: { partnerDevelopment: development } }]);
    const repository = new PgDropshipOrderIntakeRepository(makeScopedPool(pool!, qualify));
    const service = new DropshipOrderIntakeService({
      repository, clock: { now: () => now }, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const input = {
      vendorId: 10, storeConnectionId: 22, platform: "shopify", externalOrderId: "gid://shopify/Order/100",
      idempotencyKey: "shopify-reauthorization", rawPayload: { id: "100" },
      normalizedPayload: { lines: [{ quantity: 1 }] },
    };
    const write = repository.recordMarketplaceIntake.bind(repository);
    vi.spyOn(repository, "recordMarketplaceIntake").mockImplementationOnce(async admission => {
      if (development) {
        await pool!.query(qualify(`UPDATE dropship.dropship_store_connections SET setup_status = 'attention_required' WHERE id = 22`));
      } else {
        await pool!.query(qualify(`UPDATE dropship.dropship_store_connections SET access_token_ref = 'new-ref' WHERE id = 22`));
      }
      return write(admission);
    });
    await expect(service.recordMarketplaceOrder(input, grant)).rejects.toMatchObject({
      code: "DROPSHIP_SHOPIFY_INTAKE_GRANT_CHANGED",
    });
    expect(await rows("SELECT id FROM dropship.dropship_order_intake")).toEqual([]);
    expect(await rows("SELECT entity_id FROM dropship.dropship_audit_events")).toEqual([]);
    if (development) {
      await pool!.query(qualify(`UPDATE dropship.dropship_store_connections SET setup_status = 'ready' WHERE id = 22`));
    }
    const refreshed = development ? grant : { ...grant, accessTokenRef: "new-ref" };
    const created = await service.recordMarketplaceOrder(input, refreshed);
    expect(created).toMatchObject({ action: "created", intake: { status: "received" } });
    expect(await service.recordMarketplaceOrder(input, refreshed)).toMatchObject({
      action: "replayed", intake: { intakeId: created.intake.intakeId },
    });
    expect(await rows("SELECT id FROM dropship.dropship_order_intake")).toHaveLength(1);
    expect(await rows("SELECT payload FROM dropship.dropship_audit_events WHERE payload::text LIKE '%new-ref%'")).toEqual([]);
  });

  it.each(["insert", "edit", "replay"] as const)("serializes a disconnect between eligibility and %s", async operation => {
    await insertStore({ id: 22, vendorId: 10, setupStatus: "ready" });
    const repository = new PgDropshipOrderIntakeRepository(makeScopedPool(pool!, qualify));
    const service = new DropshipOrderIntakeService({
      repository, clock: { now: () => now }, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const input = {
      vendorId: 10, storeConnectionId: 22, platform: "ebay", externalOrderId: "race", idempotencyKey: "race-on-disconnect",
      rawPayload: { orderId: "race", lineItems: [{ legacyItemId: "listed" }] },
      normalizedPayload: { lines: [{ externalListingId: "listed", quantity: 1 }] },
    };
    if (operation !== "insert") {
      expect(await service.recordMarketplaceOrder(input)).toMatchObject({ action: "created", intake: { status: "received" } });
    }
    const write = repository.recordMarketplaceIntake.bind(repository);
    vi.spyOn(repository, "recordMarketplaceIntake").mockImplementationOnce(async admission => {
      expect(admission.status).toBe("received");
      await pool!.query(qualify(`UPDATE dropship.dropship_store_connections SET status = 'grace_period' WHERE id = 22`));
      return write(admission);
    });
    const observed = operation === "edit" ? { ...input, rawPayload: { ...input.rawPayload, edited: true } } : input;
    const result = await service.recordMarketplaceOrder(observed);
    if (operation === "replay") {
      expect(result).toMatchObject({ action: "replayed", intake: { status: "received", cancellationStatus: null } });
    } else {
      expect(result).toMatchObject({ action: operation === "insert" ? "created" : "updated",
        intake: { status: "rejected", cancellationStatus: "store_recovery_review" } });
      expect(await one(`SELECT payload->>'rejectionBasis' AS basis FROM dropship.dropship_audit_events
        WHERE event_type = 'order_intake_rejected'`)).toEqual({ basis: "eligibility_changed" });
    }
    await pool!.query(qualify(`UPDATE dropship.dropship_store_connections SET status = 'connected' WHERE id = 22`));
    expect(await cancellationRepository.claimPendingCancellations({ workerId: "worker", now, limit: 1 })).toEqual([]);
  });

  it.each(["ebay", "shopify"] as const)("holds %s sales across reconnect and activation, including replay", async platform => {
    await insertStore({ id: 22, vendorId: 10, setupStatus: "ready" });
    const grant = platform === "shopify" ? {
      shopDomain: "shop.myshopify.com", externalAccountId: "101", accessTokenRef: "access-ref",
    } : undefined;
    if (grant) await pool!.query(qualify(`UPDATE dropship.dropship_store_connections
      SET platform = 'shopify', shop_domain = $1, external_account_id = $2 WHERE id = 22`),
    [grant.shopDomain, grant.externalAccountId]);
    const repository = new PgDropshipOrderIntakeRepository(makeScopedPool(pool!, qualify));
    const service = new DropshipOrderIntakeService({
      repository, clock: { now: () => now }, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const record = (id: string, orderedAt?: string, createdAt?: string) => service.recordMarketplaceOrder({
      vendorId: 10, storeConnectionId: 22, platform, externalOrderId: id, idempotencyKey: "recovered-" + id,
      rawPayload: createdAt ? { id, created_at: createdAt } : { id },
      normalizedPayload: { lines: [{ quantity: 1 }], orderedAt },
    }, grant);
    const held = { status: "rejected", cancellationStatus: "store_recovery_review" };
    const write = repository.recordMarketplaceIntake.bind(repository);
    vi.spyOn(repository, "recordMarketplaceIntake").mockImplementationOnce(async admission => {
      await pool!.query(qualify(`INSERT INTO dropship.dropship_audit_events
        (vendor_id, store_connection_id, entity_type, event_type, actor_type, severity, created_at)
        VALUES (10, 22, 'dropship_store_connection', 'store_connection_reconnected', 'vendor', 'info', $1)`), [lastSuccess]);
      return write(admission);
    });
    expect(await record("before", lastSuccess.toISOString())).toMatchObject({ action: "created", intake: held });
    expect(await record("unknown")).toMatchObject({ intake: held });
    await pool!.query(qualify("UPDATE dropship.dropship_vendors SET status = 'onboarding' WHERE id = 10"));
    try {
      expect(await record("onboarding", now.toISOString())).toMatchObject({ intake: held });
    } finally {
      await pool!.query(qualify("UPDATE dropship.dropship_vendors SET status = 'active' WHERE id = 10"));
    }
    await pool!.query(qualify(`INSERT INTO dropship.dropship_audit_events
      (vendor_id, store_connection_id, entity_type, event_type, actor_type, severity, created_at) VALUES
      (10, NULL, 'dropship_vendor', 'vendor_onboarding_activated', 'system', 'info', $1),
      (11, NULL, 'dropship_vendor', 'vendor_onboarding_activated', 'system', 'info', $2),
      (10, 23, 'dropship_store_connection', 'store_connection_reconnected', 'vendor', 'info', $2)`),
    [new Date(now.getTime() - 1000), now]);
    expect(await record("late", new Date(now.getTime() - 2000).toISOString())).toMatchObject({ intake: held });
    expect(await record("onboarding", now.toISOString())).toMatchObject({ action: "replayed", intake: held });
    expect(await record("new", now.toISOString())).toMatchObject({ intake: { status: "received", cancellationStatus: null } });
    expect(await cancellationRepository.claimPendingCancellations({ workerId: "worker", now, limit: 10 })).toEqual([]);
    expect(await rows(`SELECT id FROM dropship.dropship_audit_events WHERE event_type = 'order_intake_rejected'
      AND payload->>'rejectionBasis' = 'order_recovery'`)).toHaveLength(4);
    if (platform === "shopify") {
      expect(await record("processed-late", now.toISOString(), lastSuccess.toISOString())).toMatchObject({ intake: held });
    }
  });

  it("blocks legacy cancellation evidence for a pre-reconnect sale first imported after reconnect", async () => {
    await insertStore({ id: 22, vendorId: 10, setupStatus: "ready" });
    await insertListing({ vendorId: 10, storeConnectionId: 22, variantId: 1, externalListingId: "listed", status: "active" });
    await insertRejectedIntake(1, "delayed", { lineItems: [{ legacyItemId: "listed" }] });
    await authorizeVendorRejections();
    const args = { workerId: "worker", now, limit: 1 };
    const [claim] = await cancellationRepository.claimPendingCancellations(args);
    expect(claim.authorization).not.toBeNull();
    await pool!.query(qualify(`INSERT INTO dropship.dropship_audit_events
      (vendor_id, store_connection_id, entity_type, event_type, actor_type, severity, created_at)
      VALUES (10, 22, 'dropship_store_connection', 'store_connection_reconnected', 'vendor', 'info', $1)`),
    [new Date(lastSuccess.getTime() - 1000)]);
    expect(await cancellationRepository.isDispatchAuthorized(claim, now)).toBe(false);
  });

  it("persists the recovery hold through real intake and replay after reconnection", async () => {
    await insertStore({ id: 22, vendorId: 10, status: "needs_reauth", setupStatus: "ready" });
    await insertListing({ vendorId: 10, storeConnectionId: 22, variantId: 1, externalListingId: "listed", status: "active" });
    const service = new DropshipOrderIntakeService({
      repository: new PgDropshipOrderIntakeRepository(makeScopedPool(pool!, qualify)),
      clock: { now: () => now },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const input = {
      vendorId: 10, storeConnectionId: 22, platform: "ebay", externalOrderId: "replay", idempotencyKey: "replay-after-reconnect",
      rawPayload: { orderId: "replay", lineItems: [{ legacyItemId: "listed" }] },
      normalizedPayload: { lines: [{ externalListingId: "listed", quantity: 1 }] },
    };
    const held = { status: "rejected", cancellationStatus: "store_recovery_review" };
    expect(await service.recordMarketplaceOrder(input)).toMatchObject({ action: "created", intake: held });
    await pool!.query(qualify(`UPDATE dropship.dropship_store_connections SET status = 'connected' WHERE id = 22`));
    expect(await service.recordMarketplaceOrder(input)).toMatchObject({ action: "replayed", intake: held });
    await expect(service.recordMarketplaceOrder({ ...input, rawPayload: { ...input.rawPayload, edited: true } }))
      .rejects.toMatchObject({ code: "DROPSHIP_ORDER_INTAKE_IMMUTABLE_PAYLOAD_CHANGE" });
    expect(await cancellationRepository.claimPendingCancellations({ workerId: "worker", now, limit: 10 })).toEqual([]);
    expect(await rows(`SELECT event_type, payload->>'rejectionBasis' AS basis FROM dropship.dropship_audit_events ORDER BY id`))
      .toEqual([{ event_type: "order_intake_rejected", basis: "store_unavailable" }, { event_type: "order_intake_replayed", basis: null }]);
  });

  it("retains audited authority and idempotency across backoff and concurrent staff retry", async () => {
    await insertStore({ id: 22, vendorId: 10, setupStatus: "ready" });
    await insertListing({ vendorId: 10, storeConnectionId: 22, variantId: 1, externalListingId: "listed", status: "active" });
    await insertRejectedIntake(1, "authorized", { lineItems: [{ legacyItemId: "listed" }] });
    await authorizeVendorRejections();
    let clockNow = now;
    const requests: DropshipMarketplaceOrderCancellationRequest[] = [];
    const service = new DropshipOrderCancellationService({
      repository: cancellationRepository,
      marketplaceCancellation: {
        cancelOrder: async request => {
          requests.push(request);
          if (requests.length === 1) throw new DropshipError("DROPSHIP_EBAY_ORDER_CANCELLATION_HTTP_ERROR", "Busy", { status: 429, retryable: true });
          if (requests.length === 2) throw new DropshipError("DROPSHIP_EBAY_ORDER_CANCELLATION_CONFIG_REQUIRED", "Missing configuration");
          return { status: "cancelled", externalCancellationId: "fixture", rawResult: {} };
        },
      },
      clock: { now: () => clockNow },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const sweep = () => service.processPendingCancellations({ workerId: "worker" });
    expect(await sweep()).toMatchObject({ retrying: 1 });
    expect(await sweep()).toMatchObject({ claimed: 0 });
    clockNow = new Date(now.getTime() + 60_000);
    expect(await sweep()).toMatchObject({ failed: 1 });
    const ops = new PgDropshipOrderOpsRepository(makeScopedPool(pool!, qualify));
    const retry = () => ops.retryMarketplaceCancellation({ ...retryInput(1), now: clockNow });
    await pool!.query(qualify(`UPDATE dropship.dropship_store_connections SET status = 'needs_reauth' WHERE id = 22`));
    await expect(retry()).rejects.toMatchObject({ code: "DROPSHIP_ORDER_OPS_CANCELLATION_STATUS_NOT_RETRYABLE" });
    await pool!.query(qualify(`UPDATE dropship.dropship_store_connections SET status = 'connected' WHERE id = 22`));
    const retries = await Promise.all([retry(), retry()]);
    expect(retries.filter(result => !result.idempotentReplay)).toHaveLength(1);
    expect(await sweep()).toMatchObject({ succeeded: 1 });
    expect(await sweep()).toMatchObject({ claimed: 0 });
    expect(requests).toHaveLength(3);
    expect(requests.every(request => request.reason === "order_intake_rejected" && request.idempotencyKey === requests[0].idempotencyKey)).toBe(true);
  });

  it.each(["store_connection_reconnected", "store_auth_failure_recorded", "order_intake_health_stopped"])(
    "holds an earlier vendor decision for review after a recorded %s", async eventType => {
      await insertStore({ id: 22, vendorId: 10, setupStatus: "ready" });
      await insertListing({ vendorId: 10, storeConnectionId: 22, variantId: 1, externalListingId: "listed", status: "active" });
      await insertRejectedIntake(1, "before-interruption", { lineItems: [{ legacyItemId: "listed" }] });
      await authorizeVendorRejections();
      await pool!.query(qualify(`INSERT INTO dropship.dropship_audit_events
        (vendor_id, store_connection_id, entity_type, entity_id, event_type, actor_type, severity, created_at)
        VALUES (10, 22, 'dropship_store_connection', '22', $1, 'system', 'warning', $2)`), [eventType, now]);
      const cancelOrder = vi.fn();
      const service = new DropshipOrderCancellationService({
        repository: cancellationRepository, marketplaceCancellation: { cancelOrder }, clock: { now: () => now },
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
      expect(await service.processPendingCancellations({ workerId: "worker" })).toMatchObject({ failed: 1, retrying: 0 });
      expect(cancelOrder).not.toHaveBeenCalled();
    },
  );

  function fixtureCredentials() {
    return {
      vendorId: 10, storeConnectionId: 22, platform: "ebay", status: "connected", shopDomain: null, externalAccountId: "fixture",
      providerEnvironment: "sandbox", externalAccountIdentityScheme: "provider_user_id",
      externalAccountVerifiedAt: lastSuccess, externalDisplayName: "fixture", config: {},
      accessToken: "fixture", accessTokenRef: "access-ref", accessTokenExpiresAt: new Date("2027-01-01T00:00:00Z"),
      refreshToken: "fixture", refreshTokenRef: "refresh-ref", refreshTokenExpiresAt: null,
    } as const;
  }

  async function seedAuthorizedOrder(): Promise<void> {
    await insertStore({ id: 22, vendorId: 10, setupStatus: "ready" });
    await insertListing({ vendorId: 10, storeConnectionId: 22, variantId: 1, externalListingId: "listed", status: "active" });
    await insertRejectedIntake(1, "claimed", { lineItems: [{ legacyItemId: "listed" }] });
    await authorizeVendorRejections();
  }

  it("checks for a reconnect after eBay credential loading and before the HTTP write", async () => {
    await seedAuthorizedOrder();
    const clock = { now: () => now };
    const transport = vi.fn();
    const loadForStoreConnection = vi.fn(async () => {
      await pool!.query(qualify(`INSERT INTO dropship.dropship_audit_events
        (vendor_id, store_connection_id, entity_type, entity_id, event_type, actor_type, severity, created_at)
        VALUES (10, 22, 'dropship_store_connection', '22', 'store_connection_reconnected', 'system', 'warning', $1)`), [now]);
      return fixtureCredentials();
    });
    const ebay = new EbayDropshipOrderCancellationProvider({
      loadForStoreConnection,
      replaceTokens: async () => { throw new Error("Unexpected fixture refresh"); },
    }, transport, clock);
    const service = new DropshipOrderCancellationService({
      repository: cancellationRepository, marketplaceCancellation: new DropshipMarketplaceOrderCancellationProviderRouter({ ebay }),
      clock, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    expect(await service.processPendingCancellations({ workerId: "worker" })).toMatchObject({ failed: 1, retrying: 0 });
    expect(loadForStoreConnection).toHaveBeenCalledTimes(1);
    expect(transport).not.toHaveBeenCalled();
    expect(await one(`SELECT payload->>'errorCode' AS code FROM dropship.dropship_audit_events
      WHERE event_type = 'order_marketplace_cancellation_failed'`))
      .toEqual({ code: "DROPSHIP_ORDER_CANCELLATION_AUTHORIZATION_REQUIRED" });
  });

  it("fences stale dispatch and both outcomes after another worker reclaims the attempt", async () => {
    await seedAuthorizedOrder();
    const [candidate] = await cancellationRepository.claimPendingCancellations({ now, limit: 1, workerId: "first" });
    expect(await cancellationRepository.isDispatchAuthorized(candidate, now)).toBe(true);
    const expired = new Date(now.getTime() + 15 * 60_000);
    expect(await cancellationRepository.isDispatchAuthorized(candidate, expired)).toBe(false);
    const [next] = await cancellationRepository.claimPendingCancellations({ now: expired, limit: 1, workerId: "second" });
    expect(next.attemptCount).toBe(candidate.attemptCount + 1);
    expect(await cancellationRepository.isDispatchAuthorized(candidate, expired)).toBe(false);
    expect(await cancellationRepository.isDispatchAuthorized(next, expired)).toBe(false);
    const stale = { candidate, now: expired, workerId: "first" };
    expect(await cancellationRepository.recordMarketplaceCancellationSuccess({
      ...stale, result: { status: "cancelled", externalCancellationId: "stale", rawResult: {} },
    })).toBe(false);
    expect(await cancellationRepository.recordMarketplaceCancellationFailure({
      ...stale, errorCode: "STALE", errorMessage: "Late outcome", retryable: false,
    })).toBe(false);
    expect(await one(`SELECT cancellation_status, cancellation_attempt_count FROM dropship.dropship_order_intake WHERE id = 1`))
      .toEqual({ cancellation_status: "marketplace_cancellation_processing", cancellation_attempt_count: 2 });
    expect(await rows(`SELECT id FROM dropship.dropship_audit_events WHERE event_type LIKE 'order_marketplace_cancellation_%'`))
      .toEqual([]);
  });

  it("rechecks a newly settled debit before authorizing a claimed cancellation", async () => {
    await seedAuthorizedOrder();
    const [candidate] = await cancellationRepository.claimPendingCancellations({ now, limit: 1, workerId: "first" });
    await pool!.query(qualify(`INSERT INTO dropship.dropship_wallet_ledger (reference_type, reference_id, type, status)
      VALUES ('order_intake', '1', 'order_debit', 'settled')`));
    expect(await cancellationRepository.isDispatchAuthorized(candidate, now)).toBe(false);
  });

  function retryInput(intakeId: number) {
    return { intakeId, idempotencyKey: `retry-order-${intakeId}`, actor: { actorType: "admin" as const, actorId: "staff" }, now };
  }

  async function authorizeVendorRejections(): Promise<void> {
    await pool!.query(qualify(`
      UPDATE dropship.dropship_order_intake SET rejection_reason = 'Vendor declined';
      INSERT INTO dropship.dropship_audit_events
        (vendor_id, store_connection_id, entity_type, entity_id, event_type, actor_type, severity, payload, created_at)
      SELECT vendor_id, store_connection_id, 'dropship_order_intake', id::text, 'order_vendor_rejected', 'vendor', 'warning',
        jsonb_build_object('externalOrderId', external_order_id, 'cancellationStatus', cancellation_status, 'rejectionReason', rejection_reason), updated_at
      FROM dropship.dropship_order_intake;`));
  }

  async function insertRejectedIntake(id: number, externalOrderId: string, rawPayload: Record<string, unknown>): Promise<void> {
    await pool!.query(qualify(`INSERT INTO dropship.dropship_order_intake
      (id, vendor_id, store_connection_id, platform, external_order_id, status, rejection_reason,
       cancellation_status, raw_payload, normalized_payload, received_at, updated_at)
      VALUES ($1, 10, 22, 'ebay', $2, 'rejected', 'Store connection is not launch-ready for dropship order intake.',
              'order_intake_rejected', $3::jsonb, '{"lines": []}'::jsonb, $4, $4)`),
    [id, externalOrderId, JSON.stringify(rawPayload), lastSuccess]);
  }

  async function insertStore(input: {
    id: number;
    vendorId: number;
    status?: string;
    setupStatus: string;
    lastOrderSyncAt?: Date;
  }): Promise<void> {
    await pool!.query(qualify(`INSERT INTO dropship.dropship_store_connections
      (id, vendor_id, platform, external_display_name, access_token_ref, refresh_token_ref,
       status, setup_status, last_order_sync_at, updated_at)
      VALUES ($1, $2, 'ebay', 'seller', 'access-ref', 'refresh-ref', $3, $4, $5, $6)`),
    [input.id, input.vendorId, input.status ?? "connected", input.setupStatus, input.lastOrderSyncAt ?? null, lastSuccess]);
  }

  async function insertStoppedHealth(storeConnectionId: number, vendorId: number): Promise<void> {
    await pool!.query(qualify(`INSERT INTO dropship.dropship_store_order_intake_health
      (store_connection_id, mode, status, consecutive_failures, last_attempt_at, last_success_at,
       last_failure_at, last_failure_code, last_failure_message, status_changed_at, created_at, updated_at)
      VALUES ($1, 'poll', 'stopped', 21, $2, $3, $2, 'DROPSHIP_EBAY_ORDER_MONEY_INVALID',
              'eBay order money value must be a non-negative decimal.', $2, $3, $2)`),
    [storeConnectionId, new Date("2026-10-02T01:01:38.000Z"), lastSuccess]);
    await insertCheck({ storeConnectionId, vendorId, checkKey: "order_intake_health", status: "failed", severity: "blocker" });
  }

  async function insertCheck(input: {
    storeConnectionId: number;
    vendorId: number;
    checkKey: string;
    status: string;
    severity: string;
    resolvedAt?: Date;
  }): Promise<void> {
    await pool!.query(qualify(`INSERT INTO dropship.dropship_store_setup_checks
      (vendor_id, store_connection_id, check_key, status, severity, message, details,
       last_checked_at, resolved_at, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'check', '{}'::jsonb, $6, $7, $6, $6)`),
    [input.vendorId, input.storeConnectionId, input.checkKey, input.status, input.severity, lastSuccess, input.resolvedAt ?? null]);
  }

  async function insertListing(input: {
    vendorId: number;
    storeConnectionId: number;
    variantId: number;
    externalListingId: string | null;
    status: string;
  }): Promise<void> {
    await pool!.query(qualify(`INSERT INTO dropship.dropship_vendor_listings
      (vendor_id, store_connection_id, product_variant_id, platform, external_listing_id, status)
      VALUES ($1, $2, $3, 'ebay', $4, $5)`),
    [input.vendorId, input.storeConnectionId, input.variantId, input.externalListingId, input.status]);
  }

  async function rows(sql: string): Promise<Array<Record<string, unknown>>> {
    return (await pool!.query(qualify(sql))).rows;
  }

  async function one(sql: string): Promise<Record<string, unknown> | undefined> {
    return (await rows(sql))[0];
  }
});

/** A pool whose every statement runs in the isolated test schema. */
function makeScopedPool(pool: pg.Pool, qualify: (sql: string) => string): Pool {
  return {
    query: (sql: string, values?: unknown[]) => pool.query(qualify(sql), values),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (sql: string, values?: unknown[]) => client.query(qualify(sql), values),
        release: (destroy?: boolean) => client.release(destroy),
      };
    },
  } as unknown as Pool;
}
