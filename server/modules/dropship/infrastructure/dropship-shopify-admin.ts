import { z } from "zod";
import { DropshipError } from "../domain/errors";
import { requireDropshipSandbox } from "../domain/dropship-sandbox";

const DEFAULT_API_VERSION = "2026-04";
const ADMIN_TIMEOUT_MS = 15_000;

export const shopifyDomain = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/);
export const shopifyShop = z.object({
  id: z.string().regex(/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/),
  myshopifyDomain: shopifyDomain,
});
export const shopifyAccessToken = z.string().regex(/^[!-~]+$/);

/** Shopify dev shops use normal myshopify.com hosts. Only the two independently
 * verified domain and decimal Shop ID pairs may participate in a rehearsal. */
export function sandboxShopifyId(domain: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!requireDropshipSandbox(env)) return null;
  const pairs = (env.DROPSHIP_SHOPIFY_SANDBOX_SHOPS ?? "").split(",");
  const ids = new Map<string, string>();
  for (const pair of pairs) {
    const [shop, id, extra] = pair.split(":");
    if (extra !== undefined || !shopifyDomain.safeParse(shop).success || !id || !/^[1-9][0-9]*$/.test(id)) break;
    ids.set(shop, id);
  }
  const id = domain && ids.get(domain);
  if (pairs.length !== 2 || ids.size !== 2 || new Set(ids.values()).size !== 2 || !id) {
    throw new DropshipError("DROPSHIP_SANDBOX_SHOP_INVALID",
      "Two distinct approved Shopify development shops are required.", { retryable: false });
  }
  return id;
}

export function assertSandboxShopifyGrant(
  domain: string | null, accountId: string | null, config: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const id = sandboxShopifyId(domain, env);
  if (id === null) return;
  const proof = z.object({ tokenMetadata: z.object({ partnerDevelopment: z.literal(true) }) });
  if (id !== accountId || !proof.safeParse(config).success) {
    throw new DropshipError("DROPSHIP_SANDBOX_GRANT_INVALID",
      "The Shopify grant does not match a verified development shop.", { retryable: false });
  }
}

export function resolveShopifyAdminVersion(configured: unknown, env: NodeJS.ProcessEnv): string {
  const version = configured ?? env.DROPSHIP_SHOPIFY_GRAPHQL_API_VERSION ?? env.SHOPIFY_API_VERSION ?? DEFAULT_API_VERSION;
  // Earlier releases silently expose UNLISTED as ACTIVE.
  if (typeof version !== "string" || !/^\d{4}-(01|04|07|10)$/.test(version) || version < "2025-10") {
    throw new DropshipError("DROPSHIP_SHOPIFY_API_VERSION_INVALID", "Unsupported Shopify API version.");
  }
  return version;
}

interface ShopifyAdminOptions {
  /** Webhook reads must leave time for the receipt transaction and acknowledgement. */
  readonly timeoutMs?: number;
  readonly shopDomain: string;
  readonly accessToken: string;
  readonly apiVersion: string;
  readonly fetchImpl: typeof fetch;
}

const envelope = z.object({
  data: z.unknown(),
  errors: z.array(z.object({ extensions: z.object({ code: z.string().optional() }).optional() })).optional(),
  extensions: z.object({
    search: z.array(z.object({ warnings: z.array(z.unknown()) })).optional(),
  }).optional(),
});

/** Single attempt, with no redirects and no upstream text, secrets or request bodies in errors. */
export async function requestShopifyAdmin(
  options: ShopifyAdminOptions,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<unknown> {
  if (!shopifyDomain.safeParse(options.shopDomain).success || !shopifyAccessToken.safeParse(options.accessToken).success) {
    throw new DropshipError("DROPSHIP_SHOPIFY_CREDENTIAL_INVALID", "Invalid Shopify credentials.");
  }
  const version = resolveShopifyAdminVersion(options.apiVersion, {});
  sandboxShopifyId(options.shopDomain);
  const url = `https://${options.shopDomain}/admin/api/${version}/graphql.json`;
  const timeoutMs = options.timeoutMs ?? ADMIN_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > ADMIN_TIMEOUT_MS) {
    throw new DropshipError("DROPSHIP_SHOPIFY_TIMEOUT_INVALID", "Invalid Shopify request timeout.");
  }
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await options.fetchImpl(url, {
      method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": options.accessToken },
      body: JSON.stringify({ query, variables }),
    });
  } catch {
    throw new DropshipError("DROPSHIP_SHOPIFY_TRANSPORT_FAILED", "Shopify request failed.", { retryable: true });
  }
  if (!response.ok) {
    throw new DropshipError("DROPSHIP_SHOPIFY_HTTP_ERROR", "Shopify request was unsuccessful.", {
      status: response.status,
      retryable: response.status === 408 || response.status === 429 || response.status >= 500,
    });
  }
  const parsed = envelope.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new DropshipError("DROPSHIP_SHOPIFY_RESPONSE_INVALID", "Invalid Shopify response.", { retryable: true });
  }
  const errors = parsed.data.errors;
  if (errors?.length) {
    throw new DropshipError("DROPSHIP_SHOPIFY_GRAPHQL_ERROR", "Shopify returned errors.", {
      retryable: errors.every(error => ["THROTTLED", "INTERNAL_SERVER_ERROR"].includes(error.extensions?.code ?? "")),
    });
  }
  // An ignored orders filter can produce a seemingly successful page of
  // irrelevant rows. Never interpret a search warning as absence of sales.
  if (parsed.data.extensions?.search?.some(search => search.warnings.length > 0)) {
    throw new DropshipError("DROPSHIP_SHOPIFY_SEARCH_WARNING", "Shopify could not verify the search criteria.");
  }
  return parsed.data.data;
}
