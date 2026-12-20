import {
  evaluateDropshipCatalogExposure,
  type DropshipCatalogExposureDecision,
  type DropshipCatalogExposureRule,
  type DropshipCatalogVariantCandidate,
} from "../domain/catalog-exposure";
import { DropshipError } from "../domain/errors";
import {
  listingTierForVariantUomType,
  type DropshipListingTierEligibility,
  type DropshipListingTierStatus,
} from "../domain/listing-tiers";
import {
  computeDropshipMarketplaceQuantity,
  evaluateDropshipVendorCatalogSelection,
  type DropshipVendorCatalogSelectionDecision,
  type DropshipVendorSelectionRule,
  type DropshipVendorVariantOverride,
} from "../domain/vendor-selection";
import type { DropshipClock, DropshipLogger } from "./dropship-ports";
import {
  listDropshipVendorCatalogCategoriesInputSchema,
  listDropshipVendorCatalogIdsInputSchema,
  listDropshipVendorSelectionRulesInputSchema,
  previewDropshipVendorCatalogInputSchema,
  readDropshipVendorSelectionSummaryInputSchema,
  resolveCatalogSelectionFilter,
  type DropshipVendorCatalogCandidateFilter,
  type ListDropshipVendorSelectionRulesInput,
} from "./dropship-selection-dtos";
import { CATALOG_READ_WORDS } from "../domain/catalog-read-words";
import { isCatalogAccessBlockedVendorStatus } from "../domain/vendor-standing";
import {
  DROPSHIP_CATALOG_READ_ERROR_CODES,
  DROPSHIP_CATALOG_SELECTION_CAP,
  type DropshipCatalogCategoriesAnswer,
  type DropshipCatalogIdsAnswer,
  type DropshipCatalogReadSummary,
  type DropshipCatalogSelectionFilter,
  type DropshipCatalogSelectionSummary,
} from "../../../../shared/dropship/vendor-catalog-reads";

export interface DropshipVendorProfile {
  vendorId: number;
  memberId: string;
  status: string;
  entitlementStatus: string;
}

export interface DropshipVendorSelectionRuleRecord extends DropshipVendorSelectionRule {
  id: number;
  revisionId: number | null;
  vendorId: number;
  priority: number;
  isActive: boolean;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DropshipVendorVariantOverrideRecord extends DropshipVendorVariantOverride {
  id: number;
  vendorId: number;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DropshipVendorCatalogCandidate extends DropshipCatalogVariantCandidate {
  /** `catalog.products.category_id` (nullable): what the categories read and the `categoryId` filter key on. */
  categoryId: number | null;
  /** The current name of that category (`catalog.product_categories.name`), or null without one. */
  categoryName: string | null;
  productSku: string | null;
  productName: string;
  productVariantId: number;
  variantSku: string | null;
  variantName: string;
  unitsPerVariant: number;
  productLineNames: string[];
  /**
   * Whether the vendor picked this size (its one-time picks, PLAN-B v4.1 §9
   * row 1), read with the candidate. The evaluator decides `selected` from
   * it; the catalog row carries it as `selectionDecision.picked` only.
   */
  picked: boolean;
}

export interface DropshipVendorCatalogPreviewRow extends Omit<DropshipVendorCatalogCandidate, "picked"> {
  adminExposureDecision: DropshipCatalogExposureDecision;
  selectionDecision: DropshipVendorCatalogSelectionDecision;
  /** The listing tier this SKU sells in and whether it is on sale for the vendor. */
  listingTier: DropshipListingTierStatus;
  /**
   * The size's marketplace quantity from its stock is 0, whatever its selection
   * reason (`selectionDecision.marketplaceQuantity` is 0 for every size that is
   * not selected, so it cannot say this): nothing would list it now.
   */
  outOfStock: boolean;
  /** Sellable quantity in stock before selection filtering, so unselected rows can display stock too. */
  availableQuantity?: number;
  /** Vendor unit cost in cents when resolved for the returned page. */
  unitCostCents?: number | null;
  /** Card Shellz retail price in cents when resolved for the returned page. */
  retailPriceCents?: number | null;
}

export interface DropshipVendorCatalogCategoryFacet {
  category: string;
  label: string;
  rowCount: number;
}

export interface DropshipVendorCatalogProductLineFacet {
  productLineIds: number[];
  label: string;
  rowCount: number;
}

export interface DropshipVendorCatalogProductFacet {
  productId: number;
  label: string;
  sku: string | null;
  rowCount: number;
}

export interface DropshipVendorCatalogFacets {
  categories: DropshipVendorCatalogCategoryFacet[];
  productLines: DropshipVendorCatalogProductLineFacet[];
  products: DropshipVendorCatalogProductFacet[];
}

/** The selection summary's numbers, read in one snapshot (§4.8). */
export interface DropshipVendorSelectionCountRecord {
  selectionRevisionId: number | null;
  selectedTotal: number;
  /** How many selected sizes are live on the named store; null when no store was named. */
  storeLive: number | null;
}

export interface DropshipSelectionAtpRepository {
  findVendorByMemberId(memberId: string): Promise<DropshipVendorProfile | null>;
  listCatalogExposureRules(): Promise<DropshipCatalogExposureRule[]>;
  /** The frozen rules, for the rules GET only (one release; PLAN-B v4.1 §8.4). Writes are retired. */
  listSelectionRules(input: ListDropshipVendorSelectionRulesInput): Promise<DropshipVendorSelectionRuleRecord[]>;
  listVendorCatalogCandidates(input: DropshipVendorCatalogCandidateFilter): Promise<DropshipVendorCatalogCandidate[]>;
  /** Refuses a store that is not the vendor's (DROPSHIP_STORE_CONNECTION_REQUIRED). */
  readSelectionCounts(input: {
    vendorId: number;
    storeConnectionId: number | null;
    now: Date;
  }): Promise<DropshipVendorSelectionCountRecord>;
  listVariantOverrides(input: {
    vendorId: number;
    productVariantIds: readonly number[];
  }): Promise<DropshipVendorVariantOverrideRecord[]>;
}

export interface DropshipAtpProvider {
  getVariantAtp(
    targets: readonly { productId: number; productVariantId: number }[],
    scope?: { storeConnectionId?: number },
  ): Promise<DropshipAtpSnapshot>;
}

export interface DropshipAtpSnapshot {
  authority: "legacy" | "canonical";
  quantities: ReadonlyMap<number, number>;
}

/**
 * The new-items notice's "new for the vendor" sizes (PLAN-B v4.1 §11.4;
 * dropship-catalog-arrivals-service.ts `listNewVariantIds`): what the catalog
 * GET's `selection=new` keeps, decided by the notice's own rule and reads, so
 * the rows equal the counts `GET /api/dropship/catalog/new-items` shows
 * (TESTS-8). Ascending size ids; read only.
 */
export interface DropshipCatalogNewItemsReader {
  listNewVariantIds(input: { vendorId: number; categoryId: number | null; now: Date }): Promise<number[]>;
}

export interface DropshipCatalogPagePricingReader {
  loadPagePricing(input: {
    vendorId: number;
    productVariantIds: readonly number[];
  }): Promise<ReadonlyMap<number, { unitCostCents: number | null; retailPriceCents: number | null }>>;
}

export interface DropshipCatalogPackageReadinessReader {
  listCompleteVariantIds(productVariantIds: readonly number[]): Promise<ReadonlySet<number>>;
}

export interface DropshipSelectionAtpServiceDependencies {
  clock: DropshipClock;
  logger: DropshipLogger;
  repository: DropshipSelectionAtpRepository;
  atp: DropshipAtpProvider;
  /** Which of the vendor's listing tiers are on sale, for the catalog rows. */
  listingTiers: { resolveForVendor(vendorId: number): Promise<{ eligibility: DropshipListingTierEligibility }> };
  /** Read only for `selection=new`. */
  newItems: DropshipCatalogNewItemsReader;
  /** Optional page-scoped cost & retail lookup for Choose Step 1 display. */
  pricing?: DropshipCatalogPagePricingReader;
  /** Optional package-data filter hiding unpicked variants that lack weight/dimensions. */
  packageReadiness?: DropshipCatalogPackageReadinessReader;
}

export class DropshipSelectionAtpService {
  constructor(private readonly deps: DropshipSelectionAtpServiceDependencies) {}

  async requireVendorForMember(memberId: string): Promise<DropshipVendorProfile> {
    const vendor = await this.deps.repository.findVendorByMemberId(memberId);
    if (!vendor) {
      throw new DropshipError(
        "DROPSHIP_VENDOR_PROFILE_REQUIRED",
        "Dropship vendor profile is required before catalog access.",
      );
    }

    if (isCatalogAccessBlockedVendorStatus(vendor.status)) {
      throw new DropshipError(
        "DROPSHIP_VENDOR_CATALOG_ACCESS_BLOCKED",
        "Dropship vendor status does not allow catalog access.",
        { status: vendor.status },
      );
    }

    return vendor;
  }

  async listSelectionRules(input: unknown): Promise<{ rules: DropshipVendorSelectionRuleRecord[] }> {
    const parsed = listDropshipVendorSelectionRulesInputSchema.parse(input);
    const rules = await this.deps.repository.listSelectionRules(parsed);
    return { rules };
  }

  async previewCatalog(input: unknown): Promise<{
    rows: DropshipVendorCatalogPreviewRow[];
    total: number;
    page: number;
    limit: number;
    /** Null when the page asked for no facets (`includeFacets=false`): it reads the categories GET instead. */
    facets: DropshipVendorCatalogFacets | null;
    summary: DropshipCatalogReadSummary;
  }> {
    const parsed = previewDropshipVendorCatalogInputSchema.parse(input);
    const facetFilter: DropshipVendorCatalogCandidateFilter = { vendorId: parsed.vendorId, search: parsed.search };
    const [decided, facetCandidates] = await Promise.all([
      this.decideCatalogRows(parsed),
      // The facets apply search only (today's behaviour); one scan fewer when the page reads no facets (TESTS9).
      parsed.includeFacets ? this.deps.repository.listVendorCatalogCandidates(facetFilter) : Promise.resolve(null),
    ]);
    const facetCompleteIds = facetCandidates !== null && this.deps.packageReadiness
      ? await this.deps.packageReadiness.listCompleteVariantIds(
        facetCandidates.filter((candidate) => !candidate.picked).map((candidate) => candidate.productVariantId),
      )
      : null;
    const facets = facetCandidates === null
      ? null
      : buildCatalogFacets(facetCandidates.filter((candidate) => {
        if (facetCompleteIds !== null && !candidate.picked && !facetCompleteIds.has(candidate.productVariantId)) {
          return false;
        }
        return evaluateDropshipCatalogExposure(candidate, decided.adminRules, decided.now).exposed;
      }));

    const selection = resolveCatalogSelectionFilter(parsed);
    const newIds = await this.newVariantIdsFor(selection, parsed, decided.now);
    const start = (parsed.page - 1) * parsed.limit;
    const pageRows: DecidedCatalogRow[] = [];
    let matching = 0;
    let matchingSelected = 0;
    let total = 0;
    for (const row of decided.exposedRows) {
      // Summary counts ignore the selection filter. Only the requested page
      // needs to retain decisions for the subsequent stock and price reads.
      matching += 1;
      if (row.selected) matchingSelected += 1;
      if (!matchesSelection(row, selection, newIds)) continue;
      if (total >= start && pageRows.length < parsed.limit) pageRows.push(row);
      total += 1;
    }

    // Exposure and selection never read stock: only marketplaceQuantity depends
    // on rawAtpUnits (domain/vendor-selection.ts). So the filter, total and page
    // are decided first, and stock is read for the returned page alone. Reading
    // it for every candidate ran one Channel Allocation preview per product on
    // each request, past Heroku's 30-second router limit on a full catalog.
    const pageVariantIds = pageRows.map(({ candidate }) => candidate.productVariantId);
    const [atp, listingTiers, pagePricing] = await Promise.all([
      this.deps.atp.getVariantAtp(pageRows.map(({ candidate }) => ({
        productId: candidate.productId,
        productVariantId: candidate.productVariantId,
      }))),
      this.deps.listingTiers.resolveForVendor(parsed.vendorId),
      this.deps.pricing && pageVariantIds.length > 0
        ? this.deps.pricing.loadPagePricing({ vendorId: parsed.vendorId, productVariantIds: pageVariantIds })
        : Promise.resolve(null),
    ]);
    const rows = pageRows.map(({ candidate: { picked, ...candidate }, adminExposureDecision, override }) => {
      const rawAtpUnits = atp.quantities.get(candidate.productVariantId) ?? 0;
      const applyMarketplaceQuantityCap = atp.authority === "legacy";
      const availableQuantity = computeDropshipMarketplaceQuantity(rawAtpUnits, applyMarketplaceQuantityCap ? override : null);
      const pricingRow = pagePricing?.get(candidate.productVariantId);
      return {
        ...candidate,
        adminExposureDecision,
        selectionDecision: evaluateDropshipVendorCatalogSelection({
          candidate,
          adminExposureDecision,
          picked,
          rawAtpUnits,
          override,
          applyMarketplaceQuantityCap,
        }),
        listingTier: listingTiers.eligibility[listingTierForVariantUomType(candidate.variantUomType)],
        // The evaluator's own quantity rule, before selection zeroes it: the legacy cap applies only under legacy authority.
        outOfStock: availableQuantity === 0,
        availableQuantity,
        ...(pagePricing !== null
          ? {
              unitCostCents: pricingRow?.unitCostCents ?? null,
              retailPriceCents: pricingRow?.retailPriceCents ?? null,
            }
          : {}),
      };
    });

    return {
      rows,
      total,
      page: parsed.page,
      limit: parsed.limit,
      facets,
      summary: { matching, matchingSelected },
    };
  }

  /**
   * The changeable sizes of the filter as ids (§4.8, TESTS22): exposed and not
   * turned off by the vendor's override, ascending, no stock read. The list
   * the purpose needs (not selected to add, selected to remove) is refused
   * above the cap; the other list is null above it, so an over-cap vendor can
   * always remove up to 10,000 at a time.
   */
  async listCatalogIds(input: unknown): Promise<DropshipCatalogIdsAnswer> {
    const parsed = listDropshipVendorCatalogIdsInputSchema.parse(input);
    const decided = await this.decideCatalogRows(parsed);
    const selection = resolveCatalogSelectionFilter(parsed);
    const newIds = await this.newVariantIdsFor(selection, parsed, decided.now);
    const selectedIds: number[] = [];
    const notSelectedIds: number[] = [];
    let selectedCount = 0;
    let notSelectedCount = 0;
    for (const row of decided.exposedRows) {
      if (row.override?.enabledOverride === false || !matchesSelection(row, selection, newIds)) continue;
      // Count past the cap for the exact refusal context, without collecting
      // the rest of an ID list that cannot be returned.
      if (row.selected) selectedCount += 1;
      else notSelectedCount += 1;
      const ids = row.selected ? selectedIds : notSelectedIds;
      if (ids.length < DROPSHIP_CATALOG_SELECTION_CAP) ids.push(row.candidate.productVariantId);
    }
    const total = selectedCount + notSelectedCount;
    const needed = parsed.purpose === "add" ? notSelectedCount : selectedCount;
    if (needed > DROPSHIP_CATALOG_SELECTION_CAP) {
      throw new DropshipError(DROPSHIP_CATALOG_READ_ERROR_CODES.idsTooMany, CATALOG_READ_WORDS.idsTooMany, {
        total,
        needed,
        limit: DROPSHIP_CATALOG_SELECTION_CAP,
        retryable: false,
      });
    }
    return {
      selectedIds: selectedCount > DROPSHIP_CATALOG_SELECTION_CAP ? null : selectedIds.sort((a, b) => a - b),
      notSelectedIds: notSelectedCount > DROPSHIP_CATALOG_SELECTION_CAP ? null : notSelectedIds.sort((a, b) => a - b),
      total,
    };
  }

  /**
   * Every exposed size counted by category id, ignoring search and every
   * filter (D26): a category's numbers are the whole category. Sizes whose
   * product has no category id are counted apart, even when the product has a
   * category name (the name filter stays one release; categories key by id).
   */
  async listCatalogCategories(input: unknown): Promise<DropshipCatalogCategoriesAnswer> {
    const parsed = listDropshipVendorCatalogCategoriesInputSchema.parse(input);
    const decided = await this.decideCatalogRows({ vendorId: parsed.vendorId });
    const byId = new Map<number, { categoryId: number; name: string; rowCount: number; selectedCount: number }>();
    let uncategorizedCount = 0;
    for (const { candidate, selected } of decided.exposedRows) {
      if (candidate.categoryId === null) {
        uncategorizedCount += 1;
        continue;
      }
      const entry = byId.get(candidate.categoryId) ?? {
        categoryId: candidate.categoryId,
        name: candidate.categoryName ?? candidate.category?.trim() ?? "",
        rowCount: 0,
        selectedCount: 0,
      };
      entry.rowCount += 1;
      if (selected) entry.selectedCount += 1;
      byId.set(candidate.categoryId, entry);
    }
    const categories = [...byId.values()].sort((left, right) => (
      left.name.localeCompare(right.name) || left.categoryId - right.categoryId
    ));
    return { categories, uncategorizedCount };
  }

  /**
   * The vendor's selection count and head revision, and for a named store how
   * many of the selected sizes are live there (§4.8): "Publish {notLive} new"
   * and "Publish all {selectedTotal}" read these, and a publish run's
   * `expectedSelectionRevisionId` is this revision.
   */
  async readSelectionSummary(input: unknown): Promise<DropshipCatalogSelectionSummary> {
    const parsed = readDropshipVendorSelectionSummaryInputSchema.parse(input);
    const counts = await this.deps.repository.readSelectionCounts({
      vendorId: parsed.vendorId,
      storeConnectionId: parsed.storeConnectionId,
      now: this.deps.clock.now(),
    });
    return {
      selectionRevisionId: counts.selectionRevisionId,
      selectedTotal: counts.selectedTotal,
      cap: DROPSHIP_CATALOG_SELECTION_CAP,
      overCap: counts.selectedTotal > DROPSHIP_CATALOG_SELECTION_CAP,
      store: parsed.storeConnectionId === null || counts.storeLive === null
        ? null
        : {
          storeConnectionId: parsed.storeConnectionId,
          live: counts.storeLive,
          notLive: counts.selectedTotal - counts.storeLive,
        },
    };
  }

  /**
   * `selection=new` only (§11.4): the notice's new sizes for the vendor, in
   * the filter's category when it names one, at the read's own time. Every
   * other filter reads nothing more.
   */
  private async newVariantIdsFor(
    selection: DropshipCatalogSelectionFilter,
    filter: Pick<DropshipVendorCatalogCandidateFilter, "vendorId" | "categoryId">,
    now: Date,
  ): Promise<ReadonlySet<number>> {
    if (selection !== "new") return NO_NEW_VARIANT_IDS;
    return new Set(await this.deps.newItems.listNewVariantIds({
      vendorId: filter.vendorId,
      categoryId: filter.categoryId ?? null,
      now,
    }));
  }

  /**
   * One scan of the filter's candidates with exposure and selection decided
   * for each, without stock (the shared start of every catalog read). The
   * vendor's picks come with the candidates (`picked`); the frozen rules are
   * never read here (they serve only the frozen rules GET).
   */
  private async decideCatalogRows(filter: DropshipVendorCatalogCandidateFilter): Promise<{
    now: Date;
    adminRules: DropshipCatalogExposureRule[];
    exposedRows: IterableIterator<DecidedCatalogRow>;
  }> {
    const candidateFilter: DropshipVendorCatalogCandidateFilter = {
      vendorId: filter.vendorId,
      search: filter.search,
      category: filter.category,
      categoryId: filter.categoryId,
      productLineId: filter.productLineId,
      productLineIds: filter.productLineIds,
      productId: filter.productId,
    };
    const [adminRules, candidates] = await Promise.all([
      this.deps.repository.listCatalogExposureRules(),
      this.deps.repository.listVendorCatalogCandidates(candidateFilter),
    ]);
    const now = this.deps.clock.now();
    const variantIds = new Set<number>();
    const unpickedVariantIds = new Set<number>();
    for (const candidate of candidates) {
      variantIds.add(candidate.productVariantId);
      if (this.deps.packageReadiness && !candidate.picked) unpickedVariantIds.add(candidate.productVariantId);
    }
    const [overrideRows, completePackageIds] = await Promise.all([
      this.deps.repository.listVariantOverrides({
        vendorId: filter.vendorId,
        productVariantIds: [...variantIds],
      }),
      this.deps.packageReadiness && unpickedVariantIds.size > 0
        ? this.deps.packageReadiness.listCompleteVariantIds([...unpickedVariantIds])
        : Promise.resolve(null),
    ]);
    const overridesByVariantId = new Map(overrideRows.map((override) => [override.productVariantId, override]));
    return { now, adminRules, exposedRows: exposedCatalogRows(candidates, adminRules, now, overridesByVariantId, completePackageIds) };
  }
}

interface DecidedCatalogRow {
  candidate: DropshipVendorCatalogCandidate;
  adminExposureDecision: DropshipCatalogExposureDecision;
  override: DropshipVendorVariantOverrideRecord | null;
  selected: boolean;
}

const NO_NEW_VARIANT_IDS: ReadonlySet<number> = new Set();

/** Evaluate each size once. Consumers retain only a page, capped IDs or category counts. */
function* exposedCatalogRows(
  candidates: readonly DropshipVendorCatalogCandidate[],
  adminRules: readonly DropshipCatalogExposureRule[],
  now: Date,
  overridesByVariantId: ReadonlyMap<number, DropshipVendorVariantOverrideRecord>,
  completePackageIds: ReadonlySet<number> | null,
): IterableIterator<DecidedCatalogRow> {
  for (const candidate of candidates) {
    if (completePackageIds !== null && !candidate.picked && !completePackageIds.has(candidate.productVariantId)) continue;
    const adminExposureDecision = evaluateDropshipCatalogExposure(candidate, adminRules, now);
    if (!adminExposureDecision.exposed) continue;
    const override = overridesByVariantId.get(candidate.productVariantId) ?? null;
    const selected = evaluateDropshipVendorCatalogSelection({
      candidate,
      adminExposureDecision,
      picked: candidate.picked,
      rawAtpUnits: 0,
      override,
    }).selected;
    yield { candidate, adminExposureDecision, override, selected };
  }
}

/**
 * `not_selected` is every exposed row that is not selected for any reason,
 * a size turned off by the vendor's override included (TESTS2). `new` is the
 * exposed rows among the notice's new sizes (`newIds`) that are not selected:
 * a size picked since the notice was read is no longer new (§11.4).
 */
function matchesSelection(
  row: DecidedCatalogRow,
  selection: DropshipCatalogSelectionFilter,
  newIds: ReadonlySet<number>,
): boolean {
  if (selection === "selected") return row.selected;
  if (selection === "not_selected") return !row.selected;
  if (selection === "new") return !row.selected && newIds.has(row.candidate.productVariantId);
  return true;
}

type CatalogFacetCandidate = Pick<
  DropshipVendorCatalogCandidate,
  "category" | "productId" | "productLineIds" | "productLineNames" | "productName" | "productSku"
>;

function buildCatalogFacets(rows: readonly CatalogFacetCandidate[]): DropshipVendorCatalogFacets {
  const categories = new Map<string, DropshipVendorCatalogCategoryFacet>();
  const productLines = new Map<string, DropshipVendorCatalogProductLineFacet>();
  const products = new Map<number, DropshipVendorCatalogProductFacet>();

  for (const row of rows) {
    const category = row.category?.trim();
    if (category) {
      const key = category.toLowerCase();
      const facet = categories.get(key) ?? { category, label: category, rowCount: 0 };
      facet.rowCount += 1;
      categories.set(key, facet);
    }

    const countedProductLineKeys = new Set<string>();
    row.productLineIds.forEach((productLineId, index) => {
      if (!Number.isInteger(productLineId) || productLineId <= 0) {
        return;
      }
      const label = row.productLineNames[index]?.trim() || `Product line ${productLineId}`;
      const key = label.toLowerCase();
      const facet = productLines.get(key) ?? { productLineIds: [], label, rowCount: 0 };
      if (!facet.productLineIds.includes(productLineId)) {
        facet.productLineIds.push(productLineId);
        facet.productLineIds.sort((left, right) => left - right);
      }
      if (!countedProductLineKeys.has(key)) {
        facet.rowCount += 1;
        countedProductLineKeys.add(key);
      }
      productLines.set(key, facet);
    });

    const product = products.get(row.productId) ?? {
      productId: row.productId,
      label: row.productName || row.productSku || `Product ${row.productId}`,
      sku: row.productSku,
      rowCount: 0,
    };
    product.rowCount += 1;
    products.set(row.productId, product);
  }

  return {
    categories: sortFacetsByLabel(Array.from(categories.values())),
    productLines: sortFacetsByLabel(Array.from(productLines.values())),
    products: sortFacetsByLabel(Array.from(products.values())),
  };
}

function sortFacetsByLabel<T extends { label: string }>(facets: T[]): T[] {
  return facets.sort((left, right) => left.label.localeCompare(right.label));
}

export const systemDropshipSelectionAtpClock: DropshipClock = {
  now: () => new Date(),
};
