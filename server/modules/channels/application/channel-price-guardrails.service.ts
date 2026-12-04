import {
  channelPriceGuardrailsReportSchema,
  classifyMarginGuardrailStatus,
  saveGuardrailChannelPriceInputSchema,
  THIN_GROSS_MARGIN_BPS,
  type ChannelOwnershipMode,
  type ChannelPriceGuardrailsReport,
  type GuardrailAppliedRule,
  type GuardrailChannelSummary,
  type GuardrailProductRow,
  type GuardrailStatus,
  type GuardrailVariantRow,
  type VariantChannelPriceCell,
  type VariantTierGuardrailCell,
} from "@shared/channels/channel-price-guardrails";
import type { UnitEconomicsReport } from "@shared/inventory/unit-economics-report";
import { db } from "../../../db";
import { computeVariantPriceMargin, getUnitEconomicsReport } from "../../inventory/unit-economics.api";
import { ChannelPricingError } from "../domain/channel-pricing.domain";
import {
  applyPricingRule,
  ChannelPricingResolutionError,
  normalizeIntegerCents,
  parseDollarPriceToCents,
} from "./channel-pricing-resolver";
import {
  createChannelPricingService,
  type ChannelPricingService,
} from "./channel-pricing.service";
import {
  readChannelPricingGuardrailsSnapshot,
  readGuardrailChannelById,
  type ChannelPricingGuardrailsSnapshot,
  type RawGuardrailCatalogMetaRow,
  type RawGuardrailChannelRow,
  type RawGuardrailExplicitPriceRow,
  type RawGuardrailPricingRuleRow,
  type RawGuardrailShopifyVariantRow,
} from "../infrastructure/channel-price-guardrails.repository";

const STATUS_SEVERITY: Record<GuardrailStatus, number> = {
  below_cost: 6,
  resolution_error: 5,
  thin_margin: 4,
  missing_cost: 3,
  missing_price: 2,
  healthy: 1,
  excluded: 0,
};

function worseStatus(a: GuardrailStatus, b: GuardrailStatus): GuardrailStatus {
  return STATUS_SEVERITY[b] > STATUS_SEVERITY[a] ? b : a;
}

export function resolveChannelOwnership(channel: Pick<RawGuardrailChannelRow, "provider" | "type">): {
  ownershipMode: ChannelOwnershipMode;
  ownerLabel: string;
  editable: boolean;
} {
  if (channel.provider === "shopify") {
    return {
      ownershipMode: "external_pull",
      ownerLabel: "Shopify Admin",
      editable: false,
    };
  }
  return {
    ownershipMode: "echelon_owned",
    ownerLabel: "Echelon",
    editable: channel.type === "internal",
  };
}

function isEligibleMarketplaceChannel(channel: RawGuardrailChannelRow): boolean {
  if (channel.type !== "internal") return false;
  if (channel.provider === "shopify" || channel.provider === "manual" || channel.provider === "dropship") {
    return false;
  }
  return channel.status === "active" || channel.status === "pending_setup";
}

function normalizeAppliedRule(rule: RawGuardrailPricingRuleRow): GuardrailAppliedRule | null {
  if (
    rule.scope !== "channel" &&
    rule.scope !== "category" &&
    rule.scope !== "product" &&
    rule.scope !== "variant"
  ) {
    return null;
  }
  if (
    rule.ruleType !== "percentage" &&
    rule.ruleType !== "fixed" &&
    rule.ruleType !== "override"
  ) {
    return null;
  }
  return {
    id: rule.id,
    scope: rule.scope,
    scopeId: rule.scopeId,
    ruleType: rule.ruleType,
    value: rule.value,
  };
}

function buildRetailCacheLookup(rows: readonly RawGuardrailShopifyVariantRow[]) {
  const byExactId = new Map<string, RawGuardrailShopifyVariantRow>();
  const byNumericId = new Map<string, RawGuardrailShopifyVariantRow>();
  const byUpperSku = new Map<string, RawGuardrailShopifyVariantRow[]>();

  for (const row of rows) {
    if (row.id) {
      byExactId.set(row.id, row);
      const stripped = row.id.startsWith("gid://shopify/ProductVariant/")
        ? row.id.slice("gid://shopify/ProductVariant/".length)
        : row.id;
      if (stripped && !byNumericId.has(stripped)) {
        byNumericId.set(stripped, row);
      }
    }
    const skuKey = row.sku?.trim().toUpperCase();
    if (skuKey) {
      const bucket = byUpperSku.get(skuKey);
      if (bucket) bucket.push(row);
      else byUpperSku.set(skuKey, [row]);
    }
  }

  return function resolveBasePrice(meta: RawGuardrailCatalogMetaRow | undefined, fallbackCents: number | null): {
    basePriceCents: number | null;
    source: "retail_cache" | "catalog_variant" | "missing";
    error: { code: string; message: string } | null;
  } {
    const readShopify = (candidate: RawGuardrailShopifyVariantRow | undefined) => {
      if (!candidate || candidate.priceRaw === null || candidate.priceRaw === undefined || candidate.priceRaw === "") {
        return null;
      }
      const parsedCents = parseDollarPriceToCents(candidate.priceRaw);
      if (parsedCents === null) {
        return {
          basePriceCents: null,
          source: "missing" as const,
          error: {
            code: "RETAIL_PRICE_INVALID",
            message: "Shopify retail cache contains an invalid price.",
          },
        };
      }
      return {
        basePriceCents: parsedCents,
        source: "retail_cache" as const,
        error: null,
      };
    };

    if (meta?.shopifyVariantId) {
      const stripped = meta.shopifyVariantId.startsWith("gid://shopify/ProductVariant/")
        ? meta.shopifyVariantId.slice("gid://shopify/ProductVariant/".length)
        : meta.shopifyVariantId;
      const hit = byExactId.get(meta.shopifyVariantId) ?? byNumericId.get(stripped);
      const exact = readShopify(hit);
      if (exact !== null) return exact;
    }

    const skuKey = meta?.sku?.trim().toUpperCase();
    if (skuKey) {
      const matches = byUpperSku.get(skuKey) ?? [];
      if (matches.length > 1) {
        return {
          basePriceCents: null,
          source: "missing",
          error: {
            code: "RETAIL_PRICE_SOURCE_REQUIRED",
            message: "Multiple Shopify variants share this SKU; link the exact Shopify variant ID or set an explicit channel price.",
          },
        };
      }
      const single = readShopify(matches[0]);
      if (single !== null) return single;
    }

    const rawCatalog = meta?.catalogPriceCentsRaw;
    if (rawCatalog !== null && rawCatalog !== undefined && rawCatalog !== "") {
      const parsedCatalog = normalizeIntegerCents(rawCatalog);
      if (parsedCatalog === null) {
        return {
          basePriceCents: null,
          source: "missing",
          error: {
            code: "CATALOG_PRICE_INVALID",
            message: "Catalog price is not valid integer cents.",
          },
        };
      }
      return {
        basePriceCents: parsedCatalog,
        source: "catalog_variant",
        error: null,
      };
    }

    if (fallbackCents !== null) {
      return {
        basePriceCents: fallbackCents,
        source: "catalog_variant",
        error: null,
      };
    }

    return { basePriceCents: null, source: "missing", error: null };
  };
}

export function buildChannelPriceGuardrailsReport(input: {
  unitEconomics: UnitEconomicsReport;
  pricingSnapshot: ChannelPricingGuardrailsSnapshot;
}): ChannelPriceGuardrailsReport {
  const { unitEconomics, pricingSnapshot } = input;

  const eligibleChannels = pricingSnapshot.channels.filter(isEligibleMarketplaceChannel);
  const catalogMetaByVariantId = new Map<number, RawGuardrailCatalogMetaRow>();
  const catalogMetaByProductId = new Map<number, RawGuardrailCatalogMetaRow>();
  for (const m of pricingSnapshot.catalogMeta) {
    catalogMetaByVariantId.set(m.variantId, m);
    if (!catalogMetaByProductId.has(m.productId)) {
      catalogMetaByProductId.set(m.productId, m);
    }
  }

  const explicitByChannelVariant = new Map<string, RawGuardrailExplicitPriceRow[]>();
  for (const ep of pricingSnapshot.explicitPrices) {
    const key = `${ep.channelId}:${ep.variantId}`;
    const list = explicitByChannelVariant.get(key);
    if (list) list.push(ep);
    else explicitByChannelVariant.set(key, [ep]);
  }

  const rulesByChannelScope = new Map<string, RawGuardrailPricingRuleRow[]>();
  for (const r of pricingSnapshot.pricingRules) {
    const scopeKey = `${r.channelId}:${r.scope}:${r.scopeId ?? ""}`;
    const list = rulesByChannelScope.get(scopeKey);
    if (list) list.push(r);
    else rulesByChannelScope.set(scopeKey, [r]);
  }

  const resolveBasePrice = buildRetailCacheLookup(pricingSnapshot.shopifyVariants);

  const channelSummaries: GuardrailChannelSummary[] = eligibleChannels.map((ch) => {
    const ownership = resolveChannelOwnership(ch);
    const channelDefaultCandidates = rulesByChannelScope.get(`${ch.channelId}:channel:`) ?? [];
    const defaultRule =
      channelDefaultCandidates.length === 1
        ? normalizeAppliedRule(channelDefaultCandidates[0])
        : null;
    return {
      channelId: ch.channelId,
      name: ch.name,
      provider: ch.provider,
      status: ch.status,
      ownershipMode: ownership.ownershipMode,
      ownerLabel: ownership.ownerLabel,
      editable: ownership.editable,
      defaultRule,
    };
  });

  let totalVariants = 0;
  let belowCostVariants = 0;
  let shopifyBelowCostVariants = 0;
  let clubBelowCostVariants = 0;
  let marketplaceBelowCostVariants = 0;
  let thinMarginVariants = 0;
  let uncostedVariants = 0;
  let explicitChannelPinCount = 0;

  const productRows: GuardrailProductRow[] = unitEconomics.products.map((prod) => {
    const prodMeta = catalogMetaByProductId.get(prod.productId);
    const productType = prodMeta?.productType ?? null;
    const shopifyProductId = prodMeta?.shopifyProductId ?? null;

    let prodWorstStatus: GuardrailStatus = "healthy";
    let belowCostSurfaceCount = 0;
    let thinMarginSurfaceCount = 0;

    const variants: GuardrailVariantRow[] = prod.variants.map((v) => {
      totalVariants += 1;
      if (v.totalLandedCostMills === null) {
        uncostedVariants += 1;
      }

      const meta = catalogMetaByVariantId.get(v.variantId);
      let variantWorstStatus: GuardrailStatus = "healthy";

      const shopifyStatus = classifyMarginGuardrailStatus({
        priceCents: v.retail.priceCents,
        totalLandedCostMills: v.totalLandedCostMills,
        profitMills: v.retail.profitMills,
        marginBps: v.retail.marginBps,
        source: v.retail.source,
      });
      const shopifyRetail: VariantTierGuardrailCell = {
        ...v.retail,
        guardrailStatus: shopifyStatus,
      };
      variantWorstStatus = worseStatus(variantWorstStatus, shopifyStatus);
      const isShopifyBelowCost = shopifyStatus === "below_cost";
      if (isShopifyBelowCost) belowCostSurfaceCount += 1;
      else if (shopifyStatus === "thin_margin") thinMarginSurfaceCount += 1;

      let hasClubBelowCost = false;
      const clubTiers: Record<string, VariantTierGuardrailCell> = {};
      for (const plan of unitEconomics.plans) {
        const tierMargin = v.tierPrices[plan.planId];
        if (!tierMargin) continue;
        const status = classifyMarginGuardrailStatus({
          priceCents: tierMargin.priceCents,
          totalLandedCostMills: v.totalLandedCostMills,
          profitMills: tierMargin.profitMills,
          marginBps: tierMargin.marginBps,
          source: tierMargin.source,
        });
        clubTiers[plan.planId] = {
          ...tierMargin,
          guardrailStatus: status,
        };
        if (status !== "excluded") {
          variantWorstStatus = worseStatus(variantWorstStatus, status);
        }
        if (status === "below_cost") {
          hasClubBelowCost = true;
          belowCostSurfaceCount += 1;
        } else if (status === "thin_margin") {
          thinMarginSurfaceCount += 1;
        }
      }

      let hasMarketplaceBelowCost = false;
      const channelCells: Record<string, VariantChannelPriceCell> = {};

      for (const ch of channelSummaries) {
        const explicitRows = explicitByChannelVariant.get(`${ch.channelId}:${v.variantId}`) ?? [];
        if (explicitRows.length > 1) {
          const errCell: VariantChannelPriceCell = {
            channelId: ch.channelId,
            editable: ch.editable,
            priceCents: null,
            basePriceCents: null,
            profitMills: null,
            marginBps: null,
            perPiecePriceMills: null,
            source: "missing",
            appliedRule: null,
            expectedPrice: null,
            guardrailStatus: "resolution_error",
            resolutionError: {
              code: "CHANNEL_PRICE_AMBIGUOUS",
              message: "Multiple explicit channel prices exist for this variant.",
            },
          };
          channelCells[String(ch.channelId)] = errCell;
          variantWorstStatus = worseStatus(variantWorstStatus, "resolution_error");
          continue;
        }

        if (explicitRows.length === 1) {
          const explicit = explicitRows[0];
          const explicitCents = normalizeIntegerCents(explicit.priceRaw);
          if (explicitCents === null) {
            channelCells[String(ch.channelId)] = {
              channelId: ch.channelId,
              editable: ch.editable,
              priceCents: null,
              basePriceCents: null,
              profitMills: null,
              marginBps: null,
              perPiecePriceMills: null,
              source: "missing",
              appliedRule: null,
              expectedPrice: null,
              guardrailStatus: "resolution_error",
              resolutionError: {
                code: "CHANNEL_PRICE_INVALID",
                message: "Saved channel price is invalid.",
              },
            };
            variantWorstStatus = worseStatus(variantWorstStatus, "resolution_error");
            continue;
          }

          explicitChannelPinCount += 1;
          const margin = computeVariantPriceMargin({
            priceCents: explicitCents,
            totalLandedCostMills: v.totalLandedCostMills,
            unitsPerVariant: v.unitsPerVariant,
            discountBps: null,
            source: "retail",
          });
          const status = classifyMarginGuardrailStatus({
            priceCents: explicitCents,
            totalLandedCostMills: v.totalLandedCostMills,
            profitMills: margin.profitMills,
            marginBps: margin.marginBps,
          });
          if (status === "below_cost") {
            hasMarketplaceBelowCost = true;
            belowCostSurfaceCount += 1;
          } else if (status === "thin_margin") {
            thinMarginSurfaceCount += 1;
          }
          variantWorstStatus = worseStatus(variantWorstStatus, status);

          channelCells[String(ch.channelId)] = {
            channelId: ch.channelId,
            editable: ch.editable,
            priceCents: explicitCents,
            basePriceCents: explicitCents,
            profitMills: margin.profitMills,
            marginBps: margin.marginBps,
            perPiecePriceMills: margin.perPiecePriceMills,
            source: "channel_pricing",
            appliedRule: null,
            expectedPrice: {
              price: String(explicitCents),
              compareAtPrice: explicit.compareAtPriceRaw,
              currency: explicit.currency,
            },
            guardrailStatus: status,
            resolutionError: null,
          };
          continue;
        }

        // Otherwise resolve from retail base + channel rule hierarchy
        const base = resolveBasePrice(meta, v.retail.priceCents);
        if (base.error) {
          channelCells[String(ch.channelId)] = {
            channelId: ch.channelId,
            editable: ch.editable,
            priceCents: null,
            basePriceCents: null,
            profitMills: null,
            marginBps: null,
            perPiecePriceMills: null,
            source: "missing",
            appliedRule: null,
            expectedPrice: null,
            guardrailStatus: "resolution_error",
            resolutionError: base.error,
          };
          variantWorstStatus = worseStatus(variantWorstStatus, "resolution_error");
          continue;
        }

        if (base.basePriceCents === null) {
          channelCells[String(ch.channelId)] = {
            channelId: ch.channelId,
            editable: ch.editable,
            priceCents: null,
            basePriceCents: null,
            profitMills: null,
            marginBps: null,
            perPiecePriceMills: null,
            source: "missing",
            appliedRule: null,
            expectedPrice: null,
            guardrailStatus: "missing_price",
            resolutionError: null,
          };
          variantWorstStatus = worseStatus(variantWorstStatus, "missing_price");
          continue;
        }

        const ruleScopes: Array<RawGuardrailPricingRuleRow[]> = [
          rulesByChannelScope.get(`${ch.channelId}:variant:${v.variantId}`) ?? [],
          rulesByChannelScope.get(`${ch.channelId}:product:${prod.productId}`) ?? [],
          ...(productType
            ? [rulesByChannelScope.get(`${ch.channelId}:category:${productType}`) ?? []]
            : []),
          rulesByChannelScope.get(`${ch.channelId}:channel:`) ?? [],
        ];

        const matchedScope = ruleScopes.find((rows) => rows.length > 0) ?? [];
        if (matchedScope.length > 1) {
          channelCells[String(ch.channelId)] = {
            channelId: ch.channelId,
            editable: ch.editable,
            priceCents: null,
            basePriceCents: base.basePriceCents,
            profitMills: null,
            marginBps: null,
            perPiecePriceMills: null,
            source: base.source,
            appliedRule: null,
            expectedPrice: null,
            guardrailStatus: "resolution_error",
            resolutionError: {
              code: "CHANNEL_PRICING_RULE_AMBIGUOUS",
              message: "Multiple pricing rules exist at the same scope for this channel.",
            },
          };
          variantWorstStatus = worseStatus(variantWorstStatus, "resolution_error");
          continue;
        }

        let effectivePriceCents = base.basePriceCents;
        let appliedRule: GuardrailAppliedRule | null = null;
        if (matchedScope.length === 1) {
          const rawRule = matchedScope[0];
          const normalized = normalizeAppliedRule(rawRule);
          if (!normalized) {
            channelCells[String(ch.channelId)] = {
              channelId: ch.channelId,
              editable: ch.editable,
              priceCents: null,
              basePriceCents: base.basePriceCents,
              profitMills: null,
              marginBps: null,
              perPiecePriceMills: null,
              source: base.source,
              appliedRule: null,
              expectedPrice: null,
              guardrailStatus: "resolution_error",
              resolutionError: {
                code: "CHANNEL_PRICING_RULE_INVALID",
                message: "Saved pricing rule type or scope is invalid.",
              },
            };
            variantWorstStatus = worseStatus(variantWorstStatus, "resolution_error");
            continue;
          }
          try {
            effectivePriceCents = applyPricingRule(
              base.basePriceCents,
              normalized.ruleType,
              normalized.value,
            );
            appliedRule = normalized;
          } catch (err) {
            const code =
              err instanceof ChannelPricingResolutionError
                ? err.code
                : "CHANNEL_PRICING_RULE_INVALID";
            const message =
              err instanceof ChannelPricingResolutionError
                ? err.message
                : "Pricing rule evaluation failed.";
            channelCells[String(ch.channelId)] = {
              channelId: ch.channelId,
              editable: ch.editable,
              priceCents: null,
              basePriceCents: base.basePriceCents,
              profitMills: null,
              marginBps: null,
              perPiecePriceMills: null,
              source: base.source,
              appliedRule: null,
              expectedPrice: null,
              guardrailStatus: "resolution_error",
              resolutionError: { code, message },
            };
            variantWorstStatus = worseStatus(variantWorstStatus, "resolution_error");
            continue;
          }
        }

        const margin = computeVariantPriceMargin({
          priceCents: effectivePriceCents,
          totalLandedCostMills: v.totalLandedCostMills,
          unitsPerVariant: v.unitsPerVariant,
          discountBps: null,
          source: "retail",
        });
        const status = classifyMarginGuardrailStatus({
          priceCents: effectivePriceCents,
          totalLandedCostMills: v.totalLandedCostMills,
          profitMills: margin.profitMills,
          marginBps: margin.marginBps,
        });
        if (status === "below_cost") {
          hasMarketplaceBelowCost = true;
          belowCostSurfaceCount += 1;
        } else if (status === "thin_margin") {
          thinMarginSurfaceCount += 1;
        }
        variantWorstStatus = worseStatus(variantWorstStatus, status);

        channelCells[String(ch.channelId)] = {
          channelId: ch.channelId,
          editable: ch.editable,
          priceCents: effectivePriceCents,
          basePriceCents: base.basePriceCents,
          profitMills: margin.profitMills,
          marginBps: margin.marginBps,
          perPiecePriceMills: margin.perPiecePriceMills,
          source: base.source,
          appliedRule,
          expectedPrice: null,
          guardrailStatus: status,
          resolutionError: null,
        };
      }

      if (isShopifyBelowCost) shopifyBelowCostVariants += 1;
      if (hasClubBelowCost) clubBelowCostVariants += 1;
      if (hasMarketplaceBelowCost) marketplaceBelowCostVariants += 1;
      if (variantWorstStatus === "below_cost") belowCostVariants += 1;
      else if (variantWorstStatus === "thin_margin") thinMarginVariants += 1;

      prodWorstStatus = worseStatus(prodWorstStatus, variantWorstStatus);

      return {
        variantId: v.variantId,
        sku: v.sku,
        name: v.name,
        uomType: v.uomType,
        uomBucket: v.uomBucket,
        hierarchyLevel: v.hierarchyLevel,
        unitsPerVariant: v.unitsPerVariant,
        onHandVariantUnits: v.onHandVariantUnits,
        shopifyVariantId: meta?.shopifyVariantId ?? null,
        quoteCostMills: v.quoteCostMills,
        landedAddCostMills: v.landedAddCostMills,
        totalLandedCostMills: v.totalLandedCostMills,
        shopifyRetail,
        clubTiers,
        channels: channelCells,
        worstGuardrailStatus: variantWorstStatus,
      };
    });

    return {
      productId: prod.productId,
      baseSku: prod.baseSku,
      productName: prod.productName,
      category: prod.category,
      productType,
      shopifyProductId,
      costSourceKind: prod.costSourceKind ?? "unrecorded",
      latestPoNumber: prod.latestPoNumber ?? null,
      hasLandedPending: prod.hasLandedPending,
      onHandBasePieces: prod.onHandBasePieces,
      basePieceTotalMills: prod.basePieceTotalMills,
      worstGuardrailStatus: prodWorstStatus,
      belowCostSurfaceCount,
      thinMarginSurfaceCount,
      variants,
    };
  });

  // Sort products so below-cost and thin-margin items bubble up first, then inventory volume
  productRows.sort(
    (a, b) =>
      STATUS_SEVERITY[b.worstGuardrailStatus] - STATUS_SEVERITY[a.worstGuardrailStatus] ||
      b.belowCostSurfaceCount - a.belowCostSurfaceCount ||
      b.onHandBasePieces - a.onHandBasePieces ||
      a.productName.localeCompare(b.productName),
  );

  return channelPriceGuardrailsReportSchema.parse({
    channels: channelSummaries,
    plans: unitEconomics.plans,
    summary: {
      thinMarginThresholdBps: THIN_GROSS_MARGIN_BPS,
      totalProducts: productRows.length,
      totalVariants,
      belowCostVariants,
      shopifyBelowCostVariants,
      clubBelowCostVariants,
      marketplaceBelowCostVariants,
      thinMarginVariants,
      uncostedVariants,
      explicitChannelPinCount,
    },
    products: productRows,
  });
}

export interface ChannelPriceGuardrailsDeps {
  database?: any;
  pricingService?: ChannelPricingService;
  loadUnitEconomics?: (database: any) => Promise<UnitEconomicsReport>;
  loadChannelSnapshot?: (database: any) => Promise<ChannelPricingGuardrailsSnapshot>;
  loadChannelById?: (channelId: number, database: any) => Promise<RawGuardrailChannelRow | null>;
}

export class ChannelPriceGuardrailsService {
  private readonly database: any;
  private readonly pricingService: ChannelPricingService;
  private readonly loadUnitEconomics: (database: any) => Promise<UnitEconomicsReport>;
  private readonly loadChannelSnapshot: (database: any) => Promise<ChannelPricingGuardrailsSnapshot>;
  private readonly loadChannelById: (channelId: number, database: any) => Promise<RawGuardrailChannelRow | null>;

  constructor(deps: ChannelPriceGuardrailsDeps = {}) {
    this.database = deps.database ?? db;
    this.pricingService = deps.pricingService ?? createChannelPricingService(this.database);
    this.loadUnitEconomics = deps.loadUnitEconomics ?? getUnitEconomicsReport;
    this.loadChannelSnapshot = deps.loadChannelSnapshot ?? readChannelPricingGuardrailsSnapshot;
    this.loadChannelById = deps.loadChannelById ?? readGuardrailChannelById;
  }

  async getReport(): Promise<ChannelPriceGuardrailsReport> {
    const [unitEconomics, pricingSnapshot] = await Promise.all([
      this.loadUnitEconomics(this.database),
      this.loadChannelSnapshot(this.database),
    ]);
    return buildChannelPriceGuardrailsReport({ unitEconomics, pricingSnapshot });
  }

  private async assertEditableChannel(channelId: number): Promise<RawGuardrailChannelRow> {
    const channel = await this.loadChannelById(channelId, this.database);
    if (!channel) {
      throw new ChannelPricingError(
        "CHANNEL_PRICING_TARGET_MISSING",
        "The selected sales channel was not found.",
        404,
        { channelId },
      );
    }
    const ownership = resolveChannelOwnership(channel);
    if (!ownership.editable) {
      throw new ChannelPricingError(
        "CHANNEL_PRICE_EXTERNAL_OWNER",
        channel.provider === "shopify"
          ? "Shopify retail prices are currently owned by Shopify Admin (external pull mode) and are read-only in Echelon."
          : "This channel's prices are externally managed and read-only on this surface.",
        409,
        { channelId, provider: channel.provider, ownershipMode: ownership.ownershipMode },
      );
    }
    return channel;
  }

  async saveVariantChannelPrice(
    channelId: number,
    variantId: number,
    rawInput: unknown,
    actor: string,
    now: Date = new Date(),
  ) {
    const command = saveGuardrailChannelPriceInputSchema.parse(rawInput);
    await this.assertEditableChannel(channelId);

    const unitEconomics = await this.loadUnitEconomics(this.database);
    let landedCostMills: number | null = null;
    for (const prod of unitEconomics.products) {
      const found = prod.variants.find((v) => v.variantId === variantId);
      if (found) {
        landedCostMills = found.totalLandedCostMills;
        break;
      }
    }

    if (
      landedCostMills !== null &&
      landedCostMills > 0 &&
      BigInt(command.priceCents) * BigInt(100) < BigInt(landedCostMills)
    ) {
      const reason = command.belowCostReason?.trim() ?? "";
      if (command.allowBelowLandedCost !== true || reason.length === 0) {
        throw new ChannelPricingError(
          "CHANNEL_PRICE_BELOW_LANDED_COST",
          "This selling price is below warehouse landed cost. Confirm the below-cost override with a reason before saving.",
          409,
          {
            channelId,
            variantId,
            priceCents: command.priceCents,
            landedCostMills,
          },
        );
      }
    }

    return this.pricingService.savePrice(
      channelId,
      variantId,
      {
        price: command.priceCents,
        compareAtPrice: command.compareAtPriceCents,
        currency: command.currency,
      },
      actor,
      now,
      command.expected,
    );
  }

  async clearVariantChannelPrice(
    channelId: number,
    variantId: number,
    actor: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    await this.assertEditableChannel(channelId);
    return this.pricingService.deletePrice(channelId, variantId, actor, now);
  }

  async listChannelRules(channelId: number) {
    const channel = await this.loadChannelById(channelId, this.database);
    if (!channel) {
      throw new ChannelPricingError(
        "CHANNEL_PRICING_TARGET_MISSING",
        "The selected sales channel was not found.",
        404,
        { channelId },
      );
    }
    return this.pricingService.listRules(channelId);
  }

  async saveChannelRule(channelId: number, input: unknown, actor: string, now: Date = new Date()) {
    await this.assertEditableChannel(channelId);
    return this.pricingService.saveRule(channelId, input, actor, now);
  }

  async deleteChannelRule(
    channelId: number,
    ruleId: number,
    actor: string,
    expected?: unknown,
    now: Date = new Date(),
  ) {
    await this.assertEditableChannel(channelId);
    return this.pricingService.deleteRule(channelId, ruleId, actor, now, expected);
  }
}

export function createChannelPriceGuardrailsService(
  deps?: ChannelPriceGuardrailsDeps,
): ChannelPriceGuardrailsService {
  return new ChannelPriceGuardrailsService(deps);
}
