import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "../../../db";
import { CATALOG_PACKAGE_COMPLETE_SQL } from "./dropship-catalog-package-readiness.reader";
import { DropshipError } from "../domain/errors";
import { parseCatalogVariantUomType } from "../domain/listing-tiers";
import type {
  DropshipCatalogGroup,
  DropshipCatalogGroupFilter,
  DropshipCatalogSnapshot,
  DropshipCatalogSnapshotReader,
  DropshipSelectionAtpRepository,
  DropshipVendorCatalogCandidate,
  DropshipVendorProfile,
  DropshipVendorSelectionCountRecord,
  DropshipVendorSelectionRuleRecord,
  DropshipVendorVariantOverrideRecord,
} from "../application/dropship-selection-atp-service";
import type {
  DropshipVendorCatalogCandidateFilter,
  ListDropshipVendorSelectionRulesInput,
} from "../application/dropship-selection-dtos";
import { countSelectedVariants } from "../application/dropship-selected-catalog";
import type { DropshipCatalogExposureRule } from "../domain/catalog-exposure";
import { CATALOG_READ_WORDS } from "../domain/catalog-read-words";
import { DROPSHIP_CATALOG_READ_ERROR_CODES } from "../../../../shared/dropship/vendor-catalog-reads";
import { listLiveVariantIds, readHeadSelectionRevisionId } from "./dropship-listing-push-run.repository";
import { selectedCatalogReaderForTransaction } from "./dropship-selected-catalog.reader";

/**
 * PR B's freeze trigger on the rules table raises exactly this message with
 * SQLSTATE P0001 (the picks migration, PLAN-B v4.1 §6 step 8). PR A's rules
 * save answers it with 410 "this page was updated, reload" (§4.9 item 2, D39),
 * so an A dyno still serving during B's release refuses instead of a 500. B
 * deleted the rules save (V10): B's own PUT answers 410 before any database
 * call; this constant stays as the freeze's contract, pinned by the migration's
 * text test.
 */
export const SELECTION_RULES_RETIRED_DB_MESSAGE = "DROPSHIP_SELECTION_RULES_RETIRED";

interface VendorRow {
  id: number;
  member_id: string;
  status: string;
  entitlement_status: string;
}

interface CatalogRuleRow {
  id: number;
  scope_type: string;
  action: string;
  product_line_id: number | null;
  product_id: number | null;
  product_variant_id: number | null;
  category: string | null;
  starts_at: Date | null;
  ends_at: Date | null;
}

interface SelectionRuleRow {
  id: number;
  revision_id: number | null;
  vendor_id: number;
  scope_type: string;
  action: string;
  product_line_id: number | null;
  product_id: number | null;
  product_variant_id: number | null;
  category: string | null;
  auto_connect_new_skus: boolean;
  auto_list_new_skus: boolean;
  priority: number;
  is_active: boolean;
  metadata: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

interface VendorCatalogCandidateRow {
  product_id: number;
  product_sku: string | null;
  product_name: string;
  product_category: string | null;
  product_category_id: number | null;
  product_category_name: string | null;
  product_is_active: boolean;
  product_variant_id: number;
  variant_sku: string | null;
  variant_name: string;
  units_per_variant: number;
  uom_type: string;
  variant_is_active: boolean;
  product_line_ids: number[] | null;
  product_line_names: string[] | null;
  picked: boolean;
}

interface VariantOverrideRow {
  id: number;
  vendor_id: number;
  product_variant_id: number;
  enabled_override: boolean | null;
  marketplace_quantity_cap: number | null;
  notes: string | null;
  created_at: Date;
  updated_at: Date;
}

export class PgDropshipSelectionAtpRepository implements DropshipSelectionAtpRepository, DropshipCatalogSnapshotReader {
  constructor(private readonly dbPool: Pool = defaultPool) {}

  async findVendorByMemberId(memberId: string): Promise<DropshipVendorProfile | null> {
    const client = await this.dbPool.connect();
    try {
      const result = await client.query<VendorRow>(
        `SELECT id, member_id, status, entitlement_status
         FROM dropship.dropship_vendors
         WHERE member_id::text = $1
         LIMIT 1`,
        [memberId],
      );
      const row = result.rows[0];
      if (!row) {
        return null;
      }
      return {
        vendorId: row.id,
        memberId: row.member_id,
        status: row.status,
        entitlementStatus: row.entitlement_status,
      };
    } finally {
      client.release();
    }
  }

  async listCatalogExposureRules(): Promise<DropshipCatalogExposureRule[]> {
    const client = await this.dbPool.connect();
    try {
      return await listCatalogExposureRules(client);
    } finally {
      client.release();
    }
  }

  /** The frozen rules, for the rules GET only (one release; PLAN-B v4.1 §8.4). Nothing writes them any more. */
  async listSelectionRules(
    input: ListDropshipVendorSelectionRulesInput,
  ): Promise<DropshipVendorSelectionRuleRecord[]> {
    const client = await this.dbPool.connect();
    try {
      return await listSelectionRulesWithClient(client, input);
    } finally {
      client.release();
    }
  }

  async readSelectionCounts(input: {
    vendorId: number;
    storeConnectionId: number | null;
    now: Date;
  }): Promise<DropshipVendorSelectionCountRecord> {
    const client = await this.dbPool.connect();
    try {
      // One snapshot for the revision and the counts, so the page's expected
      // revision always belongs to the count it shows. Read only: nothing here writes.
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const selectionRevisionId = await readHeadSelectionRevisionId(client, input.vendorId);
      let liveIds: ReadonlySet<number> = new Set();
      if (input.storeConnectionId !== null) {
        const store = await client.query<{ id: number }>(
          `SELECT id FROM dropship.dropship_store_connections WHERE id = $1 AND vendor_id = $2`,
          [input.storeConnectionId, input.vendorId],
        );
        if (!store.rows[0]) {
          throw new DropshipError(DROPSHIP_CATALOG_READ_ERROR_CODES.storeRequired, CATALOG_READ_WORDS.storeRequired, {
            storeConnectionId: input.storeConnectionId,
            retryable: false,
          });
        }
        liveIds = await listLiveVariantIds(client, {
          vendorId: input.vendorId,
          storeConnectionId: input.storeConnectionId,
        });
      }
      const counts = await countSelectedVariants(
        selectedCatalogReaderForTransaction(client, input.vendorId),
        input.now,
        liveIds,
      );
      await client.query("COMMIT");
      return {
        selectionRevisionId,
        selectedTotal: counts.selected,
        storeLive: input.storeConnectionId === null ? null : counts.selectedAmong,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async withCatalogSnapshot<T>(
    filter: DropshipVendorCatalogCandidateFilter,
    read: (snapshot: DropshipCatalogSnapshot) => Promise<T>,
  ): Promise<T> {
    const client = await this.dbPool.connect();
    let discard = false;
    try {
      // A concurrent pick, package edit or rule change must affect neither
      // the group membership nor the page until the next request.
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const rules = await listCatalogExposureRules(client);
      const result = await read({
        rules,
        listGroups: (groupBy) => listCatalogGroups(client, filter, groupBy),
        loadPage: (input) => loadCatalogPage(client, filter, input),
      });
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        discard = true;
        throw new AggregateError([error, rollbackError], "Catalog read and rollback failed.");
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async listVendorCatalogCandidates(
    input: DropshipVendorCatalogCandidateFilter,
  ): Promise<DropshipVendorCatalogCandidate[]> {
    const client = await this.dbPool.connect();
    try {
      const { where, params } = catalogPredicate(input);
      const result = await client.query<VendorCatalogCandidateRow>(
        `SELECT ${CANDIDATE_COLUMNS},
           EXISTS (
             SELECT 1
             FROM dropship.dropship_vendor_selected_variants s
             WHERE s.vendor_id = $1
               AND s.product_variant_id = pv.id
           ) AS picked
         FROM catalog.product_variants pv
         INNER JOIN catalog.products p ON p.id = pv.product_id
         LEFT JOIN catalog.product_categories pc ON pc.id = p.category_id
         ${CANDIDATE_LINES}
         WHERE ${where}
         ORDER BY ${CATALOG_ORDER}`,
        params,
      );
      return result.rows.map(mapVendorCatalogCandidateRow);
    } finally {
      client.release();
    }
  }

  async listVariantOverrides(input: {
    vendorId: number;
    productVariantIds: readonly number[];
  }): Promise<DropshipVendorVariantOverrideRecord[]> {
    if (input.productVariantIds.length === 0) {
      return [];
    }

    const client = await this.dbPool.connect();
    try {
      const result = await client.query<VariantOverrideRow>(
        `SELECT id, vendor_id, product_variant_id, enabled_override, marketplace_quantity_cap,
                notes, created_at, updated_at
         FROM dropship.dropship_vendor_variant_overrides
         WHERE vendor_id = $1
           AND product_variant_id = ANY($2::int[])`,
        [input.vendorId, input.productVariantIds],
      );
      return result.rows.map(mapVariantOverrideRow);
    } finally {
      client.release();
    }
  }
}

async function listCatalogExposureRules(client: PoolClient): Promise<DropshipCatalogExposureRule[]> {
  const result = await client.query<CatalogRuleRow>(
    `SELECT id, scope_type, action, product_line_id, product_id,
            product_variant_id, category, starts_at, ends_at
     FROM dropship.dropship_catalog_rules
     WHERE is_active = true
     ORDER BY priority ASC, id ASC`,
  );
  return result.rows.map(mapCatalogExposureRuleRow);
}

function catalogPredicate(input: DropshipVendorCatalogCandidateFilter): { where: string; params: unknown[] } {
  // $1 is the vendor whose picks decide `picked` (PLAN-B v4.1 §9 row 1); the filters follow it.
  const params: unknown[] = [input.vendorId];
  const where = [
    "p.is_active = true",
    "pv.is_active = true",
    "pv.requires_shipping = true",
    "COALESCE(pv.track_inventory, true) = true",
    "pv.sales_eligibility = 'sellable'",
  ];

  if (input.search) {
    params.push(`%${input.search}%`);
    where.push(`(
      p.sku ILIKE $${params.length}
      OR pv.sku ILIKE $${params.length}
      OR p.name ILIKE $${params.length}
      OR pv.name ILIKE $${params.length}
    )`);
  }

  if (input.category) {
    params.push(input.category);
    where.push(`LOWER(p.category) = LOWER($${params.length})`);
  }

  if (input.categoryId) {
    params.push(input.categoryId);
    where.push(`p.category_id = $${params.length}`);
  }

  const productLineIds = input.productLineIds?.length
    ? input.productLineIds
    : input.productLineId
      ? [input.productLineId]
      : [];
  if (productLineIds.length > 0) {
    params.push(productLineIds);
    where.push(`EXISTS (
      SELECT 1
      FROM catalog.product_line_products plp_filter
      WHERE plp_filter.product_id = p.id
        AND plp_filter.product_line_id = ANY($${params.length}::int[])
    )`);
  }

  if (input.productId) {
    params.push(input.productId);
    where.push(`p.id = $${params.length}`);
  }
  return { where: where.join(" AND "), params };
}

const CANDIDATE_COLUMNS = `
  p.id AS product_id,
  p.sku AS product_sku,
  p.name AS product_name,
  p.category AS product_category,
  p.category_id AS product_category_id,
  pc.name AS product_category_name,
  p.is_active AS product_is_active,
  pv.id AS product_variant_id,
  pv.sku AS variant_sku,
  pv.name AS variant_name,
  pv.units_per_variant,
  pv.uom_type,
  pv.is_active AS variant_is_active,
  -- Leave missing aggregates NULL so pg skips two array parses per ungrouped size.
  -- mapVendorCatalogCandidateRow supplies the empty arrays at the boundary.
  line_data.product_line_ids,
  line_data.product_line_names`;

const CANDIDATE_LINES = `
  LEFT JOIN LATERAL (
    SELECT
      ARRAY_AGG(line_rows.product_line_id ORDER BY line_rows.product_line_name, line_rows.product_line_id) AS product_line_ids,
      ARRAY_AGG(line_rows.product_line_name ORDER BY line_rows.product_line_name, line_rows.product_line_id) AS product_line_names
    FROM (
      SELECT DISTINCT plp.product_line_id, pl.name AS product_line_name
      FROM catalog.product_line_products plp
      INNER JOIN catalog.product_lines pl ON pl.id = plp.product_line_id
      WHERE plp.product_id = p.id
    ) line_rows
  ) line_data ON true`;

// Stable when both products and sizes share names, including NULL positions.
const CATALOG_ORDER = "p.name ASC, pv.position ASC, pv.name ASC, p.id ASC, pv.id ASC";

// One row per (vendor_id, product_variant_id) on both sides. Filter the
// joins themselves by vendor; unmatched variants must remain in the read.
const VENDOR_JOINS = `
  LEFT JOIN dropship.dropship_vendor_selected_variants pick
    ON pick.vendor_id = $1 AND pick.product_variant_id = pv.id
  LEFT JOIN dropship.dropship_vendor_variant_overrides ov
    ON ov.vendor_id = $1 AND ov.product_variant_id = pv.id`;

interface CatalogGroupRow {
  group_key: string;
  group_count: number;
  product_id: number;
  product_variant_id: number;
  category_id: number | null;
  category_name: string | null;
  category_text: string | null;
  line_ids: number[] | null;
  uom_type: string;
  picked: boolean;
  enabled_override: boolean | null;
  package_complete: boolean;
}

/**
 * Build the same projection for aggregation and membership tests. These are
 * facts, not policy decisions: the service decides which groups to admit.
 * Group by exact text even on a case-insensitive database. Only the domain
 * normalizes category names. Restrict lines to the targeted ids and group
 * once by product so a size in multiple lines is counted once.
 */
function catalogGroupingSql(groupBy: DropshipCatalogGroupFilter, params: unknown[]) {
  const bindIds = (ids: readonly number[]): string => {
    params.push(ids);
    return `$${params.length}::int[]`;
  };
  const fields = {
    picked: "pick.product_variant_id IS NOT NULL",
    enabled_override: "ov.enabled_override",
    package_complete: CATALOG_PACKAGE_COMPLETE_SQL,
    uom_type: 'pv.uom_type COLLATE "C"',
    category_id: groupBy.includeCategoryCounts ? "p.category_id" : "NULL::int",
    category_name: groupBy.includeCategoryCounts ? 'pc.name COLLATE "C"' : "NULL::text",
    category_text: groupBy.includeCategoryText ? 'p.category COLLATE "C"' : "NULL::text",
    line_ids: groupBy.productLineIds.length ? "lines.line_ids" : "NULL::int[]",
    targeted_product: groupBy.productIds.length
      ? `CASE WHEN p.id = ANY(${bindIds(groupBy.productIds)}) THEN p.id END` : "NULL::int",
    targeted_variant: groupBy.variantIds.length
      ? `CASE WHEN pv.id = ANY(${bindIds(groupBy.variantIds)}) THEN pv.id END` : "NULL::int",
    new_item: groupBy.newVariantIds.length
      ? `pv.id = ANY(${bindIds(groupBy.newVariantIds)})` : "false",
  };
  const categoryJoin = groupBy.includeCategoryCounts
    ? "LEFT JOIN catalog.product_categories pc ON pc.id = p.category_id" : "";
  const lineJoin = groupBy.productLineIds.length ? `
    LEFT JOIN (
      SELECT plp.product_id, array_agg(DISTINCT pl.id ORDER BY pl.id) AS line_ids
      FROM catalog.product_line_products plp
      JOIN catalog.product_lines pl ON pl.id = plp.product_line_id
      WHERE plp.product_line_id = ANY(${bindIds(groupBy.productLineIds)})
      GROUP BY plp.product_id
    ) lines ON lines.product_id = p.id` : "";
  return {
    fields: Object.entries(fields).map(([name, expression]) => `${expression} AS ${name}`).join(", "),
    names: Object.keys(fields).join(", "),
    joins: `${VENDOR_JOINS} ${categoryJoin} ${lineJoin}`,
  };
}

async function listCatalogGroups(
  client: PoolClient,
  filter: DropshipVendorCatalogCandidateFilter,
  groupBy: DropshipCatalogGroupFilter,
): Promise<DropshipCatalogGroup[]> {
  const { where, params } = catalogPredicate(filter);
  const { fields, names, joins } = catalogGroupingSql(groupBy, params);
  // Composite output escapes quotes, delimiters and NULLs in PostgreSQL.
  // Never concatenate or interpret these keys in JS. The second query uses
  // the same column types, order and session to compare them byte-for-byte.
  const result = await client.query<CatalogGroupRow>(
    `WITH facts AS (
       SELECT p.id AS product_id, pv.id AS product_variant_id, ${fields}
       FROM catalog.product_variants pv
       JOIN catalog.products p ON p.id = pv.product_id
       ${joins}
       WHERE ${where}
     )
     SELECT ${names}, ROW(${names})::text AS group_key, count(*)::int AS group_count,
            min(product_id) AS product_id, min(product_variant_id) AS product_variant_id
     FROM facts
     GROUP BY ${names}`,
    params,
  );
  return result.rows.map((row) => ({
    key: row.group_key,
    count: row.group_count,
    packageComplete: row.package_complete,
    enabledOverride: row.enabled_override,
    candidate: {
      // A targeted id is constant within its group. Otherwise any id in
      // the group is equivalent to the domain, including for new-item membership.
      productId: row.product_id,
      productVariantId: row.product_variant_id,
      productIsActive: true,
      variantIsActive: true,
      variantUomType: parseCatalogVariantUomType(row.uom_type, { productVariantId: row.product_variant_id }),
      productLineIds: row.line_ids ?? [],
      category: row.category_text,
      categoryId: row.category_id,
      categoryName: row.category_name,
      picked: row.picked,
    },
  }));
}

interface CatalogPageRow extends VendorCatalogCandidateRow {
  package_complete: boolean;
  enabled_override: boolean | null;
  marketplace_quantity_cap: number | null;
}

type CatalogPageCandidates = Awaited<ReturnType<DropshipCatalogSnapshot["loadPage"]>>;

async function loadCatalogPage(
  client: PoolClient,
  filter: DropshipVendorCatalogCandidateFilter,
  input: Parameters<DropshipCatalogSnapshot["loadPage"]>[0],
): Promise<CatalogPageCandidates> {
  const { where, params } = catalogPredicate(filter);
  // If every group passed, the ordered scan needs only products and
  // variants. Otherwise match the approved groups before OFFSET/LIMIT.
  let pageIds = `SELECT pv.id
    FROM catalog.product_variants pv JOIN catalog.products p ON p.id = pv.product_id
    WHERE ${where} ORDER BY ${CATALOG_ORDER}`;
  if (input.groupKeys !== null) {
    const { fields, names, joins } = catalogGroupingSql(input.groupBy, params);
    params.push(input.groupKeys);
    pageIds = `SELECT variant_id AS id FROM (
      SELECT p.id AS product_id, pv.id AS variant_id, p.name AS product_name,
             pv.name AS variant_name, pv.position, ${fields}
      FROM catalog.product_variants pv JOIN catalog.products p ON p.id = pv.product_id
      ${joins}
      WHERE ${where}
    ) facts
    WHERE ROW(${names})::text COLLATE "C" = ANY($${params.length}::text[])
    ORDER BY product_name, position, variant_name, product_id, variant_id`;
  }
  params.push(input.limit, input.offset);
  const result = await client.query<CatalogPageRow>(
    `WITH page AS (
       ${pageIds} LIMIT $${params.length - 1} OFFSET $${params.length}
     )
     SELECT ${CANDIDATE_COLUMNS},
            pick.product_variant_id IS NOT NULL AS picked,
            ov.enabled_override, ov.marketplace_quantity_cap,
            ${CATALOG_PACKAGE_COMPLETE_SQL} AS package_complete
     FROM page
     JOIN catalog.product_variants pv ON pv.id = page.id
     JOIN catalog.products p ON p.id = pv.product_id
     LEFT JOIN catalog.product_categories pc ON pc.id = p.category_id
     ${VENDOR_JOINS}
     ${CANDIDATE_LINES}
     ORDER BY ${CATALOG_ORDER}`,
    params,
  );
  return result.rows.map((row) => ({
    candidate: mapVendorCatalogCandidateRow(row),
    packageComplete: row.package_complete,
    override: {
      productVariantId: row.product_variant_id,
      enabledOverride: row.enabled_override,
      marketplaceQuantityCap: row.marketplace_quantity_cap,
    },
  }));
}

async function listSelectionRulesWithClient(
  client: PoolClient,
  input: ListDropshipVendorSelectionRulesInput,
): Promise<DropshipVendorSelectionRuleRecord[]> {
  const result = await client.query<SelectionRuleRow>(
    `SELECT id, revision_id, vendor_id, scope_type, action, product_line_id,
            product_id, product_variant_id, category, auto_connect_new_skus,
            auto_list_new_skus, priority, is_active, metadata, created_at, updated_at
     FROM dropship.dropship_vendor_selection_rules
     WHERE vendor_id = $1
       AND ($2::boolean = true OR is_active = true)
     ORDER BY is_active DESC, priority DESC, id ASC`,
    [input.vendorId, input.includeInactive],
  );
  return result.rows.map(mapSelectionRuleRow);
}

function mapCatalogExposureRuleRow(row: CatalogRuleRow): DropshipCatalogExposureRule {
  return {
    id: row.id,
    scopeType: row.scope_type as DropshipCatalogExposureRule["scopeType"],
    action: row.action as DropshipCatalogExposureRule["action"],
    productLineId: row.product_line_id,
    productId: row.product_id,
    productVariantId: row.product_variant_id,
    category: row.category,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
  };
}

function mapSelectionRuleRow(row: SelectionRuleRow): DropshipVendorSelectionRuleRecord {
  return {
    id: row.id,
    revisionId: row.revision_id,
    vendorId: row.vendor_id,
    scopeType: row.scope_type as DropshipVendorSelectionRuleRecord["scopeType"],
    action: row.action as DropshipVendorSelectionRuleRecord["action"],
    productLineId: row.product_line_id,
    productId: row.product_id,
    productVariantId: row.product_variant_id,
    category: row.category,
    autoConnectNewSkus: row.auto_connect_new_skus,
    autoListNewSkus: row.auto_list_new_skus,
    priority: row.priority,
    isActive: row.is_active,
    metadata: row.metadata,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapVendorCatalogCandidateRow(row: VendorCatalogCandidateRow): DropshipVendorCatalogCandidate {
  return {
    productId: row.product_id,
    productSku: row.product_sku,
    productName: row.product_name,
    productVariantId: row.product_variant_id,
    variantSku: row.variant_sku,
    variantName: row.variant_name,
    unitsPerVariant: Math.max(1, Number(row.units_per_variant)),
    category: row.product_category,
    categoryId: row.product_category_id,
    categoryName: row.product_category_name,
    productLineIds: row.product_line_ids ?? [],
    productLineNames: row.product_line_names ?? [],
    productIsActive: row.product_is_active,
    variantIsActive: row.variant_is_active,
    variantUomType: parseCatalogVariantUomType(row.uom_type, { productVariantId: row.product_variant_id }),
    picked: row.picked === true,
  };
}

function mapVariantOverrideRow(row: VariantOverrideRow): DropshipVendorVariantOverrideRecord {
  return {
    id: row.id,
    vendorId: row.vendor_id,
    productVariantId: row.product_variant_id,
    enabledOverride: row.enabled_override,
    marketplaceQuantityCap: row.marketplace_quantity_cap,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original failure.
  }
}
