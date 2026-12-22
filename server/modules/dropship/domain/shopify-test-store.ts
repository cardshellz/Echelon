import { shopifyTestOrderSchema } from "../../../../shared/dropship/shopify-test-orders";
import { DropshipError } from "./errors";
import { requireDropshipSandbox } from "./dropship-sandbox";

export interface ShopifyTestTarget {
  vendorId: number;
  shopDomain: string;
  shopId: string;
}

// One explicit vendor and independently verified development shop. Neither an
// unsigned shop header nor a QA flag alone can select this delivery path.
export function configuredShopifyTestStore(env: NodeJS.ProcessEnv = process.env): ShopifyTestTarget | null {
  const raw = env.DROPSHIP_SHOPIFY_TEST_STORE;
  if (raw === undefined) return null;
  const [vendor, shopDomain, shopId, extra] = raw.split(":");
  if (requireDropshipSandbox(env) || extra !== undefined || !/^[1-9][0-9]{0,9}$/.test(vendor)
    || Number(vendor) > 2_147_483_647 || !shopifyTestOrderSchema.shape.shopDomain.safeParse(shopDomain).success
    || !shopId || !/^[1-9][0-9]{0,19}$/.test(shopId)) {
    throw new DropshipError("DROPSHIP_SHOPIFY_TEST_CONFIG_INVALID",
      "Verify the approved vendor, development store and Shopify ID.", { retryable: false });
  }
  return { vendorId: Number(vendor), shopDomain, shopId };
}

export function authorizeShopifyTestStore(vendorId: number, domain: string | null): ShopifyTestTarget | null {
  const target = configuredShopifyTestStore();
  if (!target || (target.vendorId !== vendorId && target.shopDomain !== domain)) return null;
  if (target.vendorId !== vendorId || target.shopDomain !== domain) {
    throw new DropshipError("DROPSHIP_SHOPIFY_SHOP_IDENTITY_INVALID",
      "Use the approved development store and its assigned vendor account.", { retryable: false });
  }
  return target;
}
