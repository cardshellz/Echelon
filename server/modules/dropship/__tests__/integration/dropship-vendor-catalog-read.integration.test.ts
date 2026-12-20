import { performance } from "node:perf_hooks";
import pg, { type Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DropshipSelectionAtpService,
  type DropshipSelectionAtpServiceDependencies,
} from "../../application/dropship-selection-atp-service";
import { createPgCatalogPackageReadinessReader } from "../../infrastructure/dropship-catalog-package-readiness.reader";
import { PgDropshipSelectionAtpRepository } from "../../infrastructure/dropship-selection-atp.repository";
import { PgDropshipVendorProvisioningRepository } from "../../infrastructure/dropship-vendor-provisioning.repository";
import { readHeadSelectionRevisionId } from "../../infrastructure/dropship-listing-push-run.repository";
import {
  dropshipCatalogCategoriesAnswerSchema,
  dropshipCatalogIdsAnswerSchema,
  dropshipCatalogSelectionSummarySchema,
} from "../../../../../shared/dropship/vendor-catalog-reads";
import {
  createInventoryCutoverTestDatabase,
  type InventoryCutoverTestDatabase,
} from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import { listingPushRunsBaseFixtureSql, removePicks, seedPicks } from "../fixtures/listing-push-runs.fixture";

/**
 * The vendor catalog reads against a real PostgreSQL (step 1 plan S2-5 §4.8,
 * TESTS2, TESTS9): the real candidate SQL and the real rules writer, with the
 * service's TypeScript evaluation on top. One small fixture for the meanings
 * (selection three ways, category id, stable order, categories, id lists,
 * the selection summary, the onboarding count) and a 30,000-size case for
 * time and heap. B runs this suite again under picks.
 */
vi.mock("../../../../db", () => ({ pool: {}, db: {} }));

const databaseUrl = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const describeDatabase = databaseUrl && disposable ? describe : describe.skip;

const NOW = new Date("2026-10-20T12:00:00.000Z");
const VENDOR = 10;
const STORE = 22;
const OTHER_VENDOR = 11;
const OTHER_STORE = 23;
const PERF_SIZES = 30_000;
const PERF_TIMEOUT_MS = 120_000;
/** §4.8's ceiling per request: the web dyno has 384 MB of heap (F20). */
const READ_TIME_CEILING_MS = 5_000;
const READ_HEAP_CEILING_BYTES = 64 * 1024 * 1024;

/** Count rows crossing from pg into Node, including package reads. This does not measure scans inside PostgreSQL. */
async function countReadRows<T>(pool: Pool, read: () => Promise<T>): Promise<{ answer: T; rows: number }> {
  const poolQuery = vi.spyOn(pool, "query");
  const clientQuery = vi.spyOn(pg.Client.prototype, "query");
  try {
    const answer = await read();
    // Pool.query delegates to Client.query with a callback, so only the outer call returns a promise.
    // Explicit transactions instead use the promise form of Client.query directly.
    const calls = [...poolQuery.mock.results, ...clientQuery.mock.results];
    const results: unknown[] = await Promise.all(calls.map(call => call.value));
    let rows = 0;
    for (const result of results) {
      if (result === undefined) continue;
      if (!result || typeof result !== "object" || !("rows" in result) || !Array.isArray(result.rows)) {
        throw new Error("Unexpected pg query result in catalog read measurement");
      }
      rows += result.rows.length;
    }
    return { answer, rows };
  } finally {
    clientQuery.mockRestore();
    poolQuery.mockRestore();
  }
}

/** The catalog tables the candidate SQL joins that the shared fixture does not create (production names, reduced). */
const catalogReadFixtureSql = `
  ${listingPushRunsBaseFixtureSql()}
  ALTER TABLE catalog.product_variants ADD COLUMN position integer DEFAULT 0,
    ADD COLUMN length_mm numeric(10,2), ADD COLUMN width_mm numeric(10,2), ADD COLUMN height_mm numeric(10,2);
  CREATE TABLE catalog.product_categories (id integer PRIMARY KEY, name varchar(100) NOT NULL);
  ALTER TABLE catalog.products ADD CONSTRAINT products_category_fk FOREIGN KEY (category_id)
    REFERENCES catalog.product_categories(id) ON DELETE SET NULL;
  CREATE TABLE catalog.product_lines (id integer PRIMARY KEY, name text NOT NULL);
  -- 0086's override columns the catalog read selects (the shared fixture keeps only what the push path reads).
  ALTER TABLE dropship.dropship_vendor_variant_overrides ADD COLUMN notes text,
    ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
  CREATE UNIQUE INDEX dropship_variant_override_vendor_variant_idx
    ON dropship.dropship_vendor_variant_overrides (vendor_id, product_variant_id);
`;

describeDatabase.sequential("vendor catalog reads (PostgreSQL)", () => {
  let database: InventoryCutoverTestDatabase | undefined;
  let pool: Pool;

  const service = (dependencies: Partial<DropshipSelectionAtpServiceDependencies> = {}) => new DropshipSelectionAtpService({
    clock: { now: () => NOW },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    repository: new PgDropshipSelectionAtpRepository(pool),
    atp: { getVariantAtp: async (targets) => ({ authority: "canonical", quantities: new Map(targets.map((target) => [target.productVariantId, 4])) }) },
    listingTiers: { resolveForVendor: async () => ({ eligibility: listingTiers }) },
    newItems: { listNewVariantIds: async () => { throw new Error("not used"); } },
    ...dependencies,
  });

  // Exercise the seller route's package check on both paths. Stock, notice IDs and prices
  // are deterministic inputs here so a wrong ID or order is visible in the complete response.
  function sellerCatalog(mode: "reference" | "bounded"): DropshipSelectionAtpService {
    const repository = new PgDropshipSelectionAtpRepository(pool);
    return service({
      repository,
      catalogReads: mode === "bounded" ? repository : undefined,
      packageReadiness: createPgCatalogPackageReadinessReader(pool),
      newItems: { listNewVariantIds: async () => [101, 201, 202, 501] },
      atp: { getVariantAtp: async (targets) => ({
        authority: "legacy",
        quantities: new Map(targets.map(({ productVariantId }) => [productVariantId, productVariantId === 201 ? 0 : 4])),
      }) },
      pricing: { loadPagePricing: async ({ vendorId, productVariantIds }) => new Map(productVariantIds.map(id => [
        id, { unitCostCents: vendorId === VENDOR ? 750 : 800, retailPriceCents: 1000 },
      ])) },
    });
  }

  beforeAll(async () => {
    database = await createInventoryCutoverTestDatabase(databaseUrl, disposable, catalogReadFixtureSql);
    pool = database.pool;
  }, 60_000);

  afterAll(async () => {
    await database?.close();
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE dropship.dropship_vendor_listings, dropship.dropship_audit_events,
      dropship.dropship_vendor_selected_variants, dropship.dropship_vendor_selection_rules,
      dropship.dropship_vendor_selection_rule_set_revisions,
      dropship.dropship_catalog_rules, dropship.dropship_vendor_variant_overrides,
      dropship.dropship_store_listing_configs, dropship.dropship_store_connections, dropship.dropship_vendors,
      catalog.product_line_products, catalog.product_lines, catalog.product_variants, catalog.products,
      catalog.product_categories RESTART IDENTITY CASCADE`);
    await pool.query(`
      INSERT INTO dropship.dropship_vendors (id, member_id) VALUES (${VENDOR}, 'member-10'), (${OTHER_VENDOR}, 'member-11');
      INSERT INTO dropship.dropship_store_connections (id, vendor_id, platform) VALUES (${STORE}, ${VENDOR}, 'ebay'), (${OTHER_STORE}, ${OTHER_VENDOR}, 'ebay');
      INSERT INTO dropship.dropship_catalog_rules (scope_type, action) VALUES ('catalog', 'include');
    `);
  });

  /** The vendor's one-time picks, saved as one save writes them: a selection revision and the picks (PLAN-B v4.1 §9). */
  async function savePicks(vendorId: number, productVariantIds: readonly number[]): Promise<number> {
    return seedPicks(pool, vendorId, productVariantIds);
  }

  /**
   * Products: 3 "Binder" (Binders, id 6), 1 and 2 both named "Envelope"
   * (Supplies, id 5), 4 "Loose Item" with a category name and no category id.
   * Sizes: 101, 102 (P1, positions 0 and 1), 201 (P2), 301 (P3), 401 (P4),
   * 501 (P3, hidden by Card Shellz), 601 (P1, not sellable). The vendor picks
   * 101, 102, 301, 401 and 501, and turns 102 off: selected 101, 301, 401.
   * On the store: 101 live, 301 queued with an id, 401 active without an id.
   */
  async function seedSmallCatalog(): Promise<number> {
    await pool.query(`
      INSERT INTO catalog.product_categories (id, name) VALUES (5, 'Supplies'), (6, 'Binders');
      INSERT INTO catalog.product_lines (id, name) VALUES (30, 'Line A');
      INSERT INTO catalog.products (id, sku, name, category, category_id) VALUES
        (1, 'ENV-A', 'Envelope', 'Supplies', 5), (2, 'ENV-B', 'Envelope', 'Supplies', 5),
        (3, 'BND', 'Binder', 'Binders', 6), (4, 'LSE', 'Loose Item', 'Loose', NULL);
      INSERT INTO catalog.product_line_products (product_id, product_line_id) VALUES (1, 30);
      INSERT INTO catalog.product_variants (id, product_id, sku, name, position, sales_eligibility) VALUES
        (101, 1, 'ENV-A-50', 'Pack of 50', 0, 'sellable'), (102, 1, 'ENV-A-100', 'Pack of 100', 1, 'sellable'),
        (201, 2, 'ENV-B-50', 'Pack of 50', 0, 'sellable'), (301, 3, 'BND-1', 'Single', 0, 'sellable'),
        (401, 4, 'LSE-1', 'Single', 0, 'sellable'), (501, 3, 'BND-2', 'Double', 1, 'sellable'),
        (601, 1, 'ENV-A-INT', 'Internal', 2, 'internal_only');
      INSERT INTO dropship.dropship_catalog_rules (scope_type, action, product_variant_id) VALUES ('variant', 'exclude', 501);
      INSERT INTO dropship.dropship_vendor_variant_overrides (vendor_id, product_variant_id, enabled_override) VALUES (${VENDOR}, 102, false);
      INSERT INTO dropship.dropship_vendor_listings (vendor_id, store_connection_id, product_variant_id, platform, status, external_listing_id) VALUES
        (${VENDOR}, ${STORE}, 101, 'ebay', 'active', 'EBAY-101'),
        (${VENDOR}, ${STORE}, 301, 'ebay', 'queued', 'EBAY-301'),
        (${VENDOR}, ${STORE}, 401, 'ebay', 'active', NULL);
    `);
    return savePicks(VENDOR, [101, 102, 301, 401, 501]);
  }

  const ids = async (input: Record<string, unknown>) => (await service().previewCatalog({ vendorId: VENDOR, limit: 200, ...input }))
    .rows.map((row) => row.productVariantId);

  it("matches every seller page after exposure, package checks and selection, including the first empty page", async () => {
    await seedSmallCatalog();
    await pool.query(`
      UPDATE catalog.product_variants SET weight_grams = 1, length_mm = 1, width_mm = 1, height_mm = 1 WHERE id = 201;
      UPDATE catalog.product_variants SET uom_type = 'case' WHERE id = 301;
      INSERT INTO catalog.product_variants
        (id, product_id, sku, name, position, weight_grams, length_mm, width_mm, height_mm, track_inventory, is_active)
      VALUES
        (202, 2, 'NO-WEIGHT', 'A', 0, 0, 1, 1, 1, true, true),
        (203, 2, 'NO-LENGTH', 'B', 0, 1, NULL, 1, 1, true, true),
        (204, 2, 'NO-WIDTH', 'C', 0, 1, 1, -1, 1, true, true),
        (205, 2, 'NO-HEIGHT', 'D', 0, 1, 1, 1, 0, true, true),
        (206, 2, 'NO-POSITION', 'E', NULL, 1, 1, 1, 1, NULL, true),
        (207, 2, 'UNTRACKED', 'F', 0, 1, 1, 1, 1, false, true),
        (208, 2, 'INACTIVE', 'G', 0, 1, 1, 1, 1, true, false),
        (209, 2, 'TIE', 'Pack of 50', 0, 1, 1, 1, 1, true, true);
      INSERT INTO catalog.product_lines (id, name) VALUES (31, 'Another line');
      INSERT INTO catalog.product_line_products (product_id, product_line_id) VALUES (1, 31);
      INSERT INTO dropship.dropship_vendor_variant_overrides (vendor_id, product_variant_id, marketplace_quantity_cap)
        VALUES (${VENDOR}, 101, 2);
    `);
    const reference = sellerCatalog("reference");
    const bounded = sellerCatalog("bounded");
    for (const vendorId of [VENDOR, OTHER_VENDOR]) {
      expect(await bounded.listCatalogCategories({ vendorId })).toEqual(await reference.listCatalogCategories({ vendorId }));
      for (const filter of [
        {}, { selection: "selected" }, { selectedOnly: true, selection: "not_selected" }, { selection: "new" },
        { selectedOnly: true }, { categoryId: 5, search: "env" }, { category: "loose" },
        { productLineId: 30 }, { productLineIds: [31, 32] }, { productId: 2 }, { search: "absent" },
      ]) {
        const input = { vendorId, includeFacets: false, ...filter };
        const all = await reference.previewCatalog(input);
        const limit = 2;
        for (let page = 1; page <= Math.ceil(all.total / limit) + 1; page += 1) {
          const actual = await bounded.previewCatalog({ ...input, limit, page });
          expect(actual, JSON.stringify({ ...input, page })).toEqual({
            ...all, limit, page, rows: all.rows.slice((page - 1) * limit, page * limit),
          });
        }
      }
    }
    const page = await bounded.previewCatalog({ vendorId: VENDOR, includeFacets: false });
    expect(page.rows.map(row => row.productVariantId)).toEqual([301, 101, 201, 209, 102, 206, 401]);
    expect(page.summary).toEqual({ matching: 7, matchingSelected: 3 });
    expect(page.rows[1]).toMatchObject({ productLineIds: [31, 30], availableQuantity: 2, unitCostCents: 750,
      retailPriceCents: 1000, selectionDecision: { marketplaceQuantity: 2, quantityCapApplied: true } });
    expect(page.rows[2]).toMatchObject({ outOfStock: true, availableQuantity: 0 });
    expect(page.rows[4]?.selectionDecision).toMatchObject({ picked: true, selected: false, reason: "disabled_by_vendor_override" });
    const other = await bounded.previewCatalog({ vendorId: OTHER_VENDOR, includeFacets: false });
    expect(other.rows.map(row => row.productVariantId)).toEqual([201, 209, 206]);
    expect(await bounded.listCatalogIds({ vendorId: VENDOR, purpose: "add" })).toEqual({
      selectedIds: [101, 301, 401], notSelectedIds: [201, 206, 209], total: 6,
    });
    const facetsInput = { vendorId: VENDOR, categoryId: 5, includeFacets: true };
    expect(await bounded.previewCatalog(facetsInput)).toEqual(await reference.previewCatalog(facetsInput));
  });

  it("honors rule order, JS category normalization and exact effective dates before paging and grouping", async () => {
    await seedSmallCatalog();
    // The admitted first row must survive composite text and array escaping on the second query.
    await pool.query("UPDATE catalog.products SET category = $1 WHERE id = 3", ['Binder, "bound" (single) \\ archive']);
    await pool.query(`
      UPDATE catalog.products SET category = 'école' WHERE id = 4;
      INSERT INTO dropship.dropship_catalog_rules (scope_type, action, priority, category)
        VALUES ('category', 'exclude', 10, '  ÉCOLE  '), ('category', 'exclude', 10, ' sUpPlIeS ');
      INSERT INTO dropship.dropship_catalog_rules (scope_type, action, priority, product_line_id)
        VALUES ('product_line', 'include', 20, 30);
      INSERT INTO dropship.dropship_catalog_rules (scope_type, action, priority, product_id)
        VALUES ('product', 'exclude', 15, 1);
    `);
    await pool.query(`INSERT INTO dropship.dropship_catalog_rules
      (scope_type, action, priority, product_variant_id, starts_at, ends_at, is_active) VALUES
      ('variant', 'exclude', 20, 101, $1, NULL, true),
      ('variant', 'exclude', 20, 102, NULL, $1, true),
      ('variant', 'exclude', 30, 301, $1::timestamptz + interval '1 millisecond', NULL, true),
      ('variant', 'exclude', 30, 301, NULL, NULL, false)`, [NOW]);
    const input = { vendorId: VENDOR, includeFacets: false, page: 2, limit: 1 };
    const bounded = sellerCatalog("bounded");
    const page = await bounded.previewCatalog(input);
    expect(page).toEqual(await sellerCatalog("reference").previewCatalog(input));
    expect(page).toMatchObject({ total: 2, summary: { matching: 2, matchingSelected: 1 }, rows: [{ productVariantId: 102 }] });
    expect(await bounded.listCatalogCategories({ vendorId: VENDOR })).toEqual({
      categories: [
        { categoryId: 6, name: "Binders", rowCount: 1, selectedCount: 1 },
        { categoryId: 5, name: "Supplies", rowCount: 1, selectedCount: 0 },
      ],
      uncategorizedCount: 0,
    });
    await pool.query("UPDATE dropship.dropship_catalog_rules SET is_active = false");
    expect(await bounded.previewCatalog(input)).toMatchObject({ rows: [], total: 0, summary: { matching: 0, matchingSelected: 0 } });
    expect(await bounded.listCatalogCategories({ vendorId: VENDOR })).toEqual({ categories: [], uncategorizedCount: 0 });
  });

  it("refreshes picks, overrides, packages and category names between reads for both sellers", async () => {
    await seedSmallCatalog();
    const bounded = sellerCatalog("bounded");
    const read = async (vendorId: number) => {
      const page = await bounded.previewCatalog({ vendorId, includeFacets: false, categoryId: 5 });
      const { categories } = await bounded.listCatalogCategories({ vendorId });
      const category = categories.find(item => item.categoryId === 5);
      expect(category?.rowCount ?? 0).toBe(page.total);
      expect(category?.selectedCount ?? 0).toBe(page.summary.matchingSelected);
      return page.rows.map(row => [row.productVariantId, row.selectionDecision.selected, row.categoryName]);
    };
    expect(await read(VENDOR)).toEqual([[101, true, "Supplies"], [102, false, "Supplies"]]);
    expect(await read(OTHER_VENDOR)).toEqual([]);
    await savePicks(OTHER_VENDOR, [102]);
    await removePicks(pool, VENDOR, [101]);
    await pool.query(`
      UPDATE catalog.product_categories SET name = 'Renamed' WHERE id = 5;
      UPDATE dropship.dropship_vendor_variant_overrides SET enabled_override = true WHERE product_variant_id = 102;
      UPDATE catalog.product_variants SET weight_grams = 1, length_mm = 1, width_mm = 1, height_mm = 1 WHERE id = 201;
    `);
    const refreshed = [[201, false, "Renamed"], [102, true, "Renamed"]];
    expect(await Promise.all([read(VENDOR), read(OTHER_VENDOR)])).toEqual([refreshed, refreshed]);
    await pool.query("UPDATE catalog.product_variants SET height_mm = NULL WHERE id = 201");
    expect(await read(VENDOR)).toEqual([[102, true, "Renamed"]]);
  });

  it("keeps a single snapshot when another connection removes a pick between counting and loading the page", async () => {
    await seedSmallCatalog();
    const repository = new PgDropshipSelectionAtpRepository(pool);
    const catalog = service({
      repository,
      packageReadiness: createPgCatalogPackageReadinessReader(pool),
      catalogReads: {
        withCatalogSnapshot: (filter, read) => repository.withCatalogSnapshot(filter, snapshot => read({
          rules: snapshot.rules,
          listGroups: groupBy => snapshot.listGroups(groupBy),
          loadPage: async input => {
            // The snapshot's client is still checked out. Commit a real removal on a second client.
            await removePicks(pool, VENDOR, [301]);
            return snapshot.loadPage(input);
          },
        })),
      },
    });
    const input = { vendorId: VENDOR, selection: "selected", includeFacets: false, limit: 1 };
    expect(await catalog.previewCatalog(input)).toMatchObject({ total: 3, rows: [{ productVariantId: 301 }] });
    expect(await sellerCatalog("bounded").previewCatalog(input)).toMatchObject({ total: 2, rows: [{ productVariantId: 101 }] });
  });

  it("rejects an invalid off-page unit and closes the failed snapshot before a retry", async () => {
    await seedSmallCatalog();
    // Only the reduced fixture permits this corruption. The production UOM constraint forbids it.
    await pool.query("UPDATE catalog.product_variants SET uom_type = 'unknown' WHERE id = 401");
    const catalog = sellerCatalog("bounded");
    const request = { vendorId: VENDOR, includeFacets: false, limit: 1 };
    const failure = { code: "DROPSHIP_CATALOG_VARIANT_UOM_TYPE_INVALID", context: { productVariantId: 401 } };
    await expect(catalog.previewCatalog(request)).rejects.toMatchObject(failure);
    await expect(catalog.listCatalogCategories({ vendorId: VENDOR })).rejects.toMatchObject(failure);
    expect(pool.idleCount).toBe(pool.totalCount);
    if (!database) throw new Error("Missing disposable catalog fixture");
    const observer = new pg.Client({ connectionString: database.connectionString });
    await observer.connect();
    try {
      const open = await observer.query(`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND backend_type = 'client backend'
          AND pid <> pg_backend_pid() AND xact_start IS NOT NULL`);
      expect(open.rows).toEqual([]);
    } finally {
      await observer.end();
    }
    await pool.query("UPDATE catalog.product_variants SET uom_type = 'pack' WHERE id = 401");
    expect(await catalog.previewCatalog(request)).toMatchObject({ total: 4, rows: [{ productVariantId: 301 }] });
  });

  it("filters by selection three ways in a stable order; not_selected holds a picked size turned off (TESTS2, CRIT C12)", async () => {
    await seedSmallCatalog();

    // The plan's order (§4.8): name, then size position, then the ids. Two products with one name interleave by
    // position, as they did before; the id tie-breakers make it the same on every read.
    expect(await ids({})).toEqual([301, 101, 201, 102, 401]);
    expect(await ids({ selection: "selected" })).toEqual([301, 101, 401]);
    expect(await ids({ selectedOnly: true })).toEqual([301, 101, 401]);
    expect(await ids({ selection: "not_selected" })).toEqual([201, 102]);
    const page = await service().previewCatalog({ vendorId: VENDOR, selection: "not_selected" });
    expect(page.rows.map((row) => row.selectionDecision.reason)).toEqual(["missing_vendor_include_rule", "disabled_by_vendor_override"]);
    expect(page.summary).toEqual({ matching: 5, matchingSelected: 3 });
    expect(page.rows.map(({ productVariantId, productLineIds, productLineNames }) => ({
      productVariantId, productLineIds, productLineNames,
    }))).toEqual([
      { productVariantId: 201, productLineIds: [], productLineNames: [] },
      { productVariantId: 102, productLineIds: [30], productLineNames: ["Line A"] },
    ]);

    // Two products named "Envelope": the same order on every read and across pages.
    const paged = [];
    for (let pageNumber = 1; pageNumber <= 5; pageNumber += 1) paged.push(...await ids({ page: pageNumber, limit: 1 }));
    expect(paged).toEqual([301, 101, 201, 102, 401]);
  });

  it("filters by category id; a product with a category name and no id is only in the name filter", async () => {
    await seedSmallCatalog();

    expect(await ids({ categoryId: 5 })).toEqual([101, 201, 102]);
    expect(await ids({ categoryId: 6 })).toEqual([301]);
    expect(await ids({ category: "loose" })).toEqual([401]);
    expect(await ids({ categoryId: 999 })).toEqual([]);
    const rows = (await service().previewCatalog({ vendorId: VENDOR, categoryId: 5, includeFacets: false })).rows;
    expect(rows.map((row) => [row.categoryId, row.categoryName])).toEqual([[5, "Supplies"], [5, "Supplies"], [5, "Supplies"]]);
  });

  it("counts categories by id over the whole exposed catalog, whatever the page searches (D26)", async () => {
    await seedSmallCatalog();

    const answer = dropshipCatalogCategoriesAnswerSchema.parse(await service().listCatalogCategories({ vendorId: VENDOR }));
    expect(answer).toEqual({
      categories: [
        { categoryId: 6, name: "Binders", rowCount: 1, selectedCount: 1 },
        { categoryId: 5, name: "Supplies", rowCount: 3, selectedCount: 1 },
      ],
      uncategorizedCount: 1,
    });
    // A search narrows the table, not the category numbers.
    expect(await ids({ search: "binder" })).toEqual([301]);
    expect(await service().listCatalogCategories({ vendorId: VENDOR })).toEqual(answer);
    // A renamed category shows its current name.
    await pool.query(`UPDATE catalog.product_categories SET name = 'Binders & Albums' WHERE id = 6`);
    expect((await service().listCatalogCategories({ vendorId: VENDOR })).categories[0]).toMatchObject({ categoryId: 6, name: "Binders & Albums" });
  });

  it("lists only changeable ids (exposed, not turned off) for each purpose", async () => {
    await seedSmallCatalog();

    const add = dropshipCatalogIdsAnswerSchema.parse(await service().listCatalogIds({ vendorId: VENDOR, purpose: "add" }));
    expect(add).toEqual({ selectedIds: [101, 301, 401], notSelectedIds: [201], total: 4 });
    expect(await service().listCatalogIds({ vendorId: VENDOR, purpose: "remove", categoryId: 5 }))
      .toEqual({ selectedIds: [101], notSelectedIds: [201], total: 2 });
    expect(await service().listCatalogIds({ vendorId: VENDOR, purpose: "add", selection: "not_selected" }))
      .toEqual({ selectedIds: [], notSelectedIds: [201], total: 1 });
  });

  it("answers the selection summary with the run create's revision and counts the evaluator selects", async () => {
    const revision = await seedSmallCatalog();

    const summary = dropshipCatalogSelectionSummarySchema.parse(
      await service().readSelectionSummary({ vendorId: VENDOR, storeConnectionId: STORE }));
    const selected = await service().previewCatalog({ vendorId: VENDOR, selection: "selected" });
    expect(summary).toEqual({
      selectionRevisionId: revision, selectedTotal: selected.total, cap: 10_000, overCap: false,
      // Only 101 is live: 301 is queued (a push in progress), 401 has no eBay listing id.
      store: { storeConnectionId: STORE, live: 1, notLive: 2 },
    });
    expect(summary.selectionRevisionId).toBe(await readHeadSelectionRevisionId(pool, VENDOR));
    expect(await service().readSelectionSummary({ vendorId: VENDOR, storeConnectionId: null }))
      .toMatchObject({ selectedTotal: 3, store: null });

    // Another vendor's store is refused; a vendor who never saved has no revision and nothing selected.
    await expect(service().readSelectionSummary({ vendorId: VENDOR, storeConnectionId: OTHER_STORE }))
      .rejects.toMatchObject({ code: "DROPSHIP_STORE_CONNECTION_REQUIRED" });
    expect(await service().readSelectionSummary({ vendorId: OTHER_VENDOR, storeConnectionId: OTHER_STORE })).toEqual({
      selectionRevisionId: null, selectedTotal: 0, cap: 10_000, overCap: false,
      store: { storeConnectionId: OTHER_STORE, live: 0, notLive: 0 },
    });
  });

  it("counts the vendor's picks for onboarding, the old field kept at the same value (getCatalogSetupSummary; V17)", async () => {
    await seedSmallCatalog();

    expect(await new PgDropshipVendorProvisioningRepository(pool).getCatalogSetupSummary(VENDOR)).toEqual({
      adminExposureRuleCount: 1, vendorSelectedItemCount: 5, vendorSelectionRuleCount: 5,
    });
    // Frozen rules count for nothing: a vendor with rules and no picks has selected nothing.
    await pool.query(`INSERT INTO dropship.dropship_vendor_selection_rules (vendor_id, scope_type, action) VALUES ($1, 'catalog', 'include')`,
      [OTHER_VENDOR]);
    expect(await new PgDropshipVendorProvisioningRepository(pool).getCatalogSetupSummary(OTHER_VENDOR)).toEqual({
      adminExposureRuleCount: 1, vendorSelectedItemCount: 0, vendorSelectionRuleCount: 0,
    });
  });

  it(`reads a ${PERF_SIZES.toLocaleString("en-US")}-size catalog within ${READ_TIME_CEILING_MS} ms and 64 MB per read, and refuses only the one-sided id lists (TESTS9, TESTS22)`, async () => {
    await pool.query(`INSERT INTO catalog.product_categories (id, name) SELECT c, 'Category ' || c FROM generate_series(1, 20) AS c`);
    await pool.query(`INSERT INTO catalog.products (id, sku, name, category, category_id)
      SELECT p, 'P' || p, 'Product ' || lpad(p::text, 5, '0'), 'Category ' || (1 + p % 20), 1 + p % 20
      FROM generate_series(1, $1::int / 10) AS p`, [PERF_SIZES]);
    await pool.query(`INSERT INTO catalog.product_variants (id, product_id, sku, name, position, weight_grams, length_mm, width_mm, height_mm)
      SELECT g, 1 + (g - 1) / 10, 'SKU-' || g, 'Size ' || ((g - 1) % 10), (g - 1) % 10, 1, 1, 1, 1
      FROM generate_series(1, $1::int) AS g`, [PERF_SIZES]);
    await pool.query(`INSERT INTO dropship.dropship_vendor_listings (vendor_id, store_connection_id, product_variant_id, platform, status, external_listing_id)
      SELECT ${VENDOR}, ${STORE}, g, 'ebay', 'active', 'EBAY-' || g FROM generate_series(1, 2000) AS g`);
    // The vendor picks every size (at main one `catalog` include rule).
    await savePicks(VENDOR, Array.from({ length: PERF_SIZES }, (_, index) => 1 + index));

    const measure = async <T>(label: string, read: () => Promise<T>): Promise<T> => {
      const heapBefore = process.memoryUsage().heapUsed;
      const started = performance.now();
      const result = await read();
      const elapsedMs = Math.round(performance.now() - started);
      const heapGrowth = Math.max(0, process.memoryUsage().heapUsed - heapBefore);
      process.stdout.write(`[pg-record] ${label} over ${PERF_SIZES} sizes: ${elapsedMs} ms, heap +${(heapGrowth / 1024 / 1024).toFixed(1)} MB\n`);
      expect(elapsedMs, label).toBeLessThan(READ_TIME_CEILING_MS);
      expect(heapGrowth, label).toBeLessThan(READ_HEAP_CEILING_BYTES);
      return result;
    };

    const table = await measure("table page (includeFacets=false, 200 rows)", () => service().previewCatalog({
      vendorId: VENDOR, includeFacets: false, limit: 200, selection: "selected" }));
    expect(table).toMatchObject({ total: PERF_SIZES, facets: null, summary: { matching: PERF_SIZES, matchingSelected: PERF_SIZES } });
    expect(table.rows).toHaveLength(200);
    const categories = await measure("categories read", () => service().listCatalogCategories({ vendorId: VENDOR }));
    expect(categories.categories).toHaveLength(20);
    expect(categories.categories.reduce((sum, category) => sum + category.selectedCount, 0)).toBe(PERF_SIZES);
    const add = await measure("idsOnly purpose=add", () => service().listCatalogIds({ vendorId: VENDOR, purpose: "add" }));
    // Everything is selected: the add list is empty, the selected list is over the cap (null).
    expect(add).toEqual({ selectedIds: null, notSelectedIds: [], total: PERF_SIZES });
    const summary = await measure("selection summary", () => service().readSelectionSummary({ vendorId: VENDOR, storeConnectionId: STORE }));
    expect(summary).toMatchObject({ selectedTotal: PERF_SIZES, overCap: true, store: { live: 2000, notLive: PERF_SIZES - 2000 } });

    await expect(service().listCatalogIds({ vendorId: VENDOR, purpose: "remove" })).rejects.toMatchObject({
      code: "DROPSHIP_CATALOG_IDS_TOO_MANY", context: { total: PERF_SIZES, needed: PERF_SIZES },
    });
    // A vendor with nothing selected: removing is an empty list, adding everything is refused.
    expect(await service().listCatalogIds({ vendorId: OTHER_VENDOR, purpose: "remove" }))
      .toEqual({ selectedIds: [], notSelectedIds: null, total: PERF_SIZES });
    await expect(service().listCatalogIds({ vendorId: OTHER_VENDOR, purpose: "add" })).rejects.toMatchObject({
      code: "DROPSHIP_CATALOG_IDS_TOO_MANY", context: { needed: PERF_SIZES },
    });
    // One category at a time stays under the cap.
    expect((await service().listCatalogIds({ vendorId: OTHER_VENDOR, purpose: "add", categoryId: 3 })).notSelectedIds)
      .toHaveLength(PERF_SIZES / 20);

    // The full-app workload has one seller with every pick and one with none. Both must
    // transfer only the requested page or the grouped counts plus rule and summary metadata.
    const bounded = sellerCatalog("bounded");
    const limit = 200;
    const categoryCount = 20;
    const metadataRows = 2; // one catalog include rule and at most one extra group for the page summary
    for (const vendorId of [VENDOR, OTHER_VENDOR]) {
      const selected = vendorId === VENDOR;
      const request = {
        vendorId, includeFacets: false, limit, page: PERF_SIZES / limit, selection: selected ? "selected" : "not_selected",
      };
      const page = await measure(`seller ${vendorId} last page`, () => countReadRows(pool, () => bounded.previewCatalog(request)));
      const groups = await measure(`seller ${vendorId} categories`, () =>
        countReadRows(pool, () => bounded.listCatalogCategories({ vendorId })));
      process.stdout.write(`[pg-record] seller ${vendorId} rows returned: page ${page.rows}, categories ${groups.rows}\n`);
      expect(page.rows).toBeGreaterThanOrEqual(limit);
      expect(page.rows).toBeLessThanOrEqual(limit + metadataRows);
      expect(groups.rows).toBeGreaterThanOrEqual(categoryCount);
      expect(groups.rows).toBeLessThanOrEqual(categoryCount + metadataRows);
      const reference = sellerCatalog("reference");
      const oldPage = await countReadRows(pool, () => reference.previewCatalog(request));
      const oldGroups = await countReadRows(pool, () => reference.listCatalogCategories({ vendorId }));
      process.stdout.write(`[pg-record] seller ${vendorId} reference rows: page ${oldPage.rows}, categories ${oldGroups.rows}\n`);
      expect(page.rows).toBeLessThan(oldPage.rows);
      expect(groups.rows).toBeLessThan(oldGroups.rows);
      expect(page.answer).toEqual(oldPage.answer);
      expect(groups.answer).toEqual(oldGroups.answer);
      expect(page.answer.rows.map(row => row.productVariantId)).toEqual(
        Array.from({ length: limit }, (_, index) => PERF_SIZES - limit + index + 1));
      expect(page.answer.total).toBe(PERF_SIZES);
      expect(page.answer.summary).toEqual({ matching: PERF_SIZES, matchingSelected: selected ? PERF_SIZES : 0 });
      expect(groups.answer.categories).toHaveLength(categoryCount);
      for (const group of groups.answer.categories) {
        expect(group.rowCount).toBe(PERF_SIZES / categoryCount);
        expect(group.selectedCount).toBe(selected ? PERF_SIZES / categoryCount : 0);
      }
    }
  }, PERF_TIMEOUT_MS);
});

const listingTiers = {
  pack: { tier: "pack" as const, eligible: true, reason: null, policyMinimumCents: 10_000, minimumCents: 10_000, alreadyOn: true,
    reserveShortfallCents: 0, balanceShortfallCents: 0, upcoming: null },
  case: { tier: "case" as const, eligible: true, reason: null, policyMinimumCents: 50_000, minimumCents: 50_000, alreadyOn: true,
    reserveShortfallCents: 0, balanceShortfallCents: 0, upcoming: null },
};
