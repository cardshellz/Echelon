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
const MIN_REUSABLE_SESSION_TTL_MS = 5 * 60 * 1000;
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
  deduplicatedAgainstExistingSubscription?: boolean;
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

    let detectedLiveStripeSubToSync: Stripe.Subscription | null = null;
    let detectedStripeCustomerId: string | null = null;

    try {
      return await this.config.repository.withLockedMemberCheckout(
        {
          normalizedEmail: email,
          billingOptionId: input.billingOptionId,
          now,
        },
        async (state) => {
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

          // Guard 1: Check Stripe directly for an already-live subscription whose webhook has
          // not landed yet.
          if (typeof stripe.subscriptions?.list === "function") {
            const existingSubs = await stripe.subscriptions.list({
              customer: stripeCustomerId,
              status: "all",
              limit: 10,
            });
            const liveSub = existingSubs.data.find(
              (s) =>
                s.metadata?.type === DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE &&
                s.metadata?.plan_id === selectedOption.planId &&
                ["active", "trialing", "past_due"].includes(s.status),
            );
            if (liveSub) {
              detectedLiveStripeSubToSync = liveSub;
              detectedStripeCustomerId = stripeCustomerId;
              throw new DropshipError(
                "DROPSHIP_SUBSCRIPTION_ALREADY_ACTIVE",
                "This account already holds an active .ops subscription. Sign in to continue.",
              );
            }
          }

          // Guard 2: Inspect all open Checkout Sessions on this customer.
          // - Reuse an existing open session if it matches the exact billingOptionId & price
          //   (handles lost checkout response / network retry with zero duplicate sessions).
          // - Expire all other open .ops Checkout Sessions (handles simultaneous or subsequent
          //   Monthly <-> Annual switches so only ONE session can ever remain payable).
          if (typeof stripe.checkout?.sessions?.list === "function") {
            const openSessions = await stripe.checkout.sessions.list({
              customer: stripeCustomerId,
              status: "open",
              limit: 10,
            });
            const openOpsSessions = openSessions.data.filter(
              (s) =>
                s.mode === "subscription" &&
                s.metadata?.type === DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE,
            );

            const reusableSession = openOpsSessions.find((s) => {
              const sameOption = s.metadata?.billing_option_id === selectedOption.billingOptionId;
              const samePrice =
                s.metadata?.effective_price_cents === String(selectedOption.effectivePriceCents);
              const hasValidTtl =
                !s.expires_at || s.expires_at * 1000 > now.getTime() + MIN_REUSABLE_SESSION_TTL_MS;
              return sameOption && samePrice && Boolean(s.url) && hasValidTtl;
            });

            for (const other of openOpsSessions) {
              if (reusableSession && other.id === reusableSession.id) {
                continue;
              }
              await this.expireOpenCheckoutSessionOrThrowIfPaid(stripe, other.id);
            }

            if (reusableSession?.url) {
              return {
                checkoutUrl: reusableSession.url,
                sessionId: reusableSession.id,
              };
            }
          }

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
        },
      );
    } catch (error) {
      if (detectedLiveStripeSubToSync) {
        await this.activateOrSyncStripeSubscription({
          stripeSubscription: detectedLiveStripeSubToSync,
          stripeCustomerId: detectedStripeCustomerId,
        }).catch(() => undefined);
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
      now,
    });

    if (!upserted) {
      throw new DropshipError("DROPSHIP_MEMBER_NOT_FOUND", "Member record not found.");
    }

    if (upserted.outcome === "ignored_cancelled_untracked") {
      return {
        memberId: upserted.memberId,
        cardShellzEmail: normalizeCardShellzEmail(upserted.memberEmail),
        planId,
        billingOptionId,
        memberSubscriptionId: "",
        stripeSubscriptionId: sub.id,
      };
    }

    if (upserted.outcome === "duplicate_active_subscription") {
      // Another active subscription (e.g. a Shopify purchase completed while Stripe Checkout
      // was open, or a winning concurrent Stripe subscription) already owns this entitlement.
      // Cancel this duplicate Stripe subscription AND refund its paid initial invoice before
      // returning, so the customer has exactly ONE paid invoice, ONE recurring contract, and
      // ONE active membership.
      await this.cancelAndRefundDuplicateStripeSubscription(sub);
      if (this.config.onEntitlementChanged) {
        await this.config.onEntitlementChanged(upserted.memberId).catch(() => undefined);
      }
      return {
        memberId: upserted.memberId,
        cardShellzEmail: normalizeCardShellzEmail(upserted.memberEmail),
        planId: upserted.winningPlanId,
        billingOptionId,
        memberSubscriptionId: upserted.winningMemberSubscriptionId,
        stripeSubscriptionId: upserted.winningStripeSubscriptionId ?? sub.id,
        deduplicatedAgainstExistingSubscription: true,
      };
    }

    // Ensure any retired past-term-end Stripe subscriptions are also cancelled on Stripe so
    // they can never retry a delayed past_due invoice.
    for (const retiredStripeId of upserted.retiredStripeSubscriptionIds) {
      await this.cancelStripeSubscriptionIfNotCanceled(retiredStripeId);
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

  private async cancelStripeSubscriptionIfNotCanceled(stripeSubscriptionId: string): Promise<void> {
    const stripe = this.getStripe();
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
  ): Promise<void> {
    const stripe = this.getStripe();

    if (duplicateSub.status !== "canceled") {
      await this.cancelStripeSubscriptionIfNotCanceled(duplicateSub.id);
    }

    const latestInvoiceRef = duplicateSub.latest_invoice;
    if (!latestInvoiceRef) {
      return;
    }

    const invoice =
      typeof latestInvoiceRef === "string"
        ? await stripe.invoices.retrieve(latestInvoiceRef)
        : latestInvoiceRef;

    const amountPaid = readIntegerCents(invoice.amount_paid ?? 0, "amount_paid");
    if (amountPaid <= 0) {
      return;
    }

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
        `Duplicate Stripe subscription ${duplicateSub.id} has paid invoice ${invoice.id} without a refundable payment_intent or charge.`,
      );
    }

    try {
      await stripe.refunds.create(
        {
          ...(paymentIntentId ? { payment_intent: paymentIntentId } : { charge: chargeId! }),
          reason: "duplicate",
          metadata: {
            reason: "duplicate_dropship_subscription",
            duplicate_stripe_subscription_id: duplicateSub.id,
            invoice_id: invoice.id,
          },
        },
        {
          idempotencyKey: `dropship-dup-sub-refund:${duplicateSub.id}:${invoice.id}`,
        },
      );
    } catch (refundError) {
      const msg = refundError instanceof Error ? refundError.message : String(refundError);
      if (/already been refunded|charge_already_refunded/i.test(msg)) {
        return;
      }
      throw refundError;
    }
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
      const result = await this.activateOrSyncStripeSubscription({
        stripeSubscription: sub,
        stripeCustomerId:
          typeof session.customer === "string" ? session.customer : session.customer?.id ?? null,
        fallbackMetadata: session.metadata ?? {},
      });
      return {
        handled: true,
        action: result.deduplicatedAgainstExistingSubscription
          ? "dropship_subscription_duplicate_refunded"
          : "dropship_subscription_activated",
      };
    }

    if (
      event.type === "customer.subscription.updated" ||
      event.type === "customer.subscription.deleted"
    ) {
      const sub = event.data.object as Stripe.Subscription;
      if (sub.metadata?.type !== DROPSHIP_PLAN_SUBSCRIPTION_METADATA_TYPE) {
        return { handled: false, action: "ignored" };
      }
      const result = await this.activateOrSyncStripeSubscription({
        stripeSubscription: sub,
        stripeCustomerId: typeof sub.customer === "string" ? sub.customer : sub.customer?.id ?? null,
      });
      if (result.deduplicatedAgainstExistingSubscription) {
        return {
          handled: true,
          action: "dropship_subscription_duplicate_refunded",
        };
      }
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

      const result = await this.activateOrSyncStripeSubscription({
        stripeSubscription: sub,
        stripeCustomerId: typeof sub.customer === "string" ? sub.customer : sub.customer?.id ?? null,
      });
      if (result.deduplicatedAgainstExistingSubscription) {
        return {
          handled: true,
          action: "dropship_subscription_duplicate_refunded",
        };
      }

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
