import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";
import { DropshipDirectSubscriptionService } from "../../application/dropship-direct-subscription-service";
import { StripeDropshipFundingProvider } from "../../infrastructure/dropship-stripe-funding.provider";
import type { DirectPlanSubscriptionRepository } from "../../../subscriptions/direct-plan-subscription.api";

const sdk = vi.hoisted(() => ({
  constructed: vi.fn(),
  account: vi.fn(),
  method: vi.fn(),
  setup: vi.fn(),
  refund: vi.fn(),
  confirm: vi.fn(),
  reload: vi.fn(),
  readVersion: vi.fn(),
}));

// Keep Stripe's actual signature verifier. No SDK transport is exposed to either service.
vi.mock("stripe", async (importOriginal) => {
  const { default: Original } = await importOriginal<typeof import("stripe")>();
  const signer = new Original("sk_test_local_fixture");
  return {
    default: class LocalStripe {
      static webhooks = signer.webhooks;
      webhooks = signer.webhooks;
      accounts = { retrieve: sdk.account };
      paymentMethods = { retrieve: sdk.method };
      setupIntents = { retrieve: sdk.setup };
      refunds = { create: sdk.refund };
      checkout = { sessions: { retrieve: sdk.confirm } };
      paymentIntents = { create: sdk.reload };
      constructor(key: string) { sdk.constructed(key); }
    },
  };
});

const expectedAccount = "acct_StageZero";
const secret = "whsec_StageZero";
const blocked = { code: "DROPSHIP_STRIPE_SANDBOX_INVALID" };
const refund = {
  vendorId: 1, paymentIntentId: "pi_fixture", amountCents: 50, reason: "closure", idempotencyKey: "fixture",
};
const checkout = { sessionId: "cs_fixture", expectedEmail: "fixture@example.invalid" };

function services(stripeClient?: Stripe) {
  const repository = { readDirectStripeSubscriptionVersion: sdk.readVersion } as unknown as DirectPlanSubscriptionRepository;
  return {
    wallet: new StripeDropshipFundingProvider({ stripeClient }),
    subscriptions: new DropshipDirectSubscriptionService({ repository, stripeClient }),
  };
}

function signedEvent(fields: Record<string, unknown>, signingSecret = secret) {
  const payload = JSON.stringify({
    id: "evt_fixture", type: "customer.subscription.updated",
    data: { object: { id: "sub_fixture", metadata: { type: "dropship_plan_subscription" } } },
    ...fields,
  });
  return {
    rawBody: Buffer.from(payload),
    signature: Stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret }),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", "true");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_StageZero");
  vi.stubEnv("DROPSHIP_STRIPE_SANDBOX_ACCOUNT_ID", expectedAccount);
  vi.stubEnv("DROPSHIP_STRIPE_WEBHOOK_SECRET", secret);
  vi.stubEnv("STRIPE_DROPSHIP_WEBHOOK_SECRET", undefined);
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_Shared");
  sdk.account.mockResolvedValue({ id: expectedAccount });
  sdk.refund.mockResolvedValue({ id: "re_fixture", amount: 50, status: "succeeded" });
  sdk.confirm.mockResolvedValue({ mode: "payment" });
});
afterEach(() => vi.unstubAllEnvs());

describe("Dropship Stripe sandbox", () => {
  it.each([
    ["STRIPE_SECRET_KEY", undefined],
    ["STRIPE_SECRET_KEY", "sk_live_fixture"],
    ["STRIPE_SECRET_KEY", "rk_live_fixture"],
    ["STRIPE_SECRET_KEY", "sk_test_"],
    ["STRIPE_SECRET_KEY", "sk_test_fixture "],
    ["STRIPE_SECRET_KEY", "pk_test_fixture"],
    ["DROPSHIP_STRIPE_SANDBOX_ACCOUNT_ID", undefined],
    ["DROPSHIP_STRIPE_SANDBOX_ACCOUNT_ID", " acct_other"],
    ["DROPSHIP_STRIPE_WEBHOOK_SECRET", undefined],
    ["DROPSHIP_STRIPE_WEBHOOK_SECRET", "malformed"],
  ])("refuses invalid %s (%s) before constructing either client", async (name, value) => {
    vi.stubEnv(name, value);
    const { wallet, subscriptions } = services();
    await expect(wallet.refundWalletPaymentIntent(refund)).rejects.toMatchObject(blocked);
    await expect(subscriptions.confirmCheckoutSession(checkout)).rejects.toMatchObject(blocked);
    expect(sdk.constructed).not.toHaveBeenCalled();
    expect(sdk.account).not.toHaveBeenCalled();
  });

  it("rejects an injected client even with valid environment settings", async () => {
    const { wallet, subscriptions } = services(new Stripe("sk_live_fixture"));
    await expect(wallet.refundWalletPaymentIntent(refund)).rejects.toMatchObject(blocked);
    await expect(subscriptions.confirmCheckoutSession(checkout)).rejects.toMatchObject(blocked);
    expect(sdk.account).not.toHaveBeenCalled();
    expect(sdk.refund).not.toHaveBeenCalled();
    expect(sdk.confirm).not.toHaveBeenCalled();
  });

  it("blocks scheduled reload, staff refund and subscription reads on a mismatched account", async () => {
    sdk.account.mockResolvedValue({ id: "acct_Other" });
    const { wallet, subscriptions } = services();
    await expect(wallet.createStripeAutoReloadPaymentIntent({
      vendorId: 1, fundingMethodId: 2, rail: "stripe_card", amountCents: 50, currency: "usd", cardFee: null,
      providerCustomerId: "cus_fixture", providerPaymentMethodId: "pm_fixture", reason: "minimum_balance",
      intakeId: null, requiredBalanceCents: null, idempotencyKey: "fixture", now: new Date(0),
    })).rejects.toMatchObject(blocked);
    await expect(wallet.refundWalletPaymentIntent(refund)).rejects.toMatchObject(blocked);
    await expect(subscriptions.confirmCheckoutSession(checkout)).rejects.toMatchObject(blocked);
    expect(sdk.reload).not.toHaveBeenCalled();
    expect(sdk.refund).not.toHaveBeenCalled();
    expect(sdk.confirm).not.toHaveBeenCalled();
  });

  it("shares an in-flight lookup, retries failures, and invalidates a verified client on key or account changes", async () => {
    const { wallet } = services();
    sdk.account.mockRejectedValueOnce(new Error("sensitive provider detail"));
    const failure = { code: "DROPSHIP_STRIPE_SANDBOX_UNVERIFIED", context: { retryable: true } };
    await Promise.all([1, 2].map(() => expect(wallet.refundWalletPaymentIntent(refund)).rejects.toMatchObject(failure)));
    expect(sdk.account).toHaveBeenCalledTimes(1);
    expect(sdk.refund).not.toHaveBeenCalled();
    await wallet.refundWalletPaymentIntent(refund);
    await wallet.refundWalletPaymentIntent(refund);
    expect(sdk.account).toHaveBeenCalledTimes(2);
    vi.stubEnv("STRIPE_SECRET_KEY", "rk_test_Changed");
    await wallet.refundWalletPaymentIntent(refund);
    expect(sdk.account).toHaveBeenCalledTimes(3);
    vi.stubEnv("DROPSHIP_STRIPE_SANDBOX_ACCOUNT_ID", "acct_Changed");
    await expect(wallet.refundWalletPaymentIntent(refund)).rejects.toMatchObject(blocked);
    expect(sdk.account).toHaveBeenCalledTimes(4);
    expect(sdk.refund).toHaveBeenCalledTimes(3);
  });

  it.each([
    {}, { livemode: true }, { livemode: "false" }, { livemode: false, account: "acct_Other" },
    { livemode: false, data: { object: { livemode: true } } },
    { livemode: false, data: { object: { livemode: "false" } } },
    { livemode: false, data: { object: null } },
    { livemode: false, data: { object: [] } },
  ])(
    "rejects a signed invalid event before lookup, inbox handoff or subscription reconciliation %j", async fields => {
      const { wallet, subscriptions } = services();
      const event = signedEvent(fields);
      await expect(wallet.parseWebhookEvent(event)).rejects.toMatchObject(blocked);
      await expect(subscriptions.handleVerifiedStripeWebhook(event)).rejects.toMatchObject(blocked);
      expect(sdk.account).not.toHaveBeenCalled();
      expect(sdk.readVersion).not.toHaveBeenCalled();
    },
  );

  const method = { id: "pm_fixture", type: "card", livemode: false, customer: "cus_fixture" };
  const setup = {
    id: "seti_fixture", livemode: false, customer: "cus_fixture", payment_method: method.id,
    metadata: { type: "dropship_funding_setup", dropship_vendor_id: "1" },
  };
  const payment = {
    id: "pi_fixture", livemode: false, customer: "cus_fixture", payment_method: method.id,
    metadata: { type: "dropship_wallet_funding", dropship_vendor_id: "1" },
    amount: 1000, amount_received: 1000, currency: "usd", status: "succeeded",
  };

  it.each([
    { id: "pm_other" }, { livemode: true }, { livemode: undefined },
    { customer: "cus_other" }, { customer: null },
  ])("blocks mismatched payment methods before handing setup or credit to the inbox %j", async change => {
    sdk.method.mockResolvedValue({ ...method, ...change });
    const { wallet } = services();
    const events = [
      ["setup_intent.succeeded", setup],
      ["payment_intent.succeeded", payment],
      ["payment_intent.processing", { ...payment, status: "processing", amount_received: 0 }],
    ] as const;
    for (const [type, object] of events) {
      const event = signedEvent({ type, livemode: false, data: { object } });
      await expect(wallet.parseWebhookEvent(event)).rejects.toMatchObject(blocked);
    }
    expect(sdk.method).toHaveBeenCalledTimes(events.length);
  });

  it.each([
    { id: "seti_other" }, { livemode: true }, { customer: "cus_other" },
    { metadata: { ...setup.metadata, dropship_vendor_id: "2" } },
    { metadata: { ...setup.metadata, vendor_id: "2" } },
    { metadata: { ...setup.metadata, type: "other" } },
    { metadata: { ...setup.metadata, member_id: "other" } },
    { metadata: {} },
  ])(
    "checks the retrieved setup intent against the signed checkout before method lookup %j", async change => {
      sdk.setup.mockResolvedValue({ ...setup, ...change });
      const session = {
        id: "cs_fixture", mode: "setup", customer: setup.customer, setup_intent: setup.id, metadata: setup.metadata,
      };
      const event = signedEvent({ type: "checkout.session.completed", livemode: false, data: { object: session } });
      await expect(services().wallet.parseWebhookEvent(event)).rejects.toMatchObject(blocked);
      expect(sdk.method).not.toHaveBeenCalled();
    },
  );

  it("requires one unambiguous vendor for direct setup and wallet funding", async () => {
    const { wallet } = services();
    for (const [type, resource] of [["setup_intent.succeeded", setup], ["payment_intent.succeeded", payment]] as const) {
      const object = { ...resource, metadata: { ...resource.metadata, vendor_id: "2" } };
      await expect(wallet.parseWebhookEvent(signedEvent({ type, livemode: false, data: { object } })))
        .rejects.toMatchObject(blocked);
    }
    expect(sdk.method).not.toHaveBeenCalled();
  });

  it("accepts the same test vendor and member on both checkout and setup", async () => {
    const metadata = { ...setup.metadata, member_id: "member_a" };
    const session = { id: "cs_fixture", mode: "setup", customer: setup.customer, setup_intent: setup.id, metadata };
    sdk.setup.mockResolvedValue({ ...setup, metadata });
    sdk.method.mockResolvedValue(method);
    const event = signedEvent({ type: "checkout.session.completed", livemode: false, data: { object: session } });
    await expect(services().wallet.parseWebhookEvent(event)).resolves.toMatchObject({
      kind: "funding_method_setup_completed", fundingMethod: { vendorId: 1, providerCustomerId: method.customer },
    });
  });

  it("accepts a test method attached to the expanded setup customer", async () => {
    sdk.method.mockResolvedValue({ ...method, customer: { id: method.customer } });
    const event = signedEvent({ type: "setup_intent.succeeded", livemode: false, data: { object: setup } });
    await expect(services().wallet.parseWebhookEvent(event)).resolves.toMatchObject({
      kind: "funding_method_setup_completed", fundingMethod: { providerCustomerId: method.customer },
    });
  });

  it("rejects the shared signing secret and verifies account ownership before accepting a test webhook", async () => {
    const { wallet, subscriptions } = services();
    const invalid = signedEvent({ livemode: false }, "whsec_Shared");
    const signatureError = { code: "DROPSHIP_STRIPE_WEBHOOK_SIGNATURE_INVALID" };
    await expect(wallet.parseWebhookEvent(invalid)).rejects.toMatchObject(signatureError);
    await expect(subscriptions.handleVerifiedStripeWebhook(invalid)).rejects.toMatchObject(signatureError);
    expect(sdk.account).not.toHaveBeenCalled();
    const platformEvent = signedEvent({ livemode: false, type: "ignored" });
    sdk.account.mockResolvedValueOnce({ id: "acct_Other" });
    await expect(wallet.parseWebhookEvent(platformEvent)).rejects.toMatchObject(blocked);
    await expect(wallet.parseWebhookEvent(platformEvent)).resolves.toMatchObject({ kind: "ignored" });
    const scoped = signedEvent({ livemode: false, type: "ignored", account: expectedAccount });
    await expect(subscriptions.handleVerifiedStripeWebhook(scoped)).resolves.toMatchObject({ handled: false });
    expect(sdk.account).toHaveBeenCalledTimes(3);
  });

  it("preserves normal dispatch without a lookup and never reuses its client for sandbox calls", async () => {
    vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", undefined);
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_fixture");
    const { wallet, subscriptions } = services();
    // An accidentally removed enforcement flag must not activate the live
    // client while any sandbox-specific identity remains configured.
    await expect(wallet.refundWalletPaymentIntent(refund)).rejects.toMatchObject({ code: "DROPSHIP_SANDBOX_MODE_INVALID" });
    expect(sdk.constructed).not.toHaveBeenCalled();
    vi.stubEnv("DROPSHIP_STRIPE_SANDBOX_ACCOUNT_ID", undefined);
    await wallet.refundWalletPaymentIntent(refund);
    await expect(subscriptions.confirmCheckoutSession(checkout)).rejects.toMatchObject({ code: "DROPSHIP_SUBSCRIPTION_SESSION_INVALID" });
    expect(sdk.account).not.toHaveBeenCalled();
    vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", "true");
    vi.stubEnv("DROPSHIP_STRIPE_SANDBOX_ACCOUNT_ID", expectedAccount);
    await expect(wallet.refundWalletPaymentIntent(refund)).rejects.toMatchObject(blocked);
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_StageZero");
    await wallet.refundWalletPaymentIntent(refund);
    expect(sdk.constructed).toHaveBeenLastCalledWith("sk_test_StageZero");
    expect(sdk.account).toHaveBeenCalledTimes(1);
  });
});
