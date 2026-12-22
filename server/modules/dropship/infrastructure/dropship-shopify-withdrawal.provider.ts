import { z } from "zod";
import type { WithdrawalProvider, WithdrawalResult, WithdrawalTarget } from "../application/dropship-withdrawal-provider";
import { DropshipError } from "../domain/errors";
import {
  PgDropshipMarketplaceCredentialRepository,
  type DropshipMarketplaceCredentialRepository,
} from "./dropship-marketplace-credentials";
import {
  requestShopifyAdmin, resolveShopifyAdminVersion, shopifyAccessToken, shopifyDomain, shopifyShop,
} from "./dropship-shopify-admin";
import { assertShopifyWriteAllowed } from "./dropship-shopify-write-guard";
import { checkRecentShopifyOrders } from "./dropship-shopify-withdrawal-orders";

const localId = z.number().int().positive().safe();
const targetSchema = z.object({
  vendorId: localId,
  storeConnectionId: localId,
  listingId: localId,
  productId: localId,
  productVariantId: localId,
  platform: z.literal("shopify"),
  environment: z.literal("production"),
  accountId: z.string().regex(/^[1-9][0-9]*$/),
  shopDomain: shopifyDomain,
  externalListingId: z.string().regex(/^gid:\/\/shopify\/Product\/[1-9][0-9]*$/),
  externalOfferId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]*$/),
  sku: z.string().min(1).refine(value => value.trim() === value),
  lastPushJobId: localId,
  lastPushJobItemId: localId,
  verifyOnly: z.boolean(),
});
type Target = z.infer<typeof targetSchema>;

const inspectQuery = `
  query DropshipWithdrawalProduct($id: ID!) {
    shop { id myshopifyDomain }
    product(id: $id) {
      id status
      published: resourcePublicationsCount(onlyPublished: true) { count precision }
      includingFuture: resourcePublicationsCount(onlyPublished: false) { count precision }
      listing: metafield(namespace: "cardshellz_dropship", key: "listing_id") { type value }
      push: metafield(namespace: "cardshellz_dropship", key: "idempotency_key") { type value }
      variants(first: 2) { nodes { id sku } pageInfo { hasNextPage } }
    }
  }
`;

const draftMutation = `
  mutation DropshipWithdrawProduct($product: ProductUpdateInput!) {
    productUpdate(product: $product) {
      product { id status }
      userErrors { field }
    }
  }
`;

const count = z.object({ count: z.number().int().nonnegative().safe(), precision: z.literal("EXACT") });
const marker = z.object({ type: z.literal("single_line_text_field"), value: z.string() });
const observation = z.object({
  shop: shopifyShop,
  product: z.object({
    id: z.string(),
    status: z.enum(["DRAFT", "ARCHIVED", "ACTIVE", "UNLISTED"]),
    published: count,
    includingFuture: count,
    listing: marker,
    push: marker,
    variants: z.object({
      nodes: z.array(z.object({ id: z.string(), sku: z.string() })).length(1),
      pageInfo: z.object({ hasNextPage: z.literal(false) }),
    }),
  }),
});
const update = z.object({
  productUpdate: z.object({
    product: z.object({ id: z.string(), status: z.literal("DRAFT") }),
    userErrors: z.array(z.unknown()).length(0),
  }),
});

interface Dependencies {
  credentials: Pick<DropshipMarketplaceCredentialRepository, "loadForStoreConnection">;
  fetchImpl: typeof fetch;
  now: () => Date;
  env: NodeJS.ProcessEnv;
}
type Session = Parameters<typeof requestShopifyAdmin>[0] & {
  tokenRef: string;
  assertWriteAllowed: () => Promise<void>;
};

function review(code: string): WithdrawalResult {
  return { kind: "review", code };
}

function readFailure(error: unknown, code: string): WithdrawalResult {
  if (error instanceof DropshipError && error.context?.retryable !== true) return review(code);
  return { kind: "retry", code };
}

/** Only a fully matched active or unlisted product can proceed to authorization. */
async function inspect(session: Session, target: Target): Promise<WithdrawalResult | null> {
  const result = observation.safeParse(await requestShopifyAdmin(session, inspectQuery, { id: target.externalListingId }));
  if (!result.success) return review("SHOPIFY_PRODUCT_PROOF_INCOMPLETE");
  const { shop, product } = result.data;
  if (shop.id !== `gid://shopify/Shop/${target.accountId}` || shop.myshopifyDomain !== target.shopDomain) {
    return review("SHOPIFY_ACCOUNT_MISMATCH");
  }
  const [variant] = product.variants.nodes;
  if (product.id !== target.externalListingId || variant.id !== target.externalOfferId || variant.sku !== target.sku) {
    return review("SHOPIFY_PRODUCT_MISMATCH");
  }
  // The scheduled push runner's key plus the worker's item suffix. Custom
  // pushes whose key cannot be reconstructed require operator evidence.
  const key = `dropship-listing-push:job:${target.lastPushJobId}:${target.lastPushJobItemId}`;
  if (product.listing.value !== String(target.listingId) || product.push.value !== key) {
    return review("SHOPIFY_OWNERSHIP_MISMATCH");
  }
  if (product.includingFuture.count < product.published.count) return review("SHOPIFY_PUBLICATION_INCONSISTENT");
  if (product.status === "ACTIVE" || product.status === "UNLISTED") return null;
  // DRAFT and ARCHIVED make products unavailable across channels. Memberships
  // can remain, so preserve them for recovery. Future publications require review.
  if (product.includingFuture.count > product.published.count) return review("SHOPIFY_PUBLICATION_SCHEDULED");
  return { kind: "confirmed", code: product.published.count
    ? "SHOPIFY_OFF_SALE_PUBLICATIONS_RETAINED" : "SHOPIFY_OFF_SALE_UNPUBLISHED" };
}

export class ShopifyWithdrawalProvider implements WithdrawalProvider {
  constructor(private readonly deps: Dependencies) {}

  async withdraw(input: WithdrawalTarget, authorizeSend: () => Promise<boolean>): Promise<WithdrawalResult> {
    const parsed = targetSchema.safeParse(input);
    if (!parsed.success) return review("SHOPIFY_TARGET_INVALID");
    const target = parsed.data;
    let session: Session;
    try {
      session = await this.session(target);
      const observed = await inspect(session, target);
      if (observed) return observed;
      if (target.verifyOnly) return review("SHOPIFY_STILL_ACTIVE");
      const fresh = await this.session(target);
      if (fresh.tokenRef !== session.tokenRef || fresh.accessToken !== session.accessToken || fresh.apiVersion !== session.apiVersion) {
        return review("SHOPIFY_CREDENTIAL_CHANGED");
      }
      await fresh.assertWriteAllowed();
    } catch (error) {
      return readFailure(error, "SHOPIFY_INSPECTION_FAILED");
    }

    // Persist send intent before the only mutation. A lost claim, an ambiguous
    // commit, or a crashed worker must never lead to a second write.
    if (await authorizeSend() !== true) return review("SHOPIFY_SEND_NOT_AUTHORIZED");
    let acknowledged = false;
    try {
      const result = update.safeParse(await requestShopifyAdmin(session, draftMutation, {
        product: { id: target.externalListingId, status: "DRAFT" },
      }));
      acknowledged = result.success && result.data.productUpdate.product.id === target.externalListingId;
    } catch {
      // Even HTTP/GraphQL errors can follow a successful write. Read back now.
      acknowledged = false;
    }
    try {
      const observed = await inspect(session, target);
      if (observed) return observed;
      return review(acknowledged ? "SHOPIFY_STILL_ACTIVE" : "SHOPIFY_DRAFT_UNCONFIRMED");
    } catch (error) {
      return readFailure(error, "SHOPIFY_READBACK_FAILED");
    }
  }

  async checkOrders(input: WithdrawalTarget, since: Date, storeTargets: readonly WithdrawalTarget[]): Promise<WithdrawalResult> {
    const primary = targetSchema.safeParse(input);
    const targets = z.array(targetSchema).nonempty().safeParse(storeTargets);
    if (!primary.success || !targets.success) return review("SHOPIFY_ORDER_TARGET_INVALID");
    const target = primary.data;
    if (targets.data.some(row => row.vendorId !== target.vendorId || row.storeConnectionId !== target.storeConnectionId
      || row.accountId !== target.accountId || row.shopDomain !== target.shopDomain)) {
      return review("SHOPIFY_ORDER_TARGET_MISMATCH");
    }
    if (!(since instanceof Date)) return review("SHOPIFY_ORDER_RANGE_INVALID");
    const boundary = new Date(since.getTime());
    try {
      return await checkRecentShopifyOrders(await this.session(target), target, [target, ...targets.data], boundary, this.deps.now());
    } catch (error) {
      return readFailure(error, "SHOPIFY_ORDER_READ_FAILED");
    }
  }

  private async session(target: Target): Promise<Session> {
    const credential = await this.deps.credentials.loadForStoreConnection({
      vendorId: target.vendorId, storeConnectionId: target.storeConnectionId, platform: "shopify",
    });
    const now = this.deps.now().getTime();
    if (credential.vendorId !== target.vendorId || credential.storeConnectionId !== target.storeConnectionId
      || credential.platform !== target.platform || credential.providerEnvironment !== target.environment
      || !["connected", "grace_period"].includes(credential.status)
      || credential.externalAccountIdentityScheme !== "provider_user_id"
      || credential.externalAccountId !== target.accountId || credential.shopDomain !== target.shopDomain
      || !Number.isFinite(now) || !(credential.externalAccountVerifiedAt instanceof Date)
      || !(credential.externalAccountVerifiedAt.getTime() <= now)
      || !credential.accessTokenRef?.trim() || !shopifyAccessToken.safeParse(credential.accessToken).success
      || (credential.accessTokenExpiresAt !== null && !(credential.accessTokenExpiresAt.getTime() > now))) {
      throw new DropshipError("DROPSHIP_SHOPIFY_IDENTITY_INVALID", "Shopify credential identity could not be verified.");
    }
    return {
      shopDomain: target.shopDomain, accessToken: credential.accessToken, tokenRef: credential.accessTokenRef,
      assertWriteAllowed: () => assertShopifyWriteAllowed(credential, {
        fetchImpl: this.deps.fetchImpl, now: this.deps.now(), env: this.deps.env,
      }),
      apiVersion: resolveShopifyAdminVersion(credential.config.apiVersion, this.deps.env), fetchImpl: this.deps.fetchImpl,
    };
  }
}

export function createShopifyWithdrawalProvider(): WithdrawalProvider {
  return new ShopifyWithdrawalProvider({
    credentials: new PgDropshipMarketplaceCredentialRepository(), fetchImpl: fetch, env: process.env, now: () => new Date(),
  });
}
