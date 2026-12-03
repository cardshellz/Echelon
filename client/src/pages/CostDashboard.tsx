import React, { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearch } from "wouter";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileSpreadsheet,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Ship,
} from "lucide-react";
import {
  parseUnitEconomicsReport,
  type UnitEconomicsLotRow,
  type UnitEconomicsProductRow,
  type UnitEconomicsReport,
} from "@shared/inventory/unit-economics-report";
import { costReportErrorMessage, readCostReport } from "@/lib/cost-report-read";
import {
  formatDashboardCents,
  formatDashboardMills,
  parseDashboardRecostInput,
} from "@/lib/cost-dashboard-money";
import { useToast } from "@/hooks/use-toast";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  formatExactPieceMills,
  pickPackAndCaseVariants,
  resolveCostSourceKind,
} from "@/features/inventory/unit-economics-display";
import { LegacyCostUploadDialog } from "@/features/inventory/LegacyCostUploadDialog";

type CostFilter = "all" | "costed" | "uncosted" | "po" | "legacy";

const PAGE_SIZE = 50;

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

function getZeroCostLotStats(product: UnitEconomicsProductRow): {
  zeroCostLotCount: number;
  zeroCostBasePieces: number;
} {
  if (
    typeof product.zeroCostLotCount === "number" &&
    typeof product.zeroCostBasePieces === "number"
  ) {
    return {
      zeroCostLotCount: product.zeroCostLotCount,
      zeroCostBasePieces: product.zeroCostBasePieces,
    };
  }
  let zeroCostLotCount = 0;
  let zeroCostBasePieces = 0;
  for (const l of product.lots) {
    if (l.totalPerPieceMills === 0) {
      zeroCostLotCount += 1;
      zeroCostBasePieces += l.qtyOnHand * l.unitsPerVariant;
    }
  }
  return { zeroCostLotCount, zeroCostBasePieces };
}

export default function CostDashboard() {
  const searchStr = useSearch();

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<CostFilter>("all");
  const [page, setPage] = useState(0);
  const [expandedProductId, setExpandedProductId] = useState<number | null>(() => {
    const raw = new URLSearchParams(searchStr).get("productId");
    const parsed = raw ? Number(raw) : NaN;
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  });
  const [focusEditorProductId, setFocusEditorProductId] = useState<number | null>(null);
  const [showUploadDialog, setShowUploadDialog] = useState(false);
  const [recostLot, setRecostLot] = useState<UnitEconomicsLotRow | null>(null);

  useEffect(() => {
    const prodParam = new URLSearchParams(searchStr).get("productId");
    if (prodParam) {
      const parsed = Number(prodParam);
      if (Number.isInteger(parsed) && parsed > 0) {
        setExpandedProductId(parsed);
      }
    }
  }, [searchStr]);

  const { data, isLoading, isError, error, isFetching, refetch } = useQuery<UnitEconomicsReport>({
    queryKey: ["/api/cogs/unit-margins"],
    queryFn: ({ signal }) =>
      readCostReport("/api/cogs/unit-margins", parseUnitEconomicsReport, signal),
    meta: { handlesLoadError: true },
  });

  const products = data?.products ?? [];

  const counts = useMemo(() => {
    let poLanded = 0;
    let poQuote = 0;
    let legacyManual = 0;
    let needsCostTotal = 0;
    for (const p of products) {
      const kind = resolveCostSourceKind(p);
      const { zeroCostLotCount } = getZeroCostLotStats(p);
      if (kind === "unrecorded" || zeroCostLotCount > 0) {
        needsCostTotal += 1;
      }
      if (kind === "po_landed") poLanded += 1;
      else if (kind === "po_quote") poQuote += 1;
      else if (kind === "legacy_manual") legacyManual += 1;
    }
    return {
      poLanded,
      poQuote,
      poTotal: poLanded + poQuote,
      legacyManual,
      needsCostTotal,
    };
  }, [products]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      const kind = resolveCostSourceKind(p);
      const isCosted = kind !== "unrecorded";
      const { zeroCostLotCount } = getZeroCostLotStats(p);
      const needsCost = !isCosted || zeroCostLotCount > 0;
      if (filter === "costed" && !isCosted) return false;
      if (filter === "uncosted" && !needsCost) return false;
      if (filter === "po" && kind !== "po_landed" && kind !== "po_quote") return false;
      if (filter === "legacy" && kind !== "legacy_manual") return false;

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
            (l.locationCode ?? "").toLowerCase().includes(q) ||
            (l.poNumber ?? "").toLowerCase().includes(q) ||
            (l.shipmentNumber ?? "").toLowerCase().includes(q),
        )
      ) {
        return true;
      }
      return false;
    });
  }, [products, search, filter]);

  const totalPages = Math.max(1, Math.ceil(filteredProducts.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const visibleProducts = filteredProducts.slice(
    safePage * PAGE_SIZE,
    (safePage + 1) * PAGE_SIZE,
  );

  function toggleProductRow(productId: number, autoEdit = false) {
    if (expandedProductId === productId && !autoEdit) {
      setExpandedProductId(null);
      setFocusEditorProductId(null);
    } else {
      setExpandedProductId(productId);
      setFocusEditorProductId(autoEdit ? productId : null);
    }
  }

  return (
    <div className="space-y-5">
      {/* Page Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Inventory Costs</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Landed cost per unit, pack, and case, warehouse FIFO valuation, and source POs
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" asChild>
            <Link href="/channels/prices">
              Channel Prices &amp; Guardrails
              <ExternalLink className="ml-1.5 h-3.5 w-3.5" />
            </Link>
          </Button>
          <Button type="button" size="sm" onClick={() => setShowUploadDialog(true)}>
            <FileSpreadsheet className="mr-1.5 h-4 w-4" />
            Upload Cost Spreadsheet (CSV)
          </Button>
        </div>
      </div>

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
          {/* 3 Pure-Cost KPI Summary Cards */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Card>
              <CardContent className="pt-4 pb-4">
                <p className="text-xs font-medium text-muted-foreground">Total On-Hand FIFO Value</p>
                <p className="mt-1.5 font-mono text-2xl font-bold">
                  {formatDashboardCents(data.summary.totalOnHandValueCents)}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {data.summary.totalOnHandBasePieces.toLocaleString()} base units across active warehouse lots
                </p>
              </CardContent>
            </Card>

            <Card
              onClick={() => {
                setFilter((prev) => (prev === "uncosted" ? "all" : "uncosted"));
                setPage(0);
              }}
              className={`cursor-pointer transition-colors ${
                filter === "uncosted"
                  ? "border-primary ring-1 ring-primary bg-primary/5"
                  : "hover:bg-muted/30"
              }`}
            >
              <CardContent className="pt-4 pb-4">
                <p className="text-xs font-medium text-muted-foreground">Costed Catalog Coverage</p>
                <p className="mt-1.5 font-mono text-2xl font-bold">
                  {data.summary.costedProducts}{" "}
                  <span className="text-base font-normal text-muted-foreground">
                    / {data.summary.totalProducts} products
                  </span>
                </p>
                <p className="mt-1 text-xs text-primary font-medium">
                  {data.summary.uncostedProducts > 0
                    ? filter === "uncosted"
                      ? `Showing ${data.summary.uncostedProducts} uncosted items (click to clear)`
                      : `${data.summary.uncostedProducts} pre-PO items need cost — click to filter →`
                    : "All active catalog products costed"}
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="pt-4 pb-4">
                <p className="text-xs font-medium text-muted-foreground">Cost Source Breakdown</p>
                <div className="mt-2 flex items-baseline gap-5">
                  <div>
                    <span className="block text-[11px] text-muted-foreground">PO Landed</span>
                    <span className="font-mono text-lg font-bold text-emerald-700 dark:text-emerald-400">
                      {counts.poLanded}
                    </span>
                  </div>
                  <div className="border-l pl-4">
                    <span className="block text-[11px] text-muted-foreground">PO Quote</span>
                    <span className="font-mono text-lg font-bold text-sky-700 dark:text-sky-400">
                      {counts.poQuote}
                    </span>
                  </div>
                  <div className="border-l pl-4">
                    <span className="block text-[11px] text-muted-foreground">Legacy Manual</span>
                    <span className="font-mono text-lg font-bold text-foreground">
                      {counts.legacyManual}
                    </span>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Filter Pills & Search Input */}
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={filter === "all" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => {
                  setFilter("all");
                  setPage(0);
                }}
              >
                All ({data.summary.totalProducts})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={filter === "costed" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => {
                  setFilter("costed");
                  setPage(0);
                }}
              >
                Costed ({data.summary.costedProducts})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={filter === "uncosted" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => {
                  setFilter("uncosted");
                  setPage(0);
                }}
              >
                Needs Cost ({counts.needsCostTotal})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={filter === "po" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => {
                  setFilter("po");
                  setPage(0);
                }}
              >
                PO Backed ({counts.poTotal})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={filter === "legacy" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => {
                  setFilter("legacy");
                  setPage(0);
                }}
              >
                Legacy Manual ({counts.legacyManual})
              </Button>
            </div>

            <div className="relative min-w-[240px] sm:w-72">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(0);
                }}
                placeholder="Search SKU, product name, PO #, or Lot #..."
                className="h-8 pl-8 text-xs sm:text-sm"
              />
            </div>
          </div>

          {/* Pure 7-Column Inventory Costs Master Table */}
          <Card className="overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/40">
                  <TableHead>Product</TableHead>
                  <TableHead className="text-right">Cost / Unit</TableHead>
                  <TableHead className="text-right">Cost / Pack</TableHead>
                  <TableHead className="text-right">Cost / Case</TableHead>
                  <TableHead className="text-right">On-Hand Units</TableHead>
                  <TableHead className="text-right">Total Value</TableHead>
                  <TableHead className="text-right w-[140px]">Source</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleProducts.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className="py-12 text-center text-muted-foreground">
                      No products match the current filter.
                    </TableCell>
                  </TableRow>
                ) : (
                  visibleProducts.map((product) => {
                    const isOpen = expandedProductId === product.productId;
                    const sourceKind = resolveCostSourceKind(product);
                    const isCosted = sourceKind !== "unrecorded";
                    const { zeroCostLotCount } = getZeroCostLotStats(product);
                    const { packVariant, caseVariant } = pickPackAndCaseVariants(product);

                    return (
                      <React.Fragment key={product.productId}>
                        <TableRow
                          onClick={() => toggleProductRow(product.productId, false)}
                          className={`cursor-pointer transition-colors ${
                            isOpen ? "bg-blue-50/40 dark:bg-blue-950/20" : "hover:bg-muted/40"
                          }`}
                        >
                          {/* Col 1: Product */}
                          <TableCell className="py-3.5">
                            <div className="flex items-start gap-2">
                              <span className="mt-0.5 text-muted-foreground">
                                {isOpen ? (
                                  <ChevronDown className="h-4 w-4 text-primary" />
                                ) : (
                                  <ChevronRight className="h-4 w-4" />
                                )}
                              </span>
                              <div>
                                <div className="font-semibold text-[13px] text-foreground leading-snug">
                                  {product.productName}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                  <span className="font-mono">{product.baseSku}</span>
                                  {sourceKind === "po_landed" && !product.hasLandedPending && (
                                    <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0 text-[10px] font-medium text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300">
                                      PO Landed
                                    </span>
                                  )}
                                  {sourceKind === "po_landed" && product.hasLandedPending && (
                                    <span className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0 text-[10px] font-medium text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950/50 dark:text-indigo-300">
                                      PO + Est. Freight
                                    </span>
                                  )}
                                  {sourceKind === "po_quote" && (
                                    <span className="rounded border border-sky-200 bg-sky-50 px-1.5 py-0 text-[10px] font-medium text-sky-700 dark:border-sky-800 dark:bg-sky-950/50 dark:text-sky-300">
                                      PO Quote
                                    </span>
                                  )}
                                  {sourceKind === "legacy_manual" && (
                                    <span className="rounded border bg-muted px-1.5 py-0 text-[10px] font-medium text-foreground">
                                      Legacy
                                    </span>
                                  )}
                                  {sourceKind === "unrecorded" && (
                                    <span className="rounded border border-rose-200 bg-rose-50 px-1.5 py-0 text-[10px] font-semibold text-rose-700 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-300">
                                      Needs Cost
                                    </span>
                                  )}
                                  {isCosted && zeroCostLotCount > 0 && (
                                    <span className="rounded border border-amber-300 bg-amber-50 px-1.5 py-0 text-[10px] font-semibold text-amber-800 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
                                      {zeroCostLotCount} $0 lot{zeroCostLotCount === 1 ? "" : "s"}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>
                          </TableCell>

                          {/* Col 2: Cost / Unit */}
                          <TableCell className="py-3.5 text-right align-middle">
                            {isCosted ? (
                              <span className="font-mono text-[13px] font-bold text-foreground">
                                {formatExactPieceMills(product.basePieceTotalMills)}
                              </span>
                            ) : (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="h-7 px-2.5 text-xs"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleProductRow(product.productId, true);
                                }}
                              >
                                <Plus className="mr-1 h-3 w-3" />
                                Set Cost
                              </Button>
                            )}
                          </TableCell>

                          {/* Col 3: Cost / Pack */}
                          <TableCell className="py-3.5 text-right align-middle">
                            {isCosted && packVariant && packVariant.totalLandedCostMills !== null ? (
                              <div className="leading-tight">
                                <div className="font-mono text-[13px] font-medium text-foreground">
                                  {formatDashboardMills(packVariant.totalLandedCostMills)}
                                </div>
                                <div className="font-mono text-[11px] text-muted-foreground">
                                  ×{packVariant.unitsPerVariant.toLocaleString()}
                                </div>
                              </div>
                            ) : (
                              <span className="text-xs text-muted-foreground/50">—</span>
                            )}
                          </TableCell>

                          {/* Col 4: Cost / Case */}
                          <TableCell className="py-3.5 text-right align-middle">
                            {isCosted && caseVariant && caseVariant.totalLandedCostMills !== null ? (
                              <div className="leading-tight">
                                <div className="font-mono text-[13px] font-medium text-foreground">
                                  {formatDashboardMills(caseVariant.totalLandedCostMills)}
                                </div>
                                <div className="font-mono text-[11px] text-muted-foreground">
                                  ×{caseVariant.unitsPerVariant.toLocaleString()}
                                </div>
                              </div>
                            ) : (
                              <span className="text-xs text-muted-foreground/50">—</span>
                            )}
                          </TableCell>

                          {/* Col 5: On-Hand Units */}
                          <TableCell className="py-3.5 text-right align-middle font-mono text-[13px] text-foreground">
                            {product.onHandBasePieces.toLocaleString()}
                          </TableCell>

                          {/* Col 6: Total Value */}
                          <TableCell className="py-3.5 text-right align-middle">
                            <span
                              className={`font-mono text-[13px] font-semibold ${
                                !isCosted && product.onHandBasePieces > 0
                                  ? "text-amber-700 dark:text-amber-400"
                                  : "text-foreground"
                              }`}
                            >
                              {isCosted || product.onHandBasePieces === 0
                                ? formatDashboardCents(product.onHandValueCents)
                                : "Unvalued"}
                            </span>
                          </TableCell>

                          {/* Col 7: Source */}
                          <TableCell className="py-3.5 text-right align-middle">
                            {product.latestPoId ? (
                              <Link
                                href={`/purchase-orders/${product.latestPoId}`}
                                onClick={(e) => e.stopPropagation()}
                                className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50/70 px-2 py-0.5 font-mono text-[11px] font-medium text-blue-700 hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-300"
                              >
                                {product.latestPoNumber ?? `PO #${product.latestPoId}`}
                                <ExternalLink className="h-3 w-3" />
                              </Link>
                            ) : (
                              <span className="text-xs text-muted-foreground">
                                {isCosted ? "Legacy" : "—"}
                              </span>
                            )}
                          </TableCell>
                        </TableRow>

                        {/* Inline Expandable Pure-Cost Detail Row */}
                        {isOpen && (
                          <TableRow className="bg-muted/20 hover:bg-muted/20">
                            <TableCell colSpan={7} className="p-0">
                              <InlineProductCostDetail
                                product={product}
                                autoFocusEditor={focusEditorProductId === product.productId}
                                onRecostLot={(lot) => setRecostLot(lot)}
                              />
                            </TableCell>
                          </TableRow>
                        )}
                      </React.Fragment>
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

      {/* Upload Legacy Cost Spreadsheet Modal */}
      <LegacyCostUploadDialog
        open={showUploadDialog}
        onOpenChange={setShowUploadDialog}
        uncostedCount={counts.needsCostTotal}
      />

      {/* Single Lot Recost Dialog */}
      {recostLot && (
        <SingleLotRecostDialog lot={recostLot} onClose={() => setRecostLot(null)} />
      )}
    </div>
  );
}

function InlineProductCostDetail({
  product,
  autoFocusEditor,
  onRecostLot,
}: {
  product: UnitEconomicsProductRow;
  autoFocusEditor: boolean;
  onRecostLot: (lot: UnitEconomicsLotRow) => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const sourceKind = resolveCostSourceKind(product);
  const isUncosted = sourceKind === "unrecorded";
  const { zeroCostLotCount, zeroCostBasePieces } = getZeroCostLotStats(product);

  const [editingLegacy, setEditingLegacy] = useState(isUncosted || autoFocusEditor);
  const [unitCostInput, setUnitCostInput] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setEditingLegacy(isUncosted || autoFocusEditor);
  }, [isUncosted, autoFocusEditor, product.productId]);

  const { packVariant, caseVariant } = pickPackAndCaseVariants(product);
  const parsedInput = parseDashboardRecostInput(unitCostInput);

  async function saveUnitCost() {
    if (!parsedInput.valid || parsedInput.perPieceMills <= 0) return;
    setSaving(true);
    try {
      const res = await fetch(`/api/cogs/products/${product.productId}/legacy-cost`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          costPerUnit: unitCostInput.trim(),
          reason: "manual_legacy_unit_cost",
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Failed to save unit cost");
      }
      toast({
        title: "Unit cost saved",
        description: `${product.productName}: updated unit, pack, and case costs.`,
      });
      await queryClient.invalidateQueries({ queryKey: ["/api/cogs/unit-margins"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/cogs/valuation"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/cogs/lots"] });
      setEditingLegacy(false);
      setUnitCostInput("");
    } catch (err: unknown) {
      toast({
        title: "Could not save unit cost",
        description: err instanceof Error ? err.message : "Verify the amount and try again.",
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="border-l-4 border-primary px-6 py-4 space-y-3">
      {/* Inline Legacy / Pre-PO Unit Cost Input */}
      {editingLegacy ? (
        <div className="rounded-lg border bg-background p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="text-xs font-semibold text-foreground">
                {product.latestPoId && zeroCostLotCount > 0
                  ? `Set Cost per Base Unit ($) for ${zeroCostLotCount} Pre-PO $0 Lot${zeroCostLotCount === 1 ? "" : "s"}`
                  : "Set Pre-PO / Legacy Cost per Base Unit ($)"}
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {product.latestPoId && zeroCostLotCount > 0 ? (
                  <>
                    Applies to {zeroCostLotCount} pre-PO $0 lot
                    {zeroCostLotCount === 1 ? "" : "s"} ({zeroCostBasePieces.toLocaleString()}{" "}
                    units) and leaves PO-costed lots untouched.
                  </>
                ) : (
                  <>
                    Automatically calculates Pack
                    {packVariant ? ` (×${packVariant.unitsPerVariant})` : ""} &amp; Case
                    {caseVariant ? ` (×${caseVariant.unitsPerVariant.toLocaleString()})` : ""} costs
                    and values all {product.onHandBasePieces.toLocaleString()} on-hand units.
                  </>
                )}
              </p>
            </div>

            <div className="flex items-center gap-2">
              <Input
                type="text"
                inputMode="decimal"
                placeholder="e.g. 0.0380"
                value={unitCostInput}
                onChange={(e) => setUnitCostInput(e.target.value)}
                className="h-8 w-36 font-mono text-xs"
                autoFocus={autoFocusEditor}
              />
              <Button
                type="button"
                size="sm"
                className="h-8 text-xs"
                disabled={!parsedInput.valid || parsedInput.perPieceMills <= 0 || saving}
                onClick={() => void saveUnitCost()}
              >
                <Check className="mr-1 h-3.5 w-3.5" />
                {saving ? "Saving…" : "Save Unit Cost"}
              </Button>
              {!isUncosted && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 text-xs"
                  onClick={() => setEditingLegacy(false)}
                >
                  Cancel
                </Button>
              )}
            </div>
          </div>

          {parsedInput.valid && parsedInput.perPieceMills > 0 ? (
            <p className="font-mono text-xs text-muted-foreground">
              Unit:{" "}
              <strong className="text-foreground">
                {formatExactPieceMills(parsedInput.perPieceMills)}
              </strong>
              {packVariant && (
                <>
                  {" "}
                  · Pack (×{packVariant.unitsPerVariant}):{" "}
                  <strong className="text-foreground">
                    {formatDashboardMills(parsedInput.perPieceMills * packVariant.unitsPerVariant)}
                  </strong>
                </>
              )}
              {caseVariant && (
                <>
                  {" "}
                  · Case (×{caseVariant.unitsPerVariant.toLocaleString()}):{" "}
                  <strong className="text-foreground">
                    {formatDashboardMills(parsedInput.perPieceMills * caseVariant.unitsPerVariant)}
                  </strong>
                </>
              )}
            </p>
          ) : !parsedInput.valid && parsedInput.error ? (
            <p role="alert" className="text-xs text-destructive">
              {parsedInput.error}
            </p>
          ) : parsedInput.valid && parsedInput.perPieceMills === 0 ? (
            <p role="alert" className="text-xs text-destructive">
              Cost per unit must be greater than $0.0000.
            </p>
          ) : null}
        </div>
      ) : (
        /* Landed Cost Formula Strip */
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-background px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-4">
            <span>
              Supplier Quote:{" "}
              <strong className="font-mono text-foreground">
                {formatExactPieceMills(product.basePieceQuoteMills)}
              </strong>{" "}
              / unit
            </span>
            <span className="text-muted-foreground">+</span>
            <span>
              Inbound Freight &amp; Duty:{" "}
              <strong className="font-mono text-foreground">
                {formatExactPieceMills(product.basePieceLandedAddMills)}
              </strong>{" "}
              / unit
            </span>
            <span className="text-muted-foreground">=</span>
            <span>
              True Landed Cost:{" "}
              <strong className="font-mono text-emerald-700 dark:text-emerald-400">
                {formatExactPieceMills(product.basePieceTotalMills)}
              </strong>{" "}
              / unit
            </span>
          </div>

          {(!product.latestPoId || zeroCostLotCount > 0) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-primary"
              onClick={() => setEditingLegacy(true)}
            >
              <Pencil className="mr-1 h-3 w-3" />
              {product.latestPoId && zeroCostLotCount > 0
                ? `Set Cost for ${zeroCostLotCount} $0 Lot${zeroCostLotCount === 1 ? "" : "s"}`
                : "Edit Legacy Cost"}
            </Button>
          )}
        </div>
      )}

      {/* Active FIFO Cost Layers Table */}
      {product.lots.length > 0 ? (
        <div className="rounded-lg border bg-background overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/30">
                <TableHead className="text-xs">FIFO Lot #</TableHead>
                <TableHead className="text-xs">Bin Location</TableHead>
                <TableHead className="text-xs">Stored UOM</TableHead>
                <TableHead className="text-xs">Received</TableHead>
                <TableHead className="text-xs text-right">Quote / Unit</TableHead>
                <TableHead className="text-xs text-right">Freight / Unit</TableHead>
                <TableHead className="text-xs text-right">Landed / Unit</TableHead>
                <TableHead className="text-xs text-right">Landed / Stored UOM</TableHead>
                <TableHead className="text-xs text-right">Remaining Stock</TableHead>
                <TableHead className="text-xs">PO / Shipment</TableHead>
                <TableHead className="text-xs text-right w-12"></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {product.lots.map((lot) => (
                <TableRow key={lot.lotId}>
                  <TableCell className="py-2.5 font-mono text-xs font-medium">
                    {lot.lotNumber}
                  </TableCell>
                  <TableCell className="py-2.5 text-xs">
                    {lot.locationCode ? (
                      <div className="inline-flex items-center gap-1.5">
                        <span className="font-mono font-medium text-foreground">
                          {lot.locationCode}
                        </span>
                        {lot.locationType && (
                          <span className="rounded bg-muted px-1 py-0 text-[10px] text-muted-foreground">
                            {lot.locationType}
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="py-2.5 text-xs">
                    <span className="font-mono">{lot.variantSku}</span>{" "}
                    <span className="text-muted-foreground">
                      (×{lot.unitsPerVariant.toLocaleString()})
                    </span>
                  </TableCell>
                  <TableCell className="py-2.5 text-xs text-muted-foreground">
                    {formatShortDate(lot.receivedAt)}
                  </TableCell>
                  <TableCell className="py-2.5 text-right font-mono text-xs">
                    {formatExactPieceMills(lot.quotePerPieceMills)}
                  </TableCell>
                  <TableCell className="py-2.5 text-right font-mono text-xs">
                    <div className="inline-flex items-center justify-end gap-1">
                      <span>{formatExactPieceMills(lot.landedAddPerPieceMills)}</span>
                      {lot.costProvisional && lot.landedAddPerPieceMills > 0 && (
                        <span
                          className="rounded border border-indigo-200 bg-indigo-50 px-1 py-0 font-sans text-[9px] font-medium text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950/50 dark:text-indigo-300"
                          title="Provisional freight — shipment costing is still open"
                        >
                          Est.
                        </span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="py-2.5 text-right font-mono text-xs font-bold">
                    {formatExactPieceMills(lot.totalPerPieceMills)}
                  </TableCell>
                  <TableCell className="py-2.5 text-right font-mono text-xs text-muted-foreground">
                    {formatDashboardMills(lot.totalPerLotUnitMills)}
                  </TableCell>
                  <TableCell className="py-2.5 text-right font-mono text-xs">
                    {lot.qtyOnHand.toLocaleString()} (
                    {(lot.qtyOnHand * lot.unitsPerVariant).toLocaleString()} units)
                  </TableCell>
                  <TableCell className="py-2.5 text-xs">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {lot.purchaseOrderId ? (
                        <Link
                          href={`/purchase-orders/${lot.purchaseOrderId}`}
                          className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50/70 px-2 py-0.5 font-mono text-[11px] font-medium text-blue-700 hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-300"
                        >
                          {lot.poNumber ?? `PO #${lot.purchaseOrderId}`}
                          <ExternalLink className="h-3 w-3" />
                        </Link>
                      ) : (
                        <span className="text-muted-foreground">Legacy Manual</span>
                      )}
                      {lot.inboundShipmentId && (
                        <Link
                          href={
                            lot.costProvisional
                              ? `/shipments/${lot.inboundShipmentId}?tab=allocation`
                              : `/shipments/${lot.inboundShipmentId}`
                          }
                          className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] font-medium ${
                            lot.costProvisional
                              ? "border-amber-300 bg-amber-50/80 text-amber-800 hover:bg-amber-100 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-300"
                              : "border-emerald-200 bg-emerald-50/70 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300"
                          }`}
                        >
                          <Ship className="h-3 w-3" />
                          {lot.shipmentNumber ?? `SHP #${lot.inboundShipmentId}`}
                          {lot.costProvisional && (
                            <span className="font-sans text-[10px]">· Open</span>
                          )}
                          <ExternalLink className="h-3 w-3" />
                        </Link>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="py-2.5 text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      title="Recost this lot"
                      onClick={() => onRecostLot(lot)}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : (
        !isUncosted && (
          <p className="text-xs text-muted-foreground px-1">
            No active warehouse FIFO lots on hand — cost is stored on the catalog variants.
          </p>
        )
      )}
    </div>
  );
}

function SingleLotRecostDialog({
  lot,
  onClose,
}: {
  lot: UnitEconomicsLotRow;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [perPiece, setPerPiece] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const input = parseDashboardRecostInput(perPiece);

  async function save() {
    if (!input.valid) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/cogs/lots/${lot.lotId}/recost`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cost_per_piece: input.dollars,
          reason: reason.trim() || "manual_lot_correction",
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Recost failed");
      toast({
        title: "Lot recosted",
        description: `${lot.variantSku} ${lot.lotNumber}: cost correction saved.`,
      });
      await queryClient.invalidateQueries({ queryKey: ["/api/cogs/unit-margins"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/cogs/lots"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/cogs/valuation"] });
      onClose();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Recost failed";
      toast({
        title: "Error",
        description: `${message}. Refresh the lot and verify its recorded cost before trying again.`,
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Recost Lot {lot.lotNumber}</DialogTitle>
          <DialogDescription>
            {lot.variantSku} (×{lot.unitsPerVariant.toLocaleString()}) · current{" "}
            {formatExactPieceMills(lot.totalPerPieceMills)}/unit. Existing packaging and freight
            add-ons are retained.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label className="text-xs">Product cost per 1 base unit ($)</Label>
            <Input
              type="text"
              inputMode="decimal"
              value={perPiece}
              placeholder="0.0000"
              onChange={(e) => setPerPiece(e.target.value)}
              autoFocus
            />
            {input.valid ? (
              <p className="mt-1 text-xs text-muted-foreground">
                Entered product cost per unit:{" "}
                <span className="font-mono font-medium">
                  {formatExactPieceMills(input.perPieceMills)}
                </span>
              </p>
            ) : (
              input.error && (
                <p role="alert" className="mt-1 text-xs text-destructive">
                  {input.error}
                </p>
              )
            )}
          </div>
          <div>
            <Label className="text-xs">Reason</Label>
            <Input
              value={reason}
              placeholder="e.g. supplier invoice correction"
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => void save()} disabled={!input.valid || busy}>
            {busy ? "Saving…" : "Recost lot"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
