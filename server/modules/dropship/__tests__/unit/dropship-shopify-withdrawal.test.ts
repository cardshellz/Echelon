import { describe, expect, it, vi } from "vitest";
import type { WithdrawalTarget } from "../../application/dropship-withdrawal-provider";
import type { DropshipMarketplaceStoreCredentials } from "../../infrastructure/dropship-marketplace-credentials";
import { ShopifyWithdrawalProvider } from "../../infrastructure/dropship-shopify-withdrawal.provider";

const now = new Date("2026-10-15T00:00:00Z");
const since = new Date("2026-10-12T00:00:00Z");
const target = {
  platform: "shopify", environment: "production", vendorId: 2, storeConnectionId: 4, productId: 5,
  productVariantId: 6, listingId: 8, lastPushJobId: 9, lastPushJobItemId: 10, shopDomain: "vendor.myshopify.com",
  accountId: "9007199254740993", sku: "CARD-1", marketplaceId: null, verifyOnly: false,
  externalListingId: "gid://shopify/Product/20", externalOfferId: "gid://shopify/ProductVariant/21",
} satisfies WithdrawalTarget;
const credential: DropshipMarketplaceStoreCredentials = {
  platform: "shopify", vendorId: 2, storeConnectionId: 4, providerEnvironment: "production", config: {},
  status: "connected", shopDomain: target.shopDomain, externalAccountId: target.accountId,
  externalAccountIdentityScheme: "provider_user_id", externalAccountVerifiedAt: since, externalDisplayName: null,
  accessToken: "fixture", accessTokenRef: "fixture-ref", accessTokenExpiresAt: null,
  refreshToken: null, refreshTokenRef: null, refreshTokenExpiresAt: null,
};
const shop = { id: "gid://shopify/Shop/9007199254740993", myshopifyDomain: target.shopDomain };
const variant = { id: target.externalOfferId, sku: target.sku };
const marker = { type: "single_line_text_field", value: "8" };
const published = { count: 1, precision: "EXACT" };
const active = {
  status: "ACTIVE", id: target.externalListingId, listing: marker, published, includingFuture: published,
  push: { ...marker, value: "dropship-listing-push:job:9:10" },
  variants: { nodes: [variant], pageInfo: { hasNextPage: false } },
};
const draft = { ...active, status: "DRAFT" };
const success = { data: { productUpdate: { product: { id: target.externalListingId, status: "DRAFT" }, userErrors: [] } } };
const view = (product: unknown = active) => ({ data: { shop, product } });

function harness(...responses: unknown[]) {
  const credentials = { loadForStoreConnection: vi.fn().mockResolvedValue(credential) };
  const authorize = vi.fn(async () => true);
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    if (!responses.length) throw new Error("No fixture for unexpected request");
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : Response.json(response);
  });
  const provider = new ShopifyWithdrawalProvider({ credentials, fetchImpl, now: () => now, env: {} });
  const bodies = () => fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  return { provider, authorize, fetchImpl, credentials, bodies };
}

describe("Shopify withdrawal", () => {
  it.each(["ACTIVE", "UNLISTED"])("authorizes one status-only mutation for %s, then independently verifies", async status => {
    const { provider, authorize, fetchImpl, bodies } = harness(view({ ...active, status }), success, view(draft));
    expect(await provider.withdraw(target, authorize)).toEqual({
      kind: "confirmed", code: "SHOPIFY_OFF_SALE_PUBLICATIONS_RETAINED",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(url).toBe("https://vendor.myshopify.com/admin/api/2026-04/graphql.json");
      expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { "X-Shopify-Access-Token": "fixture" } });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
    const [pre, write, post] = bodies();
    expect(pre).toEqual(post);
    expect(pre.variables).toEqual({ id: target.externalListingId });
    expect(pre.query).toContain("variants(first: 2)");
    expect(pre.query).toContain('namespace: "cardshellz_dropship", key: "listing_id"');
    expect(pre.query).toContain("resourcePublicationsCount(onlyPublished: false)");
    expect(write.variables).toEqual({ product: { id: target.externalListingId, status: "DRAFT" } });
    expect(write.query).toContain("productUpdate(product: $product)");
    expect(JSON.stringify(bodies())).not.toMatch(/delete|inventory|orderCancel|productSet/i);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorize.mock.invocationCallOrder[0]).toBeGreaterThan(fetchImpl.mock.invocationCallOrder[0]);
    expect(authorize.mock.invocationCallOrder[0]).toBeLessThan(fetchImpl.mock.invocationCallOrder[1]);
  });

  it.each([
    { sku: " " }, { listingId: 0 }, { productVariantId: Number.MAX_SAFE_INTEGER + 1 }, { lastPushJobId: null },
    { lastPushJobItemId: undefined }, { externalListingId: "20" }, { externalOfferId: "gid://shopify/Product/21" },
    { accountId: "vendor.myshopify.com" }, { shopDomain: "a.myshopify.com/evil" }, { shopDomain: "a.myshopify.com.invalid" },
  ])("rejects invalid target %j without loading secrets", async patch => {
    const { provider, authorize, credentials } = harness();
    expect((await provider.withdraw({ ...target, ...patch }, authorize)).kind).toBe("review");
    expect(credentials.loadForStoreConnection).not.toHaveBeenCalled();
  });

  it.each([
    { vendorId: 3 }, { storeConnectionId: 3 }, { shopDomain: "other.myshopify.com" }, { status: "disconnected" },
    { externalAccountIdentityScheme: null }, { externalAccountVerifiedAt: null }, { externalAccountId: "9007199254740992" },
    { providerEnvironment: "sandbox" }, { accessToken: "bad\nheader" }, { accessTokenExpiresAt: now },
    { config: { apiVersion: "2025-07" } },
  ])("rejects invalid credential %j without network", async patch => {
    const { provider, authorize, credentials, fetchImpl } = harness();
    credentials.loadForStoreConnection.mockResolvedValue({ ...credential, ...patch });
    expect((await provider.withdraw(target, authorize)).kind).toBe("review");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    view(null), view({ ...active, id: "gid://shopify/Product/31" }), view({ ...active, listing: null }),
    view({ ...active, listing: { ...marker, value: "88" } }), view({ ...active, push: { ...marker, value: "forged" } }),
    view({ ...active, variants: { ...active.variants, nodes: [variant, variant] } }),
    view({ ...active, variants: { ...active.variants, nodes: [{ ...variant, sku: "OTHER" }] } }),
    view({ ...active, variants: { ...active.variants, nodes: [{ ...variant, id: "gid://shopify/ProductVariant/9" }] } }),
    view({ ...active, variants: { ...active.variants, pageInfo: { hasNextPage: true } } }),
    view({ ...active, published: null }), view({ ...active, published: { count: 1, precision: "AT_LEAST" } }),
    view({ ...active, includingFuture: { count: 0, precision: "EXACT" } }),
    { data: { shop: { ...shop, id: "gid://shopify/Shop/1" }, product: active } },
    { data: { shop: { ...shop, myshopifyDomain: "other.myshopify.com" }, product: active } },
    { ...view(), errors: [{ message: "secret" }] },
  ].map((response, index) => ({ response, index })))("refuses incomplete or mismatched product proof $index", async ({ response }) => {
    const { provider, authorize, fetchImpl } = harness(response);
    expect((await provider.withdraw(target, authorize)).kind).toBe("review");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(authorize).not.toHaveBeenCalled();
  });

  it.each([false, true])("checks current development identity before authorizing withdrawal (development %s)", async development => {
    const proof = { data: { shop: { ...shop, plan: { partnerDevelopment: development } } } };
    const { credentials, authorize, fetchImpl, bodies } = harness(view(), proof, success, view(draft));
    credentials.loadForStoreConnection.mockResolvedValue({
      ...credential, config: { tokenMetadata: { partnerDevelopment: true } },
    });
    const provider = new ShopifyWithdrawalProvider({
      credentials, fetchImpl, now: () => now,
      env: { DROPSHIP_SHOPIFY_TEST_STORE: `2:${target.shopDomain}:${target.accountId}` },
    });
    expect((await provider.withdraw(target, authorize)).kind).toBe(development ? "confirmed" : "review");
    expect(bodies()[1].query).toContain("plan { partnerDevelopment }");
    expect(authorize).toHaveBeenCalledTimes(development ? 1 : 0);
    expect(bodies().filter(body => body.query.includes("mutation"))).toHaveLength(development ? 1 : 0);
  });

  it("honors a lost send claim and refuses credential rotation between inspection and authorization", async () => {
    const lost = harness(view());
    lost.authorize.mockResolvedValue(false);
    expect((await lost.provider.withdraw(target, lost.authorize)).code).toBe("SHOPIFY_SEND_NOT_AUTHORIZED");
    expect(lost.fetchImpl).toHaveBeenCalledTimes(1);
    const rotated = harness(view());
    rotated.credentials.loadForStoreConnection.mockResolvedValueOnce(credential)
      .mockResolvedValueOnce({ ...credential, accessTokenRef: "replacement" });
    expect((await rotated.provider.withdraw(target, rotated.authorize)).code).toBe("SHOPIFY_CREDENTIAL_CHANGED");
    expect(rotated.authorize).not.toHaveBeenCalled();
  });

  it("only submits the mutation once across two workers racing on the same claim", async () => {
    const workers = [harness(view(), success, view(draft)), harness(view(), success, view(draft))];
    const authorize = vi.fn(async () => false).mockResolvedValueOnce(true);
    const results = await Promise.all(workers.map(worker => worker.provider.withdraw(target, authorize)));
    expect(results.map(row => row.kind).sort()).toEqual(["confirmed", "review"]);
    expect(workers.flatMap(worker => worker.bodies()).filter(body => body.query.includes("mutation"))).toHaveLength(1);
  });

  it("blocks outgoing writes on an uncertain authorization commit and reads only on recovery", async () => {
    const { provider, authorize, fetchImpl } = harness(view(), view(draft));
    authorize.mockRejectedValueOnce(new Error("claim interrupted"));
    await expect(provider.withdraw(target, authorize)).rejects.toThrow("claim interrupted");
    expect((await provider.withdraw({ ...target, verifyOnly: true }, authorize)).kind).toBe("confirmed");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it.each(["ARCHIVED", "DRAFT"])("confirms %s without rewriting", async status => {
    const zero = { ...published, count: 0 };
    const { provider, authorize } = harness(view({ ...draft, status, published: zero, includingFuture: zero }));
    expect((await provider.withdraw(target, authorize)).code).toBe("SHOPIFY_OFF_SALE_UNPUBLISHED");
    expect(authorize).not.toHaveBeenCalled();
  });

  it.each([
    [new Error("private"), view(draft), "confirmed"],
    [new Error("private"), view(), "review"],
    [{ data: { productUpdate: { userErrors: [{ field: ["private"] }] } } }, view(), "review"],
    [success, view(), "review"],
    [success, view({ ...draft, push: null }), "review"],
    [success, view({ ...draft, includingFuture: { ...published, count: 2 } }), "review"],
    [success, new Response("private", { status: 503 }), "retry"],
    [success, { errors: [{ extensions: { code: "THROTTLED" } }] }, "retry"],
  ])("settles an attempted draft only from readback %#", async (reply, after, kind) => {
    const { provider, authorize, fetchImpl } = harness(view(), reply, after, view());
    const result = await provider.withdraw(target, authorize);
    expect(result.kind).toBe(kind);
    expect(JSON.stringify(result)).not.toContain("private");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect((await provider.withdraw({ ...target, verifyOnly: true }, authorize)).code).toBe("SHOPIFY_STILL_ACTIVE");
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(authorize).toHaveBeenCalledTimes(1);
  });
});

const unrelated = { sku: "OTHER", product: { id: "gid://shopify/Product/25" }, variant: { id: "gid://shopify/ProductVariant/26" } };
function orders(item = unrelated, cursor: string | null = null, moreLines = false, order = {}, unfulfilledQuantity = 1) {
  return { data: { shop, orders: {
    nodes: [{ createdAt: since.toISOString(), cancelledAt: null, displayFulfillmentStatus: "UNFULFILLED",
      fulfillable: true, ...order, lineItems: { nodes: [{ ...item, unfulfilledQuantity }], pageInfo: { hasNextPage: moreLines } } }],
    pageInfo: { hasNextPage: cursor !== null, endCursor: cursor },
  } } };
}

describe("Shopify disconnect order check", () => {
  it.each([
    [{ cancelledAt: now.toISOString(), fulfillable: false }, 1, "confirmed"],
    [{ cancelledAt: now.toISOString(), fulfillable: true }, 1, "review"],
    [{ cancelledAt: "2026-10-18T01:02:03Z", fulfillable: false }, 1, "review"],
    [{ cancelledAt: "2000-01-01T01:02:03Z", fulfillable: false }, 1, "review"],
    [{ displayFulfillmentStatus: "FULFILLED", fulfillable: false }, 0, "confirmed"],
    [{ displayFulfillmentStatus: "FULFILLED", fulfillable: true }, 0, "review"],
    [{ displayFulfillmentStatus: "FULFILLED", fulfillable: false }, 1, "review"],
    [{ displayFulfillmentStatus: "PARTIALLY_FULFILLED", fulfillable: false }, 0, "review"],
    [{ displayFulfillmentStatus: "ON_HOLD", fulfillable: false }, 0, "review"],
    [{ displayFulfillmentStatus: undefined, fulfillable: false }, 0, "review"],
  ] as const)("requires consistent terminal Shopify order evidence %#", async (state, quantity, expected) => {
    const { provider } = harness(orders({ ...unrelated, sku: target.sku }, null, false, state, quantity));
    expect((await provider.checkOrders(target, since, [target])).kind).toBe(expected);
  });

  it("refuses a search warning, an over-budget scan or a missing order line identity", async () => {
    const { provider, fetchImpl } = harness(
      { ...orders(), extensions: { search: [{ warnings: [{ message: "invalid filter" }] }] } },
      ...Array.from({ length: 5 }, (_, i) => orders(unrelated, String(i))),
      { data: { shop, orders: { nodes: [{ lineItems: { nodes: [{ sku: null, product: null, variant: null }],
        pageInfo: { hasNextPage: false } } }], pageInfo: { endCursor: null, hasNextPage: false } } } },
    );
    for (const code of ["SHOPIFY_ORDER_READ_FAILED", "SHOPIFY_ORDER_SCAN_INCOMPLETE", "SHOPIFY_ORDER_SCAN_INCOMPLETE"]) {
      expect((await provider.checkOrders(target, since, [target])).code).toBe(code);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(7);
  });

  it("checks new orders and all accessible unfinished orders on every page without customer details", async () => {
    const { provider, bodies } = harness(orders(unrelated, "cursor"), orders());
    expect((await provider.checkOrders(target, since, [target])).kind).toBe("confirmed");
    const filter = "created_at:>='2026-10-12T00:00:00.000Z' OR NOT fulfillment_status:fulfilled";
    expect(bodies()[0].variables).toMatchObject({ after: null, filter });
    expect(bodies()[1].variables).toMatchObject({ after: "cursor", filter });
    expect(JSON.stringify(bodies())).not.toMatch(/mutation|customer|email|address/i);
  });

  it.each([
    { ...unrelated, sku: "card-2" },
    { ...unrelated, product: { id: target.externalListingId } },
    { ...unrelated, variant: { id: target.externalOfferId } },
  ])("flags relevant orders by SKU, product or variant %#", async item => {
    const { provider } = harness(orders(unrelated, "cursor"), orders(item));
    expect((await provider.checkOrders(target, since, [target, { ...target, listingId: 99, sku: "CARD-2" }])).code)
      .toBe("SHOPIFY_RECENT_ORDER_FOUND");
  });

  it("holds earlier managed orders awaiting payment even when intake has not seen them", async () => {
    const earlier = { createdAt: "2026-10-11T23:59:59Z", fulfillable: false, displayFulfillmentStatus: "ON_HOLD" };
    const { provider, fetchImpl } = harness();
    // Model the provider's search boundary. A date-only query hides this order.
    fetchImpl.mockImplementationOnce(async (_, init) => {
      const { filter } = JSON.parse(String(init?.body)).variables;
      const matches = filter.includes("OR NOT fulfillment_status:fulfilled");
      const response = orders({ ...unrelated, product: { id: target.externalListingId } }, null, false, earlier);
      if (!matches) response.data.orders.nodes = [];
      return Response.json(response);
    });
    expect(await provider.checkOrders(target, since, [target])).toEqual({
      kind: "review", code: "SHOPIFY_RECENT_ORDER_FOUND",
    });
  });

  it("permits unrelated earlier orders but rejects future timestamps", async () => {
    const { provider } = harness(
      orders(unrelated, null, false, { createdAt: "2026-10-11T12:00:00Z" }),
      orders(unrelated, null, false, { createdAt: "2026-10-15T00:00:01Z" }),
    );
    expect((await provider.checkOrders(target, since, [target])).kind).toBe("confirmed");
    expect((await provider.checkOrders(target, since, [target])).code).toBe("SHOPIFY_ORDER_SCAN_INCOMPLETE");
  });

  it("blocks an incomplete line scan, repeated cursors, wrong account and inaccessible history", async () => {
    const { provider, fetchImpl } = harness(orders(unrelated, null, true), orders(unrelated, "a"), orders(unrelated, "a"),
      { data: { ...orders().data, shop: { ...shop, id: "gid://shopify/Shop/1" } } }, new Error("timeout"));
    for (const code of ["SHOPIFY_ORDER_SCAN_INCOMPLETE", "SHOPIFY_ORDER_SCAN_INCOMPLETE", "SHOPIFY_ACCOUNT_MISMATCH"]) {
      expect((await provider.checkOrders(target, since, [target])).code).toBe(code);
    }
    expect((await provider.checkOrders(target, new Date(0), [target])).code).toBe("SHOPIFY_ORDER_RANGE_INVALID");
    expect((await provider.checkOrders(target, since, [{ ...target, vendorId: 33 }])).code).toBe("SHOPIFY_ORDER_TARGET_MISMATCH");
    expect((await provider.checkOrders(target, since, [target])).kind).toBe("retry");
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });
});
