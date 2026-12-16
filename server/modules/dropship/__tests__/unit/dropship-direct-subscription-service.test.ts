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

  function createFakePool(options: {
    hasMember?: boolean;
    hasClubMembership?: boolean;
    hasExistingOps?: boolean;
  } = {}) {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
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
          return {
            rows: [
              {
                plan_id: "plan_ops",
                channel_id: 103,
                enabled: true,
                provider: "dropship",
                status: "active",
              },
            ],
          };
        }
        if (sql.includes("FROM membership.members") && sql.includes("LOWER(email)")) {
          if (options.hasMember === false) {
            return { rows: [] };
          }
          return {
            rows: [
              {
                id: "member_1",
                email: "vendor@example.com",
                stripe_customer_id: "cus_existing",
              },
            ],
          };
        }
        if (sql.includes("INSERT INTO membership.members")) {
          return { rows: [{ id: "member_new" }] };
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
                plan_name: ".club",
                storefront_name: ".club",
                flat_discount_bp: 0,
                is_free_tier: false,
                cycle_ends_at: new Date("2027-06-01T00:00:00.000Z"),
              },
            ],
          };
        }
        if (
          sql.includes("FROM membership.member_subscriptions ms") &&
          sql.includes("storefront_membership")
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
        if (sql.includes("AND ms.plan_id = $2")) {
          return options.hasExistingOps ? { rows: [{ id: "sub_ops_active" }] } : { rows: [] };
        }
        if (sql.includes("SELECT id, email FROM membership.members WHERE id = $1")) {
          return { rows: [{ id: "member_1", email: "vendor@example.com" }] };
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
    };

    const pool = {
      connect: vi.fn(async () => client),
      query: client.query,
    };

    return { pool: pool as any, client, queries };
  }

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
      verified.options.map((o) => [o.billingInterval, o.retailPriceCents, o.effectivePriceCents, o.discountSourcePlanName]),
    ).toEqual([
      ["yearly", 9900, 6000, ".club"],
      ["monthly", 1499, 999, ".club"],
    ]);
  });

  it("creates a Stripe subscription checkout session with member-discounted pricing and baseline .core", async () => {
    const { pool, queries } = createFakePool({ hasMember: false, hasClubMembership: false });
    const createSession = vi.fn(async () => ({
      id: "cs_test_123",
      url: "https://checkout.stripe.com/c/pay/cs_test_123",
    }));
    const fakeStripe = {
      checkout: {
        sessions: {
          create: createSession,
        },
      },
    } as any;

    const service = new DropshipDirectSubscriptionService({
      repository: new PgDirectPlanSubscriptionRepository(pool),
      stripeClient: fakeStripe,
      clock: { now: () => fixedNow },
    });

    const result = await service.createSubscriptionCheckoutSession({
      verifiedEmail: "newvendor@example.com",
      billingOptionId: "opt_ops_monthly",
      successUrl: "https://cardshellz.io/login?subscription_session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://cardshellz.io/login",
    });

    expect(result).toEqual({
      checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_123",
      sessionId: "cs_test_123",
    });
    expect(
      queries.some((q) => q.sql.includes("INSERT INTO membership.members")),
    ).toBe(true);
    expect(
      queries.some(
        (q) =>
          q.sql.includes("INSERT INTO membership.member_subscriptions") &&
          q.params[1] === "plan_core",
      ),
    ).toBe(true);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "subscription",
        customer_email: "newvendor@example.com",
        metadata: expect.objectContaining({
          type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
          plan_id: "plan_ops",
          billing_option_id: "opt_ops_monthly",
          effective_price_cents: "1499",
        }),
      }),
    );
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
