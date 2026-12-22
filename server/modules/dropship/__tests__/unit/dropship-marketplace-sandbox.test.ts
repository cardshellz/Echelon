import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dropshipSandboxOrigin, requireDropshipSandbox } from "../../domain/dropship-sandbox";
import { EbayDropshipOAuthProvider, ShopifyDropshipOAuthProvider } from "../../infrastructure/dropship-marketplace-oauth.providers";
import { sandboxShopifyId } from "../../infrastructure/dropship-shopify-admin";
import { configureEbaySandbox, ebaySandboxMetadata } from "./dropship-ebay-sandbox.fixture";
import {
  ShopifyDropshipWebhookSubscriptionProvider, resolveShopifyWebhookBaseUrl,
} from "../../infrastructure/dropship-shopify-webhook-subscription.provider";

const origin = "https://isolated.example.test";
const callback = origin + "/api/dropship/store-connections/oauth/callback";
const shop = "vendor-a.myshopify.com";
const shopId = "9007199254740993";
const otherShop = "vendor-b.myshopify.com";
const config = shop + ":" + shopId + "," + otherShop + ":20";
const state = "isolated-state";

function authorize(redirectUri = callback) {
  const transport = vi.fn<typeof fetch>();
  const apiSecret = "fixture-secret";
  const provider = new ShopifyDropshipOAuthProvider({ apiKey: "fixture-key", apiSecret, redirectUri }, transport);
  const exchange = (domain: string) => {
    const code = "fixture-code";
    const hmac = createHmac("sha256", apiSecret).update("code=" + code + "&shop=" + domain + "&state=" + state).digest("hex");
    return provider.exchangeCode({ code, shopDomain: domain, query: { code, shop: domain, state, hmac } });
  };
  return { transport, provider, exchange };
}

describe("isolated marketplace destinations", () => {
  beforeEach(() => {
    vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", "true");
    vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", origin);
    vi.stubEnv("DROPSHIP_SHOPIFY_SANDBOX_SHOPS", config);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("requires explicit mode when set and preserves unconfigured deployments", () => {
    expect(requireDropshipSandbox({})).toBe(false);
    expect(requireDropshipSandbox({ DROPSHIP_REQUIRE_SANDBOX: "false" })).toBe(false);
    expect(dropshipSandboxOrigin({})).toBeNull();
    expect(dropshipSandboxOrigin({ DROPSHIP_REQUIRE_SANDBOX: "false" })).toBeNull();
    for (const key of ["DROPSHIP_SANDBOX_ORIGIN", "DROPSHIP_SHOPIFY_SANDBOX_SHOPS",
      "DROPSHIP_STRIPE_SANDBOX_ACCOUNT_ID", "DROPSHIP_EBAY_SANDBOX_SELLER_ID"]) {
      expect(() => requireDropshipSandbox({ [key]: "" })).toThrow("sandbox mode");
      expect(() => requireDropshipSandbox({ [key]: "set", DROPSHIP_REQUIRE_SANDBOX: "false" })).toThrow("sandbox mode");
    }
    for (const value of ["", "yes", "TRUE", " true", "0", "test"]) {
      expect(() => requireDropshipSandbox({ DROPSHIP_REQUIRE_SANDBOX: value })).toThrow("sandbox mode");
    }
  });

  it.each([undefined, "", "http://test.invalid", "https://cardshellz.io", "https://www.cardshellz.com",
    "https://user:test@example.test", origin + "/foo", origin + "?query", origin + ".", "https://cardshellz.io:8443",
    origin + "/", origin + "#hash", origin + ":0", "https://localhost", "https://app.localhost",
    "https://127.0.0.1", "https://[::1]", "https://internal", "https://a..test", "https://-bad.test",
    "https://bad-.test", "https://bad_name.test", "https://" + "a".repeat(64) + ".test",
  ])("requires a separate exact HTTPS origin (%s)", value => {
    vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", value);
    expect(() => dropshipSandboxOrigin()).toThrow("isolated HTTPS");
  });

  it.each([
    "echelon.cardshellz.io", "deep.staging.cardshellz.com:8443", "vendors.cardshellz.ai",
    "cardshellz-staging.myshopify.com", "card-shellz.myshopify.com", "admin.shopify.com",
    "api.sandbox.ebay.com", "checkout.stripe.com", "cardshellz-echelon-f21ea7da3008.herokuapp.com",
    "child.shellz-club-app-c299723495c9.herokuapp.com", "archon-os-20aa790cd70d.herokuapp.com",
    "echelon.cardshellz.io.:8443", "ECHELON.cardshellz.io", "echelon.cardshellz%2eio",
  ])("refuses shared callback destination %s even when Shopify configuration agrees", async host => {
    const target = "https://" + host;
    vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", target);
    const { provider, transport, exchange } = authorize(target + "/api/dropship/store-connections/oauth/callback");
    expect(() => resolveShopifyWebhookBaseUrl()).toThrow("isolated HTTPS");
    expect(() => provider.createAuthorizationUrl({ state, intent: "connect", shopDomain: shop })).toThrow("isolated HTTPS");
    await expect(exchange(shop)).rejects.toMatchObject({
      code: "DROPSHIP_SANDBOX_ORIGIN_INVALID", context: { retryable: false },
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([origin, "https://cardshellz.io.example.test:8443", "https://separate-cardshellz.io",
    "https://separate-rehearsal.herokuapp.com",
  ])("preserves independent DNS names and ports (%s)", value => {
    expect(dropshipSandboxOrigin({ DROPSHIP_REQUIRE_SANDBOX: "true", DROPSHIP_SANDBOX_ORIGIN: value })).toBe(value);
  });

  it("limits the complete DNS name even when each label is valid", () => {
    const hostname = ("a".repeat(63) + ".").repeat(3) + "b".repeat(56) + ".test";
    expect(hostname).toHaveLength(253);
    vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", "https://" + hostname);
    expect(dropshipSandboxOrigin()).toBe("https://" + hostname);
    vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", "https://" + hostname.replace(".test", "b.test"));
    expect(() => dropshipSandboxOrigin()).toThrow("isolated HTTPS");
  });

  it.each([undefined, "", shop + ":1", shop + ":1," + shop + ":2", shop + ":1," + otherShop + ":1",
    shop + ":0," + otherShop + ":2", config + ",c.myshopify.com:3", config + ":extra",
    shop + ":1,https://other.myshopify.com:3", shop + ":1,*.myshopify.com:3",
  ])("rejects invalid shop pairs (%s)", pairs => {
    vi.stubEnv("DROPSHIP_SHOPIFY_SANDBOX_SHOPS", pairs);
    expect(() => sandboxShopifyId(shop)).toThrow("distinct approved");
  });

  it.each([
    ["not-our-shop.myshopify.com", callback],
    [shop, "https://cardshellz.io/api/dropship/store-connections/oauth/callback"],
    [shop, callback + "?other=1"],
  ])("stops both consent and callback before any request (%s, %s)", async (domain, redirectUri) => {
    const { provider, transport, exchange } = authorize(redirectUri);
    expect(() => provider.createAuthorizationUrl({ state, intent: "connect", shopDomain: domain })).toThrow();
    await expect(exchange(domain)).rejects.toMatchObject({ context: { retryable: false } });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    [shop, shopId], [otherShop, "20"],
  ])("accepts only the pinned development identity for %s", async (domain, id) => {
    const { provider, exchange, transport } = authorize();
    const consent = provider.createAuthorizationUrl({ state, intent: "connect", shopDomain: domain });
    expect(new URL(consent.authorizationUrl).hostname).toBe(domain);
    transport.mockResolvedValueOnce(Response.json({
      access_token: "test-token",
      refresh_token: "fixture-refresh-token", expires_in: 3600, refresh_token_expires_in: 7776000,
      scope: "write_orders,write_products,read_publications,write_inventory,read_locations,write_merchant_managed_fulfillment_orders,read_returns",
    }))
      .mockResolvedValueOnce(Response.json({ data: { shop: {
        id: "gid://shopify/Shop/" + id, myshopifyDomain: domain, plan: { partnerDevelopment: true },
      } } }));
    await expect(exchange(domain)).resolves.toMatchObject({
      externalAccountId: id, tokenMetadata: { partnerDevelopment: true },
    });
    expect(transport.mock.calls[1]?.[1]?.body).toContain("partnerDevelopment");
    expect(transport.mock.calls.every(([url, init]) =>
      new URL(String(url)).hostname === domain && init?.redirect === "error")).toBe(true);
  });

  it.each([
    [shopId, false], [shopId, undefined], [shopId, "true"], ["20", true],
  ])("refuses missing, conflicting or non-development evidence (%s, %s)", async (id, partnerDevelopment) => {
    const { transport, exchange } = authorize();
    transport.mockResolvedValueOnce(Response.json({
      access_token: "test-token",
      refresh_token: "fixture-refresh-token", expires_in: 3600, refresh_token_expires_in: 7776000,
      scope: "write_orders,write_products,read_publications,write_inventory,read_locations,write_merchant_managed_fulfillment_orders,read_returns",
    }))
      .mockResolvedValueOnce(Response.json({ data: { shop: {
        id: "gid://shopify/Shop/" + id, myshopifyDomain: shop, plan: { partnerDevelopment },
      } } }));
    await expect(exchange(shop)).rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_SHOP_IDENTITY_INVALID" });
  });

  it("pins webhook setup to the sandbox origin even if the default host is live", async () => {
    vi.stubEnv("APP_BASE_URL", "https://cardshellz.io");
    expect(resolveShopifyWebhookBaseUrl()).toBe(origin);
    const transport = vi.fn<typeof fetch>();
    const provider = new ShopifyDropshipWebhookSubscriptionProvider({
      publicBaseUrl: "https://cardshellz.io", apiVersion: "2026-04",
    }, transport);
    await expect(provider.afterStoreConnected({
      platform: "shopify", vendorId: 10, storeConnectionId: 20, providerEnvironment: "production",
      shopDomain: shop, connectedAt: new Date("2026-12-01T00:00:00Z"), accessToken: "fixture",
    })).rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_SANDBOX_WEBHOOK_INVALID" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("never starts eBay production consent or exchanges a code in sandbox mode", async () => {
    const provider = new EbayDropshipOAuthProvider({
      clientId: "fixture", clientSecret: "fixture", ruName: "fixture", environment: "production",
    });
    const request = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected dispatch"));
    expect(() => provider.createAuthorizationUrl({ state, intent: "connect", shopDomain: null })).toThrow("sandbox");
    await expect(provider.exchangeCode({ code: "code", shopDomain: null, query: { state, code: "code" } }))
      .rejects.toMatchObject({ code: "DROPSHIP_EBAY_SANDBOX_REQUIRED" });
    expect(request).not.toHaveBeenCalled();
  });

  const ebayCallback = { code: "fixture-code", shopDomain: null, query: { state, code: "fixture-code" } };
  const sandboxTokens = { access_token: "fixture-token", refresh_token: "fixture-refresh", expires_in: 7200 };

  it.each(["unmarked", "app-PRD-production", "app-SBX-mixed-PRD-production"])(
    "rejects a non-sandbox app ID before consent (%s)", clientId => {
      configureEbaySandbox();
      vi.stubEnv("DROPSHIP_EBAY_CLIENT_ID", clientId);
      expect(() => EbayDropshipOAuthProvider.fromEnv()).toThrow("dedicated eBay sandbox");
    },
  );

  it.each([undefined, "https://cardshellz.com", "https://cardshellz.io"])(
    "requires an isolated portal before eBay consent or direct exchange (%s)", value => {
      configureEbaySandbox();
      vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", value);
      expect(() => EbayDropshipOAuthProvider.fromEnv()).toThrow("isolated HTTPS");
    },
  );

  it.each([
    { refresh_token: undefined }, { refresh_token: " " }, { access_token: " " },
    { expires_in: undefined }, { expires_in: 0 }, { expires_in: -1 }, { expires_in: 0.5 },
    { expires_in: Number.MAX_SAFE_INTEGER }, { expires_in: "7200" },
  ])("stops an unusable sandbox grant before seller reads (%j)", async partial => {
    configureEbaySandbox();
    const request = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected dispatch"))
      .mockResolvedValueOnce(Response.json({ ...sandboxTokens, ...partial }));
    await expect(EbayDropshipOAuthProvider.fromEnv().exchangeCode(ebayCallback))
      .rejects.toMatchObject({ code: "DROPSHIP_EBAY_TOKEN_EXCHANGE_FAILED" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([200, 400])("keeps invalid token responses out of errors (%i)", async status => {
    configureEbaySandbox();
    const request = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected dispatch"))
      .mockResolvedValueOnce(new Response("private-response", { status }));
    const error = await EbayDropshipOAuthProvider.fromEnv().exchangeCode(ebayCallback).catch((value: unknown) => value);
    expect(error).toMatchObject({ code: "DROPSHIP_EBAY_TOKEN_EXCHANGE_FAILED" });
    expect(JSON.stringify(error)).not.toContain("private-response");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(["EBAY_ENVIRONMENT", "DROPSHIP_EBAY_CLIENT_ID", "DROPSHIP_EBAY_CLIENT_SECRET",
    "EBAY_VENDOR_RUNAME", "DROPSHIP_EBAY_SANDBOX_SELLER_ID"])(
    "refuses missing or malformed %s even with shared eBay settings", key => {
      configureEbaySandbox();
      vi.stubEnv("EBAY_CLIENT_ID", "shared-client");
      vi.stubEnv("EBAY_CLIENT_SECRET", "shared-secret");
      vi.stubEnv("EBAY_RUNAME", "shared-callback");
      for (const value of [undefined, "", "bad\nvalue"]) {
        vi.stubEnv(key, value);
        expect(() => EbayDropshipOAuthProvider.fromEnv()).toThrow("dedicated eBay sandbox");
      }
    },
  );

  it.each(["DROPSHIP_EBAY_CLIENT_ID", "DROPSHIP_EBAY_CLIENT_SECRET", "EBAY_VENDOR_RUNAME"])(
    "rejects a stale OAuth client before a request when %s changes", async key => {
      configureEbaySandbox();
      const provider = EbayDropshipOAuthProvider.fromEnv();
      vi.stubEnv(key, "replacement");
      const request = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected dispatch"));
      expect(() => provider.createAuthorizationUrl({ state, intent: "connect", shopDomain: null })).toThrow("sandbox");
      await expect(provider.exchangeCode(ebayCallback)).rejects.toMatchObject({ code: "DROPSHIP_EBAY_SANDBOX_REQUIRED" });
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "other-user", "SELLER", " seller", 123])(
    "checks the exact eBay userId before reading Stores despite matching username (%s)", async userId => {
      configureEbaySandbox();
      const request = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected dispatch"))
        .mockResolvedValueOnce(Response.json(sandboxTokens))
        .mockResolvedValueOnce(Response.json({ userId, username: "seller" }));
      await expect(EbayDropshipOAuthProvider.fromEnv().exchangeCode(ebayCallback))
        .rejects.toMatchObject({ code: "DROPSHIP_EBAY_SANDBOX_SELLER_INVALID", context: { retryable: false } });
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[1]?.[0]).toBe("https://apiz.sandbox.ebay.com/commerce/identity/v1/user/");
    },
  );

  it("binds the approved eBay seller to its application and callback without retaining client credentials", async () => {
    configureEbaySandbox();
    const request = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected dispatch"))
      .mockResolvedValueOnce(Response.json(sandboxTokens))
      .mockResolvedValueOnce(Response.json({ userId: "seller", username: "display-name" }))
      .mockResolvedValueOnce(Response.json({ name: "approved store" }));
    const provider = EbayDropshipOAuthProvider.fromEnv();
    const consent = provider.createAuthorizationUrl({ state, intent: "connect", shopDomain: null });
    expect(new URL(consent.authorizationUrl).origin).toBe("https://auth.sandbox.ebay.com");
    const result = await provider.exchangeCode(ebayCallback);
    expect(result).toMatchObject({ externalAccountId: "seller", externalAccountIdentityScheme: "provider_user_id",
      tokenMetadata: ebaySandboxMetadata, externalDisplayName: "approved store" });
    expect(JSON.stringify(result.tokenMetadata)).not.toMatch(/client-secret|client-id|fixture-sandbox-registration|fixture-token|fixture-refresh/);
    expect(request.mock.calls[2]?.[0]).toBe("https://api.sandbox.ebay.com/sell/stores/v1/store");
  });
});
