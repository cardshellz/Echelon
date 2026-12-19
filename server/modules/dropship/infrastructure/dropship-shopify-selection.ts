import type { PoolClient } from "pg";
import { z } from "zod";
import { DropshipError } from "../domain/errors";
import {
  byShop, shopifyRemovalRow, type ShopifyRemovalRow, type ShopifySelectionWrite,
} from "../domain/shopify-selection-withdrawal";
import { managedListingPredicate, queueWithdrawal } from "./dropship-withdrawal-queue";

/** The save shares the worker's store-first lock order. The preview is read-only. */
export async function readShopifySelection(
  client: Pick<PoolClient, "query">, vendorId: number, removedIds: readonly number[], lock: boolean,
): Promise<ShopifyRemovalRow[]> {
  if (lock) {
    await client.query(`SELECT id FROM dropship.dropship_store_connections
      WHERE vendor_id=$1 AND platform='shopify' ORDER BY id FOR UPDATE`, [vendorId]);
  }
  if (!removedIds.length) return [];
  const listings = await client.query(`
    SELECT sc.id AS "storeId", sc.vendor_id AS "vendorId", sc.status, sc.shop_domain AS shop,
      sc.external_account_id AS account, sc.provider_environment AS environment,
      sc.external_account_identity_scheme AS scheme, sc.external_account_verified_at AS "verifiedAt",
      l.id AS "listingId", l.product_variant_id AS "variantId", pv.product_id AS "productId", pv.sku,
      l.external_listing_id AS "externalListingId", l.external_offer_id AS "externalOfferId",
      (SELECT max(i.id) FROM dropship.dropship_listing_push_job_items i
       WHERE i.listing_id=l.id AND i.status='completed') AS "pushItemId"
    FROM dropship.dropship_store_connections sc
    JOIN dropship.dropship_vendor_listings l ON l.store_connection_id=sc.id AND l.vendor_id=sc.vendor_id
    JOIN catalog.product_variants pv ON pv.id=l.product_variant_id
    WHERE sc.vendor_id=$1 AND sc.platform='shopify' AND l.platform='shopify'
      AND l.product_variant_id=ANY($2::integer[]) AND ${managedListingPredicate}
    ORDER BY sc.id,l.id ${lock ? "FOR UPDATE OF l NOWAIT" : ""}`, [vendorId, removedIds]);
  return z.array(shopifyRemovalRow).parse(listings.rows);
}

export async function writeShopifySelection(client: PoolClient, input: ShopifySelectionWrite): Promise<void> {
  if (input.repickedIds.length) await supersedeUnsent(client, input);
  for (const [id, rows] of byShop(input.removals)) {
    const store = rows[0];
    const key = `shopify-selection:${input.revisionId}`;
    const result = await queueWithdrawal(client, {
      store: { id, vendor_id: input.vendorId, platform: "shopify", status: store.status,
        external_account_id: store.account, provider_environment: store.environment, shop_domain: store.shop },
      variants: rows.map(row => row.variantId), key, actor: input.actor, now: input.now, graceMs: 0,
      consent: true, reason: "Vendor removed the product from their selection.",
    });
    // Recheck the exact captured identities, including a newer completed push that
    // could have appeared between the plan and the insert at READ COMMITTED.
    const actual = await client.query(`
      SELECT i.listing_id, i.push_job_item_id FROM dropship.dropship_store_withdrawal_items i
      JOIN dropship.dropship_store_withdrawals w ON w.id=i.request_id
      WHERE w.vendor_id=$1 AND w.store_connection_id=$2 AND w.scope='selection' AND w.request_key=$3
      ORDER BY i.listing_id`, [input.vendorId, id, key]);
    if (result?.total !== rows.length || actual.rowCount !== rows.length || rows.some((row, index) =>
      actual.rows[index].listing_id !== row.listingId || actual.rows[index].push_job_item_id !== row.pushItemId)) {
      throw new DropshipError("DROPSHIP_WITHDRAWAL_CONFLICT", "Shopify listings changed. Check the selection and save again.");
    }
  }
}

async function supersedeUnsent(client: PoolClient, input: ShopifySelectionWrite): Promise<void> {
  const open = await client.query<{ id: number; listing_id: number; state: string; sent_at: Date | null }>(`
    SELECT w.id, i.listing_id, i.state, i.sent_at
    FROM dropship.dropship_store_withdrawals w
    JOIN dropship.dropship_store_withdrawal_items i ON i.request_id=w.id
    WHERE w.vendor_id=$1 AND w.platform='shopify' AND w.scope='selection' AND w.state<>'finished'
      AND i.product_variant_id=ANY($2::integer[]) AND i.state IN ('pending','review')
    ORDER BY w.id,i.listing_id FOR UPDATE OF w,i`, [input.vendorId, input.repickedIds]);
  if (!open.rows.length) return;
  if (open.rows.some(row => row.sent_at !== null)) {
    throw new DropshipError("DROPSHIP_WITHDRAWAL_CONFLICT",
      "A Shopify removal was already sent. Wait for verification before selecting this size again.");
  }
  const ids = [...new Set(open.rows.map(row => row.id))];
  const updated = await client.query(`
    UPDATE dropship.dropship_store_withdrawal_items SET state='superseded', last_code='REPICKED_BEFORE_SEND'
    WHERE request_id=ANY($1::integer[]) AND product_variant_id=ANY($2::integer[])
      AND state IN ('pending','review') AND sent_at IS NULL`, [ids, input.repickedIds]);
  if (updated.rowCount !== open.rows.length) throw new Error("SHOPIFY_SELECTION_SUPERSESSION_CONFLICT");
  // Invalidate an outstanding worker claim before its send reservation. Other
  // products in the same request keep their own pending or review state.
  const parents = await client.query(`
    UPDATE dropship.dropship_store_withdrawals w
    SET version=w.version+1, updated_at=$2,
        state=CASE WHEN remaining.open THEN w.state ELSE 'finished' END,
        finished_at=CASE WHEN remaining.open THEN NULL ELSE $2::timestamptz END
    FROM (
      SELECT request_id, bool_or(state IN ('pending','review')) AS open
      FROM dropship.dropship_store_withdrawal_items WHERE request_id=ANY($1::integer[]) GROUP BY request_id
    ) remaining WHERE w.id=remaining.request_id`, [ids, input.now]);
  if (parents.rowCount !== ids.length) throw new Error("SHOPIFY_SELECTION_REQUEST_MOVED");
  const audited = await client.query(`
    INSERT INTO dropship.dropship_audit_events (vendor_id,store_connection_id,entity_type,entity_id,event_type,
      actor_type,actor_id,severity,payload,created_at)
    SELECT w.vendor_id,w.store_connection_id,'store_withdrawal',w.id::text,'listing_withdrawal_superseded',
      'vendor',$2,'info',jsonb_build_object('revisionId',$3::integer,'listingId',prior.listing_id,
        'from',prior.state,'to','superseded'),$4
    FROM jsonb_to_recordset($1::jsonb) AS prior(id integer, listing_id integer, state text)
    JOIN dropship.dropship_store_withdrawals w ON w.id=prior.id`,
  [JSON.stringify(open.rows), input.actor.actorId, input.revisionId, input.now]);
  if (audited.rowCount !== open.rows.length) throw new Error("SHOPIFY_SELECTION_AUDIT_INCOMPLETE");
}
