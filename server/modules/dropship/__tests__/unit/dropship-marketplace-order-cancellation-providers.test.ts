import { describe, expect, it, vi } from "vitest";
import type {
  DropshipMarketplaceOrderCancellationRequest,
} from "../../application/dropship-marketplace-order-cancellation-provider";
import { EbayDropshipOrderCancellationProvider } from "../../infrastructure/dropship-ebay-order-cancellation.provider";
import { ShopifyDropshipOrderCancellationProvider } from "../../infrastructure/dropship-shopify-order-cancellation.provider";
import type {
  DropshipMarketplaceCredentialRepository,
  DropshipMarketplaceStoreAuthFailureInput,
  DropshipMarketplaceStoreAuthFailureRecord,
  DropshipMarketplaceStoreCredentials,
} from "../../infrastructure/dropship-marketplace-credentials";

describe("dropship marketplace order cancellation providers", () => {
  it("never authorizes cancellation for a development shop on the shared portal", async () => {
    const credentials = new FakeCredentialRepository({
      ...shopifyCredential(), config: { tokenMetadata: { partnerDevelopment: true } },
    });
    const fetcher = new FakeFetch([]);
    const authorize = vi.fn(async () => {});
    const provider = new ShopifyDropshipOrderCancellationProvider(credentials, fetcher.fetch);
    await expect(provider.cancelOrder(makeRequest({ platform: "shopify" }), authorize)).rejects.toMatchObject({
      code: "DROPSHIP_SHOPIFY_WRITE_TARGET_INVALID",
      context: { retryable: false },
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(fetcher.calls).toHaveLength(0);
  });

  it("stops a Shopify cancellation before authorization when the credential belongs to a different store", async () => {
    const credentials = new FakeCredentialRepository({ ...shopifyCredential(), storeConnectionId: 23 });
    const fetcher = new FakeFetch([]);
    const authorize = vi.fn(async () => {});
    const provider = new ShopifyDropshipOrderCancellationProvider(credentials, fetcher.fetch);

    await expect(provider.cancelOrder(makeRequest({ platform: "shopify" }), authorize)).rejects.toMatchObject({
      code: "DROPSHIP_SHOPIFY_CREDENTIAL_OWNER_MISMATCH",
      context: { retryable: false },
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(fetcher.calls).toHaveLength(0);
  });

  it.each([false, true])("does not infer a Shopify order outcome from job done=%s", async done => {
    const credentials = new FakeCredentialRepository(shopifyCredential());
    const fetcher = new FakeFetch([
      jsonResponse({
        data: {
          orderCancel: {
            job: { id: "gid://shopify/Job/cancel-1", done },
            orderCancelUserErrors: [],
            userErrors: [],
          },
        },
      }),
    ]);
    const provider = new ShopifyDropshipOrderCancellationProvider(credentials, fetcher.fetch);

    const result = await provider.cancelOrder(makeRequest({ platform: "shopify" }), async () => {});

    expect(result).toMatchObject({
      status: "unconfirmed",
      externalCancellationId: "gid://shopify/Job/cancel-1",
    });
    expect(fetcher.calls[0]?.url).toBe("https://vendor-shop.myshopify.com/admin/api/2026-04/graphql.json");
    const body = JSON.parse(String(fetcher.calls[0]?.init.body));
    expect(body.variables).toMatchObject({
      orderId: "gid://shopify/Order/1234567890",
      notifyCustomer: true,
      refundMethod: { originalPaymentMethodsRefund: true },
      restock: true,
      reason: "OTHER",
    });
  });

  it("uses the connection settings but treats an eBay cancellation ID only as a receipt", async () => {
    const credentials = new FakeCredentialRepository(ebayCredential({
      providerEnvironment: "sandbox",
      config: {
        environment: "sandbox",
        cancellation: {
          cancelReason: "BuyerCancelOrder",
          buyerPaid: true,
        },
      },
    }));
    const fetcher = new FakeFetch([
      jsonResponse({ cancelId: "cancel-1" }),
    ]);
    const provider = new EbayDropshipOrderCancellationProvider(
      credentials,
      fetcher.fetch,
      { now: () => new Date("2026-05-02T18:00:00.000Z") },
    );

    const result = await provider.cancelOrder(makeRequest({
      platform: "ebay",
      externalOrderId: "EBAY-ORDER-1",
      sourceOrderId: "LEGACY-ORDER-1",
    }), async () => {});

    expect(result).toMatchObject({
      status: "unconfirmed",
      externalCancellationId: "cancel-1",
    });
    expect(fetcher.calls[0]?.url).toBe("https://api.sandbox.ebay.com/post-order/v2/cancellation");
    expect(new Headers(fetcher.calls[0]?.init.headers).get("Authorization")).toBe(
      "IAF ebay-token",
    );
    const body = JSON.parse(String(fetcher.calls[0]?.init.body));
    expect(body).toEqual({
      legacyOrderId: "LEGACY-ORDER-1",
      cancelReason: "BuyerCancelOrder",
      buyerPaid: true,
      buyerPaidDate: "2026-05-02T17:55:00.000Z",
    });
  });

  it("defaults eBay cancelReason to OUT_OF_STOCK_OR_CANNOT_FULFILL when unset and rejects explicit blank values", async () => {
    const credentials = new FakeCredentialRepository(ebayCredential());
    const fetcher = new FakeFetch([jsonResponse({ cancelId: "cancel-default-1" })]);
    const provider = new EbayDropshipOrderCancellationProvider(credentials, fetcher.fetch);

    const cancelled = await provider.cancelOrder(makeRequest({
      platform: "ebay",
      externalOrderId: "EBAY-ORDER-1",
    }), async () => {});
    expect(cancelled).toMatchObject({
      status: "unconfirmed",
      externalCancellationId: "cancel-default-1",
    });
    expect(JSON.parse(String(fetcher.calls[0]?.init.body))).toMatchObject({
      legacyOrderId: "EBAY-ORDER-1",
      cancelReason: "OUT_OF_STOCK_OR_CANNOT_FULFILL",
    });
    expect(fetcher.calls[0]?.init.signal).toBeDefined();

    const blankCredentials = new FakeCredentialRepository(ebayCredential({
      config: { cancellation: { cancelReason: "   " } },
    }));
    const blankFetcher = new FakeFetch([]);
    const blankProvider = new EbayDropshipOrderCancellationProvider(blankCredentials, blankFetcher.fetch);
    await expect(blankProvider.cancelOrder(makeRequest({
      platform: "ebay",
      externalOrderId: "EBAY-ORDER-1",
    }), async () => {})).rejects.toMatchObject({ code: "DROPSHIP_EBAY_ORDER_CANCELLATION_CONFIG_REQUIRED" });
    expect(blankFetcher.calls).toHaveLength(0);
  });

  it("does not invalidate store credentials for an ordinary eBay cancellation API 400", async () => {
    const credentials = new FakeCredentialRepository(ebayCredential({
      config: {
        cancellation: { cancelReason: "BuyerCancelOrder", buyerPaid: false },
      },
    }));
    const fetcher = new FakeFetch([jsonResponse({ errors: [{ message: "Invalid cancellation" }] }, 400)]);
    const provider = new EbayDropshipOrderCancellationProvider(credentials, fetcher.fetch);

    await expect(provider.cancelOrder(makeRequest({
      platform: "ebay",
      externalOrderId: "EBAY-ORDER-1",
    }), async () => {})).rejects.toMatchObject({ code: "DROPSHIP_EBAY_ORDER_CANCELLATION_HTTP_ERROR" });

    expect(credentials.authFailures).toHaveLength(0);
  });
});

class FakeCredentialRepository implements DropshipMarketplaceCredentialRepository {
  authFailures: DropshipMarketplaceStoreAuthFailureInput[] = [];

  constructor(private credential: DropshipMarketplaceStoreCredentials) {}

  async loadForStoreConnection(): Promise<DropshipMarketplaceStoreCredentials> {
    return this.credential;
  }

  async replaceTokens(
    input: Parameters<DropshipMarketplaceCredentialRepository["replaceTokens"]>[0],
  ): Promise<DropshipMarketplaceStoreCredentials> {
    this.credential = {
      ...this.credential,
      accessToken: input.accessToken,
      refreshToken: input.refreshToken ?? this.credential.refreshToken,
      accessTokenExpiresAt: input.accessTokenExpiresAt,
    };
    return this.credential;
  }

  async recordAuthFailure(
    input: DropshipMarketplaceStoreAuthFailureInput,
  ): Promise<DropshipMarketplaceStoreAuthFailureRecord> {
    this.authFailures.push(input);
    return {
      vendorId: input.vendorId,
      storeConnectionId: input.storeConnectionId,
      platform: input.platform,
      previousStatus: "connected",
      status: input.status,
      transitioned: true,
    };
  }
}

class FakeFetch {
  calls: Array<{ url: string; init: RequestInit }> = [];

  constructor(private responses: Response[]) {}

  fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    this.calls.push({ url: String(url), init: init ?? {} });
    const response = this.responses.shift();
    if (!response) {
      throw new Error(`No fake response for ${String(url)}`);
    }
    return response;
  };
}

function makeRequest(input: {
  platform: "shopify" | "ebay";
  externalOrderId?: string;
  sourceOrderId?: string | null;
}): DropshipMarketplaceOrderCancellationRequest {
  return {
    intakeId: 1,
    vendorId: 10,
    storeConnectionId: 22,
    platform: input.platform,
    externalOrderId: input.externalOrderId ?? "1234567890",
    externalOrderNumber: "1001",
    sourceOrderId: input.sourceOrderId ?? null,
    orderedAt: "2026-05-02T17:55:00.000Z",
    reason: "payment_hold_expired",
    idempotencyKey: "order:1:cancel:abc",
  };
}

function shopifyCredential(): DropshipMarketplaceStoreCredentials {
  return {
    vendorId: 10,
    storeConnectionId: 22,
    platform: "shopify",
    status: "connected",
    shopDomain: "vendor-shop.myshopify.com",
    externalAccountId: "vendor-shop.myshopify.com",
    // Migration 0609's columns, as a Shopify row without a verified stable identity holds them.
    providerEnvironment: null,
    externalAccountIdentityScheme: null,
    externalAccountVerifiedAt: null,
    externalDisplayName: "Vendor Shop",
    config: {},
    accessToken: "shopify-token",
    accessTokenRef: "access-ref",
    accessTokenExpiresAt: null,
    refreshToken: null,
    refreshTokenRef: null,
    refreshTokenExpiresAt: null,
  };
}

function ebayCredential(
  overrides: Partial<DropshipMarketplaceStoreCredentials> = {},
): DropshipMarketplaceStoreCredentials {
  return {
    vendorId: 10,
    storeConnectionId: 22,
    platform: "ebay",
    status: "connected",
    shopDomain: null,
    externalAccountId: "seller-1",
    providerEnvironment: "production",
    externalAccountIdentityScheme: "provider_user_id",
    externalAccountVerifiedAt: new Date("2026-05-01T00:00:00.000Z"),
    externalDisplayName: "seller-1",
    config: {},
    accessToken: "ebay-token",
    accessTokenRef: "access-ref",
    accessTokenExpiresAt: new Date("2099-05-01T21:00:00.000Z"),
    refreshToken: "refresh-token",
    refreshTokenRef: "refresh-ref",
    refreshTokenExpiresAt: null,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
