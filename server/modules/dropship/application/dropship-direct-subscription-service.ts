import type Stripe from "stripe";
import { DropshipStripeClient } from "./dropship-stripe-client";
import { readIntegerCents } from "../../../../shared/money-read";
import {
  computeWholesaleSheetPriceCents,
  DirectSubscriptionSnapshotStaleError,
  type DirectPlanSubscriptionRepository,
  type RawDropshipBillingOptionRow,
} from "../../subscriptions/direct-plan-subscription.api";
import { normalizeCardShellzEmail, resolveDropshipPlanAccess } from "../domain/auth";
import { DropshipError } from "../domain/errors";
import { DUPLICATE_REFUND_REASON, isDuplicateSubscriptionRefundEvent } from "../domain/direct-subscription-refund";
import type { DropshipClock, DropshipLogger } from "./dropship-ports";
import { createDropshipPlatformLogger } from "./dropship-platform-logger";

const MIN_REUSABLE_SESSION_TTL_MS = 5 * 60 * 1000;
const MAX_DUPLICATE_REFUND_ATTEMPTS = 2;
const CHECKOUT_HISTORY_PAGE_SIZE = 100;
const CHECKOUT_CONFIRM_ATTEMPTS = 2;
export const DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE = "dropship_plan_subscription";

export { computeWholesaleSheetPriceCents };

export type DuplicateStripeSubscriptionResolution =
  | "refunded"
  | "refund_pending"
  | "cancelled_unpaid";

export interface DropshipPurchasableBillingOptionDto {
  billingOptionId: string;
  planId: string;
  planName: string;
  displayName: string;
  billingInterval: "monthly" | "yearly";
  currency: string;
  retailPriceCents: number;
  effectivePriceCents: number;
  discountSourcePlanName: string | null;
  isDefault: boolean;
}

export interface DropshipSubscriptionOptionsResult {
  emailVerified: boolean;
  verifiedEmail: string | null;
  activeStorefrontPlanName: string | null;
  options: DropshipPurchasableBillingOptionDto[];
}

export interface ActivatedDropshipDirectSubscription {
  memberId: string;
  cardShellzEmail: string;
  planId: string;
  billingOptionId: string | null;
  memberSubscriptionId: string;
  stripeSubscriptionId: string;
  deduplicatedAgainstExistingSubscription?: boolean;
  duplicateResolution?: DuplicateStripeSubscriptionResolution;
}

function isDropshipOptionEntitled(row: RawDropshipBillingOptionRow): boolean {
  const decision = resolveDropshipPlanAccess({
    canonicalChannelEnabled: row.canonical_channel_enabled,
    legacyIncludesDropship: row.includes_dropship === true,
    legacyGateConfigured: row.legacy_gate_configured,
  });
  // The stacking group controls which plans can coexist, never channel access.
  return decision.includesDropship;
}

function parseOptionalMetadataCents(raw: string | undefined): number {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return 0;
  try {
    return readIntegerCents(trimmed, "effective_price_cents");
  } catch {
    return 0;
  }
}

function webhookActionForDuplicateResolution(
  resolution: DuplicateStripeSubscriptionResolution | undefined,
): string {
  if (resolution === "refund_pending") {
    return "dropship_subscription_duplicate_refund_pending";
  }
  if (resolution === "cancelled_unpaid") {
    return "dropship_subscription_duplicate_cancelled";
  }
  return "dropship_subscription_duplicate_refunded";
}

function stripeObjectId(value: string | { id: string } | null | undefined): string | null {
  return typeof value === "string" ? value : value?.id ?? null;
}

function stripeInvoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const legacyInvoice = invoice as Stripe.Invoice & { subscription?: string | Stripe.Subscription | null };
  return stripeObjectId(invoice.parent?.subscription_details?.subscription ?? legacyInvoice.subscription);
}

// Stripe's list endpoints can paginate unrelated purchases ahead of an older
// payable session. A partial history cannot establish that checkout is safe.
async function readCheckoutHistory<T extends { id: string }>(
  readPage: (cursor: { starting_after?: string }) => Promise<Pick<Stripe.ApiList<T>, "data" | "has_more">>,
  include: (item: T) => boolean,
): Promise<T[]> {
  const matches: T[] = [];
  const seen = new Set<string>();
  let cursor: { starting_after?: string } = {};
  for (;;) {
    const page = await readPage(cursor);
    if (typeof page.has_more !== "boolean" || !Array.isArray(page.data)
      || (page.has_more && page.data.length === 0)) throw checkoutHistoryConflict();
    for (const item of page.data) {
      if (!item.id || seen.has(item.id)) throw checkoutHistoryConflict();
      seen.add(item.id);
      if (include(item)) matches.push(item);
    }
    if (!page.has_more) return matches;
    cursor = { starting_after: page.data[page.data.length - 1].id };
  }
}

function checkoutHistoryConflict(): DropshipError {
  return new DropshipError("DROPSHIP_SUBSCRIPTION_STATE_CONFLICT",
    "We couldn't verify your previous checkout. Check your membership before trying again.", { retryable: true });
}

export class DropshipDirectSubscriptionService {
  private readonly stripeClient: DropshipStripeClient;
  private readonly clock: DropshipClock;
  private readonly logger: Pick<DropshipLogger, "error">;

  constructor(
    private readonly config: {
      repository: DirectPlanSubscriptionRepository;
      stripeClient?: Stripe;
      secretKey?: string;
      webhookSecret?: string;
      clock?: DropshipClock;
      logger?: Pick<DropshipLogger, "error">;
      onEntitlementChanged?: (memberId: string) => Promise<void>;
    },
  ) {
    this.stripeClient = new DropshipStripeClient(config, "subscription billing");
    this.clock = config.clock ?? { now: () => new Date() };
    this.logger = config.logger ?? createDropshipPlatformLogger("dropship.subscription_access");
  }

  async listPurchasableOptions(
    verifiedEmail: string | null,
  ): Promise<DropshipSubscriptionOptionsResult> {
    const normalizedEmail = verifiedEmail ? normalizeCardShellzEmail(verifiedEmail) : null;
    const { rawOptions, discountContext } =
      await this.config.repository.listDropshipBillingOptionsAndDiscountContext({
        verifiedEmail: normalizedEmail,
        now: this.clock.now(),
      });

    const dropshipOptions = rawOptions.filter(isDropshipOptionEntitled);

    const options: DropshipPurchasableBillingOptionDto[] = dropshipOptions.map((opt) => {
      const targetVariantId = opt.option_variant_id || opt.plan_variant_id;
      const effectivePriceCents = discountContext.activeStorefrontPlanId
        ? computeWholesaleSheetPriceCents({
            retailPriceCents: opt.price_cents,
            targetVariantId,
            overrides: discountContext.overrides,
            flatDiscountBp: discountContext.flatDiscountBp,
          })
        : opt.price_cents;

      return {
        billingOptionId: opt.option_id,
        planId: opt.plan_id,
        planName: opt.storefront_name || opt.plan_name,
        displayName: opt.display_name || (opt.billing_interval === "monthly" ? "Monthly" : "Annual"),
        billingInterval: opt.billing_interval === "monthly" ? "monthly" : "yearly",
        currency: (opt.currency || "USD").toUpperCase(),
        retailPriceCents: opt.price_cents,
        effectivePriceCents,
        discountSourcePlanName:
          effectivePriceCents < opt.price_cents ? discountContext.activeStorefrontPlanName : null,
        isDefault: opt.is_default === true,
      };
    });

    return {
      emailVerified: Boolean(normalizedEmail),
      verifiedEmail: normalizedEmail,
      activeStorefrontPlanName: discountContext.activeStorefrontPlanName,
      options,
    };
  }

  async createSubscriptionCheckoutSession(input: {
    verifiedEmail: string;
    billingOptionId: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ checkoutUrl: string; sessionId: string }> {
    const email = normalizeCardShellzEmail(input.verifiedEmail);
    const stripe = await this.stripeClient.get();
    const now = this.clock.now();

    const repair: {
      candidate?: { subscriptionId: string; customerId: string; memberId: string; planId: string };
    } = {};

    try {
      return await this.config.repository.withLockedMemberCheckout(
        {
          normalizedEmail: email,
          eligible: isDropshipOptionEntitled,
          billingOptionId: input.billingOptionId,
          now,
        },
        async (state) => {
          if (state.status === "busy") {
            throw new DropshipError("DROPSHIP_SUBSCRIPTION_CHECKOUT_BUSY",
              "Checkout is busy. Please retry shortly.", { retryable: true });
          }
          if (state.status === "already_active") {
            throw new DropshipError(
              "DROPSHIP_SUBSCRIPTION_ALREADY_ACTIVE",
              "This account already holds an active .ops subscription. Sign in to continue.",
            );
          }
          if (state.status === "option_not_found" || !isDropshipOptionEntitled(state.prepared.option)) {
            throw new DropshipError(
              "DROPSHIP_SUBSCRIPTION_OPTION_NOT_FOUND",
              "Selected .ops billing option is not currently available for purchase.",
            );
          }

          const requireCurrentOffer = async (): Promise<void> => {
            if (!await state.assertCheckoutCurrent()) {
              throw new DropshipError("DROPSHIP_SUBSCRIPTION_OPTION_NOT_FOUND",
                "The selected billing option changed during checkout.");
            }
          };
          const { memberId, existingStripeCustomerId, option: rawMatched, discountContext } =
            state.prepared;

          // Bind all Checkout Sessions for this member to a single canonical Stripe Customer ID
          // so retries and concurrent Monthly/Annual requests see the exact same open sessions
          // and subscriptions.
          let stripeCustomerId = existingStripeCustomerId;
          if (!stripeCustomerId) {
            const createdCustomer = await stripe.customers.create(
              {
                email,
                metadata: {
                  member_id: memberId,
                  card_shellz_email: email,
                },
              },
              {
                idempotencyKey: `dropship-direct-sub-customer:${memberId}`,
              },
            );
            stripeCustomerId = await state.persistStripeCustomerId(createdCustomer.id);
          }

          const targetVariantId = rawMatched.option_variant_id || rawMatched.plan_variant_id;
          const effectivePriceCents = discountContext.activeStorefrontPlanId
            ? computeWholesaleSheetPriceCents({
                retailPriceCents: rawMatched.price_cents,
                targetVariantId,
                overrides: discountContext.overrides,
                flatDiscountBp: discountContext.flatDiscountBp,
              })
            : rawMatched.price_cents;

          const selectedOption: DropshipPurchasableBillingOptionDto = {
            billingOptionId: rawMatched.option_id,
            planId: rawMatched.plan_id,
            planName: rawMatched.storefront_name || rawMatched.plan_name,
            displayName:
              rawMatched.display_name ||
              (rawMatched.billing_interval === "monthly" ? "Monthly" : "Annual"),
            billingInterval: rawMatched.billing_interval === "monthly" ? "monthly" : "yearly",
            currency: (rawMatched.currency || "USD").toUpperCase(),
            retailPriceCents: rawMatched.price_cents,
            effectivePriceCents,
            discountSourcePlanName:
              effectivePriceCents < rawMatched.price_cents
                ? discountContext.activeStorefrontPlanName
                : null,
            isDefault: rawMatched.is_default === true,
          };

          const subscriptions = await readCheckoutHistory<Stripe.Subscription>(
            cursor => stripe.subscriptions.list({
              customer: stripeCustomerId, status: "all", limit: CHECKOUT_HISTORY_PAGE_SIZE, ...cursor,
            }),
            sub => sub.metadata?.type === DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE
              && sub.metadata.plan_id === selectedOption.planId,
          );
          const checkSubscription = (sub: Stripe.Subscription): void => {
            if (sub.status === "canceled" || sub.status === "incomplete_expired") return;
            // Only an established subscription can repair missing local access.
            // An unresolved first payment or unpaid grant needs review before retry.
            if (!["active", "trialing", "past_due"].includes(sub.status)) throw checkoutHistoryConflict();
            repair.candidate = { subscriptionId: sub.id, customerId: stripeCustomerId, memberId, planId: selectedOption.planId };
            throw new DropshipError("DROPSHIP_SUBSCRIPTION_ALREADY_ACTIVE",
              "This account already holds an active .ops subscription. Sign in to continue.");
          };
          subscriptions.forEach(checkSubscription);

          const opsSessions = await readCheckoutHistory<Stripe.Checkout.Session>(
            cursor => stripe.checkout.sessions.list({
              customer: stripeCustomerId, limit: CHECKOUT_HISTORY_PAGE_SIZE, ...cursor,
            }),
            session => session.mode === "subscription"
              && session.metadata?.type === DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
          );
          // Catch a checkout completed between the subscription and session reads.
          const knownIds = new Set(subscriptions.map(sub => sub.id));
          for (const session of opsSessions) {
            if (!session.status || !["open", "complete", "expired"].includes(session.status)) throw checkoutHistoryConflict();
            if (session.status !== "complete" || session.metadata?.plan_id !== selectedOption.planId) continue;
            const id = stripeObjectId(session.subscription);
            if (!id) throw checkoutHistoryConflict();
            if (!knownIds.has(id)) checkSubscription(await stripe.subscriptions.retrieve(id));
          }

          const matchesOffer = (session: Stripe.Checkout.Session): boolean =>
            session.metadata?.billing_option_id === selectedOption.billingOptionId
            && session.metadata.effective_price_cents === String(selectedOption.effectivePriceCents);
          const open = opsSessions.filter(session => session.status === "open");
          const reusable = open.find(session => matchesOffer(session)
            && session.metadata?.plan_id === selectedOption.planId && session.metadata.member_id === memberId
            && session.metadata.card_shellz_email === email && session.url
            && session.expires_at * 1000 > now.getTime() + MIN_REUSABLE_SESSION_TTL_MS);
          for (const session of open) {
            if (session.id !== reusable?.id) await this.expireOpenCheckoutSessionOrThrowIfPaid(stripe, session.id);
          }
          if (reusable?.url) {
            await requireCurrentOffer();
            return { checkoutUrl: reusable.url, sessionId: reusable.id };
          }

          // Every prior matching checkout is now closed, including completed
          // purchases later cancelled. A repurchase must not replay their key.
          const checkoutGeneration = opsSessions.filter(matchesOffer).length;

          const stripeInterval: "month" | "year" =
            selectedOption.billingInterval === "monthly" ? "month" : "year";
          const metadata: Record<string, string> = {
            type: DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
            member_id: memberId,
            card_shellz_email: email,
            plan_id: selectedOption.planId,
            billing_option_id: selectedOption.billingOptionId,
            billing_interval: selectedOption.billingInterval,
            retail_price_cents: String(selectedOption.retailPriceCents),
            effective_price_cents: String(selectedOption.effectivePriceCents),
            ...(selectedOption.discountSourcePlanName
              ? { discount_source_plan: selectedOption.discountSourcePlanName }
              : {}),
          };

          const productLabel = selectedOption.discountSourcePlanName
            ? `${selectedOption.planName} (${selectedOption.displayName} — ${selectedOption.discountSourcePlanName} Member Rate)`
            : `${selectedOption.planName} (${selectedOption.displayName})`;

          await requireCurrentOffer();
          const session = await stripe.checkout.sessions.create(
            {
              mode: "subscription",
              customer: stripeCustomerId,
              line_items: [
                {
                  quantity: 1,
                  price_data: {
                    currency: selectedOption.currency.toLowerCase(),
                    unit_amount: selectedOption.effectivePriceCents,
                    recurring: { interval: stripeInterval, interval_count: 1 },
                    product_data: {
                      name: productLabel,
                      description: "Card Shellz .ops Dropship Portal subscription",
                    },
                  },
                },
              ],
              metadata,
              subscription_data: {
                metadata,
              },
              success_url: input.successUrl,
              cancel_url: input.cancelUrl,
            },
            {
              idempotencyKey: `dropship-sub-checkout:${memberId}:${selectedOption.billingOptionId}:${selectedOption.effectivePriceCents}:gen-${checkoutGeneration}`,
            },
          );

          if (!session.url) {
            throw new DropshipError(
              "DROPSHIP_STRIPE_CHECKOUT_URL_MISSING",
              "Stripe did not return a checkout redirect URL.",
            );
          }

          return {
            checkoutUrl: session.url,
            sessionId: session.id,
          };
        },
      );
    } catch (error) {
      if (repair.candidate && error instanceof DropshipError && error.code === "DROPSHIP_SUBSCRIPTION_ALREADY_ACTIVE") {
        // The listing was read before the checkout lease was released. Re-read
        // with a local version guard before trying to repair missing access.
        const { subscriptionId, customerId, memberId, planId } = repair.candidate;
        const { subscription, observedVersion } = await this.readCurrentSubscription(subscriptionId);
        if (stripeObjectId(subscription.customer) !== customerId || subscription.metadata?.member_id !== memberId
            || subscription.metadata?.plan_id !== planId || !["active", "trialing", "past_due"].includes(subscription.status)) {
          throw new DropshipError("DROPSHIP_SUBSCRIPTION_STATE_CONFLICT",
            "Your subscription changed during checkout. Check your membership before trying again.",
            { retryable: true });
        }
        await this.activateOrSyncStripeSubscription({
          stripeSubscription: subscription, observedVersion,
          stripeCustomerId: customerId,
        });
      }
      throw error;
    }
  }

  private async expireOpenCheckoutSessionOrThrowIfPaid(
    stripe: Stripe,
    sessionId: string,
  ): Promise<void> {
    try {
      await stripe.checkout.sessions.expire(sessionId);
    } catch (error) {
      const latest = await stripe.checkout.sessions.retrieve(sessionId).catch(() => null);
      if (latest?.status === "expired") {
        return;
      }
      if (latest?.status === "complete") {
        throw new DropshipError(
          "DROPSHIP_SUBSCRIPTION_ALREADY_ACTIVE",
          "Your previous checkout session just completed payment. Sign in to continue.",
        );
      }
      throw error;
    }
  }

  async confirmCheckoutSession(input: {
    sessionId: string;
    expectedEmail: string;
  }): Promise<ActivatedDropshipDirectSubscription> {
    const stripe = await this.stripeClient.get();
    const normalizedExpected = normalizeCardShellzEmail(input.expectedEmail);

    const session = await stripe.checkout.sessions.retrieve(input.sessionId, {
      expand: ["subscription"],
    });

    if (
      session.mode !== "subscription" ||
      session.metadata?.type !== DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE
    ) {
      throw new DropshipError(
        "DROPSHIP_SUBSCRIPTION_SESSION_INVALID",
        "Stripe checkout session is not a valid .ops subscription checkout.",
      );
    }

    const sessionEmail = normalizeCardShellzEmail(
      session.metadata?.card_shellz_email ||
        session.customer_details?.email ||
        session.customer_email ||
        "",
    );
    if (!sessionEmail || sessionEmail !== normalizedExpected) {
      throw new DropshipError(
        "DROPSHIP_SUBSCRIPTION_SESSION_EMAIL_MISMATCH",
        "Checkout session email does not match your verified Card Shellz email.",
      );
    }

    if (session.status !== "complete") {
      throw new DropshipError(
        "DROPSHIP_SUBSCRIPTION_CHECKOUT_INCOMPLETE",
        "Stripe checkout session has not completed payment yet.",
      );
    }

    const subscriptionId = stripeObjectId(session.subscription);
    if (!subscriptionId) {
      throw new DropshipError("DROPSHIP_SUBSCRIPTION_NOT_ACTIVE", "Checkout has no subscription.");
    }
    // The signed webhook can commit while the browser waits for Stripe.
    // Retry once with fresh provider evidence, never with the losing snapshot.
    for (let attempt = 0; attempt < CHECKOUT_CONFIRM_ATTEMPTS; attempt += 1) {
      try {
        return await this.confirmCurrentSubscription(session, subscriptionId);
      } catch (error) {
        if (!(error instanceof DirectSubscriptionSnapshotStaleError)) throw error;
      }
    }
    throw checkoutHistoryConflict();
  }

  private async confirmCurrentSubscription(
    session: Stripe.Checkout.Session,
    subscriptionId: string,
  ): Promise<ActivatedDropshipDirectSubscription> {
    const { subscription, observedVersion } = await this.readCurrentSubscription(subscriptionId);

    // Allow "canceled" into activateOrSyncStripeSubscription so that if a previous callback
    // cancelled a duplicate Stripe subscription and crashed before refunding (or already
    // deduplicated against an active Shopify subscription), retrying confirmCheckoutSession
    // finishes the refund and resolves the winning active membership cleanly.
    if (!subscription || !["active", "trialing", "canceled"].includes(subscription.status)) {
      throw new DropshipError(
        "DROPSHIP_SUBSCRIPTION_NOT_ACTIVE",
        "Stripe subscription is not active yet.",
      );
    }

    const activated = await this.activateOrSyncStripeSubscription({
      stripeSubscription: subscription, observedVersion,
      stripeCustomerId:
        typeof session.customer === "string" ? session.customer : session.customer?.id ?? null,
      fallbackMetadata: session.metadata ?? {},
    });

    if (
      !activated.memberSubscriptionId ||
      (subscription.status === "canceled" &&
        !activated.deduplicatedAgainstExistingSubscription)
    ) {
      throw new DropshipError(
        "DROPSHIP_SUBSCRIPTION_NOT_ACTIVE",
        "Stripe subscription has been cancelled.",
      );
    }

    return activated;
  }

  private async activateOrSyncStripeSubscription(input: {
    stripeSubscription: Stripe.Subscription;
    stripeCustomerId: string | null;
    fallbackMetadata?: Record<string, string>;
    observedVersion?: string | null;
  }): Promise<ActivatedDropshipDirectSubscription> {
    const sub = input.stripeSubscription;
    const meta = { ...(input.fallbackMetadata ?? {}), ...(sub.metadata ?? {}) };
    const customerId = stripeObjectId(sub.customer);
    if ((customerId && input.stripeCustomerId && customerId !== input.stripeCustomerId)
        || meta.type !== DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE
        || ["member_id", "plan_id", "billing_option_id"].some(field =>
          input.fallbackMetadata?.[field] && sub.metadata?.[field] && input.fallbackMetadata[field] !== sub.metadata[field])) {
      throw new DropshipError("DROPSHIP_SUBSCRIPTION_IDENTITY_MISMATCH",
        "Stripe subscription and checkout identities do not match.", { retryable: false });
    }
    const memberId = String(meta.member_id || "").trim();
    const planId = String(meta.plan_id || "").trim();
    const billingOptionId = String(meta.billing_option_id || "").trim() || null;
    const billingInterval =
      meta.billing_interval === "monthly" ||
      sub.items?.data?.[0]?.price?.recurring?.interval === "month"
        ? "monthly"
        : "yearly";
    const unitAmount =
      sub.items?.data?.[0]?.price?.unit_amount !== undefined &&
      sub.items?.data?.[0]?.price?.unit_amount !== null
        ? readIntegerCents(sub.items.data[0].price.unit_amount, "unit_amount")
        : parseOptionalMetadataCents(meta.effective_price_cents);

    if (!memberId || !planId) {
      throw new DropshipError(
        "DROPSHIP_SUBSCRIPTION_METADATA_MISSING",
        "Stripe subscription is missing required member_id or plan_id metadata.",
      );
    }

    if (sub.status === "incomplete") {
      // Initial subscription invoice has not been paid yet; never grant active entitlement
      // before payment succeeds.
      return {
        memberId,
        cardShellzEmail: String(meta.card_shellz_email || "").trim()
          ? normalizeCardShellzEmail(String(meta.card_shellz_email))
          : "",
        planId,
        billingOptionId,
        memberSubscriptionId: "",
        stripeSubscriptionId: sub.id,
      };
    }

    const now = this.clock.now();
    const legacySub = sub as Stripe.Subscription & {
      current_period_start?: number;
      current_period_end?: number;
    };
    const rawPeriodStart =
      sub.items?.data?.[0]?.current_period_start ?? legacySub.current_period_start;
    const rawPeriodEnd =
      sub.items?.data?.[0]?.current_period_end ?? legacySub.current_period_end;
    const cycleStart = rawPeriodStart ? new Date(rawPeriodStart * 1000) : now;
    const cycleEnd = rawPeriodEnd ? new Date(rawPeriodEnd * 1000) : null;

    const mappedStatus =
      sub.status === "canceled" || sub.status === "incomplete_expired"
        ? "cancelled"
        : sub.cancel_at_period_end || sub.status === "paused"
          ? "pending_cancellation"
          : "active";
    const billingStatus =
      sub.status === "unpaid" || sub.status === "past_due" || sub.status === "paused" ? sub.status : "current";

    // Absolute provider counts are replay-safe. Never increment a counter just
    // because Stripe delivered another copy of a failed invoice notification.
    const latestInvoice = typeof sub.latest_invoice === "object" ? sub.latest_invoice : null;
    const attempts = latestInvoice?.attempt_count;
    const failedBillingCount = billingStatus === "current" ? 0
      : typeof attempts === "number" && Number.isSafeInteger(attempts) && attempts >= 0 ? attempts : undefined;
    const upserted = await this.config.repository.upsertDirectStripeSubscription({
      observedVersion: input.observedVersion,
      failedBillingCount,
      memberId,
      planId,
      billingOptionId,
      billingInterval,
      mappedStatus,
      billingStatus,
      cycleStart,
      cycleEnd,
      cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
      unitAmountCents: unitAmount,
      stripeSubscriptionId: sub.id,
      stripeCustomerId: input.stripeCustomerId,
      now,
    });

    if (!upserted) {
      throw new DropshipError("DROPSHIP_MEMBER_NOT_FOUND", "Member record not found.");
    }

    // Do not report a successful renewal, reactivate a staff-retired row, or
    // run duplicate refunds when the two systems disagree on a known ID.
    if (upserted.outcome === "terminal_state_conflict") {
      throw new DropshipError("DROPSHIP_SUBSCRIPTION_RECONCILIATION_REQUIRED",
        "Your billing and membership records disagree. Contact support before purchasing again.",
        { retryable: true, requiresReview: true });
    }

    if (upserted.outcome === "ignored_cancelled_untracked") {
      // Even if the winning subscription later ended after an earlier attempt stamped and
      // cancelled this duplicate Stripe subscription (and crashed before refunding), still
      // finish refunding any paid invoice marked for duplicate resolution.
      let duplicateResolution: DuplicateStripeSubscriptionResolution | undefined;
      if (meta.duplicate_resolution_required === "true") {
        duplicateResolution = await this.cancelAndRefundDuplicateStripeSubscription(
          sub,
          meta.duplicate_of_member_subscription_id || null,
        );
      }
      return {
        memberId: upserted.memberId,
        cardShellzEmail: normalizeCardShellzEmail(upserted.memberEmail),
        planId,
        billingOptionId,
        memberSubscriptionId: "",
        stripeSubscriptionId: sub.id,
        ...(duplicateResolution
          ? {
              deduplicatedAgainstExistingSubscription: true,
              duplicateResolution,
            }
          : {}),
      };
    }

    if (upserted.outcome === "duplicate_active_subscription") {
      const duplicateResolution = await this.cancelAndRefundDuplicateStripeSubscription(
        sub,
        upserted.winningMemberSubscriptionId,
      );
      await this.syncMemberAccess(upserted.memberId);
      return {
        memberId: upserted.memberId,
        cardShellzEmail: normalizeCardShellzEmail(upserted.memberEmail),
        planId: upserted.winningPlanId,
        billingOptionId,
        memberSubscriptionId: upserted.winningMemberSubscriptionId,
        stripeSubscriptionId: upserted.winningStripeSubscriptionId ?? sub.id,
        deduplicatedAgainstExistingSubscription: true,
        duplicateResolution,
      };
    }

    // Ensure any retired past-term-end Stripe subscriptions are also cancelled on Stripe so
    // they can never retry a delayed past_due invoice.
    for (const retiredStripeId of upserted.retiredStripeSubscriptionIds) {
      await this.cancelStripeSubscriptionIfNotCanceled(retiredStripeId);
    }

    if (mappedStatus === "active" || mappedStatus === "pending_cancellation") {
      await this.syncMemberAccess(upserted.memberId);
    }

    return {
      memberId: upserted.memberId,
      cardShellzEmail: normalizeCardShellzEmail(upserted.memberEmail),
      planId,
      billingOptionId,
      memberSubscriptionId: upserted.memberSubscriptionId,
      stripeSubscriptionId: sub.id,
    };
  }

  private async syncMemberAccess(memberId: string): Promise<void> {
    if (!this.config.onEntitlementChanged) return;
    try {
      await this.config.onEntitlementChanged(memberId);
    } catch (cause) {
      // The membership has committed. Keep the webhook retryable so redelivery
      // re-reads the subscription and repairs access without another checkout.
      const code = "DROPSHIP_SUBSCRIPTION_ACCESS_SYNC_PENDING";
      this.logger.error({
        code,
        message: "Subscription recorded but vendor access could not be synchronized.",
        context: { memberId, retryable: true, causeCode: cause instanceof DropshipError ? cause.code : "UNKNOWN" },
      });
      throw new DropshipError(code,
        "Your subscription is recorded. Sign in again shortly while .ops updates access. Do not purchase again.",
        { retryable: true });
    }
  }

  private async cancelStripeSubscriptionIfNotCanceled(stripeSubscriptionId: string): Promise<void> {
    const stripe = await this.stripeClient.get();
    try {
      await stripe.subscriptions.cancel(stripeSubscriptionId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/No such subscription|already canceled/i.test(msg)) {
        return;
      }
      throw error;
    }
  }

  private async cancelAndRefundDuplicateStripeSubscription(
    duplicateSub: Stripe.Subscription,
    winningMemberSubscriptionId: string | null,
  ): Promise<DuplicateStripeSubscriptionResolution> {
    const stripe = await this.stripeClient.get();

    // Persist duplicate marker on Stripe BEFORE cancelling so even if BOTH the app crashes AND
    // the winning subscription later expires before retry, Stripe retains durable proof that
    // this subscription was a duplicate requiring refund.
    if (
      duplicateSub.status !== "canceled" &&
      duplicateSub.metadata?.duplicate_resolution_required !== "true" &&
      typeof stripe.subscriptions?.update === "function"
    ) {
      await stripe.subscriptions.update(duplicateSub.id, {
        metadata: {
          ...(duplicateSub.metadata ?? {}),
          duplicate_resolution_required: "true",
          ...(winningMemberSubscriptionId
            ? { duplicate_of_member_subscription_id: winningMemberSubscriptionId }
            : {}),
        },
      });
    }

    if (duplicateSub.status !== "canceled") {
      await this.cancelStripeSubscriptionIfNotCanceled(duplicateSub.id);
    }

    const invoicesToInspect: Stripe.Invoice[] = [];
    if (typeof stripe.invoices?.list === "function") {
      const listed = await stripe.invoices.list({
        subscription: duplicateSub.id,
        limit: 10,
      });
      invoicesToInspect.push(...listed.data);
    }

    if (invoicesToInspect.length === 0 && duplicateSub.latest_invoice) {
      const latestInvoice =
        typeof duplicateSub.latest_invoice === "string"
          ? await stripe.invoices.retrieve(duplicateSub.latest_invoice)
          : duplicateSub.latest_invoice;
      invoicesToInspect.push(latestInvoice);
    }

    let sawPaidInvoice = false;
    let sawPendingRefund = false;

    for (const invoice of invoicesToInspect) {
      const amountPaid = readIntegerCents(invoice.amount_paid ?? 0, "amount_paid");
      if (amountPaid <= 0) {
        if (
          invoice.status === "open" &&
          readIntegerCents(invoice.amount_remaining ?? 0, "amount_remaining") > 0 &&
          typeof stripe.invoices?.voidInvoice === "function"
        ) {
          await stripe.invoices.voidInvoice(invoice.id).catch(() => undefined);
        }
        continue;
      }

      sawPaidInvoice = true;
      const invoiceOutcome = await this.refundDuplicatePaidInvoiceExactOnce(
        stripe,
        duplicateSub.id,
        invoice,
        amountPaid,
      );
      if (invoiceOutcome === "refund_pending") {
        sawPendingRefund = true;
      }
    }

    if (!sawPaidInvoice) {
      return "cancelled_unpaid";
    }
    return sawPendingRefund ? "refund_pending" : "refunded";
  }

  private async refundDuplicatePaidInvoiceExactOnce(
    stripe: Stripe,
    duplicateStripeSubscriptionId: string,
    invoice: Stripe.Invoice,
    amountPaidCents: number,
    observedRefund?: Stripe.Refund,
  ): Promise<"refunded" | "refund_pending"> {
    const legacyAndModernInvoice = invoice as Stripe.Invoice & {
      payment_intent?: string | Stripe.PaymentIntent | null;
      charge?: string | Stripe.Charge | null;
    };

    const firstInvoicePayment = invoice.payments?.data?.[0]?.payment;
    let paymentIntentId =
      typeof legacyAndModernInvoice.payment_intent === "string"
        ? legacyAndModernInvoice.payment_intent
        : legacyAndModernInvoice.payment_intent?.id ??
          (typeof firstInvoicePayment?.payment_intent === "string"
            ? firstInvoicePayment.payment_intent
            : firstInvoicePayment?.payment_intent?.id ?? null);

    let chargeId =
      typeof legacyAndModernInvoice.charge === "string"
        ? legacyAndModernInvoice.charge
        : legacyAndModernInvoice.charge?.id ??
          (typeof firstInvoicePayment?.charge === "string"
            ? firstInvoicePayment.charge
            : firstInvoicePayment?.charge?.id ?? null);

    if (!paymentIntentId && !chargeId && typeof stripe.invoicePayments?.list === "function") {
      const paymentsList = await stripe.invoicePayments.list({
        invoice: invoice.id,
        limit: 5,
      });
      const paidEntry =
        paymentsList.data.find((p) => p.status === "paid") ?? paymentsList.data[0];
      if (paidEntry?.payment) {
        paymentIntentId =
          typeof paidEntry.payment.payment_intent === "string"
            ? paidEntry.payment.payment_intent
            : paidEntry.payment.payment_intent?.id ?? null;
        chargeId =
          typeof paidEntry.payment.charge === "string"
            ? paidEntry.payment.charge
            : paidEntry.payment.charge?.id ?? null;
      }
    }

    if (!paymentIntentId && !chargeId) {
      throw new DropshipError(
        "DROPSHIP_DUPLICATE_SUBSCRIPTION_REFUND_TARGET_MISSING",
        `Duplicate Stripe subscription ${duplicateStripeSubscriptionId} has paid invoice ${invoice.id} without a refundable payment_intent or charge.`,
      );
    }

    if (observedRefund) {
      const refundIntentId = stripeObjectId(observedRefund.payment_intent);
      const refundChargeId = stripeObjectId(observedRefund.charge);
      const matchesPayment = paymentIntentId
        ? refundIntentId === paymentIntentId || (!refundIntentId && !!chargeId && refundChargeId === chargeId)
        : !!chargeId && refundChargeId === chargeId;
      if (!matchesPayment || observedRefund.currency !== invoice.currency ||
          !Number.isSafeInteger(observedRefund.amount) || observedRefund.amount <= 0 ||
          observedRefund.amount > amountPaidCents) {
        throw new DropshipError(
          "DROPSHIP_DUPLICATE_SUBSCRIPTION_REFUND_EVIDENCE_MISMATCH",
          "Stripe refund does not match the duplicate invoice payment, currency, or amount.",
          { retryable: false },
        );
      }
    }

    const inspectExistingRefunds = async (): Promise<{
      state: "none" | "refunded" | "refund_pending";
      failedAttemptCount: number;
      remainingToRefundCents: number;
    }> => {
      if (typeof stripe.refunds?.list !== "function") {
        return {
          state: "none",
          failedAttemptCount: 0,
          remainingToRefundCents: amountPaidCents,
        };
      }
      const existing = await stripe.refunds.list(
        paymentIntentId
          ? { payment_intent: paymentIntentId, limit: 20 }
          : { charge: chargeId!, limit: 20 },
      );

      let succeededCents = 0;
      let pendingCents = 0;
      let failedAttemptCount = 0;

      // A truncated ledger cannot prove what remains refundable. Fail closed.
      if (existing.has_more) {
        throw new DropshipError(
          "DROPSHIP_DUPLICATE_SUBSCRIPTION_REFUND_EVIDENCE_MISMATCH",
          "Stripe returned an incomplete refund history for the duplicate invoice payment.",
          { retryable: false },
        );
      }
      const refunds = new Map(existing.data.map(refund => [refund.id, refund]));
      // Stripe's current retrieve result beats a stale event payload or list row.
      if (observedRefund) refunds.set(observedRefund.id, observedRefund);

      for (const r of refunds.values()) {
        const refundCents = readIntegerCents(r.amount ?? 0, "refund_amount");
        if (r.status === "succeeded") {
          succeededCents += refundCents;
        } else if (r.status === "pending" || r.status === "requires_action") {
          pendingCents += refundCents;
        } else if ((r.status === "failed" || r.status === "canceled") &&
          r.metadata?.reason === DUPLICATE_REFUND_REASON &&
          r.metadata?.duplicate_stripe_subscription_id === duplicateStripeSubscriptionId &&
          r.metadata?.invoice_id === invoice.id) {
          failedAttemptCount += 1;
        }
      }

      if (succeededCents >= amountPaidCents) {
        return {
          state: "refunded",
          failedAttemptCount,
          remainingToRefundCents: 0,
        };
      }
      if (pendingCents > 0) {
        return {
          state: "refund_pending",
          failedAttemptCount,
          remainingToRefundCents: 0,
        };
      }
      return {
        state: "none",
        failedAttemptCount,
        remainingToRefundCents: Math.max(0, amountPaidCents - succeededCents - pendingCents),
      };
    };

    const precheck = await inspectExistingRefunds();
    if (precheck.state === "refunded") {
      return "refunded";
    }
    if (precheck.state === "refund_pending") {
      return "refund_pending";
    }

    // Cancellation can be intentional; do not undo it. Stop repeated
    // provider failures in the durable failed-webhook inbox for operator review.
    if (observedRefund?.status === "canceled" ||
        precheck.failedAttemptCount >= MAX_DUPLICATE_REFUND_ATTEMPTS) {
      throw new DropshipError(
        "DROPSHIP_DUPLICATE_SUBSCRIPTION_REFUND_REVIEW_REQUIRED",
        "The duplicate payment remains unresolved after a canceled refund or exhausted retries.",
        { retryable: false },
      );
    }

    let createdRefund: Stripe.Refund;
    try {
      createdRefund = await stripe.refunds.create(
        {
          ...(paymentIntentId ? { payment_intent: paymentIntentId } : { charge: chargeId! }),
          amount: precheck.remainingToRefundCents,
          reason: "duplicate",
          metadata: {
            reason: DUPLICATE_REFUND_REASON,
            duplicate_stripe_subscription_id: duplicateStripeSubscriptionId,
            invoice_id: invoice.id,
          },
        },
        {
          idempotencyKey: `dropship-dup-sub-refund:${duplicateStripeSubscriptionId}:${invoice.id}:attempt-${precheck.failedAttemptCount}`,
        },
      );
    } catch (refundError) {
      const msg = refundError instanceof Error ? refundError.message : String(refundError);
      if (/already been refunded|charge_already_refunded/i.test(msg)) {
        const postcheck = await inspectExistingRefunds();
        if (postcheck.state === "refund_pending") {
          return "refund_pending";
        }
        if (postcheck.state === "refunded") {
          return "refunded";
        }
      }
      throw refundError;
    }

    let observedStatus = createdRefund.status;
    if (observedStatus === "pending" && typeof stripe.refunds?.retrieve === "function") {
      const refreshed = await stripe.refunds.retrieve(createdRefund.id).catch(() => null);
      if (refreshed?.status) {
        observedStatus = refreshed.status;
      }
    }

    if (observedStatus === "succeeded") {
      return "refunded";
    }

    if (observedStatus === "pending" || observedStatus === "requires_action") {
      return "refund_pending";
    }

    throw new DropshipError(
      "DROPSHIP_DUPLICATE_SUBSCRIPTION_REFUND_FAILED",
      `Stripe refund ${createdRefund.id} for duplicate subscription ${duplicateStripeSubscriptionId} did not succeed (status '${observedStatus ?? "unknown"}').`,
    );
  }

  private async reconcileDuplicateRefundEvent(eventRefund: Stripe.Refund): Promise<{
    handled: boolean;
    action: string;
  }> {
    // Other products share this endpoint. Do not fetch or change their refunds.
    if (eventRefund.metadata?.reason !== DUPLICATE_REFUND_REASON) {
      return { handled: false, action: "ignored" };
    }
    const stripe = await this.stripeClient.get();
    const refund = await stripe.refunds.retrieve(eventRefund.id);
    const invoiceId = refund.metadata?.invoice_id;
    const subscriptionId = refund.metadata?.duplicate_stripe_subscription_id;
    if (refund.id !== eventRefund.id || refund.metadata?.reason !== DUPLICATE_REFUND_REASON ||
        !invoiceId || !subscriptionId || invoiceId !== eventRefund.metadata.invoice_id ||
        subscriptionId !== eventRefund.metadata.duplicate_stripe_subscription_id) {
      throw new DropshipError(
        "DROPSHIP_DUPLICATE_SUBSCRIPTION_REFUND_EVIDENCE_MISMATCH",
        "Stripe refund identity changed or is missing duplicate payment metadata.",
        { retryable: false },
      );
    }

    if (!["succeeded", "pending", "requires_action", "failed", "canceled"].includes(refund.status ?? "")) {
      throw new DropshipError(
        "DROPSHIP_DUPLICATE_SUBSCRIPTION_REFUND_EVIDENCE_MISMATCH",
        "Stripe returned an unknown status for the duplicate refund.",
        { retryable: false },
      );
    }

    const [invoice, subscription] = await Promise.all([
      stripe.invoices.retrieve(invoiceId),
      stripe.subscriptions.retrieve(subscriptionId),
    ]);
    if (invoice.id !== invoiceId || stripeInvoiceSubscriptionId(invoice) !== subscriptionId ||
        subscription.id !== subscriptionId || subscription.status !== "canceled" ||
        subscription.metadata?.type !== DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE ||
        subscription.metadata?.duplicate_resolution_required !== "true") {
      throw new DropshipError(
        "DROPSHIP_DUPLICATE_SUBSCRIPTION_REFUND_EVIDENCE_MISMATCH",
        "Stripe invoice and canceled duplicate subscription could not be linked.",
        { retryable: false },
      );
    }

    // No entitlement write, cancellation, or browser session is involved.
    const resolution = await this.refundDuplicatePaidInvoiceExactOnce(
      stripe, subscriptionId, invoice, readIntegerCents(invoice.amount_paid ?? 0, "amount_paid"), refund,
    );
    return { handled: true, action: webhookActionForDuplicateResolution(resolution) };
  }

  private async readCurrentSubscription(subscriptionId: string) {
    const observedVersion = await this.config.repository.readDirectStripeSubscriptionVersion(subscriptionId);
    const stripe = await this.stripeClient.get();
    const subscription = await stripe.subscriptions.retrieve(subscriptionId, { expand: ["latest_invoice"] });
    if (subscription.id !== subscriptionId) {
      throw new DropshipError("DROPSHIP_SUBSCRIPTION_ID_MISMATCH",
        "Stripe returned a different subscription.", { retryable: false });
    }
    return { subscription, observedVersion };
  }

  async handleVerifiedStripeWebhook(input: {
    rawBody: Buffer;
    signature: string;
  }): Promise<{ handled: boolean; action: string }> {
    const event = await this.stripeClient.parseWebhook(input);
    if (isDuplicateSubscriptionRefundEvent(event)) {
      return this.reconcileDuplicateRefundEvent(event.data.object);
    }

    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      if (
        session.mode !== "subscription" ||
        session.metadata?.type !== DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE ||
        !session.subscription
      ) {
        return { handled: false, action: "ignored" };
      }
      const subscriptionId = stripeObjectId(session.subscription);
      if (!subscriptionId) return { handled: false, action: "ignored" };
      const { subscription: sub, observedVersion } = await this.readCurrentSubscription(subscriptionId);
      const result = await this.activateOrSyncStripeSubscription({
        stripeSubscription: sub, observedVersion,
        stripeCustomerId: stripeObjectId(session.customer),
        fallbackMetadata: session.metadata ?? {},
      });
      return {
        handled: true,
        action: result.deduplicatedAgainstExistingSubscription
          ? webhookActionForDuplicateResolution(result.duplicateResolution)
          : "dropship_subscription_activated",
      };
    }

    if (
      event.type === "customer.subscription.updated" ||
      event.type === "customer.subscription.deleted"
    ) {
      const delivered = event.data.object as Stripe.Subscription;
      if (delivered.metadata?.type !== DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE) {
        return { handled: false, action: "ignored" };
      }
      const { subscription: sub, observedVersion } = await this.readCurrentSubscription(delivered.id);
      if (sub.metadata?.type !== DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE
          || (event.type === "customer.subscription.deleted" && sub.status !== "canceled")) {
        throw new DropshipError("DROPSHIP_SUBSCRIPTION_STATE_CONFLICT",
          "Stripe subscription no longer matches the notification.", { retryable: true });
      }
      const result = await this.activateOrSyncStripeSubscription({
        stripeSubscription: sub, observedVersion, stripeCustomerId: stripeObjectId(sub.customer),
      });
      return {
        handled: true,
        action: result.deduplicatedAgainstExistingSubscription
          ? webhookActionForDuplicateResolution(result.duplicateResolution)
          : sub.status === "canceled" ? "dropship_subscription_cancelled" : "dropship_subscription_updated",
      };
    }

    if (event.type === "invoice.payment_succeeded" || event.type === "invoice.payment_failed") {
      const invoice = event.data.object as Stripe.Invoice;
      const subId = stripeInvoiceSubscriptionId(invoice);
      if (!subId) return { handled: false, action: "ignored" };
      const { subscription: sub, observedVersion } = await this.readCurrentSubscription(subId);
      if (sub.metadata?.type !== DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE) {
        return { handled: false, action: "ignored" };
      }
      // A prior invoice may arrive after renewal. The current subscription
      // and its latest invoice are authoritative, not the notification type.
      const result = await this.activateOrSyncStripeSubscription({
        stripeSubscription: sub, observedVersion, stripeCustomerId: stripeObjectId(sub.customer),
      });
      if (result.deduplicatedAgainstExistingSubscription) {
        return { handled: true, action: webhookActionForDuplicateResolution(result.duplicateResolution) };
      }
      const latest = typeof sub.latest_invoice === "object" ? sub.latest_invoice : null;
      const action = latest?.id !== invoice.id ? "dropship_subscription_reconciled"
        : latest?.status === "paid" ? "dropship_subscription_renewed"
        : ["unpaid", "past_due"].includes(sub.status) ? "dropship_subscription_payment_failed"
        : "dropship_subscription_reconciled";
      return { handled: true, action };
    }

    return { handled: false, action: "ignored" };
  }
}
