import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerEbayOAuthRoutes } from "../../../../routes/ebay-oauth.routes";
import { DropshipError } from "../../domain/errors";
import { disconnectDropshipStoreConnectionInputSchema, recheckDropshipWithdrawalInputSchema, startDropshipStoreConnectionOAuthInputSchema } from "../../application/dropship-store-connection-dtos";
import { parseDropshipOAuthCallbackQuery, registerDropshipStoreConnectionRoutes } from "../../interfaces/http/dropship-store-connection.routes";

const callbacks = vi.hoisted(() => ({
  resolveOAuthCallbackReturnTo: vi.fn(),
  completeOAuthCallback: vi.fn(),
}));
vi.mock("../../infrastructure/dropship-store-connection.factory", () => ({
  createDropshipStoreConnectionServiceFromEnv: () => callbacks,
}));
vi.mock("../../../../db", () => ({ db: {}, pool: {} }));
vi.mock("../../../channels", () => ({ channelMethods: {} }));
vi.mock("../../../../routes/middleware", () => ({ requireAuth: vi.fn(), requirePermission: () => vi.fn() }));

describe("marketplace callback destinations", () => {
  const app = express();
  const server = createServer(app);
  const isolated = "https://isolated.example.test";
  const portal = "/api/dropship/store-connections/oauth/callback";
  const completion = "/api/dropship/store-connections/oauth/complete";
  const ebay = "/api/ebay/oauth/callback";
  const state = Buffer.from(JSON.stringify({
    version: 1, memberId: "member-1", vendorId: 1, platform: "ebay",
  })).toString("base64url") + ".fixture";
  const returnTo = "/dropship-portal/onboarding?step=store";
  let base: string;

  beforeAll(async () => {
    app.use(express.json());
    app.use((req, res, next) => {
      // Observe Express's requested redirect without allowing the client to follow it.
      res.redirect = (location: string | number) => { res.json({ location }); };
      if ((req.path === portal || req.path === completion) && !req.header("x-test-session-missing")) {
        req.session = { dropship: { memberId: "member-1" } } as unknown as Request["session"];
      }
      next();
    });
    registerDropshipStoreConnectionRoutes(app);
    registerEbayOAuthRoutes(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  beforeEach(() => {
    vi.stubEnv("DROPSHIP_PORTAL_URL", "https://cardshellz.io");
    vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", "true");
    vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", isolated);
    callbacks.resolveOAuthCallbackReturnTo.mockReset().mockReturnValue(returnTo);
    callbacks.completeOAuthCallback.mockReset().mockResolvedValue({ returnTo });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("reports an unverified sandbox destination through both completion routes", async () => {
    const code = "DROPSHIP_SHOPIFY_SANDBOX_WEBHOOK_INVALID";
    callbacks.completeOAuthCallback.mockRejectedValue(new DropshipError(code, "Destination not verified."));
    const reply = await fetch(base + completion, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: "fixture", code: "fixture" }),
    });
    expect(reply.status).toBe(409);
    expect(await reply.json()).toMatchObject({ error: { code } });
    const redirect = await fetch(base + portal + "?state=fixture&code=fixture", { redirect: "error" });
    expect(await redirect.json()).toEqual({ location: isolated + returnTo + "&storeConnection=error&error=" + code });
  });

  it("keeps the portal session requirement and redirects errors to the isolated host", async () => {
    const response = await fetch(base + portal + "?state=fixture&code=fixture", {
      redirect: "error", headers: { "x-test-session-missing": "true" },
    });
    expect(await response.json()).toEqual({
      location: isolated + returnTo + "&storeConnection=error&error=DROPSHIP_AUTH_REQUIRED",
    });
    expect(callbacks.completeOAuthCallback).not.toHaveBeenCalled();
  });

  it("rejects a client-supplied session binding before handing the callback to the service", async () => {
    const response = await fetch(base + portal + "?state=fixture&code=fixture&expectedMemberId=member-1", {
      redirect: "error",
    });
    expect(await response.json()).toEqual({
      location: isolated + "/dropship-portal/settings?storeConnection=error&error=DROPSHIP_INVALID_STORE_CONNECTION_REQUEST",
    });
    expect(callbacks.completeOAuthCallback).not.toHaveBeenCalled();
  });

  describe.each([portal, ebay])("%s", path => {
    async function callback(extra = "") {
      const signedState = path === portal ? "fixture" : state;
      const response = await fetch(base + path + "?state=" + signedState + "&code=fixture" + extra, {
        redirect: "error", headers: { "x-forwarded-host": "other.example.test" },
      });
      return { status: response.status, body: await response.json() };
    }

    it("pins success to the sandbox and preserves the signed destination and account binding", async () => {
      expect(await callback()).toEqual({ status: 200, body: { location: isolated + returnTo + "&storeConnection=connected" } });
      expect(callbacks.completeOAuthCallback).toHaveBeenCalledExactlyOnceWith({
        state: path === portal ? "fixture" : state, code: "fixture",
        ...(path === portal ? { expectedMemberId: "member-1" } : { platform: "ebay" }),
      });
    });
    it("pins exchange errors to the same signed sandbox destination", async () => {
      callbacks.completeOAuthCallback.mockRejectedValueOnce(new DropshipError("DROPSHIP_STORE_OAUTH_DECLINED", "declined"));
      expect((await callback()).body).toEqual({
        location: isolated + returnTo + "&storeConnection=error&error=DROPSHIP_STORE_OAUTH_DECLINED",
      });
    });
    it("pins early request errors without attempting exchange", async () => {
      expect((await callback("&code=again")).body).toEqual({
        location: isolated + "/dropship-portal/settings?storeConnection=error&error=DROPSHIP_INVALID_STORE_CONNECTION_REQUEST",
      });
      expect(callbacks.completeOAuthCallback).not.toHaveBeenCalled();
    });
    it.each([undefined, "https://cardshellz.io", "https://echelon.cardshellz.io",
      "https://cardshellz-staging.myshopify.com",
    ])("refuses unsafe sandbox origin %s before processing state", async origin => {
      vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", origin);
      const result = await callback();
      expect(result.status).toBe(503);
      expect(result.body).toMatchObject({ error: { code: "DROPSHIP_SANDBOX_ORIGIN_INVALID" } });
      expect(result.body).not.toHaveProperty("location");
      expect(callbacks.resolveOAuthCallbackReturnTo).not.toHaveBeenCalled();
      expect(callbacks.completeOAuthCallback).not.toHaveBeenCalled();
    });
    it("refuses partial configuration instead of falling back to a live redirect", async () => {
      vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", "false");
      const result = await callback();
      expect(result.status).toBe(503);
      expect(result.body).toMatchObject({ error: { code: "DROPSHIP_SANDBOX_MODE_INVALID" } });
      expect(result.body).not.toHaveProperty("location");
      expect(callbacks.resolveOAuthCallbackReturnTo).not.toHaveBeenCalled();
      expect(callbacks.completeOAuthCallback).not.toHaveBeenCalled();
    });
    it.each([null, "/settings", "/dropship-portal/settings"])("uses vendor settings for %s on a sandbox host", async signedPath => {
      callbacks.resolveOAuthCallbackReturnTo.mockReturnValueOnce(signedPath);
      expect((await callback()).body).toEqual({
        location: isolated + "/dropship-portal/settings?storeConnection=connected",
      });
    });
    it.each(["/\t/other.example.test", "/dropship-portal/../admin", "/api/settings"])("rejects unsafe path %s before exchange", async unsafe => {
      callbacks.resolveOAuthCallbackReturnTo.mockReturnValueOnce(unsafe);
      expect((await callback()).body).toEqual({
        location: isolated + "/dropship-portal/settings?storeConnection=error&error=DROPSHIP_INVALID_OAUTH_RETURN_TO",
      });
      expect(callbacks.completeOAuthCallback).not.toHaveBeenCalled();
    });
    it.each([undefined, "https://portal.example.test"])("keeps the non-sandbox portal setting %s", async origin => {
      vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", undefined);
      vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", undefined);
      vi.stubEnv("DROPSHIP_PORTAL_URL", origin);
      expect((await callback()).body).toEqual({
        location: (origin ?? "https://cardshellz.io") + returnTo + "&storeConnection=connected",
      });
    });
  });
});

describe("dropship store connection routes", () => {
  it("requires one exact target for refresh and change OAuth intents", () => {
    expect(startDropshipStoreConnectionOAuthInputSchema.safeParse({
      platform: "ebay",
      intent: "refresh_connection",
    }).success).toBe(false);
    expect(startDropshipStoreConnectionOAuthInputSchema.safeParse({
      platform: "ebay",
      intent: "change_store",
      storeConnectionId: 44,
    }).success).toBe(true);
    expect(startDropshipStoreConnectionOAuthInputSchema.safeParse({
      platform: "ebay",
      intent: "connect",
      storeConnectionId: 44,
    }).success).toBe(false);
  });

  it("preserves Shopify OAuth callback query fields needed for HMAC verification", () => {
    const parsed = parseDropshipOAuthCallbackQuery({
      code: "auth-code",
      hmac: "hmac-signature",
      host: "admin.shopify.com/store/vendor",
      shop: "vendor.myshopify.com",
      state: "signed-state",
      timestamp: "1777982400",
    });

    expect(parsed).toMatchObject({
      code: "auth-code",
      hmac: "hmac-signature",
      host: "admin.shopify.com/store/vendor",
      shop: "vendor.myshopify.com",
      state: "signed-state",
      timestamp: "1777982400",
    });
  });

  it("rejects repeated OAuth callback query parameters", () => {
    expect(() => parseDropshipOAuthCallbackQuery({
      code: "auth-code",
      hmac: "hmac-signature",
      shop: "vendor.myshopify.com",
      state: ["signed-state", "other-state"],
    })).toThrowError(DropshipError);
  });
});

describe("store removal commands", () => {
  const confirm = { reason:"review request", confirmed:true, withdrawManagedListings:true, idempotencyKey:"request-123" };
  it("keeps rechecks and disconnect commands disjoint",()=>{
    const recheck = {...confirm,recheckWithdrawalId:42};
    expect(disconnectDropshipStoreConnectionInputSchema.safeParse(confirm).success).toBe(true);
    expect(disconnectDropshipStoreConnectionInputSchema.safeParse(recheck).success).toBe(false);
    expect(recheckDropshipWithdrawalInputSchema.safeParse(recheck).success).toBe(true);
    expect(recheckDropshipWithdrawalInputSchema.safeParse(confirm).success).toBe(false);
    expect(recheckDropshipWithdrawalInputSchema.safeParse({...recheck,withdrawManagedListings:false}).success).toBe(false);
  });
  it.each([-1,0,1.5,2147483648,"42",null])("rejects invalid recheck IDs (%s)",recheckWithdrawalId=>{
    expect(recheckDropshipWithdrawalInputSchema.safeParse({...confirm,recheckWithdrawalId}).success).toBe(false);
  });
});
