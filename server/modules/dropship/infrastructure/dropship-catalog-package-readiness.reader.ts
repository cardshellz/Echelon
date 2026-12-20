import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "../../../db";
import type { DropshipCatalogPackageReadinessReader } from "../application/dropship-selection-atp-service";

type Queryable = Pick<Pool, "query"> | Pick<PoolClient, "query">;

/** Binds pv = catalog.product_variants. Shared with grouped catalog reads. */
export const CATALOG_PACKAGE_COMPLETE_SQL = `(
  COALESCE(pv.weight_grams, 0) > 0
  AND COALESCE(pv.length_mm, 0) > 0
  AND COALESCE(pv.width_mm, 0) > 0
  AND COALESCE(pv.height_mm, 0) > 0
)`;

/**
 * Checks whether catalog variants have complete shipping package data
 * (`weight_grams > 0` and positive `length_mm × width_mm × height_mm`) so
 * unpicked variants missing weight or dimensions are hidden from the `.ops`
 * seller catalog until ops enters their package dimensions.
 */
export function createPgCatalogPackageReadinessReader(
  queryable: Queryable = defaultPool,
): DropshipCatalogPackageReadinessReader {
  return {
    async listCompleteVariantIds(productVariantIds: readonly number[]): Promise<ReadonlySet<number>> {
      if (productVariantIds.length === 0) {
        return new Set();
      }
      const uniqueIds = [...new Set(productVariantIds)];
      const result = await queryable.query<{ id: number }>(
        `SELECT pv.id
         FROM catalog.product_variants pv
         WHERE pv.id = ANY($1::int[])
           AND ${CATALOG_PACKAGE_COMPLETE_SQL}`,
        [uniqueIds],
      );
      return new Set(result.rows.map((row) => row.id));
    },
  };
}
