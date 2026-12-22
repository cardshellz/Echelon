import { z } from "zod";
import type { DropshipClock } from "../application/dropship-ports";
import { DropshipError } from "../domain/errors";
import {
  PgDropshipMarketplaceCredentialRepository,
  type DropshipMarketplaceCredentialRepository,
} from "./dropship-marketplace-credentials";
import type { DropshipOrderIntakeSourceStoreConnection } from "./dropship-order-intake-source.repository";
import { requestShopifyAdmin, resolveShopifyAdminVersion, shopifyShop } from "./dropship-shopify-admin";

const WEBHOOK_READ_TIMEOUT_MS = 3_000;
const liveOrderQuery = `
  query DropshipLiveOrderOwner($id: ID!) {
    shop { id myshopifyDomain plan { partnerDevelopment } }
    order(id: $id) { id test cancelledAt displayFinancialStatus }
  }
`;
const orderQuery = `
  query DropshipSandboxOrderOwner($id: ID!) {
    shop { id myshopifyDomain plan { partnerDevelopment } }
    order(id: $id) { id }
  }
`;
// Bound query cost and reject truncated orders instead of combining multiple snapshots.
export const SHOPIFY_TEST_ORDER_LINE_LIMIT = 100;
const testOrderQuery = `
  query DropshipTestOrder($id: ID!) {
    shop { id myshopifyDomain plan { partnerDevelopment } }
    order(id: $id) {
      id test cancelledAt displayFinancialStatus
      lineItems(first: ${SHOPIFY_TEST_ORDER_LINE_LIMIT}) {
        pageInfo { hasNextPage }
        nodes { id sku quantity currentQuantity product { id } variant { id } }
      }
    }
  }
`;
const observation = z.object({
  shop: shopifyShop.extend({ plan: z.object({ partnerDevelopment: z.boolean() }) }),
  order: z.object({ id: z.string() }).passthrough(),
});
const developmentGrant = z.object({ tokenMetadata: z.object({ partnerDevelopment: z.literal(true) }) });
const liveGrant = z.object({ tokenMetadata: z.object({ partnerDevelopment: z.literal(false).optional() }).nullish() });
const currentLiveOrder = z.object({
  test: z.literal(false), cancelledAt: z.string().nullable(), displayFinancialStatus: z.string(),
});

export interface ShopifyOrderReader {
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

export function denyDevelopmentOrder(): never {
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
export interface ShopifyOrderProofInput {
  store: DropshipOrderIntakeSourceStoreConnection;
  shopDomain: string;
  shopId: string;
  orderGid: string;
  order: Record<string, unknown>;
  clock: DropshipClock;
  env: NodeJS.ProcessEnv;
  reader?: ShopifyOrderReader;
}


export async function verifySandboxShopifyOrder(input: ShopifyOrderProofInput): Promise<void> {
  await readShopifyDevelopmentOrder(input, "ownership");
}

export async function readShopifyDevelopmentOrder(
  input: ShopifyOrderProofInput,
  evidence: "ownership" | "testOrder",
): Promise<Record<string, unknown>> {
  return readBoundShopifyOrder(input, evidence);
}

/** Shopify signs the body, not the routing headers. Verify ownership using
 * the receiving merchant's grant before creating any actionable order. */
export async function verifyLiveShopifyOrder(
  input: ShopifyOrderProofInput & { headerShopId?: string },
): Promise<"verified" | "cancelled" | "no_longer_paid"> {
  const { order, shopDomain, shopId, headerShopId } = input;
  if (!/^[1-9][0-9]{0,19}$/.test(shopId) || (headerShopId !== undefined && headerShopId !== shopId)
    || (order.shop_id !== undefined && order.shop_id !== shopId
      && !(Number.isSafeInteger(order.shop_id) && String(order.shop_id) === shopId))
    || (order.shop_domain !== undefined && order.shop_domain !== shopDomain)
    || (order.myshopify_domain !== undefined && order.myshopify_domain !== shopDomain)
    || (order.test !== undefined && order.test !== false)) denyLiveOrder();
  const verified = currentLiveOrder.safeParse(await readBoundShopifyOrder(input, "live"));
  if (!verified.success) denyLiveOrder();
  if (verified.data.cancelledAt !== null) return "cancelled";
  if (["REFUNDED", "VOIDED", "PARTIALLY_REFUNDED"].includes(verified.data.displayFinancialStatus)) return "no_longer_paid";
  // Shopify may publish the webhook before payment status is visible to the API.
  if (!["PAID", "PARTIALLY_PAID"].includes(verified.data.displayFinancialStatus)) liveUnavailable();
  return "verified";
}

function denyLiveOrder(): never {
  throw new DropshipError("DROPSHIP_SHOPIFY_ORDER_OWNER_INVALID",
    "Shopify could not confirm this order for the connected store.", { retryable: false });
}

function liveUnavailable(): never {
  throw new DropshipError("DROPSHIP_SHOPIFY_ORDER_CHECK_UNAVAILABLE",
    "Shopify order verification is temporarily unavailable.", { retryable: true });
}

async function readBoundShopifyOrder(
  input: ShopifyOrderProofInput,
  evidence: "ownership" | "testOrder" | "live",
): Promise<Record<string, unknown>> {
  const live = evidence === "live";
  const deny: () => never = live ? denyLiveOrder : denyDevelopmentOrder;
  const defer: () => never = live ? liveUnavailable : unavailable;
  const { store, shopDomain, shopId, orderGid, order } = input;
  const { vendorId, storeConnectionId } = store;
  if (store.platform !== "shopify" || store.shopDomain !== shopDomain || store.status !== "connected"
    || !Number.isSafeInteger(vendorId) || vendorId <= 0
    || !Number.isSafeInteger(storeConnectionId) || storeConnectionId <= 0) deny();
  // The grant is persisted before webhook destinations are checked. Defer
  // delivery until that setup has finished, without sending a provider read.
  if (store.setupStatus !== "ready") defer();
  if ((live ? store.partnerDevelopment === true : store.partnerDevelopment !== true) || store.externalAccountId !== shopId) deny();

  // The mapper accepts either field. Do not allow contradictory IDs or lossy numbers.
  if (!/^gid:\/\/shopify\/Order\/[1-9][0-9]*$/.test(orderGid)
    || (order.admin_graphql_api_id !== undefined && order.admin_graphql_api_id !== orderGid)
    || (order.id !== undefined && (
      (typeof order.id !== "string" && !Number.isSafeInteger(order.id))
      || "gid://shopify/Order/" + String(order.id) !== orderGid
    ))) deny();

  const reader = input.reader ?? { credentials: new PgDropshipMarketplaceCredentialRepository(), fetchImpl: fetch };
  const grant = await reader.credentials.loadForStoreConnection({ vendorId, storeConnectionId, platform: "shopify" })
    .catch(defer);
  const now = input.clock.now().getTime();
  // Shopify OAuth persists development shops as production API hosts, with
  // partnerDevelopment recorded separately in the token metadata.
  if (grant.vendorId !== vendorId || grant.storeConnectionId !== storeConnectionId || grant.platform !== "shopify"
    || grant.status !== "connected" || grant.shopDomain !== shopDomain || grant.externalAccountId !== shopId
    || grant.providerEnvironment !== "production" || grant.externalAccountIdentityScheme !== "provider_user_id"
    || !(grant.externalAccountVerifiedAt instanceof Date) || !(grant.externalAccountVerifiedAt.getTime() <= now)
    || (grant.accessTokenExpiresAt !== null && !(grant.accessTokenExpiresAt?.getTime() > now))
    || !grant.accessTokenRef?.trim() || !(live ? liveGrant : developmentGrant).safeParse(grant.config).success) deny();
  if (grant.accessTokenRef !== store.accessTokenRef) defer();

  const result = observation.safeParse(await requestShopifyAdmin({
    shopDomain, accessToken: grant.accessToken, fetchImpl: reader.fetchImpl,
    apiVersion: resolveShopifyAdminVersion(grant.config.apiVersion, input.env), timeoutMs: WEBHOOK_READ_TIMEOUT_MS,
  }, live ? liveOrderQuery : evidence === "testOrder" ? testOrderQuery : orderQuery, { id: orderGid }).catch(defer));
  if (live && !result.success) defer();
  if (!result.success || result.data.shop.id !== "gid://shopify/Shop/" + shopId
    || result.data.shop.plan.partnerDevelopment !== !live
    || result.data.shop.myshopifyDomain !== shopDomain || result.data.order.id !== orderGid) deny();
  return result.data.order;
}
