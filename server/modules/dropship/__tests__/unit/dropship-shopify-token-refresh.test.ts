import { describe, expect, it, vi } from "vitest";
import type { DropshipMarketplaceStoreCredentials } from "../../infrastructure/dropship-marketplace-credentials";
import { SHOPIFY_VENDOR_SCOPES } from "../../infrastructure/dropship-shopify-oauth-grant";
import { refreshShopifyOfflineGrant, shopifyRefreshDue } from "../../infrastructure/dropship-shopify-token-refresh";

const now = new Date("2026-12-01T12:00:00Z");
const env = { NODE_ENV: "test", DROPSHIP_SHOPIFY_API_KEY: "app", DROPSHIP_SHOPIFY_API_SECRET: "fixture-secret" };
const metadata = { clientId: "app", provider: "shopify", partnerDevelopment: true };
const grant: DropshipMarketplaceStoreCredentials = {
  platform: "shopify", vendorId: 10, storeConnectionId: 11, providerEnvironment: "production",
  status: "connected", shopDomain: "fixture.myshopify.com", externalAccountIdentityScheme: "provider_user_id",
  externalAccountId: "321", externalAccountVerifiedAt: now, externalDisplayName: null,
  config: { tokenMetadata: metadata }, accessToken: "access", accessTokenRef: "first", accessTokenExpiresAt: now,
  refreshToken: "rotate", refreshTokenRef: "second", refreshTokenExpiresAt: new Date(now.getTime() + 3600000),
};

describe("Shopify offline grant rotation", () => {
  it("leaves legacy grants, other platforms and unexpired tokens alone", () => {
    expect(shopifyRefreshDue({ ...grant, platform: "ebay" }, now)).toBe(false);
    expect(shopifyRefreshDue({ ...grant, accessTokenExpiresAt: null, refreshToken: null, refreshTokenRef: null }, now)).toBe(false);
    expect(shopifyRefreshDue({ ...grant, accessTokenExpiresAt: grant.refreshTokenExpiresAt }, now)).toBe(false);
    expect(shopifyRefreshDue(grant, now)).toBe(true);
    expect(shopifyRefreshDue({ ...grant, accessTokenExpiresAt: new Date(now.getTime() + 1) }, now)).toBe(true);
  });

  it("requests only the bound shop and refuses redirects", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      access_token: "rotated", refresh_token: "replacement", expires_in: 3600, refresh_token_expires_in: 7200,
      scope: SHOPIFY_VENDOR_SCOPES.join(","),
    }));
    const result = await refreshShopifyOfflineGrant(grant, { env, now: () => now, fetchImpl });
    expect(result.refreshTokenExpiresAt.getTime()).toBe(now.getTime() + 7200000);
    const [url, request] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://fixture.myshopify.com/admin/oauth/access_token");
    expect(request).toMatchObject({ method: "POST", redirect: "error", signal: expect.any(AbortSignal) });
    expect(Object.fromEntries(request?.body as URLSearchParams)).toEqual({
      grant_type: "refresh_token", client_id: "app", client_secret: "fixture-secret", refresh_token: "rotate",
    });
  });

  it.each([
    { status: "paused" }, { status: "disconnected" }, { status: "needs_reauth" },
    { externalAccountIdentityScheme: null }, { externalAccountVerifiedAt: null }, { providerEnvironment: "sandbox" },
    { refreshTokenExpiresAt: now }, { refreshTokenExpiresAt: null }, { refreshToken: null }, { refreshTokenRef: null },
    { shopDomain: "fixture.myshopify.com.evil.example" }, { shopDomain: "shop@fixture.myshopify.com" },
    { shopDomain: "fixture.myshopify.com/other" }, { config: { tokenMetadata: { ...metadata, clientId: "wrong" } } },
  ])("refuses unsafe or unavailable grants before sending (%#)", async overrides => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(refreshShopifyOfflineGrant({ ...grant, ...overrides }, { env, now: () => now, fetchImpl }))
      .rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_REAUTH_REQUIRED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps nonproduction fixtures off the network and enforces development shop identity", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(refreshShopifyOfflineGrant(grant, { env, now: () => now })).rejects.toThrow();
    await expect(refreshShopifyOfflineGrant(grant, {
      env: { ...env, DROPSHIP_SHOPIFY_TEST_STORE: "10:fixture.myshopify.com:322" }, now: () => now, fetchImpl,
    })).rejects.toThrow();
    await expect(refreshShopifyOfflineGrant(grant, {
      env: { ...env, DROPSHIP_REQUIRE_SANDBOX: "true" }, now: () => now, fetchImpl,
    })).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 429, 500])("does not expose provider bodies on HTTP %i", async status => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("fixture-secret", { status }));
    const failure = await refreshShopifyOfflineGrant(grant, { env, now: () => now, fetchImpl }).catch(error => error);
    expect(failure.context.retryable).toBe(status === 429 || status === 500);
    expect(JSON.stringify(failure)).not.toContain("fixture-secret");
  });
});
