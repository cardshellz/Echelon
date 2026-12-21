import { describe, expect, it, vi } from "vitest";
import type { DropshipMarketplaceStoreCredentials } from "../../infrastructure/dropship-marketplace-credentials";
import { ShopifyDropshipReturnIntakeProvider } from "../../infrastructure/dropship-shopify-return-intake.provider";

const request = {
  connection: { vendorId: 10, storeConnectionId: 22, lastReturnSyncAt: null },
  since: new Date("2026-10-01T00:00:00Z"),
  until: new Date("2026-10-02T00:00:00Z"),
};

function fixture(overrides: Partial<DropshipMarketplaceStoreCredentials> = {}) {
  const credential: DropshipMarketplaceStoreCredentials = {
    vendorId: 10, storeConnectionId: 22, platform: "shopify", status: "connected",
    shopDomain: "stage0-fixture.myshopify.com", externalAccountId: "stage0-fixture.myshopify.com",
    providerEnvironment: null, externalAccountIdentityScheme: null, externalAccountVerifiedAt: null,
    externalDisplayName: null, config: { apiVersion: "2026-04" },
    accessToken: "fixture", accessTokenRef: "fixture-ref", accessTokenExpiresAt: null,
    refreshToken: null, refreshTokenRef: null, refreshTokenExpiresAt: null,
    ...overrides,
  };
  const repository = {
    loadForStoreConnection: vi.fn(async () => credential),
    replaceTokens: vi.fn(async () => credential),
  };
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
    data: { returns: { nodes: [], pageInfo: { hasNextPage: false } } },
  }));
  return { repository, fetchImpl, provider: new ShopifyDropshipReturnIntakeProvider(repository, fetchImpl) };
}

describe("Shopify return polling credential scope", () => {
  it.each([
    { vendorId: 0 },
    { vendorId: Number.MAX_SAFE_INTEGER + 1 },
    { storeConnectionId: -1 },
    { storeConnectionId: 1.5 },
  ])("refuses an invalid owner before opening credentials (%o)", async overrides => {
    const { provider, repository, fetchImpl } = fixture();
    const connection = { ...request.connection, ...overrides };
    await expect(provider.fetchReturns({ ...request, connection })).rejects.toMatchObject({
      code: "DROPSHIP_SHOPIFY_CREDENTIAL_OWNER_INVALID",
    });
    expect(repository.loadForStoreConnection).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [{ vendorId: 11 }, "DROPSHIP_SHOPIFY_CREDENTIAL_OWNER_MISMATCH"],
    [{ storeConnectionId: 23 }, "DROPSHIP_SHOPIFY_CREDENTIAL_OWNER_MISMATCH"],
    [{ platform: "ebay" }, "DROPSHIP_SHOPIFY_CREDENTIAL_PLATFORM_MISMATCH"],
    [{ shopDomain: "  " }, "DROPSHIP_SHOPIFY_SHOP_DOMAIN_REQUIRED"],
  ] as const)("refuses an unrelated or incomplete credential (%o)", async (overrides, code) => {
    const { provider, fetchImpl, repository } = fixture(overrides);
    await expect(provider.fetchReturns(request)).rejects.toMatchObject({ code, context: { retryable: false } });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(repository.replaceTokens).not.toHaveBeenCalled();
  });

  it("requests only the intended vendor and store and reads one page", async () => {
    const { provider, fetchImpl, repository } = fixture();
    await expect(provider.fetchReturns(request)).resolves.toEqual({ drafts: [], ignored: 0 });
    expect(repository.loadForStoreConnection).toHaveBeenCalledExactlyOnceWith({
      vendorId: 10, storeConnectionId: 22, platform: "shopify",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe("https://stage0-fixture.myshopify.com/admin/api/2026-04/graphql.json");
  });
});
