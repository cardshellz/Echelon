import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PgWithdrawalRepository } from "../../infrastructure/dropship-withdrawal.repository";
import { PgDropshipStoreConnectionRepository } from "../../infrastructure/dropship-store-connection.repository";
import { DropshipWithdrawalService } from "../../application/dropship-withdrawal-service";
import type { WithdrawalProvider } from "../../application/dropship-withdrawal-provider";
vi.mock("../../../../db", () => ({ pool: {} }));

const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const migration = "migrations/900000092000022380001_dropship_store_withdrawal.sql";
const first = Date.parse("2026-12-19T15:00:00Z");
const graceMs = 72 * 60 * 60 * 1000;
const maxPoolConnections = 5;

describe.skipIf(!disposable || !url).sequential("planned marketplace withdrawal with PostgreSQL", () => {
  let pool: pg.Pool;
  let repository: PgWithdrawalRepository;
  let service: DropshipWithdrawalService;
  let stores: PgDropshipStoreConnectionRepository;
  let time = first;
  const clock = { now: () => new Date(time) };
  let afterQuery: ((sql: string) => void) | undefined;
  const notify = vi.fn();
  const withdraw = vi.fn<WithdrawalProvider["withdraw"]>();
  const checkOrders = vi.fn<NonNullable<WithdrawalProvider["checkOrders"]>>();
  const provider = { withdraw, checkOrders };
  const schema = "stage0_withdrawal_" + process.pid;
  // Use a private schema so other Stage 0 tests can exercise their own reduced projections.
  const qualify = (sql: string) =>
    sql
      .replaceAll("dropship.", schema + ".")
      .replaceAll("catalog.", schema + ".")
      .replaceAll("oms.", schema + ".");
  const query = (sql: string, values: unknown[] = []) => pool.query(qualify(sql), values);
  beforeAll(async () => {
    if (
      !url ||
      !disposable ||
      url === process.env.DATABASE_URL ||
      url === process.env.EXTERNAL_DATABASE_URL ||
      !/^stage0_withdrawal_[0-9]+$/.test(schema)
    )
      throw new Error("Requires a dedicated test database");
    const parsed = new URL(url);
    if (parsed.hostname !== "127.0.0.1" || parsed.pathname !== "/stage0") throw new Error("Stage 0 fixture only");
    pool = new pg.Pool({
      connectionString: url,
      ssl: false,
      max: maxPoolConnections,
      statement_timeout: 5000,
      connectionTimeoutMillis: 3000,
    });
    await query(`CREATE SCHEMA ${schema};
      CREATE TABLE dropship.dropship_vendors(id integer PRIMARY KEY);
      CREATE TABLE dropship.dropship_store_setup_checks(store_connection_id int,vendor_id int,check_key text,status text,
        last_checked_at timestamptz,details jsonb);
      CREATE TABLE dropship.dropship_store_connections(
        id int PRIMARY KEY,vendor_id int,platform text,external_account_id text,provider_environment text,
        external_account_identity_scheme text,external_account_verified_at timestamptz,external_display_name text,
        shop_domain text,access_token_ref text,refresh_token_ref text,token_expires_at timestamptz,status text,
        setup_status text,disconnect_reason text,disconnected_at timestamptz,grace_ends_at timestamptz,
        last_sync_at timestamptz,last_order_sync_at timestamptz,last_inventory_sync_at timestamptz,
        config jsonb,created_at timestamptz,updated_at timestamptz,UNIQUE(id,vendor_id));
      CREATE TABLE dropship.dropship_vendor_listings(id int PRIMARY KEY,vendor_id int,store_connection_id int,
        product_variant_id int,platform text,external_listing_id text,external_offer_id text,
        status text,pushed_quantity int,updated_at timestamptz,last_pushed_at timestamptz,
        marketplace_issue_codes text[] DEFAULT '{}');
      CREATE TABLE dropship.dropship_listing_push_jobs(id int PRIMARY KEY,vendor_id int,store_connection_id int,status text);
      CREATE TABLE dropship.dropship_listing_push_job_items(id int PRIMARY KEY,listing_id int,job_id int,
        product_variant_id int,status text,result jsonb);
      CREATE TABLE catalog.product_variants(id int PRIMARY KEY,product_id int);
      CREATE TABLE dropship.dropship_listing_end_requests(listing_id int,state text);
      CREATE TABLE dropship.dropship_vendor_selected_variants(vendor_id int,product_variant_id int);
      CREATE TABLE dropship.dropship_order_intake(vendor_id int,store_connection_id int,status text,received_at timestamptz,
        id int,channel_id int,oms_order_id bigint,cancellation_status text,accepted_at timestamptz);
      CREATE TABLE dropship.dropship_order_economics_snapshots(intake_id int,total_debit_cents int,currency text);
      CREATE TABLE dropship.dropship_wallet_ledger(vendor_id int,status text,currency text,reference_id text,
        reference_type text,type text,amount_cents int);
      CREATE TABLE dropship.dropship_marketplace_tracking_pushes(vendor_id int,store_connection_id int,intake_id int,oms_order_id bigint,status text);
      CREATE TABLE oms.oms_orders(id bigint,channel_id int,fulfillment_status text);
      CREATE TABLE dropship.dropship_unmatched_marketplace_orders(vendor_id int,store_connection_id int,status text);
      CREATE TABLE dropship.dropship_audit_events(vendor_id int,store_connection_id int,entity_type text,entity_id text,
        event_type text,actor_type text,actor_id text,severity text,payload jsonb,created_at timestamptz);
      ${readFileSync(migration, "utf8")}`);
    const scoped = {
      query,
      connect: async () => {
        const c = await pool.connect();
        return {
          query: async (text: string, values?: unknown[]) => {
            const result = await c.query(qualify(text), values);
            afterQuery?.(text);
            return result;
          },
          release: () => c.release(),
        };
      },
    } as unknown as pg.Pool;
    stores = new PgDropshipStoreConnectionRepository(scoped);
    repository = new PgWithdrawalRepository(scoped, clock);
    service = new DropshipWithdrawalService({
      repo: repository,
      providers: { ebay: provider, shopify: provider },
      clock,
      notifications: { send: notify },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
  });
  afterAll(async () => {
    if (pool) await pool.end();
  });
  beforeEach(async () => {
    time = first;
    afterQuery = undefined;
    notify.mockReset();
    withdraw.mockReset().mockImplementation(async (_target, grant) => {
      if (!(await grant())) return { kind: "review", code: "LOST_CLAIM" };
      return { kind: "confirmed", code: "PROVEN_OFF_SALE" };
    });
    checkOrders.mockReset().mockResolvedValue({ kind: "confirmed", code: "SALES_CHECKED" });
    await query(`
      TRUNCATE dropship.dropship_store_setup_checks,dropship.dropship_vendors,dropship.dropship_store_connections,dropship.dropship_vendor_listings,
        dropship.dropship_audit_events,dropship.dropship_listing_push_job_items,dropship.dropship_listing_push_jobs,
        dropship.dropship_order_economics_snapshots,dropship.dropship_wallet_ledger,oms.oms_orders,
        dropship.dropship_marketplace_tracking_pushes,dropship.dropship_order_intake,dropship.dropship_unmatched_marketplace_orders,catalog.product_variants CASCADE;
      INSERT INTO dropship.dropship_vendors VALUES(1);
      INSERT INTO dropship.dropship_store_connections
        (id,vendor_id,platform,external_account_id,provider_environment,external_account_identity_scheme,
         external_account_verified_at,status,setup_status,access_token_ref,refresh_token_ref)
        VALUES(2,1,'ebay','original','sandbox','provider_user_id','2026-12-01','connected','ready','ref','refresh');
      INSERT INTO catalog.product_variants VALUES(4,5);
      INSERT INTO dropship.dropship_vendor_listings
        (id,vendor_id,store_connection_id,product_variant_id,platform,external_listing_id,external_offer_id,status,pushed_quantity)
        VALUES(3,1,2,4,'ebay','item','offer','active',100);
      INSERT INTO dropship.dropship_listing_push_jobs VALUES(6,1,2,'completed');
      INSERT INTO dropship.dropship_listing_push_job_items VALUES(7,3,6,4,'completed',
        '{"listingIntent":{"sku":"fixture","marketplaceConfig":{"marketplaceId":"EBAY_US"}},
          "push":{"externalListingId":"item","externalOfferId":"offer"}}');
    `);
  });
  async function recordPoll(conflict = false) {
    await query("UPDATE dropship.dropship_store_connections SET last_order_sync_at=$1", [clock.now()]);
    await query(
      "INSERT INTO dropship.dropship_store_setup_checks VALUES(2,1,'order_intake_health','passed',$1,$2::jsonb)",
      [
        clock.now(),
        JSON.stringify({ mode: "poll", healthStatus: "healthy", incident: null, hadOrderConflict: conflict }),
      ],
    );
  }
  const args = () => ({
    storeConnectionId: 2,
    vendorId: 1,
    reason: "planned disconnect",
    idempotencyKey: "disconnect-fixture",
    withdrawManagedListings: true,
    disconnectedAt: clock.now(),
    graceEndsAt: new Date(time + graceMs),
  });
  const start = () => stores.disconnectStore(args());
  const profile = async () => (await stores.listByVendorId(1))[0];
  const shopify = async () =>
    query(`
    UPDATE dropship.dropship_store_connections SET platform='shopify',shop_domain='fixture.myshopify.com',provider_environment='production';
    UPDATE dropship.dropship_vendor_listings SET platform='shopify';`);

  it("requires explicit consent, holds new pushes and only enters grace after a final poll", async () => {
    await expect(stores.disconnectStore({ ...args(), withdrawManagedListings: false })).rejects.toMatchObject({
      code: "DROPSHIP_WITHDRAWAL_CONSENT_REQUIRED",
    });
    const started = await Promise.all([start(), start()]);
    expect(started.map((s) => s.withdrawal?.total)).toEqual([1, 1]);
    await expect(
      query("INSERT INTO dropship.dropship_listing_push_jobs VALUES(9,1,2,'queued')"),
    ).rejects.toMatchObject({ code: "23514" });
    await Promise.all([service.tick(), service.tick()]);
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect(await profile()).toMatchObject({ status: "connected", withdrawal: { confirmed: 1, total: 1 } });
    await service.tick();
    expect((await profile()).status).toBe("connected");
    time += 120000;
    await recordPoll();
    await service.tick();
    expect(await profile()).toMatchObject({ status: "grace_period", graceEndsAt: new Date(time + graceMs) });
    expect((await query("SELECT status,pushed_quantity FROM dropship.dropship_vendor_listings")).rows).toEqual([
      { status: "ended", pushed_quantity: 0 },
    ]);
    expect(
      (
        await query(
          "SELECT 1 FROM dropship.dropship_audit_events WHERE event_type='listing_withdrawal_send_reserved'",
        )
      ).rowCount,
    ).toBe(1);
    expect(notify).not.toHaveBeenCalled();
    await Promise.all([service.tick(), service.tick()]);
    await service.tick();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ eventType: "dropship_store_disconnected" }));
  });

  it("a poll with a repeated immutable conflict cannot certify the final order check", async () => {
    await start();
    await service.tick();
    time += 120000;
    await recordPoll(true);
    await service.tick();
    expect((await profile()).status).toBe("connected");
    expect((await profile()).withdrawal?.state).toBe("pending");
  });

  it.each([
    ["setup check", "FINAL_POLL_CHANGED"],
    ["sync cursor", "FINAL_POLL_CHANGED"],
    ["listing identity", "FINAL_IDENTITY_CHANGED"],
  ] as const)("keeps the store connected when the eBay %s changes after the final claim", async (evidence, code) => {
    await start();
    time += 30_000;
    await service.tick();
    time += 60_000;
    await recordPoll();
    const claim = await repository.claim(clock.now());
    if (!claim) throw new Error("Expected final eBay claim");
    expect(claim.action).toMatchObject({ kind: "ebayPoll", cutoffMs: time });

    // An earlier poll still postdates the disconnect request but misses the end of the late-sale window.
    const early = new Date(time - 1);
    if (evidence === "setup check") {
      await query("UPDATE dropship.dropship_store_setup_checks SET last_checked_at=$1", [early]);
    } else if (evidence === "sync cursor") {
      await query("UPDATE dropship.dropship_store_connections SET last_order_sync_at=$1", [early]);
    } else {
      await query("UPDATE catalog.product_variants SET product_id=99 WHERE id=4");
    }
    await repository.settle(claim, { kind: "confirmed", code: "FINAL_POLL_RECORDED" }, clock.now(), clock.now());
    expect(await profile()).toMatchObject({ status: "connected", withdrawal: { state: "review" } });
    expect((await query("SELECT last_code FROM dropship.dropship_store_withdrawals")).rows).toEqual([{ last_code: code }]);
    expect(withdraw).toHaveBeenCalledTimes(1);
  });

  it("does not close after local evidence of a relist invalidates the remote receipt", async () => {
    await start();
    await service.tick();
    time += 120000;
    await recordPoll();
    await query("UPDATE dropship.dropship_vendor_listings SET status='active',pushed_quantity=1");
    await service.tick();
    expect(await profile()).toMatchObject({ status: "connected", withdrawal: { state: "review" } });
    expect(withdraw).toHaveBeenCalledTimes(1);
  });

  it("refuses mismatched owners at the database boundary", async () => {
    await start();
    await query("INSERT INTO dropship.dropship_vendors VALUES(99)");
    await expect(query("UPDATE dropship.dropship_store_withdrawals SET vendor_id=99"))
      .rejects.toMatchObject({ code: "23503", constraint: "dropship_withdrawal_store_owner_fk" });
  });

  it("prevents a stale process or a restart from resending an admitted request", async () => {
    await start();
    const claim = await repository.claim(clock.now());
    expect(claim?.action.kind).toBe("item");
    expect(await repository.authorizeSend(claim!, clock.now())).toBe(true);
    expect(await repository.authorizeSend(claim!, clock.now())).toBe(false);
    time += 121000;
    withdraw.mockImplementationOnce(async (target, grant) => {
      expect(target.verifyOnly).toBe(true);
      expect(await grant()).toBe(false);
      return { kind: "confirmed", code: "OBSERVED_OFF_SALE" };
    });
    await service.tick();
    await repository.settle(claim!, { kind: "review", code: "STALE" }, clock.now(), clock.now());
    expect((await profile()).withdrawal?.confirmed).toBe(1);
  });

  async function leaseDeadlineMs(): Promise<number> {
    const result = await query("SELECT next_at FROM dropship.dropship_store_withdrawals");
    expect(result.rowCount).toBe(1);
    return result.rows[0].next_at.getTime();
  }

  // Advance the injected clock as a real PostgreSQL response arrives, avoiding sleeps or timing races.
  function expireOnResponse(statement: string, deadline: number) {
    afterQuery = (sql) => {
      if (!sql.includes(statement)) return;
      time = deadline;
      afterQuery = undefined;
    };
  }

  it("denies a send and a late outcome at lease expiry even before another worker claims", async () => {
    await start();
    const claim = await repository.claim(clock.now());
    if (claim?.action.kind !== "item") throw new Error("Expected an initial listing claim");
    time = await leaseDeadlineMs();
    expect(await repository.authorizeSend(claim, clock.now())).toBe(false);
    await repository.settle(claim, { kind: "confirmed", code: "EXPIRED" }, clock.now(), clock.now());
    expect((await query(`SELECT state,sent_at,checked_at,attempts FROM dropship.dropship_store_withdrawal_items`)).rows)
      .toEqual([{ state: "pending", sent_at: null, checked_at: null, attempts: 0 }]);
    expect((await query("SELECT event_type FROM dropship.dropship_audit_events")).rows)
      .toEqual([{ event_type: "listing_withdrawal_requested" }]);
    await service.tick();
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect((await profile()).withdrawal?.confirmed).toBe(1);
  });

  it("denies a reservation queued for a database connection past the deadline", async () => {
    await start();
    const claim = await repository.claim(clock.now());
    if (claim?.action.kind !== "item") throw new Error("Expected a listing claim");
    const deadline = await leaseDeadlineMs();
    const held: pg.PoolClient[] = [];
    let grant: Promise<boolean>;
    try {
      while (held.length < maxPoolConnections) held.push(await pool.connect());
      grant = repository.authorizeSend(claim, clock.now());
      expect(pool.waitingCount).toBe(1);
      time = deadline;
    } finally {
      for (const client of held) client.release();
    }
    expect(await grant).toBe(false);
    expect((await query("SELECT sent_at FROM dropship.dropship_store_withdrawal_items")).rows)
      .toEqual([{ sent_at: null }]);
  });

  it.each(["send", "settle"])("rechecks the lease after obtaining listing locks before %s", async (operation) => {
    await start();
    const claim = await repository.claim(clock.now());
    if (claim?.action.kind !== "item") throw new Error("Expected a listing claim");
    const deadline = await leaseDeadlineMs();
    expireOnResponse("FOR UPDATE OF l,wi", deadline);
    if (operation === "send") {
      expect(await repository.authorizeSend(claim, clock.now())).toBe(false);
    } else {
      await repository.settle(claim, { kind: "confirmed", code: "LATE_LOCK" }, clock.now(), clock.now());
    }
    expect(time).toBe(deadline);
    expect((await query("SELECT state,sent_at,checked_at FROM dropship.dropship_store_withdrawal_items")).rows)
      .toEqual([{ state: "pending", sent_at: null, checked_at: null }]);
    expect((await query("SELECT event_type FROM dropship.dropship_audit_events")).rows)
      .toEqual([{ event_type: "listing_withdrawal_requested" }]);
  });

  it("keeps the committed reservation but denies the provider when commit consumes the lease", async () => {
    await start();
    const grants: boolean[] = [];
    withdraw.mockImplementationOnce(async (_target, grant) => {
      expireOnResponse("COMMIT", await leaseDeadlineMs());
      grants.push(await grant());
      return { kind: "review", code: "SEND_DENIED" };
    });
    await service.tick();
    expect(grants).toEqual([false]);
    expect((await query("SELECT state,sent_at,checked_at FROM dropship.dropship_store_withdrawal_items")).rows)
      .toEqual([{ state: "pending", sent_at: new Date(first), checked_at: null }]);
    const retry = await repository.claim(clock.now());
    if (retry?.action.kind !== "item") throw new Error("Expected a read-only recovery claim");
    expect(retry.action.target.verifyOnly).toBe(true);
    expect(await repository.authorizeSend(retry, clock.now())).toBe(false);
    expect((await query(`SELECT 1 FROM dropship.dropship_audit_events
      WHERE event_type='listing_withdrawal_send_reserved'`)).rowCount).toBe(1);
  });

  it("keeps the store connected if the final order read consumes the lease", async () => {
    await start();
    await service.tick();
    time += 60_000;
    await recordPoll();
    const claim = await repository.claim(clock.now());
    if (claim?.action.kind !== "ebayPoll") throw new Error("Expected the final order check");
    const deadline = await leaseDeadlineMs();
    expireOnResponse("FROM dropship.dropship_marketplace_tracking_pushes", deadline);
    await repository.settle(claim, { kind: "confirmed", code: "FINAL_POLL_RECORDED" }, clock.now(), clock.now());
    expect(time).toBe(deadline);
    expect(await profile()).toMatchObject({ status: "connected", withdrawal: { state: "pending", confirmed: 1 } });
    expect((await query("SELECT finished_at FROM dropship.dropship_store_withdrawals")).rows)
      .toEqual([{ finished_at: null }]);
  });

  it("does not let a settled claim reuse the retry delay as a fresh lease", async () => {
    await start();
    const claim = await repository.claim(clock.now());
    if (claim?.action.kind !== "item") throw new Error("Expected a listing claim");
    const retryAt = new Date(time + 30_000);
    await repository.settle(claim, { kind: "retry", code: "READ_TIMEOUT" }, clock.now(), retryAt);
    expect(await repository.authorizeSend(claim, clock.now())).toBe(false);
    await repository.settle(claim, { kind: "confirmed", code: "STALE" }, clock.now(), clock.now());
    expect(await repository.claim(clock.now())).toBeNull();
    time = retryAt.getTime();
    await service.tick();
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect((await profile()).withdrawal?.confirmed).toBe(1);
  });

  it("retains the send marker after expiry and waits for a paid unfulfilled order on restart", async () => {
    await start();
    const claim = await repository.claim(clock.now());
    if (claim?.action.kind !== "item") throw new Error("Expected a listing claim");
    expect(await repository.authorizeSend(claim, clock.now())).toBe(true);
    time += 121_000;
    await repository.settle(claim, { kind: "confirmed", code: "LATE_RESPONSE" }, clock.now(), clock.now());
    expect((await query("SELECT state,sent_at,checked_at FROM dropship.dropship_store_withdrawal_items")).rows)
      .toEqual([{ state: "pending", sent_at: new Date(first), checked_at: null }]);
    await query("INSERT INTO dropship.dropship_order_intake VALUES(1,2,'accepted',$1,11,12,13,NULL,$1)", [clock.now()]);
    await query(`
      INSERT INTO dropship.dropship_order_economics_snapshots VALUES(11,345,'USD');
      INSERT INTO dropship.dropship_wallet_ledger VALUES(1,'settled','USD','11','order_intake','order_debit',-345);
      INSERT INTO oms.oms_orders VALUES(13,12,'partial')`);
    const grants: boolean[] = [];
    withdraw.mockImplementationOnce(async (_target, grant) => {
      grants.push(await grant());
      return { kind: "confirmed", code: "OBSERVED_OFF_SALE" };
    });
    await service.tick();
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect(withdraw.mock.calls[0][0].verifyOnly).toBe(true);
    expect(grants).toEqual([false]);
    time += 60_000;
    await recordPoll();
    await service.tick();
    expect(await profile()).toMatchObject({ status: "connected", withdrawal: { state: "review", confirmed: 1 } });
    expect((await query("SELECT last_code FROM dropship.dropship_store_withdrawals")).rows)
      .toEqual([{ last_code: "ORDERS_NEED_REVIEW" }]);
    expect((await query("SELECT status,amount_cents FROM dropship.dropship_wallet_ledger")).rows)
      .toEqual([{ status: "settled", amount_cents: -345 }]);
    expect((await query(`SELECT 1 FROM dropship.dropship_audit_events
      WHERE event_type='listing_withdrawal_send_reserved'`)).rowCount).toBe(1);
  });

  it("requires a fresh Shopify order check when the final response outlives its lease", async () => {
    await shopify();
    await start();
    await service.tick();
    time += 60_000;
    checkOrders.mockImplementationOnce(async () => {
      time += 121_000;
      return { kind: "confirmed", code: "LATE_ORDER_CHECK" };
    });
    await service.tick();
    expect(await profile()).toMatchObject({ status: "connected", withdrawal: { state: "pending" } });
    checkOrders.mockResolvedValueOnce({ kind: "review", code: "RECENT_SALE" });
    await service.tick();
    expect(checkOrders).toHaveBeenCalledTimes(2);
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect(await profile()).toMatchObject({ status: "connected", withdrawal: { state: "review" } });
  });

  it("rolls back a legacy failed push requeue while the disconnect awaits review", async () => {
    await query(`INSERT INTO dropship.dropship_listing_push_jobs VALUES(8,1,2,'failed');
      INSERT INTO dropship.dropship_listing_push_job_items VALUES(9,3,8,4,'failed','{}')`);
    await start();
    withdraw.mockResolvedValueOnce({ kind: "review", code: "REMOTE_UNCERTAIN" });
    await service.tick();
    await service.tick();
    expect((await profile()).withdrawal?.state).toBe("review");
    // Exercise the status transitions and listing timestamp in one implicit transaction, in
    // the order used by dropship-listing-push-ops.repository.ts for a live listing.
    await expect(query(`
      UPDATE dropship.dropship_listing_push_job_items SET status='queued' WHERE id=9 AND status='failed';
      UPDATE dropship.dropship_vendor_listings SET updated_at='2026-12-19T15:00:00Z' WHERE id=3;
      UPDATE dropship.dropship_listing_push_jobs SET status='queued' WHERE id=8 AND status='failed'`))
      .rejects.toMatchObject({ code: "23514", message: "DROPSHIP_STORE_WITHDRAWAL_PENDING" });
    expect((await query(`SELECT j.status AS job,i.status AS item,l.status AS listing,l.updated_at
      FROM dropship.dropship_listing_push_jobs j JOIN dropship.dropship_listing_push_job_items i ON i.job_id=j.id
      JOIN dropship.dropship_vendor_listings l ON l.id=i.listing_id WHERE j.id=8`)).rows)
      .toEqual([{ job: "failed", item: "failed", listing: "active", updated_at: null }]);
    expect(await profile()).toMatchObject({ status: "connected", withdrawal: { state: "review", review: 1 } });
  });

  it("revalidates the exact seller at send and never claims a changed store as finished", async () => {
    await start();
    const claim = await repository.claim(clock.now());
    await query("UPDATE dropship.dropship_store_connections SET external_account_id='swapped'");
    expect(await repository.authorizeSend(claim!, clock.now())).toBe(false);
    await repository.settle(claim!, { kind: "confirmed", code: "STALE_RESULT" }, clock.now(), clock.now());
    await service.tick();
    expect((await profile()).withdrawal?.state).toBe("review");
    expect(withdraw).not.toHaveBeenCalled();
  });

  it.each(["processing", "queued"])("refuses %s publication before accepting a disconnect", async (status) => {
    await query("UPDATE dropship.dropship_listing_push_jobs SET status=$1", [status]);
    await expect(start()).rejects.toMatchObject({ code: "DROPSHIP_WITHDRAWAL_CONFLICT" });
    expect((await profile()).status).toBe("connected");
  });

  it("admin removal includes legacy locally ended identities and never resends a lost response", async () => {
    await query("UPDATE dropship.dropship_vendor_listings SET status='ended'");
    await stores.disconnectStoreForAdmin({ ...args(), actor: { actorType: "admin", actorId: "operator" } });
    withdraw.mockImplementationOnce(async (_t, grant) => {
      await grant();
      throw new Error("transport interrupted");
    });
    await service.tick();
    time += 60000;
    withdraw.mockResolvedValue({ kind: "review", code: "REMOTE_UNCERTAIN" });
    await service.tick();
    expect(withdraw.mock.calls[1][0].verifyOnly).toBe(true);
    await service.tick();
    await service.tick();
    await service.tick();
    expect(notify).toHaveBeenCalledTimes(1);
    expect((await profile()).withdrawal).toMatchObject({ state: "review", review: 1 });
    await stores.disconnectStore({
      ...args(),
      idempotencyKey: "new-recheck",
      recheckWithdrawalId: (await profile()).withdrawal!.requestId,
    });
    await service.tick();
    expect(withdraw.mock.calls[2][0].verifyOnly).toBe(true);
  });

  it.each(["missing", "shared", "moved", "revoked"])("stops on %s evidence without dispatch", async (mode) => {
    await start();
    if (mode === "missing") await query("UPDATE dropship.dropship_listing_push_job_items SET result='{}'");
    if (mode === "shared")
      await query(
        "INSERT INTO dropship.dropship_vendor_listings SELECT 8,vendor_id,store_connection_id,9,platform,external_listing_id,'other','active' FROM dropship.dropship_vendor_listings",
      );
    if (mode === "moved")
      await query("UPDATE dropship.dropship_vendor_listings SET external_listing_id='different'");
    if (mode === "revoked") await query("UPDATE dropship.dropship_store_connections SET status='disconnected'");
    await service.tick();
    await service.tick();
    expect(withdraw).not.toHaveBeenCalled();
    expect((await profile()).withdrawal?.state).toBe("review");
  });

  it.each([
    "store_recovery_review",
    "payment_hold_expired",
    "order_intake_rejected",
    "marketplace_cancellation_processing",
    "marketplace_cancellation_retrying",
    "marketplace_cancellation_failed",
  ])("retains a store for unresolved %s even with no listing", async (status) => {
    await query("DELETE FROM dropship.dropship_vendor_listings");
    await query(
      "INSERT INTO dropship.dropship_order_intake(vendor_id,store_connection_id,status,cancellation_status) VALUES(1,2,'rejected',$1)",
      [status],
    );
    await expect(start()).rejects.toMatchObject({ code: "DROPSHIP_WITHDRAWAL_CONFLICT" });
    expect((await profile()).status).toBe("connected");
  });

  it.each(["conflict", "open", "older failed", "partial", "tracking missing", "debit missing", "complete"])(
    "requires order disposition and accounting, case %s",
    async (scenario) => {
      await start();
      await service.tick();
      time += 120000;
      await recordPoll();
      if (scenario === "conflict")
        await query(
          "INSERT INTO dropship.dropship_audit_events(vendor_id,store_connection_id,event_type,created_at) VALUES(1,2,'order_intake_immutable_payload_conflict',$1)",
          [clock.now()],
        );
      if (scenario === "open")
        await query("INSERT INTO dropship.dropship_unmatched_marketplace_orders VALUES(1,2,'open')");
      if (scenario === "older failed")
        await query("INSERT INTO dropship.dropship_order_intake VALUES(1,2,'failed','2026-12-11')");
      if (["partial", "tracking missing", "debit missing", "complete"].includes(scenario)) {
        await query("INSERT INTO dropship.dropship_order_intake VALUES(1,2,'accepted',$1,11,12,13,NULL,$1)", [
          clock.now(),
        ]);
        await query("INSERT INTO oms.oms_orders VALUES(13,12,$1)", [
          scenario === "partial" ? "partial" : "fulfilled",
        ]);
        if (scenario !== "tracking missing")
          await query("INSERT INTO dropship.dropship_marketplace_tracking_pushes VALUES(1,2,11,13,'succeeded')");
        await query("INSERT INTO dropship.dropship_order_economics_snapshots VALUES(11,345,'USD')");
        if (scenario !== "debit missing")
          await query(
            "INSERT INTO dropship.dropship_wallet_ledger VALUES(1,'settled','USD','11','order_intake','order_debit',-345)",
          );
      }
      await service.tick();
      expect((await profile()).status).toBe(scenario === "complete" ? "grace_period" : "connected");
      expect((await profile()).withdrawal?.state).toBe(scenario === "complete" ? undefined : "review");
    },
  );

  async function addSecondListing() {
    await query(`
      INSERT INTO catalog.product_variants VALUES(9,10);
      INSERT INTO dropship.dropship_vendor_listings
        (id,vendor_id,store_connection_id,product_variant_id,platform,external_listing_id,external_offer_id,status,pushed_quantity)
        SELECT 8,1,2,9,platform,'item-2','offer-2','active',100 FROM dropship.dropship_store_connections;
      INSERT INTO dropship.dropship_listing_push_job_items VALUES(11,8,6,9,'completed',
        '{"listingIntent":{"sku":"fixture-2","marketplaceConfig":{"marketplaceId":"EBAY_US"}},
          "push":{"externalListingId":"item-2","externalOfferId":"offer-2"}}')`);
  }

  it.each(["ebay", "shopify"])("re-inspects previously confirmed %s listings without another send", async platform => {
    if (platform === "shopify") await shopify();
    await addSecondListing();
    await query("INSERT INTO dropship.dropship_unmatched_marketplace_orders VALUES(1,2,'open')");
    // Listing 3 was already off sale. Listing 8 required a send reservation.
    withdraw.mockResolvedValueOnce({ kind: "confirmed", code: "ALREADY_OFF_SALE" });
    await start();
    await service.tick();
    await service.tick();
    time += 60_000;
    if (platform === "ebay") await recordPoll();
    await service.tick();
    const request = (await profile()).withdrawal!;
    expect(request).toMatchObject({ state: "review", confirmed: 2 });
    await query("DELETE FROM dropship.dropship_unmatched_marketplace_orders");
    const recheck = (key: string) => stores.disconnectStore({
      ...args(), idempotencyKey: key, recheckWithdrawalId: request.requestId,
    });
    expect((await recheck("check-again")).withdrawal).toMatchObject({ state: "pending", confirmed: 0 });
    withdraw.mockClear();
    const grants: boolean[] = [];
    withdraw.mockImplementation(async (target, grant) => {
      grants.push(await grant());
      return target.listingId === 3
        ? { kind: "review", code: "REPUBLISHED" }
        : { kind: "confirmed", code: "OFF_SALE" };
    });
    await service.tick();
    await service.tick();
    await service.tick();
    expect(await profile()).toMatchObject({ status: "connected", withdrawal: { state: "review", review: 1 } });
    // A fresh review must not erase the original confirmation or allow a later write.
    expect((await recheck("check-again")).withdrawal?.state).toBe("review");
    await recheck("check-once-more");
    const claim = await repository.claim(clock.now());
    if (claim?.action.kind !== "item") throw new Error("Expected a listing recheck");
    expect(claim.action.target).toMatchObject({ listingId: 3, verifyOnly: true });
    // Even if a caller drops the read-only flag, the database must deny the send.
    expect(await repository.authorizeSend({
      ...claim, action: { kind: "item", target: { ...claim.action.target, verifyOnly: false } },
    }, clock.now())).toBe(false);
    expect(withdraw.mock.calls.map(([target]) => [target.listingId, target.verifyOnly]))
      .toEqual([[3, true], [8, true]]);
    expect(grants).toEqual([false, false]);
    expect((await query(`SELECT listing_id,sent_at FROM dropship.dropship_store_withdrawal_items
      ORDER BY listing_id`)).rows).toEqual([{ listing_id: 3, sent_at: null }, { listing_id: 8, sent_at: new Date(first) }]);
  });

  it("cannot turn a Shopify selection recheck into a disconnect, including after a stale browser retry", async () => {
    await shopify();
    await addSecondListing();
    await start();
    await query("UPDATE dropship.dropship_store_withdrawals SET scope='selection'");
    withdraw.mockImplementationOnce(async (_target, grant) => {
      await grant();
      return { kind: "review", code: "READBACK_UNCERTAIN" };
    });
    await service.tick();
    await service.tick();
    await service.tick();
    const request = (await profile()).withdrawal!;
    expect(request).toMatchObject({ state: "review", scope: "selection", confirmed: 1, review: 1 });
    const recheck = () =>
      stores.disconnectStore({
        ...args(),
        idempotencyKey: "recheck-selection",
        recheckWithdrawalId: request.requestId,
      });
    await expect(start()).rejects.toMatchObject({ code: "DROPSHIP_WITHDRAWAL_CONFLICT" });
    expect((await recheck()).withdrawal).toMatchObject({ state: "pending", confirmed: 1, review: 0 });
    withdraw.mockClear();
    withdraw.mockImplementationOnce(async (target, grant) => {
      expect(target.verifyOnly).toBe(true);
      expect(await grant()).toBe(false);
      return { kind: "confirmed", code: "SELECTION_DRAFT" };
    });
    await service.tick();
    await service.tick();
    await expect(recheck()).rejects.toMatchObject({ code: "DROPSHIP_WITHDRAWAL_CONFLICT" });
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect(withdraw.mock.calls[0][0]).toMatchObject({ listingId: 3, verifyOnly: true });
    expect((await profile()).status).toBe("connected");
    expect((await profile()).withdrawal).toBeUndefined();
    expect(checkOrders).not.toHaveBeenCalled();
  });

  it.each([false, true])("requires Shopify order reconciliation before grace, recent sale %s", async (recent) => {
    await shopify();
    if (recent) checkOrders.mockResolvedValue({ kind: "review", code: "RECENT_SALE" });
    await start();
    await service.tick();
    time += 120000;
    await service.tick();
    expect(checkOrders).toHaveBeenCalledTimes(1);
    expect((await profile()).status).toBe(recent ? "connected" : "grace_period");
  });
});
