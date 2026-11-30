import React, { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Download, FileSpreadsheet, Upload, CheckCircle2, AlertCircle } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { formatDashboardMills } from "@/lib/cost-dashboard-money";
import { formatExactPieceMills } from "./unit-economics-display";

interface UploadPreviewResponse {
  apply: boolean;
  summary: {
    rowsProvided: number;
    rowsWithCost: number;
    blankRowsSkipped: number;
    productsUpdated: number;
    variantsUpdated: number;
    lotsUpdated: number;
    cogsRowsUpdated: number;
    errors: number;
  };
  results: Array<{
    rowNumber: number;
    status: "preview" | "applied" | "error";
    sku: string;
    productId: number | null;
    productName: string | null;
    costPerUnitMills: number | null;
    packCostMills: number | null;
    packLabel: string | null;
    caseCostMills: number | null;
    caseLabel: string | null;
    variantsAffected: number;
    lotsAffected: number;
    message: string | null;
  }>;
}

export function LegacyCostUploadDialog({
  open,
  onOpenChange,
  uncostedCount,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  uncostedCount: number;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<UploadPreviewResponse | null>(null);
  const [busy, setBusy] = useState(false);

  async function submitCsv(apply: boolean) {
    if (!file) {
      toast({
        title: "Choose a CSV file first",
        description: "Download the template, fill in cost_per_unit, and select your CSV file.",
        variant: "destructive",
      });
      return;
    }

    setBusy(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`/api/cogs/legacy-cost-upload${apply ? "?apply=true" : ""}`, {
        method: "POST",
        credentials: "include",
        body: fd,
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Spreadsheet upload failed");
      }
      if (apply) {
        toast({
          title: "Legacy costs applied",
          description: `Updated ${json.summary.productsUpdated} product(s), ${json.summary.variantsUpdated} pack/case variant(s), and ${json.summary.lotsUpdated} warehouse lot(s).`,
        });
        await queryClient.invalidateQueries({ queryKey: ["/api/cogs/unit-margins"] });
        await queryClient.invalidateQueries({ queryKey: ["/api/cogs/valuation"] });
        await queryClient.invalidateQueries({ queryKey: ["/api/cogs/lots"] });
        setPreview(null);
        setFile(null);
        onOpenChange(false);
      } else {
        setPreview(json);
      }
    } catch (err: unknown) {
      toast({
        title: "Spreadsheet upload failed",
        description: err instanceof Error ? err.message : "Could not process CSV file.",
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setPreview(null);
          setFile(null);
        }
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-3xl max-h-[88vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileSpreadsheet className="h-5 w-5 text-primary" />
            Upload Legacy &amp; Bulk Item Costs (CSV)
          </DialogTitle>
          <DialogDescription>
            Download the pre-filled spreadsheet, enter each item&apos;s{" "}
            <strong>cost_per_unit</strong> (base single piece, e.g. <code>0.0380</code> — Excel
            decimals are rounded to 4 places automatically), and upload. Echelon calculates every
            Pack and Case cost, updates pre-PO / $0 warehouse lots without overwriting PO lots, and
            leaves blank rows untouched so you can upload in batches.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 overflow-y-auto pr-1">
          {/* Step 1: Download Template */}
          <div className="rounded-lg border bg-muted/30 p-3.5 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="text-xs space-y-0.5">
              <p className="font-semibold text-sm text-foreground">
                1. Download Spreadsheet Template
              </p>
              <p className="text-muted-foreground">
                Includes SKU, Product Name, Pack/Case sizes, and On-Hand Units sorted by stock volume.
              </p>
            </div>
            <div className="flex flex-wrap gap-2 shrink-0">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  window.location.href = "/api/cogs/legacy-cost-template?scope=uncosted";
                }}
              >
                <Download className="mr-1.5 h-3.5 w-3.5" />
                Uncosted Only ({uncostedCount})
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  window.location.href = "/api/cogs/legacy-cost-template?scope=all";
                }}
              >
                Export All Items
              </Button>
            </div>
          </div>

          {/* Step 2: Upload & Preview */}
          <div className="rounded-lg border p-3.5 space-y-3">
            <p className="font-semibold text-sm text-foreground">
              2. Upload Filled CSV &amp; Preview Pack / Case Costs
            </p>
            <div className="flex flex-wrap items-center gap-2.5">
              <Input
                type="file"
                accept=".csv,text/csv"
                className="max-w-sm text-xs"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setPreview(null);
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!file || busy}
                onClick={() => void submitCsv(false)}
              >
                {busy && !preview ? "Checking…" : "Preview Spreadsheet"}
              </Button>
            </div>
          </div>

          {/* Preview Results */}
          {preview && (
            <div className="rounded-lg border space-y-2 overflow-hidden">
              <div className="bg-muted/40 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs border-b">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-semibold text-foreground">
                    {preview.summary.productsUpdated} product(s) ready to update
                  </span>
                  <span className="text-muted-foreground">
                    · {preview.summary.variantsUpdated} UOM variants · {preview.summary.lotsUpdated}{" "}
                    warehouse lots
                  </span>
                  {preview.summary.blankRowsSkipped > 0 && (
                    <span className="text-muted-foreground">
                      · {preview.summary.blankRowsSkipped} blank row(s) ignored
                    </span>
                  )}
                </div>
                {preview.summary.errors > 0 && (
                  <Badge variant="destructive" className="text-xs">
                    {preview.summary.errors} issue(s)
                  </Badge>
                )}
              </div>

              <div className="max-h-64 overflow-y-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-xs">Status</TableHead>
                      <TableHead className="text-xs">Product / SKU</TableHead>
                      <TableHead className="text-xs text-right">Unit Cost</TableHead>
                      <TableHead className="text-xs text-right">Pack Cost</TableHead>
                      <TableHead className="text-xs text-right">Case Cost</TableHead>
                      <TableHead className="text-xs text-right">Lots</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {preview.results.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={6} className="py-6 text-center text-xs text-muted-foreground">
                          No rows had a cost_per_unit filled in yet.
                        </TableCell>
                      </TableRow>
                    ) : (
                      preview.results.map((r, idx) => (
                        <TableRow key={`${r.rowNumber}-${idx}`}>
                          <TableCell className="text-xs">
                            {r.status === "error" ? (
                              <span className="inline-flex items-center gap-1 text-destructive font-medium">
                                <AlertCircle className="h-3.5 w-3.5" />
                                Error
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium">
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                Ready
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="text-xs">
                            <div className="font-medium text-foreground">
                              {r.productName ?? r.sku}
                            </div>
                            <div className="font-mono text-[11px] text-muted-foreground">
                              {r.sku}
                              {r.message ? ` — ${r.message}` : ""}
                            </div>
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs font-semibold">
                            {formatExactPieceMills(r.costPerUnitMills)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs">
                            {r.packCostMills !== null ? (
                              <div>
                                <div>{formatDashboardMills(r.packCostMills)}</div>
                                <div className="text-[10px] text-muted-foreground">
                                  {r.packLabel}
                                </div>
                              </div>
                            ) : (
                              "—"
                            )}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs">
                            {r.caseCostMills !== null ? (
                              <div>
                                <div>{formatDashboardMills(r.caseCostMills)}</div>
                                <div className="text-[10px] text-muted-foreground">
                                  {r.caseLabel}
                                </div>
                              </div>
                            ) : (
                              "—"
                            )}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs">
                            {r.lotsAffected}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}
        </div>

        <DialogFooter className="pt-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={!preview || busy || preview.summary.productsUpdated === 0}
            onClick={() => void submitCsv(true)}
          >
            <Upload className="mr-1.5 h-4 w-4" />
            {busy && preview
              ? "Applying…"
              : `Apply Costs${preview ? ` (${preview.summary.productsUpdated})` : ""}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
