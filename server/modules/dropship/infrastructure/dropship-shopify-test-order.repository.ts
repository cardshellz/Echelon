import type { Pool } from "pg";
import { z } from "zod";
import { shopifyTestOrderSchema, type ShopifyTestOrder } from "../../../../shared/dropship/shopify-test-orders";
import type {
  DropshipShopifyTestOrderRepository,
  RecordShopifyTestOrderInput,
} from "../application/dropship-shopify-test-order-service";

const vendorIdSchema = z.number().int().positive().max(2_147_483_647);
const recentOrderLimit = 50;

// Only the JSON boolean written by setQaTestMode authorizes a test receipt.
const eligibleVendor = `
  v.id = $1 AND v.status IN ('onboarding', 'active') AND v.standing_reason IS NULL
  AND v.entitlement_status = 'active'
  AND v.metadata -> 'isQaTestAccount' = 'true'::jsonb`;

const eligibleStore = `
  sc.platform = 'shopify' AND sc.status = 'connected' AND sc.setup_status = 'ready'
  AND sc.access_token_ref ~ '[^[:space:]]'
  AND sc.config -> 'tokenMetadata' -> 'partnerDevelopment' = 'true'::jsonb`;

export class PostgresDropshipShopifyTestOrderRepository implements DropshipShopifyTestOrderRepository {
  constructor(private readonly pool: Pool) {}

  async isEligible(vendorId: number): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM dropship.dropship_vendors v WHERE ${eligibleVendor}`,
      [vendorIdSchema.parse(vendorId)],
    );
    return result.rowCount === 1;
  }

  async record(input: RecordShopifyTestOrderInput): Promise<"recorded" | "duplicate" | "ineligible"> {
    const { grant } = input;
    if (grant.partnerDevelopment !== true || !grant.accessTokenRef?.trim()
      || !grant.externalAccountId || !/^[1-9][0-9]{0,19}$/.test(grant.externalAccountId)) {
      return "ineligible";
    }
    const order = shopifyTestOrderSchema.parse({
      storeConnectionId: input.storeConnectionId,
      shopDomain: grant.shopDomain,
      externalOrderId: input.externalOrderId,
      lines: input.lines,
      receivedAt: input.receivedAt.toISOString(),
    });

    // One PostgreSQL statement holds both locks through insert or rollback.
    // A grant rotated while Shopify was queried cannot authorize this write.
    const result = await this.pool.query<{ eligible: boolean; inserted: boolean }>(
      `WITH locked_store AS (
         SELECT v.id AS vendor_id, sc.id AS store_connection_id, sc.external_account_id, sc.shop_domain
         FROM dropship.dropship_vendors v
         JOIN dropship.dropship_store_connections sc ON sc.vendor_id = v.id
         WHERE ${eligibleVendor} AND ${eligibleStore}
           AND sc.id = $2 AND sc.shop_domain = $3
           AND sc.external_account_id = $4 AND sc.access_token_ref = $5
         FOR SHARE OF v, sc
       ), receipt AS (
         INSERT INTO dropship.dropship_shopify_test_orders
           (vendor_id, store_connection_id, shop_id, shop_domain, external_order_id, lines, received_at)
         SELECT vendor_id, store_connection_id, external_account_id, shop_domain, $6, $7::jsonb, $8
         FROM locked_store
         ON CONFLICT (shop_id, external_order_id) DO NOTHING
         RETURNING 1
       )
       SELECT EXISTS (SELECT FROM locked_store) AS eligible, EXISTS (SELECT FROM receipt) AS inserted`,
      [vendorIdSchema.parse(input.vendorId), order.storeConnectionId, order.shopDomain, grant.externalAccountId,
        grant.accessTokenRef, order.externalOrderId, JSON.stringify(order.lines), order.receivedAt],
    );
    const { eligible, inserted } = result.rows[0];
    if (!eligible) return "ineligible";
    return inserted ? "recorded" : "duplicate";
  }

  async list(vendorId: number): Promise<ShopifyTestOrder[]> {
    const result = await this.pool.query<Omit<ShopifyTestOrder, "receivedAt"> & { receivedAt: Date }>(
      `SELECT r.store_connection_id AS "storeConnectionId", r.shop_domain AS "shopDomain",
              r.external_order_id AS "externalOrderId", r.lines, r.received_at AS "receivedAt"
       FROM dropship.dropship_shopify_test_orders r
       JOIN dropship.dropship_vendors v ON v.id = r.vendor_id
       JOIN dropship.dropship_store_connections sc ON sc.id = r.store_connection_id AND sc.vendor_id = r.vendor_id
         AND sc.external_account_id = r.shop_id AND sc.shop_domain = r.shop_domain
       WHERE ${eligibleVendor} AND ${eligibleStore}
       ORDER BY r.received_at DESC, r.shop_id, r.external_order_id
       LIMIT $2`,
      [vendorIdSchema.parse(vendorId), recentOrderLimit],
    );
    return result.rows.map(row => shopifyTestOrderSchema.parse({ ...row, receivedAt: row.receivedAt.toISOString() }));
  }
}
