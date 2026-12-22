import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DropshipError } from "../../domain/errors";
import { ShopifyDropshipWebhookSubscriptionProvider } from "../../infrastructure/dropship-shopify-webhook-subscription.provider";

const connectedAt = new Date("2026-05-03T16:00:00.000Z");

describe("ShopifyDropshipWebhookSubscriptionProvider", () => {
  it("does nothing for non-Shopify store connections", async () => {
    const fetchImpl = vi.fn();
    const provider = makeProvider(fetchImpl);

    await provider.afterStoreConnected({
      vendorId: 10,
      storeConnectionId: 20,
      platform: "ebay",
      providerEnvironment: "production",
      shopDomain: null,
      accessToken: "ebay-token",
      connectedAt,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("skips Shopify webhook creation when the desired subscriptions already exist", async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.variables).toMatchObject({
        topics: ["APP_UNINSTALLED", "ORDERS_CREATE", "ORDERS_PAID"],
      });
      return jsonResponse({
        data: {
          webhookSubscriptions: {
            nodes: [
              {
                id: "gid://shopify/WebhookSubscription/0",
                topic: "APP_UNINSTALLED",
                uri: "https://echelon.cardshellz.io/api/dropship/webhooks/shopify/app/uninstalled",
              },
              {
                id: "gid://shopify/WebhookSubscription/1",
                topic: "ORDERS_CREATE",
                uri: "https://echelon.cardshellz.io/api/dropship/webhooks/shopify/orders/create",
              },
              {
                id: "gid://shopify/WebhookSubscription/2",
                topic: "ORDERS_PAID",
                uri: "https://echelon.cardshellz.io/api/dropship/webhooks/shopify/orders/paid",
              },
            ],
            pageInfo: {
              hasNextPage: false,
              endCursor: null,
            },
          },
        },
      });
    });
    const provider = makeProvider(fetchImpl);

    await provider.afterStoreConnected(makeShopifyConnectInput());

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://vendor-shop.myshopify.com/admin/api/2026-04/graphql.json");
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).toMatchObject({
      "X-Shopify-Access-Token": "shopify-token",
    });
  });

  it("creates missing Shopify order intake webhook subscriptions with uri endpoints", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({
        data: {
          webhookSubscriptions: {
            nodes: [
              {
                id: "gid://shopify/WebhookSubscription/1",
                topic: "ORDERS_CREATE",
                uri: "https://echelon.cardshellz.io/api/dropship/webhooks/shopify/orders/create",
              },
            ],
            pageInfo: {
              hasNextPage: false,
              endCursor: null,
            },
          },
        },
      }))
      .mockResolvedValueOnce(jsonResponse({
        data: {
          webhookSubscriptionCreate: {
            webhookSubscription: {
              id: "gid://shopify/WebhookSubscription/2",
              topic: "APP_UNINSTALLED",
              uri: "https://echelon.cardshellz.io/api/dropship/webhooks/shopify/app/uninstalled",
            },
            userErrors: [],
          },
        },
      }))
      .mockResolvedValueOnce(jsonResponse({
        data: {
          webhookSubscriptionCreate: {
            webhookSubscription: {
              id: "gid://shopify/WebhookSubscription/3",
              topic: "ORDERS_PAID",
              uri: "https://echelon.cardshellz.io/api/dropship/webhooks/shopify/orders/paid",
            },
            userErrors: [],
          },
        },
      }));
    const provider = makeProvider(fetchImpl);

    await provider.afterStoreConnected(makeShopifyConnectInput());

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const mutationBody = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body));
    expect(mutationBody.variables).toEqual({
      topic: "APP_UNINSTALLED",
      webhookSubscription: {
        uri: "https://echelon.cardshellz.io/api/dropship/webhooks/shopify/app/uninstalled",
      },
    });
    const secondMutationBody = JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body));
    expect(secondMutationBody.variables).toEqual({
      topic: "ORDERS_PAID",
      webhookSubscription: {
        uri: "https://echelon.cardshellz.io/api/dropship/webhooks/shopify/orders/paid",
      },
    });
  });

  it("rejects missing public webhook base URL before calling Shopify", async () => {
    const fetchImpl = vi.fn();
    const provider = new ShopifyDropshipWebhookSubscriptionProvider({
      apiVersion: "2026-04",
      publicBaseUrl: null,
    }, fetchImpl as any);

    await expect(provider.afterStoreConnected(makeShopifyConnectInput())).rejects.toMatchObject({
      code: "DROPSHIP_SHOPIFY_WEBHOOK_BASE_URL_REQUIRED",
    } satisfies Partial<DropshipError>);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces Shopify webhook subscription user errors without leaking tokens", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({
        data: {
          webhookSubscriptions: {
            nodes: [],
            pageInfo: {
              hasNextPage: false,
              endCursor: null,
            },
          },
        },
      }))
      .mockResolvedValueOnce(jsonResponse({
        data: {
          webhookSubscriptionCreate: {
            webhookSubscription: null,
            userErrors: [{ field: ["webhookSubscription", "uri"], message: "URI is not reachable" }],
          },
        },
      }));
    const provider = makeProvider(fetchImpl);

    let thrown: unknown;
    try {
      await provider.afterStoreConnected(makeShopifyConnectInput());
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({
      code: "DROPSHIP_SHOPIFY_WEBHOOK_SUBSCRIPTION_REJECTED",
      context: expect.objectContaining({
        topic: "APP_UNINSTALLED",
        retryable: false,
      }),
    } satisfies Partial<DropshipError>);
    expect(JSON.stringify(thrown)).not.toContain("shopify-token");
  });
});

describe("isolated Shopify webhook destinations", () => {
  const origin = "https://echelon.fixture.test";
  const prefix = origin + "/api/dropship/webhooks/shopify/";
  const uninstall = { id: "gid://shopify/WebhookSubscription/1", topic: "APP_UNINSTALLED", uri: prefix + "app/uninstalled" };
  const create = { id: "gid://shopify/WebhookSubscription/2", topic: "ORDERS_CREATE", uri: prefix + "orders/create" };
  const paid = { id: "gid://shopify/WebhookSubscription/3", topic: "ORDERS_PAID", uri: prefix + "orders/paid" };
  const all = [uninstall, create, paid];
  const invalid = { code: "DROPSHIP_SHOPIFY_SANDBOX_WEBHOOK_INVALID" };
  const lastPage = { hasNextPage: false, endCursor: null };
  const more = { hasNextPage: true, endCursor: "next" };

  beforeEach(() => {
    vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", "true");
    vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", origin);
    vi.stubEnv("DROPSHIP_SHOPIFY_SANDBOX_SHOPS", "vendor-shop.myshopify.com:10,vendor-b.myshopify.com:20");
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  function list(nodes: unknown, pageInfo: unknown = lastPage): Response {
    return jsonResponse({ data: { webhookSubscriptions: { nodes, pageInfo } } });
  }

  function created(webhookSubscription: unknown): Response {
    return jsonResponse({ data: { webhookSubscriptionCreate: { webhookSubscription, userErrors: [] } } });
  }

  function fixture() {
    const transport = vi.fn<typeof fetch>();
    const provider = new ShopifyDropshipWebhookSubscriptionProvider({ apiVersion: "2026-04", publicBaseUrl: origin }, transport);
    return {
      transport,
      connect: () => provider.afterStoreConnected(makeShopifyConnectInput()),
      requests: () => transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
    };
  }

  it("checks all pages without a topic filter before creating only missing destinations and confirming them", async () => {
    const { transport, connect, requests } = fixture();
    transport.mockResolvedValueOnce(list([create], more))
      .mockResolvedValueOnce(list([paid]))
      .mockResolvedValueOnce(created(uninstall))
      .mockResolvedValueOnce(list([paid, uninstall, create]))
      .mockResolvedValueOnce(list(all));
    await connect();
    await connect();
    const first = { first: 100, after: null, topics: null };
    expect(requests().map(request => request.variables)).toEqual([
      first, { ...first, after: "next" }, { topic: uninstall.topic, webhookSubscription: { uri: uninstall.uri } },
      first, first,
    ]);
  });

  it("creates the full set for a new shop and verifies every returned identity", async () => {
    const { transport, connect, requests } = fixture();
    transport.mockResolvedValueOnce(list([]));
    for (const node of all) transport.mockResolvedValueOnce(created(node));
    transport.mockResolvedValueOnce(list(all));
    await connect();
    expect(requests()).toHaveLength(5);
    expect(requests().slice(1, 4).map(request => request.variables)).toEqual(
      all.map(({ topic, uri }) => ({ topic, webhookSubscription: { uri } })),
    );
  });

  it.each([
    { nodes: [...all, { ...paid, id: "gid://shopify/WebhookSubscription/4", uri: "https://other.test/orders" }] },
    { nodes: [{ ...paid, uri: paid.uri + "#fragment" }] },
    { nodes: [{ ...paid, uri: paid.uri + "?other" }] },
    { nodes: [{ ...paid, topic: "ORDERS_CANCELLED" }] },
    { nodes: [paid, { ...paid, id: create.id }] },
    { nodes: [paid, { ...create, id: paid.id }] },
    { nodes: [{ ...paid, id: "bad-id" }] },
    { nodes: [{ topic: paid.topic, id: paid.id }] },
    { nodes: [null] },
    { nodes: null },
    { nodes: [], pageInfo: null },
    { nodes: [], pageInfo: {} },
    { nodes: [paid], pageInfo: { hasNextPage: "false", endCursor: null } },
    { nodes: [paid], pageInfo: { hasNextPage: true, endCursor: null } },
    { nodes: [paid], pageInfo: { hasNextPage: true, endCursor: " " } },
    { nodes: [], pageInfo: more },
  ])("refuses invalid destinations or page data before mutation %#", async ({ nodes, pageInfo }) => {
    const { transport, connect } = fixture();
    transport.mockResolvedValueOnce(list(nodes, pageInfo));
    await expect(connect()).rejects.toMatchObject(invalid);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    { nodes: [paid], pageInfo: more },
    { nodes: [create], pageInfo: lastPage },
    { nodes: [], pageInfo: lastPage },
    { nodes: [{ ...paid, uri: create.uri }], pageInfo: lastPage },
  ])("stops on an inconsistent later page before mutation %#", async ({ nodes, pageInfo }) => {
    const { transport, connect, requests } = fixture();
    transport.mockResolvedValueOnce(list([create], more)).mockResolvedValueOnce(list(nodes, pageInfo));
    await expect(connect()).rejects.toMatchObject(invalid);
    expect(requests().map(request => request.variables.after)).toEqual([null, "next"]);
  });

  it.each([
    { ...uninstall, topic: paid.topic }, { ...uninstall, uri: paid.uri },
    { ...uninstall, id: create.id }, { ...uninstall, id: null },
  ])("stops before further writes on inconsistent create confirmation %#", async node => {
    const { transport, connect } = fixture();
    transport.mockResolvedValueOnce(list([create])).mockResolvedValueOnce(created(node));
    await expect(connect()).rejects.toMatchObject(invalid);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    { nodes: [create, paid] },
    { nodes: [create, paid, { ...uninstall, id: "gid://shopify/WebhookSubscription/4" }] },
    { nodes: [create, paid, { ...uninstall, uri: "https://other.test/orders" }] },
  ])("requires final readback of exactly the confirmed destinations %#", async ({ nodes }) => {
    const { transport, connect } = fixture();
    transport.mockResolvedValueOnce(list([create, paid])).mockResolvedValueOnce(created(uninstall))
      .mockResolvedValueOnce(list(nodes));
    await expect(connect()).rejects.toMatchObject(invalid);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("rejects partial GraphQL results before inferring missing subscriptions", async () => {
    const { transport, connect } = fixture();
    transport.mockResolvedValueOnce(jsonResponse({
      data: { webhookSubscriptions: { nodes: [create], pageInfo: lastPage } },
      errors: [{ message: "partial result" }],
    }));
    await expect(connect()).rejects.toMatchObject(invalid);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("reconciles a partial setup on the next attempt without repeating confirmed writes", async () => {
    const { transport, connect, requests } = fixture();
    transport.mockResolvedValueOnce(list([])).mockResolvedValueOnce(created(uninstall))
      .mockResolvedValueOnce(jsonResponse({ data: { webhookSubscriptionCreate: {
        webhookSubscription: create, userErrors: [{ message: "rejected" }],
      } } }))
      .mockResolvedValueOnce(list([uninstall, create])).mockResolvedValueOnce(created(paid))
      .mockResolvedValueOnce(list(all));
    await expect(connect()).rejects.toMatchObject(invalid);
    expect(transport).toHaveBeenCalledTimes(3);
    await connect();
    expect(requests().map(request => request.variables.topic ?? "read")).toEqual([
      "read", uninstall.topic, create.topic, "read", paid.topic, "read",
    ]);
  });

  it.each(["lost response", "HTTP 503", "HTTP 429"])("requires a fresh list after %s instead of replaying a write", async failure => {
    const { transport, connect, requests } = fixture();
    transport.mockResolvedValueOnce(list([create, paid]));
    if (failure === "lost response") transport.mockRejectedValueOnce(new Error("lost response shopify-token"));
    else transport.mockResolvedValueOnce(jsonResponse({ error: "shopify-token" }, failure === "HTTP 503" ? 503 : 429));
    transport.mockResolvedValueOnce(list(all));
    const error = await connect().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(DropshipError);
    expect(JSON.stringify(error)).not.toContain("shopify-token");
    expect(transport).toHaveBeenCalledTimes(2);
    await connect();
    expect(requests().map(request => request.query.includes("mutation"))).toEqual([false, true, false]);
  });
});

function makeProvider(fetchImpl: unknown): ShopifyDropshipWebhookSubscriptionProvider {
  return new ShopifyDropshipWebhookSubscriptionProvider({
    apiVersion: "2026-04",
    publicBaseUrl: "https://echelon.cardshellz.io",
  }, fetchImpl as any);
}

function makeShopifyConnectInput() {
  return {
    vendorId: 10,
    storeConnectionId: 20,
    platform: "shopify" as const,
    providerEnvironment: "production",
    shopDomain: "vendor-shop.myshopify.com",
    accessToken: "shopify-token",
    connectedAt,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
