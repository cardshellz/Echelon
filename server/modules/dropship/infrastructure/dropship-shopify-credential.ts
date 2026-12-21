import { DropshipError } from "../domain/errors";
import { assertSandboxShopifyGrant } from "./dropship-shopify-admin";
import type {
  DropshipMarketplaceCredentialRepository,
  DropshipMarketplaceStoreCredentials,
} from "./dropship-marketplace-credentials";

type StoreOwner = Pick<DropshipMarketplaceStoreCredentials, "vendorId" | "storeConnectionId">;

/** Bind a provider call to the requested store even if a credential source
 * returns another connected shop. Never mark the other shop as unauthorized. */
export async function loadShopifyCredential(
  repository: DropshipMarketplaceCredentialRepository,
  { vendorId, storeConnectionId }: StoreOwner,
): Promise<DropshipMarketplaceStoreCredentials & { shopDomain: string }> {
  if (!Number.isSafeInteger(vendorId) || vendorId <= 0
      || !Number.isSafeInteger(storeConnectionId) || storeConnectionId <= 0) {
    throw new DropshipError("DROPSHIP_SHOPIFY_CREDENTIAL_OWNER_INVALID",
      "A valid Shopify vendor and store are required.", { retryable: false });
  }
  const credential = await repository.loadForStoreConnection({ vendorId, storeConnectionId, platform: "shopify" });
  if (credential.platform !== "shopify") {
    throw new DropshipError("DROPSHIP_SHOPIFY_CREDENTIAL_PLATFORM_MISMATCH", "Shopify credential platform mismatch.", {
      platform: credential.platform,
      retryable: false,
    });
  }
  if (credential.vendorId !== vendorId || credential.storeConnectionId !== storeConnectionId) {
    throw new DropshipError("DROPSHIP_SHOPIFY_CREDENTIAL_OWNER_MISMATCH",
      "The returned credential does not belong to this Shopify store.", { retryable: false });
  }
  if (!credential.shopDomain?.trim()) {
    throw new DropshipError("DROPSHIP_SHOPIFY_SHOP_DOMAIN_REQUIRED", "Shopify shop domain is required.", {
      retryable: false,
    });
  }
  assertSandboxShopifyGrant(credential.shopDomain, credential.externalAccountId, credential.config);
  return { ...credential, shopDomain: credential.shopDomain };
}
