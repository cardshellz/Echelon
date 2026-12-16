import Stripe from "stripe";
import { readIntegerCents } from "../../../../shared/money-read";
import {
  computeWholesaleSheetPriceCents,
  type DirectPlanSubscriptionRepository,
  type RawDropshipBillingOptionRow,
} from "../../subscriptions/direct-plan-subscription.api";
import { normalizeCardShellzEmail, resolveDropshipPlanAccess } from "../domain/auth";
import { DropshipError } from "../domain/errors";
import type { DropshipClock } from "./dropship-ports";

const STRIPE_API_VERSION = "2024-12-18.acacia";
export const DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE = "dropship_plan_subscription";

export { computeWholesaleSheetPriceCents };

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
}

function isDropshipOptionEntitled(row: RawDropshipBillingOptionRow): boolean {
  const decision = resolveDropshipPlanAccess({
    canonicalChannelEnabled: row.canonical_channel_enabled,
    legacyIncludesDropship: row.includes_dropship === true,
    legacyGateConfigured: row.legacy_gate_configured,
  });
  return decision.includesDropship || row.exclusivity_group === "dropship";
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

export class DropshipDirectSubscriptionService {
  private stripeClient: Stripe | null = null;
  private readonly clock: DropshipClock;

  constructor(
    private readonly config: {
      repository: DirectPlanSubscriptionRepository;
      stripeClient?: Stripe;
      secretKey?: string;
      webhookSecret?: string;
      clock?: DropshipClock;
      onEntitlementChanged?: (memberId: string) => Promise<void>;
    },
  ) {
    this.clock = config.clock ?? { now: () => new Date() };
  }

  private getStripe(): Stripe {
    if (this.stripeClient) return this.stripeClient;
    if (this.config.stripeClient) {
      this.stripeClient = this.config.stripeClient;
      return this.stripeClient;
    }
    const secretKey = this.config.secretKey ?? process.env.STRIPE_SECRET_KEY;
    if (!secretKey) {
      throw new DropshipError(
        "DROPSHIP_STRIPE_SECRET_NOT_CONFIGURED",
        "Stripe subscription billing is not configured.",
        { env: "STRIPE_SECRET_KEY" },
      );
    }
    this.stripeClient = new Stripe(secretKey, {
      apiVersion: STRIPE_API_VERSION as Stripe.LatestApiVersion,
      typescript: true,
      timeout: 15_000,
    });
    return this.stripeClient;
  }

  private getWebhookSecret(): string {
    const dedicated =
      this.config.webhookSecret
      ?? process.env.DROPSHIP_STRIPE_WEBHOOK_SECRET
      ?? process.env.STRIPE_DROPSHIP_WEBHOOK_SECRET;
    const secret =
      dedicated ?? (process.env.NODE_ENV === "production" ? undefined : process.env.STRIPE_WEBHOOK_SECRET);
    if (!secret) {
      throw new DropshipError(
        "DROPSHIP_STRIPE_WEBHOOK_SECRET_NOT_CONFIGURED",
        "Stripe webhook secret is not configured.",
      );
    }
    return secret;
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
    const stripe = this.getStripe();
    const now = this.clock.now();

    const prep = await this.config.repository.prepareMemberForDirectCheckout({
      normalizedEmail: email,
      billingOptionId: input.billingOptionId,
      now,
    });

    if (prep.status === "already_active") {
      throw new DropshipError(
        "DROPSHIP_SUBSCRIPTION_ALREADY_ACTIVE",
        "This account already holds an active .ops subscription. Sign in to continue.",
      );
    }
    if (prep.status === "option_not_found" || !isDropshipOptionEntitled(prep.prepared.option)) {
      throw new DropshipError(
        "DROPSHIP_SUBSCRIPTION_OPTION_NOT_FOUND",
        "Selected .ops billing option is not currently available for purchase.",
      );
    }

    const { memberId, existingStripeCustomerId, option: rawMatched, discountContext } = prep.prepared;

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
        rawMatched.display_name || (rawMatched.billing_interval === "monthly" ? "Monthly" : "Annual"),
      billingInterval: rawMatched.billing_interval === "monthly" ? "monthly" : "yearly",
      currency: (rawMatched.currency || "USD").toUpperCase(),
      retailPriceCents: rawMatched.price_cents,
      effectivePriceCents,
      discountSourcePlanName:
        effectivePriceCents < rawMatched.price_cents ? discountContext.activeStorefrontPlanName : null,
      isDefault: rawMatched.is_default === true,
    };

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

    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      ...(existingStripeCustomerId
        ? { customer: existingStripeCustomerId }
        : { customer_email: email }),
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
    });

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
  }

  async confirmCheckoutSession(input: {
    sessionId: string;
    expectedEmail: string;
  }): Promise<ActivatedDropshipDirectSubscription> {
    const stripe = this.getStripe();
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
      session.metadata?.card_shellz_email || session.customer_details?.email || session.customer_email || "",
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

    const subscription =
      typeof session.subscription === "string"
        ? await stripe.subscriptions.retrieve(session.subscription)
        : session.subscription;

    if (!subscription || !["active", "trialing"].includes(subscription.status)) {
      throw new DropshipError(
        "DROPSHIP_SUBSCRIPTION_NOT_ACTIVE",
        "Stripe subscription is not active yet.",
      );
    }

    return await this.activateOrSyncStripeSubscription({
      stripeSubscription: subscription,
      stripeCustomerId:
        typeof session.customer === "string" ? session.customer : session.customer?.id ?? null,
      fallbackMetadata: session.metadata ?? {},
    });
  }

  private async activateOrSyncStripeSubscription(input: {
    stripeSubscription: Stripe.Subscription;
    stripeCustomerId: string | null;
    fallbackMetadata?: Record<string, string>;
  }): Promise<ActivatedDropshipDirectSubscription> {
    const sub = input.stripeSubscription;
    const meta = { ...(input.fallbackMetadata ?? {}), ...(sub.metadata ?? {}) };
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

    const legacySub = sub as Stripe.Subscription & {
      current_period_start?: number;
      current_period_end?: number;
    };
    const rawPeriodStart =
      sub.items?.data?.[0]?.current_period_start ?? legacySub.current_period_start;
    const rawPeriodEnd =
      sub.items?.data?.[0]?.current_period_end ?? legacySub.current_period_end;
    const cycleStart = rawPeriodStart ? new Date(rawPeriodStart * 1000) : this.clock.now();
    const cycleEnd = rawPeriodEnd ? new Date(rawPeriodEnd * 1000) : null;

    const mappedStatus =
      sub.status === "canceled" || sub.status === "incomplete_expired"
        ? "cancelled"
        : sub.cancel_at_period_end
          ? "pending_cancellation"
          : "active";
    const billingStatus =
      sub.status === "past_due" || sub.status === "unpaid" ? "past_due" : "current";

    const upserted = await this.config.repository.upsertDirectStripeSubscription({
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
    });

    if (!upserted) {
      throw new DropshipError("DROPSHIP_MEMBER_NOT_FOUND", "Member record not found.");
    }

    if (
      (mappedStatus === "active" || mappedStatus === "pending_cancellation") &&
      this.config.onEntitlementChanged
    ) {
      await this.config.onEntitlementChanged(upserted.memberId).catch(() => undefined);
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

  async handleVerifiedStripeWebhook(input: {
    rawBody: Buffer;
    signature: string;
  }): Promise<{ handled: boolean; action: string }> {
    const stripe = this.getStripe();
    const event = stripe.webhooks.constructEvent(
      input.rawBody,
      input.signature,
      this.getWebhookSecret(),
    );

    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      if (
        session.mode !== "subscription" ||
        session.metadata?.type !== DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE ||
        !session.subscription
      ) {
        return { handled: false, action: "ignored" };
      }
      const sub =
        typeof session.subscription === "string"
          ? await stripe.subscriptions.retrieve(session.subscription)
          : session.subscription;
      await this.activateOrSyncStripeSubscription({
        stripeSubscription: sub,
        stripeCustomerId:
          typeof session.customer === "string" ? session.customer : session.customer?.id ?? null,
        fallbackMetadata: session.metadata ?? {},
      });
      return { handled: true, action: "dropship_subscription_activated" };
    }

    if (
      event.type === "customer.subscription.updated" ||
      event.type === "customer.subscription.deleted"
    ) {
      const sub = event.data.object as Stripe.Subscription;
      if (sub.metadata?.type !== DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE) {
        return { handled: false, action: "ignored" };
      }
      await this.activateOrSyncStripeSubscription({
        stripeSubscription: sub,
        stripeCustomerId: typeof sub.customer === "string" ? sub.customer : sub.customer?.id ?? null,
      });
      return {
        handled: true,
        action:
          event.type === "customer.subscription.deleted"
            ? "dropship_subscription_cancelled"
            : "dropship_subscription_updated",
      };
    }

    if (event.type === "invoice.payment_succeeded" || event.type === "invoice.payment_failed") {
      const invoice = event.data.object as Stripe.Invoice & {
        subscription?: string | Stripe.Subscription | null;
      };
      const rawSubscriptionRef =
        invoice.parent?.subscription_details?.subscription ?? invoice.subscription ?? null;
      const subId =
        typeof rawSubscriptionRef === "string"
          ? rawSubscriptionRef
          : rawSubscriptionRef?.id ?? null;
      if (!subId) return { handled: false, action: "ignored" };

      const sub = await stripe.subscriptions.retrieve(subId);
      if (sub.metadata?.type !== DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE) {
        return { handled: false, action: "ignored" };
      }

      await this.activateOrSyncStripeSubscription({
        stripeSubscription: sub,
        stripeCustomerId: typeof sub.customer === "string" ? sub.customer : sub.customer?.id ?? null,
      });

      const succeeded = event.type === "invoice.payment_succeeded";
      await this.config.repository.recordDirectStripeInvoiceOutcome({
        stripeSubscriptionId: sub.id,
        succeeded,
      });

      return {
        handled: true,
        action: succeeded
          ? "dropship_subscription_renewed"
          : "dropship_subscription_payment_failed",
      };
    }

    return { handled: false, action: "ignored" };
  }
}
