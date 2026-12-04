import React, { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Lock,
  Pencil,
  Pin,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import {
  parseChannelPriceGuardrailsReport,
  type ChannelPriceGuardrailsReport,
  type GuardrailChannelSummary,
  type GuardrailProductRow,
  type GuardrailStatus,
  type GuardrailVariantRow,
  type VariantChannelPriceCell,
} from "@shared/channels/channel-price-guardrails";
import { costReportErrorMessage, readCostReport } from "@/lib/cost-report-read";
import { formatDashboardCents, formatDashboardMills } from "@/lib/cost-dashboard-money";
import { useAuth } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import {
  buildDeduplicatedTierRows,
  formatExactPieceMills,
} from "@/features/inventory/unit-economics-display";
import {
  formatAppliedRuleBadge,
  formatCentsForInput,
  formatMarginBps,
  formatSignedProfitMills,
  parseDollarInputToCents,
  previewGuardrailForDraftCents,
  summarizeVariantClubTiers,
} from "@/features/channel-pricing/channel-price-guardrails-display";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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

type GuardrailFilter = "all" | "below_cost" | "thin_margin" | "uncosted" | "pinned";

const PAGE_SIZE = 40;

interface EditingCellState {
  product: GuardrailProductRow;
  variant: GuardrailVariantRow;
  channel: GuardrailChannelSummary;
  cell: VariantChannelPriceCell;
}

interface ListedRuleDto {
  id: number;
  channelId: number;
  scope: "channel" | "category" | "product" | "variant";
  scopeId: string | null;
  ruleType: "percentage" | "fixed" | "override";
  value: string;
  scopeLabel?: string | null;
}

function statusPill(status: GuardrailStatus, marginBps: number | null) {
  if (status === "below_cost") {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-destructive/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-destructive">
        <ShieldAlert className="h-3 w-3" />
        {formatMarginBps(marginBps)} · Below Cost
      </span>
    );
  }
  if (status === "thin_margin") {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-amber-700 dark:text-amber-400">
        <AlertTriangle className="h-3 w-3" />
        {formatMarginBps(marginBps)} · Thin
      </span>
    );
  }
  if (status === "healthy") {
    return (
      <span className="inline-flex items-center rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
        {formatMarginBps(marginBps)}
      </span>
    );
  }
  if (status === "missing_cost") {
    return (
      <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
        No cost
      </span>
    );
  }
  if (status === "resolution_error") {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-destructive/15 px-1.5 py-0.5 text-[11px] font-medium text-destructive">
        Rule conflict
      </span>
    );
  }
  if (status === "excluded") {
    return <span className="text-[11px] text-muted-foreground">Excluded</span>;
  }
  return <span className="text-[11px] text-muted-foreground">No price</span>;
}

function uomBadgeLabel(variant: GuardrailVariantRow): string {
  const bucket =
    variant.uomBucket === "piece"
      ? "Unit"
      : variant.uomBucket === "pack"
        ? "Pack"
        : variant.uomBucket === "box"
          ? "Box"
          : "Case";
  return `${bucket} ×${variant.unitsPerVariant.toLocaleString()}`;
}

export default function ChannelPrices() {
  const { hasPermission } = useAuth();
  const canEditChannels = hasPermission("channels", "edit");

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<GuardrailFilter>("all");
  const [page, setPage] = useState(0);
  const [expandedProducts, setExpandedProducts] = useState<Set<number>>(() => new Set());
  const [editingCell, setEditingCell] = useState<EditingCellState | null>(null);
  const [rulesChannel, setRulesChannel] = useState<GuardrailChannelSummary | null>(null);

  const { data, isLoading, isError, error, isFetching, refetch } =
    useQuery<ChannelPriceGuardrailsReport>({
      queryKey: ["/api/channel-pricing/guardrails"],
      queryFn: ({ signal }) =>
        readCostReport(
          "/api/channel-pricing/guardrails",
          parseChannelPriceGuardrailsReport,
          signal,
        ),
      meta: { handlesLoadError: true },
    });

  const products = data?.products ?? [];
  const channels = data?.channels ?? [];
  const plans = data?.plans ?? [];

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((prod) => {
      if (filter === "below_cost" && prod.worstGuardrailStatus !== "below_cost") {
        return false;
      }
      if (
        filter === "thin_margin" &&
        prod.thinMarginSurfaceCount === 0 &&
        prod.worstGuardrailStatus !== "thin_margin"
      ) {
        return false;
      }
      if (
        filter === "uncosted" &&
        !prod.variants.some((v) => v.totalLandedCostMills === null)
      ) {
        return false;
      }
      if (
        filter === "pinned" &&
        !prod.variants.some((v) =>
          Object.values(v.channels).some((c) => c.source === "channel_pricing"),
        )
      ) {
        return false;
      }

      if (!q) return true;
      if (
        prod.productName.toLowerCase().includes(q) ||
        prod.baseSku.toLowerCase().includes(q) ||
        (prod.category ?? "").toLowerCase().includes(q)
      ) {
        return true;
      }
      return prod.variants.some(
        (v) => v.sku.toLowerCase().includes(q) || v.name.toLowerCase().includes(q),
      );
    });
  }, [products, filter, search]);

  const totalPages = Math.max(1, Math.ceil(filteredProducts.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const visibleProducts = filteredProducts.slice(
    safePage * PAGE_SIZE,
    (safePage + 1) * PAGE_SIZE,
  );

  function toggleProduct(productId: number) {
    setExpandedProducts((prev) => {
      const next = new Set(prev);
      if (next.has(productId)) next.delete(productId);
      else next.add(productId);
      return next;
    });
  }

  return (
    <div className="space-y-5 p-4 md:p-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Channel Prices & Cost Guardrails</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Single-owner price book & landed-cost floor across UOMs. Shopify Retail & Shellz Club
            tiers are read-only from their current owners; marketplace channels are managed here.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" asChild>
            <Link href="/inventory/costs">
              Manage Landed Costs
              <ArrowUpRight className="ml-1.5 h-3.5 w-3.5" />
            </Link>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isFetching}
            onClick={() => void refetch()}
          >
            <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-20">
          <div className="h-8 w-8 animate-spin rounded-full border-b-2 border-primary" />
        </div>
      ) : isError || !data ? (
        <Card role="alert" className="border-destructive/40">
          <CardContent className="flex flex-col gap-3 pt-6 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-medium">Channel price guardrails could not be loaded</p>
              <p className="text-sm text-muted-foreground">{costReportErrorMessage(error)}</p>
            </div>
            <Button
              variant="outline"
              disabled={isFetching}
              onClick={() => void refetch()}
              aria-label="Retry channel price guardrails"
            >
              <RefreshCw className={`mr-2 h-4 w-4 ${isFetching ? "animate-spin" : ""}`} />
              {isFetching ? "Retrying…" : "Retry"}
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* 4 Guardrail Summary Filter Cards */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Card
              onClick={() => {
                setFilter((prev) => (prev === "below_cost" ? "all" : "below_cost"));
                setPage(0);
              }}
              className={`cursor-pointer transition-colors ${
                filter === "below_cost"
                  ? "border-destructive ring-1 ring-destructive"
                  : data.summary.belowCostVariants > 0
                    ? "border-destructive/50 hover:border-destructive"
                    : "hover:border-primary/40"
              }`}
            >
              <CardContent className="pt-4 pb-4">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground">
                    Below Landed Cost (&lt; $0)
                  </p>
                  <ShieldAlert
                    className={`h-4 w-4 ${
                      data.summary.belowCostVariants > 0
                        ? "text-destructive"
                        : "text-muted-foreground"
                    }`}
                  />
                </div>
                <p
                  className={`mt-1.5 font-mono text-2xl font-bold ${
                    data.summary.belowCostVariants > 0 ? "text-destructive" : ""
                  }`}
                >
                  {data.summary.belowCostVariants}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Club: {data.summary.clubBelowCostVariants} · Marketplaces:{" "}
                  {data.summary.marketplaceBelowCostVariants} · Retail:{" "}
                  {data.summary.shopifyBelowCostVariants}
                </p>
              </CardContent>
            </Card>

            <Card
              onClick={() => {
                setFilter((prev) => (prev === "thin_margin" ? "all" : "thin_margin"));
                setPage(0);
              }}
              className={`cursor-pointer transition-colors ${
                filter === "thin_margin"
                  ? "border-amber-500 ring-1 ring-amber-500"
                  : "hover:border-primary/40"
              }`}
            >
              <CardContent className="pt-4 pb-4">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground">
                    Thin Pre-Fee Margin (&lt; 25%)
                  </p>
                  <AlertTriangle className="h-4 w-4 text-amber-500" />
                </div>
                <p className="mt-1.5 font-mono text-2xl font-bold">
                  {data.summary.thinMarginVariants}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Before channel fees, shipping & promos (Archon net P&amp;L)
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
                  ? "border-primary ring-1 ring-primary"
                  : "hover:border-primary/40"
              }`}
            >
              <CardContent className="pt-4 pb-4">
                <p className="text-xs font-medium text-muted-foreground">Missing Landed Cost</p>
                <p className="mt-1.5 font-mono text-2xl font-bold">
                  {data.summary.uncostedVariants}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  UOM variants awaiting PO or CSV cost in Inventory Costs
                </p>
              </CardContent>
            </Card>

            <Card
              onClick={() => {
                setFilter((prev) => (prev === "pinned" ? "all" : "pinned"));
                setPage(0);
              }}
              className={`cursor-pointer transition-colors ${
                filter === "pinned"
                  ? "border-primary ring-1 ring-primary"
                  : "hover:border-primary/40"
              }`}
            >
              <CardContent className="pt-4 pb-4">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground">
                    Explicit Channel Overrides
                  </p>
                  <Pin className="h-4 w-4 text-muted-foreground" />
                </div>
                <p className="mt-1.5 font-mono text-2xl font-bold">
                  {data.summary.explicitChannelPinCount}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  SKU prices pinned directly in Echelon across {channels.length} marketplace
                  channel{channels.length === 1 ? "" : "s"}
                </p>
              </CardContent>
            </Card>
          </div>

          {/* Search + Filter Bar */}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative max-w-md flex-1">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(0);
                }}
                placeholder="Search SKU, product name, or category…"
                className="pl-9"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ["all", `All (${data.summary.totalProducts})`],
                  ["below_cost", "Below Cost"],
                  ["thin_margin", "Thin (<25%)"],
                  ["uncosted", "Missing Cost"],
                  ["pinned", "Pinned Overrides"],
                ] as const
              ).map(([key, label]) => (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  variant={filter === key ? "default" : "outline"}
                  onClick={() => {
                    setFilter(key);
                    setPage(0);
                  }}
                >
                  {label}
                </Button>
              ))}
            </div>
          </div>

          {/* Main UOM Price & Guardrails Table */}
          <Card>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="min-w-[240px]">Product / UOM Variant</TableHead>
                    <TableHead className="min-w-[140px]">
                      <div>Landed Cost</div>
                      <div className="text-[10px] font-normal text-muted-foreground">
                        Echelon · FIFO Floor
                      </div>
                    </TableHead>
                    <TableHead className="min-w-[160px]">
                      <div className="flex items-center gap-1">
                        <span>Shopify Retail</span>
                        <Lock className="h-3 w-3 text-muted-foreground" />
                      </div>
                      <div className="text-[10px] font-normal text-muted-foreground">
                        Shopify Admin · Pull
                      </div>
                    </TableHead>
                    <TableHead className="min-w-[175px]">
                      <div className="flex items-center gap-1">
                        <span>Shellz Club Floor</span>
                        <Lock className="h-3 w-3 text-muted-foreground" />
                      </div>
                      <div className="text-[10px] font-normal text-muted-foreground">
                        Shellz Club App · Read-Only
                      </div>
                    </TableHead>
                    {channels.map((ch) => (
                      <TableHead key={ch.channelId} className="min-w-[180px]">
                        <div className="flex items-center justify-between gap-1">
                          <span>{ch.name}</span>
                          {canEditChannels && ch.editable && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-6 px-1.5 text-[11px]"
                              onClick={() => setRulesChannel(ch)}
                              title={`Manage ${ch.name} pricing rules`}
                            >
                              <Settings2 className="mr-1 h-3 w-3" />
                              Rules
                            </Button>
                          )}
                        </div>
                        <div className="text-[10px] font-normal text-muted-foreground">
                          {ch.ownerLabel} ·{" "}
                          {ch.defaultRule
                            ? formatAppliedRuleBadge(ch.defaultRule)
                            : "Retail Base"}
                        </div>
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleProducts.length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={4 + channels.length}
                        className="py-12 text-center text-sm text-muted-foreground"
                      >
                        No products match the active filter.
                      </TableCell>
                    </TableRow>
                  ) : (
                    visibleProducts.map((prod) => {
                      const isExpanded = expandedProducts.has(prod.productId);
                      return (
                        <React.Fragment key={prod.productId}>
                          {/* Product Family Header Row */}
                          <TableRow
                            className="cursor-pointer bg-muted/35 hover:bg-muted/60"
                            onClick={() => toggleProduct(prod.productId)}
                          >
                            <TableCell colSpan={4 + channels.length} className="py-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  {isExpanded ? (
                                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                                  ) : (
                                    <ChevronRight className="h-4 w-4 text-muted-foreground" />
                                  )}
                                  <span className="font-semibold text-foreground">
                                    {prod.productName}
                                  </span>
                                  <span className="font-mono text-xs text-muted-foreground">
                                    {prod.baseSku}
                                  </span>
                                  <Badge variant="outline" className="text-[10px]">
                                    {prod.variants.length} UOM
                                    {prod.variants.length === 1 ? "" : "s"}
                                  </Badge>
                                  {prod.belowCostSurfaceCount > 0 && (
                                    <Badge variant="destructive" className="text-[10px]">
                                      {prod.belowCostSurfaceCount} Below-Cost Surface
                                      {prod.belowCostSurfaceCount === 1 ? "" : "s"}
                                    </Badge>
                                  )}
                                </div>

                                <div className="flex items-center gap-3 text-xs text-muted-foreground">
                                  <span>
                                    Unit cost:{" "}
                                    <strong className="font-mono text-foreground">
                                      {prod.basePieceTotalMills !== null
                                        ? formatExactPieceMills(prod.basePieceTotalMills)
                                        : "Unrecorded"}
                                    </strong>
                                  </span>
                                  <span>
                                    On hand:{" "}
                                    <strong className="font-mono text-foreground">
                                      {prod.onHandBasePieces.toLocaleString()}
                                    </strong>{" "}
                                    pcs
                                  </span>
                                  <Link
                                    href={`/inventory/costs?productId=${prod.productId}`}
                                    onClick={(e) => e.stopPropagation()}
                                    className="inline-flex items-center text-primary hover:underline"
                                  >
                                    Cost lots
                                    <ArrowUpRight className="ml-0.5 h-3 w-3" />
                                  </Link>
                                </div>
                              </div>
                            </TableCell>
                          </TableRow>

                          {/* Variant UOM Rows (always visible so operators scan every Pack/Box/Case) */}
                          {prod.variants.map((variant) => {
                            const clubSummary = summarizeVariantClubTiers(variant, plans);
                            const dedupedTiers = buildDeduplicatedTierRows(
                              variant.shopifyRetail,
                              variant.clubTiers,
                              plans,
                            ).filter((t) => !t.isRetail);

                            return (
                              <React.Fragment key={variant.variantId}>
                                <TableRow className="align-top">
                                  {/* UOM Identity */}
                                  <TableCell>
                                    <div className="flex items-center gap-1.5">
                                      <Badge variant="secondary" className="font-mono text-[10px]">
                                        {uomBadgeLabel(variant)}
                                      </Badge>
                                      <span className="font-mono text-xs font-medium">
                                        {variant.sku}
                                      </span>
                                    </div>
                                    <p className="mt-0.5 text-xs text-muted-foreground">
                                      {variant.name}
                                    </p>
                                  </TableCell>

                                  {/* Landed Cost */}
                                  <TableCell>
                                    {variant.totalLandedCostMills !== null ? (
                                      <div>
                                        <div className="font-mono text-sm font-semibold">
                                          {formatDashboardMills(variant.totalLandedCostMills)}
                                        </div>
                                        <div className="font-mono text-[11px] text-muted-foreground">
                                          {prod.basePieceTotalMills !== null
                                            ? `${formatExactPieceMills(prod.basePieceTotalMills)}/pc`
                                            : ""}
                                        </div>
                                      </div>
                                    ) : (
                                      <Link
                                        href={`/inventory/costs?productId=${prod.productId}`}
                                        className="text-xs font-medium text-primary hover:underline"
                                      >
                                        + Enter cost
                                      </Link>
                                    )}
                                  </TableCell>

                                  {/* Shopify Retail (Read-Only Pull) */}
                                  <TableCell>
                                    {variant.shopifyRetail.priceCents !== null ? (
                                      <div className="space-y-1">
                                        <div className="flex items-center gap-1.5">
                                          <span className="font-mono text-sm font-semibold">
                                            {formatDashboardCents(variant.shopifyRetail.priceCents)}
                                          </span>
                                          <span className="text-[10px] text-muted-foreground">
                                            {variant.shopifyRetail.source === "shopify"
                                              ? "Shopify"
                                              : "Catalog"}
                                          </span>
                                        </div>
                                        <div className="flex flex-wrap items-center gap-1.5">
                                          {statusPill(
                                            variant.shopifyRetail.guardrailStatus,
                                            variant.shopifyRetail.marginBps,
                                          )}
                                          <span className="font-mono text-[11px] text-muted-foreground">
                                            {formatSignedProfitMills(
                                              variant.shopifyRetail.profitMills,
                                            )}
                                          </span>
                                        </div>
                                      </div>
                                    ) : (
                                      <span className="text-xs text-muted-foreground">
                                        Not priced
                                      </span>
                                    )}
                                  </TableCell>

                                  {/* Shellz Club Floor (Read-Only from membership.*) */}
                                  <TableCell>
                                    {clubSummary.hasAnyTier &&
                                    clubSummary.lowestPriceCents !== null ? (
                                      <div className="space-y-1">
                                        <div className="flex items-center gap-1.5">
                                          <span className="font-mono text-sm font-semibold">
                                            {formatDashboardCents(clubSummary.lowestPriceCents)}
                                          </span>
                                          {clubSummary.lowestTierName && (
                                            <Badge variant="outline" className="text-[10px]">
                                              {clubSummary.lowestTierName}
                                            </Badge>
                                          )}
                                        </div>
                                        <div className="flex flex-wrap items-center gap-1.5">
                                          {statusPill(
                                            clubSummary.worstStatus,
                                            clubSummary.lowestMarginBps,
                                          )}
                                          <span className="font-mono text-[11px] text-muted-foreground">
                                            {formatSignedProfitMills(clubSummary.lowestProfitMills)}
                                          </span>
                                        </div>
                                      </div>
                                    ) : (
                                      <span className="text-xs text-muted-foreground">
                                        Retail / Excluded
                                      </span>
                                    )}
                                  </TableCell>

                                  {/* Echelon-Owned Marketplace Channels */}
                                  {channels.map((ch) => {
                                    const cell = variant.channels[String(ch.channelId)];
                                    if (!cell) {
                                      return (
                                        <TableCell key={ch.channelId}>
                                          <span className="text-xs text-muted-foreground">—</span>
                                        </TableCell>
                                      );
                                    }
                                    const isEditable = canEditChannels && ch.editable;
                                    const isPinned = cell.source === "channel_pricing";

                                    return (
                                      <TableCell key={ch.channelId}>
                                        <button
                                          type="button"
                                          disabled={!isEditable}
                                          onClick={() =>
                                            setEditingCell({
                                              product: prod,
                                              variant,
                                              channel: ch,
                                              cell,
                                            })
                                          }
                                          className={`group w-full rounded-md border p-2 text-left transition-colors ${
                                            cell.guardrailStatus === "below_cost"
                                              ? "border-destructive/50 bg-destructive/5"
                                              : isPinned
                                                ? "border-primary/40 bg-primary/5"
                                                : "border-transparent hover:border-border hover:bg-muted/40"
                                          } ${isEditable ? "cursor-pointer" : "cursor-default"}`}
                                        >
                                          <div className="flex items-center justify-between gap-1">
                                            <span className="font-mono text-sm font-semibold">
                                              {cell.priceCents !== null
                                                ? formatDashboardCents(cell.priceCents)
                                                : "—"}
                                            </span>
                                            <div className="flex items-center gap-1">
                                              {isPinned ? (
                                                <span className="inline-flex items-center gap-0.5 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                                  <Pin className="h-2.5 w-2.5" />
                                                  Pinned
                                                </span>
                                              ) : (
                                                <span className="text-[10px] text-muted-foreground">
                                                  {formatAppliedRuleBadge(cell.appliedRule)}
                                                </span>
                                              )}
                                              {isEditable && (
                                                <Pencil className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-70" />
                                              )}
                                            </div>
                                          </div>

                                          {cell.resolutionError ? (
                                            <p className="mt-1 text-[11px] text-destructive">
                                              {cell.resolutionError.message}
                                            </p>
                                          ) : (
                                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                              {statusPill(cell.guardrailStatus, cell.marginBps)}
                                              <span className="font-mono text-[11px] text-muted-foreground">
                                                {formatSignedProfitMills(cell.profitMills)}
                                              </span>
                                            </div>
                                          )}
                                        </button>
                                      </TableCell>
                                    );
                                  })}
                                </TableRow>

                                {/* Expanded Shellz Club Tier Breakdown Row */}
                                {isExpanded && dedupedTiers.length > 0 && (
                                  <TableRow className="bg-muted/20">
                                    <TableCell colSpan={4 + channels.length} className="py-2 pl-8">
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span className="text-[11px] font-medium text-muted-foreground">
                                          Shellz Club Tiers ({variant.sku}):
                                        </span>
                                        {dedupedTiers.map((tier) => {
                                          const tierCell = Object.values(variant.clubTiers).find(
                                            (c) =>
                                              c.priceCents === tier.cell.priceCents &&
                                              c.source === tier.cell.source,
                                          );
                                          const status = tierCell?.guardrailStatus ?? "healthy";
                                          return (
                                            <div
                                              key={tier.key}
                                              className={`inline-flex items-center gap-1.5 rounded border px-2 py-1 text-xs ${
                                                status === "below_cost"
                                                  ? "border-destructive/50 bg-destructive/10"
                                                  : "bg-background"
                                              }`}
                                            >
                                              <span className="font-semibold">{tier.label}</span>
                                              {tier.subtitle && (
                                                <span className="text-[10px] text-muted-foreground">
                                                  ({tier.subtitle})
                                                </span>
                                              )}
                                              <span className="font-mono font-medium">
                                                {tier.cell.priceCents !== null
                                                  ? formatDashboardCents(tier.cell.priceCents)
                                                  : "Excluded"}
                                              </span>
                                              {tier.cell.priceCents !== null &&
                                                statusPill(status, tier.cell.marginBps)}
                                            </div>
                                          );
                                        })}
                                      </div>
                                    </TableCell>
                                  </TableRow>
                                )}
                              </React.Fragment>
                            );
                          })}
                        </React.Fragment>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>

            {/* Pagination Footer */}
            {totalPages > 1 && (
              <div className="flex items-center justify-between border-t px-4 py-3 text-xs text-muted-foreground">
                <span>
                  Showing {safePage * PAGE_SIZE + 1}–
                  {Math.min((safePage + 1) * PAGE_SIZE, filteredProducts.length)} of{" "}
                  {filteredProducts.length} products
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={safePage === 0}
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                  >
                    Previous
                  </Button>
                  <span>
                    Page {safePage + 1} / {totalPages}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={safePage >= totalPages - 1}
                    onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </Card>
        </>
      )}

      {/* Inline Channel Price + Below-Cost Circuit Breaker Dialog */}
      {editingCell && (
        <EditChannelPriceDialog
          state={editingCell}
          onClose={() => setEditingCell(null)}
        />
      )}

      {/* Channel Pricing Rules Dialog */}
      {rulesChannel && (
        <ChannelRulesDialog
          channel={rulesChannel}
          onClose={() => setRulesChannel(null)}
        />
      )}
    </div>
  );
}

function EditChannelPriceDialog({
  state,
  onClose,
}: {
  state: EditingCellState;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { product, variant, channel, cell } = state;

  const [priceInput, setPriceInput] = useState(() => formatCentsForInput(cell.priceCents));
  const [confirmBelowCost, setConfirmBelowCost] = useState(false);
  const [belowCostReason, setBelowCostReason] = useState("");
  const [saving, setSaving] = useState(false);

  const parsed = parseDollarInputToCents(priceInput);
  const preview = previewGuardrailForDraftCents({
    priceCents: parsed.valid ? parsed.cents : null,
    totalLandedCostMills: variant.totalLandedCostMills,
  });
  const isBelowCost = preview.status === "below_cost";

  const canSave =
    parsed.valid &&
    !saving &&
    (!isBelowCost || (confirmBelowCost && belowCostReason.trim().length > 0));

  async function handleSave() {
    if (!canSave) return;
    setSaving(true);
    try {
      const res = await fetch(
        `/api/channel-pricing/guardrails/channels/${channel.channelId}/variants/${variant.variantId}`,
        {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            priceCents: parsed.cents,
            expected: cell.expectedPrice,
            allowBelowLandedCost: isBelowCost ? confirmBelowCost : undefined,
            belowCostReason: isBelowCost ? belowCostReason.trim() : undefined,
          }),
        },
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json.error || "Could not save channel price");
      }
      toast({
        title: `${channel.name} price saved`,
        description: `${variant.sku} set to ${formatDashboardCents(parsed.cents)}.`,
      });
      await queryClient.invalidateQueries({ queryKey: ["/api/channel-pricing/guardrails"] });
      onClose();
    } catch (err) {
      toast({
        title: "Price update blocked",
        description: err instanceof Error ? err.message : "Verify the price and try again.",
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleClearPin() {
    setSaving(true);
    try {
      const res = await fetch(
        `/api/channel-pricing/guardrails/channels/${channel.channelId}/variants/${variant.variantId}`,
        {
          method: "DELETE",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json.error || "Could not clear pinned price");
      }
      toast({
        title: "Pinned override cleared",
        description: `${variant.sku} reverted to ${channel.name}'s rule / retail base.`,
      });
      await queryClient.invalidateQueries({ queryKey: ["/api/channel-pricing/guardrails"] });
      onClose();
    } catch (err) {
      toast({
        title: "Could not clear override",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {channel.name} Price · {variant.sku}
          </DialogTitle>
          <DialogDescription>
            {product.productName} — {variant.name} ({uomBadgeLabel(variant)})
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {/* Cost & Retail Reference Strip */}
          <div className="grid grid-cols-2 gap-3 rounded-lg border bg-muted/30 p-3 text-xs">
            <div>
              <div className="text-muted-foreground">Warehouse Landed Cost</div>
              <div className="mt-0.5 font-mono text-sm font-semibold">
                {variant.totalLandedCostMills !== null
                  ? formatDashboardMills(variant.totalLandedCostMills)
                  : "Unrecorded"}
              </div>
            </div>
            <div>
              <div className="text-muted-foreground">Shopify Retail Anchor</div>
              <div className="mt-0.5 font-mono text-sm font-semibold">
                {variant.shopifyRetail.priceCents !== null
                  ? formatDashboardCents(variant.shopifyRetail.priceCents)
                  : "Not priced"}
              </div>
            </div>
          </div>

          {/* Price Input */}
          <div className="space-y-1.5">
            <Label htmlFor="guardrail-price-input">{channel.name} Selling Price ($)</Label>
            <Input
              id="guardrail-price-input"
              value={priceInput}
              onChange={(e) => setPriceInput(e.target.value)}
              placeholder="0.00"
              className="font-mono"
              autoFocus
            />
            {parsed.error && priceInput.trim().length > 0 && (
              <p className="text-xs text-destructive">{parsed.error}</p>
            )}
          </div>

          {/* Live Pre-Fee Gross Margin Preview */}
          {parsed.valid && (
            <div className="flex items-center justify-between rounded-lg border px-3 py-2.5 text-xs">
              <span className="text-muted-foreground">Pre-Fee Gross Margin vs Landed Cost</span>
              <div className="flex items-center gap-2">
                <span className="font-mono font-semibold">
                  {formatSignedProfitMills(preview.profitMills)}
                </span>
                {statusPill(preview.status, preview.marginBps)}
              </div>
            </div>
          )}

          {/* Hard Below-Landed-Cost Circuit Breaker */}
          {isBelowCost && (
            <div className="space-y-3 rounded-lg border border-destructive/60 bg-destructive/10 p-3 text-xs">
              <div className="flex items-start gap-2 text-destructive">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <p className="font-semibold">Below-Landed-Cost Circuit Breaker</p>
                  <p className="mt-0.5 text-destructive/90">
                    {formatDashboardCents(parsed.cents)} is{" "}
                    <strong>{formatSignedProfitMills(preview.profitMills)}</strong> below your
                    warehouse landed cost (
                    {formatDashboardMills(variant.totalLandedCostMills)}
                    ) before any marketplace or shipping fees.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-2">
                <Checkbox
                  id="confirm-below-cost"
                  checked={confirmBelowCost}
                  onCheckedChange={(checked) => setConfirmBelowCost(checked === true)}
                />
                <Label htmlFor="confirm-below-cost" className="text-xs leading-snug">
                  I intentionally authorize publishing this SKU below warehouse landed cost.
                </Label>
              </div>

              {confirmBelowCost && (
                <div className="space-y-1">
                  <Label htmlFor="below-cost-reason" className="text-xs">
                    Audit Reason (required)
                  </Label>
                  <Input
                    id="below-cost-reason"
                    value={belowCostReason}
                    onChange={(e) => setBelowCostReason(e.target.value)}
                    placeholder="e.g. Discontinued clearance / loss-leader bundle"
                  />
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
          <div>
            {cell.source === "channel_pricing" && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={() => void handleClearPin()}
              >
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                Revert to Channel Rule
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button
              type="button"
              variant={isBelowCost ? "destructive" : "default"}
              disabled={!canSave}
              onClick={() => void handleSave()}
            >
              {saving
                ? "Saving…"
                : isBelowCost
                  ? "Publish Below-Cost Price"
                  : "Save Channel Price"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ChannelRulesDialog({
  channel,
  onClose,
}: {
  channel: GuardrailChannelSummary;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [ruleType, setRuleType] = useState<"percentage" | "fixed">(
    channel.defaultRule?.ruleType === "fixed" ? "fixed" : "percentage",
  );
  const [ruleValue, setRuleValue] = useState(channel.defaultRule?.value ?? "15.00");
  const [saving, setSaving] = useState(false);

  const { data, isLoading, refetch } = useQuery<{ rules: ListedRuleDto[] }>({
    queryKey: [`/api/channel-pricing/guardrails/channels/${channel.channelId}/rules`],
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/channel-pricing/guardrails/channels/${channel.channelId}/rules`,
        { credentials: "include", signal },
      );
      if (!res.ok) throw new Error("Could not load channel rules");
      return res.json();
    },
  });

  const rules = data?.rules ?? [];

  async function saveChannelDefaultRule() {
    setSaving(true);
    try {
      const res = await fetch(
        `/api/channel-pricing/guardrails/channels/${channel.channelId}/rules`,
        {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            scope: "channel",
            scopeId: null,
            ruleType,
            value: ruleValue.trim(),
          }),
        },
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not save rule");
      toast({
        title: `${channel.name} default rule updated`,
        description: `Channel-wide ${ruleType === "percentage" ? `+${ruleValue}%` : `+$${ruleValue}`} rule saved.`,
      });
      await refetch();
      await queryClient.invalidateQueries({ queryKey: ["/api/channel-pricing/guardrails"] });
    } catch (err) {
      toast({
        title: "Could not save rule",
        description: err instanceof Error ? err.message : "Check the value and try again.",
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  }

  async function removeRule(ruleId: number) {
    setSaving(true);
    try {
      const res = await fetch(
        `/api/channel-pricing/guardrails/channels/${channel.channelId}/rules/${ruleId}`,
        {
          method: "DELETE",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not delete rule");
      toast({ title: "Pricing rule deleted" });
      await refetch();
      await queryClient.invalidateQueries({ queryKey: ["/api/channel-pricing/guardrails"] });
    } catch (err) {
      toast({
        title: "Could not delete rule",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{channel.name} Pricing Rules</DialogTitle>
          <DialogDescription>
            Rules compute {channel.name} prices automatically off the Shopify Retail anchor unless a
            variant has an explicit pinned price.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="rounded-lg border p-3 space-y-3">
            <p className="text-xs font-semibold">Channel-Wide Default Markup</p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <Select
                value={ruleType}
                onValueChange={(v) => setRuleType(v as "percentage" | "fixed")}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="percentage">Markup % (+%)</SelectItem>
                  <SelectItem value="fixed">Fixed Add (+$)</SelectItem>
                </SelectContent>
              </Select>
              <Input
                value={ruleValue}
                onChange={(e) => setRuleValue(e.target.value)}
                placeholder={ruleType === "percentage" ? "15.00" : "2.00"}
                className="font-mono"
              />
              <Button
                type="button"
                disabled={saving || !ruleValue.trim()}
                onClick={() => void saveChannelDefaultRule()}
              >
                Save Default
              </Button>
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-xs font-semibold text-muted-foreground">Active Rules</p>
            {isLoading ? (
              <p className="text-xs text-muted-foreground">Loading rules…</p>
            ) : rules.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No rules configured — unpinned SKUs inherit exact Shopify Retail price.
              </p>
            ) : (
              <div className="divide-y rounded-lg border">
                {rules.map((r) => (
                  <div
                    key={r.id}
                    className="flex items-center justify-between px-3 py-2 text-xs"
                  >
                    <div>
                      <span className="font-medium capitalize">{r.scope}</span>
                      {r.scopeLabel ? ` · ${r.scopeLabel}` : r.scopeId ? ` · #${r.scopeId}` : ""}
                      <span className="ml-2 font-mono text-muted-foreground">
                        {r.ruleType === "percentage"
                          ? `+${r.value}%`
                          : r.ruleType === "fixed"
                            ? `+$${r.value}`
                            : `$${r.value}`}
                      </span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-destructive"
                      disabled={saving}
                      onClick={() => void removeRule(r.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
