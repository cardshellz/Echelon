import { describe, expect, it, vi } from "vitest";
import type { DropshipMarketplaceStoreCredentials } from "../../infrastructure/dropship-marketplace-credentials";
import { assertShopifyOperationalStore, assertShopifyWriteAllowed } from "../../infrastructure/dropship-shopify-write-guard";

const now = new Date("2026-12-22T12:00:00Z");
const shopDomain = "vendor.myshopify.com";
const shopId = "9007199254740993";
const env = { DROPSHIP_SHOPIFY_TEST_STORE: `2:${shopDomain}:${shopId}` };
const sandbox = {
  DROPSHIP_REQUIRE_SANDBOX: "true",
  DROPSHIP_SHOPIFY_SANDBOX_SHOPS: `${shopDomain}:${shopId},second.myshopify.com:20`,
};
const grant: DropshipMarketplaceStoreCredentials = {
  vendorId: 2, storeConnectionId: 4, platform: "shopify", shopDomain, status: "connected",
  providerEnvironment: "production", externalAccountId: shopId, externalAccountVerifiedAt: now,
  externalAccountIdentityScheme: "provider_user_id", externalDisplayName: null,
  config: { tokenMetadata: { partnerDevelopment: true } },
  accessToken: "fixture", accessTokenRef: "fixture-ref", accessTokenExpiresAt: null,
  refreshToken: null, refreshTokenRef: null, refreshTokenExpiresAt: null,
};
const shop = { id: `gid://shopify/Shop/${shopId}`, myshopifyDomain: shopDomain, plan: { partnerDevelopment: true } };
const invalid = { code: "DROPSHIP_SHOPIFY_WRITE_TARGET_INVALID", context: { retryable: false } };

describe("Shopify write guard", () => {
  it.each([env, sandbox])("checks current development status for each write using the same grant (%#)", async environment => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { shop } }))
      .mockResolvedValueOnce(Response.json({ data: { shop: { ...shop, plan: { partnerDevelopment: false } } } }));
    const options = { env: environment, now, fetchImpl };
    await assertShopifyWriteAllowed(grant, options);
    await expect(assertShopifyWriteAllowed(grant, options)).rejects.toMatchObject(invalid);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(url).toBe(`https://${shopDomain}/admin/api/2026-04/graphql.json`);
      expect(init).toMatchObject({ redirect: "error", headers: { "X-Shopify-Access-Token": grant.accessToken } });
      expect(JSON.parse(String(init?.body)).query).toMatch(/^query .*id myshopifyDomain plan \{ partnerDevelopment/);
    }
  });

  it.each([
    { vendorId: 3 }, { shopDomain: "other.myshopify.com" }, { externalAccountId: "123" },
    { config: {} }, { config: { tokenMetadata: { partnerDevelopment: false } } },
    { config: { tokenMetadata: { partnerDevelopment: "true" } } },
    { accessTokenExpiresAt: now }, { externalAccountVerifiedAt: null }, { status: "disconnected" },
    { externalAccountIdentityScheme: null }, { accessTokenRef: "" },
  ])("fails closed on conflicting local evidence before sending credentials (%#)", async patch => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(assertShopifyWriteAllowed({ ...grant, ...patch }, { fetchImpl, now, env })).rejects.toMatchObject(invalid);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([{}, { DROPSHIP_SHOPIFY_TEST_STORE: "3:other.myshopify.com:123" }])(
    "never treats a former development grant as live after pin removal or replacement (%#)", async environment => {
      const fetchImpl = vi.fn<typeof fetch>();
      await expect(assertShopifyWriteAllowed(grant, { fetchImpl, now, env: environment })).rejects.toMatchObject(invalid);
      expect(() => assertShopifyOperationalStore(grant, environment)).toThrow();
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each([
    { id: "gid://shopify/Shop/2" }, { myshopifyDomain: "other.myshopify.com" }, { plan: null },
    { plan: { partnerDevelopment: "true" } },
  ])("denies incomplete or mismatched Shopify identity (%#)", async patch => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: { shop: { ...shop, ...patch } } }));
    await expect(assertShopifyWriteAllowed(grant, { fetchImpl, now, env })).rejects.toMatchObject(invalid);
  });

  it("stops after a successful read if the configured development pin was removed during the request", async () => {
    const environment: NodeJS.ProcessEnv = { ...env };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
      delete environment.DROPSHIP_SHOPIFY_TEST_STORE;
      return Response.json({ data: { shop } });
    });
    await expect(assertShopifyWriteAllowed(grant, { env: environment, now, fetchImpl })).rejects.toMatchObject(invalid);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps sandbox authorization scoped to the exact verified shop and blocks shared-site operations", () => {
    expect(() => assertShopifyOperationalStore(grant, sandbox)).not.toThrow();
    expect(() => assertShopifyOperationalStore({ ...grant, externalAccountId: "20" }, sandbox)).toThrow();
    expect(() => assertShopifyOperationalStore(grant, env)).toThrow();
    expect(() => assertShopifyOperationalStore({ ...grant, config: {} }, env)).toThrow();
  });

  it.each([{}, { tokenMetadata: { partnerDevelopment: false } }])(
    "avoids an extra call for unrelated legacy or production grants (%#)", async config => {
      const fetchImpl = vi.fn<typeof fetch>();
      const live = { ...grant, vendorId: 3, shopDomain: "other.myshopify.com", externalAccountId: "123", config };
      expect(() => assertShopifyOperationalStore(live, env)).not.toThrow();
      await assertShopifyWriteAllowed(live, { env, now, fetchImpl });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );
});
