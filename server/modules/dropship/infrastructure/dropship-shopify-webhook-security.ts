import { createHmac, timingSafeEqual } from "crypto";
import { requireDropshipSandbox } from "../domain/dropship-sandbox";
import { DropshipError } from "../domain/errors";
import { sandboxShopifyId } from "./dropship-shopify-admin";

export function verifyShopifyDropshipWebhookHmac(input: {
  rawBody: Buffer;
  hmacHeader: string;
  secrets: readonly string[];
}): boolean {
  for (const secret of input.secrets) {
    if (!secret.trim()) {
      continue;
    }
    const expected = createHmac("sha256", secret).update(input.rawBody).digest("base64");
    if (safeEqual(input.hmacHeader, expected)) {
      return true;
    }
  }
  return false;
}

export function resolveShopifyDropshipWebhookSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  if (requireDropshipSandbox(env)) {
    const secret = env.DROPSHIP_SHOPIFY_WEBHOOK_SECRET?.trim();
    const apiSecret = env.DROPSHIP_SHOPIFY_API_SECRET?.trim();
    // Never fall back to an inherited key or accept a second app's signature.
    if (!secret || (apiSecret !== undefined && apiSecret !== secret)
      || secret === env.SHOPIFY_WEBHOOK_SECRET?.trim() || secret === env.SHOPIFY_API_SECRET?.trim()) {
      return [];
    }
    return [secret];
  }
  const candidates = [
    env.DROPSHIP_SHOPIFY_WEBHOOK_SECRET,
    env.SHOPIFY_WEBHOOK_SECRET,
    env.DROPSHIP_SHOPIFY_API_SECRET,
    env.SHOPIFY_API_SECRET,
  ];
  return Array.from(new Set(
    candidates
      .map((value) => value?.trim())
      .filter((value): value is string => Boolean(value)),
  ));
}

/** The HMAC covers the body only. The returned shop ID must also be proved
 * by looking up the order with the selected store's own grant before intake. */
export function assertSandboxShopifyWebhookIdentity(input: {
  shopDomain: string | undefined;
  shopId: string | undefined;
  payload: Record<string, unknown>;
  event: "order" | "uninstall";
  env: NodeJS.ProcessEnv;
}): string | null {
  const { shopDomain, shopId, payload, event, env } = input;
  const expectedId = sandboxShopifyId(shopDomain ?? null, env);
  if (expectedId === null) return null;

  const matchesId = (value: unknown): boolean =>
    value === expectedId || (Number.isSafeInteger(value) && String(value) === expectedId);
  // An order's id and GraphQL GID identify the order, never the shop.
  const invalidUninstall = event === "uninstall" && (
    !matchesId(payload.id)
    || (payload.admin_graphql_api_id !== undefined && payload.admin_graphql_api_id !== `gid://shopify/Shop/${expectedId}`)
  );
  if (invalidUninstall
    || (shopId !== undefined && shopId !== expectedId)
    || (payload.shop_id !== undefined && !matchesId(payload.shop_id))
    || (payload.myshopify_domain !== undefined && payload.myshopify_domain !== shopDomain)
    || (payload.shop_domain !== undefined && payload.shop_domain !== shopDomain)) {
    throw new DropshipError("DROPSHIP_SANDBOX_SHOP_INVALID",
      "Shopify webhook identity does not match the approved development shop.", { retryable: false });
  }
  return expectedId;
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function decimalShopId(id: unknown): string | null {
  if (typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id)) return id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}

/** A signed order body is not an uninstall. Older shop events can omit the
 * domain, in which case the locked connection must independently prove the ID. */
export function readShopifyUninstallIdentity(input: {
  payload: Record<string, unknown>;
  shopDomain: string;
  headerShopId?: string;
  topic?: string;
}): { signedShopId: string; signedShopDomain: string | null } {
  const { payload, shopDomain, headerShopId, topic } = input;
  const id = decimalShopId(payload.id);
  if (!id || (headerShopId !== undefined && headerShopId !== id)
    || (topic !== undefined && topic !== "app/uninstalled")
    || (payload.shop_id !== undefined && decimalShopId(payload.shop_id) !== id)
    || (payload.myshopify_domain !== undefined && payload.myshopify_domain !== shopDomain)
    || (payload.shop_domain !== undefined && payload.shop_domain !== shopDomain)
    || (payload.admin_graphql_api_id !== undefined && payload.admin_graphql_api_id !== `gid://shopify/Shop/${id}`)
    || ["test", "line_items", "financial_status", "order_number"].some(key => Object.hasOwn(payload, key))) {
    throw new DropshipError("DROPSHIP_SHOPIFY_WEBHOOK_UNAUTHORIZED",
      "Shopify uninstall identity could not be verified.", { retryable: false });
  }
  return { signedShopId: id, signedShopDomain: payload.myshopify_domain === shopDomain ? shopDomain : null };
}
