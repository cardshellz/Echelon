import { describe, expect, it, vi } from "vitest";
import type { DropshipMarketplaceStoreCredentials } from "../../infrastructure/dropship-marketplace-credentials";
import { verifyShopifyTestOrder } from "../../infrastructure/dropship-shopify-test-order-verifier";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));

const now = new Date("2026-12-01T00:00:00Z");
const shopDomain = "fixture.myshopify.com";
const orderGid = "gid://shopify/Order/12";
const store = {
  vendorId: 1, storeConnectionId: 2, platform: "shopify", status: "connected", setupStatus: "ready",
  partnerDevelopment: true, shopDomain, externalAccountId: "9", accessTokenRef: "fixture-ref",
} as const;
const grant: DropshipMarketplaceStoreCredentials = {
  ...store, externalDisplayName: null, providerEnvironment: "production", externalAccountIdentityScheme: "provider_user_id",
  externalAccountVerifiedAt: now, config: { tokenMetadata: { partnerDevelopment: true } },
  accessToken: "fixture", accessTokenExpiresAt: null, refreshToken: null, refreshTokenRef: null, refreshTokenExpiresAt: null,
};
const shop = { id: "gid://shopify/Shop/9", myshopifyDomain: shopDomain, plan: { partnerDevelopment: true } };
const first = {
  id: "9007199254740993", admin_graphql_api_id: "gid://shopify/LineItem/9007199254740993",
  product_id: 33, variant_id: 44, sku: "ABC.ops", quantity: 2,
};
const second = { id: 14, sku: null, quantity: 1 };
const order = {
  id: 12, admin_graphql_api_id: orderGid, test: true, financial_status: "paid", cancelled_at: null,
  line_items: [first, second],
};
const node = {
  id: first.admin_graphql_api_id, sku: first.sku, quantity: 2, currentQuantity: 2,
  product: { id: "gid://shopify/Product/33" }, variant: { id: "gid://shopify/ProductVariant/44" },
};
const other = { id: "gid://shopify/LineItem/14", sku: null, quantity: 1, currentQuantity: 1, product: null, variant: null };
const lineItems = { pageInfo: { hasNextPage: false }, nodes: [other, node] };
const observed = { id: orderGid, test: true, cancelledAt: null, displayFinancialStatus: "PAID", lineItems };
const invalid = { code: "DROPSHIP_SANDBOX_ORDER_INVALID" };
const unavailable = { code: "DROPSHIP_SANDBOX_ORDER_CHECK_UNAVAILABLE" };

function harness(adminOrder: unknown = observed, adminShop: unknown = shop) {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: { order: adminOrder, shop: adminShop } }));
  const loadForStoreConnection = vi.fn(async () => grant);
  const input = {
    store, shopDomain, shopId: "9", orderGid, order, clock: { now: () => now }, env: {},
    reader: { fetchImpl, credentials: { loadForStoreConnection } },
  };
  return { input, loadForStoreConnection, fetchImpl };
}

describe("Shopify development test order ownership", () => {
  it("reads once under the selected grant and returns only verified lines regardless of ordering", async () => {
    const { input, loadForStoreConnection, fetchImpl } = harness();
    await expect(verifyShopifyTestOrder(input)).resolves.toEqual({
      lines: [{ sku: null, quantity: 1 }, { sku: first.sku, quantity: 2 }],
    });
    expect(loadForStoreConnection).toHaveBeenCalledWith({ vendorId: 1, storeConnectionId: 2, platform: "shopify" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://fixture.myshopify.com/admin/api/2026-04/graphql.json");
    expect(options?.redirect).toBe("error");
    const { query, variables } = JSON.parse(String(options?.body));
    expect(variables).toEqual({ id: orderGid });
    expect(query.replace(/\s+/g, " ").trim()).toMatch(/^query .*partnerDevelopment.*test cancelledAt displayFinancialStatus.*hasNextPage.*currentQuantity/);
  });

  it.each([
    { test: false }, { test: "true" }, { test: undefined }, { cancelled_at: "now" }, { financial_status: "partially_paid" },
    { id: undefined, admin_graphql_api_id: undefined }, { id: 13 }, { line_items: [] },
    { line_items: [first, first] }, { line_items: Array(101).fill(first) },
    ...[{ id: 4 }, { id: Number.MAX_SAFE_INTEGER + 1 }, { sku: "" }, { sku: " ABC.ops" },
      { quantity: 0 }, { quantity: "2" }, { quantity: Number.MAX_SAFE_INTEGER + 1 }, { current_quantity: 1 },
    ].map(fields => ({ line_items: [{ ...first, ...fields }, second] })),
  ])("denies ambiguous signed input before opening credentials (%#)", async fields => {
    const { input, loadForStoreConnection } = harness();
    await expect(verifyShopifyTestOrder({ ...input, order: { ...order, ...fields } })).rejects.toMatchObject(invalid);
    expect(loadForStoreConnection).not.toHaveBeenCalled();
  });

  it.each([
    { id: "gid://shopify/Order/13" }, { test: false }, { test: undefined }, { cancelledAt: "now" },
    { displayFinancialStatus: "PARTIALLY_PAID" }, { lineItems: { ...lineItems, pageInfo: { hasNextPage: true } } },
    ...[[node], [node, node], [node, other, other], [node, { ...other, sku: "" }]].map(nodes => ({
      lineItems: { ...lineItems, nodes },
    })),
    ...[{ id: "gid://shopify/LineItem/15" }, { sku: "abc.ops" }, { quantity: 1 }, { currentQuantity: 1 },
      { variant: null }, { product: { id: "gid://shopify/Product/34" } },
    ].map(fields => ({ lineItems: { ...lineItems, nodes: [other, { ...node, ...fields }] } })),
  ])("rejects incomplete or stale order evidence (%#)", async fields => {
    await expect(verifyShopifyTestOrder(harness({ ...observed, ...fields }).input)).rejects.toMatchObject(invalid);
  });

  it.each([{ plan: { partnerDevelopment: false } }, { id: "gid://shopify/Shop/10" }, { myshopifyDomain: "other.myshopify.com" }])(
    "rejects another or upgraded shop (%#)", async fields => {
      await expect(verifyShopifyTestOrder(harness(observed, { ...shop, ...fields }).input)).rejects.toMatchObject(invalid);
    },
  );

  it("rejects a live connection and a rotated grant before transport", async () => {
    const { input, loadForStoreConnection, fetchImpl } = harness();
    await expect(verifyShopifyTestOrder({ ...input, store: { ...store, partnerDevelopment: false } })).rejects.toMatchObject(invalid);
    expect(loadForStoreConnection).not.toHaveBeenCalled();
    loadForStoreConnection.mockResolvedValue({ ...grant, accessTokenRef: "replacement" });
    await expect(verifyShopifyTestOrder(input)).rejects.toMatchObject(unavailable);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("defers even a partial GraphQL success with errors", async () => {
    const { input, fetchImpl } = harness();
    fetchImpl.mockResolvedValue(Response.json({ data: { order: observed, shop }, errors: [{ message: "throttled" }] }));
    await expect(verifyShopifyTestOrder(input)).rejects.toMatchObject(unavailable);
  });
});
