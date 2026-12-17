import { randomUUID } from "crypto";
import type { Pool, PoolClient } from "pg";
import { parseDecimalCents, readIntegerCents, scaleCentsByRate } from "../../../../shared/money-read";
import { pool as defaultPool } from "../../../db";

export interface RawDropshipBillingOptionRow {
  option_id: string;
  plan_id: string;
  plan_name: string;
  storefront_name: string | null;
  display_name: string;
  billing_interval: string;
  price_cents: number;
  currency: string;
  is_default: boolean;
  sort_order: number;
  option_variant_id: string | null;
  plan_variant_id: string | null;
  includes_dropship: boolean | null;
  exclusivity_group: string | null;
  canonical_channel_enabled: boolean | null;
  legacy_gate_configured: boolean;
}

export interface RawVariantOverrideRow {
  variant_id: string;
  override_type: string;
  fixed_price: string | null;
  discount_percent: string | null;
  is_active: boolean;
}

export interface MemberStorefrontDiscountContext {
  memberId: string | null;
  stripeCustomerId: string | null;
  activeStorefrontPlanId: string | null;
  activeStorefrontPlanName: string | null;
  flatDiscountBp: number | null;
  overrides: RawVariantOverrideRow[];
}

export interface PreparedDirectSubscriptionCheckout {
  memberId: string;
  existingStripeCustomerId: string | null;
  option: RawDropshipBillingOptionRow;
  discountContext: MemberStorefrontDiscountContext;
}

export type LockedMemberCheckoutState =
  | {
      status: "ready";
      prepared: PreparedDirectSubscriptionCheckout;
      persistStripeCustomerId: (stripeCustomerId: string) => Promise<string>;
    }
  | { status: "option_not_found" }
  | { status: "already_active" };

export interface UpsertDirectStripeSubscriptionInput {
  memberId: string;
  planId: string;
  billingOptionId: string | null;
  billingInterval: "monthly" | "yearly";
  mappedStatus: "active" | "pending_cancellation" | "cancelled";
  billingStatus: "current" | "past_due";
  cycleStart: Date;
  cycleEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  unitAmountCents: number;
  stripeSubscriptionId: string;
  stripeCustomerId: string | null;
  now: Date;
}

export type UpsertDirectStripeSubscriptionResult =
  | {
      outcome: "activated" | "updated";
      memberId: string;
      memberEmail: string;
      memberSubscriptionId: string;
      retiredStripeSubscriptionIds: string[];
    }
  | {
      outcome: "duplicate_active_subscription";
      memberId: string;
      memberEmail: string;
      winningMemberSubscriptionId: string;
      winningPlanId: string;
      winningBillingProvider: string;
      winningStripeSubscriptionId: string | null;
      winningShopifyContractId: string | null;
    }
  | {
      outcome: "ignored_cancelled_untracked";
      memberId: string;
      memberEmail: string;
    };

export interface DirectPlanSubscriptionRepository {
  listDropshipBillingOptionsAndDiscountContext(input: {
    verifiedEmail: string | null;
    now: Date;
  }): Promise<{
    rawOptions: RawDropshipBillingOptionRow[];
    discountContext: MemberStorefrontDiscountContext;
  }>;
  withLockedMemberCheckout<T>(
    input: {
      normalizedEmail: string;
      billingOptionId: string;
      now: Date;
    },
    callback: (state: LockedMemberCheckoutState) => Promise<T>,
  ): Promise<T>;
  upsertDirectStripeSubscription(
    input: UpsertDirectStripeSubscriptionInput,
  ): Promise<UpsertDirectStripeSubscriptionResult | null>;
  recordDirectStripeInvoiceOutcome(input: {
    stripeSubscriptionId: string;
    succeeded: boolean;
  }): Promise<void>;
}

function normalizeNumericVariantId(raw: string | null | undefined): string | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  return value.split("/").pop() || value;
}

function tryParseDollarOverrideToCents(raw: string | null | undefined): number | null {
  const trimmed = String(raw ?? "").trim().replace(/^\$/, "");
  if (!trimmed) return null;
  try {
    return parseDecimalCents(trimmed, "fixed_price");
  } catch {
    return null;
  }
}

export function computeWholesaleSheetPriceCents(input: {
  retailPriceCents: number;
  targetVariantId: string | null;
  overrides: RawVariantOverrideRow[];
  flatDiscountBp: number | null;
}): number {
  const retailCents = readIntegerCents(input.retailPriceCents, "retailPriceCents");
  const normalizedTarget = normalizeNumericVariantId(input.targetVariantId);
  if (normalizedTarget) {
    const matched = input.overrides.find(
      (o) => o.is_active && normalizeNumericVariantId(o.variant_id) === normalizedTarget,
    );
    if (matched) {
      if (matched.override_type === "exclude") {
        return retailCents;
      }
      if (matched.override_type === "fixed_price" && matched.fixed_price) {
        const fixedCents = tryParseDollarOverrideToCents(matched.fixed_price);
        if (fixedCents !== null && fixedCents > 0 && fixedCents < retailCents) {
          return fixedCents;
        }
        return retailCents;
      }
      if (matched.override_type === "flat_percent" && matched.discount_percent) {
        const pctText = matched.discount_percent.trim();
        let pctBp = 0;
        try {
          pctBp = parseDecimalCents(pctText, "discount_percent");
        } catch {
          pctBp = 0;
        }
        if (pctBp > 0) {
          const cappedBp = Math.min(10000, pctBp);
          const rateDecimal = `${Math.floor(cappedBp / 10000)}.${String(cappedBp % 10000).padStart(4, "0")}`;
          const discount = scaleCentsByRate(retailCents, rateDecimal);
          return Math.max(0, retailCents - discount);
        }
      }
    }
  }

  const bp = input.flatDiscountBp ?? 0;
  if (bp > 0) {
    const rateDecimal = `${Math.floor(bp / 10000)}.${String(bp % 10000).padStart(4, "0")}`;
    const discount = scaleCentsByRate(retailCents, rateDecimal);
    return Math.max(0, retailCents - discount);
  }

  return retailCents;
}

export class PgDirectPlanSubscriptionRepository implements DirectPlanSubscriptionRepository {
  private stripeColumnsEnsured = false;

  constructor(private readonly dbPool: Pool = defaultPool) {}

  private async ensureMemberSubscriptionStripeColumns(
    client: Pick<PoolClient, "query">,
  ): Promise<void> {
    if (this.stripeColumnsEnsured) return;
    await client.query(`
      ALTER TABLE membership.member_subscriptions
        ADD COLUMN IF NOT EXISTS billing_provider text NOT NULL DEFAULT 'shopify';
      ALTER TABLE membership.member_subscriptions
        ADD COLUMN IF NOT EXISTS stripe_subscription_id text;
      ALTER TABLE membership.member_subscriptions
        ADD COLUMN IF NOT EXISTS stripe_customer_id text;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_member_subscriptions_stripe_subscription_id
        ON membership.member_subscriptions (stripe_subscription_id)
        WHERE stripe_subscription_id IS NOT NULL;
    `);
    this.stripeColumnsEnsured = true;
  }

  private async queryDropshipBillingOptions(
    client: Pick<PoolClient, "query">,
  ): Promise<RawDropshipBillingOptionRow[]> {
    const settingsRes = await client
      .query<{ dropship_channel_id: number | null }>(
        `SELECT dropship_channel_id FROM public.app_settings LIMIT 1`,
      )
      .catch(() => ({ rows: [] as Array<{ dropship_channel_id: number | null }> }));
    const configuredChannelId = settingsRes.rows[0]?.dropship_channel_id ?? null;

    const optionsRes = await client.query<{
      option_id: string;
      plan_id: string;
      plan_name: string;
      storefront_name: string | null;
      display_name: string;
      billing_interval: string;
      price_cents: number | string;
      currency: string;
      is_default: boolean;
      sort_order: number;
      option_variant_id: string | null;
      plan_variant_id: string | null;
      includes_dropship: boolean | null;
      exclusivity_group: string | null;
    }>(`
      SELECT
        o.id AS option_id,
        p.id AS plan_id,
        p.name AS plan_name,
        p.storefront_name,
        o.display_name,
        o.billing_interval,
        o.price_cents,
        o.currency,
        o.is_default,
        o.sort_order,
        NULLIF(TRIM(to_jsonb(o)->>'shopify_variant_id'), '') AS option_variant_id,
        p.shopify_variant_id AS plan_variant_id,
        p.includes_dropship,
        COALESCE(NULLIF(TRIM(to_jsonb(p)->>'exclusivity_group'), ''), 'storefront_membership') AS exclusivity_group
      FROM membership.plan_billing_options o
      JOIN membership.plans p ON p.id = o.plan_id
      WHERE p.is_active = true
        AND p.is_available_for_purchase = true
        AND p.is_free_tier = false
        AND o.is_active = true
        AND o.auto_renew_enabled = true
        AND o.billing_interval IN ('monthly', 'yearly')
        AND o.price_cents > 0
      ORDER BY p.display_order ASC, o.sort_order ASC, o.created_at ASC
    `);

    if (optionsRes.rows.length === 0) return [];

    const planIds = [...new Set(optionsRes.rows.map((r) => r.plan_id))];
    const channelRes = await client
      .query<{
        plan_id: string;
        channel_id: number;
        enabled: boolean;
        provider: string | null;
        status: string | null;
      }>(
        `SELECT pca.plan_id, pca.channel_id, pca.enabled, c.provider, c.status
         FROM membership.plan_channel_access pca
         JOIN channels.channels c ON c.id = pca.channel_id
         WHERE pca.plan_id = ANY($1::varchar[])`,
        [planIds],
      )
      .catch(() => ({ rows: [] }));

    const legacyGateConfigured = configuredChannelId !== null || channelRes.rows.length > 0;

    return optionsRes.rows.map((row) => {
      const planAccessRows = channelRes.rows.filter((c) => c.plan_id === row.plan_id);
      const dropshipRows = planAccessRows.filter((c) => {
        const active = !c.status || c.status.toLowerCase() === "active";
        if (!active) return false;
        if (configuredChannelId !== null) return c.channel_id === configuredChannelId;
        return String(c.provider || "").toLowerCase() === "dropship";
      });
      const canonicalEnabled =
        dropshipRows.length > 0 ? dropshipRows.some((r) => r.enabled === true) : null;

      return {
        ...row,
        price_cents: readIntegerCents(row.price_cents, "price_cents"),
        canonical_channel_enabled: canonicalEnabled,
        legacy_gate_configured: legacyGateConfigured,
      };
    });
  }

  private async queryStorefrontDiscountContext(
    client: Pick<PoolClient, "query">,
    verifiedEmail: string | null,
    now: Date,
  ): Promise<MemberStorefrontDiscountContext> {
    if (!verifiedEmail) {
      return {
        memberId: null,
        stripeCustomerId: null,
        activeStorefrontPlanId: null,
        activeStorefrontPlanName: null,
        flatDiscountBp: null,
        overrides: [],
      };
    }

    const memberRes = await client.query<{
      id: string;
      stripe_customer_id: string | null;
    }>(
      `SELECT id, stripe_customer_id
       FROM membership.members
       WHERE LOWER(email) = LOWER($1)
       LIMIT 1`,
      [verifiedEmail],
    );
    const member = memberRes.rows[0];
    if (!member) {
      return {
        memberId: null,
        stripeCustomerId: null,
        activeStorefrontPlanId: null,
        activeStorefrontPlanName: null,
        flatDiscountBp: null,
        overrides: [],
      };
    }

    const sfSubRes = await client.query<{
      plan_id: string;
      plan_name: string;
      storefront_name: string | null;
      flat_discount_bp: number | null;
    }>(
      `SELECT
         p.id AS plan_id,
         p.name AS plan_name,
         p.storefront_name,
         p.flat_discount_bp
       FROM membership.member_subscriptions ms
       JOIN membership.plans p ON p.id = ms.plan_id
       WHERE ms.member_id = $1
         AND ms.status IN ('active', 'pending_downgrade', 'pending_cancellation')
         AND COALESCE(NULLIF(TRIM(to_jsonb(p)->>'exclusivity_group'), ''), 'storefront_membership') = 'storefront_membership'
         AND p.is_free_tier = false
         AND (ms.cycle_ends_at IS NULL OR ms.cycle_ends_at > $2)
       ORDER BY COALESCE(p.tier_level, 0) DESC, ms.created_at DESC
       LIMIT 1`,
      [member.id, now],
    );

    const activeSf = sfSubRes.rows[0];
    if (!activeSf) {
      return {
        memberId: member.id,
        stripeCustomerId: member.stripe_customer_id,
        activeStorefrontPlanId: null,
        activeStorefrontPlanName: null,
        flatDiscountBp: null,
        overrides: [],
      };
    }

    const overridesRes = await client
      .query<RawVariantOverrideRow>(
        `SELECT variant_id, override_type, fixed_price::text, discount_percent::text, is_active
         FROM membership.plan_variant_overrides
         WHERE plan_id = $1 AND is_active = true`,
        [activeSf.plan_id],
      )
      .catch(() => ({ rows: [] as RawVariantOverrideRow[] }));

    return {
      memberId: member.id,
      stripeCustomerId: member.stripe_customer_id,
      activeStorefrontPlanId: activeSf.plan_id,
      activeStorefrontPlanName: activeSf.storefront_name || activeSf.plan_name,
      flatDiscountBp: activeSf.flat_discount_bp,
      overrides: overridesRes.rows,
    };
  }

  async listDropshipBillingOptionsAndDiscountContext(input: {
    verifiedEmail: string | null;
    now: Date;
  }): Promise<{
    rawOptions: RawDropshipBillingOptionRow[];
    discountContext: MemberStorefrontDiscountContext;
  }> {
    const client = await this.dbPool.connect();
    try {
      const [rawOptions, discountContext] = await Promise.all([
        this.queryDropshipBillingOptions(client),
        this.queryStorefrontDiscountContext(client, input.verifiedEmail, input.now),
      ]);
      return { rawOptions, discountContext };
    } finally {
      client.release();
    }
  }

  async withLockedMemberCheckout<T>(
    input: {
      normalizedEmail: string;
      billingOptionId: string;
      now: Date;
    },
    callback: (state: LockedMemberCheckoutState) => Promise<T>,
  ): Promise<T> {
    const client = await this.dbPool.connect();
    let committed = false;
    try {
      await client.query("BEGIN");
      await this.ensureMemberSubscriptionStripeColumns(client);
      // Serialize concurrent checkout starts for the same email (including brand-new emails
      // before any membership.members row exists) so retries and simultaneous Monthly/Annual
      // clicks cannot race.
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('dropship_direct_sub_checkout'), hashtext($1))`,
        [input.normalizedEmail],
      );

      const rawOptions = await this.queryDropshipBillingOptions(client);
      const matched = rawOptions.find((o) => o.option_id === input.billingOptionId);
      if (!matched) {
        await client.query("ROLLBACK");
        committed = true;
        return await callback({ status: "option_not_found" });
      }

      const existingRes = await client.query<{ id: string; stripe_customer_id: string | null }>(
        `SELECT id, stripe_customer_id
         FROM membership.members
         WHERE LOWER(email) = LOWER($1)
         LIMIT 1
         FOR UPDATE`,
        [input.normalizedEmail],
      );

      let memberId: string;
      let existingStripeCustomerId: string | null = null;
      if (existingRes.rows[0]) {
        memberId = existingRes.rows[0].id;
        existingStripeCustomerId = existingRes.rows[0].stripe_customer_id;
      } else {
        const syntheticShopifyId = `direct_${randomUUID()}`;
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO membership.members (shopify_customer_id, email, status, start_date)
           VALUES ($1, $2, 'active', $3)
           RETURNING id`,
          [syntheticShopifyId, input.normalizedEmail, input.now],
        );
        memberId = inserted.rows[0]!.id;
      }

      const sfActiveRes = await client.query<{ id: string }>(
        `SELECT ms.id
         FROM membership.member_subscriptions ms
         JOIN membership.plans p ON p.id = ms.plan_id
         WHERE ms.member_id = $1
           AND ms.status IN ('active', 'pending_downgrade', 'pending_cancellation')
           AND COALESCE(NULLIF(TRIM(to_jsonb(p)->>'exclusivity_group'), ''), 'storefront_membership') = 'storefront_membership'
         LIMIT 1`,
        [memberId],
      );

      if (sfActiveRes.rows.length === 0) {
        const freePlanRes = await client.query<{ id: string; billing_interval: string }>(
          `SELECT id, billing_interval
           FROM membership.plans
           WHERE is_free_tier = true AND is_active = true
           ORDER BY tier_level ASC
           LIMIT 1`,
        );
        const freePlan = freePlanRes.rows[0];
        if (freePlan) {
          await client.query(
            `INSERT INTO membership.member_subscriptions (
               member_id, plan_id, status, billing_interval, cycle_started_at,
               cycle_ends_at, amount_paid_cents, billing_provider, billing_status
             )
             VALUES ($1, $2, 'active', $3, $4, NULL, 0, 'manual', 'current')`,
            [memberId, freePlan.id, freePlan.billing_interval || "lifetime", input.now],
          );
        }
      }

      const targetExclusivityGroup = matched.exclusivity_group || "dropship";
      const existingGroupSub = await client.query<{ id: string }>(
        `SELECT ms.id
         FROM membership.member_subscriptions ms
         JOIN membership.plans p ON p.id = ms.plan_id
         WHERE ms.member_id = $1
           AND ms.status IN ('active', 'pending_downgrade', 'pending_cancellation')
           AND COALESCE(NULLIF(TRIM(to_jsonb(p)->>'exclusivity_group'), ''), 'storefront_membership') = $2
           AND (
             ms.cycle_ends_at IS NULL
             OR ms.cycle_ends_at > $3
             OR (
               COALESCE(ms.shopify_contract_id, ms.shopify_subscription_contract_gid) IS NOT NULL
               AND ms.status = 'active'
               AND ms.cancelled_at IS NULL
             )
           )
         LIMIT 1`,
        [memberId, targetExclusivityGroup, input.now],
      );
      if (existingGroupSub.rows.length > 0) {
        await client.query("ROLLBACK");
        committed = true;
        return await callback({ status: "already_active" });
      }

      const discountContext = await this.queryStorefrontDiscountContext(
        client,
        input.normalizedEmail,
        input.now,
      );

      const persistStripeCustomerId = async (stripeCustomerId: string): Promise<string> => {
        const updated = await client.query<{ stripe_customer_id: string }>(
          `UPDATE membership.members
           SET stripe_customer_id = COALESCE(stripe_customer_id, $2)
           WHERE id = $1
           RETURNING stripe_customer_id`,
          [memberId, stripeCustomerId],
        );
        const authoritative = updated.rows[0]?.stripe_customer_id || stripeCustomerId;
        existingStripeCustomerId = authoritative;
        return authoritative;
      };

      let result: T;
      try {
        result = await callback({
          status: "ready",
          prepared: {
            memberId,
            existingStripeCustomerId,
            option: matched,
            discountContext,
          },
          persistStripeCustomerId,
        });
      } catch (callbackError) {
        // Persist any newly linked stripe_customer_id + member record even if callback discovered
        // an already-active subscription on Stripe so subsequent calls share the same customer ID.
        await client.query("COMMIT").catch(async () => {
          await client.query("ROLLBACK").catch(() => undefined);
        });
        committed = true;
        throw callbackError;
      }

      await client.query("COMMIT");
      committed = true;
      return result;
    } catch (error) {
      if (!committed) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async upsertDirectStripeSubscription(
    input: UpsertDirectStripeSubscriptionInput,
  ): Promise<UpsertDirectStripeSubscriptionResult | null> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      await this.ensureMemberSubscriptionStripeColumns(client);

      const memberRes = await client.query<{ id: string; email: string }>(
        `SELECT id, email FROM membership.members WHERE id = $1 LIMIT 1 FOR UPDATE`,
        [input.memberId],
      );
      const member = memberRes.rows[0];
      if (!member) {
        await client.query("ROLLBACK");
        return null;
      }

      const existingByStripeId = await client.query<{ id: string }>(
        `SELECT id
         FROM membership.member_subscriptions
         WHERE stripe_subscription_id = $1
         LIMIT 1
         FOR UPDATE`,
        [input.stripeSubscriptionId],
      );

      if (existingByStripeId.rows[0]) {
        const memberSubscriptionId = existingByStripeId.rows[0].id;
        if (input.stripeCustomerId) {
          await client.query(
            `UPDATE membership.members
             SET stripe_customer_id = COALESCE(stripe_customer_id, $2),
                 status = 'active'
             WHERE id = $1`,
            [member.id, input.stripeCustomerId],
          );
        }
        await client.query(
          `UPDATE membership.member_subscriptions
           SET status = $2,
               billing_interval = $3,
               cycle_started_at = $4,
               cycle_ends_at = $5,
               next_billing_date = $6,
               amount_paid_cents = $7,
               billing_status = $8,
               stripe_customer_id = COALESCE($9, stripe_customer_id),
               cancelled_at = CASE WHEN $2 = 'cancelled' THEN COALESCE(cancelled_at, NOW()) ELSE NULL END
           WHERE id = $1`,
          [
            memberSubscriptionId,
            input.mappedStatus,
            input.billingInterval,
            input.cycleStart,
            input.cycleEnd,
            input.cancelAtPeriodEnd ? null : input.cycleEnd,
            input.unitAmountCents,
            input.billingStatus,
            input.stripeCustomerId,
          ],
        );
        await client.query("COMMIT");
        return {
          outcome: "updated",
          memberId: member.id,
          memberEmail: member.email,
          memberSubscriptionId,
          retiredStripeSubscriptionIds: [],
        };
      }

      // Untracked Stripe subscription that is already cancelled (e.g., webhook from a duplicate
      // subscription we cancelled): never touch existing active memberships.
      if (input.mappedStatus === "cancelled") {
        await client.query("COMMIT");
        return {
          outcome: "ignored_cancelled_untracked",
          memberId: member.id,
          memberEmail: member.email,
        };
      }

      const planGroupRes = await client.query<{ exclusivity_group: string }>(
        `SELECT COALESCE(NULLIF(TRIM(to_jsonb(p)->>'exclusivity_group'), ''), 'dropship') AS exclusivity_group
         FROM membership.plans p
         WHERE p.id = $1
         LIMIT 1`,
        [input.planId],
      );
      const exclusivityGroup = planGroupRes.rows[0]?.exclusivity_group || "dropship";

      const existingGroupSubsRes = await client.query<{
        id: string;
        plan_id: string;
        status: string;
        cycle_ends_at: Date | null;
        cancelled_at: Date | null;
        billing_provider: string;
        stripe_subscription_id: string | null;
        shopify_contract_id: string | null;
      }>(
        `SELECT
           ms.id,
           ms.plan_id,
           ms.status,
           ms.cycle_ends_at,
           ms.cancelled_at,
           COALESCE(NULLIF(TRIM(to_jsonb(ms)->>'billing_provider'), ''), 'shopify') AS billing_provider,
           NULLIF(TRIM(to_jsonb(ms)->>'stripe_subscription_id'), '') AS stripe_subscription_id,
           COALESCE(ms.shopify_contract_id, ms.shopify_subscription_contract_gid) AS shopify_contract_id
         FROM membership.member_subscriptions ms
         JOIN membership.plans p ON p.id = ms.plan_id
         WHERE ms.member_id = $1
           AND ms.status IN ('active', 'pending_downgrade', 'pending_cancellation')
           AND COALESCE(NULLIF(TRIM(to_jsonb(p)->>'exclusivity_group'), ''), 'storefront_membership') = $2
         ORDER BY ms.created_at ASC
         FOR UPDATE OF ms`,
        [member.id, exclusivityGroup],
      );

      // An existing subscription is still live if its paid term has not ended OR if it has an
      // uncancelled active Shopify contract that has not stopped billing.
      const liveExisting = existingGroupSubsRes.rows.find((row) => {
        const hasUnexpiredTerm =
          !row.cycle_ends_at || new Date(row.cycle_ends_at).getTime() > input.now.getTime();
        const hasUncancelledActiveShopifyContract =
          Boolean(row.shopify_contract_id) && row.status === "active" && !row.cancelled_at;
        return hasUnexpiredTerm || hasUncancelledActiveShopifyContract;
      });

      if (liveExisting) {
        // NEVER silently replace an active Shopify or Stripe subscription! Keep the winning active
        // subscription authoritative so the caller immediately cancels & refunds this duplicate
        // Stripe subscription.
        await client.query("COMMIT");
        return {
          outcome: "duplicate_active_subscription",
          memberId: member.id,
          memberEmail: member.email,
          winningMemberSubscriptionId: liveExisting.id,
          winningPlanId: liveExisting.plan_id,
          winningBillingProvider: liveExisting.billing_provider,
          winningStripeSubscriptionId: liveExisting.stripe_subscription_id,
          winningShopifyContractId: liveExisting.shopify_contract_id,
        };
      }

      // Any remaining rows in existingGroupSubsRes have ended (`cycle_ends_at <= now`) and do not
      // have an uncancelled active Shopify contract. Mark them expired and return any stale Stripe
      // subscription IDs so the caller verifies they are cancelled on Stripe as well.
      const expiredIds = existingGroupSubsRes.rows.map((r) => r.id);
      const retiredStripeSubscriptionIds = existingGroupSubsRes.rows
        .map((r) => r.stripe_subscription_id)
        .filter((id): id is string => Boolean(id && id !== input.stripeSubscriptionId));

      if (expiredIds.length > 0) {
        await client.query(
          `UPDATE membership.member_subscriptions
           SET status = 'expired'
           WHERE id = ANY($1::varchar[])`,
          [expiredIds],
        );
      }

      if (input.stripeCustomerId) {
        await client.query(
          `UPDATE membership.members
           SET stripe_customer_id = COALESCE(stripe_customer_id, $2),
               stripe_subscription_id = $3,
               status = 'active'
           WHERE id = $1`,
          [member.id, input.stripeCustomerId, input.stripeSubscriptionId],
        );
      }

      const insertedSub = await client.query<{ id: string }>(
        `INSERT INTO membership.member_subscriptions (
           member_id, plan_id, plan_billing_option_id, status, billing_interval,
           cycle_started_at, cycle_ends_at, next_billing_date, amount_paid_cents,
           billing_provider, stripe_subscription_id, stripe_customer_id, billing_status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'stripe', $10, $11, $12)
         RETURNING id`,
        [
          member.id,
          input.planId,
          input.billingOptionId,
          input.mappedStatus,
          input.billingInterval,
          input.cycleStart,
          input.cycleEnd,
          input.cancelAtPeriodEnd ? null : input.cycleEnd,
          input.unitAmountCents,
          input.stripeSubscriptionId,
          input.stripeCustomerId,
          input.billingStatus,
        ],
      );
      const memberSubscriptionId = insertedSub.rows[0]!.id;

      await client.query("COMMIT");
      return {
        outcome: "activated",
        memberId: member.id,
        memberEmail: member.email,
        memberSubscriptionId,
        retiredStripeSubscriptionIds,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async recordDirectStripeInvoiceOutcome(input: {
    stripeSubscriptionId: string;
    succeeded: boolean;
  }): Promise<void> {
    if (input.succeeded) {
      await this.dbPool.query(
        `UPDATE membership.member_subscriptions
         SET failed_billing_count = 0,
             billing_status = 'current'
         WHERE stripe_subscription_id = $1`,
        [input.stripeSubscriptionId],
      );
      return;
    }

    await this.dbPool.query(
      `UPDATE membership.member_subscriptions
       SET failed_billing_count = COALESCE(failed_billing_count, 0) + 1,
           billing_status = 'past_due'
       WHERE stripe_subscription_id = $1`,
      [input.stripeSubscriptionId],
    );
  }
}
