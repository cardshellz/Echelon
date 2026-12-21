import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DropshipDirectSubscriptionService } from "../../application/dropship-direct-subscription-service";
import type { DropshipVendorProvisioningService } from "../../application/dropship-vendor-provisioning-service";
import type { DropshipWalletService } from "../../application/dropship-wallet-service";
import type { StripeDropshipFundingProvider } from "../../infrastructure/dropship-stripe-funding.provider";
import { registerDropshipDirectSubscriptionRoutes } from "../../interfaces/http/dropship-direct-subscription.routes";
import { registerDropshipWalletRoutes } from "../../interfaces/http/dropship-wallet.routes";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));
vi.mock("../../../../routes/middleware", () => ({ requirePermission: () => vi.fn() }));

const isolated = "https://isolated.example.test";
const email = "seller@example.test";
const subscription = "/subscription/checkout/start";
const subscriptionInput = { email, billingOptionId: "monthly", returnPath: "/login" };
const session = {
  checkoutUrl: "https://checkout.example.test/", providerSessionId: "cs_test",
  providerCustomerId: "cus_test", expiresAt: null,
};
const setup = vi.fn<DropshipWalletService["createStripeFundingSetupSessionForMember"]>(async () => session);
const funding = vi.fn<DropshipWalletService["createStripeWalletFundingSessionForMember"]>(async () => ({
  ...session, amountCents: 10000, cardFeeCents: 0, chargedCents: 10000, currency: "USD",
}));
const checkout = vi.fn<DropshipDirectSubscriptionService["createSubscriptionCheckoutSession"]>(async () => ({
  checkoutUrl: session.checkoutUrl, sessionId: session.providerSessionId,
}));
const walletRoutes = [
  { path: "/wallet/funding-methods/stripe/setup-session", input: { rail: "stripe_card" }, key: "funding_setup", create: setup },
  { path: "/wallet/funding/stripe/checkout-session", input: { fundingMethodId: 10, amountCents: 10000 }, key: "wallet_funding", create: funding },
];

describe("isolated Stripe checkout callback origins", () => {
  const app = express();
  const server = createServer(app);
  let base: string;

  beforeAll(async () => {
    app.use(express.json());
    app.use((req, _res, next) => {
      // Fetch uses the loopback Host for transport. Simulate the untrusted
      // host received by Express without ever opening a non-local socket.
      req.headers.host = "host.example.test";
      const verifiedAt = "2026-12-17T12:00:00.000Z";
      const proof = { method: "email_mfa", verifiedAt, expiresAt: "2026-12-17T12:05:00.000Z" };
      req.session = {
        dropship: {
          memberId: "member-1", authIdentityId: 1, cardShellzEmail: email, hasPasskey: false,
          authMethod: "email_mfa", entitlementStatus: "active", authenticatedAt: verifiedAt,
        },
        dropshipSensitiveProofs: { add_funding_method: proof, wallet_funding_high_value: proof },
      } as unknown as Request["session"];
      next();
    });
    registerDropshipWalletRoutes(app, {
      createStripeFundingSetupSessionForMember: setup,
      createStripeWalletFundingSessionForMember: funding,
    } as unknown as DropshipWalletService, {} as StripeDropshipFundingProvider, { resolveForVendor: vi.fn() }, {
      offering: vi.fn(), getDepositAddress: vi.fn(), verificationAddress: vi.fn(),
      assignDepositAddressForMember: vi.fn(), runCustodyCheck: vi.fn(),
    });
    registerDropshipDirectSubscriptionRoutes(app, {
      directSubscriptionService: { createSubscriptionCheckoutSession: checkout } as unknown as DropshipDirectSubscriptionService,
      emailSender: { sendVerificationCode: vi.fn() },
      authIdentities: { upsertEmailVerifiedIdentity: vi.fn(), touchLastLogin: vi.fn() },
      vendorProvisioningService: {} as DropshipVendorProvisioningService,
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/dropship`;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-17T12:01:00.000Z") });
    vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", "true");
    vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", isolated);
    vi.stubEnv("DROPSHIP_PORTAL_URL", "https://cardshellz.io");
    vi.stubEnv("VENDOR_PORTAL_URL", "https://www.cardshellz.io");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });
  afterAll(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));

  async function post(path: string, input: object, forwardedHost = "forwarded.example.test") {
    const response = await fetch(base + path, {
      method: "POST", redirect: "error",
      headers: { "content-type": "application/json", "x-forwarded-host": forwardedHost, "x-forwarded-proto": "http" },
      body: JSON.stringify(input),
    });
    return { status: response.status, body: await response.json() };
  }

  it.each(walletRoutes)("pins both $path callbacks despite portal and host overrides", async ({ path, input, key, create }) => {
    const result = await post(path, { ...input, returnTo: "/wallet?view=methods" });
    expect(result.status).toBe(200);
    expect(create).toHaveBeenCalledExactlyOnceWith("member-1", {
      ...input,
      successUrl: `${isolated}/wallet?view=methods&${key}=success`,
      cancelUrl: `${isolated}/wallet?view=methods&${key}=cancelled`,
    });
  });

  it.each(["forwarded.example.test", "bad/host"])("pins subscription callbacks despite forwarded host %s", async host => {
    const result = await post(subscription, subscriptionInput, host);
    expect(result.status).toBe(200);
    expect(checkout).toHaveBeenCalledExactlyOnceWith({
      verifiedEmail: email, billingOptionId: "monthly",
      successUrl: `${isolated}/login?subscription_session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${isolated}/login`,
    });
  });

  it.each(walletRoutes)("rejects tab and newline disguised external returns before $path", async ({ path, input, create }) => {
    for (const returnTo of ["/\t/other.example.test", "/\n/other.example.test"]) {
      const result = await post(path, { ...input, returnTo });
      expect(result).toMatchObject({ status: 400, body: { error: { code: "DROPSHIP_FUNDING_RETURN_PATH_INVALID" } } });
      expect(create).not.toHaveBeenCalled();
    }
  });

  it.each([...walletRoutes, { path: subscription, input: subscriptionInput, create: checkout }])(
    "refuses $path before creating a session when the origin is missing or shared", async ({ path, input, create }) => {
      for (const value of [undefined, "https://echelon.cardshellz.io", "https://cardshellz-echelon-f21ea7da3008.herokuapp.com"]) {
        vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", value);
        const result = await post(path, input);
        expect(result.status).toBeGreaterThanOrEqual(400);
        expect(result.body).toMatchObject({ error: { code: "DROPSHIP_SANDBOX_ORIGIN_INVALID" } });
        expect(create).not.toHaveBeenCalled();
      }
    },
  );
});
