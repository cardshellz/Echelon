import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DropshipAuthService } from "../../application/dropship-auth-service";
import type { DropshipDirectSubscriptionService } from "../../application/dropship-direct-subscription-service";
import type { DropshipPasskeyService } from "../../application/dropship-passkey-service";
import type { DropshipVendorProvisioningService } from "../../application/dropship-vendor-provisioning-service";
import type { DropshipWalletService } from "../../application/dropship-wallet-service";
import type { DropshipSessionPrincipal } from "../../domain/auth";
import { DropshipError } from "../../domain/errors";
import type { StripeDropshipFundingProvider } from "../../infrastructure/dropship-stripe-funding.provider";
import { registerDropshipAuthRoutes } from "../../interfaces/http/dropship-auth.routes";
import { registerDropshipDirectSubscriptionRoutes } from "../../interfaces/http/dropship-direct-subscription.routes";
import { registerDropshipOnboardingRoutes } from "../../interfaces/http/dropship-onboarding.routes";
import { registerDropshipWalletRoutes } from "../../interfaces/http/dropship-wallet.routes";
import { logger } from "../../../../platform/observability/logger";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));
vi.mock("../../../../routes/middleware", () => ({ requirePermission: () => vi.fn() }));

const member: DropshipSessionPrincipal = {
  memberId: "member-2", authIdentityId: 2, cardShellzEmail: "vendor2@example.invalid",
  authMethod: "password", hasPasskey: false, entitlementStatus: "active",
  authenticatedAt: "2026-12-17T12:00:00Z",
};
const header = "X-Dropship-Member-Id";
const changed = "X-Dropship-Session-Changed";

describe("vendor requests after another tab switches the signed-in account", () => {
  let server: Server;
  let origin: string;
  let signedIn: boolean;
  const save = vi.fn((done: () => void) => done());
  const auth = {
    refreshSessionPrincipal: vi.fn(async () => member),
    startSensitiveActionChallenge: vi.fn(),
  };
  const vendor = {
    provisionForMember: vi.fn(async () => ({ vendor: { memberId: member.memberId } })),
    getOnboardingState: vi.fn(async () => ({ memberId: member.memberId })),
  };
  const wallet = {
    getWalletForMember: vi.fn(),
    configureAutoReload: vi.fn(),
    createStripeWalletFundingSessionForMember: vi.fn(),
    setRewardsSpendPreferenceForMember: vi.fn(async () => ({ spendRewardsFirst: false })),
  };
  const checkout = {
    listPurchasableOptions: vi.fn(async () => ({ options: [] })),
    createSubscriptionCheckoutSession: vi.fn(),
    confirmCheckoutSession: vi.fn(),
  };

  beforeAll(async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.session = { dropship: signedIn ? member : undefined, save } as unknown as Request["session"];
      next();
    });
    const provisioning = vendor as unknown as DropshipVendorProvisioningService;
    registerDropshipAuthRoutes(app, auth as unknown as DropshipAuthService, {} as DropshipPasskeyService, provisioning);
    registerDropshipOnboardingRoutes(app, provisioning);
    registerDropshipDirectSubscriptionRoutes(app, {
      directSubscriptionService: checkout as unknown as DropshipDirectSubscriptionService,
      emailSender: { sendVerificationCode: vi.fn() },
      authIdentities: { upsertEmailVerifiedIdentity: vi.fn(), touchLastLogin: vi.fn() },
      vendorProvisioningService: provisioning,
    });
    registerDropshipWalletRoutes(app, wallet as unknown as DropshipWalletService, {} as StripeDropshipFundingProvider,
      { resolveForVendor: vi.fn() }, {
        offering: vi.fn(), getDepositAddress: vi.fn(), verificationAddress: vi.fn(),
        assignDepositAddressForMember: vi.fn(), runCustodyCheck: vi.fn(),
      });
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/dropship`;
  });

  beforeEach(() => {
    signedIn = true;
    vi.clearAllMocks();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  it.each([
    ["GET", "/auth/me"],
    ["POST", "/auth/logout"],
    ["POST", "/auth/sensitive-actions/challenge/start"],
    ["GET", "/onboarding/state"],
    ["GET", "/wallet"],
    ["PUT", "/wallet/rewards/preference"],
    ["PUT", "/wallet/auto-reload"],
    ["POST", "/wallet/funding/stripe/checkout-session"],
    ["GET", "/subscription/options"],
    ["POST", "/subscription/verify/start"],
    ["POST", "/subscription/verify/complete"],
    ["POST", "/subscription/checkout/start"],
    ["POST", "/subscription/checkout/confirm"],
  ])("rejects stale %s %s before any account read, proof or mutation", async (method, path) => {
    const response = await fetch(origin + path, { method, headers: { [header]: "member-1" } });
    expect(response.status).toBe(409);
    expect(response.headers.get(changed)).toBe("1");
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ error: { code: "DROPSHIP_SESSION_MEMBER_MISMATCH" } });
    expect(JSON.stringify(body)).not.toMatch(/member-[12]|vendor2/);
    for (const spy of Object.values({ ...auth, ...vendor, ...wallet, ...checkout, save })) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it("rejects empty, case-changed and duplicate IDs even if the duplicate values match", async () => {
    for (const expected of ["", "MEMBER-2", [member.memberId, member.memberId]]) {
      const result = await new Promise<{ status?: number; changed?: string | string[] }>((resolve, reject) => {
        request(origin + "/auth/me", { headers: { [header]: expected } }, response => {
          response.resume();
          resolve({ status: response.statusCode, changed: response.headers[changed.toLowerCase()] });
        }).on("error", reject).end();
      });
      expect(result).toEqual({ status: 409, changed: "1" });
    }
    expect(auth.refreshSessionPrincipal).not.toHaveBeenCalled();
  });

  it("never treats a header as authentication or payment proof", async () => {
    const headers = { [header]: member.memberId };
    signedIn = false;
    const anonymous = await fetch(origin + "/wallet", { headers });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get(changed)).toBe("1");
    const legacy = await fetch(origin + "/wallet");
    expect(legacy.status).toBe(401);
    expect(legacy.headers.has(changed)).toBe(false);
    const denied = await anonymous.json();
    expect(denied).toMatchObject({ error: { code: "DROPSHIP_AUTH_REQUIRED" } });
    expect(await legacy.json()).toEqual(denied);
    const staleCheckout = await fetch(origin + "/subscription/options", { headers });
    expect(staleCheckout.status).toBe(401);
    expect(staleCheckout.headers.get(changed)).toBe("1");
    expect(checkout.listPurchasableOptions).not.toHaveBeenCalled();
    signedIn = true;
    const funding = await fetch(origin + "/wallet/funding/stripe/checkout-session", { headers, method: "POST" });
    expect(funding.status).toBe(403);
    expect(await funding.json()).toMatchObject({ error: { code: "DROPSHIP_STEP_UP_REQUIRED" } });
    expect(wallet.createStripeWalletFundingSessionForMember).not.toHaveBeenCalled();
  });

  it("uses the cookie principal with a matching header or no header", async () => {
    for (const expected of [null, member.memberId]) {
      const headers = new Headers({ "Content-Type": "application/json" });
      if (expected) headers.set(header, expected);
      const me = await fetch(origin + "/auth/me", { headers });
      expect(me.status).toBe(200);
      expect(me.headers.has(changed)).toBe(false);
      expect(await me.json()).toMatchObject({ principal: member });
      const preference = await fetch(origin + "/wallet/rewards/preference", {
        method: "PUT", headers, body: JSON.stringify({ spendRewardsFirst: false }),
      });
      expect(preference.status).toBe(200);
    }
    expect(wallet.setRewardsSpendPreferenceForMember).toHaveBeenCalledTimes(2);
    expect(wallet.setRewardsSpendPreferenceForMember).toHaveBeenCalledWith(member.memberId, { spendRewardsFirst: false });
  });

  it("does not replace the session or offer a second checkout while paid access syncs", async () => {
    checkout.confirmCheckoutSession.mockRejectedValueOnce(new DropshipError(
      "DROPSHIP_SUBSCRIPTION_ACCESS_SYNC_PENDING", "Sign in again shortly.", { retryable: true },
    ));
    const response = await fetch(origin + "/subscription/checkout/confirm", {
      method: "POST",
      headers: { "content-type": "application/json", [header]: member.memberId },
      body: JSON.stringify({ sessionId: "cs_paid" }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: { code: "DROPSHIP_SUBSCRIPTION_ACCESS_SYNC_PENDING", message: "Sign in again shortly." },
    });
    expect(save).not.toHaveBeenCalled();
    expect(checkout.createSubscriptionCheckoutSession).not.toHaveBeenCalled();
  });

  it("retains anonymous options and idempotent logout for headerless clients", async () => {
    signedIn = false;
    expect((await fetch(origin + "/subscription/options")).status).toBe(200);
    expect(checkout.listPurchasableOptions).toHaveBeenCalledWith(null);
    expect((await fetch(origin + "/auth/logout", { method: "POST" })).status).toBe(200);
    expect(save).toHaveBeenCalledTimes(1);
  });
});
