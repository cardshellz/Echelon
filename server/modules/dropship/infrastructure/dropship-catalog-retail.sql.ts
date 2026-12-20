/** Shared catalog cache, scoped to the page or preview variant IDs in $1::int[]. */
export const CATALOG_RETAIL_CACHE_CTE = `WITH batch AS (
  SELECT pv.id, pv.shopify_variant_id, pv.sku
  FROM catalog.product_variants pv
  WHERE pv.id = ANY($1::int[])
),
-- The Card Shellz retail price from the Shopify variant cache: the
-- size's own Shopify variant first, else a variant with the same SKU
-- in any case. Matched once per batch (an index lookup and one hash
-- join), not with a scan of the whole cache for every size. Among
-- several SKU matches the lowest Shopify id wins, so the price never
-- depends on the query plan.
retail_matches AS (
  SELECT b.id AS product_variant_id, 0 AS match_rank, sv.id AS shopify_variant_id, sv.price
  FROM batch b
  INNER JOIN public.shopify_variants sv ON sv.id::text = b.shopify_variant_id::text
  UNION ALL
  SELECT b.id, 1, sv.id, sv.price
  FROM batch b
  INNER JOIN public.shopify_variants sv ON UPPER(sv.sku) = UPPER(b.sku)
  WHERE NULLIF(BTRIM(b.sku), '') IS NOT NULL
),
retail_cache AS (
  SELECT DISTINCT ON (product_variant_id) product_variant_id, price
  FROM retail_matches
  ORDER BY product_variant_id, match_rank, shopify_variant_id
)`;
