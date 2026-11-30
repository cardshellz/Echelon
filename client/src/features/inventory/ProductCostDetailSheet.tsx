import React, { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import {
  Check,
  ExternalLink,
  Layers,
  Pencil,
  Ship,
  Tag,
} from "lucide-react";
import type {
  UnitEconomicsLotRow,
  UnitEconomicsPlan,
  UnitEconomicsProductRow,
  VariantPriceMargin,
} from "@shared/inventory/unit-economics-report";
import {
  formatDashboardCents,
  formatDashboardMills,
  parseDashboardRecostInput,
} from "@/lib/cost-dashboard-money";
import { useToast } from "@/hooks/use-toast";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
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
  buildDeduplicatedTierRows,
  formatBpsPercent,
  formatExactPieceMills,
  formatSignedProfitMills,
  marginBadgeClass,
  pickPackAndCaseVariants,
  resolveCostSourceKind,
} from "./unit-economics-display";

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

function synthesizeNormalizedPieceMargin(
  source: VariantPriceMargin | undefined,
  basePieceTotalMills: number | null,
): VariantPriceMargin {
  if (!source || source.perPiecePriceMills === null) {
    return {
      priceCents: null,
      profitMills: null,
      marginBps: null,
      perPiecePriceMills: null,
      discountBps: null,
      source: "missing",
    };
  }
  return {
    priceCents: source.priceCents,
    profitMills:
      basePieceTotalMills !== null ? source.perPiecePriceMills - basePieceTotalMills : null,
    marginBps: source.marginBps,
    perPiecePriceMills: source.perPiecePriceMills,
    discountBps: source.discountBps,
    source: source.source,
  };
}

export function ProductCostDetailSheet({
  product,
  plans,
  floorBps,
  autoFocusCostEditor = false,
  onClose,
}: {
  product: UnitEconomicsProductRow | null;
  plans: readonly UnitEconomicsPlan[];
  floorBps: number;
  autoFocusCostEditor?: boolean;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [selectedUomKey, setSelectedUomKey] = useState<string>("primary");
  const [showLegacyEditor, setShowLegacyEditor] = useState(false);
  const [unitCostInput, setUnitCostInput] = useState("");
  const [costReason, setCostReason] = useState("");
  const [savingCost, setSavingCost] = useState(false);
  const [recostLot, setRecostLot] = useState<UnitEconomicsLotRow | null>(null);

  useEffect(() => {
    if (!product) return;
    setSelectedUomKey("primary");
    const isUncosted = product.basePieceTotalMills === null || product.basePieceTotalMills <= 0;
    setShowLegacyEditor(isUncosted || autoFocusCostEditor);
    setUnitCostInput("");
    setCostReason("");
  }, [product?.productId, autoFocusCostEditor]);

  const uomChoices = useMemo(() => {
    if (!product) return [];
    const { primaryVariant } = pickPackAndCaseVariants(product);
    const items: Array<{
      key: string;
      label: string;
      pieceMode: boolean;
      costMills: number | null;
      retail: VariantPriceMargin;
      tierPrices: Record<string, VariantPriceMargin>;
    }> = [];

    for (const v of product.variants) {
      items.push({
        key: `var-${v.variantId}`,
        label: `${v.name} (×${v.unitsPerVariant.toLocaleString()})`,
        pieceMode: v.unitsPerVariant === 1,
        costMills: v.totalLandedCostMills,
        retail: v.retail,
        tierPrices: v.tierPrices,
      });
    }

    if (!product.variants.some((v) => v.unitsPerVariant === 1)) {
      const refVar = primaryVariant ?? product.variants[0];
      const synthTiers: Record<string, VariantPriceMargin> = {};
      for (const plan of plans) {
        synthTiers[plan.planId] = synthesizeNormalizedPieceMargin(
          refVar?.tierPrices[plan.planId],
          product.basePieceTotalMills,
        );
      }
      items.push({
        key: "normalized-piece",
        label: "1 Base Unit (Normalized)",
        pieceMode: true,
        costMills: product.basePieceTotalMills,
        retail: synthesizeNormalizedPieceMargin(refVar?.retail, product.basePieceTotalMills),
        tierPrices: synthTiers,
      });
    }

    return items;
  }, [product, plans]);

  if (!product) return null;

  const { primaryVariant, packVariant, caseVariant } = pickPackAndCaseVariants(product);
  const defaultKey = primaryVariant
    ? `var-${primaryVariant.variantId}`
    : uomChoices[0]?.key ?? "normalized-piece";
  const activeUom =
    uomChoices.find((c) => c.key === selectedUomKey) ??
    uomChoices.find((c) => c.key === defaultKey) ??
    uomChoices[0];

  const tierRows = activeUom
    ? buildDeduplicatedTierRows(activeUom.retail, activeUom.tierPrices, plans)
    : [];

  const sourceKind = resolveCostSourceKind(product);
  const parsedEditorInput = parseDashboardRecostInput(unitCostInput);

  async function saveLegacyProductCost() {
    if (!product || !parsedEditorInput.valid || parsedEditorInput.perPieceMills <= 0) return;
    setSavingCost(true);
    try {
      const res = await fetch(`/api/cogs/products/${product.productId}/legacy-cost`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          costPerUnit: unitCostInput.trim(),
          reason: costReason.trim() || "manual_legacy_unit_cost",
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Failed to save unit cost");
      }
      toast({
        title: "Unit cost saved",
        description: `${product.productName}: updated base unit, pack, and case costs.`,
      });
      await queryClient.invalidateQueries({ queryKey: ["/api/cogs/unit-margins"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/cogs/valuation"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/cogs/lots"] });
      setShowLegacyEditor(false);
      setUnitCostInput("");
      setCostReason("");
    } catch (err: unknown) {
      toast({
        title: "Could not save unit cost",
        description: err instanceof Error ? err.message : "Verify the amount and try again.",
        variant: "destructive",
      });
    } finally {
      setSavingCost(false);
    }
  }

  const realizedProfitCents = product.sold30dNetRevenueCents - product.sold30dCogsCents;
  const realizedMarginBps =
    product.sold30dNetRevenueCents > 0
      ? Math.round((realizedProfitCents * 10_000) / product.sold30dNetRevenueCents)
      : null;

  return (
    <>
      <Sheet open={Boolean(product)} onOpenChange={(o) => !o && onClose()}>
        <SheetContent side="right" className="w-full sm:max-w-2xl overflow-y-auto p-5 sm:p-6">
          <SheetHeader className="space-y-1.5 text-left pr-6">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs text-muted-foreground">{product.baseSku}</span>
              {product.category && (
                <Badge variant="secondary" className="text-[11px]">
                  {product.category}
                </Badge>
              )}
              {sourceKind === "po_landed" && (
                <Badge className="bg-emerald-100 text-emerald-800 border-emerald-300 hover:bg-emerald-100 dark:bg-emerald-950/60 dark:text-emerald-300 text-[11px]">
                  PO Landed
                </Badge>
              )}
              {sourceKind === "po_quote" && (
                <Badge variant="outline" className="border-sky-300 text-sky-700 dark:text-sky-300 text-[11px]">
                  PO Quote
                </Badge>
              )}
              {sourceKind === "legacy_manual" && (
                <Badge variant="outline" className="text-[11px]">
                  Legacy / Manual Cost
                </Badge>
              )}
              {sourceKind === "unrecorded" && (
                <Badge variant="destructive" className="text-[11px]">
                  Needs Cost
                </Badge>
              )}
            </div>
            <SheetTitle className="text-lg leading-snug">{product.productName}</SheetTitle>
            <SheetDescription className="text-xs">
              On hand:{" "}
              <strong className="font-mono text-foreground">
                {product.onHandBasePieces.toLocaleString()} base units
              </strong>{" "}
              · FIFO valuation:{" "}
              <strong className="font-mono text-foreground">
                {formatDashboardCents(product.onHandValueCents)}
              </strong>
            </SheetDescription>
          </SheetHeader>

          <div className="mt-5 space-y-6">
            {/* Section 1: Unit / Pack / Case Landed Cost Summary Cards */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Landed Cost by Unit of Measure
                </h3>
                {!showLegacyEditor && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => setShowLegacyEditor(true)}
                  >
                    <Pencil className="mr-1 h-3 w-3" />
                    {sourceKind === "unrecorded" ? "Set Base Unit Cost" : "Set / Override Legacy Cost"}
                  </Button>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="rounded-lg border bg-muted/20 p-3">
                  <p className="text-[11px] text-muted-foreground">1 Base Unit</p>
                  <p className="mt-0.5 font-mono text-base font-bold text-foreground">
                    {formatExactPieceMills(product.basePieceTotalMills)}
                  </p>
                  {product.basePieceTotalMills !== null && (
                    <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                      {formatExactPieceMills(product.basePieceQuoteMills)} quote +{" "}
                      {formatExactPieceMills(product.basePieceLandedAddMills)} freight
                    </p>
                  )}
                </div>

                <div className="rounded-lg border bg-muted/20 p-3">
                  <p className="text-[11px] text-muted-foreground">
                    {packVariant
                      ? `${packVariant.name} (×${packVariant.unitsPerVariant.toLocaleString()})`
                      : "Selling Pack"}
                  </p>
                  <p className="mt-0.5 font-mono text-base font-bold text-foreground">
                    {packVariant?.totalLandedCostMills != null
                      ? formatDashboardMills(packVariant.totalLandedCostMills)
                      : "—"}
                  </p>
                  {packVariant && (
                    <p className="mt-0.5 font-mono text-[10px] text-muted-foreground truncate">
                      {packVariant.sku}
                    </p>
                  )}
                </div>

                <div className="rounded-lg border bg-muted/20 p-3">
                  <p className="text-[11px] text-muted-foreground">
                    {caseVariant
                      ? `${caseVariant.name} (×${caseVariant.unitsPerVariant.toLocaleString()})`
                      : "Master Case"}
                  </p>
                  <p className="mt-0.5 font-mono text-base font-bold text-foreground">
                    {caseVariant?.totalLandedCostMills != null
                      ? formatDashboardMills(caseVariant.totalLandedCostMills)
                      : "—"}
                  </p>
                  {caseVariant && (
                    <p className="mt-0.5 font-mono text-[10px] text-muted-foreground truncate">
                      {caseVariant.sku}
                    </p>
                  )}
                </div>
              </div>

              {/* Inline Legacy / Manual Cost Editor */}
              {showLegacyEditor && (
                <div className="rounded-lg border border-primary/40 bg-primary/5 p-3.5 space-y-3">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-semibold text-foreground">
                      Set Pre-PO / Legacy Cost per Base Unit ($)
                    </p>
                    {sourceKind !== "unrecorded" && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-xs"
                        onClick={() => setShowLegacyEditor(false)}
                      >
                        Cancel
                      </Button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <Label className="text-[11px]">Cost per 1 Base Unit ($)</Label>
                      <Input
                        type="text"
                        inputMode="decimal"
                        placeholder="0.0380"
                        value={unitCostInput}
                        onChange={(e) => setUnitCostInput(e.target.value)}
                        className="mt-1 h-8 font-mono text-xs"
                        autoFocus={autoFocusCostEditor}
                      />
                    </div>
                    <div>
                      <Label className="text-[11px]">Note (optional)</Label>
                      <Input
                        placeholder="e.g. pre-PO opening cost"
                        value={costReason}
                        onChange={(e) => setCostReason(e.target.value)}
                        className="mt-1 h-8 text-xs"
                      />
                    </div>
                  </div>
                  {parsedEditorInput.valid && parsedEditorInput.perPieceMills > 0 ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-mono text-muted-foreground">
                        Unit:{" "}
                        <strong className="text-foreground">
                          {formatExactPieceMills(parsedEditorInput.perPieceMills)}
                        </strong>
                        {packVariant && (
                          <>
                            {" "}
                            · Pack (×{packVariant.unitsPerVariant}):{" "}
                            <strong className="text-foreground">
                              {formatDashboardMills(
                                parsedEditorInput.perPieceMills * packVariant.unitsPerVariant,
                              )}
                            </strong>
                          </>
                        )}
                        {caseVariant && (
                          <>
                            {" "}
                            · Case (×{caseVariant.unitsPerVariant}):{" "}
                            <strong className="text-foreground">
                              {formatDashboardMills(
                                parsedEditorInput.perPieceMills * caseVariant.unitsPerVariant,
                              )}
                            </strong>
                          </>
                        )}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        className="h-8 text-xs"
                        disabled={savingCost}
                        onClick={() => void saveLegacyProductCost()}
                      >
                        <Check className="mr-1 h-3.5 w-3.5" />
                        {savingCost ? "Saving…" : "Save Unit Cost"}
                      </Button>
                    </div>
                  ) : !parsedEditorInput.valid && parsedEditorInput.error ? (
                    <p role="alert" className="text-xs text-destructive">
                      {parsedEditorInput.error}
                    </p>
                  ) : parsedEditorInput.valid && parsedEditorInput.perPieceMills === 0 ? (
                    <p role="alert" className="text-xs text-destructive">
                      Cost per unit must be greater than $0.0000.
                    </p>
                  ) : null}
                </div>
              )}
            </div>

            {/* Section 2: Vertical Customer Tier Pricing & Margins Table (Zero Horizontal Scroll) */}
            <div className="space-y-2.5">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <Tag className="h-3.5 w-3.5" />
                  Customer Membership Tier Margins
                </h3>
                {uomChoices.length > 1 && (
                  <div className="flex flex-wrap gap-1">
                    {uomChoices.map((choice) => {
                      const isSelected = activeUom?.key === choice.key;
                      return (
                        <Button
                          key={choice.key}
                          type="button"
                          size="sm"
                          variant={isSelected ? "default" : "outline"}
                          className="h-7 px-2.5 text-[11px]"
                          onClick={() => setSelectedUomKey(choice.key)}
                        >
                          {choice.label}
                        </Button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="rounded-lg border overflow-hidden">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-muted/40">
                      <TableHead className="text-xs">Customer Tier</TableHead>
                      <TableHead className="text-xs text-right">Sell Price</TableHead>
                      <TableHead className="text-xs text-right">Landed Cost</TableHead>
                      <TableHead className="text-xs text-right">Net Profit</TableHead>
                      <TableHead className="text-xs text-right">Margin %</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {tierRows.map((row) => {
                      const pieceMode = Boolean(activeUom?.pieceMode);
                      const priceStr = pieceMode
                        ? formatExactPieceMills(row.cell.perPiecePriceMills)
                        : row.cell.priceCents !== null
                          ? formatDashboardCents(row.cell.priceCents)
                          : "—";
                      const costStr =
                        activeUom?.costMills != null
                          ? pieceMode
                            ? formatExactPieceMills(activeUom.costMills)
                            : formatDashboardMills(activeUom.costMills)
                          : "—";

                      return (
                        <TableRow
                          key={row.key}
                          className={row.isRetail ? "bg-muted/15 font-medium" : ""}
                        >
                          <TableCell className="py-2.5 text-xs">
                            <div className="flex items-center gap-1.5">
                              <span className="font-semibold text-foreground">{row.label}</span>
                              {row.cell.source === "variant_fixed_price" && (
                                <span className="rounded bg-violet-100 dark:bg-violet-950/60 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                                  FIXED
                                </span>
                              )}
                              {row.cell.source === "variant_percent" && (
                                <span className="rounded bg-indigo-100 dark:bg-indigo-950/60 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
                                  CUSTOM %
                                </span>
                              )}
                              {row.cell.source === "excluded" && (
                                <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 dark:text-slate-300">
                                  EXCL
                                </span>
                              )}
                            </div>
                            {row.subtitle && (
                              <div className="text-[11px] text-muted-foreground">{row.subtitle}</div>
                            )}
                          </TableCell>
                          <TableCell className="py-2.5 text-right font-mono text-xs font-semibold">
                            {priceStr}
                          </TableCell>
                          <TableCell className="py-2.5 text-right font-mono text-xs text-muted-foreground">
                            {costStr}
                          </TableCell>
                          <TableCell className="py-2.5 text-right font-mono text-xs">
                            {row.cell.profitMills !== null
                              ? formatSignedProfitMills(row.cell.profitMills, pieceMode)
                              : "—"}
                          </TableCell>
                          <TableCell className="py-2.5 text-right">
                            <span
                              className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold ${marginBadgeClass(
                                row.cell.marginBps,
                                floorBps,
                              )}`}
                            >
                              {formatBpsPercent(row.cell.marginBps)}
                            </span>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            </div>

            {/* Section 3: Active FIFO Cost Layers & Source PO / Shipment Links */}
            <div className="space-y-2.5">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                <Layers className="h-3.5 w-3.5" />
                Active FIFO Cost Layers ({product.lots.length})
              </h3>

              {product.lots.length === 0 ? (
                <div className="rounded-lg border py-6 text-center text-xs text-muted-foreground">
                  No active warehouse FIFO lots on hand.
                </div>
              ) : (
                <div className="space-y-2">
                  {product.lots.map((lot) => (
                    <div
                      key={lot.lotId}
                      className="rounded-lg border p-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-mono font-semibold text-foreground">
                            {lot.lotNumber}
                          </span>
                          <span className="text-muted-foreground">·</span>
                          <span className="font-mono text-muted-foreground">
                            {lot.variantSku} (×{lot.unitsPerVariant.toLocaleString()})
                          </span>
                          <span className="text-muted-foreground">
                            · {formatShortDate(lot.receivedAt)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px]">
                          {lot.purchaseOrderId ? (
                            <Link
                              href={`/purchase-orders/${lot.purchaseOrderId}`}
                              className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50/70 px-2 py-0.5 font-mono font-medium text-blue-700 hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-300"
                            >
                              {lot.poNumber ?? `PO #${lot.purchaseOrderId}`}
                              <ExternalLink className="h-3 w-3" />
                            </Link>
                          ) : (
                            <Badge variant="secondary" className="text-[10px]">
                              Legacy / Manual Lot
                            </Badge>
                          )}

                          {lot.inboundShipmentId && (
                            <Link
                              href={`/shipments/${lot.inboundShipmentId}`}
                              className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50/70 px-2 py-0.5 font-mono font-medium text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300"
                            >
                              <Ship className="h-3 w-3" />
                              {lot.shipmentNumber ?? `SHP #${lot.inboundShipmentId}`}
                              <ExternalLink className="h-3 w-3" />
                            </Link>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                        <div className="text-right font-mono text-xs">
                          <div className="font-semibold text-foreground">
                            {formatExactPieceMills(lot.totalPerPieceMills)} / unit
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {formatDashboardMills(lot.totalPerLotUnitMills)} / lot ·{" "}
                            {lot.qtyOnHand.toLocaleString()} rem
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7"
                          title="Recost this lot"
                          onClick={() => setRecostLot(lot)}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Section 4: Secondary 30-Day Realized Sales Detail */}
            {product.sold30dBasePieces > 0 && (
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Last 30 Days Realized Sales
                </h3>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div className="rounded-lg border p-2.5">
                    <p className="text-[10px] text-muted-foreground">Units Sold</p>
                    <p className="font-mono text-sm font-semibold">
                      {product.sold30dBasePieces.toLocaleString()}
                    </p>
                  </div>
                  <div className="rounded-lg border p-2.5">
                    <p className="text-[10px] text-muted-foreground">Net Revenue</p>
                    <p className="font-mono text-sm font-semibold">
                      {formatDashboardCents(product.sold30dNetRevenueCents)}
                    </p>
                  </div>
                  <div className="rounded-lg border p-2.5">
                    <p className="text-[10px] text-muted-foreground">COGS</p>
                    <p className="font-mono text-sm font-semibold">
                      {formatDashboardCents(product.sold30dCogsCents)}
                    </p>
                  </div>
                  <div className="rounded-lg border p-2.5">
                    <p className="text-[10px] text-muted-foreground">Gross Profit</p>
                    <p className="font-mono text-sm font-semibold text-emerald-600">
                      {formatDashboardCents(realizedProfitCents)}{" "}
                      {realizedMarginBps !== null && `(${formatBpsPercent(realizedMarginBps)})`}
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>
        </SheetContent>
      </Sheet>

      {recostLot && (
        <SingleLotRecostDialog lot={recostLot} onClose={() => setRecostLot(null)} />
      )}
    </>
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
