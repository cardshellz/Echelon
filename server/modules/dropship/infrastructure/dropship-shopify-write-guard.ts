import { z } from "zod";
import { DropshipError } from "../domain/errors";
import { configuredShopifyTestStore } from "../domain/shopify-test-store";
import type { DropshipMarketplaceStoreCredentials } from "./dropship-marketplace-credentials";
import {
  assertSandboxShopifyGrant, requestShopifyAdmin, resolveShopifyAdminVersion, sandboxShopifyId, shopifyShop,
} from "./dropship-shopify-admin";

const storedPlan = z.object({
  tokenMetadata: z.object({ partnerDevelopment: z.boolean().optional() }).nullish(),
});
const developmentShop = z.object({
  shop: shopifyShop.extend({ plan: z.object({ partnerDevelopment: z.literal(true) }) }),
});
const identityQuery = "query DropshipShopIdentity { shop { id myshopifyDomain plan { partnerDevelopment } } }";

function deny(): never {
  throw new DropshipError("DROPSHIP_SHOPIFY_WRITE_TARGET_INVALID",
    "The Shopify store could not be verified for this operation.", { retryable: false });
}

// A partial pin match is never a production credential. A removed pin must
// also leave the saved development grant ineligible for production writes.
function writeTarget(
  credential: DropshipMarketplaceStoreCredentials,
  env: NodeJS.ProcessEnv,
): "production" | "development" | "sandbox" {
  const { vendorId, shopDomain, externalAccountId, config } = credential;
  if (credential.platform !== "shopify" || !shopDomain) deny();
  if (sandboxShopifyId(shopDomain, env) !== null) {
    assertSandboxShopifyGrant(shopDomain, externalAccountId, config, env);
    return "sandbox";
  }
  const plan = storedPlan.safeParse(config);
  if (!plan.success) deny();
  const development = plan.data.tokenMetadata?.partnerDevelopment === true;
  const pin = configuredShopifyTestStore(env);
  if (pin && (pin.vendorId === vendorId || pin.shopId === externalAccountId || pin.shopDomain === shopDomain)) {
    if (!development || pin.vendorId !== vendorId || pin.shopId !== externalAccountId || pin.shopDomain !== shopDomain) deny();
    return "development";
  }
  if (development) deny();
  return "production";
}

/** Test receipts never authorize shipment or cancellation on the shared site. */
export function assertShopifyOperationalStore(
  credential: DropshipMarketplaceStoreCredentials,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (writeTarget(credential, env) === "development") deny();
}

/** Only listing operations may write to a pinned development shop. Verify the
 * current plan with the mutation's token, without caching across job items. */
export async function assertShopifyWriteAllowed(
  credential: DropshipMarketplaceStoreCredentials,
  options: { fetchImpl: typeof fetch; now: Date; env?: NodeJS.ProcessEnv },
): Promise<void> {
  const env = options.env ?? process.env;
  const target = writeTarget(credential, env);
  if (target === "production") return;
  const now = options.now.getTime();
  if (!credential.shopDomain || !Number.isFinite(now)
    || !["connected", "grace_period"].includes(credential.status)
    || credential.providerEnvironment !== "production" || credential.externalAccountIdentityScheme !== "provider_user_id"
    || !(credential.externalAccountVerifiedAt instanceof Date) || !(credential.externalAccountVerifiedAt.getTime() <= now)
    || !credential.accessTokenRef?.trim()
    || (credential.accessTokenExpiresAt !== null && !(credential.accessTokenExpiresAt?.getTime() > now))) deny();

  const observed = developmentShop.safeParse(await requestShopifyAdmin({
    shopDomain: credential.shopDomain, accessToken: credential.accessToken, fetchImpl: options.fetchImpl,
    apiVersion: resolveShopifyAdminVersion(credential.config.apiVersion, env),
  }, identityQuery));
  if (!observed.success || observed.data.shop.id !== `gid://shopify/Shop/${credential.externalAccountId}`
    || observed.data.shop.myshopifyDomain !== credential.shopDomain || writeTarget(credential, env) !== target) deny();
}
