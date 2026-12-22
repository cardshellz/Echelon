import { dropshipSandboxOrigin } from "./dropship-sandbox";
import { DropshipError } from "./errors";

export const DEFAULT_DROPSHIP_PORTAL_ORIGIN = "https://cardshellz.io";
export const DROPSHIP_STORE_CALLBACK_PATH = "/api/dropship/store-connections/oauth/callback";

interface ShopifyVendorOAuthConfig {
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly redirectUri: string;
}

function invalidConfig(message: string): never {
  throw new DropshipError("DROPSHIP_SHOPIFY_OAUTH_NOT_CONFIGURED", message, { retryable: false });
}

/** The shared app belongs to a different integration. Even explicitly copying
 * its identifiers must not authorize vendor installs or sign vendor webhooks. */
export function shopifyVendorCredentials(env: NodeJS.ProcessEnv): Pick<ShopifyVendorOAuthConfig, "apiKey" | "apiSecret"> | null {
  const apiKey = env.DROPSHIP_SHOPIFY_API_KEY?.trim();
  const apiSecret = env.DROPSHIP_SHOPIFY_API_SECRET?.trim();
  const webhookSecret = env.DROPSHIP_SHOPIFY_WEBHOOK_SECRET?.trim();
  if (!apiKey || !apiSecret || apiKey === apiSecret || /\s/.test(apiKey) || /\s/.test(apiSecret)
    || apiKey === env.SHOPIFY_API_KEY?.trim() || apiSecret === env.SHOPIFY_API_SECRET?.trim()
    || apiSecret === env.SHOPIFY_WEBHOOK_SECRET?.trim()
    || (webhookSecret !== undefined && webhookSecret !== apiSecret)) return null;
  return { apiKey, apiSecret };
}

/** Shopify returns to the host that owns the vendor session. The shared
 * SHOPIFY_OAUTH_REDIRECT_URI belongs to the staff Channels integration. */
export function resolveShopifyVendorOAuthConfig(env: NodeJS.ProcessEnv): ShopifyVendorOAuthConfig {
  const sandbox = dropshipSandboxOrigin(env);
  const credentials = shopifyVendorCredentials(env);
  if (!credentials) {
    invalidConfig("Configure a dedicated Shopify vendor app key and secret. Any vendor webhook secret must match that app.");
  }
  const portal = sandbox ?? env.DROPSHIP_PORTAL_URL ?? DEFAULT_DROPSHIP_PORTAL_ORIGIN;
  const url = URL.canParse(portal) ? new URL(portal) : null;
  if (!url || url.protocol !== "https:" || (portal !== url.origin && portal !== url.origin + "/")) {
    invalidConfig("Shopify authorization requires an HTTPS vendor portal origin.");
  }
  const redirectUri = url.origin + DROPSHIP_STORE_CALLBACK_PATH;
  const configured = env.DROPSHIP_SHOPIFY_OAUTH_REDIRECT_URI;
  if ((sandbox !== null || configured !== undefined) && configured !== redirectUri) {
    invalidConfig("The Shopify return address must match the vendor portal store connection callback.");
  }
  return { ...credentials, redirectUri };
}
