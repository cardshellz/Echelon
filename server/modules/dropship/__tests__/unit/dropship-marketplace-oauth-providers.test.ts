import { parseShopifyOfflineGrant } from "../../infrastructure/dropship-shopify-oauth-grant";
import { createHmac } from "crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DropshipError } from "../../domain/errors";
import {
  EbayDropshipOAuthProvider,
  ShopifyDropshipOAuthProvider,
} from "../../infrastructure/dropship-marketplace-oauth.providers";

const ORIGINAL_ENV = { ...process.env };

describe("EbayDropshipOAuthProvider", () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it("uses the dedicated vendor OAuth client when building eBay consent URLs", () => {
    process.env = {
      ...ORIGINAL_ENV,
      DROPSHIP_EBAY_CLIENT_ID: "dropship-ebay-client",
      DROPSHIP_EBAY_CLIENT_SECRET: "dropship-ebay-secret",
      EBAY_CLIENT_ID: undefined,
      EBAY_CLIENT_SECRET: undefined,
      EBAY_VENDOR_RUNAME: "Cardshellz_Cardshellz-dropship-oauth",
      EBAY_ENVIRONMENT: "sandbox",
    };

    const start = EbayDropshipOAuthProvider
      .fromEnv()
      .createAuthorizationUrl({ state: "state", shopDomain: null, intent: "connect" });
    const url = new URL(start.authorizationUrl);

    expect(url.origin).toBe("https://auth.sandbox.ebay.com");
    expect(url.searchParams.get("client_id")).toBe("dropship-ebay-client");
    expect(url.searchParams.get("redirect_uri")).toBe("Cardshellz_Cardshellz-dropship-oauth");
    expect(url.searchParams.get("prompt")).toBe("login");
    expect(url.searchParams.get("scope")).toContain("https://api.ebay.com/oauth/api_scope/sell.stores");
    expect(url.searchParams.toString()).not.toContain("dropship-ebay-secret");
  });

  it("requests eBay login for refresh and change-store authorizations", () => {
    process.env = {
      ...ORIGINAL_ENV,
      DROPSHIP_EBAY_CLIENT_ID: "dropship-ebay-client",
      DROPSHIP_EBAY_CLIENT_SECRET: "dropship-ebay-secret",
      EBAY_VENDOR_RUNAME: "Cardshellz_Cardshellz-dropship-oauth",
      EBAY_ENVIRONMENT: "sandbox",
    };
    const provider = EbayDropshipOAuthProvider.fromEnv();

    const changeStoreUrl = new URL(provider.createAuthorizationUrl({
      state: "state",
      shopDomain: null,
      intent: "change_store",
    }).authorizationUrl);
    const refreshUrl = new URL(provider.createAuthorizationUrl({
      state: "state",
      shopDomain: null,
      intent: "refresh_connection",
    }).authorizationUrl);

    expect(changeStoreUrl.searchParams.get("prompt")).toBe("login");
    expect(refreshUrl.searchParams.get("prompt")).toBe("login");
  });

  it("uses the eBay Store name as the connected store display name when available", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: "ebay-access-token",
        refresh_token: "ebay-refresh-token",
        expires_in: 3600,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        userId: "seller-account-123",
        username: "seller-login",
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        name: "marzcards",
        url: "https://www.ebay.com/str/marzcards",
        urlPath: "marzcards",
      }), { status: 200 }));
    const provider = new EbayDropshipOAuthProvider({
      clientId: "ebay-key",
      clientSecret: "ebay-secret",
      ruName: "Cardshellz_Cardshellz-dropship-oauth",
      environment: "sandbox",
    });

    const result = await provider.exchangeCode({
      code: "auth-code",
      shopDomain: null,
      query: {
        code: "auth-code",
        state: "signed-state",
      },
    });

    expect(result).toMatchObject({
      accessToken: "ebay-access-token",
      refreshToken: "ebay-refresh-token",
      providerEnvironment: "sandbox",
      externalAccountIdentityScheme: "provider_user_id",
      externalAccountId: "seller-account-123",
      externalDisplayName: "marzcards",
      tokenMetadata: {
        environment: "sandbox",
        identityAccountId: "seller-account-123",
        identityDisplayName: "seller-login",
        provider: "ebay",
        storeName: "marzcards",
        storeUrl: "https://www.ebay.com/str/marzcards",
        storeUrlPath: "marzcards",
      },
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://apiz.sandbox.ebay.com/commerce/identity/v1/user/",
      {
        redirect: "error",
        headers: {
          Authorization: "Bearer ebay-access-token",
          Accept: "application/json",
        },
        signal: expect.any(AbortSignal),
      },
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.sandbox.ebay.com/sell/stores/v1/store",
      expect.objectContaining({
        redirect: "error",
        headers: expect.objectContaining({
          Authorization: "Bearer ebay-access-token",
        }),
      }),
    );
  });

  it("uses the eBay apiz origin for production seller identity reads", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: "ebay-access-token",
        refresh_token: "ebay-refresh-token",
        expires_in: 3600,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        userId: "seller-account-123",
        username: "seller-login",
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        name: "marzcards",
      }), { status: 200 }));
    const provider = new EbayDropshipOAuthProvider({
      clientId: "ebay-key",
      clientSecret: "ebay-secret",
      ruName: "Cardshellz_Cardshellz-dropship-oauth",
      environment: "production",
    });

    await provider.exchangeCode({
      code: "auth-code",
      shopDomain: null,
      query: {
        code: "auth-code",
        state: "signed-state",
      },
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://apiz.ebay.com/commerce/identity/v1/user/",
      {
        redirect: "error",
        headers: {
          Authorization: "Bearer ebay-access-token",
          Accept: "application/json",
        },
        signal: expect.any(AbortSignal),
      },
    );
  });

  it("falls back to the eBay identity display name when no Store profile is available", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: "ebay-access-token",
        expires_in: 3600,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        userId: "seller-account-123",
        username: "seller-login",
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        errors: [{ errorId: 225002, message: "Store not found." }],
      }), { status: 404 }));
    const provider = new EbayDropshipOAuthProvider({
      clientId: "ebay-key",
      clientSecret: "ebay-secret",
      ruName: "Cardshellz_Cardshellz-dropship-oauth",
      environment: "sandbox",
    });

    const result = await provider.exchangeCode({
      code: "auth-code",
      shopDomain: null,
      query: {
        code: "auth-code",
        state: "signed-state",
      },
    });

    expect(result).toMatchObject({
      externalAccountId: "seller-account-123",
      externalDisplayName: "seller-login",
      tokenMetadata: {
        provider: "ebay",
        storeName: null,
        storeUrl: null,
        storeUrlPath: null,
      },
    });
  });

  it("returns explicit username-only evidence when eBay omits the stable userId", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: "ebay-access-token",
        refresh_token: "ebay-refresh-token",
        expires_in: 3600,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        username: "seller-login",
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        name: "marzcards",
      }), { status: 200 }));
    const provider = new EbayDropshipOAuthProvider({
      clientId: "ebay-key",
      clientSecret: "ebay-secret",
      ruName: "Cardshellz_Cardshellz-dropship-oauth",
      environment: "sandbox",
    });

    const result = await provider.exchangeCode({
      code: "auth-code",
      shopDomain: null,
      query: {
        code: "auth-code",
        state: "signed-state",
      },
    });

    expect(result).toMatchObject({
      externalAccountId: null,
      externalAccountIdentityScheme: null,
      providerAccountUsername: "seller-login",
      externalDisplayName: "marzcards",
      tokenMetadata: {
        identityAccountId: null,
        identityDisplayName: "seller-login",
      },
    });
  });

  it("rejects eBay OAuth identity responses with neither userId nor username", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: "ebay-access-token",
        refresh_token: "ebay-refresh-token",
        expires_in: 3600,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        name: "marzcards",
      }), { status: 200 }));
    const provider = new EbayDropshipOAuthProvider({
      clientId: "ebay-key",
      clientSecret: "ebay-secret",
      ruName: "Cardshellz_Cardshellz-dropship-oauth",
      environment: "sandbox",
    });

    await expect(provider.exchangeCode({
      code: "auth-code",
      shopDomain: null,
      query: {
        code: "auth-code",
        state: "signed-state",
      },
    })).rejects.toMatchObject({
      code: "DROPSHIP_EBAY_STABLE_ACCOUNT_ID_REQUIRED",
      context: {
        hasUsername: false,
        retryable: false,
      },
    });
  });

  it("requires either dropship-specific or shared eBay OAuth client credentials", () => {
    process.env = {
      ...ORIGINAL_ENV,
      DROPSHIP_EBAY_CLIENT_ID: undefined,
      DROPSHIP_EBAY_CLIENT_SECRET: undefined,
      EBAY_CLIENT_ID: undefined,
      EBAY_CLIENT_SECRET: undefined,
      EBAY_VENDOR_RUNAME: "Cardshellz_Cardshellz-dropship-oauth",
    };

    expect(() => EbayDropshipOAuthProvider.fromEnv()).toThrowError(DropshipError);
    expect(() => EbayDropshipOAuthProvider.fromEnv()).toThrowError("eBay OAuth environment variables are missing.");
  });
});

describe("ShopifyDropshipOAuthProvider", () => {
  const grantedScopes = "write_orders,write_products,read_publications,write_inventory,read_locations,write_merchant_managed_fulfillment_orders,read_returns";
  const offlineGrant = {
    access_token: "shopify-access-token", refresh_token: "fixture-refresh-token", expires_in: 3600, refresh_token_expires_in: 7776000,
    scope: grantedScopes,
  };
  const requestedAt = new Date("2026-05-01T00:00:00.000Z");
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it("uses the dedicated vendor OAuth client when building Shopify consent URLs", () => {
    process.env = {
      ...ORIGINAL_ENV,
      DROPSHIP_SHOPIFY_API_KEY: "dropship-shopify-key",
      DROPSHIP_SHOPIFY_API_SECRET: "dropship-shopify-secret",
      SHOPIFY_API_KEY: undefined,
      SHOPIFY_API_SECRET: undefined,
      DROPSHIP_SHOPIFY_OAUTH_REDIRECT_URI: "https://cardshellz.io/api/dropship/store-connections/oauth/callback",
    };

    const start = ShopifyDropshipOAuthProvider
      .fromEnv()
      .createAuthorizationUrl({ state: "state", shopDomain: "vendor.myshopify.com", intent: "connect" });
    const url = new URL(start.authorizationUrl);

    expect(url.origin).toBe("https://vendor.myshopify.com");
    expect(url.searchParams.get("client_id")).toBe("dropship-shopify-key");
    expect(url.searchParams.get("scope")).toBe(grantedScopes);
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://cardshellz.io/api/dropship/store-connections/oauth/callback",
    );
    expect(url.searchParams.toString()).not.toContain("dropship-shopify-secret");
  });

  it("keeps the shared staff callback out of the vendor authorization URL", () => {
    process.env = {
      DROPSHIP_SHOPIFY_API_KEY: "vendor-key", DROPSHIP_SHOPIFY_API_SECRET: "vendor-secret",
      SHOPIFY_API_KEY: "shared-key", SHOPIFY_API_SECRET: "shared-secret",
      SHOPIFY_OAUTH_REDIRECT_URI: "https://staff.example.test/api/shopify/oauth/callback",
    };
    const provider = ShopifyDropshipOAuthProvider.fromEnv();
    const start = provider.createAuthorizationUrl({ state: "state", shopDomain: "vendor.myshopify.com", intent: "connect" });
    const params = new URL(start.authorizationUrl).searchParams;
    expect(params.get("client_id")).toBe("vendor-key");
    expect(params.get("redirect_uri")).toBe("https://cardshellz.io/api/dropship/store-connections/oauth/callback");
    expect(process.env.SHOPIFY_OAUTH_REDIRECT_URI).toBe("https://staff.example.test/api/shopify/oauth/callback");
  });

  it.each([
    { DROPSHIP_SHOPIFY_API_KEY: undefined },
    { DROPSHIP_SHOPIFY_API_SECRET: undefined },
    { DROPSHIP_SHOPIFY_API_KEY: "shared" },
    { DROPSHIP_SHOPIFY_API_SECRET: "secret" },
    { DROPSHIP_SHOPIFY_WEBHOOK_SECRET: "different" },
    { DROPSHIP_PORTAL_URL: "https://vendor.test/path" },
    { DROPSHIP_PORTAL_URL: "https://user@vendor.test" },
    { DROPSHIP_PORTAL_URL: "http://vendor.test" },
    { DROPSHIP_PORTAL_URL: "invalid" },
    { DROPSHIP_SHOPIFY_OAUTH_REDIRECT_URI: "https://cardshellz.io/api/shopify/oauth/callback" },
    { DROPSHIP_SHOPIFY_OAUTH_REDIRECT_URI: "https://other.test/api/dropship/store-connections/oauth/callback" },
    { DROPSHIP_SHOPIFY_OAUTH_REDIRECT_URI: "https://cardshellz.io/api/dropship/store-connections/oauth/callback?x=1" },
    { DROPSHIP_REQUIRE_SANDBOX: "true", DROPSHIP_SANDBOX_ORIGIN: "https://isolated.example.test" },
  ])("prevents consent with an invalid portal, callback or client pair %#", settings => {
    process.env = {
      DROPSHIP_SHOPIFY_API_KEY: "vendor-key", DROPSHIP_SHOPIFY_API_SECRET: "vendor-secret",
      SHOPIFY_API_KEY: "shared", SHOPIFY_API_SECRET: "secret", ...settings,
    };
    expect(() => ShopifyDropshipOAuthProvider.fromEnv()).toThrowError(DropshipError);
  });

  it("refuses the shared app alone even when vendor Shopify connections are enabled", () => {
    process.env = {
      ...ORIGINAL_ENV,
      DROPSHIP_SHOPIFY_API_KEY: undefined,
      DROPSHIP_SHOPIFY_API_SECRET: undefined,
      DROPSHIP_SHOPIFY_ENABLED: "true",
      SHOPIFY_API_KEY: "club",
      SHOPIFY_API_SECRET: "club-secret",
      DROPSHIP_SHOPIFY_OAUTH_REDIRECT_URI: "https://cardshellz.io/api/dropship/store-connections/oauth/callback",
    };

    expect(() => ShopifyDropshipOAuthProvider.fromEnv()).toThrowError(DropshipError);
    expect(() => ShopifyDropshipOAuthProvider.fromEnv()).toThrowError("Configure a dedicated Shopify vendor app");
  });

  it("rejects Shopify OAuth callbacks without an HMAC before exchanging tokens", async () => {
    const provider = new ShopifyDropshipOAuthProvider({
      apiKey: "shopify-key",
      apiSecret: "shopify-secret",
      redirectUri: "https://cardshellz.io/api/dropship/store-connections/oauth/callback",
    });

    await expect(provider.exchangeCode({
      code: "auth-code",
      shopDomain: "vendor.myshopify.com",
      query: {
        code: "auth-code",
        shop: "vendor.myshopify.com",
        state: "signed-state",
      },
    })).rejects.toMatchObject({
      code: "DROPSHIP_SHOPIFY_HMAC_REQUIRED",
    });
  });

  it("rejects Shopify OAuth callbacks with an invalid HMAC before exchanging tokens", async () => {
    const provider = new ShopifyDropshipOAuthProvider({
      apiKey: "shopify-key",
      apiSecret: "shopify-secret",
      redirectUri: "https://cardshellz.io/api/dropship/store-connections/oauth/callback",
    });

    await expect(provider.exchangeCode({
      code: "auth-code",
      shopDomain: "vendor.myshopify.com",
      query: {
        code: "auth-code",
        hmac: "bad-signature",
        shop: "vendor.myshopify.com",
        state: "signed-state",
      },
    })).rejects.toMatchObject({
      code: "DROPSHIP_SHOPIFY_HMAC_INVALID",
    });
  });

  it.each([
    undefined, "", "read_orders", grantedScopes.replace("write_products", "read_products"),
    grantedScopes + ",", grantedScopes.replace("read_locations", "read_locations_extra"),
    ...grantedScopes.split(",").map(missing => grantedScopes.split(",").filter(value => value !== missing).join(",")),
  ])("refuses missing, malformed and partial permissions before using the token (%#)", async scope => {
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ...offlineGrant, scope }));
    const provider = new ShopifyDropshipOAuthProvider({
      apiKey: "fixture", apiSecret: "fixture-secret", redirectUri: "https://example.invalid",
    }, transport);
    const signed = { code: "auth-code", state: "state", shop: "vendor.myshopify.com" };
    await expect(provider.exchangeCode({
      code: signed.code, shopDomain: signed.shop, query: { ...signed, hmac: signShopifyOAuthQuery(signed, "fixture-secret") },
    })).rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_TOKEN_EXCHANGE_FAILED", context: { retryable: false } });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    { refresh_token: undefined }, { refresh_token: "" }, { refresh_token: offlineGrant.access_token },
    { expires_in: undefined }, { expires_in: 0 }, { expires_in: Number.MAX_SAFE_INTEGER }, { expires_in: "3600" },
    { refresh_token_expires_in: null }, { refresh_token_expires_in: -1 }, { refresh_token_expires_in: 1.5 },
    { associated_user: { id: 5 } }, { error: "private provider error" },
  ])("rejects incomplete, online, or malformed offline grants (%#)", overrides => {
    expect(() => parseShopifyOfflineGrant({ ...offlineGrant, ...overrides }, requestedAt))
      .toThrow("Shopify did not grant");
  });

  it("accepts matching write grants for requested read scopes", () => {
    const scope = grantedScopes.replace("read_returns", "write_returns").replace("read_locations", "write_locations");
    expect(parseShopifyOfflineGrant({ ...offlineGrant, scope }, requestedAt).scope).toBe(scope);
  });

  it("rejects credentials that expired during provider verification", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ...offlineGrant, expires_in: 1 }))
      .mockResolvedValueOnce(Response.json({ data: {
        shop: { id: "gid://shopify/Shop/1", myshopifyDomain: "vendor.myshopify.com", plan: { partnerDevelopment: true } },
      } }));
    const now = vi.fn().mockReturnValueOnce(requestedAt).mockReturnValueOnce(new Date(requestedAt.getTime() + 1000));
    const provider = new ShopifyDropshipOAuthProvider({
      apiKey: "fixture", apiSecret: "fixture-secret", redirectUri: "https://example.invalid",
    }, transport, { now });
    const signed = { code: "auth-code", state: "state", shop: "vendor.myshopify.com" };
    await expect(provider.exchangeCode({
      code: signed.code, shopDomain: signed.shop, query: { ...signed, hmac: signShopifyOAuthQuery(signed, "fixture-secret") },
    })).rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_TOKEN_EXCHANGE_FAILED" });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])("records the verified development flag (%s) after a signed callback", async partnerDevelopment => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json(offlineGrant),
    ).mockResolvedValueOnce(Response.json({ data: {
      shop: { id: "gid://shopify/Shop/9007199254740993", myshopifyDomain: "vendor.myshopify.com", plan: { partnerDevelopment } },
    } }));
    const provider = new ShopifyDropshipOAuthProvider({
      apiKey: "shopify-key",
      apiSecret: "shopify-secret",
      redirectUri: "https://cardshellz.io/api/dropship/store-connections/oauth/callback",
    }, fetchMock, { now: () => requestedAt });
    const signedQuery = {
      code: "auth-code",
      host: "admin.shopify.com/store/vendor",
      shop: "vendor.myshopify.com",
      state: "signed-state",
      timestamp: "1777982400",
    };
    const hmac = signShopifyOAuthQuery(signedQuery, "shopify-secret");

    const result = await provider.exchangeCode({
      code: "auth-code",
      shopDomain: "vendor.myshopify.com",
      query: {
        ...signedQuery,
        hmac,
      },
    });

    expect(result).toMatchObject({
      accessToken: "shopify-access-token",
      refreshToken: offlineGrant.refresh_token,
      accessTokenExpiresAt: new Date("2026-05-01T01:00:00.000Z"),
      refreshTokenExpiresAt: new Date("2026-07-30T00:00:00.000Z"),
      externalAccountId: "9007199254740993",
      externalAccountIdentityScheme: "provider_user_id",
      externalDisplayName: "vendor.myshopify.com",
      tokenMetadata: {
        provider: "shopify",
        partnerDevelopment,
        clientId: "shopify-key",
        scope: grantedScopes,
      },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://vendor.myshopify.com/admin/oauth/access_token",
      expect.objectContaining({ method: "POST", redirect: "error" }),
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ expiring: 1 });
    expect(fetchMock).toHaveBeenNthCalledWith(2, "https://vendor.myshopify.com/admin/api/2026-04/graphql.json",
      expect.objectContaining({ method: "POST", redirect: "error",
        headers: expect.objectContaining({ "X-Shopify-Access-Token": "shopify-access-token" }),
        body: expect.stringContaining("shop { id myshopifyDomain plan { partnerDevelopment } }") }));
  });

  it.each([
    { id: "gid://shopify/Shop/10", myshopifyDomain: "other.myshopify.com", plan: { partnerDevelopment: false } },
    { id: "gid://shopify/Product/10", myshopifyDomain: "vendor.myshopify.com", plan: { partnerDevelopment: false } },
    { id: "gid://shopify/Shop/0", myshopifyDomain: "vendor.myshopify.com", plan: { partnerDevelopment: false } },
    { id: "gid://shopify/Shop/10", myshopifyDomain: "vendor.myshopify.com" },
    { id: "gid://shopify/Shop/10", myshopifyDomain: "vendor.myshopify.com", plan: { partnerDevelopment: "false" } },
    null,
  ])("refuses unverified Shopify identity %j", async shop => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(offlineGrant))
      .mockResolvedValueOnce(Response.json({ data: { shop } }));
    const provider = new ShopifyDropshipOAuthProvider({
      apiKey: "test", apiSecret: "test", redirectUri: "https://example.invalid",
    }, fetchMock);
    const signed = { code: "auth-code", state: "state", shop: "vendor.myshopify.com" };
    await expect(provider.exchangeCode({
      code: signed.code, shopDomain: signed.shop, query: { ...signed, hmac: signShopifyOAuthQuery(signed, "test") },
    })).rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_SHOP_IDENTITY_INVALID" });
  });
});

function signShopifyOAuthQuery(query: Record<string, string>, apiSecret: string): string {
  const message = Object.entries(query)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  return createHmac("sha256", apiSecret).update(message).digest("hex");
}
