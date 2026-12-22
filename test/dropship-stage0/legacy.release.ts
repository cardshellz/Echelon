import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { PgDirectPlanSubscriptionRepository } from "../../server/modules/subscriptions/infrastructure/direct-plan-subscription.repository";
import { DropshipDirectSubscriptionService } from "../../server/modules/dropship/application/dropship-direct-subscription-service";
import { PgShellzClubMembershipReader } from "../../server/modules/dropship/infrastructure/shellz-club-membership.reader";
import { migration, releasePool } from "./database";

vi.mock("../../server/db", () => ({ pool: {}, db: {} }));
const pool = releasePool("stage0_fixtures");
const clock = { now: () => new Date("2026-12-17T15:00:00Z") };
const member = "review-member";
const email = "review@example.invalid";
const reader = new PgShellzClubMembershipReader(pool, clock);

beforeAll(async () => {
  await pool.query("CREATE SCHEMA membership; CREATE SCHEMA channels;");
  for (const table of [
    "membership.members", "membership.member_subscriptions", "membership.plans",
    "membership.plan_billing_options", "membership.plan_variant_overrides",
    "membership.plan_channel_access", "channels.channels", "public.app_settings",
  ]) {
    await pool.query(migration("baseline/schema.sql", "CREATE TABLE " + table + " (", "\n);") + "\n);");
  }
  // Only the columns and key used by this fixture from Shellz migrations
  // 20261215_01_stackable_plan_exclusivity_groups and 20261216_02_billing_option_variants_groups_and_stripe.
  await pool.query(`
    ALTER TABLE membership.plans ADD COLUMN exclusivity_group text NOT NULL DEFAULT 'storefront_membership';
    ALTER TABLE membership.member_subscriptions
      ADD COLUMN exclusivity_group text NOT NULL DEFAULT 'storefront_membership',
      ADD COLUMN billing_provider text NOT NULL DEFAULT 'shopify',
      ADD COLUMN stripe_subscription_id text,
      ADD COLUMN stripe_customer_id text;
    CREATE UNIQUE INDEX uq_member_subscriptions_stripe_subscription_id
      ON membership.member_subscriptions (stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;
    ALTER TABLE membership.plan_billing_options ADD COLUMN shopify_variant_id text;
    INSERT INTO membership.members(id,email,shopify_customer_id,stripe_customer_id)
      VALUES ('review-member','review@example.invalid','demo','cus_review');
    INSERT INTO membership.plans(id,name,billing_interval,is_available_for_purchase,exclusivity_group,includes_dropship)
      VALUES ('ops','Ops','monthly',true,'dropship',true);
    INSERT INTO membership.plan_billing_options(id,plan_id,key,display_name,billing_interval,price_cents,auto_renew_enabled)
      VALUES ('ops-month','ops','month','Monthly','monthly',1499,true);
    INSERT INTO public.app_settings(dropship_channel_id) VALUES (51);
    INSERT INTO channels.channels(id,name,provider,status) VALUES (51,'Dropship OMS','dropship','active');
    INSERT INTO membership.plan_channel_access(plan_id,channel_id,enabled) VALUES ('ops',51,true);
  `);
});
afterAll(() => pool.end());
beforeEach(async () => {
  await pool.query(`
    TRUNCATE membership.member_subscriptions;
    UPDATE membership.members SET status='active';
    UPDATE membership.plan_channel_access SET enabled=true;
  `);
});

function subscription(status: string) {
  return {
    id: "sub_review", status, customer: "cus_review",
    items: { data: [{
      current_period_start: 1797519600, current_period_end: 1800198000,
      price: { unit_amount: 1499, recurring: { interval: "month" } },
    }] },
    metadata: {
      member_id: member, plan_id: "ops", type: "dropship_plan_subscription",
      billing_option_id: "ops-month", billing_interval: "monthly",
    },
  };
}

function fixture() {
  let remote = "active";
  const create = vi.fn(async () => ({ id: "cs_review", url: "https://checkout.invalid/review" }));
  const stripe = {
    webhooks: { constructEvent: (body: Buffer) => JSON.parse(body.toString("utf8")) },
    subscriptions: { list: async () => ({ data: [], has_more: false }), retrieve: async () => subscription(remote) },
    checkout: { sessions: { list: async () => ({ data: [], has_more: false }), create } },
  };
  const service = new DropshipDirectSubscriptionService({
    repository: new PgDirectPlanSubscriptionRepository(pool),
    clock, stripeClient: stripe as unknown as Stripe, webhookSecret: "stub-only",
  });
  async function deliver(sequence: number, type: string, record: object) {
    const event = { id: "evt_" + sequence, type, created: 1797519600 + sequence, data: { object: record } };
    await service.handleVerifiedStripeWebhook({ signature: "mocked", rawBody: Buffer.from(JSON.stringify(event)) });
    return (await reader.getEntitlementByMemberId(member))?.status;
  }
  const checkout = () => service.createSubscriptionCheckoutSession({
    verifiedEmail: email, billingOptionId: "ops-month",
    successUrl: "https://return.invalid", cancelUrl: "https://cancel.invalid",
  });
  return { service, checkout, create, deliver, cancel: () => { remote = "canceled"; } };
}

async function activeSubscription() {
  const f = fixture();
  expect(await f.deliver(1, "checkout.session.completed", {
    mode: "subscription", metadata: { type: "dropship_plan_subscription" },
    subscription: "sub_review", customer: "cus_review",
  })).toBe("active");
  return f;
}

it("B01.list hides the plan when its channel is disabled", async () => {
  const { service } = fixture();
  expect((await service.listPurchasableOptions(email)).options).toHaveLength(1);
  await pool.query("UPDATE membership.plan_channel_access SET enabled=false");
  expect((await service.listPurchasableOptions(email)).options).toHaveLength(0);
});

it("B01.checkout refuses a disabled channel before creating a Stripe session", async () => {
  await pool.query("UPDATE membership.plan_channel_access SET enabled=false");
  const { checkout, create } = fixture();
  await expect.soft(checkout()).rejects.toMatchObject({ code: "DROPSHIP_SUBSCRIPTION_OPTION_NOT_FOUND" });
  expect(create).not.toHaveBeenCalled();
});

it("B05.lock allows an unrelated member read during checkout", async () => {
  const { checkout, create } = fixture();
  create.mockImplementationOnce(async () => {
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query("SET LOCAL lock_timeout = '500ms'");
      await other.query("SELECT count(*) FROM membership.member_subscriptions");
      return { id: "cs_review", url: "https://checkout.invalid/review" };
    } finally {
      try { await other.query("ROLLBACK"); } finally { other.release(); }
    }
  });
  await checkout();
  expect(create).toHaveBeenCalledTimes(1);
});

it("B03.cancel rejects a stale active event after cancellation", async () => {
  const { cancel, deliver } = await activeSubscription();
  cancel();
  expect(await deliver(3, "customer.subscription.deleted", subscription("canceled"))).toBe("lapsed");
  expect(await deliver(2, "customer.subscription.updated", subscription("active"))).toBe("lapsed");
});

it("B03.invoice preserves paid status after a delayed failure for the same invoice", async () => {
  const { deliver } = await activeSubscription();
  const invoice = { id: "in_review", subscription: "sub_review" };
  expect(await deliver(3, "invoice.payment_succeeded", { ...invoice, status: "paid" })).toBe("active");
  expect(await deliver(2, "invoice.payment_failed", { ...invoice, status: "open" })).toBe("active");
});

it("B03.suspension preserves staff suspension during a billing update", async () => {
  const { deliver } = await activeSubscription();
  await pool.query("UPDATE membership.members SET status='suspended'");
  expect((await reader.getEntitlementByMemberId(member))?.status).toBe("suspended");
  expect.soft(await deliver(2, "customer.subscription.updated", subscription("active"))).toBe("suspended");
  expect((await pool.query("SELECT status FROM membership.members")).rows).toEqual([{ status: "suspended" }]);
});
