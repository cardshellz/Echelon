import Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { PgDirectPlanSubscriptionRepository } from "../../../subscriptions/direct-plan-subscription.api";
import {
  computeWholesaleSheetPriceCents,
  DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
  DropshipDirectSubscriptionService,
} from "../../application/dropship-direct-subscription-service";

describe("computeWholesaleSheetPriceCents", () => {
  it("applies distinct fixed_price overrides per billing-option variant from the .club pricing sheet", () => {
    const overrides = [
      {
        variant_id: "gid://shopify/ProductVariant/111",
        override_type: "fixed_price",
        fixed_price: "60.00",
        discount_percent: null,
        is_active: true,
      },
      {
        variant_id: "222",
        override_type: "fixed_price",
        fixed_price: "9.99",
        discount_percent: null,
        is_active: true,
      },
    ];

    expect(
      computeWholesaleSheetPriceCents({
        retailPriceCents: 9900,
        targetVariantId: "111",
        overrides,
        flatDiscountBp: 0,
      }),
    ).toBe(6000);

    expect(
      computeWholesaleSheetPriceCents({
        retailPriceCents: 1499,
        targetVariantId: "gid://shopify/ProductVariant/222",
        overrides,
        flatDiscountBp: 0,
      }),
    ).toBe(999);
  });

  it("honors exclude override even when the storefront plan has a flat discount", () => {
    expect(
      computeWholesaleSheetPriceCents({
        retailPriceCents: 9900,
        targetVariantId: "111",
        overrides: [
          {
            variant_id: "111",
            override_type: "exclude",
            fixed_price: null,
            discount_percent: null,
            is_active: true,
          },
        ],
        flatDiscountBp: 2000,
      }),
    ).toBe(9900);
  });

  it("applies flat_percent override when configured", () => {
    expect(
      computeWholesaleSheetPriceCents({
        retailPriceCents: 10000,
        targetVariantId: "111",
        overrides: [
          {
            variant_id: "111",
            override_type: "flat_percent",
            fixed_price: null,
            discount_percent: "25",
            is_active: true,
          },
        ],
        flatDiscountBp: 0,
      }),
    ).toBe(7500);
  });
});

describe("DropshipDirectSubscriptionService", () => {
  const fixedNow = new Date("2026-12-16T15:00:00.000Z");

  function createFakePool(
    options: {
      channel?: "enabled" | "disabled" | "missing";
      lockAvailable?: boolean;
      checkoutLocks?: Set<string>;
      unlockAvailable?: boolean;
      schemaReady?: boolean;
      observedVersion?: string;
      currentVersion?: string;
      currentStatus?: string;
      hasMember?: boolean;
      hasClubMembership?: boolean;
      storefrontPlan?: string;
      hasExistingOps?: boolean;
      existingActiveDropshipSubOnUpsert?: {
        id: string;
        plan_id: string;
        status: string;
        cycle_ends_at: Date | null;
        cancelled_at: Date | null;
        billing_provider: string;
        stripe_subscription_id: string | null;
        shopify_contract_id: string | null;
      } | null;
    } = {},
  ) {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    let persistedStripeCustomerId: string | null = options.hasMember === false ? null : "cus_existing";
    const client = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes("pg_try_advisory_lock")) {
          const locked = (options.lockAvailable ?? true) && !options.checkoutLocks?.has(String(params[0]));
          if (locked) options.checkoutLocks?.add(String(params[0]));
          return { rows: [{ locked }] };
        }
        if (sql.includes("pg_advisory_unlock")) {
          options.checkoutLocks?.delete(String(params[0]));
          return { rows: [{ unlocked: options.unlockAvailable ?? true }] };
        }
        if (sql.includes("FROM pg_index")) return { rows: [{ ready: options.schemaReady ?? true }] };
        if (sql.includes("FROM public.app_settings")) {
          return { rows: [{ dropship_channel_id: 103 }] };
        }
        if (sql.includes("FROM membership.plan_billing_options o")) {
          return {
            rows: [
              {
                option_id: "opt_ops_annual",
                plan_id: "plan_ops",
                plan_name: ".ops",
                storefront_name: ".ops",
                display_name: "Annual",
                billing_interval: "yearly",
                price_cents: 9900,
                currency: "USD",
                is_default: true,
                sort_order: 0,
                option_variant_id: "var_ops_annual",
                plan_variant_id: "var_ops_annual",
                includes_dropship: true,
                exclusivity_group: "dropship",
              },
              {
                option_id: "opt_ops_monthly",
                plan_id: "plan_ops",
                plan_name: ".ops",
                storefront_name: ".ops",
                display_name: "Monthly",
                billing_interval: "monthly",
                price_cents: 1499,
                currency: "USD",
                is_default: false,
                sort_order: 1,
                option_variant_id: "var_ops_monthly",
                plan_variant_id: "var_ops_annual",
                includes_dropship: true,
                exclusivity_group: "dropship",
              },
            ],
          };
        }
        if (sql.includes("FROM membership.plan_channel_access")) {
          if (options.channel === "missing") return { rows: [] };
          return {
            rows: [
              {
                plan_id: "plan_ops",
                channel_id: 103,
                enabled: options.channel !== "disabled",
                provider: "dropship",
                status: "active",
              },
            ],
          };
        }
        if (sql.includes("FROM membership.members") && sql.includes("LOWER(email)")) {
          if (options.hasMember === false && !persistedStripeCustomerId) {
            return { rows: [] };
          }
          return {
            rows: [
              {
                id: options.hasMember === false ? "member_new" : "member_1",
                email: "vendor@example.com",
                stripe_customer_id: persistedStripeCustomerId,
              },
            ],
          };
        }
        if (sql.includes("INSERT INTO membership.members")) {
          return { rows: [{ id: "member_new" }] };
        }
        if (sql.includes("RETURNING stripe_customer_id")) {
          persistedStripeCustomerId = String(params[1] ?? "");
          return { rows: [{ stripe_customer_id: persistedStripeCustomerId }] };
        }
        if (
          sql.includes("FROM membership.member_subscriptions ms") &&
          sql.includes("storefront_membership") &&
          sql.includes("p.is_free_tier = false")
        ) {
          if (!options.hasClubMembership) {
            return { rows: [] };
          }
          return {
            rows: [
              {
                plan_id: "plan_club",
                plan_name: options.storefrontPlan ?? ".club",
                storefront_name: options.storefrontPlan ?? ".club",
                flat_discount_bp: 0,
                is_free_tier: false,
                cycle_ends_at: new Date("2027-06-01T00:00:00.000Z"),
              },
            ],
          };
        }
        if (
          sql.includes("FROM membership.member_subscriptions ms") &&
          sql.includes(" = 'storefront_membership'")
        ) {
          return options.hasClubMembership ? { rows: [{ id: "sub_club" }] } : { rows: [] };
        }
        if (sql.includes("FROM membership.plans") && sql.includes("is_free_tier = true")) {
          return { rows: [{ id: "plan_core", billing_interval: "lifetime" }] };
        }
        if (sql.includes("FROM membership.plan_variant_overrides")) {
          return {
            rows: [
              {
                variant_id: "var_ops_annual",
                override_type: "fixed_price",
                fixed_price: "60.00",
                discount_percent: null,
                is_active: true,
              },
              {
                variant_id: "var_ops_monthly",
                override_type: "fixed_price",
                fixed_price: "9.99",
                discount_percent: null,
                is_active: true,
              },
            ],
          };
        }
        if (sql.includes("FOR UPDATE OF ms")) {
          return options.existingActiveDropshipSubOnUpsert
            ? { rows: [options.existingActiveDropshipSubOnUpsert] }
            : { rows: [] };
        }
        if (
          sql.includes("FROM membership.member_subscriptions ms") &&
          sql.includes("shopify_subscription_contract_gid")
        ) {
          return options.hasExistingOps ? { rows: [{ id: "sub_ops_active" }] } : { rows: [] };
        }
        if (sql.includes("SELECT id, email FROM membership.members WHERE id = $1")) {
          return { rows: [{ id: "member_1", email: "vendor@example.com" }] };
        }
        if (sql.includes("SELECT xmin::text AS version")) {
          return { rows: options.observedVersion ? [{ version: options.observedVersion }] : [] };
        }
        if (sql.includes("WHERE stripe_subscription_id = $1") && options.currentVersion) {
          return { rows: [{
            id: "local", member_id: "member_1", plan_id: "plan_ops", stripe_customer_id: "cus_existing",
            version: options.currentVersion, status: options.currentStatus ?? "active",
          }] };
        }
        if (sql.includes("WHERE stripe_subscription_id = $1")) {
          return { rows: [] };
        }
        if (sql.includes("SELECT COALESCE(NULLIF(TRIM(to_jsonb(p)->>'exclusivity_group')")) {
          return { rows: [{ exclusivity_group: "dropship" }] };
        }
        if (sql.includes("INSERT INTO membership.member_subscriptions") && sql.includes("RETURNING id")) {
          return { rows: [{ id: "sub_ops_stripe_1" }] };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
    };

    const pool = {
      options: { max: 10 },
      connect: vi.fn(async () => client),
      query: client.query,
    };

    return { pool: pool as any, client, queries };
  }

  const checkoutInput = {
    verifiedEmail: "vendor@example.com",
    billingOptionId: "opt_ops_annual",
    successUrl: "https://return.invalid",
    cancelUrl: "https://cancel.invalid",
  };

  it.each(["missing", "disabled"] as const)("blocks both cadences for %s access on a configured channel", async channel => {
    const { pool, queries } = createFakePool({ channel });
    const create = vi.fn();
    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool),
      clock: { now: () => fixedNow }, stripeClient: { checkout: { sessions: { create } } } as any,
    });
    expect((await service.listPurchasableOptions(null)).options).toEqual([]);
    for (const billingOptionId of ["opt_ops_annual", "opt_ops_monthly"]) {
      await expect(service.createSubscriptionCheckoutSession({ ...checkoutInput, billingOptionId }))
        .rejects.toMatchObject({ code: "DROPSHIP_SUBSCRIPTION_OPTION_NOT_FOUND" });
    }
    expect(create).not.toHaveBeenCalled();
    expect(queries.some(({ sql }) => /INSERT INTO|ALTER TABLE|CREATE UNIQUE INDEX/.test(sql))).toBe(false);
  });

  it("serializes monthly and annual checkouts for the same normalized account across clients", async () => {
    const checkoutLocks = new Set<string>();
    const start = async (billingOptionId: string, email: string) => {
      const { pool } = createFakePool({ checkoutLocks });
      return new DropshipDirectSubscriptionService({
        repository: new PgDirectPlanSubscriptionRepository(pool), clock: { now: () => fixedNow },
        stripeClient: {
          subscriptions: { list: async () => ({ data: [], has_more: false }) },
          checkout: { sessions: { list: async () => ({ data: [], has_more: false }), create } },
        } as any,
      }).createSubscriptionCheckoutSession({ ...checkoutInput, verifiedEmail: email, billingOptionId });
    };
    const create = vi.fn(async () => {
      expect(checkoutLocks.has("vendor@example.com")).toBe(true);
      await expect(start("opt_ops_monthly", "Vendor@Example.com"))
        .rejects.toMatchObject({ code: "DROPSHIP_SUBSCRIPTION_CHECKOUT_BUSY" });
      return { id: "cs_new", url: "https://checkout.invalid" };
    });
    await expect(start("opt_ops_annual", checkoutInput.verifiedEmail)).resolves.toMatchObject({ sessionId: "cs_new" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(checkoutLocks.size).toBe(0);
  });

  it("commits before provider calls and releases the checkout lease when the provider throws", async () => {
    const { pool, queries, client } = createFakePool();
    const list = vi.fn(async () => {
      expect(queries.at(-1)?.sql).toBe("COMMIT");
      throw new Error("provider offline");
    });
    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool),
      clock: { now: () => fixedNow }, stripeClient: { subscriptions: { list } } as any,
    });
    await expect(service.createSubscriptionCheckoutSession(checkoutInput)).rejects.toThrow("provider offline");
    expect(queries.at(-1)?.sql).toContain("pg_advisory_unlock");
    expect(client.release).toHaveBeenCalledWith(false);
  });

  it.each([
    [{ lockAvailable: false }, "Checkout is busy"],
    [{ schemaReady: false }, "DIRECT_SUBSCRIPTION_STRIPE_UNIQUENESS_REQUIRED"],
    [{ unlockAvailable: false, channel: "disabled" as const }, "DIRECT_SUBSCRIPTION_CHECKOUT_UNLOCK_FAILED"],
  ] as const)("fails closed on unavailable lease or database prerequisites %#", async (options, message) => {
    const { pool, client } = createFakePool(options);
    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool),
      clock: { now: () => fixedNow }, stripeClient: {} as any,
    });
    await expect(service.createSubscriptionCheckoutSession(checkoutInput)).rejects.toThrow(message);
    expect(client.release).toHaveBeenCalledTimes(1);
    if ("unlockAvailable" in options) expect(client.release).toHaveBeenCalledWith(true);
  });

  it.each(["cancelled", "expired"])("preserves terminal %s even when a provider read says active", async currentStatus => {
    const { pool, queries } = createFakePool({ currentVersion: "9", currentStatus });
    const repo = new PgDirectPlanSubscriptionRepository(pool);
    const input = {
      memberId: "member_1", planId: "plan_ops", billingOptionId: "opt_ops_annual",
      billingInterval: "yearly" as const, mappedStatus: "active" as const, billingStatus: "current" as const,
      cycleStart: fixedNow, cycleEnd: null, cancelAtPeriodEnd: false, unitAmountCents: 9900,
      stripeSubscriptionId: "sub_1", stripeCustomerId: "cus_existing", now: fixedNow,
    };
    await expect(repo.upsertDirectStripeSubscription({ ...input, observedVersion: "8" }))
      .rejects.toThrow("DIRECT_SUBSCRIPTION_PROVIDER_SNAPSHOT_STALE");
    expect(await repo.upsertDirectStripeSubscription({ ...input, observedVersion: "9" }))
      .toMatchObject({ outcome: "terminal_state_conflict" });
    expect(queries.some(({ sql }) => /UPDATE membership|INSERT INTO/.test(sql))).toBe(false);
  });

  it.each(["expired", "cancelled"])("holds a paid renewal for review when membership is %s", async currentStatus => {
    const { pool, queries } = createFakePool({
      observedVersion: "9", currentVersion: "9", currentStatus, hasClubMembership: true,
    });
    const paid = {
      id: "sub_1", status: "active", customer: "cus_existing",
      latest_invoice: { id: "in_paid", status: "paid" },
      metadata: {
        type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE, member_id: "member_1", plan_id: "plan_ops",
        billing_option_id: "opt_ops_annual", billing_interval: "yearly", effective_price_cents: "9900",
        duplicate_resolution_required: "true",
      },
    };
    const retrieve = vi.fn(async () => paid);
    const create = vi.fn();
    const cancel = vi.fn();
    const refund = vi.fn();
    const stripe = {
      webhooks: { constructEvent: () => ({
        type: "invoice.payment_succeeded", data: { object: { id: "in_paid", subscription: paid.id } },
      }) },
      subscriptions: { list: async () => ({ data: [paid], has_more: false }), retrieve, cancel },
      checkout: { sessions: { create } }, refunds: { create: refund },
    };
    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool), webhookSecret: "stub",
      clock: { now: () => fixedNow }, stripeClient: stripe as any,
    });
    const conflict = {
      code: "DROPSHIP_SUBSCRIPTION_RECONCILIATION_REQUIRED",
      context: { retryable: true, requiresReview: true },
    };
    for (let i = 0; i < 2; i++) {
      await expect(service.handleVerifiedStripeWebhook({ rawBody: Buffer.from("{}"), signature: "stub" }))
        .rejects.toMatchObject(conflict);
    }
    await expect(service.createSubscriptionCheckoutSession(checkoutInput)).rejects.toMatchObject(conflict);
    expect(retrieve).toHaveBeenCalledTimes(3);
    expect(queries.some(({ sql }) => /UPDATE membership.member_subscriptions|INSERT INTO membership.member_subscriptions/.test(sql))).toBe(false);
    for (const operation of [create, cancel, refund]) expect(operation).not.toHaveBeenCalled();

    for (const changed of [
      { ...paid, status: "canceled" }, { ...paid, customer: "cus_other" },
      { ...paid, metadata: { ...paid.metadata, member_id: "other" } },
      { ...paid, metadata: { ...paid.metadata, plan_id: "other" } },
    ]) {
      retrieve.mockResolvedValueOnce(changed);
      await expect(service.createSubscriptionCheckoutSession(checkoutInput))
        .rejects.toMatchObject({ code: "DROPSHIP_SUBSCRIPTION_STATE_CONFLICT" });
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("applies the current invoice attempt count once per snapshot and preserves staff status", async () => {
    const { pool, queries } = createFakePool({ observedVersion: "5", currentVersion: "5" });
    const stripe = {
      webhooks: { constructEvent: () => ({
        type: "invoice.payment_succeeded", data: { object: { id: "in_old", subscription: "sub_1" } },
      }) },
      subscriptions: { retrieve: vi.fn(async () => ({
        id: "sub_1", status: "past_due", customer: "cus_existing",
        latest_invoice: { id: "in_current", status: "open", attempt_count: 2 },
        metadata: {
          type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE, member_id: "member_1", plan_id: "plan_ops",
          billing_interval: "yearly", billing_option_id: "opt_ops_annual", effective_price_cents: "9900",
        },
      })) },
    };
    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool), webhookSecret: "stub",
      clock: { now: () => fixedNow }, stripeClient: stripe as any,
    });
    for (let delivery = 0; delivery < 2; delivery++) {
      await expect(service.handleVerifiedStripeWebhook({ rawBody: Buffer.from("{}"), signature: "stub" }))
        .resolves.toMatchObject({ action: "dropship_subscription_reconciled" });
    }
    const writes = queries.filter(({ sql }) => sql.includes("UPDATE membership.member_subscriptions"));
    expect(writes.map(({ params }) => [params[7], params[10]])).toEqual([["past_due", 2], ["past_due", 2]]);
    expect(queries.filter(({ sql }) => sql.includes("UPDATE membership.members"))
      .every(({ sql }) => !sql.includes("status = 'active'"))).toBe(true);
  });

  it("returns retail prices unverified and applies .club pricing sheet overrides once verified", async () => {
    const { pool } = createFakePool({ hasMember: true, hasClubMembership: true });
    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool),
      clock: { now: () => fixedNow },
    });

    const unverified = await service.listPurchasableOptions(null);
    expect(unverified.emailVerified).toBe(false);
    expect(unverified.options.map((o) => [o.billingInterval, o.effectivePriceCents])).toEqual([
      ["yearly", 9900],
      ["monthly", 1499],
    ]);

    const verified = await service.listPurchasableOptions("vendor@example.com");
    expect(verified.emailVerified).toBe(true);
    expect(verified.activeStorefrontPlanName).toBe(".club");
    expect(
      verified.options.map((o) => [
        o.billingInterval,
        o.retailPriceCents,
        o.effectivePriceCents,
        o.discountSourcePlanName,
      ]),
    ).toEqual([
      ["yearly", 9900, 6000, ".club"],
      ["monthly", 1499, 999, ".club"],
    ]);
  });

  it("repurchases a cancelled .ops term on the same .dealer account and activates the new webhook subscription", async () => {
    const { pool, queries } = createFakePool({ hasClubMembership: true, storefrontPlan: ".dealer" });
    const metadata = {
      type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE, member_id: "member_1", card_shellz_email: "vendor@example.com",
      plan_id: "plan_ops", billing_option_id: "opt_ops_annual", effective_price_cents: "6000", billing_interval: "yearly",
    };
    const prior = { id: "sub_prior", customer: "cus_existing", metadata, status: "canceled" };
    const purchased = { ...prior, id: "sub_new", status: "active" };
    const completed = {
      id: "cs_new", customer: "cus_existing", status: "complete", mode: "subscription",
      subscription: purchased.id, metadata,
    };
    const create = vi.fn(async () => ({ id: completed.id, url: "https://checkout.invalid" }));
    const expire = vi.fn();
    const list = vi.fn()
      .mockResolvedValueOnce({ data: [{ id: "cs_unrelated", mode: "payment" }], has_more: true })
      .mockResolvedValueOnce({
        data: [
          { ...completed, id: "cs_prior", subscription: prior.id },
          { ...completed, id: "cs_other", status: "open", metadata: { ...metadata, billing_option_id: "opt_ops_monthly" } },
        ], has_more: false,
      });
    const onEntitlementChanged = vi.fn(async () => undefined);
    const stripe = {
      checkout: { sessions: { list, create, expire } },
      subscriptions: {
        list: async () => ({ data: [prior], has_more: false }),
        retrieve: vi.fn(async () => purchased),
      },
      webhooks: { constructEvent: () => ({ type: "checkout.session.completed", data: { object: completed } }) },
    };
    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool), clock: { now: () => fixedNow },
      stripeClient: stripe as any, webhookSecret: "stub", onEntitlementChanged,
    });
    await expect(service.createSubscriptionCheckoutSession(checkoutInput)).resolves.toMatchObject({ sessionId: completed.id });
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ starting_after: "cs_unrelated", customer: "cus_existing" }));
    expect(expire).toHaveBeenCalledExactlyOnceWith("cs_other");
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      customer: "cus_existing", metadata: expect.objectContaining({ ...metadata, discount_source_plan: ".dealer" }),
      line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: 6000 }) })],
    }), { idempotencyKey: "dropship-sub-checkout:member_1:opt_ops_annual:6000:gen-1" });
    await expect(service.handleVerifiedStripeWebhook({ rawBody: Buffer.from("{}"), signature: "stub" }))
      .resolves.toMatchObject({ action: "dropship_subscription_activated" });
    expect(onEntitlementChanged).toHaveBeenCalledExactlyOnceWith("member_1");
    expect(queries.filter(q => q.sql.includes("INSERT INTO membership.member_subscriptions")).map(q => q.params[1]))
      .toEqual(["plan_ops"]);
  });

  it.each(["active", "paused", "unpaid", "incomplete", "repeated_cursor"])(
    "does not issue a second checkout with %s on a later provider page", async status => {
      const { pool } = createFakePool({ hasClubMembership: true, storefrontPlan: ".dealer" });
      const subscription = {
        id: "sub_live", status, customer: "cus_existing",
        metadata: { type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE, member_id: "member_1", plan_id: "plan_ops" },
      };
      const first = { id: "sub_dealer", status: "active" };
      const list = vi.fn().mockResolvedValueOnce({ data: [first], has_more: true })
        .mockResolvedValueOnce({ data: [status === "repeated_cursor" ? first : subscription], has_more: false });
      const create = vi.fn();
      const service = new DropshipDirectSubscriptionService({
        repository: new PgDirectPlanSubscriptionRepository(pool), clock: { now: () => fixedNow },
        stripeClient: {
          subscriptions: { list, retrieve: async () => subscription },
          checkout: { sessions: { create } },
        } as any,
      });
      await expect(service.createSubscriptionCheckoutSession(checkoutInput)).rejects.toMatchObject({
        code: status === "active" ? "DROPSHIP_SUBSCRIPTION_ALREADY_ACTIVE" : "DROPSHIP_SUBSCRIPTION_STATE_CONFLICT",
      });
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ starting_after: first.id }));
      expect(create).not.toHaveBeenCalled();
    });

  it("creates a single Stripe Customer + Checkout Session and reuses the open session on retry (lost checkout response)", async () => {
    const { pool, queries } = createFakePool({ hasMember: false, hasClubMembership: false });
    const openSessions: Array<Record<string, unknown>> = [];
    const createCustomer = vi.fn(async () => ({ id: "cus_new_1" }));
    const createSession = vi.fn(async (params: any) => {
      const created = {
        id: "cs_test_123",
        url: "https://checkout.stripe.com/c/pay/cs_test_123",
        mode: "subscription",
        status: "open",
        expires_at: Math.floor(fixedNow.getTime() / 1000) + 3600,
        metadata: params.metadata,
      };
      openSessions.push(created);
      return created;
    });
    const expireSession = vi.fn(async () => ({ status: "expired" }));

    const fakeStripe = {
      customers: {
        create: createCustomer,
      },
      subscriptions: {
        list: vi.fn(async () => ({ data: [], has_more: false })),
      },
      checkout: {
        sessions: {
          list: vi.fn(async () => ({ data: [...openSessions], has_more: false })),
          create: createSession,
          expire: expireSession,
        },
      },
    } as any;

    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool),
      stripeClient: fakeStripe,
      clock: { now: () => fixedNow },
    });

    const first = await service.createSubscriptionCheckoutSession({
      verifiedEmail: "newvendor@example.com",
      billingOptionId: "opt_ops_monthly",
      successUrl: "https://cardshellz.io/login?subscription_session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://cardshellz.io/login",
    });

    const retry = await service.createSubscriptionCheckoutSession({
      verifiedEmail: "newvendor@example.com",
      billingOptionId: "opt_ops_monthly",
      successUrl: "https://cardshellz.io/login?subscription_session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://cardshellz.io/login",
    });

    expect(first).toEqual({
      checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_123",
      sessionId: "cs_test_123",
    });
    expect(retry).toEqual(first);
    expect(createCustomer).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(expireSession).not.toHaveBeenCalled();
    expect(
      queries.some(
        (q) =>
          q.sql.includes("INSERT INTO membership.member_subscriptions") &&
          q.params[1] === "plan_core",
      ),
    ).toBe(true);
  });

  it("expires any open Monthly Checkout Session when starting an Annual Checkout Session so at most one session stays payable", async () => {
    const { pool } = createFakePool({ hasMember: true, hasClubMembership: false });
    const expireSession = vi.fn(async () => ({ id: "cs_monthly_open", status: "expired" }));
    const createSession = vi.fn(async () => ({
      id: "cs_annual_new",
      url: "https://checkout.stripe.com/c/pay/cs_annual_new",
    }));

    const fakeStripe = {
      subscriptions: {
        list: vi.fn(async () => ({ data: [], has_more: false })),
      },
      checkout: {
        sessions: {
          list: vi.fn(async () => ({
            has_more: false,
            data: [
              {
                id: "cs_monthly_open",
                url: "https://checkout.stripe.com/c/pay/cs_monthly_open",
                mode: "subscription",
                status: "open",
                expires_at: Math.floor(fixedNow.getTime() / 1000) + 3600,
                metadata: {
                  type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
                  billing_option_id: "opt_ops_monthly",
                  effective_price_cents: "1499",
                },
              },
            ],
          })),
          expire: expireSession,
          create: createSession,
        },
      },
    } as any;

    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool),
      stripeClient: fakeStripe,
      clock: { now: () => fixedNow },
    });

    const annual = await service.createSubscriptionCheckoutSession({
      verifiedEmail: "vendor@example.com",
      billingOptionId: "opt_ops_annual",
      successUrl: "https://cardshellz.io/login?subscription_session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://cardshellz.io/login",
    });

    expect(expireSession).toHaveBeenCalledWith("cs_monthly_open");
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(annual.sessionId).toBe("cs_annual_new");
  });

  it("recovers from a crash between subscription cancellation and refund, refunds the duplicate payment exactly once across retries, and leaves the winning Shopify subscription untouched", async () => {
    const winningShopifySub = {
      id: "sub_shopify_active",
      plan_id: "plan_ops",
      status: "active",
      cycle_ends_at: new Date("2027-12-16T15:00:00.000Z"),
      cancelled_at: null,
      billing_provider: "shopify",
      stripe_subscription_id: null,
      shopify_contract_id: "gid://shopify/SubscriptionContract/999",
    };

    const { pool, queries } = createFakePool({
      hasMember: true,
      existingActiveDropshipSubOnUpsert: winningShopifySub,
    });

    // Stateful Stripe mock simulating real Stripe mutation across crash & retries:
    let stripeSubStatus: "active" | "canceled" = "active";
    let stripeSubMetadata: Record<string, string> = {
      type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
      member_id: "member_1",
      plan_id: "plan_ops",
      billing_option_id: "opt_ops_annual",
      billing_interval: "yearly",
      effective_price_cents: "9900",
    };
    const storedRefunds: Array<{ id: string; amount: number; status: string }> = [];
    let shouldCrashBeforeRefundCompletes = true;

    const currentStripeSub = () => ({
      id: "sub_stripe_dup",
      status: stripeSubStatus,
      latest_invoice: "in_dup_1",
      cancel_at_period_end: false,
      current_period_start: Math.floor(fixedNow.getTime() / 1000),
      current_period_end: Math.floor(fixedNow.getTime() / 1000) + 365 * 86400,
      metadata: { ...stripeSubMetadata },
      items: {
        data: [{ price: { unit_amount: 9900, recurring: { interval: "year" } } }],
      },
    });

    const updateStripeSub = vi.fn(async (_id: string, patch: any) => {
      if (patch?.metadata) {
        stripeSubMetadata = { ...stripeSubMetadata, ...patch.metadata };
      }
      return currentStripeSub();
    });

    const cancelStripeSub = vi.fn(async () => {
      stripeSubStatus = "canceled";
      return currentStripeSub();
    });

    const listInvoices = vi.fn(async () => ({
      data: [
        {
          id: "in_dup_1",
          status: "paid",
          amount_paid: 9900,
          amount_remaining: 0,
          payment_intent: "pi_dup_initial",
        },
      ],
    }));

    const listRefunds = vi.fn(async () => ({
      data: [...storedRefunds],
    }));

    const createRefund = vi.fn(async () => {
      if (shouldCrashBeforeRefundCompletes) {
        throw new Error("Simulated crash / network drop after cancel before refund");
      }
      const created = {
        id: "re_dup_1",
        amount: 9900,
        status: "succeeded",
      };
      storedRefunds.push(created);
      return created;
    });

    const constructEvent = vi.fn((rawBody: Buffer) => JSON.parse(rawBody.toString("utf8")));

    const fakeStripe = {
      webhooks: {
        constructEvent,
      },
      checkout: {
        sessions: {
          retrieve: vi.fn(async () => ({
            id: "cs_dup_1",
            mode: "subscription",
            status: "complete",
            customer: "cus_existing",
            customer_email: "vendor@example.com",
            metadata: {
              type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
              card_shellz_email: "vendor@example.com",
              member_id: "member_1",
              plan_id: "plan_ops",
              billing_option_id: "opt_ops_annual",
            },
            subscription: currentStripeSub(),
          })),
        },
      },
      subscriptions: {
        retrieve: vi.fn(async () => currentStripeSub()),
        update: updateStripeSub,
        cancel: cancelStripeSub,
      },
      invoices: {
        list: listInvoices,
        retrieve: vi.fn(async () => ({
          id: "in_dup_1",
          status: "paid",
          amount_paid: 9900,
          payment_intent: "pi_dup_initial",
        })),
      },
      refunds: {
        list: listRefunds,
        create: createRefund,
      },
    } as any;

    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool),
      stripeClient: fakeStripe,
      webhookSecret: "whsec_test",
      clock: { now: () => fixedNow },
    });

    // Attempt 1: cancels duplicate Stripe subscription (status -> "canceled"), then crashes before refund!
    await expect(
      service.confirmCheckoutSession({
        sessionId: "cs_dup_1",
        expectedEmail: "vendor@example.com",
      }),
    ).rejects.toThrow("Simulated crash / network drop after cancel before refund");

    expect(stripeSubStatus).toBe("canceled");
    expect(cancelStripeSub).toHaveBeenCalledTimes(1);
    expect(storedRefunds).toHaveLength(0);

    // Attempt 2: Stripe subscription is ALREADY "canceled", and customer.subscription.deleted
    // (or confirmCheckoutSession retry) runs. Must NOT skip the refund!
    shouldCrashBeforeRefundCompletes = false;

    const deletedWebhookPayload = Buffer.from(
      JSON.stringify({
        id: "evt_sub_deleted",
        type: "customer.subscription.deleted",
        data: { object: currentStripeSub() },
      }),
      "utf8",
    );
    const retryWebhookResult = await service.handleVerifiedStripeWebhook({
      rawBody: deletedWebhookPayload,
      signature: "sig_test",
    });

    expect(retryWebhookResult).toEqual({
      handled: true,
      action: "dropship_subscription_duplicate_refunded",
    });
    expect(storedRefunds).toEqual([{ id: "re_dup_1", amount: 9900, status: "succeeded" }]);

    // Attempt 3: User browser ALSO retries confirmCheckoutSession("cs_dup_1") after webhook refunded.
    // Must see existing settled refund via refunds.list, NOT create a second refund, and return
    // the untouched winning Shopify subscription!
    const confirmRetryResult = await service.confirmCheckoutSession({
      sessionId: "cs_dup_1",
      expectedEmail: "vendor@example.com",
    });

    expect(confirmRetryResult).toMatchObject({
      memberId: "member_1",
      memberSubscriptionId: "sub_shopify_active",
      deduplicatedAgainstExistingSubscription: true,
      duplicateResolution: "refunded",
    });

    // Release proof: refunded that same payment EXACTLY ONCE (1 successful refund creation)
    // and left the winning Shopify subscription completely untouched!
    expect(storedRefunds).toHaveLength(1);
    expect(cancelStripeSub).toHaveBeenCalledTimes(1);
    expect(
      queries.some(
        (q) =>
          (q.sql.includes("UPDATE membership.member_subscriptions") ||
            q.sql.includes("DELETE FROM membership.member_subscriptions") ||
            (q.sql.includes("INSERT INTO membership.member_subscriptions") &&
              q.sql.includes("RETURNING id"))),
      ),
    ).toBe(false);
  });

  it("reports dropship_subscription_duplicate_refund_pending (never 'refunded') while Stripe refund status is pending, and fails closed if a refund fails", async () => {
    const { pool } = createFakePool({
      hasMember: true,
      existingActiveDropshipSubOnUpsert: {
        id: "sub_shopify_active",
        plan_id: "plan_ops",
        status: "active",
        cycle_ends_at: new Date("2027-12-16T15:00:00.000Z"),
        cancelled_at: null,
        billing_provider: "shopify",
        stripe_subscription_id: null,
        shopify_contract_id: "gid://shopify/SubscriptionContract/999",
      },
    });

    let nextRefundStatus: "pending" | "failed" = "pending";
    const storedRefunds: Array<{ id: string; amount: number; status: string }> = [];

    const duplicateSub = {
      id: "sub_stripe_ach_dup",
      status: "active",
      latest_invoice: "in_ach_dup_1",
      cancel_at_period_end: false,
      current_period_start: Math.floor(fixedNow.getTime() / 1000),
      current_period_end: Math.floor(fixedNow.getTime() / 1000) + 365 * 86400,
      metadata: {
        type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
        member_id: "member_1",
        plan_id: "plan_ops",
        billing_option_id: "opt_ops_annual",
        billing_interval: "yearly",
        effective_price_cents: "9900",
      },
      items: {
        data: [{ price: { unit_amount: 9900, recurring: { interval: "year" } } }],
      },
    };

    const createRefund = vi.fn(async () => {
      const created = {
        id: `re_${storedRefunds.length + 1}`,
        amount: 9900,
        status: nextRefundStatus,
      };
      if (nextRefundStatus === "pending") {
        storedRefunds.push(created);
      }
      return created;
    });

    const fakeStripe = {
      webhooks: {
        constructEvent: vi.fn((rawBody: Buffer) => JSON.parse(rawBody.toString("utf8"))),
      },
      subscriptions: {
        retrieve: vi.fn(async () => duplicateSub),
        update: vi.fn(async () => duplicateSub),
        cancel: vi.fn(async () => ({ ...duplicateSub, status: "canceled" })),
      },
      invoices: {
        list: vi.fn(async () => ({
          data: [
            {
              id: "in_ach_dup_1",
              status: "paid",
              amount_paid: 9900,
              amount_remaining: 0,
              payment_intent: "pi_ach_dup_1",
            },
          ],
        })),
      },
      refunds: {
        list: vi.fn(async () => ({ data: [...storedRefunds] })),
        create: createRefund,
      },
    } as any;

    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool),
      stripeClient: fakeStripe,
      webhookSecret: "whsec_test",
      clock: { now: () => fixedNow },
    });

    const eventPayload = Buffer.from(
      JSON.stringify({
        id: "evt_1",
        type: "checkout.session.completed",
        data: {
          object: {
            id: "cs_ach_dup",
            mode: "subscription",
            customer: "cus_existing",
            subscription: "sub_stripe_ach_dup",
            metadata: {
              type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
              member_id: "member_1",
              plan_id: "plan_ops",
            },
          },
        },
      }),
      "utf8",
    );

    // 1. Failed refund must fail closed (throw) rather than reporting refunded:
    nextRefundStatus = "failed";
    await expect(
      service.handleVerifiedStripeWebhook({
        rawBody: eventPayload,
        signature: "sig_test",
      }),
    ).rejects.toMatchObject({
      code: "DROPSHIP_DUPLICATE_SUBSCRIPTION_REFUND_FAILED",
    });

    // 2. Pending refund must report dropship_subscription_duplicate_refund_pending (never 'refunded'):
    nextRefundStatus = "pending";
    const pendingRes = await service.handleVerifiedStripeWebhook({
      rawBody: eventPayload,
      signature: "sig_test",
    });
    expect(pendingRes).toEqual({
      handled: true,
      action: "dropship_subscription_duplicate_refund_pending",
    });

    // 3. Subsequent retry while refund is still pending in refunds.list must NOT issue another
    // refund and must STILL report dropship_subscription_duplicate_refund_pending:
    const secondPendingRes = await service.handleVerifiedStripeWebhook({
      rawBody: eventPayload,
      signature: "sig_test",
    });
    expect(secondPendingRes).toEqual({
      handled: true,
      action: "dropship_subscription_duplicate_refund_pending",
    });
    expect(storedRefunds).toHaveLength(1);
  });

  describe("signed Stripe refund lifecycle", () => {
    function fixture() {
      const secret = "whsec_refund_test";
      const stripeSignature = new Stripe("sk_test_local_fixture").webhooks;
      const metadata = {
        reason: "duplicate_dropship_subscription",
        duplicate_stripe_subscription_id: "sub_loser",
        invoice_id: "in_loser",
      };
      const refund = {
        id: "re_first", amount: 9900, status: "pending", currency: "usd",
        payment_intent: "pi_loser", metadata,
      };
      const refunds = [refund];
      const retrieveRefund = vi.fn(async (id: string) => {
        const row = refunds.find((candidate) => candidate.id === id);
        if (!row) throw new Error("refund missing from fixture");
        return { ...row };
      });
      const createRefund = vi.fn(async (_params: unknown, _options: unknown) => {
        const row = { ...refund, id: "re_second", status: "pending" };
        refunds.push(row);
        return row;
      });
      const subscription = {
        id: "sub_loser", status: "canceled", metadata: {
          type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
          duplicate_resolution_required: "true",
          duplicate_of_member_subscription_id: "winning-shopify",
        },
      };
      const invoice = {
        id: "in_loser", currency: "usd", amount_paid: 9900, payment_intent: "pi_loser",
        parent: { subscription_details: { subscription: "sub_loser" } },
      };
      const cancel = vi.fn();
      const upsertDirectStripeSubscription = vi.fn();
      const onEntitlementChanged = vi.fn();
      const stripe = {
        webhooks: stripeSignature,
        refunds: {
          retrieve: retrieveRefund,
          list: vi.fn(async () => ({ data: refunds.map(row => ({ ...row })), has_more: false })),
          create: createRefund,
        },
        invoices: { retrieve: vi.fn(async () => invoice) },
        subscriptions: { retrieve: vi.fn(async () => subscription), cancel },
      };
      const service = new DropshipDirectSubscriptionService({
        repository: { upsertDirectStripeSubscription } as any,
        stripeClient: stripe as any, webhookSecret: secret, onEntitlementChanged,
      });

      let eventNumber = 0;
      function delivery(type: string, object = { ...refund, status: "pending" }) {
        const payload = JSON.stringify({ id: `evt_refund_${++eventNumber}`, type, data: { object } });
        return {
          rawBody: Buffer.from(payload),
          signature: stripeSignature.generateTestHeaderString({ payload, secret }),
        };
      }
      return { service, delivery, refund, refunds, stripe, createRefund, retrieveRefund, invoice,
        upsertDirectStripeSubscription, onEntitlementChanged, cancel };
    }

    it("acknowledges pending and later success without a checkout callback or another credit", async () => {
      const f = fixture();
      await expect(f.service.handleVerifiedStripeWebhook(f.delivery("refund.updated"))).resolves.toEqual({
        handled: true, action: "dropship_subscription_duplicate_refund_pending",
      });
      f.refund.status = "succeeded";
      // Stripe sends an old snapshot; the current provider read wins.
      const stale = f.delivery("refund.updated");
      for (const e of [stale, stale, f.delivery("charge.refund.updated")]) {
        await expect(f.service.handleVerifiedStripeWebhook(e)).resolves.toEqual({
          handled: true, action: "dropship_subscription_duplicate_refunded",
        });
      }
      expect(f.createRefund).not.toHaveBeenCalled();
      expect(f.upsertDirectStripeSubscription).not.toHaveBeenCalled();
      expect(f.onEntitlementChanged).not.toHaveBeenCalled();
      expect(f.cancel).not.toHaveBeenCalled();
    });

    it("retries a failed pending refund once for the exact amount and never touches the winning subscription", async () => {
      const f = fixture();
      await f.service.handleVerifiedStripeWebhook(f.delivery("refund.updated"));
      f.refund.status = "failed";
      const failed = f.delivery("refund.failed");
      await expect(f.service.handleVerifiedStripeWebhook(failed)).resolves.toMatchObject({
        action: "dropship_subscription_duplicate_refund_pending",
      });
      expect(f.createRefund).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ payment_intent: "pi_loser", amount: 9900 }),
        { idempotencyKey: "dropship-dup-sub-refund:sub_loser:in_loser:attempt-1" },
      );
      await f.service.handleVerifiedStripeWebhook(failed);
      expect(f.createRefund).toHaveBeenCalledTimes(1);
      f.refunds[1].status = "succeeded";
      await expect(f.service.handleVerifiedStripeWebhook(f.delivery("refund.updated", f.refunds[1]))).resolves.toMatchObject({
        action: "dropship_subscription_duplicate_refunded",
      });
      expect(f.createRefund).toHaveBeenCalledTimes(1);
      expect(f.upsertDirectStripeSubscription).not.toHaveBeenCalled();
      expect(f.onEntitlementChanged).not.toHaveBeenCalled();
      expect(f.cancel).not.toHaveBeenCalled();
    });

    it("fails closed after repeated failure or a mismatched payment and ignores unrelated refunds", async () => {
      const f = fixture();
      const unrelated = { ...f.refund, metadata: { ...f.refund.metadata, reason: "other" } };
      await expect(f.service.handleVerifiedStripeWebhook(f.delivery("refund.updated", unrelated))).resolves.toMatchObject({
        handled: false,
      });
      const invalid = f.delivery("refund.updated");
      await expect(f.service.handleVerifiedStripeWebhook({ ...invalid, signature: "invalid" })).rejects.toThrow();
      expect(f.retrieveRefund).not.toHaveBeenCalled();

      f.refund.payment_intent = "pi_unrelated";
      await expect(f.service.handleVerifiedStripeWebhook(f.delivery("refund.failed"))).rejects.toMatchObject({
        code: "DROPSHIP_DUPLICATE_SUBSCRIPTION_REFUND_EVIDENCE_MISMATCH",
      });
      expect(f.createRefund).not.toHaveBeenCalled();

      f.refund.payment_intent = "pi_loser";
      f.refund.status = "failed";
      f.refunds.push({ ...f.refund, id: "re_second" });
      await expect(f.service.handleVerifiedStripeWebhook(f.delivery("refund.failed", f.refunds[1]))).rejects.toMatchObject({
        code: "DROPSHIP_DUPLICATE_SUBSCRIPTION_REFUND_REVIEW_REQUIRED",
        context: { retryable: false },
      });
      expect(f.createRefund).not.toHaveBeenCalled();
      expect(f.upsertDirectStripeSubscription).not.toHaveBeenCalled();
    });
  });

  it.each(["active", "canceled", "stale"])("re-reads Stripe if the webhook commits during checkout confirmation (%s)", async outcome => {
    const { pool, queries } = createFakePool({ currentVersion: "9", currentStatus: "active" });
    const repository = new PgDirectPlanSubscriptionRepository(pool);
    const version = vi.spyOn(repository, "readDirectStripeSubscriptionVersion")
      .mockResolvedValueOnce(null).mockResolvedValueOnce(outcome === "stale" ? "8" : "9");
    const metadata = {
      type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE, member_id: "member_1", card_shellz_email: checkoutInput.verifiedEmail,
      plan_id: "plan_ops", billing_option_id: "opt_ops_annual", effective_price_cents: "6000", billing_interval: "yearly",
    };
    const subscription = { id: "sub_new", customer: "cus_existing", metadata, status: "active" };
    const retrieve = vi.fn().mockResolvedValueOnce(subscription)
      .mockResolvedValueOnce({ ...subscription, status: outcome === "canceled" ? "canceled" : "active" });
    const service = new DropshipDirectSubscriptionService({
      repository, clock: { now: () => fixedNow },
      stripeClient: {
        subscriptions: { retrieve },
        checkout: { sessions: { retrieve: async () => ({
          id: "cs_new", customer: "cus_existing", mode: "subscription", status: "complete", metadata, subscription: subscription.id,
        }) } },
      } as any,
    });
    const confirmation = service.confirmCheckoutSession({ sessionId: "cs_new", expectedEmail: checkoutInput.verifiedEmail });
    if (outcome === "active") {
      await expect(confirmation).resolves.toMatchObject({ memberId: "member_1", memberSubscriptionId: "local" });
    } else {
      await expect(confirmation).rejects.toMatchObject({
        code: outcome === "stale" ? "DROPSHIP_SUBSCRIPTION_STATE_CONFLICT" : "DROPSHIP_SUBSCRIPTION_NOT_ACTIVE",
      });
    }
    expect(version).toHaveBeenCalledTimes(2);
    expect(retrieve).toHaveBeenCalledTimes(2);
    expect(queries.some(q => q.sql.includes("INSERT INTO membership.member_subscriptions"))).toBe(false);
  });

  it("confirms completed checkout sessions and rejects email mismatches", async () => {
    const { pool } = createFakePool({ hasMember: true });
    const fakeSub = {
      id: "sub_stripe_1",
      status: "active",
      cancel_at_period_end: false,
      current_period_start: Math.floor(fixedNow.getTime() / 1000),
      current_period_end: Math.floor(fixedNow.getTime() / 1000) + 30 * 86400,
      metadata: {
        type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
        member_id: "member_1",
        plan_id: "plan_ops",
        billing_option_id: "opt_ops_monthly",
        billing_interval: "monthly",
        effective_price_cents: "999",
      },
      items: {
        data: [{ price: { unit_amount: 999, recurring: { interval: "month" } } }],
      },
    };
    const fakeStripe = {
      subscriptions: { retrieve: vi.fn(async () => fakeSub) },
      checkout: {
        sessions: {
          retrieve: vi.fn(async () => ({
            id: "cs_test_123",
            mode: "subscription",
            status: "complete",
            customer: "cus_123",
            customer_email: "vendor@example.com",
            metadata: {
              type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
              card_shellz_email: "vendor@example.com",
              member_id: "member_1",
              plan_id: "plan_ops",
              billing_option_id: "opt_ops_monthly",
            },
            subscription: fakeSub,
          })),
        },
      },
    } as any;

    const onEntitlementChanged = vi.fn(async () => undefined);
    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool),
      stripeClient: fakeStripe,
      clock: { now: () => fixedNow },
      onEntitlementChanged,
    });

    await expect(
      service.confirmCheckoutSession({
        sessionId: "cs_test_123",
        expectedEmail: "attacker@example.com",
      }),
    ).rejects.toMatchObject({
      code: "DROPSHIP_SUBSCRIPTION_SESSION_EMAIL_MISMATCH",
    });

    const activated = await service.confirmCheckoutSession({
      sessionId: "cs_test_123",
      expectedEmail: "vendor@example.com",
    });

    expect(activated).toEqual({
      memberId: "member_1",
      cardShellzEmail: "vendor@example.com",
      planId: "plan_ops",
      billingOptionId: "opt_ops_monthly",
      memberSubscriptionId: "sub_ops_stripe_1",
      stripeSubscriptionId: "sub_stripe_1",
    });
    expect(onEntitlementChanged).toHaveBeenCalledWith("member_1");
  });
});
