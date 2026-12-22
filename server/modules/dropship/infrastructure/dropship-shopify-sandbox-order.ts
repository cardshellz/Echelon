import { z } from "zod";
import type { DropshipClock } from "../application/dropship-ports";
import { DropshipError } from "../domain/errors";
import {
  PgDropshipMarketplaceCredentialRepository,
  type DropshipMarketplaceCredentialRepository,
} from "./dropship-marketplace-credentials";
import type { DropshipOrderIntakeSourceStoreConnection } from "./dropship-order-intake-source.repository";
import { requestShopifyAdmin, resolveShopifyAdminVersion, shopifyShop } from "./dropship-shopify-admin";

const orderQuery = `
  query DropshipSandboxOrderOwner($id: ID!) {
    shop { id myshopifyDomain plan { partnerDevelopment } }
    order(id: $id) { id }
  }
`;
const observation = z.object({
  shop: shopifyShop.extend({ plan: z.object({ partnerDevelopment: z.literal(true) }) }),
  order: z.object({ id: z.string() }),
});
const developmentGrant = z.object({ tokenMetadata: z.object({ partnerDevelopment: z.literal(true) }) });

export interface SandboxOrderReader {
  credentials: Pick<DropshipMarketplaceCredentialRepository, "loadForStoreConnection">;
  fetchImpl: typeof fetch;
}

/** Older signed order payloads omit test. Never coerce strings, numbers or null. */
export function shouldIgnoreShopifyTestOrder(order: Record<string, unknown>, sandboxShopId: string | null): boolean {
  if (order.test !== undefined && typeof order.test !== "boolean") {
    throw new DropshipError("DROPSHIP_SHOPIFY_ORDER_TEST_INVALID",
      "Shopify order test must be a boolean when present.", { retryable: false });
  }
  return sandboxShopId === null && order.test === true;
}

function deny(): never {
  throw new DropshipError("DROPSHIP_SANDBOX_ORDER_INVALID",
    "The order could not be matched to the approved development shop.", { retryable: false });
}

// Credential errors can contain private context. Do not forward the cause.
function unavailable(): never {
  throw new DropshipError("DROPSHIP_SANDBOX_ORDER_CHECK_UNAVAILABLE",
    "Shopify order verification is unavailable.", { retryable: true });
}

/** A valid signed body can be replayed with the other approved domain header.
 * Verify the exact order and shop in one read with the selected vendor's grant. */
export async function verifySandboxShopifyOrder(input: {
  store: DropshipOrderIntakeSourceStoreConnection;
  shopDomain: string;
  shopId: string;
  orderGid: string;
  order: Record<string, unknown>;
  clock: DropshipClock;
  env: NodeJS.ProcessEnv;
  reader?: SandboxOrderReader;
}): Promise<void> {
  const { store, shopDomain, shopId, orderGid, order } = input;
  const { vendorId, storeConnectionId } = store;
  if (store.platform !== "shopify" || store.shopDomain !== shopDomain || store.status !== "connected"
    || !Number.isSafeInteger(vendorId) || vendorId <= 0
    || !Number.isSafeInteger(storeConnectionId) || storeConnectionId <= 0) deny();
  // The grant is persisted before webhook destinations are checked. Defer
  // delivery until that setup has finished, without sending a provider read.
  if (store.setupStatus !== "ready") unavailable();
  if (store.partnerDevelopment !== true || store.externalAccountId !== shopId) deny();

  // The mapper accepts either field. Do not allow contradictory IDs or lossy numbers.
  if (!/^gid:\/\/shopify\/Order\/[1-9][0-9]*$/.test(orderGid)
    || (order.admin_graphql_api_id !== undefined && order.admin_graphql_api_id !== orderGid)
    || (order.id !== undefined && (
      (typeof order.id !== "string" && !Number.isSafeInteger(order.id))
      || "gid://shopify/Order/" + String(order.id) !== orderGid
    ))) deny();

  const reader = input.reader ?? { credentials: new PgDropshipMarketplaceCredentialRepository(), fetchImpl: fetch };
  const grant = await reader.credentials.loadForStoreConnection({ vendorId, storeConnectionId, platform: "shopify" })
    .catch(unavailable);
  const now = input.clock.now().getTime();
  // Shopify OAuth persists development shops as production API hosts, with
  // partnerDevelopment recorded separately in the token metadata.
  if (grant.vendorId !== vendorId || grant.storeConnectionId !== storeConnectionId || grant.platform !== "shopify"
    || grant.status !== "connected" || grant.shopDomain !== shopDomain || grant.externalAccountId !== shopId
    || grant.providerEnvironment !== "production" || grant.externalAccountIdentityScheme !== "provider_user_id"
    || !(grant.externalAccountVerifiedAt instanceof Date) || !(grant.externalAccountVerifiedAt.getTime() <= now)
    || (grant.accessTokenExpiresAt !== null && !(grant.accessTokenExpiresAt?.getTime() > now))
    || !grant.accessTokenRef?.trim() || !developmentGrant.safeParse(grant.config).success) deny();
  if (grant.accessTokenRef !== store.accessTokenRef) unavailable();

  const result = observation.safeParse(await requestShopifyAdmin({
    shopDomain, accessToken: grant.accessToken, fetchImpl: reader.fetchImpl,
    apiVersion: resolveShopifyAdminVersion(grant.config.apiVersion, input.env),
  }, orderQuery, { id: orderGid }).catch(unavailable));
  if (!result.success || result.data.shop.id !== "gid://shopify/Shop/" + shopId
    || result.data.shop.myshopifyDomain !== shopDomain || result.data.order.id !== orderGid) deny();
}
