import { z } from "zod";
import { shopifyVendorTokenEndpoint } from "./dropship-marketplace-oauth.providers";
import { DropshipError } from "../domain/errors";
import { requireDropshipSandbox } from "../domain/dropship-sandbox";
import { shopifyVendorCredentials } from "../domain/shopify-oauth-config";
import { configuredShopifyTestStore } from "../domain/shopify-test-store";
import { assertSandboxShopifyGrant, shopifyAccessToken, shopifyDomain } from "./dropship-shopify-admin";
import { parseShopifyOfflineGrant, type ShopifyOfflineGrant } from "./dropship-shopify-oauth-grant";
import type { DropshipMarketplaceStoreCredentials } from "./dropship-marketplace-credentials";

// Leave time for a provider operation and a withdrawal's second credential read.
const ROTATION_LEAD_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 4_000;
const grantMetadata = z.object({
  provider: z.literal("shopify"), partnerDevelopment: z.boolean(), clientId: z.string().min(1),
});

export interface ShopifyRefreshOptions {
  now: () => Date;
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

function reauthorize(): never {
  throw new DropshipError("DROPSHIP_SHOPIFY_REAUTH_REQUIRED", "Reconnect the Shopify store to restore authorization.", {
    retryable: false,
  });
}

export function shopifyRefreshDue(credential: DropshipMarketplaceStoreCredentials, now: Date): boolean {
  if (credential.platform !== "shopify") return false;
  // Legacy non-expiring offline grants have neither expiry nor refresh token.
  if (credential.accessTokenExpiresAt === null && credential.refreshTokenRef === null) return false;
  const deadline = credential.accessTokenExpiresAt?.getTime();
  if (deadline === undefined || !Number.isFinite(deadline) || !Number.isFinite(now.getTime())) reauthorize();
  return deadline <= now.getTime() + ROTATION_LEAD_MS;
}

export async function refreshShopifyOfflineGrant(
  credential: DropshipMarketplaceStoreCredentials,
  options: ShopifyRefreshOptions,
): Promise<ShopifyOfflineGrant> {
  const { env } = options;
  const requestedAt = options.now();
  const app = shopifyVendorCredentials(env);
  const metadata = grantMetadata.safeParse(credential.config.tokenMetadata);
  const domain = shopifyDomain.safeParse(credential.shopDomain);
  const token = shopifyAccessToken.safeParse(credential.refreshToken);
  if (credential.platform !== "shopify" || !["connected", "grace_period", "refresh_failed"].includes(credential.status)
    || credential.providerEnvironment !== "production" || credential.externalAccountIdentityScheme !== "provider_user_id"
    || !Number.isFinite(credential.externalAccountVerifiedAt?.getTime())
    || !credential.externalAccountId || !/^[1-9][0-9]{0,19}$/.test(credential.externalAccountId)
    || !domain.success || !app || !metadata.success || metadata.data.clientId !== app.apiKey
    || !token.success || !credential.refreshTokenRef || !credential.refreshTokenExpiresAt
    || !Number.isFinite(credential.refreshTokenExpiresAt.getTime()) || !Number.isFinite(requestedAt.getTime())
    || credential.refreshTokenExpiresAt <= requestedAt) reauthorize();

  assertSandboxShopifyGrant(domain.data, credential.externalAccountId, credential.config, env);
  const target = configuredShopifyTestStore(env);
  if (target && (target.vendorId === credential.vendorId || target.shopId === credential.externalAccountId
    || target.shopDomain === domain.data) && (target.vendorId !== credential.vendorId
      || target.shopId !== credential.externalAccountId || target.shopDomain !== domain.data
      || !metadata.data.partnerDevelopment)) reauthorize();
  // Local fixtures must inject their own transport. Isolated rehearsals may only
  // use the two verified development shops checked above.
  if (!options.fetchImpl && env.NODE_ENV !== "production" && !requireDropshipSandbox(env)) reauthorize();
  const send = options.fetchImpl ?? fetch;
  let response: Response;
  let payload: unknown;
  try {
    response = await send(shopifyVendorTokenEndpoint(domain.data), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token", client_id: app.apiKey, client_secret: app.apiSecret, refresh_token: token.data,
      }),
    });
    if (response.ok) payload = await response.json();
  } catch {
    // Never include a provider body, token, or transport exception in logs.
    throw new DropshipError("DROPSHIP_SHOPIFY_REFRESH_UNAVAILABLE", "Shopify token refresh is unavailable.", { retryable: true });
  }
  if (!response.ok) {
    if ([400, 401, 403].includes(response.status)) reauthorize();
    throw new DropshipError("DROPSHIP_SHOPIFY_REFRESH_UNAVAILABLE", "Shopify token refresh failed.", {
      retryable: response.status === 408 || response.status === 429 || response.status >= 500,
      status: response.status,
    });
  }
  return parseShopifyOfflineGrant(payload, requestedAt);
}
