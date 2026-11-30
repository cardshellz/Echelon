import type {
  ProductCostSourceKind,
  UnitEconomicsPlan,
  UnitEconomicsProductRow,
  UnitEconomicsVariantRow,
  VariantPriceMargin,
} from "@shared/inventory/unit-economics-report";
import { formatDashboardMills } from "@/lib/cost-dashboard-money";

const MILLS_PER_DOLLAR_BIG = BigInt(10_000);

export function formatExactPieceMills(mills: number | null | undefined, signed = false): string {
  if (mills === null || mills === undefined || !Number.isSafeInteger(mills)) {
    return "—";
  }
  const raw = BigInt(mills);
  const neg = raw < BigInt(0);
  const abs = neg ? -raw : raw;
  const whole = (abs / MILLS_PER_DOLLAR_BIG).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = (abs % MILLS_PER_DOLLAR_BIG).toString().padStart(4, "0");
  const prefix = neg ? "-" : signed && raw > BigInt(0) ? "+" : "";
  return `${prefix}$${whole}.${frac}`;
}

export function formatSignedProfitMills(mills: number | null | undefined, pieceMode = false): string {
  if (mills === null || mills === undefined || !Number.isSafeInteger(mills)) {
    return "—";
  }
  if (pieceMode) {
    return formatExactPieceMills(mills, true);
  }
  const formatted = formatDashboardMills(mills);
  if (mills > 0 && !formatted.startsWith("+") && !formatted.startsWith("-")) {
    return `+${formatted}`;
  }
  return formatted;
}

export function formatBpsPercent(bps: number | null | undefined): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) {
    return "—";
  }
  const sign = bps < 0 ? "-" : "";
  const absBps = Math.abs(Math.trunc(bps));
  const whole = Math.floor(absBps / 100);
  const tenth = Math.round((absBps % 100) / 10);
  if (tenth === 10) {
    return `${sign}${whole + 1}.0%`;
  }
  return `${sign}${whole}.${tenth}%`;
}

export function marginBadgeClass(bps: number | null | undefined, floorBps: number): string {
  if (bps === null || bps === undefined) {
    return "bg-muted text-muted-foreground border-border";
  }
  if (bps < 0) {
    return "bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800";
  }
  if (bps < floorBps) {
    return "bg-amber-100 text-amber-900 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800";
  }
  if (bps < floorBps + 1500) {
    return "bg-sky-50 text-sky-800 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800";
  }
  return "bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800";
}

export function resolveCostSourceKind(product: UnitEconomicsProductRow): ProductCostSourceKind {
  if (product.costSourceKind) return product.costSourceKind;
  if (product.basePieceTotalMills === null || product.basePieceTotalMills <= 0) {
    return "unrecorded";
  }
  const hasPoLot = product.lots.some((l) => l.purchaseOrderId !== null);
  if (product.costBasisSource === "active_fifo_lots" && hasPoLot) {
    return (product.basePieceLandedAddMills ?? 0) > 0 ? "po_landed" : "po_quote";
  }
  return "legacy_manual";
}

export function pickPackAndCaseVariants(product: UnitEconomicsProductRow): {
  primaryVariant: UnitEconomicsVariantRow | null;
  packVariant: UnitEconomicsVariantRow | null;
  caseVariant: UnitEconomicsVariantRow | null;
} {
  if (product.variants.length === 0) {
    return { primaryVariant: null, packVariant: null, caseVariant: null };
  }
  const sorted = [...product.variants].sort((a, b) => a.unitsPerVariant - b.unitsPerVariant);
  const nonPiece = sorted.filter((v) => v.unitsPerVariant > 1);

  const explicitCases = sorted.filter((v) => v.uomBucket === "case" && v.unitsPerVariant > 1);

  const packVariant =
    sorted.find((v) => v.uomBucket === "pack" && v.unitsPerVariant > 1) ??
    sorted.find((v) => v.uomBucket === "box" && v.unitsPerVariant > 1) ??
    nonPiece.find((v) => v.uomBucket !== "case") ??
    null;

  const candidateCase =
    explicitCases.length > 0
      ? explicitCases[explicitCases.length - 1]
      : nonPiece.length > 1
        ? nonPiece[nonPiece.length - 1]
        : null;

  const caseVariant =
    candidateCase && candidateCase.variantId !== packVariant?.variantId ? candidateCase : null;

  const primaryVariant = packVariant ?? caseVariant ?? sorted[0];

  return { primaryVariant, packVariant, caseVariant };
}

export interface MemberTierRangeSummary {
  hasAnyPrice: boolean;
  minPriceCents: number | null;
  maxPriceCents: number | null;
  minMarginBps: number | null;
  maxMarginBps: number | null;
  minTierLabel: string | null;
}

export function summarizeMemberTierRange(
  variant: UnitEconomicsVariantRow | null,
  plans: readonly UnitEconomicsPlan[],
): MemberTierRangeSummary {
  if (!variant || plans.length === 0) {
    return {
      hasAnyPrice: false,
      minPriceCents: null,
      maxPriceCents: null,
      minMarginBps: null,
      maxMarginBps: null,
      minTierLabel: null,
    };
  }

  let minPriceCents: number | null = null;
  let maxPriceCents: number | null = null;
  let minMarginBps: number | null = null;
  let maxMarginBps: number | null = null;
  let minTierLabel: string | null = null;

  for (const plan of plans) {
    const cell = variant.tierPrices[plan.planId];
    if (!cell || cell.priceCents === null) continue;

    if (minPriceCents === null || cell.priceCents < minPriceCents) {
      minPriceCents = cell.priceCents;
      minTierLabel = plan.name;
    }
    if (maxPriceCents === null || cell.priceCents > maxPriceCents) {
      maxPriceCents = cell.priceCents;
    }
    if (cell.marginBps !== null) {
      if (minMarginBps === null || cell.marginBps < minMarginBps) {
        minMarginBps = cell.marginBps;
        minTierLabel = plan.name;
      }
      if (maxMarginBps === null || cell.marginBps > maxMarginBps) {
        maxMarginBps = cell.marginBps;
      }
    }
  }

  return {
    hasAnyPrice: minPriceCents !== null,
    minPriceCents,
    maxPriceCents,
    minMarginBps,
    maxMarginBps,
    minTierLabel,
  };
}

export interface DeduplicatedTierRow {
  key: string;
  label: string;
  subtitle: string | null;
  isRetail: boolean;
  cell: VariantPriceMargin;
  mergedCount: number;
}

/**
 * Collapses duplicate membership plan rows (e.g. Monthly vs Annual .hobby/.club)
 * when they produce the exact same price & override source on the chosen UOM,
 * while keeping distinct overrides separate with their internal plan name subtitle.
 */
export function buildDeduplicatedTierRows(
  retail: VariantPriceMargin,
  tierPrices: Record<string, VariantPriceMargin>,
  plans: readonly UnitEconomicsPlan[],
): DeduplicatedTierRow[] {
  const rows: DeduplicatedTierRow[] = [
    {
      key: "retail",
      label: "Retail",
      subtitle: "Non-member",
      isRetail: true,
      cell: retail,
      mergedCount: 1,
    },
  ];

  // Count how many distinct price outcomes exist per display name so we only show
  // internalName subtitles when a tier name (like ".hobby") actually has multiple prices.
  const distinctPricesByDisplayName = new Map<string, Set<string>>();
  for (const plan of plans) {
    const cell = tierPrices[plan.planId];
    const sig = `${cell?.priceCents ?? "null"}:${cell?.perPiecePriceMills ?? "null"}`;
    const set = distinctPricesByDisplayName.get(plan.name) ?? new Set<string>();
    set.add(sig);
    distinctPricesByDisplayName.set(plan.name, set);
  }

  const seenByDisplayAndPrice = new Map<string, DeduplicatedTierRow>();

  for (const plan of plans) {
    const cell = tierPrices[plan.planId];
    if (!cell) continue;
    const dedupKey = `${plan.name.toLowerCase()}::${cell.priceCents ?? "null"}::${cell.perPiecePriceMills ?? "null"}::${cell.source}`;
    const existing = seenByDisplayAndPrice.get(dedupKey);
    if (existing) {
      existing.mergedCount += 1;
      continue;
    }

    const hasMultiplePricesForName = (distinctPricesByDisplayName.get(plan.name)?.size ?? 0) > 1;
    let subtitle: string | null = null;
    if (hasMultiplePricesForName && plan.internalName) {
      subtitle = plan.internalName;
    } else if (cell.source === "variant_fixed_price") {
      subtitle = "Fixed SKU price";
    } else if (cell.source === "variant_percent") {
      subtitle = `Custom -${formatBpsPercent(cell.discountBps)}`;
    } else if (cell.source === "excluded") {
      subtitle = "Excluded from discount";
    } else if (plan.defaultDiscountBps > 0) {
      subtitle = `-${formatBpsPercent(plan.defaultDiscountBps)} standard`;
    }

    const row: DeduplicatedTierRow = {
      key: plan.planId,
      label: plan.name,
      subtitle,
      isRetail: false,
      cell,
      mergedCount: 1,
    };
    seenByDisplayAndPrice.set(dedupKey, row);
    rows.push(row);
  }

  return rows;
}
