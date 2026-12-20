import type { PoolClient } from "pg";
import { z } from "zod";
import { LISTING_END_IDENTITY_ISSUE_CODES } from "../domain/listing-end-claims";
import { storedIntentSku } from "../domain/marketplace-sync-history";
import type { WithdrawalTarget } from "../application/dropship-withdrawal-provider";

const key = z.number().int().positive().safe();
const exact = z
  .string()
  .min(1)
  .max(255)
  .refine((v) => v.trim() === v);
export const requestSchema = z.object({
  id: key,
  vendor_id: key,
  store_connection_id: key,
  version: key,
  scope: z.enum(["disconnect", "selection"]),
  state: z.enum(["pending", "review", "finished"]),
  next_at: z.date(),
  platform: z.enum(["ebay", "shopify"]),
  account_id: z.string(),
  environment: z.string(),
  shop_domain: z.string().nullable(),
  started_at: z.date(),
  check_attempts: z.number().int().nonnegative(),
});
export type RequestRow = z.infer<typeof requestSchema>;

export const storeSchema = z.object({
  id: key,
  vendor_id: key,
  status: z.string(),
  platform: z.string(),
  external_account_id: z.string().nullable(),
  external_account_identity_scheme: z.string().nullable(),
  external_account_verified_at: z.date().nullable(),
  provider_environment: z.string().nullable(),
  shop_domain: z.string().nullable(),
  last_order_sync_at: z.date().nullable(),
  setup_status: z.string(),
});
export type StoreRow = z.infer<typeof storeSchema>;

export function sameAccount(w: RequestRow, s: StoreRow): boolean {
  return (
    w.vendor_id === s.vendor_id &&
    w.store_connection_id === s.id &&
    w.platform === s.platform &&
    exact.safeParse(w.account_id).success &&
    w.account_id === s.external_account_id &&
    s.external_account_verified_at !== null &&
    s.external_account_identity_scheme === "provider_user_id" &&
    s.provider_environment === w.environment &&
    (w.environment === "production" || w.environment === "sandbox") &&
    w.shop_domain === s.shop_domain
  );
}

const push = z.object({
  sku: exact.optional(),
  marketplaceConfig: z.object({ marketplaceId: exact.optional() }).nullish(),
});
const itemSchema = z.object({
  listing_id: key,
  product_id: key,
  product_variant_id: key,
  external_listing_id: exact,
  external_offer_id: exact,
  job_id: key,
  push_job_item_id: key,
  intent: z.unknown(),
  sent_at: z.date().nullable(),
  verification_only: z.boolean(),
  marketplace_issue_codes: z.array(z.string()),
  stable: z.literal(true),
  unique_scope: z.literal(true),
});

export async function readTargets(
  client: PoolClient,
  request: RequestRow,
  listingId: number | null,
): Promise<WithdrawalTarget[]> {
  // No SKU-only fallback. Re-bind the exact completed publication, owner, variant and both
  // marketplace IDs every time, including the transaction admitting the outbound write.
  const rows = await client.query(
    `
    SELECT wi.listing_id, pv.product_id, wi.product_variant_id, wi.external_listing_id, wi.external_offer_id,
      wi.sent_at, wi.verification_only, wi.push_job_item_id, pi.job_id, pi.result->'listingIntent' AS intent, l.marketplace_issue_codes,
      (l.vendor_id=$2 AND l.store_connection_id=$3 AND l.platform=$4
        AND l.external_listing_id=wi.external_listing_id AND l.external_offer_id=wi.external_offer_id
        AND (wi.state <> 'confirmed' OR (l.status='ended' AND l.pushed_quantity=0))
        AND l.product_variant_id=wi.product_variant_id AND pj.vendor_id=$2 AND pj.store_connection_id=$3
        AND pi.status='completed' AND pi.listing_id=l.id AND pi.product_variant_id=l.product_variant_id
        AND pi.result#>>'{push,externalListingId}'=wi.external_listing_id
        AND pi.result#>>'{push,externalOfferId}'=wi.external_offer_id
        AND NOT EXISTS (SELECT 1 FROM dropship.dropship_listing_push_job_items newer WHERE newer.listing_id=l.id
          AND newer.id>pi.id AND newer.status IN ('completed','processing','queued'))
        AND NOT EXISTS (SELECT 1 FROM dropship.dropship_listing_end_requests er
          WHERE er.listing_id=l.id AND er.state IN ('pending','ending','failed'))
        AND NOT EXISTS (SELECT 1 FROM dropship.dropship_listing_push_jobs j
          WHERE j.store_connection_id=$3 AND j.status IN ('queued','processing'))
        AND ($6 <> 'selection' OR NOT EXISTS (SELECT 1 FROM dropship.dropship_vendor_selected_variants v
          WHERE v.vendor_id=$2 AND v.product_variant_id=l.product_variant_id))
      ) AS stable,
      NOT EXISTS (SELECT 1 FROM dropship.dropship_vendor_listings sibling
        JOIN dropship.dropship_store_connections other ON other.id=sibling.store_connection_id
        WHERE sibling.id<>l.id AND sibling.platform=$4 AND other.external_account_id=$7
        AND other.provider_environment=$8 AND (sibling.external_listing_id=wi.external_listing_id
          OR sibling.external_offer_id=wi.external_offer_id)) AS unique_scope
    FROM dropship.dropship_store_withdrawal_items wi
    JOIN dropship.dropship_vendor_listings l ON l.id=wi.listing_id
    LEFT JOIN catalog.product_variants pv ON pv.id=l.product_variant_id
    LEFT JOIN dropship.dropship_listing_push_job_items pi ON pi.id=wi.push_job_item_id
    LEFT JOIN dropship.dropship_listing_push_jobs pj ON pj.id=pi.job_id
    WHERE wi.request_id=$1 AND wi.state <> 'superseded' AND ($5::int IS NULL OR wi.listing_id=$5)
    ORDER BY wi.listing_id FOR UPDATE OF l,wi`,
    [
      request.id,
      request.vendor_id,
      request.store_connection_id,
      request.platform,
      listingId,
      request.scope,
      request.account_id,
      request.environment,
    ],
  );
  const targets: WithdrawalTarget[] = [];
  for (const row of rows.rows) {
    const item = itemSchema.safeParse(row);
    if (
      !item.success ||
      item.data.marketplace_issue_codes.some((code) => LISTING_END_IDENTITY_ISSUE_CODES.includes(code))
    )
      return [];
    const i = item.data;
    const intent = push.safeParse(i.intent);
    const sku = storedIntentSku(i.intent);
    if (!sku || !intent.success) return [];
    targets.push({
      vendorId: request.vendor_id,
      storeConnectionId: request.store_connection_id,
      listingId: i.listing_id,
      productId: i.product_id,
      productVariantId: i.product_variant_id,
      platform: request.platform,
      accountId: request.account_id,
      environment: z.enum(["production", "sandbox"]).parse(request.environment),
      shopDomain: request.shop_domain,
      marketplaceId: intent.data.marketplaceConfig?.marketplaceId ?? null,
      externalListingId: i.external_listing_id,
      externalOfferId: i.external_offer_id,
      sku,
      lastPushJobId: i.job_id,
      lastPushJobItemId: i.push_job_item_id,
      verifyOnly: i.sent_at !== null || i.verification_only,
    });
  }
  return targets;
}
