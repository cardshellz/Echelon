import { readIntegerCents, centsToMills, dollarsToMills, millsToCents } from "@shared/utils/money";
import React, { useState, useMemo, useEffect } from "react";
import { Link, useSearch } from "wouter";
import { HistoricalCostAdjustments } from "@/features/purchasing/HistoricalCostAdjustments";
import { UnitEconomicsSection } from "@/features/inventory/UnitEconomicsSection";
import { useInventoryQuantityCapabilities } from "@/hooks/use-inventory-quantity-capabilities";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  DollarSign,
  Package,
  AlertTriangle,
  Search,
  ChevronDown,
  ChevronRight,
  Plus,
  Upload,
  Download,
  Pencil,
  Trash2,
  TrendingUp,
  Layers,
  ArrowUpDown,
  RefreshCw,
  Percent,
  ArrowRight,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { filterActionableWarehouseLocations } from "@/lib/warehouse-locations";
import {
  parseCostLotsReport,
  parseInventoryValuationReport,
  type CostLotReport,
} from "@shared/inventory/cost-report-read";
import { costReportErrorMessage, readCostReport } from "@/lib/cost-report-read";
import {
  OrderCOGSResponseError,
  parseOrderCOGSReport,
  unsupportedOrderCOGSCurrencySchema,
  type OrderCOGSResult,
} from "@shared/inventory/order-cogs-report";
import {
  formatDashboardCents,
  formatDashboardMills,
  formatDashboardLotCost,
  formatDashboardLotValue,
  parseDashboardRecostInput,
} from "@/lib/cost-dashboard-money";

// ─── Helpers ────────────────────────────────────────────────────────

const RECORDED_LOT_UNITS_NOTE = "Quantities and unit costs are shown in recorded lot units. Pack sizes may differ; these values are not normalized to base pieces.";

function formatDate(d: string | null | undefined): string {
  if (!d) return "—";
  try {
    return new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  } catch {
    return d;
  }
}

function formatPct(pct: number): string {
  return `${pct.toFixed(1)}%`;
}

function isLandedPendingLot(lot: any): boolean {
  return Number(lot?.cost_provisional || 0) === 1 && Boolean(lot?.inbound_shipment_id);
}

function parseManualCostInput(raw: string, fieldLabel: string): { cents: number; mills: number } {
  const cleaned = raw.trim().replace(/[$,\s]/g, "");
  if (cleaned.includes(".")) {
    // Decimal input (e.g. "0.0120" or "0.0038") is parsed as exact 4-decimal USD mills.
    const mills = dollarsToMills(cleaned);
    return { cents: millsToCents(mills), mills };
  }
  // Whole-integer input preserves the legacy integer-cents contract.
  const cents = readIntegerCents(cleaned, fieldLabel);
  return { cents, mills: centsToMills(cents) };
}

// ─── Main Component ─────────────────────────────────────────────────

export default function CostDashboard() {
  const searchStr = useSearch();
  const [activeTab, setActiveTab] = useState(() => {
    const requested = new URLSearchParams(searchStr).get("tab");
    return requested || "valuation";
  });
  const [focusedProductId, setFocusedProductId] = useState<number | null>(() => {
    const raw = new URLSearchParams(searchStr).get("productId");
    const parsed = raw ? Number(raw) : NaN;
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  });
  const [explorerSeedSearch, setExplorerSeedSearch] = useState<string>("");
  const { toast } = useToast();

  useEffect(() => {
    const params = new URLSearchParams(searchStr);
    const tabParam = params.get("tab");
    if (tabParam) {
      setActiveTab(tabParam);
    }
    const prodParam = params.get("productId");
    if (prodParam) {
      const parsed = Number(prodParam);
      if (Number.isInteger(parsed) && parsed > 0) {
        setFocusedProductId(parsed);
      }
    }
  }, [searchStr]);

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Inventory Cost Dashboard</h1>
        <p className="text-muted-foreground mt-1">
          FIFO cost tracking, unit &amp; membership tier margins, valuation, and COGS drill-down
        </p>
      </div>

      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList className="grid h-auto w-full grid-cols-2 gap-1 sm:grid-cols-4 lg:w-auto lg:inline-grid lg:grid-cols-7">
          <TabsTrigger value="valuation" className="text-xs sm:text-sm">
            <DollarSign className="h-4 w-4 mr-1.5 hidden sm:block" />
            Valuation
          </TabsTrigger>
          <TabsTrigger value="unit-margins" className="text-xs sm:text-sm">
            <Percent className="h-4 w-4 mr-1.5 hidden sm:block" />
            Unit &amp; Tier Margins
          </TabsTrigger>
          <TabsTrigger value="explorer" className="text-xs sm:text-sm">
            <Layers className="h-4 w-4 mr-1.5 hidden sm:block" />
            Explorer
          </TabsTrigger>
          <TabsTrigger value="order-cogs" className="text-xs sm:text-sm">
            <TrendingUp className="h-4 w-4 mr-1.5 hidden sm:block" />
            Order COGS
          </TabsTrigger>
          <TabsTrigger value="manual" className="text-xs sm:text-sm">
            <Plus className="h-4 w-4 mr-1.5 hidden sm:block" />
            Manual Entry
          </TabsTrigger>
          <TabsTrigger value="adjustments" className="text-xs sm:text-sm">
            <ArrowUpDown className="h-4 w-4 mr-1.5 hidden sm:block" />
            Adjustments
          </TabsTrigger>
          <TabsTrigger value="cost-upload" className="text-xs sm:text-sm">
            <Upload className="h-4 w-4 mr-1.5 hidden sm:block" />
            Cost Upload
          </TabsTrigger>
        </TabsList>

        <TabsContent value="valuation" className="mt-4">
          <ValuationSection
            onInspectTierMargins={(productId) => {
              setFocusedProductId(productId ?? null);
              setActiveTab("unit-margins");
            }}
          />
        </TabsContent>

        <TabsContent value="unit-margins" className="mt-4">
          <UnitEconomicsSection
            focusedProductId={focusedProductId}
            onClearFocus={() => setFocusedProductId(null)}
            onJumpToExplorer={(skuOrProduct) => {
              setExplorerSeedSearch(skuOrProduct);
              setActiveTab("explorer");
            }}
          />
        </TabsContent>

        <TabsContent value="explorer" className="mt-4">
          <CostExplorer initialSearch={explorerSeedSearch} />
        </TabsContent>

        <TabsContent value="order-cogs" className="mt-4">
          <OrderCOGSSection />
        </TabsContent>

        <TabsContent value="manual" className="mt-4">
          <ManualEntrySection />
        </TabsContent>

        <TabsContent value="adjustments" className="mt-4">
          <HistoricalCostAdjustments />
          <AdjustmentsSection />
        </TabsContent>

        <TabsContent value="cost-upload" className="mt-4">
          <CostUploadSection />
        </TabsContent>
      </Tabs>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════
// SECTION: LOT-COST CSV UPLOAD (cost legacy / provisional lots in bulk)
// ═══════════════════════════════════════════════════════════════════════

function CostUploadSection() {
  const { toast } = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<any | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(apply: boolean) {
    if (!file) {
      toast({ title: "Choose a CSV first", description: "Download the template, fill in unit_cost, then upload.", variant: "destructive" });
      return;
    }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`/api/cogs/lot-cost-upload${apply ? "?apply=true" : ""}`, {
        method: "POST",
        credentials: "include",
        body: fd,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Upload failed");
      if (apply) {
        toast({ title: "Costs applied", description: `${data.summary.lotsAffected} lot(s) updated, ${data.summary.errors} skipped` });
        setPreview(null);
        setFile(null);
      } else {
        setPreview(data);
      }
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Upload lot costs (CSV)</CardTitle>
          <CardDescription>
            Cost legacy / provisional lots by <strong>per-piece cost</strong>. <strong>Download template</strong>
            — just <code>sku</code> + <code>cost_per_piece</code>, one row per un-costed SKU — fill the
            <code>cost_per_piece</code> column (dollars per piece, up to 4 decimals), then <strong>Preview</strong>
            and <strong>Apply</strong>. The system multiplies by each SKU's pack size automatically (e.g.
            $0.04/piece → a 50-pack lot = $2.00, a 700-case lot = $28.00). Real cost layers are never touched;
            nothing is written until Apply.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" onClick={() => { window.location.href = "/api/cogs/lot-cost-template"; }}>
              <Download className="h-4 w-4 mr-2" /> Download template
            </Button>
            <Input
              type="file"
              accept=".csv"
              className="max-w-xs"
              onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); }}
            />
            <Button variant="outline" disabled={!file || busy} onClick={() => submit(false)}>
              {busy && !preview ? "Working…" : "Preview"}
            </Button>
            <Button disabled={!preview || busy || preview.summary.lotsAffected === 0} onClick={() => submit(true)}>
              <Upload className="h-4 w-4 mr-2" /> Apply{preview ? ` (${preview.summary.lotsAffected})` : ""}
            </Button>
          </div>
        </CardContent>
      </Card>

      {preview && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Preview</CardTitle>
            <CardDescription>
              {preview.summary.rows} row(s) → <strong>{preview.summary.lotsAffected} lot(s)</strong> to update,
              {" "}{preview.summary.errors} issue(s). Nothing is written until you click Apply.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="max-h-[60vh] overflow-y-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Status</TableHead>
                    <TableHead>Variant</TableHead>
                    <TableHead className="text-right">Pack</TableHead>
                    <TableHead>Lot</TableHead>
                    <TableHead>Location</TableHead>
                    <TableHead className="text-right">Qty</TableHead>
                    <TableHead className="text-right">Per-piece</TableHead>
                    <TableHead className="text-right">Old</TableHead>
                    <TableHead className="text-right">New</TableHead>
                    <TableHead>Note</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.results.map((r: any, i: number) => (
                    <TableRow key={i}>
                      <TableCell>
                        <Badge variant={r.status === "preview" ? "secondary" : "destructive"}>{r.status}</Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs">{r.sku ?? "—"}</TableCell>
                      <TableCell className="text-right">{r.upv ? `×${r.upv}` : "—"}</TableCell>
                      <TableCell className="font-mono text-xs">{r.lotNumber ?? "—"}</TableCell>
                      <TableCell>{r.location ?? "—"}</TableCell>
                      <TableCell className="text-right">{r.qty ?? "—"}</TableCell>
                      <TableCell className="text-right">{r.perPieceMills != null ? formatDashboardMills(r.perPieceMills) : "—"}</TableCell>
                      <TableCell className="text-right">{r.oldCostCents != null ? formatDashboardCents(r.oldCostCents) : "—"}</TableCell>
                      <TableCell className="text-right font-medium">{r.newCostMills != null ? formatDashboardMills(r.newCostMills) : "—"}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{r.message ?? ""}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════
// SECTION 1: VALUATION SUMMARY
// ═══════════════════════════════════════════════════════════════════════

function CostReportError({ title, error, retrying, onRetry }: {
  title: string;
  error: unknown;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <Card role="alert" className="border-destructive/40">
      <CardContent className="flex flex-col gap-3 pt-6 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="font-medium">{title} could not be loaded</p>
          <p className="text-sm text-muted-foreground">{costReportErrorMessage(error)}</p>
        </div>
        <Button variant="outline" disabled={retrying} onClick={onRetry} aria-label={`Retry ${title.toLowerCase()}`}>
          <RefreshCw className={`mr-2 h-4 w-4 ${retrying ? "animate-spin" : ""}`} />
          {retrying ? "Retrying…" : "Retry"}
        </Button>
      </CardContent>
    </Card>
  );
}

function ValuationSection({
  onInspectTierMargins,
}: {
  onInspectTierMargins?: (productId?: number) => void;
}) {
  const { data, isLoading, isError, error, isFetching, refetch } = useQuery({
    queryKey: ["/api/cogs/valuation"],
    queryFn: ({ signal }) => readCostReport("/api/cogs/valuation", parseInventoryValuationReport, signal),
    meta: { handlesLoadError: true },
  });

  if (isLoading) {
    return <LoadingSpinner />;
  }

  // A failed refresh also hides cached totals: they must not look current.
  if (isError || !data) {
    return <CostReportError title="Inventory valuation" error={error} retrying={isFetching} onRetry={() => { void refetch(); }} />;
  }

  const valuation = data;
  const byProduct = valuation.byProduct;

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">{RECORDED_LOT_UNITS_NOTE}</p>
      {/* Big Numbers Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card>
          <CardContent className="pt-6">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-green-100 dark:bg-green-900/30 rounded-lg">
                <DollarSign className="h-5 w-5 text-green-600 dark:text-green-400" />
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Total Inventory Value</p>
                <p className="text-2xl font-bold text-green-600 dark:text-green-400">
                  {formatDashboardCents(valuation.totalValueCents)}
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="pt-6">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-blue-100 dark:bg-blue-900/30 rounded-lg">
                <Package className="h-5 w-5 text-blue-600 dark:text-blue-400" />
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Recorded Lot Units</p>
                <p className="text-2xl font-bold">
                  {valuation.totalQty.toLocaleString()}
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="pt-6">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-purple-100 dark:bg-purple-900/30 rounded-lg">
                <Layers className="h-5 w-5 text-purple-600 dark:text-purple-400" />
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Products</p>
                <p className="text-2xl font-bold">{byProduct.length}</p>
              </div>
            </div>
          </CardContent>
        </Card>

        {valuation.landedPendingLots > 0 && (
          <Card className="border-amber-200 dark:border-amber-800 bg-amber-50/50 dark:bg-amber-950/20">
            <CardContent className="pt-6">
              <div className="flex items-center gap-3">
                <div className="p-2 bg-amber-100 dark:bg-amber-900/30 rounded-lg">
                  <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400" />
                </div>
                <div>
                  <p className="text-sm text-muted-foreground">Landed Cost Pending</p>
                  <p className="text-lg font-bold text-amber-600">
                    {valuation.landedPendingLots} lots · {formatDashboardCents(valuation.landedPendingValueCents)}
                  </p>
                </div>
              </div>
            </CardContent>
          </Card>
        )}
      </div>

      {/* Product Breakdown Table */}
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="text-lg">Product Valuation</CardTitle>
            <CardDescription>Value by product, sorted by total value</CardDescription>
          </div>
          {onInspectTierMargins && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onInspectTierMargins()}
            >
              Compare Unit &amp; Tier Margins
              <ArrowRight className="ml-1.5 h-4 w-4" />
            </Button>
          )}
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto -mx-6 px-6">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Product</TableHead>
                  <TableHead className="text-right">Lot Units</TableHead>
                  <TableHead className="text-right">Avg Cost / Lot Unit</TableHead>
                  <TableHead className="text-right">Total Value</TableHead>
                  <TableHead className="text-right">Lots</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {byProduct.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center text-muted-foreground py-12">
                      No active cost lots with remaining inventory were found.
                    </TableCell>
                  </TableRow>
                )}
                {byProduct.map((p) => (
                  <TableRow key={p.productId}>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <div>
                          <p className="font-medium text-sm">{p.productName}</p>
                          <p className="text-xs text-muted-foreground">{p.baseSku}</p>
                        </div>
                        {p.hasLandedPending && (
                          <Badge variant="outline" className="text-amber-600 border-amber-300 text-xs">
                            <AlertTriangle className="h-3 w-3 mr-1" />
                            Pending
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-right font-mono text-sm">
                      {p.totalQty.toLocaleString()}
                    </TableCell>
                    <TableCell className="text-right font-mono text-sm">
                      {formatDashboardCents(p.avgCostPerPiece)}
                    </TableCell>
                    <TableCell className="text-right font-mono text-sm font-medium">
                      {formatDashboardCents(p.totalValueCents)}
                    </TableCell>
                    <TableCell className="text-right text-sm">{p.activeLots}</TableCell>
                    <TableCell className="text-right">
                      {onInspectTierMargins && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-xs"
                          onClick={() => onInspectTierMargins(p.productId)}
                        >
                          Tier Margins
                          <ArrowRight className="ml-1 h-3 w-3" />
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════
// SECTION 2: COST EXPLORER
// ═══════════════════════════════════════════════════════════════════════

function CostExplorer({ initialSearch = "" }: { initialSearch?: string }) {
  const [search, setSearch] = useState(initialSearch);
  const [onlyPending, setOnlyPending] = useState(false);
  const [expandedLots, setExpandedLots] = useState<Set<number>>(new Set());
  const [page, setPage] = useState(0);
  const [recostLot, setRecostLot] = useState<any>(null);
  const pageSize = 50;

  useEffect(() => {
    if (initialSearch) {
      setSearch(initialSearch);
      setPage(0);
    }
  }, [initialSearch]);

  const debouncedSearch = useDebounce(search, 300);

  const { data, isLoading, isError, error, isFetching, refetch } = useQuery({
    queryKey: ["/api/cogs/lots", { search: debouncedSearch, onlyPending, limit: pageSize, offset: page * pageSize }],
    meta: { handlesLoadError: true },
    queryFn: ({ signal }) => {
      const params = new URLSearchParams();
      if (debouncedSearch) params.set("search", debouncedSearch);
      if (onlyPending) params.set("onlyPending", "true");
      params.set("limit", String(pageSize));
      params.set("offset", String(page * pageSize));
      return readCostReport(`/api/cogs/lots?${params}`, parseCostLotsReport, signal);
    },
  });

  const lots = data?.lots ?? [];
  const total = data?.total ?? 0;

  // Group lots by product
  const grouped = useMemo(() => {
    const map = new Map<number, { product: { id: number; name: string; baseSku: string | null }; lots: CostLotReport[] }>();
    for (const lot of lots) {
      const pid = lot.product_id;
      if (!map.has(pid)) {
        map.set(pid, {
          product: { id: pid, name: lot.product_name, baseSku: lot.base_sku },
          lots: [],
        });
      }
      map.get(pid)!.lots.push(lot);
    }
    return Array.from(map.values());
  }, [lots]);

  const toggleExpand = (productId: number) => {
    setExpandedLots(prev => {
      const next = new Set(prev);
      if (next.has(productId)) next.delete(productId);
      else next.add(productId);
      return next;
    });
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{RECORDED_LOT_UNITS_NOTE}</p>
      {/* Search + Filters */}
      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Search by SKU, product name, or lot number..."
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(0); }}
            className="pl-9"
          />
        </div>
        <Button
          variant={onlyPending ? "default" : "outline"}
          size="sm"
          onClick={() => { setOnlyPending(!onlyPending); setPage(0); }}
          className="whitespace-nowrap"
        >
          <AlertTriangle className="h-4 w-4 mr-1.5" />
          Landed Pending Only
        </Button>
      </div>

      {isLoading ? (
        <LoadingSpinner />
      ) : isError || !data ? (
        <CostReportError title="Cost explorer" error={error} retrying={isFetching} onRetry={() => { void refetch(); }} />
      ) : grouped.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-muted-foreground">
            No lots found{search ? ` matching "${search}"` : ""}.
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-2">
          {grouped.map(({ product, lots: productLots }) => {
            const isExpanded = expandedLots.has(product.id);
            const totalQty = productLots.reduce((sum, lot) => sum + lot.qty_on_hand, 0);
            const totalValue = formatDashboardLotValue(productLots);
            const hasLandedPending = productLots.some(isLandedPendingLot);

            return (
              <Card key={product.id}>
                <button
                  onClick={() => toggleExpand(product.id)}
                  className="w-full text-left p-4 hover:bg-muted/50 transition-colors rounded-t-lg"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3 min-w-0">
                      {isExpanded ? (
                        <ChevronDown className="h-4 w-4 text-muted-foreground shrink-0" />
                      ) : (
                        <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                      )}
                      <div className="min-w-0">
                        <p className="font-medium text-sm truncate">{product.name}</p>
                        <p className="text-xs text-muted-foreground">{product.baseSku}</p>
                      </div>
                      {hasLandedPending && (
                        <Badge variant="outline" className="text-amber-600 border-amber-300 text-xs shrink-0">
                          ⚠️ Landed Pending
                        </Badge>
                      )}
                    </div>
                    <div className="flex items-center gap-6 text-sm shrink-0 ml-4">
                      <div className="text-right">
                        <p className="font-mono">{totalQty.toLocaleString()}</p>
                        <p className="text-xs text-muted-foreground">lot units</p>
                      </div>
                      <div className="text-right">
                        <p className="font-mono font-medium">{totalValue}</p>
                        <p className="text-xs text-muted-foreground">value</p>
                      </div>
                      <div className="text-right">
                        <p className="font-mono">{productLots.length}</p>
                        <p className="text-xs text-muted-foreground">lots</p>
                      </div>
                    </div>
                  </div>
                </button>

                {isExpanded && (
                  <div className="border-t px-4 pb-4">
                    <div className="overflow-x-auto -mx-4 px-4">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="text-xs">Lot</TableHead>
                            <TableHead className="text-xs">SKU</TableHead>
                            <TableHead className="text-xs">Received</TableHead>
                            <TableHead className="text-xs text-right">PO / Lot Unit</TableHead>
                            <TableHead className="text-xs text-right">Landed / Lot Unit</TableHead>
                            <TableHead className="text-xs text-right">Total / Lot Unit</TableHead>
                            <TableHead className="text-xs text-right">Received Units</TableHead>
                            <TableHead className="text-xs text-right">Remaining Units</TableHead>
                            <TableHead className="text-xs">Source</TableHead>
                            <TableHead className="text-xs text-right">Age</TableHead>
                            <TableHead className="text-xs text-right">Recost</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {productLots.map((lot) => {
                            const landedPending = isLandedPendingLot(lot);
                            return (
                              <TableRow key={lot.id} className={landedPending ? "bg-amber-50/50 dark:bg-amber-950/10" : ""}>
                                <TableCell className="font-mono text-xs">
                                  {lot.lot_number}
                                  {lot.batch_number && (
                                    <span className="text-muted-foreground ml-1">({lot.batch_number})</span>
                                  )}
                                </TableCell>
                                <TableCell className="font-mono text-xs">{lot.sku}</TableCell>
                                <TableCell className="text-xs">{formatDate(lot.received_at instanceof Date ? lot.received_at.toISOString() : lot.received_at)}</TableCell>
                                <TableCell className="text-right font-mono text-xs">
                                  {formatDashboardLotCost(lot, "product")}
                                </TableCell>
                                <TableCell className="text-right font-mono text-xs">
                                  {landedPending && <span className="text-amber-600" aria-label="Landed cost pending">⚠️ </span>}
                                  {formatDashboardLotCost(lot, "landed")}
                                </TableCell>
                                <TableCell className="text-right font-mono text-xs font-medium">
                                  {formatDashboardLotCost(lot)}
                                </TableCell>
                                <TableCell className="text-right font-mono text-xs">
                                  {lot.qty_received === null ? "Not recorded" : lot.qty_received.toLocaleString()}
                                </TableCell>
                                <TableCell className="text-right font-mono text-xs">
                                  {lot.qty_on_hand.toLocaleString()}
                                </TableCell>
                                <TableCell className="text-xs">
                                  <SourceBadge lot={lot} />
                                </TableCell>
                                <TableCell className="text-right text-xs text-muted-foreground">
                                  {Math.round(Number(lot.age_days || 0))}d
                                </TableCell>
                                <TableCell className="text-right">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-7 px-2"
                                    title="Recost this lot"
                                    onClick={() => setRecostLot(lot)}
                                  >
                                    <Pencil className="h-3.5 w-3.5" />
                                  </Button>
                                </TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                )}
              </Card>
            );
          })}

          {/* Pagination */}
          {total > pageSize && (
            <div className="flex items-center justify-between pt-2">
              <p className="text-sm text-muted-foreground">
                Showing {page * pageSize + 1}–{Math.min((page + 1) * pageSize, total)} of {total}
              </p>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage(p => p - 1)}>
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={(page + 1) * pageSize >= total}
                  onClick={() => setPage(p => p + 1)}
                >
                  Next
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
      {recostLot && <RecostLotDialog lot={recostLot} onClose={() => setRecostLot(null)} />}
    </div>
  );
}

function RecostLotDialog({ lot, onClose }: { lot: any; onClose: () => void }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [perPiece, setPerPiece] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const input = parseDashboardRecostInput(perPiece);

  async function save() {
    if (!input.valid) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/cogs/lots/${lot.id}/recost`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cost_per_piece: input.dollars, reason }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Recost failed");
      toast({ title: "Lot recosted", description: `${lot.sku} ${lot.lot_number}: cost correction saved.` });
      qc.invalidateQueries({ queryKey: ["/api/cogs/lots"] });
      qc.invalidateQueries({ queryKey: ["/api/cogs/valuation"] });
      qc.invalidateQueries({ queryKey: ["/api/cogs/unit-margins"] });
      onClose();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Recost failed";
      toast({ title: "Error", description: `${message}. Refresh the lot and verify its recorded cost before trying again.`, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Recost lot {lot.lot_number}</DialogTitle>
          <DialogDescription>
            {lot.sku} · current {formatDashboardLotCost(lot)}/lot unit.
            Enter the product cost per piece. Existing packaging and freight costs are retained.
            The correction also updates booked COGS and is recorded in cost history.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label className="text-xs">Product cost per piece ($)</Label>
            <Input
              type="number"
              inputMode="decimal"
              step="0.0001"
              value={perPiece}
              aria-invalid={!input.valid && input.error !== null}
              placeholder="0.0000"
              onChange={(e) => setPerPiece(e.target.value)}
              autoFocus
            />
            {input.valid ? (
              <p className="mt-1 text-xs text-muted-foreground">
                Entered product cost per piece: <span className="font-mono font-medium">{formatDashboardMills(input.perPieceMills)}</span>
              </p>
            ) : input.error && <p role="alert" className="mt-1 text-xs text-destructive">{input.error}</p>}
          </div>
          <div>
            <Label className="text-xs">Reason (optional)</Label>
            <Input value={reason} placeholder="e.g. supplier invoice correction" onChange={(e) => setReason(e.target.value)} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={save} disabled={!input.valid || busy}>{busy ? "Saving…" : "Recost lot"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SourceBadge({ lot }: { lot: any }) {
  const source = lot.cost_source || "manual";
  if (source === "po" && lot.po_number) {
    const badge = <Badge variant="outline" className="text-xs hover:bg-muted">PO {lot.po_number}</Badge>;
    return lot.purchase_order_id ? (
      <Link href={`/purchase-orders/${lot.purchase_order_id}`}>{badge}</Link>
    ) : (
      badge
    );
  }
  if (source === "po_landed" && lot.shipment_number) {
    const badge = (
      <Badge variant="outline" className="text-xs text-green-600 border-green-300 hover:bg-green-50 dark:hover:bg-green-950/30">
        ✓ {lot.shipment_number}
      </Badge>
    );
    return lot.inbound_shipment_id ? (
      <Link href={`/shipments/${lot.inbound_shipment_id}`}>{badge}</Link>
    ) : (
      badge
    );
  }
  if (source === "manual") {
    return <Badge variant="secondary" className="text-xs">Manual</Badge>;
  }
  return <Badge variant="outline" className="text-xs">{source}</Badge>;
}

// ═══════════════════════════════════════════════════════════════════════
// SECTION 3: ORDER COGS
// ═══════════════════════════════════════════════════════════════════════

class OrderCOGSRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: "ORDER_COGS_REQUEST_FAILED" | "ORDER_COGS_CURRENCY_UNSUPPORTED" = "ORDER_COGS_REQUEST_FAILED",
  ) {
    super(code === "ORDER_COGS_CURRENCY_UNSUPPORTED"
      ? "Order margins require a recorded exchange rate to compare this order's currency with USD inventory costs."
      : "Could not load order costs. Retry to load the recorded totals.");
    this.name = "OrderCOGSRequestError";
  }
}

async function readOrderCOGS(orderNumber: string, signal: AbortSignal): Promise<OrderCOGSResult | null> {
  const response = await fetch(`/api/cogs/order?orderNumber=${encodeURIComponent(orderNumber)}`, {
    credentials: "include", signal,
  });
  if (response.status === 404) return null;
  if (!response.ok && response.status !== 422) throw new OrderCOGSRequestError(response.status);

  let value: unknown;
  try {
    value = await response.json();
  } catch {
    // Preserve the HTTP failure classification when an error body is not JSON.
    // Successful responses must be valid JSON before any financial data renders.
    if (!response.ok) throw new OrderCOGSRequestError(response.status);
    throw new OrderCOGSResponseError(["response"]);
  }
  if (!response.ok) {
    const code = unsupportedOrderCOGSCurrencySchema.safeParse(value).success
      ? "ORDER_COGS_CURRENCY_UNSUPPORTED" : "ORDER_COGS_REQUEST_FAILED";
    throw new OrderCOGSRequestError(response.status, code);
  }
  return parseOrderCOGSReport(value);
}

function orderCOGSErrorMessage(error: unknown): string {
  return error instanceof OrderCOGSRequestError || error instanceof OrderCOGSResponseError
    ? error.message : "Could not load order costs. Check your connection and retry.";
}

function OrderCOGSSection() {
  const [orderNumber, setOrderNumber] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [expandedItems, setExpandedItems] = useState<Set<number>>(new Set());

  const { data: cogsData, isLoading, isFetching, error, refetch } = useQuery<OrderCOGSResult | null>({
    queryKey: ["/api/cogs/order", { orderNumber: searchTerm }],
    meta: { handlesLoadError: true },
    queryFn: async ({ signal }) => {
      if (!searchTerm) return null;
      return readOrderCOGS(searchTerm, signal);
    },
    enabled: !!searchTerm,
    retry: false,
  });

  const handleSearch = () => {
    const cleaned = orderNumber.trim().replace(/^#/, "");
    if (!cleaned) return;
    if (cleaned === searchTerm) void refetch();
    else setSearchTerm(cleaned);
  };

  const toggleItem = (itemId: number) => {
    setExpandedItems(prev => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Order COGS Lookup</CardTitle>
          <CardDescription>
            Search by order number to see costs recorded so far. Outstanding or unpicked fulfillment may add costs.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex gap-2">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Enter order number (e.g., 1234 or #CS-1234)"
                value={orderNumber}
                onChange={(e) => setOrderNumber(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleSearch()}
                className="pl-9"
              />
            </div>
            <Button onClick={handleSearch} disabled={!orderNumber.trim()}>
              Search
            </Button>
          </div>
        </CardContent>
      </Card>

      {isLoading && <LoadingSpinner />}

      {error && (
        <Card>
          <CardContent role="alert" className="space-y-3 py-8 text-center">
            <p className="text-destructive">{orderCOGSErrorMessage(error)}</p>
            <Button variant="outline" onClick={() => void refetch()} disabled={isFetching} aria-label="Retry order costs">
              <RefreshCw className={`mr-2 h-4 w-4 ${isFetching ? "animate-spin" : ""}`} aria-hidden="true" />
              {isFetching ? "Loading…" : "Retry"}
            </Button>
          </CardContent>
        </Card>
      )}

      {searchTerm && !isLoading && !error && !cogsData && (
        <Card>
          <CardContent className="py-8 text-center text-muted-foreground">
            No order found for "{searchTerm}". Try a different order number.
          </CardContent>
        </Card>
      )}

      {cogsData && !error && (
        <div className="space-y-4">
          {/* Order Summary */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <Card>
              <CardContent className="pt-4 pb-3">
                <p className="text-xs text-muted-foreground">Order Total</p>
                <p className="text-xl font-bold">{formatDashboardCents(cogsData.totalRevenueCents)}</p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="pt-4 pb-3">
                <p className="text-xs text-muted-foreground">COGS</p>
                <p className="text-xl font-bold text-red-600">{formatDashboardCents(cogsData.totalCogsCents)}</p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="pt-4 pb-3">
                <p className="text-xs text-muted-foreground">Gross Margin</p>
                <p className="text-xl font-bold text-green-600">{formatDashboardCents(cogsData.grossMarginCents)}</p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="pt-4 pb-3">
                <p className="text-xs text-muted-foreground">Margin %</p>
                <p className="text-xl font-bold">{formatPct(cogsData.marginPercent)}</p>
              </CardContent>
            </Card>
          </div>

          {/* Line Items */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">
                Order #{cogsData.orderNumber} — Line Items
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="space-y-2">
                {cogsData.lineItems.map((item) => (
                  <div key={item.orderItemId} className="border rounded-lg">
                    <button
                      onClick={() => toggleItem(item.orderItemId)}
                      className="w-full text-left p-3 hover:bg-muted/50 transition-colors flex items-center justify-between"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {expandedItems.has(item.orderItemId) ? (
                          <ChevronDown className="h-4 w-4 text-muted-foreground shrink-0" />
                        ) : (
                          <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                        )}
                        <div className="min-w-0">
                          <p className="font-medium text-sm truncate">{item.productName || item.sku}</p>
                          <p className="text-xs text-muted-foreground">{item.sku} × {item.qty}</p>
                        </div>
                      </div>
                      <div className="flex items-center gap-4 text-sm shrink-0">
                        <div className="text-right">
                          <p className="font-mono text-xs">COGS: {formatDashboardCents(item.cogsCents)}</p>
                        </div>
                        <div className="text-right">
                          <p className={`font-mono text-xs font-medium ${item.marginCents >= 0 ? "text-green-600" : "text-red-600"}`}>
                            {formatPct(item.marginPercent)}
                          </p>
                        </div>
                      </div>
                    </button>

                    {expandedItems.has(item.orderItemId) && item.lotBreakdown.length > 0 && (
                      <div className="border-t px-3 pb-3">
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead className="text-xs">Lot</TableHead>
                              <TableHead className="text-xs text-right">Qty</TableHead>
                              <TableHead className="text-xs text-right">Unit Cost</TableHead>
                              <TableHead className="text-xs text-right">Total</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {item.lotBreakdown.map((lb, i) => (
                              <TableRow key={i}>
                                <TableCell className="font-mono text-xs">{lb.lotNumber}</TableCell>
                                <TableCell className="text-right font-mono text-xs">{lb.qty}</TableCell>
                                <TableCell className="text-right font-mono text-xs">{lb.unitCostMills === undefined ? formatDashboardCents(lb.unitCostCents) : formatDashboardMills(lb.unitCostMills)}</TableCell>
                                <TableCell className="text-right font-mono text-xs">{lb.totalCostMills === undefined ? formatDashboardCents(lb.totalCostCents) : formatDashboardMills(lb.totalCostMills)}</TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                    )}
                  </div>
                ))}

                {cogsData.lineItems.length === 0 && (
                  <p className="text-center text-muted-foreground py-6 text-sm">
                    No COGS data recorded for this order yet.
                  </p>
                )}
              </div>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════
// SECTION 4: MANUAL COST ENTRY
// ═══════════════════════════════════════════════════════════════════════

function ManualEntrySection() {
  const { data: quantityCapabilities } = useInventoryQuantityCapabilities();
  const legacyQuantityImportAllowed = quantityCapabilities?.legacyQuantityImportAllowed === true;
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [showBulkDialog, setShowBulkDialog] = useState(false);
  const [editingLot, setEditingLot] = useState<any>(null);

  // Form state
  const [variantId, setVariantId] = useState("");
  const [locationId, setLocationId] = useState("");
  const [qty, setQty] = useState("");
  const [unitCost, setUnitCost] = useState("");
  const [landedCost, setLandedCost] = useState("");
  const [batchNumber, setBatchNumber] = useState("");
  const [receivedAt, setReceivedAt] = useState("");
  const [notes, setNotes] = useState("");

  // Data queries
  const { data: variants } = useQuery<any[]>({
    queryKey: ["/api/inventory/variants"],
  });
  const { data: manualLots, isLoading: lotsLoading } = useQuery<any[]>({
    queryKey: ["/api/cogs/manual-lots"],
  });
  const { data: locations } = useQuery<any[]>({
    queryKey: ["/api/inventory/locations"],
  });
  const actionableLocations = filterActionableWarehouseLocations(locations || []);

  const createMutation = useMutation({
    mutationFn: async () => {
      const parsedUnit = parseManualCostInput(unitCost, "unit cost");
      const parsedLanded = landedCost.trim()
        ? parseManualCostInput(landedCost, "landed cost")
        : undefined;
      const res = await apiRequest("POST", "/api/cogs/manual-entry", {
        productVariantId: parseInt(variantId),
        warehouseLocationId: parseInt(locationId),
        qty: parseInt(qty),
        unitCostMills: parsedUnit.mills,
        unitCostCents: parsedUnit.cents,
        landedCostMills: parsedLanded?.mills,
        landedCostCents: parsedLanded?.cents,
        batchNumber: batchNumber || undefined,
        receivedAt: receivedAt || undefined,
        notes: notes || undefined,
      });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/cogs/manual-lots"] });
      queryClient.invalidateQueries({ queryKey: ["/api/cogs/valuation"] });
      toast({ title: "Cost lot created", description: "Manual cost entry saved successfully" });
      // Reset form
      setVariantId("");
      setQty("");
      setUnitCost("");
      setLandedCost("");
      setBatchNumber("");
      setReceivedAt("");
      setNotes("");
    },
    onError: (err: any) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (lotId: number) => {
      const res = await apiRequest("DELETE", `/api/cogs/manual-lots/${lotId}`);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/cogs/manual-lots"] });
      queryClient.invalidateQueries({ queryKey: ["/api/cogs/valuation"] });
      toast({ title: "Deleted", description: "Manual lot removed" });
    },
    onError: (err: any) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  return (
    <div className="space-y-6">
      {/* Entry Form */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-lg">Manual Cost Entry</CardTitle>
              <CardDescription>
                Create cost lots for existing inventory without PO linkage.
                All costs in cents per piece (or 4-decimal USD with a decimal point, e.g. 0.0038).
              </CardDescription>
            </div>
            <Button variant="outline" size="sm" disabled={!legacyQuantityImportAllowed} onClick={() => setShowBulkDialog(true)}>
              <Upload className="h-4 w-4 mr-1.5" />
              Bulk Import
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {quantityCapabilities?.legacyQuantityImportAllowed === false && (
            <p className="mb-4 text-sm text-muted-foreground">
              Ledger authority is active. Create stock through receiving or an audited adjustment, not cost-lot import.
              Existing lot costs can still be corrected without creating or deleting stock.
            </p>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <div>
              <Label>Product Variant</Label>
              <Select value={variantId} onValueChange={setVariantId}>
                <SelectTrigger className="mt-1.5">
                  <SelectValue placeholder="Select variant..." />
                </SelectTrigger>
                <SelectContent className="max-h-60">
                  {(variants || []).map((v: any) => (
                    <SelectItem key={v.id} value={String(v.id)}>
                      {v.sku} — {v.name || v.variantName || "Default"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div>
              <Label>Location</Label>
              <Select value={locationId} onValueChange={setLocationId}>
                <SelectTrigger className="mt-1.5">
                  <SelectValue placeholder="Select location..." />
                </SelectTrigger>
                <SelectContent className="max-h-60">
                  {actionableLocations.map((l: any) => (
                    <SelectItem key={l.id} value={String(l.id)}>
                      {l.code} — {l.name || l.zone || ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div>
              <Label>Quantity (pieces)</Label>
              <Input
                type="number"
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                placeholder="10000"
                className="mt-1.5"
                min={1}
              />
            </div>

            <div>
              <Label>Unit Cost (cents per piece)</Label>
              <Input
                type="number"
                step="0.0001"
                value={unitCost}
                onChange={(e) => setUnitCost(e.target.value)}
                placeholder="0.0120"
                className="mt-1.5"
                min={0}
              />
            </div>

            <div>
              <Label>Landed Cost (cents per piece, optional)</Label>
              <Input
                type="number"
                step="0.0001"
                value={landedCost}
                onChange={(e) => setLandedCost(e.target.value)}
                placeholder="0.0050"
                className="mt-1.5"
                min={0}
              />
            </div>

            <div>
              <Label>Received Date</Label>
              <Input
                type="date"
                value={receivedAt}
                onChange={(e) => setReceivedAt(e.target.value)}
                className="mt-1.5"
              />
            </div>

            <div>
              <Label>Batch Number (optional)</Label>
              <Input
                value={batchNumber}
                onChange={(e) => setBatchNumber(e.target.value)}
                placeholder="BATCH-001"
                className="mt-1.5"
              />
            </div>

            <div>
              <Label>Notes (optional)</Label>
              <Input
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Initial inventory load"
                className="mt-1.5"
              />
            </div>
          </div>

          <div className="mt-4">
            <Button
              onClick={() => createMutation.mutate()}
              disabled={!legacyQuantityImportAllowed || !variantId || !locationId || !qty || !unitCost || createMutation.isPending}
            >
              {createMutation.isPending ? (
                <RefreshCw className="h-4 w-4 mr-1.5 animate-spin" />
              ) : (
                <Plus className="h-4 w-4 mr-1.5" />
              )}
              Create Cost Lot
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Existing Manual Lots */}
      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Manual Cost Lots</CardTitle>
          <CardDescription>Manually entered cost lots. Can be edited or deleted if unconsumed. {RECORDED_LOT_UNITS_NOTE}</CardDescription>
        </CardHeader>
        <CardContent>
          {lotsLoading ? (
            <LoadingSpinner />
          ) : (
            <div className="overflow-x-auto -mx-6 px-6">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-xs">Lot</TableHead>
                    <TableHead className="text-xs">SKU</TableHead>
                    <TableHead className="text-xs">Product</TableHead>
                    <TableHead className="text-xs">Batch</TableHead>
                    <TableHead className="text-xs text-right">Lot Units</TableHead>
                    <TableHead className="text-xs text-right">Cost / Lot Unit</TableHead>
                    <TableHead className="text-xs text-right">Consumed Units</TableHead>
                    <TableHead className="text-xs">Created</TableHead>
                    <TableHead className="text-xs"></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(!manualLots || manualLots.length === 0) && (
                    <TableRow>
                      <TableCell colSpan={9} className="text-center text-muted-foreground py-8">
                        No manual cost lots. Use the form above to create one.
                      </TableCell>
                    </TableRow>
                  )}
                  {(manualLots || []).map((lot: any) => (
                    <TableRow key={lot.id}>
                      <TableCell className="font-mono text-xs">{lot.lot_number}</TableCell>
                      <TableCell className="font-mono text-xs">{lot.sku}</TableCell>
                      <TableCell className="text-xs">{lot.product_name}</TableCell>
                      <TableCell className="text-xs">{lot.batch_number || "—"}</TableCell>
                      <TableCell className="text-right font-mono text-xs">
                        {Number(lot.qty_on_hand || 0).toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs">
                        {formatDashboardLotCost({ ...lot, unit_cost_cents: lot.po_unit_cost_cents })}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs">
                        {Number(lot.qty_consumed || 0).toLocaleString()}
                      </TableCell>
                      <TableCell className="text-xs">{formatDate(lot.created_at)}</TableCell>
                      <TableCell>
                        <div className="flex gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={() => setEditingLot(lot)}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-destructive"
                            disabled={!legacyQuantityImportAllowed || Number(lot.qty_consumed || 0) > 0}
                            onClick={() => {
                              if (confirm("Delete this manual cost lot?")) {
                                deleteMutation.mutate(lot.id);
                              }
                            }}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Bulk Import Dialog */}
      <BulkImportDialog open={showBulkDialog} onOpenChange={setShowBulkDialog} />

      {/* Edit Dialog */}
      {editingLot && (
        <EditManualLotDialog lot={editingLot} onClose={() => setEditingLot(null)} />
      )}
    </div>
  );
}

// ─── Bulk Import Dialog ──────────────────────────────────────────────

function BulkImportDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const { data: quantityCapabilities } = useInventoryQuantityCapabilities();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [pasteData, setPasteData] = useState("");

  const importMutation = useMutation({
    mutationFn: async () => {
      // Parse TSV/CSV paste: SKU\tQty\tUnitCost\tBatch
      const lines = pasteData.trim().split("\n").filter(l => l.trim());
      const entries = lines.map(line => {
        const parts = line.split(/[\t,]/).map(s => s.trim());
        return {
          sku: parts[0],
          qty: parseInt(parts[1]),
          unitCostCents: parseFloat(parts[2]),
          batchNumber: parts[3] || undefined,
        };
      }).filter(e => e.sku && !isNaN(e.qty) && !isNaN(e.unitCostCents));

      if (entries.length === 0) throw new Error("No valid entries found");

      const res = await apiRequest("POST", "/api/cogs/bulk-import", { entries });
      return res.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/cogs/manual-lots"] });
      queryClient.invalidateQueries({ queryKey: ["/api/cogs/valuation"] });
      toast({
        title: "Import complete",
        description: `${data.imported} imported, ${data.errors?.length || 0} errors`,
      });
      if (data.errors?.length) {
        console.warn("Import errors:", data.errors);
      }
      onOpenChange(false);
      setPasteData("");
    },
    onError: (err: any) => {
      toast({ title: "Import failed", description: err.message, variant: "destructive" });
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Bulk Cost Import</DialogTitle>
          <DialogDescription>
            Paste from a spreadsheet. Format: SKU, Qty, Unit Cost (cents), Batch (optional).
            One row per line, tab or comma separated.
          </DialogDescription>
        </DialogHeader>
        <Textarea
          rows={10}
          placeholder={"CS-PS-STD-100\t10000\t0.012\tBATCH-001\nCS-TL-35PT-25\t5000\t0.10\tBATCH-001"}
          value={pasteData}
          onChange={(e) => setPasteData(e.target.value)}
          className="font-mono text-xs"
        />
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            onClick={() => importMutation.mutate()}
            disabled={quantityCapabilities?.legacyQuantityImportAllowed !== true || !pasteData.trim() || importMutation.isPending}
          >
            {importMutation.isPending ? "Importing..." : "Import"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ─── Edit Manual Lot Dialog ──────────────────────────────────────────

function EditManualLotDialog({ lot, onClose }: { lot: any; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [unitCost, setUnitCost] = useState(String(lot.total_unit_cost_cents || lot.po_unit_cost_cents || 0));
  const [batchNumber, setBatchNumber] = useState(lot.batch_number || "");
  const [notes, setNotes] = useState(lot.notes || "");

  const updateMutation = useMutation({
    mutationFn: async () => {
      const parsed = parseManualCostInput(unitCost, "unit cost");
      const res = await apiRequest("PATCH", `/api/cogs/manual-lots/${lot.id}`, {
        unitCostMills: parsed.mills,
        unitCostCents: parsed.cents,
        batchNumber: batchNumber || undefined,
        notes: notes || undefined,
      });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/cogs/manual-lots"] });
      queryClient.invalidateQueries({ queryKey: ["/api/cogs/valuation"] });
      toast({ title: "Updated", description: "Manual lot updated" });
      onClose();
    },
    onError: (err: any) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  return (
    <Dialog open={true} onOpenChange={onClose}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit Manual Lot {lot.lot_number}</DialogTitle>
          <DialogDescription>{lot.sku} — {lot.product_name}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <Label>Unit Cost (cents per piece)</Label>
            <Input
              type="number"
              step="0.0001"
              value={unitCost}
              onChange={(e) => setUnitCost(e.target.value)}
              className="mt-1.5"
            />
          </div>
          <div>
            <Label>Batch Number</Label>
            <Input
              value={batchNumber}
              onChange={(e) => setBatchNumber(e.target.value)}
              className="mt-1.5"
            />
          </div>
          <div>
            <Label>Notes</Label>
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} className="mt-1.5" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={() => updateMutation.mutate()} disabled={updateMutation.isPending}>
            {updateMutation.isPending ? "Saving..." : "Save Changes"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ═══════════════════════════════════════════════════════════════════════
// SECTION 5: COST ADJUSTMENTS
// ═══════════════════════════════════════════════════════════════════════

function AdjustmentsSection() {
  const { data: adjustments, isLoading } = useQuery<any[]>({
    queryKey: ["/api/cogs/adjustments"],
  });

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Cost Adjustments</CardTitle>
          <CardDescription>
            When shipment costs are finalized, lot costs are updated. This log tracks all cost changes.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <LoadingSpinner />
          ) : (
            <div className="overflow-x-auto -mx-6 px-6">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-xs">Date</TableHead>
                    <TableHead className="text-xs">Lot</TableHead>
                    <TableHead className="text-xs">SKU</TableHead>
                    <TableHead className="text-xs text-right">Old Cost</TableHead>
                    <TableHead className="text-xs text-right">New Cost</TableHead>
                    <TableHead className="text-xs text-right">Delta</TableHead>
                    <TableHead className="text-xs">Reason</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(!adjustments || adjustments.length === 0) && (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center text-muted-foreground py-12">
                        No cost adjustments yet. Adjustments appear when shipment costs are finalized
                        and landed costs are pushed to inventory lots.
                      </TableCell>
                    </TableRow>
                  )}
                  {(adjustments || []).map((adj: any, i: number) => (
                    <TableRow key={i}>
                      <TableCell className="text-xs">{formatDate(adj.adjustedAt)}</TableCell>
                      <TableCell className="font-mono text-xs">{adj.lotNumber}</TableCell>
                      <TableCell className="font-mono text-xs">{adj.sku}</TableCell>
                      <TableCell className="text-right font-mono text-xs">
                        {formatDashboardCents(adj.oldCostCents)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs font-medium">
                        {formatDashboardCents(adj.newCostCents)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs">
                        <span className={adj.deltaCents > 0 ? "text-red-600" : "text-green-600"}>
                          {adj.deltaCents > 0 ? "+" : ""}{formatDashboardCents(adj.deltaCents)}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs">
                        <Badge variant="outline" className="text-xs">
                          {(adj.reason || "").replace(/_/g, " ")}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// ─── Shared Components ──────────────────────────────────────────────

function LoadingSpinner() {
  return (
    <div className="flex items-center justify-center py-12">
      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
    </div>
  );
}

// Simple debounce hook
function useDebounce(value: string, delay: number): string {
  const [debounced, setDebounced] = React.useState(value);
  React.useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}
