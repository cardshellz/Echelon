import { z } from "zod";
import { DropshipError } from "../domain/errors";

const DEFAULT_API_VERSION = "2026-04";
const ADMIN_TIMEOUT_MS = 15_000;

export const shopifyDomain = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/);
export const shopifyShop = z.object({
  id: z.string().regex(/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/),
  myshopifyDomain: shopifyDomain,
});
export const shopifyAccessToken = z.string().regex(/^[!-~]+$/);

export function resolveShopifyAdminVersion(configured: unknown, env: NodeJS.ProcessEnv): string {
  const version = configured ?? env.DROPSHIP_SHOPIFY_GRAPHQL_API_VERSION ?? env.SHOPIFY_API_VERSION ?? DEFAULT_API_VERSION;
  // Earlier releases silently expose UNLISTED as ACTIVE.
  if (typeof version !== "string" || !/^\d{4}-(01|04|07|10)$/.test(version) || version < "2025-10") {
    throw new DropshipError("DROPSHIP_SHOPIFY_API_VERSION_INVALID", "Unsupported Shopify API version.");
  }
  return version;
}

interface ShopifyAdminOptions {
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
  const url = `https://${options.shopDomain}/admin/api/${version}/graphql.json`;
  const signal = AbortSignal.timeout(ADMIN_TIMEOUT_MS);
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
