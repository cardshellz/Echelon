import { randomUUID } from "crypto";
import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import { parseDecimalCents, readIntegerCents, scaleCentsByRate } from "../../../../shared/money-read";
import { pool as defaultPool } from "../../../db";
import { getPostgresPoolSnapshot } from "../../../infrastructure/postgres-pool-observability";

export class DirectSubscriptionSnapshotStaleError extends Error {
  constructor() {
    super("DIRECT_SUBSCRIPTION_PROVIDER_SNAPSHOT_STALE");
    this.name = "DirectSubscriptionSnapshotStaleError";
  }
}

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
      assertCheckoutCurrent: () => Promise<boolean>;
    }
  | { status: "busy" }
  | { status: "option_not_found" }
  | { status: "already_active" };

export interface UpsertDirectStripeSubscriptionInput {
  /** Compare with the row observed before the provider read. Null means no row yet. */
  observedVersion?: string | null;
  failedBillingCount?: number;
  memberId: string;
  planId: string;
  billingOptionId: string | null;
  billingInterval: "monthly" | "yearly";
  mappedStatus: "active" | "pending_cancellation" | "cancelled";
  billingStatus: "current" | "past_due" | "unpaid" | "paused";
  cycleStart: Date;
  cycleEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  unitAmountCents: number;
  stripeSubscriptionId: string;
  stripeCustomerId: string | null;
  now: Date;
}

export type UpsertDirectStripeSubscriptionResult =
  | { outcome: "terminal_state_conflict" }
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
      eligible: (option: RawDropshipBillingOptionRow) => boolean;
      billingOptionId: string;
      now: Date;
    },
    callback: (state: LockedMemberCheckoutState) => Promise<T>,
  ): Promise<T>;
  upsertDirectStripeSubscription(
    input: UpsertDirectStripeSubscriptionInput,
  ): Promise<UpsertDirectStripeSubscriptionResult | null>;
  readDirectStripeSubscriptionVersion(stripeSubscriptionId: string): Promise<string | null>;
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
  constructor(private readonly dbPool: Pool = defaultPool) {}

  // Shellz Club owns membership.*. Check its release prerequisites without
  // requesting DDL locks or caching a result from an uncommitted transaction.
  private async assertStripeSchemaReady(client: PoolClient): Promise<void> {
    await client.query(
      `SELECT billing_provider, stripe_subscription_id, stripe_customer_id
       FROM membership.member_subscriptions LIMIT 0`,
    );
    const result = await client.query<{ ready: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
         WHERE i.indrelid = 'membership.member_subscriptions'::regclass
           AND i.indisvalid AND i.indisunique AND i.indnkeyatts = 1
           AND a.attname = 'stripe_subscription_id'
           AND (i.indpred IS NULL OR pg_get_expr(i.indpred, i.indrelid) = '(stripe_subscription_id IS NOT NULL)')
       ) AS ready`,
    );
    if (!result.rows[0]?.ready) throw new Error("DIRECT_SUBSCRIPTION_STRIPE_UNIQUENESS_REQUIRED");
  }

  private async queryDropshipBillingOptions(
    client: Pick<PoolClient, "query">,
  ): Promise<RawDropshipBillingOptionRow[]> {
    const settingsRes = await client
      .query<{ dropship_channel_id: number | null }>(
        `SELECT dropship_channel_id FROM public.app_settings LIMIT 1`,
      );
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
      );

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
        dropshipRows.length > 0 ? dropshipRows.every((r) => r.enabled === true) : null;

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
         WHERE plan_id = $1 AND is_active = true ORDER BY variant_id`,
        [activeSf.plan_id],
      );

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
      const rawOptions = await this.queryDropshipBillingOptions(client);
      const discountContext = await this.queryStorefrontDiscountContext(client, input.verifiedEmail, input.now);
      return { rawOptions, discountContext };
    } finally {
      client.release();
    }
  }

  async withLockedMemberCheckout<T>(
    input: {
      normalizedEmail: string;
      eligible: (option: RawDropshipBillingOptionRow) => boolean;
      billingOptionId: string;
      now: Date;
    },
    callback: (state: LockedMemberCheckoutState) => Promise<T>,
  ): Promise<T> {
    const client = await this.dbPool.connect();
    let inTransaction = false;
    let locked = false;
    let acquisitionPending = false;
    let discard = false;
    const leaseLost = () => { discard = true; };
    client.on("error", leaseLost);
    try {
      // Keep a slot available for unrelated operations. A contending request
      // returns immediately instead of waiting in the pool for provider I/O.
      const { maximumConnections, checkedOutConnections } = getPostgresPoolSnapshot(this.dbPool);
      if (maximumConnections !== null && maximumConnections > 1 && checkedOutConnections >= maximumConnections) {
        return await callback({ status: "busy" });
      }
      acquisitionPending = true;
      const lease = await client.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_lock(hashtext('dropship_direct_sub_checkout'), hashtext($1)) AS locked`,
        [input.normalizedEmail],
      );
      acquisitionPending = false;
      if (lease.rows[0]?.locked !== true) return await callback({ status: "busy" });
      locked = true;
      await this.assertStripeSchemaReady(client);
      await client.query("BEGIN");
      inTransaction = true;
      await client.query("SET LOCAL lock_timeout = '2s'");
      const rawOptions = await this.queryDropshipBillingOptions(client);
      const matched = rawOptions.find((o) => o.option_id === input.billingOptionId);
      if (!matched || !input.eligible(matched)) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return await callback({ status: "option_not_found" });
      }

      const existingRes = await client.query<{ id: string; stripe_customer_id: string | null; status: string }>(
        `SELECT id, stripe_customer_id, status
         FROM membership.members
         WHERE LOWER(email) = LOWER($1)
         LIMIT 1
         FOR UPDATE`,
        [input.normalizedEmail],
      );

      let memberId: string;
      let existingStripeCustomerId: string | null = null;
      if (existingRes.rows[0]) {
        if (["suspended", "disabled", "closed"].includes(existingRes.rows[0].status)) {
          await client.query("ROLLBACK");
          inTransaction = false;
          return await callback({ status: "option_not_found" });
        }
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
      const hasExistingSubscription = async (): Promise<boolean> => {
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
        return existingGroupSub.rows.length > 0;
      };
      if (await hasExistingSubscription()) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return await callback({ status: "already_active" });
      }

      const discountContext = await this.queryStorefrontDiscountContext(
        client,
        input.normalizedEmail,
        input.now,
      );

      // Commit the member identity before using it as a Stripe idempotency
      // key. Only the checkout-specific session lease survives provider I/O.
      await client.query("COMMIT");
      inTransaction = false;
      const persistStripeCustomerId = async (stripeCustomerId: string): Promise<string> => {
        const updated = await client.query<{ stripe_customer_id: string }>(
          `UPDATE membership.members
           SET stripe_customer_id = COALESCE(stripe_customer_id, $2)
           WHERE id = $1
           RETURNING stripe_customer_id`,
          [memberId, stripeCustomerId],
        );
        const authoritative = updated.rows[0]?.stripe_customer_id;
        if (!authoritative) throw new Error("DIRECT_SUBSCRIPTION_CUSTOMER_NOT_PERSISTED");
        return authoritative;
      };
      const assertCheckoutCurrent = async (): Promise<boolean> => {
        if (discard) throw new Error("DIRECT_SUBSCRIPTION_CHECKOUT_LEASE_LOST");
        const member = await client.query<{ id: string }>(
          `SELECT id FROM membership.members WHERE id = $1 AND LOWER(email) = LOWER($2)
           AND LOWER(status) NOT IN ('suspended', 'disabled', 'closed')`,
          [memberId, input.normalizedEmail],
        );
        if (!member.rows[0] || await hasExistingSubscription()) return false;
        const currentDiscount = await this.queryStorefrontDiscountContext(client, input.normalizedEmail, input.now);
        // Customer creation is expected here. A price source change is not.
        if (!isDeepStrictEqual({ ...discountContext, memberId, stripeCustomerId: currentDiscount.stripeCustomerId }, currentDiscount)) {
          return false;
        }
        const options = await this.queryDropshipBillingOptions(client);
        return options.some(option => option.option_id === matched.option_id
          && option.plan_id === matched.plan_id && option.price_cents === matched.price_cents
          && option.billing_interval === matched.billing_interval && option.currency === matched.currency
          && input.eligible(option));
      };
      const result = await callback({
        status: "ready",
        prepared: { memberId, existingStripeCustomerId, option: matched, discountContext },
        persistStripeCustomerId, assertCheckoutCurrent,
      });
      if (discard) throw new Error("DIRECT_SUBSCRIPTION_CHECKOUT_LEASE_LOST");
      return result;
    } catch (error) {
      if (acquisitionPending) discard = true;
      throw error;
    } finally {
      try {
        if (inTransaction) await client.query("ROLLBACK");
        if (locked && !discard) {
          const released = await client.query<{ unlocked: boolean }>(
            `SELECT pg_advisory_unlock(hashtext('dropship_direct_sub_checkout'), hashtext($1)) AS unlocked`,
            [input.normalizedEmail],
          );
          if (!released.rows[0]?.unlocked) throw new Error("DIRECT_SUBSCRIPTION_CHECKOUT_UNLOCK_FAILED");
        }
      } catch (cleanupError) {
        discard = true;
        throw cleanupError;
      } finally {
        client.removeListener("error", leaseLost);
        client.release(discard);
      }
    }
  }

  async upsertDirectStripeSubscription(
    input: UpsertDirectStripeSubscriptionInput,
  ): Promise<UpsertDirectStripeSubscriptionResult | null> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      await this.assertStripeSchemaReady(client);

      const memberRes = await client.query<{ id: string; email: string }>(
        `SELECT id, email FROM membership.members WHERE id = $1 LIMIT 1 FOR UPDATE`,
        [input.memberId],
      );
      const member = memberRes.rows[0];
      if (!member) {
        await client.query("ROLLBACK");
        return null;
      }

      const existingByStripeId = await client.query<{
        id: string; member_id: string; plan_id: string; status: string; version: string; stripe_customer_id: string | null;
      }>(
        `SELECT id, member_id, plan_id, status, xmin::text AS version, stripe_customer_id
         FROM membership.member_subscriptions
         WHERE stripe_subscription_id = $1
         LIMIT 1
         FOR UPDATE`,
        [input.stripeSubscriptionId],
      );

      const current = existingByStripeId.rows[0];
      if (input.observedVersion !== undefined && input.observedVersion !== (current?.version ?? null)) {
        // Another worker applied newer evidence while Stripe was being read.
        // Fail this delivery so the sender retries against a fresh snapshot.
        throw new DirectSubscriptionSnapshotStaleError();
      }
      if (current) {
        if (current.member_id !== member.id || current.plan_id !== input.planId
            || (current.stripe_customer_id && input.stripeCustomerId && current.stripe_customer_id !== input.stripeCustomerId)) {
          throw new Error("DIRECT_SUBSCRIPTION_IDENTITY_MISMATCH");
        }
        if (["cancelled", "expired"].includes(current.status) && input.mappedStatus !== "cancelled") {
          await client.query("COMMIT");
          return { outcome: "terminal_state_conflict" };
        }
        const memberSubscriptionId = current.id;
        if (input.stripeCustomerId) {
          await client.query(
            `UPDATE membership.members
             SET stripe_customer_id = COALESCE(stripe_customer_id, $2)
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
               cancelled_at = CASE WHEN $2 = 'cancelled' THEN COALESCE(cancelled_at, $10) ELSE NULL END,
               failed_billing_count = COALESCE($11, failed_billing_count)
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
            input.now,
            input.failedBillingCount ?? null,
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

      // IMPORTANT: Check liveExisting BEFORE short-circuiting on `input.mappedStatus === "cancelled"`.
      // If a previous attempt cancelled a duplicate Stripe subscription and crashed before refunding
      // its paid initial invoice, subsequent retries (or `customer.subscription.deleted`) arrive
      // with `mappedStatus === "cancelled"` and MUST still enter `duplicate_active_subscription`
      // so the missed refund completes idempotently while leaving `liveExisting` untouched.
      const liveExisting = existingGroupSubsRes.rows.find((row) => {
        const hasUnexpiredTerm =
          !row.cycle_ends_at || new Date(row.cycle_ends_at).getTime() > input.now.getTime();
        const hasUncancelledActiveShopifyContract =
          Boolean(row.shopify_contract_id) && row.status === "active" && !row.cancelled_at;
        return hasUnexpiredTerm || hasUncancelledActiveShopifyContract;
      });

      if (liveExisting) {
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

      if (input.mappedStatus === "cancelled") {
        await client.query("COMMIT");
        return {
          outcome: "ignored_cancelled_untracked",
          memberId: member.id,
          memberEmail: member.email,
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
               stripe_subscription_id = $3
           WHERE id = $1`,
          [member.id, input.stripeCustomerId, input.stripeSubscriptionId],
        );
      }

      const insertedSub = await client.query<{ id: string }>(
        `INSERT INTO membership.member_subscriptions (
           member_id, plan_id, plan_billing_option_id, status, billing_interval,
           cycle_started_at, cycle_ends_at, next_billing_date, amount_paid_cents,
           billing_provider, stripe_subscription_id, stripe_customer_id, billing_status, failed_billing_count
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'stripe', $10, $11, $12, $13)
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
          input.failedBillingCount ?? 0,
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

  async readDirectStripeSubscriptionVersion(stripeSubscriptionId: string): Promise<string | null> {
    // xmin is used for equality across a single provider read, never as an
    // ordered event sequence or as a durable identifier.
    const result = await this.dbPool.query<{ version: string }>(
      `SELECT xmin::text AS version FROM membership.member_subscriptions WHERE stripe_subscription_id = $1`,
      [stripeSubscriptionId],
    );
    return result.rows[0]?.version ?? null;
  }
}
