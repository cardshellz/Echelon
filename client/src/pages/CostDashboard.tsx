import React, { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "wouter";
import {
  Boxes,
  ChevronRight,
  ExternalLink,
  FileSpreadsheet,
  Plus,
  ReceiptText,
  RefreshCw,
  Search,
  ShieldAlert,
  TrendingUp,
} from "lucide-react";
import {
  parseUnitEconomicsReport,
  type UnitEconomicsProductRow,
  type UnitEconomicsReport,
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
import {
  formatBpsPercent,
  formatExactPieceMills,
  marginBadgeClass,
  pickPackAndCaseVariants,
  resolveCostSourceKind,
  summarizeMemberTierRange,
} from "@/features/inventory/unit-economics-display";
import { LegacyCostUploadDialog } from "@/features/inventory/LegacyCostUploadDialog";
import { OrderCogsLookupDialog } from "@/features/inventory/OrderCogsLookupDialog";
import { ProductCostDetailSheet } from "@/features/inventory/ProductCostDetailSheet";

type StatusFilter = "all" | "costed" | "uncosted" | "alerts";

const PAGE_SIZE = 50;

export default function CostDashboard() {
  const searchStr = useSearch();

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [floorPct, setFloorPct] = useState<string>("25");
  const [page, setPage] = useState(0);

  const [selectedProductId, setSelectedProductId] = useState<number | null>(() => {
    const raw = new URLSearchParams(searchStr).get("productId");
    const parsed = raw ? Number(raw) : NaN;
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  });
  const [autoFocusCostEditor, setAutoFocusCostEditor] = useState(false);
  const [showUploadDialog, setShowUploadDialog] = useState(false);
  const [showOrderLookup, setShowOrderLookup] = useState(false);

  useEffect(() => {
    const prodParam = new URLSearchParams(searchStr).get("productId");
    if (prodParam) {
      const parsed = Number(prodParam);
      if (Number.isInteger(parsed) && parsed > 0) {
        setSelectedProductId(parsed);
      }
    }
  }, [searchStr]);

  const floorBps = Number(floorPct) * 100;

  const { data, isLoading, isError, error, isFetching, refetch } = useQuery<UnitEconomicsReport>({
    queryKey: ["/api/cogs/unit-margins"],
    queryFn: ({ signal }) =>
      readCostReport("/api/cogs/unit-margins", parseUnitEconomicsReport, signal),
    meta: { handlesLoadError: true },
  });

  const plans = data?.plans ?? [];
  const products = data?.products ?? [];

  // Precompute primary selling UOM, member tier margin range, and floor alerts per product
  const productSummaries = useMemo(() => {
    let retailMarginSum = 0;
    let retailMarginCount = 0;
    let minMemberMarginSum = 0;
    let minMemberMarginCount = 0;
    const alertProductIds = new Set<number>();
    const byProductId = new Map<
      number,
      {
        primaryVariant: ReturnType<typeof pickPackAndCaseVariants>["primaryVariant"];
        packVariant: ReturnType<typeof pickPackAndCaseVariants>["packVariant"];
        caseVariant: ReturnType<typeof pickPackAndCaseVariants>["caseVariant"];
        memberRange: ReturnType<typeof summarizeMemberTierRange>;
        hasFloorAlert: boolean;
      }
    >();

    for (const prod of products) {
      const { primaryVariant, packVariant, caseVariant } = pickPackAndCaseVariants(prod);
      const memberRange = summarizeMemberTierRange(primaryVariant, plans);

      let hasFloorAlert = false;
      for (const v of prod.variants) {
        if (v.retail.marginBps !== null && v.retail.marginBps < floorBps) {
          hasFloorAlert = true;
          break;
        }
        for (const plan of plans) {
          const m = v.tierPrices[plan.planId]?.marginBps ?? null;
          if (m !== null && m < floorBps) {
            hasFloorAlert = true;
            break;
          }
        }
        if (hasFloorAlert) break;
      }

      if (hasFloorAlert) {
        alertProductIds.add(prod.productId);
      }

      if (primaryVariant?.retail.marginBps != null) {
        retailMarginSum += primaryVariant.retail.marginBps;
        retailMarginCount += 1;
      }
      if (memberRange.minMarginBps != null) {
        minMemberMarginSum += memberRange.minMarginBps;
        minMemberMarginCount += 1;
      }

      byProductId.set(prod.productId, {
        primaryVariant,
        packVariant,
        caseVariant,
        memberRange,
        hasFloorAlert,
      });
    }

    return {
      byProductId,
      alertProductIds,
      avgRetailBps: retailMarginCount > 0 ? Math.round(retailMarginSum / retailMarginCount) : null,
      avgMinMemberBps:
        minMemberMarginCount > 0 ? Math.round(minMemberMarginSum / minMemberMarginCount) : null,
    };
  }, [products, plans, floorBps]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      const isCosted = p.basePieceTotalMills !== null && p.basePieceTotalMills > 0;
      if (statusFilter === "costed" && !isCosted) return false;
      if (statusFilter === "uncosted" && isCosted) return false;
      if (statusFilter === "alerts" && !productSummaries.alertProductIds.has(p.productId)) {
        return false;
      }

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
  }, [products, search, statusFilter, productSummaries.alertProductIds]);

  const totalPages = Math.max(1, Math.ceil(filteredProducts.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const visibleProducts = filteredProducts.slice(
    safePage * PAGE_SIZE,
    (safePage + 1) * PAGE_SIZE,
  );

  const selectedProduct: UnitEconomicsProductRow | null = useMemo(
    () =>
      selectedProductId !== null
        ? products.find((p) => p.productId === selectedProductId) ?? null
        : null,
    [products, selectedProductId],
  );

  function openProductDrawer(productId: number, focusCostEditor = false) {
    setAutoFocusCostEditor(focusCostEditor);
    setSelectedProductId(productId);
  }

  return (
    <div className="space-y-5">
      {/* Page Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Inventory Costs</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Unit, pack, and case landed COGS, membership tier margins, and FIFO source POs
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setShowOrderLookup(true)}
          >
            <ReceiptText className="mr-1.5 h-4 w-4" />
            Order COGS Lookup
          </Button>
          <Button type="button" size="sm" onClick={() => setShowUploadDialog(true)}>
            <FileSpreadsheet className="mr-1.5 h-4 w-4" />
            Upload Cost Spreadsheet
          </Button>
        </div>
      </div>

      {/* Loading / Error States */}
      {isLoading ? (
        <div className="flex items-center justify-center py-20">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
        </div>
      ) : isError || !data ? (
        <Card role="alert" className="border-destructive/40">
          <CardContent className="flex flex-col gap-3 pt-6 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-medium">Inventory costs could not be loaded</p>
              <p className="text-sm text-muted-foreground">{costReportErrorMessage(error)}</p>
            </div>
            <Button
              variant="outline"
              disabled={isFetching}
              onClick={() => void refetch()}
              aria-label="Retry inventory costs"
            >
              <RefreshCw className={`mr-2 h-4 w-4 ${isFetching ? "animate-spin" : ""}`} />
              {isFetching ? "Retrying…" : "Retry"}
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* 4 Compact Summary KPI Cards */}
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
            {/* KPI 1: On-Hand FIFO Valuation */}
            <Card>
              <CardContent className="pt-4 pb-4">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground">On-Hand FIFO Value</p>
                  <Boxes className="h-4 w-4 text-blue-600" />
                </div>
                <p className="mt-1.5 font-mono text-2xl font-bold">
                  {formatDashboardCents(data.summary.totalOnHandValueCents)}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {data.summary.totalOnHandBasePieces.toLocaleString()} total base units in stock
                </p>
              </CardContent>
            </Card>

            {/* KPI 2: Catalog Cost Coverage (Interactive Uncosted Filter) */}
            <Card
              onClick={() => {
                setStatusFilter((prev) => (prev === "uncosted" ? "all" : "uncosted"));
                setPage(0);
              }}
              className={`cursor-pointer transition-colors ${
                statusFilter === "uncosted"
                  ? "border-primary ring-1 ring-primary bg-primary/5"
                  : "hover:bg-muted/30"
              }`}
            >
              <CardContent className="pt-4 pb-4">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground">Cost Coverage</p>
                  <FileSpreadsheet className="h-4 w-4 text-muted-foreground" />
                </div>
                <p className="mt-1.5 font-mono text-2xl font-bold">
                  {data.summary.costedProducts}{" "}
                  <span className="text-base font-normal text-muted-foreground">
                    / {data.summary.totalProducts}
                  </span>
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {data.summary.uncostedProducts > 0
                    ? statusFilter === "uncosted"
                      ? `Showing ${data.summary.uncostedProducts} uncosted items (click to clear)`
                      : `${data.summary.uncostedProducts} legacy items need cost — click to filter`
                    : "All active catalog products costed"}
                </p>
              </CardContent>
            </Card>

            {/* KPI 3: Catalog Margin Spread */}
            <Card>
              <CardContent className="pt-4 pb-4">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground">
                    Avg Margin (Costed Items)
                  </p>
                  <TrendingUp className="h-4 w-4 text-emerald-600" />
                </div>
                <div className="mt-1.5 flex items-baseline gap-4">
                  <div>
                    <span className="text-[11px] text-muted-foreground block">Retail</span>
                    <span className="font-mono text-xl font-bold">
                      {formatBpsPercent(productSummaries.avgRetailBps)}
                    </span>
                  </div>
                  <div className="border-l pl-4">
                    <span className="text-[11px] text-muted-foreground block">
                      Lowest Member Tier
                    </span>
                    <span className="font-mono text-xl font-bold">
                      {formatBpsPercent(productSummaries.avgMinMemberBps)}
                    </span>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* KPI 4: Margin Floor Alerts */}
            <Card
              onClick={() => {
                setStatusFilter((prev) => (prev === "alerts" ? "all" : "alerts"));
                setPage(0);
              }}
              className={`cursor-pointer transition-colors ${
                statusFilter === "alerts"
                  ? "border-rose-500 ring-1 ring-rose-500 bg-rose-50/40 dark:bg-rose-950/20"
                  : productSummaries.alertProductIds.size > 0
                    ? "border-amber-300/80 hover:border-amber-400"
                    : "hover:bg-muted/30"
              }`}
            >
              <CardContent className="pt-4 pb-4">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground">
                    Below {floorPct}% Margin Floor
                  </p>
                  <ShieldAlert
                    className={`h-4 w-4 ${
                      productSummaries.alertProductIds.size > 0
                        ? "text-rose-600"
                        : "text-muted-foreground"
                    }`}
                  />
                </div>
                <p
                  className={`mt-1.5 font-mono text-2xl font-bold ${
                    productSummaries.alertProductIds.size > 0
                      ? "text-rose-600 dark:text-rose-400"
                      : "text-emerald-600"
                  }`}
                >
                  {productSummaries.alertProductIds.size}{" "}
                  <span className="font-sans text-sm font-normal text-muted-foreground">
                    items
                  </span>
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {statusFilter === "alerts"
                    ? "Showing low-margin items (click to clear)"
                    : "Click to filter items breaching floor"}
                </p>
              </CardContent>
            </Card>
          </div>

          {/* Search & Status Filter Bar */}
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={statusFilter === "all" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => {
                  setStatusFilter("all");
                  setPage(0);
                }}
              >
                All ({data.summary.totalProducts})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={statusFilter === "costed" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => {
                  setStatusFilter("costed");
                  setPage(0);
                }}
              >
                Costed ({data.summary.costedProducts})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={statusFilter === "uncosted" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => {
                  setStatusFilter("uncosted");
                  setPage(0);
                }}
              >
                Needs Cost ({data.summary.uncostedProducts})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={statusFilter === "alerts" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => {
                  setStatusFilter("alerts");
                  setPage(0);
                }}
              >
                Below {floorPct}% ({productSummaries.alertProductIds.size})
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[230px] flex-1 sm:w-72">
                <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(0);
                  }}
                  placeholder="Search SKU, product, or PO #..."
                  className="h-8 pl-8 text-xs sm:text-sm"
                />
              </div>

              <Select value={floorPct} onValueChange={setFloorPct}>
                <SelectTrigger
                  className="h-8 w-[132px] text-xs"
                  aria-label="Margin floor threshold"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="15">Floor: 15%</SelectItem>
                  <SelectItem value="20">Floor: 20%</SelectItem>
                  <SelectItem value="25">Floor: 25%</SelectItem>
                  <SelectItem value="30">Floor: 30%</SelectItem>
                  <SelectItem value="35">Floor: 35%</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* 6-Column Zero-Horizontal-Scroll Master Table */}
          <Card className="overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/40">
                  <TableHead>Product</TableHead>
                  <TableHead className="text-right">Cost (Unit / Pack / Case)</TableHead>
                  <TableHead className="text-right">Retail</TableHead>
                  <TableHead className="text-right">Member Tiers</TableHead>
                  <TableHead className="text-right hidden md:table-cell">On-Hand Stock</TableHead>
                  <TableHead className="text-right w-[130px]">Source</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleProducts.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="py-12 text-center text-muted-foreground">
                      No products match the current filter.
                    </TableCell>
                  </TableRow>
                ) : (
                  visibleProducts.map((product) => {
                    const summary = productSummaries.byProductId.get(product.productId);
                    const primary = summary?.primaryVariant ?? null;
                    const packVar = summary?.packVariant ?? null;
                    const caseVar = summary?.caseVariant ?? null;
                    const memberRange = summary?.memberRange;
                    const sourceKind = resolveCostSourceKind(product);
                    const isCosted =
                      product.basePieceTotalMills !== null && product.basePieceTotalMills > 0;

                    return (
                      <TableRow
                        key={product.productId}
                        onClick={() => openProductDrawer(product.productId, false)}
                        className="cursor-pointer hover:bg-muted/40 transition-colors"
                      >
                        {/* Col 1: Product & Cost Basis Tag */}
                        <TableCell className="py-3 max-w-[280px]">
                          <div className="font-medium text-sm leading-snug text-foreground">
                            {product.productName}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                            <span className="font-mono">{product.baseSku}</span>
                            {sourceKind === "po_landed" && (
                              <span className="rounded bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 px-1.5 py-0 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                PO Landed
                              </span>
                            )}
                            {sourceKind === "po_quote" && (
                              <span className="rounded bg-sky-50 dark:bg-sky-950/50 border border-sky-200 dark:border-sky-800 px-1.5 py-0 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                                PO Quote
                              </span>
                            )}
                            {sourceKind === "legacy_manual" && (
                              <span className="rounded bg-muted px-1.5 py-0 text-[10px] font-medium text-foreground">
                                Legacy
                              </span>
                            )}
                            {sourceKind === "unrecorded" && (
                              <span className="rounded bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 px-1.5 py-0 text-[10px] font-medium text-rose-700 dark:text-rose-300">
                                Needs Cost
                              </span>
                            )}
                          </div>
                        </TableCell>

                        {/* Col 2: Normalized Unit / Pack / Case Cost */}
                        <TableCell className="py-3 text-right align-top">
                          {isCosted ? (
                            <div className="inline-flex flex-col items-end gap-0.5 leading-tight">
                              <span className="font-mono text-xs sm:text-[13px] font-bold text-foreground">
                                {formatExactPieceMills(product.basePieceTotalMills)}{" "}
                                <span className="font-sans text-[11px] font-normal text-muted-foreground">
                                  / unit
                                </span>
                              </span>
                              <span className="font-mono text-[11px] text-muted-foreground">
                                {packVar && packVar.totalLandedCostMills !== null && (
                                  <span>
                                    Pack (×{packVar.unitsPerVariant}):{" "}
                                    <strong className="text-foreground font-medium">
                                      {formatDashboardMills(packVar.totalLandedCostMills)}
                                    </strong>
                                  </span>
                                )}
                                {packVar && caseVar && caseVar.totalLandedCostMills !== null && (
                                  <span> · </span>
                                )}
                                {caseVar && caseVar.totalLandedCostMills !== null && (
                                  <span>
                                    Case (×{caseVar.unitsPerVariant.toLocaleString()}):{" "}
                                    <strong className="text-foreground font-medium">
                                      {formatDashboardMills(caseVar.totalLandedCostMills)}
                                    </strong>
                                  </span>
                                )}
                              </span>
                            </div>
                          ) : (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 px-2.5 text-xs"
                              onClick={(e) => {
                                e.stopPropagation();
                                openProductDrawer(product.productId, true);
                              }}
                            >
                              <Plus className="mr-1 h-3 w-3" />
                              Set Cost
                            </Button>
                          )}
                        </TableCell>

                        {/* Col 3: Primary Selling Pack Retail Price & Margin */}
                        <TableCell className="py-3 text-right align-top">
                          {primary && primary.retail.priceCents !== null ? (
                            <div className="inline-flex flex-col items-end gap-0.5 leading-tight">
                              <div className="flex items-center gap-1.5">
                                <span className="font-mono text-xs sm:text-[13px] font-semibold">
                                  {formatDashboardCents(primary.retail.priceCents)}
                                </span>
                                {primary.retail.marginBps !== null && (
                                  <span
                                    className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold ${marginBadgeClass(
                                      primary.retail.marginBps,
                                      floorBps,
                                    )}`}
                                  >
                                    {formatBpsPercent(primary.retail.marginBps)}
                                  </span>
                                )}
                              </div>
                              <span className="text-[11px] text-muted-foreground">
                                per ×{primary.unitsPerVariant.toLocaleString()}
                              </span>
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </TableCell>

                        {/* Col 4: Single Member Tier Range Summary (Replaces 8+ Columns) */}
                        <TableCell className="py-3 text-right align-top">
                          {memberRange && memberRange.hasAnyPrice ? (
                            <div className="inline-flex flex-col items-end gap-0.5 leading-tight">
                              {memberRange.minMarginBps !== null &&
                              memberRange.maxMarginBps !== null ? (
                                <span
                                  className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold ${marginBadgeClass(
                                    memberRange.minMarginBps,
                                    floorBps,
                                  )}`}
                                >
                                  {memberRange.minMarginBps === memberRange.maxMarginBps
                                    ? formatBpsPercent(memberRange.minMarginBps)
                                    : `${formatBpsPercent(memberRange.minMarginBps)} – ${formatBpsPercent(memberRange.maxMarginBps)}`}
                                </span>
                              ) : (
                                <span className="font-mono text-xs font-medium">
                                  {formatDashboardCents(memberRange.minPriceCents)}
                                  {memberRange.maxPriceCents !== memberRange.minPriceCents &&
                                    ` – ${formatDashboardCents(memberRange.maxPriceCents)}`}
                                </span>
                              )}
                              <span className="font-mono text-[11px] text-muted-foreground">
                                Low: {formatDashboardCents(memberRange.minPriceCents)}
                                {memberRange.minTierLabel ? ` (${memberRange.minTierLabel})` : ""}
                              </span>
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </TableCell>

                        {/* Col 5: Normalized On-Hand Base Units & FIFO Value */}
                        <TableCell className="py-3 text-right align-top hidden md:table-cell">
                          <div className="inline-flex flex-col items-end gap-0.5 leading-tight">
                            <span className="font-mono text-xs sm:text-[13px] font-semibold">
                              {isCosted || product.onHandBasePieces === 0
                                ? formatDashboardCents(product.onHandValueCents)
                                : "Unvalued"}
                            </span>
                            <span className="font-mono text-[11px] text-muted-foreground">
                              {product.onHandBasePieces.toLocaleString()} units
                            </span>
                          </div>
                        </TableCell>

                        {/* Col 6: Source PO Link + Drawer Chevron */}
                        <TableCell className="py-3 text-right align-middle">
                          <div className="inline-flex items-center justify-end gap-2">
                            {product.latestPoId ? (
                              <Link
                                href={`/purchase-orders/${product.latestPoId}`}
                                onClick={(e) => e.stopPropagation()}
                                className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50/70 px-1.5 py-0.5 font-mono text-[11px] font-medium text-blue-700 hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-300"
                              >
                                {product.latestPoNumber ?? `PO #${product.latestPoId}`}
                                <ExternalLink className="h-2.5 w-2.5" />
                              </Link>
                            ) : (
                              <span className="text-[11px] text-muted-foreground">
                                {isCosted ? "Manual" : "—"}
                              </span>
                            )}
                            <ChevronRight className="h-4 w-4 text-muted-foreground" />
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>

            {/* Pagination Footer */}
            {filteredProducts.length > PAGE_SIZE && (
              <div className="flex items-center justify-between border-t px-4 py-2.5 text-xs text-muted-foreground">
                <span>
                  Showing {safePage * PAGE_SIZE + 1}–
                  {Math.min((safePage + 1) * PAGE_SIZE, filteredProducts.length)} of{" "}
                  {filteredProducts.length} products
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    disabled={safePage === 0}
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                  >
                    Previous
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    disabled={safePage + 1 >= totalPages}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </Card>
        </>
      )}

      {/* Right-Side Vertical Detail Drawer */}
      <ProductCostDetailSheet
        product={selectedProduct}
        plans={plans}
        floorBps={floorBps}
        autoFocusCostEditor={autoFocusCostEditor}
        onClose={() => {
          setSelectedProductId(null);
          setAutoFocusCostEditor(false);
        }}
      />

      {/* Legacy & Bulk Spreadsheet Upload Modal */}
      <LegacyCostUploadDialog
        open={showUploadDialog}
        onOpenChange={setShowUploadDialog}
        uncostedCount={data?.summary.uncostedProducts ?? 0}
      />

      {/* Order COGS Lookup Modal */}
      <OrderCogsLookupDialog open={showOrderLookup} onOpenChange={setShowOrderLookup} />
    </div>
  );
}
