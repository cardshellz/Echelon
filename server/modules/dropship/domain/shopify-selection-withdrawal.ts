import { createHash } from "node:crypto";
import { z } from "zod";
import type { SelectionChangePreviewAnswer } from "../../../../shared/dropship/vendor-selection-changes";

const id = z.number().int().positive().safe();
export const shopifyRemovalRow = z.object({
  storeId: id,
  vendorId: id,
  status: z.string(),
  shop: z.string().nullable(),
  account: z.string().nullable(),
  environment: z.string().nullable(),
  scheme: z.string().nullable(),
  verifiedAt: z.date().nullable(),
  listingId: id,
  variantId: id,
  productId: id,
  sku: z.string().nullable(),
  externalListingId: z.string().nullable(),
  externalOfferId: z.string().nullable(),
  pushItemId: id.nullable(),
});
export type ShopifyRemovalRow = z.infer<typeof shopifyRemovalRow>;

export interface ShopifySelectionWrite {
  vendorId: number;
  revisionId: number;
  actor: { actorType: "vendor"; actorId: string };
  now: Date;
  repickedIds: readonly number[];
  removals: readonly ShopifyRemovalRow[];
}

export function byShop(rows: readonly ShopifyRemovalRow[]): Map<number, ShopifyRemovalRow[]> {
  const stores = new Map<number, ShopifyRemovalRow[]>();
  for (const row of rows) {
    const group = stores.get(row.storeId) ?? [];
    group.push(row);
    stores.set(row.storeId, group);
  }
  return stores;
}

/** Bind the exact local identities to consent. Never send account IDs or push metadata to the browser. */
export function previewShopifyRemoval(rows: readonly ShopifyRemovalRow[]): SelectionChangePreviewAnswer["shopifyWithdrawal"] {
  if (!rows.length) return undefined;
  const sorted = [...rows].sort((a, b) => a.storeId - b.storeId || a.listingId - b.listingId);
  return {
    hash: createHash("sha256").update(JSON.stringify(sorted)).digest("hex"),
    stores: Array.from(byShop(sorted), ([storeConnectionId, items]) => ({
      storeConnectionId, shop: items[0].shop?.trim() || `Shopify store #${storeConnectionId}`, count: items.length,
    })),
  };
}
