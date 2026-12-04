import { sql } from "drizzle-orm";
import { db } from "../../../db";

export interface RawGuardrailChannelRow {
  channelId: number;
  name: string;
  type: string;
  provider: string;
  status: string;
  priority: number;
}

export interface RawGuardrailCatalogMetaRow {
  variantId: number;
  productId: number;
  productType: string | null;
  shopifyProductId: string | null;
  shopifyVariantId: string | null;
  sku: string;
  catalogPriceCentsRaw: unknown;
}

export interface RawGuardrailShopifyVariantRow {
  id: string;
  sku: string | null;
  priceRaw: unknown;
}

export interface RawGuardrailExplicitPriceRow {
  channelId: number;
  variantId: number;
  priceRaw: string | null;
  compareAtPriceRaw: string | null;
  currency: string;
}

export interface RawGuardrailPricingRuleRow {
  id: number;
  channelId: number;
  scope: string;
  scopeId: string | null;
  ruleType: string;
  value: string;
}

export interface ChannelPricingGuardrailsSnapshot {
  channels: RawGuardrailChannelRow[];
  catalogMeta: RawGuardrailCatalogMetaRow[];
  shopifyVariants: RawGuardrailShopifyVariantRow[];
  explicitPrices: RawGuardrailExplicitPriceRow[];
  pricingRules: RawGuardrailPricingRuleRow[];
}

async function safeOptionalRows<T = Record<string, any>>(
  tx: any,
  savepoint: string,
  statement: ReturnType<typeof sql>,
): Promise<T[]> {
  await tx.execute(sql.raw(`SAVEPOINT ${savepoint}`));
  try {
    const res = await tx.execute(statement);
    await tx.execute(sql.raw(`RELEASE SAVEPOINT ${savepoint}`));
    return (res.rows ?? []) as T[];
  } catch {
    await tx.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${savepoint}`));
    await tx.execute(sql.raw(`RELEASE SAVEPOINT ${savepoint}`));
    return [];
  }
}

export async function readChannelPricingGuardrailsSnapshot(
  database: any = db,
): Promise<ChannelPricingGuardrailsSnapshot> {
  return database.transaction(async (tx: any) => {
    const channelRes = await tx.execute(sql`
      SELECT
        id,
        name,
        COALESCE(type, 'internal') AS type,
        provider,
        COALESCE(status, 'active') AS status,
        COALESCE(priority, 0) AS priority
      FROM channels.channels
      ORDER BY COALESCE(priority, 0) DESC, name ASC, id ASC
    `);

    const channels: RawGuardrailChannelRow[] = (channelRes.rows ?? []).map((r: any) => ({
      channelId: Number(r.id),
      name: String(r.name ?? ""),
      type: String(r.type ?? "internal"),
      provider: String(r.provider ?? "").trim().toLowerCase(),
      status: String(r.status ?? "active").trim().toLowerCase(),
      priority: Number(r.priority ?? 0),
    }));

    const catalogRes = await tx.execute(sql`
      SELECT
        pv.id AS variant_id,
        pv.product_id,
        p.product_type,
        p.shopify_product_id::text AS shopify_product_id,
        pv.shopify_variant_id::text AS shopify_variant_id,
        pv.sku,
        pv.price_cents
      FROM catalog.product_variants pv
      INNER JOIN catalog.products p ON p.id = pv.product_id
      WHERE pv.is_active = true
        AND COALESCE(p.is_active, true) = true
        AND COALESCE(pv.sales_eligibility, 'sellable') = 'sellable'
    `);

    const catalogMeta: RawGuardrailCatalogMetaRow[] = (catalogRes.rows ?? []).map((r: any) => ({
      variantId: Number(r.variant_id),
      productId: Number(r.product_id),
      productType: r.product_type ? String(r.product_type) : null,
      shopifyProductId: r.shopify_product_id ? String(r.shopify_product_id) : null,
      shopifyVariantId: r.shopify_variant_id ? String(r.shopify_variant_id) : null,
      sku: String(r.sku ?? ""),
      catalogPriceCentsRaw: r.price_cents,
    }));

    const shopifyRaw = await safeOptionalRows<any>(
      tx,
      "cpg_shopify_variants",
      sql`
        SELECT id::text AS id, sku, price::text AS price
        FROM public.shopify_variants
      `,
    );
    const shopifyVariants: RawGuardrailShopifyVariantRow[] = shopifyRaw.map((r: any) => ({
      id: String(r.id ?? ""),
      sku: r.sku != null ? String(r.sku) : null,
      priceRaw: r.price,
    }));

    const explicitRaw = await safeOptionalRows<any>(
      tx,
      "cpg_channel_pricing",
      sql`
        SELECT
          channel_id,
          product_variant_id AS variant_id,
          price::text AS price_raw,
          compare_at_price::text AS compare_at_price_raw,
          COALESCE(currency, 'USD') AS currency
        FROM channels.channel_pricing
      `,
    );
    const explicitPrices: RawGuardrailExplicitPriceRow[] = explicitRaw.map((r: any) => ({
      channelId: Number(r.channel_id),
      variantId: Number(r.variant_id),
      priceRaw: r.price_raw != null ? String(r.price_raw) : null,
      compareAtPriceRaw: r.compare_at_price_raw != null ? String(r.compare_at_price_raw) : null,
      currency: String(r.currency ?? "USD"),
    }));

    const ruleRaw = await safeOptionalRows<any>(
      tx,
      "cpg_channel_rules",
      sql`
        SELECT
          id,
          channel_id,
          scope,
          scope_id,
          rule_type,
          value::text AS value
        FROM channels.channel_pricing_rules
        ORDER BY id ASC
      `,
    );
    const pricingRules: RawGuardrailPricingRuleRow[] = ruleRaw.map((r: any) => ({
      id: Number(r.id),
      channelId: Number(r.channel_id),
      scope: String(r.scope ?? ""),
      scopeId: r.scope_id != null ? String(r.scope_id) : null,
      ruleType: String(r.rule_type ?? ""),
      value: String(r.value ?? ""),
    }));

    return {
      channels,
      catalogMeta,
      shopifyVariants,
      explicitPrices,
      pricingRules,
    };
  });
}

export async function readGuardrailChannelById(
  channelId: number,
  database: any = db,
): Promise<RawGuardrailChannelRow | null> {
  const res = await database.execute(sql`
    SELECT
      id,
      name,
      COALESCE(type, 'internal') AS type,
      provider,
      COALESCE(status, 'active') AS status,
      COALESCE(priority, 0) AS priority
    FROM channels.channels
    WHERE id = ${channelId}
    LIMIT 1
  `);
  const row = (res.rows ?? [])[0] as any;
  if (!row) return null;
  return {
    channelId: Number(row.id),
    name: String(row.name ?? ""),
    type: String(row.type ?? "internal"),
    provider: String(row.provider ?? "").trim().toLowerCase(),
    status: String(row.status ?? "active").trim().toLowerCase(),
    priority: Number(row.priority ?? 0),
  };
}
