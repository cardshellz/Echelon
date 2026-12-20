import {
  evaluateDropshipCatalogExposure,
  isDropshipCatalogExposureRuleEffective,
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
  type PreviewDropshipVendorCatalogInput,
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

/**
 * One group shares every input to exposure, selection, package eligibility
 * and the new-items filter. The opaque key is valid only in this snapshot.
 * The candidate contains only the line ids and category read by active
 * rules. It is never returned as a catalog row.
 */
export interface DropshipCatalogGroup {
  key: string;
  count: number;
  candidate: DropshipCatalogVariantCandidate & {
    categoryId: number | null;
    categoryName: string | null;
    picked: boolean;
  };
  enabledOverride: boolean | null;
  packageComplete: boolean;
}

export interface DropshipCatalogGroupFilter {
  productIds: readonly number[];
  variantIds: readonly number[];
  productLineIds: readonly number[];
  includeCategoryText: boolean;
  includeCategoryCounts: boolean;
  newVariantIds: readonly number[];
}

export interface DropshipCatalogSnapshot {
  rules: readonly DropshipCatalogExposureRule[];
  listGroups(groupBy: DropshipCatalogGroupFilter): Promise<DropshipCatalogGroup[]>;
  loadPage(input: {
    groupBy: DropshipCatalogGroupFilter;
    /** Null only if the application admitted every group in this snapshot. */
    groupKeys: readonly string[] | null;
    offset: number;
    limit: number;
  }): Promise<{
    candidate: DropshipVendorCatalogCandidate;
    packageComplete: boolean;
    override: DropshipVendorVariantOverride | null;
  }[]>;
}

export interface DropshipCatalogSnapshotReader {
  withCatalogSnapshot<T>(
    filter: DropshipVendorCatalogCandidateFilter,
    read: (snapshot: DropshipCatalogSnapshot) => Promise<T>,
  ): Promise<T>;
}

export interface DropshipSelectionAtpServiceDependencies {
  clock: DropshipClock;
  logger: DropshipLogger;
  repository: DropshipSelectionAtpRepository;
  /** Opt in only for a data source that reads the same package facts as packageReadiness. */
  catalogReads?: DropshipCatalogSnapshotReader;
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
    const { pageRows, total, summary, facets } = this.deps.catalogReads && !parsed.includeFacets
      ? await this.readGroupedPage(parsed, this.deps.catalogReads)
      : await this.readCandidatePage(parsed);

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
      summary,
    };
  }

  private async readGroupedPage(
    parsed: PreviewDropshipVendorCatalogInput,
    reader: DropshipCatalogSnapshotReader,
  ): Promise<CatalogPage> {
    const selection = resolveCatalogSelectionFilter(parsed);
    // Arrivals can itself borrow a pool client. Finish it before opening
    // the snapshot so concurrent catalog readers cannot starve the pool.
    const newIds = await this.newVariantIdsFor(selection, parsed);
    return reader.withCatalogSnapshot(parsed, async (snapshot) => {
      // Scheduled rules can change while waiting for arrivals, a connection
      // or the rules themselves. Pin one instant for grouping and rechecking.
      const now = this.deps.clock.now();
      const groupBy = catalogGroupFilter(snapshot.rules, now, newIds, false);
      const groups = await snapshot.listGroups(groupBy);
      const keys: string[] = [];
      const summary = { matching: 0, matchingSelected: 0 };
      let total = 0;
      for (const group of exposedGroups(groups, snapshot.rules, now)) {
        summary.matching += group.count;
        if (group.selected) summary.matchingSelected += group.count;
        if (!matchesSelection(group, selection, newIds)) continue;
        keys.push(group.key);
        total += group.count;
      }

      const offset = (parsed.page - 1) * parsed.limit;
      const pageRows: DecidedCatalogRow[] = [];
      if (offset < total) {
        const rows = await snapshot.loadPage({
          groupBy, groupKeys: keys.length === groups.length ? null : keys, offset, limit: parsed.limit,
        });
        // Fail closed on any disagreement. The actual rows, with all their
        // product lines, must pass the same domain decision before pricing.
        if (rows.length !== Math.min(parsed.limit, total - offset)) throw inconsistentCatalogPage();
        for (const { candidate, packageComplete, override } of rows) {
          const decision = decideExposedRow(candidate, snapshot.rules, now, override, packageComplete);
          if (!decision || !matchesSelection({ candidate, ...decision }, selection, newIds)) {
            throw inconsistentCatalogPage();
          }
          pageRows.push({ candidate, override, ...decision });
        }
      }
      return { pageRows, summary, total, facets: null };
    });
  }

  /** The legacy facets require a separate, search-only catalog. Also supports adapters without snapshot reads. */
  private async readCandidatePage(parsed: PreviewDropshipVendorCatalogInput): Promise<CatalogPage> {
    const facetFilter: DropshipVendorCatalogCandidateFilter = { vendorId: parsed.vendorId, search: parsed.search };
    const [decided, facetCandidates] = await Promise.all([
      this.decideCatalogRows(parsed),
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
    const summary = { matching: 0, matchingSelected: 0 };
    let total = 0;
    for (const row of decided.exposedRows) {
      summary.matching += 1;
      if (row.selected) summary.matchingSelected += 1;
      if (!matchesSelection(row, selection, newIds)) continue;
      if (total >= start && pageRows.length < parsed.limit) pageRows.push(row);
      total += 1;
    }
    return { pageRows, summary, total, facets };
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
    if (this.deps.catalogReads) {
      return this.deps.catalogReads.withCatalogSnapshot(parsed, async (snapshot) => {
        const now = this.deps.clock.now();
        const groups = await snapshot.listGroups(catalogGroupFilter(snapshot.rules, now, NO_NEW_VARIANT_IDS, true));
        return countCategories(exposedGroups(groups, snapshot.rules, now));
      });
    }
    const decided = await this.decideCatalogRows({ vendorId: parsed.vendorId });
    return countCategories(decided.exposedRows);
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
   * the filter's category when it names one. Candidate scans already have
   * a decision time. Grouped reads fetch arrivals before their snapshot.
   */
  private async newVariantIdsFor(
    selection: DropshipCatalogSelectionFilter,
    filter: Pick<DropshipVendorCatalogCandidateFilter, "vendorId" | "categoryId">,
    decisionTime?: Date,
  ): Promise<ReadonlySet<number>> {
    if (selection !== "new") return NO_NEW_VARIANT_IDS;
    return new Set(await this.deps.newItems.listNewVariantIds({
      vendorId: filter.vendorId,
      categoryId: filter.categoryId ?? null,
      now: decisionTime ?? this.deps.clock.now(),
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
  override: DropshipVendorVariantOverride | null;
  selected: boolean;
}

interface CatalogPage {
  pageRows: DecidedCatalogRow[];
  summary: DropshipCatalogReadSummary;
  total: number;
  facets: DropshipVendorCatalogFacets | null;
}

const NO_NEW_VARIANT_IDS: ReadonlySet<number> = new Set();

/**
 * An id that no effective rule targets cannot change a decision. Keep
 * category text verbatim for the domain's JS normalization. Stock and the
 * quantity cap affect display only, so neither belongs in the grouping.
 */
function catalogGroupFilter(
  rules: readonly DropshipCatalogExposureRule[],
  now: Date,
  newIds: ReadonlySet<number>,
  includeCategoryCounts: boolean,
): DropshipCatalogGroupFilter {
  const effective = rules.filter((rule) => isDropshipCatalogExposureRuleEffective(rule, now));
  return {
    productIds: effective.flatMap((rule) => rule.productId ?? []),
    variantIds: effective.flatMap((rule) => rule.productVariantId ?? []),
    productLineIds: effective.flatMap((rule) => rule.productLineId ?? []),
    includeCategoryText: effective.some((rule) => rule.scopeType === "category"),
    includeCategoryCounts,
    newVariantIds: [...newIds],
  };
}

function inconsistentCatalogPage(): DropshipError {
  return new DropshipError(
    "DROPSHIP_SELECTION_COUNT_INCONSISTENT",
    "Catalog decisions did not match the requested page.",
    { classification: "fatal" },
  );
}

function* exposedGroups(
  groups: readonly DropshipCatalogGroup[],
  rules: readonly DropshipCatalogExposureRule[],
  now: Date,
): IterableIterator<DropshipCatalogGroup & { selected: boolean }> {
  for (const group of groups) {
    const override = { productVariantId: group.candidate.productVariantId, enabledOverride: group.enabledOverride };
    const decision = decideExposedRow(group.candidate, rules, now, override, group.packageComplete);
    if (decision) yield { ...group, selected: decision.selected };
  }
}

function countCategories(rows: Iterable<{
  candidate: Pick<DropshipVendorCatalogCandidate, "categoryId" | "categoryName" | "category">;
  selected: boolean;
  count?: number;
}>): DropshipCatalogCategoriesAnswer {
  const byId = new Map<number, DropshipCatalogCategoriesAnswer["categories"][number]>();
  let uncategorizedCount = 0;
  for (const { candidate, selected, count = 1 } of rows) {
    if (candidate.categoryId === null) {
      uncategorizedCount += count;
      continue;
    }
    const entry = byId.get(candidate.categoryId) ?? {
      categoryId: candidate.categoryId,
      name: candidate.categoryName ?? candidate.category?.trim() ?? "",
      rowCount: 0,
      selectedCount: 0,
    };
    entry.rowCount += count;
    if (selected) entry.selectedCount += count;
    byId.set(candidate.categoryId, entry);
  }
  const categories = [...byId.values()].sort((left, right) => (
    left.name.localeCompare(right.name) || left.categoryId - right.categoryId
  ));
  return { categories, uncategorizedCount };
}

function decideExposedRow(
  candidate: DropshipCatalogVariantCandidate & { picked: boolean },
  adminRules: readonly DropshipCatalogExposureRule[],
  now: Date,
  override: DropshipVendorVariantOverride | null,
  packageComplete: boolean,
): Pick<DecidedCatalogRow, "adminExposureDecision" | "selected"> | null {
  if (!candidate.picked && !packageComplete) return null;
  const adminExposureDecision = evaluateDropshipCatalogExposure(candidate, adminRules, now);
  if (!adminExposureDecision.exposed) return null;
  const { selected } = evaluateDropshipVendorCatalogSelection({
    candidate, adminExposureDecision, picked: candidate.picked, rawAtpUnits: 0, override,
  });
  return { adminExposureDecision, selected };
}

/** Evaluate each size once. Consumers retain only a page, capped IDs or category counts. */
function* exposedCatalogRows(
  candidates: readonly DropshipVendorCatalogCandidate[],
  adminRules: readonly DropshipCatalogExposureRule[],
  now: Date,
  overridesByVariantId: ReadonlyMap<number, DropshipVendorVariantOverrideRecord>,
  completePackageIds: ReadonlySet<number> | null,
): IterableIterator<DecidedCatalogRow> {
  for (const candidate of candidates) {
    const override = overridesByVariantId.get(candidate.productVariantId) ?? null;
    const complete = completePackageIds === null || completePackageIds.has(candidate.productVariantId);
    const decision = decideExposedRow(candidate, adminRules, now, override, complete);
    if (decision) yield { candidate, override, ...decision };
  }
}

/**
 * `not_selected` is every exposed row that is not selected for any reason,
 * a size turned off by the vendor's override included (TESTS2). `new` is the
 * exposed rows among the notice's new sizes (`newIds`) that are not selected:
 * a size picked since the notice was read is no longer new (§11.4).
 */
function matchesSelection(
  row: { candidate: { productVariantId: number }; selected: boolean },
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
