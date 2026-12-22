import { z } from "zod";
import { DropshipError } from "../domain/errors";
import { shopifyAccessToken } from "./dropship-shopify-admin";

// write_orders also covers the signed order reads. Tracking uses fulfillmentCreate
// for merchant-managed locations only. Returns are polled read-only.
export const SHOPIFY_VENDOR_SCOPES = [
  "write_orders",
  "write_products",
  "read_publications",
  "write_inventory",
  "read_locations",
  "write_merchant_managed_fulfillment_orders",
  "read_returns",
] as const;

// https://shopify.dev/docs/apps/build/authentication-authorization/manage-access-scopes
function hasShopifyVendorScopes(scope: string): boolean {
  const granted = new Set(scope.split(",").map(value => value.trim()));
  if ([...granted].some(value => !/^[a-z][a-z0-9_]*$/.test(value))) return false;
  return SHOPIFY_VENDOR_SCOPES.every(required => granted.has(required)
    || (required.startsWith("read_") && granted.has(required.replace(/^read_/, "write_"))));
}

const lifetimeSeconds = z.number().positive().int().safe();
const offlineGrantSchema = z.object({
  access_token: shopifyAccessToken,
  refresh_token: shopifyAccessToken,
  expires_in: lifetimeSeconds,
  refresh_token_expires_in: lifetimeSeconds,
  scope: z.string().refine(hasShopifyVendorScopes),
  associated_user: z.undefined(),
  associated_user_scope: z.undefined(),
  error: z.undefined(),
});

export interface ShopifyOfflineGrant {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: Date;
  refreshTokenExpiresAt: Date;
  scope: string;
}

function invalidGrant(): never {
  // Never log a provider payload or a validation error that may quote credentials.
  throw new DropshipError("DROPSHIP_SHOPIFY_TOKEN_EXCHANGE_FAILED",
    "Shopify did not grant the required vendor permissions and expiring offline credentials.", { retryable: false });
}

function expiresAt(requestedAt: Date, seconds: number): Date {
  // Anchor at request start so time spent in transport never extends token validity.
  const expiry = new Date(requestedAt.getTime() + seconds * 1000);
  if (!Number.isFinite(expiry.getTime())) invalidGrant();
  return expiry;
}

export function parseShopifyOfflineGrant(value: unknown, requestedAt: Date): ShopifyOfflineGrant {
  const result = offlineGrantSchema.safeParse(value);
  if (!result.success || result.data.access_token === result.data.refresh_token) invalidGrant();
  const grant = result.data;
  return {
    accessToken: grant.access_token,
    refreshToken: grant.refresh_token,
    accessTokenExpiresAt: expiresAt(requestedAt, grant.expires_in),
    refreshTokenExpiresAt: expiresAt(requestedAt, grant.refresh_token_expires_in),
    scope: grant.scope,
  };
}
