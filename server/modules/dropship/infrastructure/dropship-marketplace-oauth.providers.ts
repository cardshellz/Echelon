import { createHmac, timingSafeEqual } from "crypto";
import { z } from "zod";
import {
  requestShopifyAdmin, resolveShopifyAdminVersion, sandboxShopifyId, shopifyDomain, shopifyShop,
} from "./dropship-shopify-admin";
import { SHOPIFY_VENDOR_SCOPES, parseShopifyOfflineGrant } from "./dropship-shopify-oauth-grant";
import { dropshipSandboxOrigin } from "../domain/dropship-sandbox";
import { DROPSHIP_STORE_CALLBACK_PATH, resolveShopifyVendorOAuthConfig } from "../domain/shopify-oauth-config";
import { ebaySandboxTarget } from "./dropship-ebay-sandbox";
import { readEbaySellerIdentity } from "./dropship-ebay-seller-identity";
import { DropshipError } from "../domain/errors";
import type { DropshipSupportedStorePlatform } from "../domain/store-connection";
import type { DropshipClock } from "../application/dropship-ports";
import { systemDropshipStoreConnectionClock } from "../application/dropship-store-connection-service";
import type {
  CompleteOAuthQuery,
  DropshipMarketplaceOAuthProvider,
  DropshipStoreConnectionOAuthStart,
  DropshipStoreConnectionTokenGrant,
} from "../application/dropship-store-connection-service";

const EBAY_TOKEN_URLS = {
  sandbox: "https://api.sandbox.ebay.com/identity/v1/oauth2/token",
  production: "https://api.ebay.com/identity/v1/oauth2/token",
} as const;

const EBAY_CONSENT_URLS = {
  sandbox: "https://auth.sandbox.ebay.com/oauth2/authorize",
  production: "https://auth.ebay.com/oauth2/authorize",
} as const;

const EBAY_STORES_URLS = {
  sandbox: "https://api.sandbox.ebay.com/sell/stores/v1/store",
  production: "https://api.ebay.com/sell/stores/v1/store",
} as const;

const EBAY_SCOPES = [
  "https://api.ebay.com/oauth/api_scope",
  "https://api.ebay.com/oauth/api_scope/sell.inventory",
  "https://api.ebay.com/oauth/api_scope/sell.fulfillment",
  "https://api.ebay.com/oauth/api_scope/sell.account",
  "https://api.ebay.com/oauth/api_scope/sell.stores",
  "https://api.ebay.com/oauth/api_scope/commerce.identity.readonly",
] as const;

export class EbayDropshipOAuthProvider implements DropshipMarketplaceOAuthProvider {
  readonly platform: DropshipSupportedStorePlatform = "ebay";

  constructor(private readonly config: {
    clientId: string;
    clientSecret: string;
    ruName: string;
    environment: "sandbox" | "production";
  }, private readonly clock: DropshipClock = systemDropshipStoreConnectionClock) {}

  private sandboxTarget() {
    const target = ebaySandboxTarget(this.config);
    if (target && this.config.environment !== "sandbox") {
      throw new DropshipError("DROPSHIP_EBAY_SANDBOX_REQUIRED",
        "Isolated eBay authorization requires the sandbox.", { retryable: false });
    }
    return target;
  }

  static fromEnv(): EbayDropshipOAuthProvider {
    ebaySandboxTarget();
    const clientId = firstConfiguredProcessEnv(["DROPSHIP_EBAY_CLIENT_ID", "EBAY_CLIENT_ID"]);
    const clientSecret = firstConfiguredProcessEnv(["DROPSHIP_EBAY_CLIENT_SECRET", "EBAY_CLIENT_SECRET"]);
    const ruName = firstConfiguredProcessEnv(["EBAY_VENDOR_RUNAME", "EBAY_RUNAME"]);
    if (!clientId || !clientSecret || !ruName) {
      throw new DropshipError("DROPSHIP_EBAY_OAUTH_NOT_CONFIGURED", "eBay OAuth environment variables are missing.");
    }

    return new EbayDropshipOAuthProvider({
      clientId,
      clientSecret,
      ruName,
      environment: process.env.EBAY_ENVIRONMENT === "sandbox" ? "sandbox" : "production",
    });
  }

  createAuthorizationUrl(input: Parameters<DropshipMarketplaceOAuthProvider["createAuthorizationUrl"]>[0]): DropshipStoreConnectionOAuthStart {
    this.sandboxTarget();
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      response_type: "code",
      redirect_uri: this.config.ruName,
      scope: EBAY_SCOPES.join(" "),
      state: input.state,
    });
    // Ask eBay for an interactive login instead of intentionally reusing a
    // previous grant. The callback's signed target and identity checks remain
    // authoritative because eBay still controls its browser session UI.
    params.set("prompt", "login");

    return {
      authorizationUrl: `${EBAY_CONSENT_URLS[this.config.environment]}?${params.toString()}`,
      platform: "ebay",
      shopDomain: null,
      expiresAt: stateExpiresAt(input.state),
      scopes: [...EBAY_SCOPES],
      environment: this.config.environment,
    };
  }

  async exchangeCode(input: {
    code: string;
    shopDomain: string | null;
    query: CompleteOAuthQuery;
  }): Promise<DropshipStoreConnectionTokenGrant> {
    const sandbox = this.sandboxTarget();
    const response = await fetch(EBAY_TOKEN_URLS[this.config.environment], {
      redirect: "error",
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: this.config.ruName,
      }).toString(),
      signal: AbortSignal.timeout(15_000),
    });

    const tokenData = await parseProviderJson(response, "DROPSHIP_EBAY_TOKEN_EXCHANGE_FAILED");
    const accessToken = requiredString(tokenData.access_token, "DROPSHIP_EBAY_TOKEN_EXCHANGE_FAILED", "access_token");
    const refreshToken = optionalString(tokenData.refresh_token);
    const expiresIn = tokenData.expires_in;
    const accessTokenExpiresAt = typeof expiresIn === "number"
      ? new Date(this.clock.now().getTime() + expiresIn * 1000)
      : null;
    if (sandbox && (!refreshToken || /\s/.test(refreshToken) || /\s/.test(accessToken)
      || typeof expiresIn !== "number" || !Number.isSafeInteger(expiresIn) || expiresIn <= 0
      || !accessTokenExpiresAt || !Number.isFinite(accessTokenExpiresAt.getTime()))) {
      throw new DropshipError("DROPSHIP_EBAY_TOKEN_EXCHANGE_FAILED",
        "The eBay sandbox grant requires valid access and refresh tokens and an expiry.", { retryable: false });
    }
    // The Store read is optional and must never run for an unapproved seller.
    const identityRequest = readEbaySellerIdentity(accessToken, this.config.environment, sandbox?.sellerId);
    const [identity, store] = sandbox
      ? [await identityRequest, await this.fetchStore(accessToken)] as const
      : await Promise.all([identityRequest, this.fetchStore(accessToken)]);

    return {
      accessToken,
      refreshToken,
      accessTokenExpiresAt,
      externalAccountId: identity.accountId,
      providerEnvironment: this.config.environment,
      externalAccountIdentityScheme: identity.accountId ? "provider_user_id" : null,
      providerAccountUsername: identity.username,
      externalDisplayName: store.storeName ?? identity.displayName,
      tokenMetadata: {
        environment: this.config.environment,
        identityAccountId: identity.accountId,
        ...(sandbox ? { sandboxAppFingerprint: sandbox.appFingerprint } : {}),
        identityDisplayName: identity.displayName,
        provider: "ebay",
        storeName: store.storeName,
        storeUrl: store.storeUrl,
        storeUrlPath: store.storeUrlPath,
      },
    };
  }

  private async fetchStore(accessToken: string): Promise<{
    storeName: string | null;
    storeUrl: string | null;
    storeUrlPath: string | null;
  }> {
    const response = await fetch(EBAY_STORES_URLS[this.config.environment], {
      redirect: "error",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      return { storeName: null, storeUrl: null, storeUrlPath: null };
    }

    try {
      const store = await response.json() as Record<string, unknown>;
      return {
        storeName: optionalString(store.name),
        storeUrl: optionalString(store.url),
        storeUrlPath: optionalString(store.urlPath),
      };
    } catch {
      return { storeName: null, storeUrl: null, storeUrlPath: null };
    }
  }
}

/** Both initial consent and rotation must use the same validated vendor endpoint. */
export function shopifyVendorTokenEndpoint(domain: string): string {
  if (!shopifyDomain.safeParse(domain).success) {
    throw new DropshipError("DROPSHIP_INVALID_SHOP_DOMAIN", "Invalid Shopify store domain.", { retryable: false });
  }
  return `https://${domain}/admin/oauth/access_token`;
}

export class ShopifyDropshipOAuthProvider implements DropshipMarketplaceOAuthProvider {
  readonly platform: DropshipSupportedStorePlatform = "shopify";

  constructor(
    private readonly config: {
      apiKey: string;
      apiSecret: string;
      redirectUri: string;
      apiVersion?: string;
    },
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly clock: DropshipClock = systemDropshipStoreConnectionClock,
  ) {}

  private sandboxId(shopDomain: string): string | null {
    const origin = dropshipSandboxOrigin();
    if (origin && this.config.redirectUri !== origin + DROPSHIP_STORE_CALLBACK_PATH) {
      throw new DropshipError("DROPSHIP_SHOPIFY_SANDBOX_CALLBACK_INVALID",
        "The Shopify callback must return to the isolated application.", { retryable: false });
    }
    return sandboxShopifyId(shopDomain);
  }

  static fromEnv(): ShopifyDropshipOAuthProvider {
    return new ShopifyDropshipOAuthProvider({
      ...resolveShopifyVendorOAuthConfig(process.env),
      apiVersion: resolveShopifyAdminVersion(undefined, process.env),
    });
  }

  createAuthorizationUrl(input: Parameters<DropshipMarketplaceOAuthProvider["createAuthorizationUrl"]>[0]): DropshipStoreConnectionOAuthStart {
    if (!input.shopDomain || !shopifyDomain.safeParse(input.shopDomain).success) {
      throw new DropshipError("DROPSHIP_SHOP_DOMAIN_REQUIRED", "Shopify shop domain is required.");
    }
    this.sandboxId(input.shopDomain);

    const params = new URLSearchParams({
      client_id: this.config.apiKey,
      scope: SHOPIFY_VENDOR_SCOPES.join(","),
      redirect_uri: this.config.redirectUri,
      state: input.state,
    });

    return {
      authorizationUrl: `https://${input.shopDomain}/admin/oauth/authorize?${params.toString()}`,
      platform: "shopify",
      shopDomain: input.shopDomain,
      expiresAt: stateExpiresAt(input.state),
      scopes: [...SHOPIFY_VENDOR_SCOPES],
      environment: "production",
    };
  }

  async exchangeCode(input: {
    code: string;
    shopDomain: string | null;
    query: CompleteOAuthQuery;
  }): Promise<DropshipStoreConnectionTokenGrant> {
    const shopDomain = input.shopDomain;
    if (!shopDomain || !shopifyDomain.safeParse(shopDomain).success || input.query.shop !== shopDomain
      || !input.code || input.code !== input.query.code) {
      throw new DropshipError("DROPSHIP_STORE_OAUTH_STATE_MISMATCH", "Shopify callback does not match authorization state.");
    }
    verifyShopifyHmac(input.query, this.config.apiSecret);
    const sandboxId = this.sandboxId(shopDomain);
    const apiVersion = resolveShopifyAdminVersion(this.config.apiVersion, {});

    const requestedAt = this.clock.now();
    const response = await this.fetchImpl(shopifyVendorTokenEndpoint(shopDomain), {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_id: this.config.apiKey,
        client_secret: this.config.apiSecret,
        expiring: 1,
        code: input.code,
      }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);

    if (!response?.ok) {
      throw new DropshipError("DROPSHIP_SHOPIFY_TOKEN_EXCHANGE_FAILED", "Shopify token exchange failed.", {
        status: response?.status,
      });
    }
    const grant = parseShopifyOfflineGrant(await response.json().catch(() => null), requestedAt);
    const { accessToken } = grant;
    // Development shops use the same API hosts as paying merchants. Persist
    // Shopify's verified plan type even if consent began on the normal portal.
    const shopSchema = shopifyShop.extend({ plan: z.object({ partnerDevelopment: z.boolean() }) });
    const identity = z.object({ shop: shopSchema }).safeParse(await requestShopifyAdmin({
      shopDomain, accessToken, apiVersion, fetchImpl: this.fetchImpl,
    }, "query DropshipShopIdentity { shop { id myshopifyDomain plan { partnerDevelopment } } }"));
    if (!identity.success || identity.data.shop.myshopifyDomain !== shopDomain
      || (sandboxId && (!identity.data.shop.plan.partnerDevelopment
        || identity.data.shop.id !== "gid://shopify/Shop/" + sandboxId))) {
      throw new DropshipError("DROPSHIP_SHOPIFY_SHOP_IDENTITY_INVALID", "Shopify did not verify the authorized shop.");
    }

    const verifiedAt = this.clock.now().getTime();
    if (!(grant.accessTokenExpiresAt.getTime() > verifiedAt && grant.refreshTokenExpiresAt.getTime() > verifiedAt)) {
      throw new DropshipError("DROPSHIP_SHOPIFY_TOKEN_EXCHANGE_FAILED",
        "Shopify credentials expired before shop verification completed.", { retryable: false });
    }
    return {
      accessToken,
      refreshToken: grant.refreshToken,
      accessTokenExpiresAt: grant.accessTokenExpiresAt,
      refreshTokenExpiresAt: grant.refreshTokenExpiresAt,
      // Keep the decimal identifier as text, including values above Number.MAX_SAFE_INTEGER.
      externalAccountId: identity.data.shop.id.slice("gid://shopify/Shop/".length),
      providerEnvironment: "production",
      externalAccountIdentityScheme: "provider_user_id",
      providerAccountUsername: null,
      externalDisplayName: shopDomain,
      tokenMetadata: {
        provider: "shopify",
        partnerDevelopment: identity.data.shop.plan.partnerDevelopment,
        scope: grant.scope,
        clientId: this.config.apiKey,
      },
    };
  }
}

async function parseProviderJson(response: Response, errorCode: string): Promise<Record<string, unknown>> {
  if (!response.ok) {
    throw new DropshipError(errorCode, "Store OAuth token exchange failed.", {
      status: response.status,
      retryable: response.status >= 500,
    });
  }

  try {
    const payload: unknown = await response.json();
    if (payload && typeof payload === "object" && !Array.isArray(payload)) return payload as Record<string, unknown>;
  } catch {
    // JSON parser errors can quote token material. Report only the failure below.
  }
  throw new DropshipError(errorCode, "Store OAuth token response was invalid.", { retryable: false });
}

function requiredString(value: unknown, errorCode: string, field: string): string {
  if (typeof value !== "string" || !value) {
    throw new DropshipError(errorCode, "Store OAuth provider response was missing a required token field.", { field });
  }
  return value;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function firstConfiguredProcessEnv(keys: string[]): string | undefined {
  for (const key of keys) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function verifyShopifyHmac(query: CompleteOAuthQuery, apiSecret: string): void {
  const hmac = query.hmac;
  if (!hmac) {
    throw new DropshipError("DROPSHIP_SHOPIFY_HMAC_REQUIRED", "Shopify OAuth callback signature is required.");
  }

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (key === "hmac" || key === "signature" || value === undefined) continue;
    params.append(key, String(value));
  }
  const message = [...params.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  const expected = createHmac("sha256", apiSecret).update(message).digest("hex");
  if (!safeEqual(hmac, expected)) {
    throw new DropshipError("DROPSHIP_SHOPIFY_HMAC_INVALID", "Shopify OAuth callback signature is invalid.");
  }
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function stateExpiresAt(state: string): Date {
  const encodedPayload = state.split(".")[0];
  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as { expiresAt?: string };
    return payload.expiresAt ? new Date(payload.expiresAt) : new Date();
  } catch {
    return new Date();
  }
}
