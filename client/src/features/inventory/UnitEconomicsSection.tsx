import React, { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import {
  AlertTriangle,
  ArrowUpRight,
  Boxes,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileSpreadsheet,
  Layers,
  Package,
  RefreshCw,
  Search,
  ShieldAlert,
  Ship,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import {
  parseUnitEconomicsReport,
  type UnitEconomicsPlan,
  type UnitEconomicsProductRow,
  type UnitEconomicsReport,
  type UnitEconomicsVariantRow,
  type VariantPriceMargin,
} from "@shared/inventory/unit-economics-report";
import { costReportErrorMessage, readCostReport } from "@/lib/cost-report-read";
import { formatDashboardCents, formatDashboardMills } from "@/lib/cost-dashboard-money";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export type UomLens = "pack" | "case" | "piece";
type CellDensity = "detailed" | "compact";
type DetailSubTab = "matrix" | "lots" | "sales30d";

const MILLS_PER_DOLLAR_BIG = BigInt(10_000);

/** Exact 4-decimal formatter for normalized base-piece ($0.0001) views using integer BigInt math. */
function formatExactPieceMills(mills: number | null | undefined, signed = false): string {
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

function formatSignedProfitMills(mills: number | null | undefined, pieceMode = false): string {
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

function formatBpsPercent(bps: number | null | undefined): string {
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

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  } catch {
    return iso;
  }
}

function marginBadgeClass(bps: number | null | undefined, floorBps: number): string {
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

function pickPrimaryPackVariant(product: UnitEconomicsProductRow): UnitEconomicsVariantRow | null {
  if (product.variants.length === 0) return null;
  return (
    product.variants.find((v) => v.uomBucket === "pack") ??
    product.variants.find((v) => v.uomBucket === "box") ??
    product.variants.find((v) => v.unitsPerVariant > 1) ??
    product.variants[0]
  );
}

function pickMasterCaseVariant(product: UnitEconomicsProductRow): UnitEconomicsVariantRow | null {
  if (product.variants.length === 0) return null;
  const cases = product.variants.filter((v) => v.uomBucket === "case");
  if (cases.length > 0) {
    return cases[cases.length - 1];
  }
  return product.variants[product.variants.length - 1];
}

interface ResolvedLensDisplay {
  mode: "variant" | "normalized_piece";
  label: string;
  sku: string;
  unitsPerVariant: number;
  variant: UnitEconomicsVariantRow | null;
  quoteCostMills: number | null;
  landedAddCostMills: number | null;
  totalLandedCostMills: number | null;
  retail: VariantPriceMargin;
  tierPrices: Record<string, VariantPriceMargin>;
}

const MISSING_PRICE_MARGIN: VariantPriceMargin = {
  priceCents: null,
  profitMills: null,
  marginBps: null,
  perPiecePriceMills: null,
  discountBps: null,
  source: "missing",
};

function synthesizePieceMargin(
  sourceMargin: VariantPriceMargin | undefined,
  basePieceTotalMills: number | null,
): VariantPriceMargin {
  if (!sourceMargin || sourceMargin.perPiecePriceMills === null) {
    return MISSING_PRICE_MARGIN;
  }
  const profitMills =
    basePieceTotalMills !== null
      ? sourceMargin.perPiecePriceMills - basePieceTotalMills
      : null;
  return {
    priceCents: sourceMargin.priceCents,
    profitMills,
    marginBps: sourceMargin.marginBps,
    perPiecePriceMills: sourceMargin.perPiecePriceMills,
    discountBps: sourceMargin.discountBps,
    source: sourceMargin.source,
  };
}

function resolveProductLens(
  product: UnitEconomicsProductRow,
  lens: UomLens,
  plans: readonly UnitEconomicsPlan[],
): ResolvedLensDisplay {
  if (lens === "piece") {
    const explicitPiece = product.variants.find((v) => v.unitsPerVariant === 1);
    if (explicitPiece) {
      return {
        mode: "variant",
        label: explicitPiece.name || "1 Base Piece",
        sku: explicitPiece.sku,
        unitsPerVariant: 1,
        variant: explicitPiece,
        quoteCostMills: explicitPiece.quoteCostMills,
        landedAddCostMills: explicitPiece.landedAddCostMills,
        totalLandedCostMills: explicitPiece.totalLandedCostMills,
        retail: explicitPiece.retail,
        tierPrices: explicitPiece.tierPrices,
      };
    }

    const refPack = pickPrimaryPackVariant(product);
    const tierPrices: Record<string, VariantPriceMargin> = {};
    for (const plan of plans) {
      tierPrices[plan.planId] = synthesizePieceMargin(
        refPack?.tierPrices[plan.planId],
        product.basePieceTotalMills,
      );
    }

    return {
      mode: "normalized_piece",
      label: refPack
        ? `1 Base Piece (from ×${refPack.unitsPerVariant.toLocaleString()})`
        : "1 Base Piece",
      sku: refPack?.sku ?? product.baseSku,
      unitsPerVariant: 1,
      variant: refPack,
      quoteCostMills: product.basePieceQuoteMills,
      landedAddCostMills: product.basePieceLandedAddMills,
      totalLandedCostMills: product.basePieceTotalMills,
      retail: synthesizePieceMargin(refPack?.retail, product.basePieceTotalMills),
      tierPrices,
    };
  }

  const chosen =
    lens === "case" ? pickMasterCaseVariant(product) : pickPrimaryPackVariant(product);

  if (!chosen) {
    return {
      mode: "variant",
      label: "No active UOM",
      sku: product.baseSku,
      unitsPerVariant: 1,
      variant: null,
      quoteCostMills: product.basePieceQuoteMills,
      landedAddCostMills: product.basePieceLandedAddMills,
      totalLandedCostMills: product.basePieceTotalMills,
      retail: MISSING_PRICE_MARGIN,
      tierPrices: {},
    };
  }

  return {
    mode: "variant",
    label: `${chosen.name} (×${chosen.unitsPerVariant.toLocaleString()})`,
    sku: chosen.sku,
    unitsPerVariant: chosen.unitsPerVariant,
    variant: chosen,
    quoteCostMills: chosen.quoteCostMills,
    landedAddCostMills: chosen.landedAddCostMills,
    totalLandedCostMills: chosen.totalLandedCostMills,
    retail: chosen.retail,
    tierPrices: chosen.tierPrices,
  };
}

function hasAnyTierBelowFloor(
  product: UnitEconomicsProductRow,
  plans: readonly UnitEconomicsPlan[],
  floorBps: number,
): { hasAlert: boolean; worstMarginBps: number | null; worstLabel: string | null } {
  let worstMarginBps: number | null = null;
  let worstLabel: string | null = null;

  for (const v of product.variants) {
    if (v.retail.marginBps !== null) {
      if (worstMarginBps === null || v.retail.marginBps < worstMarginBps) {
        worstMarginBps = v.retail.marginBps;
        worstLabel = `${v.sku} · Retail`;
      }
    }
    for (const plan of plans) {
      const m = v.tierPrices[plan.planId]?.marginBps ?? null;
      if (m !== null && (worstMarginBps === null || m < worstMarginBps)) {
        worstMarginBps = m;
        worstLabel = `${v.sku} · ${plan.name}`;
      }
    }
  }

  return {
    hasAlert: worstMarginBps !== null && worstMarginBps < floorBps,
    worstMarginBps,
    worstLabel,
  };
}

function PriceMarginCell({
  cell,
  pieceMode,
  density,
  floorBps,
}: {
  cell: VariantPriceMargin | undefined;
  pieceMode: boolean;
  density: CellDensity;
  floorBps: number;
}) {
  if (!cell || (cell.priceCents === null && cell.perPiecePriceMills === null)) {
    return <span className="text-xs text-muted-foreground">No price</span>;
  }

  const priceDisplay = pieceMode
    ? formatExactPieceMills(cell.perPiecePriceMills)
    : formatDashboardCents(cell.priceCents);

  const isLow = cell.marginBps !== null && cell.marginBps < floorBps;

  return (
    <div className="inline-flex flex-col items-end gap-0.5 leading-tight">
      <div className="flex items-center gap-1.5">
        <span className="font-mono text-xs sm:text-[13px] font-semibold text-foreground">
          {priceDisplay}
        </span>
        <span
          className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold ${marginBadgeClass(
            cell.marginBps,
            floorBps,
          )}`}
        >
          {formatBpsPercent(cell.marginBps)}
        </span>
      </div>
      {density === "detailed" && (
        <div className="flex items-center gap-1 text-[11px] font-mono text-muted-foreground">
          {cell.profitMills !== null ? (
            <span className={isLow ? "text-amber-700 dark:text-amber-400 font-medium" : ""}>
              {formatSignedProfitMills(cell.profitMills, pieceMode)} net
            </span>
          ) : (
            <span>Cost unrecorded</span>
          )}
          {cell.source === "variant_fixed_price" && (
            <span className="rounded bg-violet-100 dark:bg-violet-950/60 px-1 text-[9px] font-sans font-semibold text-violet-700 dark:text-violet-300">
              FIXED
            </span>
          )}
          {cell.source === "variant_percent" && (
            <span className="rounded bg-indigo-100 dark:bg-indigo-950/60 px-1 text-[9px] font-sans font-semibold text-indigo-700 dark:text-indigo-300">
              CUSTOM %
            </span>
          )}
          {cell.source === "excluded" && (
            <span className="rounded bg-slate-100 dark:bg-slate-800 px-1 text-[9px] font-sans font-semibold text-slate-600 dark:text-slate-300">
              EXCL
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export interface UnitEconomicsSectionProps {
  focusedProductId?: number | null;
  onClearFocus?: () => void;
  onJumpToExplorer?: (skuOrProduct: string) => void;
}

export function UnitEconomicsSection({
  focusedProductId,
  onClearFocus,
  onJumpToExplorer,
}: UnitEconomicsSectionProps) {
  const [uomLens, setUomLens] = useState<UomLens>("pack");
  const [floorPct, setFloorPct] = useState<string>("25");
  const [density, setDensity] = useState<CellDensity>("detailed");
  const [search, setSearch] = useState("");
  const [onlyAlerts, setOnlyAlerts] = useState(false);
  const [onlyPending, setOnlyPending] = useState(false);
  const [hideUncosted, setHideUncosted] = useState(false);
  const [expandedProducts, setExpandedProducts] = useState<Set<number>>(new Set());
  const [subTabsByProduct, setSubTabsByProduct] = useState<Record<number, DetailSubTab>>({});

  const floorBps = Number(floorPct) * 100;

  const { data, isLoading, isError, error, isFetching, refetch } = useQuery<UnitEconomicsReport>({
    queryKey: ["/api/cogs/unit-margins"],
    queryFn: ({ signal }) =>
      readCostReport("/api/cogs/unit-margins", parseUnitEconomicsReport, signal),
    meta: { handlesLoadError: true },
  });

  useEffect(() => {
    if (focusedProductId != null) {
      setExpandedProducts((prev) => {
        const next = new Set(prev);
        next.add(focusedProductId);
        return next;
      });
    }
  }, [focusedProductId]);

  const plans = data?.plans ?? [];
  const products = data?.products ?? [];

  // Compute Catalog Margin Spread & Low-Margin Alert counts across all costed products
  const analytics = useMemo(() => {
    if (!data) {
      return {
        retailAvgBps: null as number | null,
        planAvgBps: {} as Record<string, number | null>,
        alertProductIds: new Set<number>(),
        worstByProduct: new Map<number, { worstMarginBps: number | null; worstLabel: string | null }>(),
      };
    }

    let retailSum = 0;
    let retailCount = 0;
    const planSums: Record<string, { sum: number; count: number }> = {};
    for (const p of data.plans) {
      planSums[p.planId] = { sum: 0, count: 0 };
    }

    const alertProductIds = new Set<number>();
    const worstByProduct = new Map<
      number,
      { worstMarginBps: number | null; worstLabel: string | null }
    >();

    for (const prod of data.products) {
      const floorCheck = hasAnyTierBelowFloor(prod, data.plans, floorBps);
      worstByProduct.set(prod.productId, {
        worstMarginBps: floorCheck.worstMarginBps,
        worstLabel: floorCheck.worstLabel,
      });
      if (floorCheck.hasAlert) {
        alertProductIds.add(prod.productId);
      }

      const lensView = resolveProductLens(prod, uomLens, data.plans);
      if (lensView.retail.marginBps !== null) {
        retailSum += lensView.retail.marginBps;
        retailCount += 1;
      }
      for (const plan of data.plans) {
        const m = lensView.tierPrices[plan.planId]?.marginBps ?? null;
        if (m !== null) {
          planSums[plan.planId].sum += m;
          planSums[plan.planId].count += 1;
        }
      }
    }

    const planAvgBps: Record<string, number | null> = {};
    for (const plan of data.plans) {
      const bucket = planSums[plan.planId];
      planAvgBps[plan.planId] = bucket.count > 0 ? Math.round(bucket.sum / bucket.count) : null;
    }

    return {
      retailAvgBps: retailCount > 0 ? Math.round(retailSum / retailCount) : null,
      planAvgBps,
      alertProductIds,
      worstByProduct,
    };
  }, [data, floorBps, uomLens]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      if (focusedProductId != null && p.productId === focusedProductId && !q && !onlyAlerts && !onlyPending) {
        return true;
      }
      if (onlyAlerts && !analytics.alertProductIds.has(p.productId)) return false;
      if (onlyPending && !p.hasLandedPending) return false;
      if (hideUncosted && p.costBasisSource === "unrecorded") return false;
      if (!q) return true;

      if (
        p.productName.toLowerCase().includes(q) ||
        p.baseSku.toLowerCase().includes(q) ||
        (p.category ?? "").toLowerCase().includes(q)
      ) {
        return true;
      }
      if (p.variants.some((v) => v.sku.toLowerCase().includes(q) || v.name.toLowerCase().includes(q))) {
        return true;
      }
      if (
        p.lots.some(
          (l) =>
            l.lotNumber.toLowerCase().includes(q) ||
            (l.poNumber ?? "").toLowerCase().includes(q) ||
            (l.shipmentNumber ?? "").toLowerCase().includes(q),
        )
      ) {
        return true;
      }
      return false;
    });
  }, [products, search, onlyAlerts, onlyPending, hideUncosted, analytics.alertProductIds, focusedProductId]);

  const toggleProduct = (productId: number) => {
    setExpandedProducts((prev) => {
      const next = new Set(prev);
      if (next.has(productId)) next.delete(productId);
      else next.add(productId);
      return next;
    });
  };

  const getSubTab = (productId: number): DetailSubTab =>
    subTabsByProduct[productId] ?? "matrix";

  const setSubTab = (productId: number, tab: DetailSubTab) => {
    setSubTabsByProduct((prev) => ({ ...prev, [productId]: tab }));
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      </div>
    );
  }

  if (isError || !data) {
    return (
      <Card role="alert" className="border-destructive/40">
        <CardContent className="flex flex-col gap-3 pt-6 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="font-medium">Unit & tier margins could not be loaded</p>
            <p className="text-sm text-muted-foreground">{costReportErrorMessage(error)}</p>
          </div>
          <Button
            variant="outline"
            disabled={isFetching}
            onClick={() => {
              void refetch();
            }}
            aria-label="Retry unit & tier margins"
          >
            <RefreshCw className={`mr-2 h-4 w-4 ${isFetching ? "animate-spin" : ""}`} />
            {isFetching ? "Retrying…" : "Retry"}
          </Button>
        </CardContent>
      </Card>
    );
  }

  const pieceMode = uomLens === "piece";

  return (
    <div className="space-y-5">
      {/* Focused Product Banner when jumping from Valuation */}
      {focusedProductId != null && (
        <div className="flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50/70 dark:border-blue-900 dark:bg-blue-950/30 px-4 py-2.5 text-sm">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            <span>
              Expanded unit economics & membership tier matrix for{" "}
              <strong>
                {products.find((p) => p.productId === focusedProductId)?.productName ??
                  `Product #${focusedProductId}`}
              </strong>
            </span>
          </div>
          {onClearFocus && (
            <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={onClearFocus}>
              Clear focus
            </Button>
          )}
        </div>
      )}

      {/* Top Controls Bar: UOM Lens + Margin Floor + Density + Search */}
      <div className="flex flex-col gap-3 rounded-xl border bg-card p-3.5 shadow-sm lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-2.5">
          {/* UOM Lens Segmented Control */}
          <div className="flex items-center gap-1 rounded-lg border bg-muted/60 p-1">
            <span className="px-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              UOM Lens
            </span>
            <Button
              type="button"
              size="sm"
              variant={uomLens === "pack" ? "default" : "ghost"}
              className="h-7 px-2.5 text-xs"
              onClick={() => setUomLens("pack")}
            >
              Selling Pack
            </Button>
            <Button
              type="button"
              size="sm"
              variant={uomLens === "case" ? "default" : "ghost"}
              className="h-7 px-2.5 text-xs"
              onClick={() => setUomLens("case")}
            >
              Master Case
            </Button>
            <Button
              type="button"
              size="sm"
              variant={uomLens === "piece" ? "default" : "ghost"}
              className="h-7 px-2.5 text-xs"
              onClick={() => setUomLens("piece")}
            >
              Base Piece ($0.0001)
            </Button>
          </div>

          {/* Margin Floor Selector */}
          <div className="flex items-center gap-1.5">
            <Select value={floorPct} onValueChange={setFloorPct}>
              <SelectTrigger className="h-9 w-[148px] text-xs font-medium" aria-label="Margin floor warning threshold">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="15">Warn &lt; 15% Margin</SelectItem>
                <SelectItem value="20">Warn &lt; 20% Margin</SelectItem>
                <SelectItem value="25">Warn &lt; 25% Margin</SelectItem>
                <SelectItem value="30">Warn &lt; 30% Margin</SelectItem>
                <SelectItem value="35">Warn &lt; 35% Margin</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {/* Cell Density Toggle */}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 text-xs"
            onClick={() => setDensity((d) => (d === "detailed" ? "compact" : "detailed"))}
          >
            {density === "detailed" ? "Showing: Price + % + $ Net" : "Showing: Compact (Price + %)"}
          </Button>
        </div>

        {/* Search & Quick Filters */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[240px] flex-1 sm:w-72">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search SKU, item, PO #, SHP #, lot..."
              className="h-9 pl-8 text-xs sm:text-sm"
            />
          </div>
          <Button
            type="button"
            size="sm"
            variant={hideUncosted ? "default" : "outline"}
            className="h-9 text-xs"
            onClick={() => setHideUncosted((v) => !v)}
          >
            Costed Only ({data.summary.costedProducts})
          </Button>
        </div>
      </div>

      {/* High-Level KPI Summary Strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {/* Card 1: Catalog Tier Margin Spread */}
        <Card>
          <CardContent className="pt-5 pb-4">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Avg Margin Spread ({uomLens === "pack" ? "Pack" : uomLens === "case" ? "Case" : "Piece"})
              </p>
              <TrendingUp className="h-4 w-4 text-emerald-600" />
            </div>
            <div className="mt-2.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <div>
                <span className="text-[11px] text-muted-foreground block">Retail</span>
                <span className="font-mono text-lg font-bold text-foreground">
                  {formatBpsPercent(analytics.retailAvgBps)}
                </span>
              </div>
              {plans.map((plan) => (
                <div key={plan.planId} className="border-l pl-3">
                  <span className="text-[11px] text-muted-foreground block">{plan.name}</span>
                  <span className="font-mono text-base font-bold text-foreground">
                    {formatBpsPercent(analytics.planAvgBps[plan.planId])}
                  </span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        {/* Card 2: Tier Margin Floor Alerts (Interactive Filter) */}
        <Card
          onClick={() => setOnlyAlerts((v) => !v)}
          className={`cursor-pointer transition-colors ${
            onlyAlerts
              ? "border-rose-500 ring-1 ring-rose-500 bg-rose-50/50 dark:bg-rose-950/20"
              : analytics.alertProductIds.size > 0
                ? "border-amber-300/80 hover:border-amber-400"
                : "hover:bg-muted/30"
          }`}
        >
          <CardContent className="pt-5 pb-4">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Margin Floor Alerts (&lt; {floorPct}%)
              </p>
              <ShieldAlert
                className={`h-4 w-4 ${
                  analytics.alertProductIds.size > 0 ? "text-rose-600" : "text-muted-foreground"
                }`}
              />
            </div>
            <p
              className={`mt-2 font-mono text-2xl font-bold ${
                analytics.alertProductIds.size > 0
                  ? "text-rose-600 dark:text-rose-400"
                  : "text-emerald-600"
              }`}
            >
              {analytics.alertProductIds.size}{" "}
              <span className="font-sans text-sm font-normal text-muted-foreground">
                product{analytics.alertProductIds.size === 1 ? "" : "s"}
              </span>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {onlyAlerts ? "Showing only low-margin items (click to clear)" : "Click to filter items below floor"}
            </p>
          </CardContent>
        </Card>

        {/* Card 3: On-Hand FIFO Valuation & Base Pieces */}
        <Card>
          <CardContent className="pt-5 pb-4">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                On-Hand FIFO Inventory
              </p>
              <Boxes className="h-4 w-4 text-blue-600" />
            </div>
            <p className="mt-2 font-mono text-2xl font-bold text-foreground">
              {formatDashboardCents(data.summary.totalOnHandValueCents)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {data.summary.totalOnHandBasePieces.toLocaleString()} base pcs ·{" "}
              {data.summary.costedProducts}/{data.summary.totalProducts} products costed
            </p>
          </CardContent>
        </Card>

        {/* Card 4: Provisional Landed Cost Lots (Interactive Filter) */}
        <Card
          onClick={() => setOnlyPending((v) => !v)}
          className={`cursor-pointer transition-colors ${
            onlyPending
              ? "border-amber-500 ring-1 ring-amber-500 bg-amber-50/50 dark:bg-amber-950/20"
              : data.summary.landedPendingLots > 0
                ? "border-amber-200 bg-amber-50/30 dark:border-amber-900 dark:bg-amber-950/10"
                : "hover:bg-muted/30"
          }`}
        >
          <CardContent className="pt-5 pb-4">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Provisional Landed Lots
              </p>
              <AlertTriangle
                className={`h-4 w-4 ${
                  data.summary.landedPendingLots > 0 ? "text-amber-600" : "text-muted-foreground"
                }`}
              />
            </div>
            <p className="mt-2 font-mono text-2xl font-bold text-amber-600 dark:text-amber-400">
              {data.summary.landedPendingLots}{" "}
              <span className="font-sans text-sm font-normal text-muted-foreground">
                lots · {formatDashboardCents(data.summary.landedPendingValueCents)}
              </span>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {onlyPending
                ? "Showing provisional lots only (click to clear)"
                : "Awaiting final freight/duty invoice"}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Main Unit COGS × Membership Tier Margin Matrix Table */}
      <Card className="overflow-hidden">
        <div className="flex flex-col gap-1 border-b bg-muted/20 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-semibold">
              Unit Landed COGS vs. Customer Membership Tier Pricing
            </h2>
            <p className="text-xs text-muted-foreground">
              Click any row to expand all pack/case sizes, active FIFO cost layers, clickable PO &amp; shipment links, and 30d sales detail.
            </p>
          </div>
          <div className="text-xs text-muted-foreground font-mono">
            {filteredProducts.length} of {products.length} products
          </div>
        </div>

        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/40">
                <TableHead className="min-w-[240px]">Product &amp; Active UOM</TableHead>
                <TableHead className="text-right min-w-[140px]">
                  <div>True Landed COGS</div>
                  <div className="text-[10px] font-normal text-muted-foreground">
                    Quote + Freight/Duty
                  </div>
                </TableHead>
                <TableHead className="text-right min-w-[130px]">
                  <div>Retail</div>
                  <div className="text-[10px] font-normal text-muted-foreground">Non-Member</div>
                </TableHead>
                {plans.map((plan) => (
                  <TableHead key={plan.planId} className="text-right min-w-[135px]">
                    <div className="font-semibold text-foreground">{plan.name}</div>
                    <div className="text-[10px] font-normal text-muted-foreground">
                      {plan.defaultDiscountBps > 0
                        ? `-${formatBpsPercent(plan.defaultDiscountBps)} std`
                        : "Member tier"}
                    </div>
                  </TableHead>
                ))}
                <TableHead className="text-right min-w-[120px]">
                  <div>30d Realized</div>
                  <div className="text-[10px] font-normal text-muted-foreground">
                    Blended Margin
                  </div>
                </TableHead>
              </TableRow>
            </TableHeader>

            <TableBody>
              {filteredProducts.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={4 + plans.length}
                    className="py-12 text-center text-muted-foreground"
                  >
                    No catalog products match the current filter.
                  </TableCell>
                </TableRow>
              ) : (
                filteredProducts.map((product) => {
                  const isExpanded = expandedProducts.has(product.productId);
                  const lensView = resolveProductLens(product, uomLens, plans);
                  const hasAlert = analytics.alertProductIds.has(product.productId);
                  const subTab = getSubTab(product.productId);

                  const prodRealizedProfitCents =
                    product.sold30dNetRevenueCents - product.sold30dCogsCents;
                  const prodRealizedMarginBps =
                    product.sold30dNetRevenueCents > 0
                      ? Math.round(
                          (prodRealizedProfitCents * 10_000) / product.sold30dNetRevenueCents,
                        )
                      : null;

                  return (
                    <React.Fragment key={product.productId}>
                      <TableRow
                        onClick={() => toggleProduct(product.productId)}
                        className={`cursor-pointer transition-colors ${
                          isExpanded
                            ? "bg-blue-50/50 dark:bg-blue-950/20 hover:bg-blue-50/70"
                            : hasAlert
                              ? "bg-rose-50/25 dark:bg-rose-950/10 hover:bg-rose-50/50"
                              : "hover:bg-muted/40"
                        }`}
                      >
                        {/* Product + Active UOM */}
                        <TableCell className="align-top">
                          <div className="flex items-start gap-2">
                            <span className="mt-0.5 text-muted-foreground">
                              {isExpanded ? (
                                <ChevronDown className="h-4 w-4 text-primary" />
                              ) : (
                                <ChevronRight className="h-4 w-4" />
                              )}
                            </span>
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-semibold text-sm text-foreground">
                                  {product.productName}
                                </span>
                                {product.hasLandedPending && (
                                  <Badge
                                    variant="outline"
                                    className="border-amber-300 text-amber-700 dark:text-amber-300 text-[10px] px-1.5 py-0"
                                  >
                                    Provisional
                                  </Badge>
                                )}
                                {hasAlert && (
                                  <Badge
                                    variant="outline"
                                    className="border-rose-300 bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300 text-[10px] px-1.5 py-0"
                                  >
                                    &lt; {floorPct}% Floor
                                  </Badge>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                <span className="font-mono">{lensView.sku}</span>
                                <span>·</span>
                                <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground">
                                  {lensView.label}
                                </span>
                                {product.variants.length > 1 && (
                                  <span className="text-[11px]">
                                    ({product.variants.length} UOMs)
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </TableCell>

                        {/* True Landed COGS */}
                        <TableCell className="text-right align-top">
                          {lensView.totalLandedCostMills !== null ? (
                            <div className="inline-flex flex-col items-end gap-0.5 leading-tight">
                              <span className="font-mono text-xs sm:text-[13px] font-bold text-foreground">
                                {pieceMode
                                  ? formatExactPieceMills(lensView.totalLandedCostMills)
                                  : formatDashboardMills(lensView.totalLandedCostMills)}
                              </span>
                              <span className="font-mono text-[11px] text-muted-foreground">
                                {pieceMode
                                  ? `${formatExactPieceMills(lensView.quoteCostMills)} + ${formatExactPieceMills(lensView.landedAddCostMills)}`
                                  : `${formatDashboardMills(lensView.quoteCostMills ?? 0)} + ${formatDashboardMills(lensView.landedAddCostMills ?? 0)}`}
                              </span>
                              {product.costBasisSource === "historical_variant_cost" && (
                                <span className="text-[10px] text-amber-600">
                                  0 on-hand (last cost)
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">Unrecorded</span>
                          )}
                        </TableCell>

                        {/* Retail Column */}
                        <TableCell className="text-right align-top">
                          <PriceMarginCell
                            cell={lensView.retail}
                            pieceMode={pieceMode}
                            density={density}
                            floorBps={floorBps}
                          />
                        </TableCell>

                        {/* Dynamic Membership Tier Columns */}
                        {plans.map((plan) => (
                          <TableCell key={plan.planId} className="text-right align-top">
                            <PriceMarginCell
                              cell={lensView.tierPrices[plan.planId]}
                              pieceMode={pieceMode}
                              density={density}
                              floorBps={floorBps}
                            />
                          </TableCell>
                        ))}

                        {/* Secondary 30d Realized Summary Cell */}
                        <TableCell className="text-right align-top">
                          {product.sold30dBasePieces > 0 && prodRealizedMarginBps !== null ? (
                            <div className="inline-flex flex-col items-end gap-0.5 leading-tight">
                              <span
                                className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold ${marginBadgeClass(
                                  prodRealizedMarginBps,
                                  floorBps,
                                )}`}
                              >
                                {formatBpsPercent(prodRealizedMarginBps)}
                              </span>
                              <span className="font-mono text-[11px] text-muted-foreground">
                                {product.sold30dBasePieces.toLocaleString()} pcs sold
                              </span>
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">No 30d sales</span>
                          )}
                        </TableCell>
                      </TableRow>

                      {/* Inline Expanded 3-Sub-Tab Drill-Down Drawer */}
                      {isExpanded && (
                        <TableRow className="bg-slate-50/80 dark:bg-slate-900/40 hover:bg-slate-50/80">
                          <TableCell colSpan={4 + plans.length} className="p-0">
                            <div className="border-l-4 border-primary px-4 py-4 sm:px-6 space-y-4">
                              {/* Drawer Header + Sub-Tab Switcher */}
                              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                                <div className="flex flex-wrap items-center gap-1.5 rounded-lg border bg-background p-1">
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant={subTab === "matrix" ? "default" : "ghost"}
                                    className="h-7 text-xs"
                                    onClick={() => setSubTab(product.productId, "matrix")}
                                  >
                                    <Package className="mr-1.5 h-3.5 w-3.5" />
                                    All Pack Sizes × Tier Matrix ({product.variants.length})
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant={subTab === "lots" ? "default" : "ghost"}
                                    className="h-7 text-xs"
                                    onClick={() => setSubTab(product.productId, "lots")}
                                  >
                                    <Layers className="mr-1.5 h-3.5 w-3.5" />
                                    FIFO Cost Layers &amp; POs ({product.lots.length})
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant={subTab === "sales30d" ? "default" : "ghost"}
                                    className="h-7 text-xs"
                                    onClick={() => setSubTab(product.productId, "sales30d")}
                                  >
                                    <FileSpreadsheet className="mr-1.5 h-3.5 w-3.5" />
                                    30d Realized Sales Detail
                                  </Button>
                                </div>

                                <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                                  <span>
                                    Base Piece COGS:{" "}
                                    <strong className="font-mono text-foreground">
                                      {formatExactPieceMills(product.basePieceTotalMills)}
                                    </strong>
                                  </span>
                                  <span>·</span>
                                  <span>
                                    On Hand:{" "}
                                    <strong className="font-mono text-foreground">
                                      {product.onHandBasePieces.toLocaleString()} pcs (
                                      {formatDashboardCents(product.onHandValueCents)})
                                    </strong>
                                  </span>
                                  {onJumpToExplorer && (
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      className="h-7 text-xs"
                                      onClick={() => onJumpToExplorer(product.baseSku)}
                                    >
                                      Open in Lot Explorer
                                      <ArrowUpRight className="ml-1 h-3 w-3" />
                                    </Button>
                                  )}
                                </div>
                              </div>

                              {/* SUB-TAB 1: ALL PACK SIZES × TIER MARGIN MATRIX */}
                              {subTab === "matrix" && (
                                <div className="rounded-lg border bg-background overflow-x-auto">
                                  <Table>
                                    <TableHeader>
                                      <TableRow className="bg-muted/30">
                                        <TableHead className="text-xs">Selling UOM / SKU</TableHead>
                                        <TableHead className="text-xs text-right">Pieces</TableHead>
                                        <TableHead className="text-xs text-right">
                                          Landed COGS
                                        </TableHead>
                                        <TableHead className="text-xs text-right">Retail</TableHead>
                                        {plans.map((plan) => (
                                          <TableHead
                                            key={plan.planId}
                                            className="text-xs text-right"
                                          >
                                            {plan.name}
                                          </TableHead>
                                        ))}
                                        <TableHead className="text-xs text-right">
                                          On-Hand Units
                                        </TableHead>
                                      </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                      {/* Normalized 1-Base-Piece Row when no explicit 1pc SKU exists */}
                                      {!product.variants.some((v) => v.unitsPerVariant === 1) && (
                                        <TableRow className="bg-muted/20 border-dashed">
                                          {(() => {
                                            const normPiece = resolveProductLens(
                                              product,
                                              "piece",
                                              plans,
                                            );
                                            return (
                                              <>
                                                <TableCell className="text-xs">
                                                  <div className="font-medium text-foreground">
                                                    1 Base Piece (Normalized)
                                                  </div>
                                                  <div className="text-[11px] text-muted-foreground">
                                                    Derived from {normPiece.sku}
                                                  </div>
                                                </TableCell>
                                                <TableCell className="text-right font-mono text-xs">
                                                  ×1
                                                </TableCell>
                                                <TableCell className="text-right font-mono text-xs">
                                                  <div className="font-semibold">
                                                    {formatExactPieceMills(
                                                      product.basePieceTotalMills,
                                                    )}
                                                  </div>
                                                  <div className="text-[10px] text-muted-foreground">
                                                    {formatExactPieceMills(
                                                      product.basePieceQuoteMills,
                                                    )}{" "}
                                                    +{" "}
                                                    {formatExactPieceMills(
                                                      product.basePieceLandedAddMills,
                                                    )}
                                                  </div>
                                                </TableCell>
                                                <TableCell className="text-right">
                                                  <PriceMarginCell
                                                    cell={normPiece.retail}
                                                    pieceMode={true}
                                                    density="detailed"
                                                    floorBps={floorBps}
                                                  />
                                                </TableCell>
                                                {plans.map((plan) => (
                                                  <TableCell
                                                    key={plan.planId}
                                                    className="text-right"
                                                  >
                                                    <PriceMarginCell
                                                      cell={normPiece.tierPrices[plan.planId]}
                                                      pieceMode={true}
                                                      density="detailed"
                                                      floorBps={floorBps}
                                                    />
                                                  </TableCell>
                                                ))}
                                                <TableCell className="text-right font-mono text-xs text-muted-foreground">
                                                  {product.onHandBasePieces.toLocaleString()} pcs
                                                </TableCell>
                                              </>
                                            );
                                          })()}
                                        </TableRow>
                                      )}

                                      {/* Every Actual Sellable Catalog Variant (Pack, Box, Case, etc.) */}
                                      {product.variants.map((v) => {
                                        const isActiveLensRow =
                                          lensView.mode === "variant" &&
                                          lensView.variant?.variantId === v.variantId;
                                        const isSinglePiece = v.unitsPerVariant === 1;
                                        return (
                                          <TableRow
                                            key={v.variantId}
                                            className={
                                              isActiveLensRow
                                                ? "bg-blue-50/40 dark:bg-blue-950/20"
                                                : ""
                                            }
                                          >
                                            <TableCell className="text-xs">
                                              <div className="flex items-center gap-1.5">
                                                <span className="font-semibold text-foreground">
                                                  {v.name}
                                                </span>
                                                <Badge
                                                  variant="secondary"
                                                  className="text-[10px] uppercase px-1.5 py-0"
                                                >
                                                  {v.uomBucket}
                                                </Badge>
                                              </div>
                                              <div className="font-mono text-[11px] text-muted-foreground">
                                                {v.sku}
                                              </div>
                                            </TableCell>
                                            <TableCell className="text-right font-mono text-xs">
                                              ×{v.unitsPerVariant.toLocaleString()}
                                            </TableCell>
                                            <TableCell className="text-right font-mono text-xs">
                                              {v.totalLandedCostMills !== null ? (
                                                <>
                                                  <div className="font-semibold">
                                                    {isSinglePiece
                                                      ? formatExactPieceMills(
                                                          v.totalLandedCostMills,
                                                        )
                                                      : formatDashboardMills(
                                                          v.totalLandedCostMills,
                                                        )}
                                                  </div>
                                                  <div className="text-[10px] text-muted-foreground">
                                                    {isSinglePiece
                                                      ? `${formatExactPieceMills(v.quoteCostMills)} + ${formatExactPieceMills(v.landedAddCostMills)}`
                                                      : `${formatDashboardMills(v.quoteCostMills ?? 0)} + ${formatDashboardMills(v.landedAddCostMills ?? 0)}`}
                                                  </div>
                                                </>
                                              ) : (
                                                <span className="text-muted-foreground">—</span>
                                              )}
                                            </TableCell>
                                            <TableCell className="text-right">
                                              <PriceMarginCell
                                                cell={v.retail}
                                                pieceMode={isSinglePiece}
                                                density="detailed"
                                                floorBps={floorBps}
                                              />
                                            </TableCell>
                                            {plans.map((plan) => (
                                              <TableCell key={plan.planId} className="text-right">
                                                <PriceMarginCell
                                                  cell={v.tierPrices[plan.planId]}
                                                  pieceMode={isSinglePiece}
                                                  density="detailed"
                                                  floorBps={floorBps}
                                                />
                                              </TableCell>
                                            ))}
                                            <TableCell className="text-right font-mono text-xs">
                                              {v.onHandVariantUnits.toLocaleString()}
                                            </TableCell>
                                          </TableRow>
                                        );
                                      })}
                                    </TableBody>
                                  </Table>
                                </div>
                              )}

                              {/* SUB-TAB 2: ACTIVE FIFO COST LAYERS & CLICKABLE PO / SHIPMENT LINKS */}
                              {subTab === "lots" && (
                                <div className="rounded-lg border bg-background overflow-x-auto">
                                  {product.lots.length === 0 ? (
                                    <div className="py-8 text-center text-xs text-muted-foreground">
                                      No active on-hand FIFO cost lots for this product.
                                    </div>
                                  ) : (
                                    <Table>
                                      <TableHeader>
                                        <TableRow className="bg-muted/30">
                                          <TableHead className="text-xs">FIFO Lot #</TableHead>
                                          <TableHead className="text-xs">Lot SKU (Pack)</TableHead>
                                          <TableHead className="text-xs">Received</TableHead>
                                          <TableHead className="text-xs text-right">
                                            PO Quote / pc
                                          </TableHead>
                                          <TableHead className="text-xs text-right">
                                            + Freight &amp; Duty / pc
                                          </TableHead>
                                          <TableHead className="text-xs text-right">
                                            = Landed / pc
                                          </TableHead>
                                          <TableHead className="text-xs text-right">
                                            Landed / Lot Unit
                                          </TableHead>
                                          <TableHead className="text-xs text-right">
                                            Remaining Units
                                          </TableHead>
                                          <TableHead className="text-xs">Purchase Order</TableHead>
                                          <TableHead className="text-xs">
                                            Inbound Shipment
                                          </TableHead>
                                        </TableRow>
                                      </TableHeader>
                                      <TableBody>
                                        {product.lots.map((lot) => (
                                          <TableRow
                                            key={lot.lotId}
                                            className={
                                              lot.costProvisional
                                                ? "bg-amber-50/40 dark:bg-amber-950/10"
                                                : ""
                                            }
                                          >
                                            <TableCell className="font-mono text-xs font-medium">
                                              {lot.lotNumber}
                                            </TableCell>
                                            <TableCell className="text-xs">
                                              <span className="font-mono">{lot.variantSku}</span>{" "}
                                              <span className="text-muted-foreground">
                                                (×{lot.unitsPerVariant.toLocaleString()})
                                              </span>
                                            </TableCell>
                                            <TableCell className="text-xs">
                                              {formatShortDate(lot.receivedAt)}
                                            </TableCell>
                                            <TableCell className="text-right font-mono text-xs">
                                              {formatExactPieceMills(lot.quotePerPieceMills)}
                                            </TableCell>
                                            <TableCell className="text-right font-mono text-xs">
                                              {lot.costProvisional && lot.inboundShipmentId && (
                                                <span
                                                  className="mr-1 text-amber-600"
                                                  title="Provisional landed cost"
                                                >
                                                  ⚠️
                                                </span>
                                              )}
                                              {formatExactPieceMills(lot.landedAddPerPieceMills)}
                                            </TableCell>
                                            <TableCell className="text-right font-mono text-xs font-bold">
                                              {formatExactPieceMills(lot.totalPerPieceMills)}
                                            </TableCell>
                                            <TableCell className="text-right font-mono text-xs">
                                              {formatDashboardMills(lot.totalPerLotUnitMills)}
                                            </TableCell>
                                            <TableCell className="text-right font-mono text-xs">
                                              {lot.qtyOnHand.toLocaleString()}
                                              {lot.qtyReceived !== null && (
                                                <span className="text-muted-foreground">
                                                  {" "}
                                                  / {lot.qtyReceived.toLocaleString()}
                                                </span>
                                              )}
                                            </TableCell>
                                            <TableCell className="text-xs">
                                              {lot.purchaseOrderId ? (
                                                <Link
                                                  href={`/purchase-orders/${lot.purchaseOrderId}`}
                                                  onClick={(e) => e.stopPropagation()}
                                                  className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50/70 px-2 py-0.5 font-mono text-xs font-medium text-blue-700 hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-300"
                                                >
                                                  {lot.poNumber ?? `PO #${lot.purchaseOrderId}`}
                                                  <ExternalLink className="h-3 w-3" />
                                                </Link>
                                              ) : (
                                                <span className="text-muted-foreground">
                                                  {lot.costSource ?? "Manual"}
                                                </span>
                                              )}
                                            </TableCell>
                                            <TableCell className="text-xs">
                                              {lot.inboundShipmentId ? (
                                                <Link
                                                  href={`/shipments/${lot.inboundShipmentId}`}
                                                  onClick={(e) => e.stopPropagation()}
                                                  className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50/70 px-2 py-0.5 font-mono text-xs font-medium text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300"
                                                >
                                                  <Ship className="h-3 w-3" />
                                                  {lot.shipmentNumber ??
                                                    `SHP #${lot.inboundShipmentId}`}
                                                  <ExternalLink className="h-3 w-3" />
                                                </Link>
                                              ) : (
                                                <span className="text-muted-foreground">—</span>
                                              )}
                                            </TableCell>
                                          </TableRow>
                                        ))}
                                      </TableBody>
                                    </Table>
                                  )}
                                </div>
                              )}

                              {/* SUB-TAB 3: SECONDARY 30D REALIZED SALES & ABSOLUTE MARGIN DETAIL */}
                              {subTab === "sales30d" && (
                                <div className="space-y-3">
                                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                                    <div className="rounded-lg border bg-background p-3">
                                      <p className="text-[11px] text-muted-foreground">
                                        30d Base Pieces Sold
                                      </p>
                                      <p className="mt-1 font-mono text-base font-bold">
                                        {product.sold30dBasePieces.toLocaleString()} pcs
                                      </p>
                                    </div>
                                    <div className="rounded-lg border bg-background p-3">
                                      <p className="text-[11px] text-muted-foreground">
                                        30d Net Sales Revenue
                                      </p>
                                      <p className="mt-1 font-mono text-base font-bold">
                                        {formatDashboardCents(product.sold30dNetRevenueCents)}
                                      </p>
                                    </div>
                                    <div className="rounded-lg border bg-background p-3">
                                      <p className="text-[11px] text-muted-foreground">
                                        30d COGS (FIFO / Est.)
                                      </p>
                                      <p className="mt-1 font-mono text-base font-bold">
                                        {formatDashboardCents(product.sold30dCogsCents)}
                                      </p>
                                    </div>
                                    <div className="rounded-lg border bg-background p-3">
                                      <p className="text-[11px] text-muted-foreground">
                                        30d Realized Gross Profit
                                      </p>
                                      <p className="mt-1 font-mono text-base font-bold text-emerald-700 dark:text-emerald-400">
                                        {formatDashboardCents(prodRealizedProfitCents)}{" "}
                                        {prodRealizedMarginBps !== null && (
                                          <span className="text-xs font-semibold">
                                            ({formatBpsPercent(prodRealizedMarginBps)})
                                          </span>
                                        )}
                                      </p>
                                    </div>
                                  </div>

                                  <div className="rounded-lg border bg-background overflow-x-auto">
                                    <Table>
                                      <TableHeader>
                                        <TableRow className="bg-muted/30">
                                          <TableHead className="text-xs">Variant SKU</TableHead>
                                          <TableHead className="text-xs text-right">
                                            Units Sold (30d)
                                          </TableHead>
                                          <TableHead className="text-xs text-right">
                                            Avg Realized Unit Price
                                          </TableHead>
                                          <TableHead className="text-xs text-right">
                                            Unit Landed COGS
                                          </TableHead>
                                          <TableHead className="text-xs text-right">
                                            30d Net Revenue
                                          </TableHead>
                                          <TableHead className="text-xs text-right">
                                            30d COGS
                                          </TableHead>
                                          <TableHead className="text-xs text-right">
                                            30d Gross Profit
                                          </TableHead>
                                          <TableHead className="text-xs text-right">
                                            Realized Margin %
                                          </TableHead>
                                        </TableRow>
                                      </TableHeader>
                                      <TableBody>
                                        {product.variants.map((v) => {
                                          const b = v.blended30d;
                                          return (
                                            <TableRow key={v.variantId}>
                                              <TableCell className="text-xs">
                                                <span className="font-mono font-medium">
                                                  {v.sku}
                                                </span>{" "}
                                                <span className="text-muted-foreground">
                                                  ({v.name})
                                                </span>
                                              </TableCell>
                                              <TableCell className="text-right font-mono text-xs">
                                                {b ? b.unitsSold.toLocaleString() : "0"}
                                              </TableCell>
                                              <TableCell className="text-right font-mono text-xs">
                                                {b && b.avgRealizedUnitPriceCents !== null
                                                  ? formatDashboardCents(
                                                      b.avgRealizedUnitPriceCents,
                                                    )
                                                  : "—"}
                                              </TableCell>
                                              <TableCell className="text-right font-mono text-xs">
                                                {v.totalLandedCostMills !== null
                                                  ? formatDashboardMills(v.totalLandedCostMills)
                                                  : "—"}
                                              </TableCell>
                                              <TableCell className="text-right font-mono text-xs">
                                                {b ? formatDashboardCents(b.netRevenueCents) : "$0.00"}
                                              </TableCell>
                                              <TableCell className="text-right font-mono text-xs">
                                                {b
                                                  ? formatDashboardCents(b.recordedCogsCents)
                                                  : "$0.00"}
                                              </TableCell>
                                              <TableCell className="text-right font-mono text-xs font-medium">
                                                {b
                                                  ? formatDashboardCents(b.realizedProfitCents)
                                                  : "$0.00"}
                                              </TableCell>
                                              <TableCell className="text-right font-mono text-xs">
                                                {b && b.realizedMarginBps !== null ? (
                                                  <span
                                                    className={`inline-flex items-center rounded border px-1.5 py-0.5 font-semibold ${marginBadgeClass(
                                                      b.realizedMarginBps,
                                                      floorBps,
                                                    )}`}
                                                  >
                                                    {formatBpsPercent(b.realizedMarginBps)}
                                                  </span>
                                                ) : (
                                                  "—"
                                                )}
                                              </TableCell>
                                            </TableRow>
                                          );
                                        })}
                                      </TableBody>
                                    </Table>
                                  </div>
                                </div>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </TableBody>
          </Table>
        </div>
      </Card>
    </div>
  );
}
