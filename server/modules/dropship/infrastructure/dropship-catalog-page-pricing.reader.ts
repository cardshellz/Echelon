import type { Pool } from "pg";
import type { DropshipLogger } from "../application/dropship-ports";
import type { DropshipProductCostReader } from "../application/dropship-product-cost";
import type { DropshipCatalogPagePricingReader } from "../application/dropship-selection-atp-service";
import { CATALOG_RETAIL_CACHE_CTE } from "./dropship-catalog-retail.sql";

/**
 * A fixed override has no retail basis. Look up display retail separately,
 * without changing the cost or recording the fallback as its basis.
 * Cast the whole guarded value to int4. A bigint catalog fallback otherwise
 * promotes even a Shopify match to int8, which node-postgres returns as text.
 */
const PAGE_RETAIL_SQL = `${CATALOG_RETAIL_CACHE_CTE},
  prices AS (
    SELECT pv.id, COALESCE(ROUND(rc.price::numeric * 100), pv.price_cents) AS cents
    FROM catalog.product_variants pv
    LEFT JOIN retail_cache rc ON rc.product_variant_id = pv.id
    WHERE pv.id = ANY($1::int[])
  )
  SELECT id, CASE WHEN cents BETWEEN 0 AND 2147483647 THEN cents::int END AS retail_cents
  FROM prices`;

interface PageRetailRow {
  id: number;
  retail_cents: number | null;
}

export function createPgCatalogPagePricingReader(
  pool: Pick<Pool, "query">,
  productCosts: DropshipProductCostReader,
  logger: Pick<DropshipLogger, "warn">,
): DropshipCatalogPagePricingReader {
  return {
    async loadPagePricing({ vendorId, productVariantIds }) {
      const result = new Map<number, { unitCostCents: number | null; retailPriceCents: number | null }>();
      if (productVariantIds.length === 0) return result;

      // A failure of either optional source must leave the other one usable.
      // Raw database messages can contain query inputs. Report the failed
      // dependency and scope without including those values.
      const unavailable = (source: "cost" | "retail"): void => {
        logger.warn({
          code: "DROPSHIP_CATALOG_PAGE_PRICING_UNAVAILABLE",
          message: "Catalog page pricing source unavailable.",
          context: { vendorId, source, variantCount: productVariantIds.length },
        });
      };
      const [costs, retail] = await Promise.allSettled([
        productCosts.loadProductCosts({ vendorId, productVariantIds }),
        pool.query<PageRetailRow>(PAGE_RETAIL_SQL, [productVariantIds]),
      ]);
      if (costs.status === "rejected") unavailable("cost");
      if (retail.status === "rejected") unavailable("retail");

      const retailById = new Map<number, number>();
      if (retail.status === "fulfilled") {
        for (const { id, retail_cents: cents } of retail.value.rows) {
          if (cents !== null && Number.isSafeInteger(cents) && cents >= 0 && cents <= 2_147_483_647) {
            retailById.set(id, cents);
          }
        }
      }
      for (const variantId of productVariantIds) {
        const cost = costs.status === "fulfilled" ? costs.value.get(variantId) : undefined;
        result.set(variantId, {
          unitCostCents: cost?.status === "available" ? cost.unitCostCents : null,
          retailPriceCents: cost?.retailPriceCents ?? retailById.get(variantId) ?? null,
        });
      }
      return result;
    },
  };
}
