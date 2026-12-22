import { resolve } from "node:path";
import { config } from "dotenv";
import pg from "pg";
import type Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDirectPlanSubscriptionRepository } from "../../../subscriptions/direct-plan-subscription.api";
import { DropshipDirectSubscriptionService, DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE } from "../../application/dropship-direct-subscription-service";
import { PgShellzClubMembershipReader } from "../../infrastructure/shellz-club-membership.reader";

vi.mock("../../../../db", () => ({ pool: {} }));
config({ path: resolve(process.cwd(), ".env.test") });
const testUrl = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const describeDatabase = testUrl && disposable ? describe : describe.skip;
const clock = { now: () => new Date("2026-12-01T00:00:00Z") };
const checkout = {
  verifiedEmail: "dealer@example.invalid", billingOptionId: "annual",
  successUrl: "https://example.invalid/success", cancelUrl: "https://example.invalid/cancel",
};

describeDatabase("Direct .ops repurchase with an existing .dealer membership", () => {
  const schema = `direct_subscription_${process.pid}`;
  // Use the real repository queries (including catalog probes, advisory locks
  // and xmin), redirecting only their relation names to this test's schema.
  const qualify = (sql: string) => sql.replaceAll("membership.", schema + ".")
    .replaceAll("channels.channels", schema + ".channels").replaceAll("public.app_settings", schema + ".app_settings");
  let pool: pg.Pool;
  let repository: PgDirectPlanSubscriptionRepository;
  let reader: PgShellzClubMembershipReader;
  let created = false;

  beforeAll(async () => {
    if (!testUrl || !disposable || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(testUrl)) {
      throw new Error("Subscription tests require a distinct disposable PostgreSQL database.");
    }
    const max = 5;
    pool = new pg.Pool({
      connectionString: testUrl, max, connectionTimeoutMillis: 3_000,
      ssl: /localhost|127\.0\.0\.1/.test(testUrl) ? false : { rejectUnauthorized: true },
    });
    await pool.query(`CREATE SCHEMA ${schema}`);
    created = true;
    const scoped = {
      options: { max },
      get totalCount() { return pool.totalCount; },
      get idleCount() { return pool.idleCount; },
      get waitingCount() { return pool.waitingCount; },
      query: (sql: string, values?: unknown[]) => pool.query(qualify(sql), values),
      connect: async () => {
        const client = await pool.connect();
        return {
          query: (sql: string, values?: unknown[]) => client.query(qualify(sql), values),
          release: (discard?: boolean) => client.release(discard),
          on: client.on.bind(client), removeListener: client.removeListener.bind(client),
        };
      },
    } as unknown as pg.Pool;
    repository = new PgDirectPlanSubscriptionRepository(scoped);
    reader = new PgShellzClubMembershipReader(scoped, clock);
    await scoped.query(`
      CREATE TABLE membership.members (id text PRIMARY KEY, email text, status text,
        stripe_customer_id text, stripe_subscription_id text);
      CREATE TABLE membership.plans (id text PRIMARY KEY, name text, exclusivity_group text,
        includes_dropship boolean, is_active boolean DEFAULT true, is_available_for_purchase boolean DEFAULT true,
        is_free_tier boolean DEFAULT false, shopify_variant_id text, storefront_name text,
        flat_discount_bp integer, display_order integer, tier_level integer);
      CREATE TABLE membership.plan_billing_options (id text, plan_id text, display_name text,
        billing_interval text, price_cents integer, currency text, is_default boolean, sort_order integer,
        created_at timestamptz, is_active boolean DEFAULT true, auto_renew_enabled boolean DEFAULT true);
      CREATE TABLE membership.plan_variant_overrides (plan_id text, variant_id text, override_type text,
        fixed_price numeric, discount_percent numeric, is_active boolean);
      CREATE TABLE public.app_settings (dropship_channel_id integer);
      CREATE TABLE channels.channels (id integer, provider text, status text, name text);
      CREATE TABLE membership.plan_channel_access (plan_id text, channel_id integer, enabled boolean);
      CREATE TABLE membership.member_subscriptions (
        id text PRIMARY KEY DEFAULT 'new-ops', member_id text REFERENCES membership.members,
        plan_id text REFERENCES membership.plans, status text, billing_status text, cycle_ends_at timestamptz,
        stripe_subscription_id text UNIQUE, stripe_customer_id text, billing_provider text,
        plan_billing_option_id text, billing_interval text, cycle_started_at timestamptz,
        next_billing_date timestamptz, amount_paid_cents integer, failed_billing_count integer,
        created_at timestamptz, cancelled_at timestamptz, shopify_contract_id text, shopify_subscription_contract_gid text
      );
      INSERT INTO membership.members VALUES ('member', 'dealer@example.invalid', 'active', 'cus_member', NULL);
      INSERT INTO membership.plans (id,name,exclusivity_group,includes_dropship,shopify_variant_id)
        VALUES ('dealer','.dealer','storefront_membership',false,NULL), ('ops','.ops','dropship',true,'123');
      INSERT INTO membership.plan_billing_options VALUES ('annual','ops','Annual','yearly',9900,'USD',true,0,NULL);
      INSERT INTO membership.plan_variant_overrides VALUES ('dealer','123','fixed_price',60,NULL,true);
      INSERT INTO public.app_settings VALUES (103);
      INSERT INTO channels.channels VALUES (103,'dropship','active','Dropship');
      INSERT INTO membership.plan_channel_access VALUES ('ops',103,true);
    `);
  });

  beforeEach(async () => {
    await pool.query(qualify(`
      TRUNCATE membership.member_subscriptions;
      INSERT INTO membership.member_subscriptions (id,member_id,plan_id,status,billing_status,cycle_ends_at,stripe_subscription_id)
        VALUES ('dealer-term','member','dealer','active','current','2027-01-01',NULL),
               ('prior','member','ops','pending_downgrade','current','2026-11-30','sub_prior');
    `));
  });

  afterAll(async () => {
    try {
      if (created) await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await pool?.end();
    }
  });

  it("does not open another checkout during an unexpired pending downgrade", async () => {
    await pool.query(qualify(`UPDATE membership.member_subscriptions
      SET cycle_ends_at = '2026-12-15' WHERE id = 'prior'`));
    const list = vi.fn();
    const create = vi.fn();
    const service = new DropshipDirectSubscriptionService({
      repository, clock,
      stripeClient: { subscriptions: { list }, checkout: { sessions: { create } } } as unknown as Stripe,
    });
    expect(await reader.getEntitlementByMemberId("member")).toMatchObject({ status: "active", planId: "ops" });
    await expect(service.createSubscriptionCheckoutSession(checkout)).rejects.toMatchObject({
      code: "DROPSHIP_SUBSCRIPTION_ALREADY_ACTIVE",
    });
    expect(list).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("serializes two clicks for the same option and returns the single open session on retry", async () => {
    const open: unknown[] = [];
    const create = vi.fn(async (params: Stripe.Checkout.SessionCreateParams) => {
      // The first checkout holds the session-level advisory lock while awaiting Stripe.
      await expect(service.createSubscriptionCheckoutSession(checkout)).rejects.toMatchObject({
        code: "DROPSHIP_SUBSCRIPTION_CHECKOUT_BUSY",
      });
      const session = {
        id: "cs_one", mode: "subscription", status: "open", url: "https://example.invalid/one",
        expires_at: clock.now().getTime() / 1000 + 3600, metadata: params.metadata,
      };
      open.push(session);
      return session;
    });
    const service = new DropshipDirectSubscriptionService({
      repository, clock,
      stripeClient: {
        subscriptions: { list: async () => ({ data: [], has_more: false }) },
        checkout: { sessions: { list: async () => ({ data: open, has_more: false }), create } },
      } as unknown as Stripe,
    });
    const first = await service.createSubscriptionCheckoutSession(checkout);
    expect(first.sessionId).toBe("cs_one");
    expect(await service.createSubscriptionCheckoutSession(checkout)).toEqual(first);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({
      customer: "cus_member", metadata: { effective_price_cents: "6000", discount_source_plan: ".dealer" },
    });
  });

  function paidCheckout() {
    const metadata = {
      type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE, plan_id: "ops", member_id: "member",
      billing_option_id: "annual", billing_interval: "yearly", effective_price_cents: "6000",
      card_shellz_email: checkout.verifiedEmail,
    };
    const subscription = {
      id: "sub_new", customer: "cus_member", status: "active", metadata,
      current_period_start: clock.now().getTime() / 1000, current_period_end: Date.parse("2027-12-01T00:00:00Z") / 1000,
    };
    const session = {
      id: "cs_one", customer: subscription.customer, mode: "subscription", status: "complete",
      subscription: subscription.id, metadata,
    };
    return { subscription, session };
  }

  it("recovers a failed vendor sync on payment redelivery without a second purchase or retirement", async () => {
    const { session, subscription } = paidCheckout();
    const cancel = vi.fn();
    const create = vi.fn();
    const sync = vi.fn(async (memberId: string) => {
      expect(await reader.getEntitlementByMemberId(memberId)).toMatchObject({ status: "active", planId: "ops" });
    }).mockRejectedValueOnce(new Error("internal database detail"));
    const error = vi.fn();
    const service = new DropshipDirectSubscriptionService({
      repository, clock, webhookSecret: "fixture", onEntitlementChanged: sync, logger: { error },
      stripeClient: {
        subscriptions: { retrieve: async () => subscription, cancel }, checkout: { sessions: { create } },
        webhooks: { constructEvent: () => ({ type: "checkout.session.completed", data: { object: session } }) },
      } as unknown as Stripe,
    });
    const deliver = () => service.handleVerifiedStripeWebhook({ rawBody: Buffer.from("{}"), signature: "fixture" });
    await expect(deliver()).rejects.toMatchObject({
      code: "DROPSHIP_SUBSCRIPTION_ACCESS_SYNC_PENDING", context: { retryable: true },
    });
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      code: "DROPSHIP_SUBSCRIPTION_ACCESS_SYNC_PENDING", context: expect.objectContaining({ memberId: "member" }),
    }));
    expect(JSON.stringify(error.mock.calls)).not.toContain("internal database detail");
    await expect(service.createSubscriptionCheckoutSession(checkout)).rejects.toMatchObject({
      code: "DROPSHIP_SUBSCRIPTION_ALREADY_ACTIVE",
    });
    await expect(deliver()).resolves.toEqual({ handled: true, action: "dropship_subscription_activated" });
    expect(sync).toHaveBeenCalledTimes(2);
    expect(create).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledExactlyOnceWith("sub_prior");
    const rows = await pool.query(qualify("SELECT id FROM membership.member_subscriptions WHERE status = 'active' ORDER BY id"));
    expect(rows.rows).toEqual([{ id: "dealer-term" }, { id: "new-ops" }]);
  });

  it("refreshes a losing browser snapshot after a webhook commits, preserving .dealer and one active .ops", async () => {
    const { session, subscription } = paidCheckout();
    const cancel = vi.fn();
    const retrieve = vi.fn().mockResolvedValue(subscription).mockImplementationOnce(async () => {
      // Real webhook persistence happens after confirmation reads xmin and before its write.
      await expect(service.handleVerifiedStripeWebhook({ rawBody: Buffer.from("{}"), signature: "fixture" }))
        .resolves.toMatchObject({ action: "dropship_subscription_activated" });
      return subscription;
    });
    const service = new DropshipDirectSubscriptionService({
      repository, clock, webhookSecret: "fixture",
      stripeClient: {
        subscriptions: { retrieve, cancel }, checkout: { sessions: { retrieve: async () => session } },
        webhooks: { constructEvent: () => ({ type: "checkout.session.completed", data: { object: session } }) },
      } as unknown as Stripe,
    });
    expect((await reader.getEntitlementByMemberId("member"))?.status).not.toBe("active");
    await expect(service.confirmCheckoutSession({ sessionId: session.id, expectedEmail: checkout.verifiedEmail }))
      .resolves.toMatchObject({ memberId: "member", memberSubscriptionId: "new-ops" });
    expect(retrieve).toHaveBeenCalledTimes(3);
    expect(cancel).toHaveBeenCalledExactlyOnceWith("sub_prior");
    expect(await reader.getEntitlementByMemberId("member")).toMatchObject({ status: "active", planId: "ops" });
    const result = await pool.query(qualify("SELECT id, status FROM membership.member_subscriptions ORDER BY id"));
    expect(result.rows).toEqual([
      { id: "dealer-term", status: "active" }, { id: "new-ops", status: "active" }, { id: "prior", status: "expired" },
    ]);
    await expect(service.createSubscriptionCheckoutSession(checkout)).rejects.toMatchObject({
      code: "DROPSHIP_SUBSCRIPTION_ALREADY_ACTIVE",
    });
  });
});
