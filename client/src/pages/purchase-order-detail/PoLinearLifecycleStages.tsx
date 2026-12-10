import React, { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  DollarSign,
  FileText,
  Mail,
  Package,
  Pencil,
  Plus,
  Send,
  Ship,
  Trash2,
  Truck,
  AlertTriangle,
  XCircle,
} from "lucide-react";
import { VoidVendorBillDialog } from "@/features/purchasing/VoidVendorBillDialog";
import {
  PoSeamlessFreightDutyDialog,
  usePoDirectLandedCosts,
} from "@/features/purchasing/PoSeamlessFreightDutyDialog";
import {
  PoDepositDialog,
  usePoDeposits,
} from "@/features/purchasing/PoDepositDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  computePoLinearStageStates,
  computeShipmentDeliverySteps,
  summarizePoLineReceiving,
  type PoLinearStageState,
} from "@/features/purchasing/po-linear-workspace-helpers";
import type { usePoFinancialEvidence } from "@/features/purchasing/PoFinancialEvidence";
import type { usePoShipmentCosts } from "@/features/purchasing/use-po-shipment-costs";
import type { useProcurementNavigation } from "@/hooks/use-procurement-navigation";
import { useToast } from "@/hooks/use-toast";
import { financialCommandFetchJson } from "@/lib/financial-command";
import { invalidatePurchaseCosts } from "@/lib/invalidate-purchase-costs";
import { apiRequest } from "@/lib/queryClient";
import {
  formatLandedCostPerPiece,
  projectPoLineLandedCosts,
} from "@shared/procurement/po-line-landed-cost";
import type { PurchaseLineShipping } from "@shared/procurement/purchase-line-shipping";
import { formatIntegerCents } from "@shared/utils/format-integer-cents";
import { formatCents, formatLineUnitCost } from "./po-detail-types-and-helpers";

interface RelatedShipmentItem {
  id: number;
  number: string;
  status: string;
}

interface RelatedReceiptItem {
  id: number;
  number: string;
  status: string;
}

export interface PoLinearLifecycleStagesProps {
  po: any;
  poId: number;
  lines: any[];
  shippingByLine: Map<number, PurchaseLineShipping>;
  linkedShipments: RelatedShipmentItem[];
  linkedReceipts: RelatedReceiptItem[];
  invoices: any[];
  financialEvidence: ReturnType<typeof usePoFinancialEvidence>;
  financialCompletionSupported: boolean;
  financialReviewRequired: boolean;
  shipmentCosts: ReturnType<typeof usePoShipmentCosts>;
  procurementNavigation: ReturnType<typeof useProcurementNavigation>;
  setActiveTab: (tab: string) => void;
  // Permissions & capability gates
  canEditHeader: boolean;
  canCreatePurchasing: boolean;
  canApprovePurchasing?: boolean;
  hasPurchasingEdit: boolean;
  isSoloMode: boolean;
  useNewPoEditor: boolean;
  canSendPoToVendor: boolean;
  entryBlocked: boolean;
  canPreparePurchaseEntry: boolean;
  sendToVendorPending: boolean;
  onSendToVendor: () => void;
  canSendPo: boolean;
  onOpenEmailDialog: () => void;
  canAcknowledgePo: boolean;
  onOpenAckDialog: () => void;
  canMarkPoShipped: boolean;
  markShippedPending: boolean;
  onMarkShipped: () => void;
  canMarkPoInTransit: boolean;
  markInTransitPending: boolean;
  onMarkInTransit: () => void;
  canMarkPoArrived: boolean;
  markArrivedPending: boolean;
  onMarkArrived: () => void;
  onOpenCreateShipmentDialog: () => void;
  canCreateReceiptForPo: boolean;
  onOpenReceivePicker: () => void;
  onOpenCreateInvoiceDialog: () => Promise<void>;
}

function stageBadgeStyles(state: PoLinearStageState): string {
  switch (state) {
    case "done":
      return "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300";
    case "current":
      return "border-blue-300 bg-blue-50 text-blue-800 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-300";
    case "attention":
      return "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300";
    case "upcoming":
      return "border-border bg-muted/40 text-muted-foreground";
  }
}

function StageStateIcon({ state }: { state: PoLinearStageState }) {
  if (state === "done") return <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" aria-hidden="true" />;
  if (state === "attention") return <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" aria-hidden="true" />;
  if (state === "current") return <div className="h-3.5 w-3.5 rounded-full bg-blue-600 ring-4 ring-blue-600/20 shrink-0" aria-hidden="true" />;
  return <Circle className="h-4 w-4 text-muted-foreground/50 shrink-0" aria-hidden="true" />;
}

export function PoLinearLifecycleStages(props: PoLinearLifecycleStagesProps) {
  const {
    po,
    poId,
    lines,
    shippingByLine,
    linkedShipments,
    linkedReceipts,
    invoices,
    financialEvidence,
    financialCompletionSupported,
    financialReviewRequired,
    shipmentCosts,
    procurementNavigation,
    setActiveTab,
    canEditHeader,
    canCreatePurchasing,
    canApprovePurchasing = false,
    hasPurchasingEdit,
    isSoloMode,
    useNewPoEditor,
    canSendPoToVendor,
    entryBlocked,
    canPreparePurchaseEntry,
    sendToVendorPending,
    onSendToVendor,
    canSendPo,
    onOpenEmailDialog,
    canAcknowledgePo,
    onOpenAckDialog,
    canMarkPoShipped,
    markShippedPending,
    onMarkShipped,
    canMarkPoInTransit,
    markInTransitPending,
    onMarkInTransit,
    canMarkPoArrived,
    markArrivedPending,
    onMarkArrived,
    onOpenCreateShipmentDialog,
    canCreateReceiptForPo,
    onOpenReceivePicker,
    onOpenCreateInvoiceDialog,
  } = props;

  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [linesExpanded, setLinesExpanded] = useState(() => lines.length <= 8);
  const [fastForwardingShipmentId, setFastForwardingShipmentId] = useState<number | null>(null);
  const [showSeamlessFreightDialog, setShowSeamlessFreightDialog] = useState(false);
  const [showDepositDialog, setShowDepositDialog] = useState(false);
  const [voidingInvoiceId, setVoidingInvoiceId] = useState<number | null>(null);

  const poDepositsQuery = usePoDeposits(poId, (po.currency ?? "USD") === "USD");
  const poDeposits = poDepositsQuery.data?.deposits ?? [];
  const unappliedDepositCents = poDepositsQuery.data?.unappliedDepositCents ?? 0;
  const firstAvailableDeposit = poDeposits.find(
    (dep) =>
      dep.balanceState === "available" &&
      dep.unappliedAmountCents != null &&
      dep.unappliedAmountCents > 0,
  );

  const applyDepositMutation = useMutation({
    mutationFn: async (params: {
      apPaymentId: number;
      expectedVersion: string;
      vendorInvoiceId: number;
      appliedAmountCents: number;
      invoiceNumber: string;
    }) => {
      const idempotencyKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `po-dep-apply-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      return financialCommandFetchJson<any>(
        `/api/purchase-orders/${poId}/deposits/${params.apPaymentId}/apply`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify({
            expectedVersion: params.expectedVersion,
            allocations: [
              {
                vendorInvoiceId: params.vendorInvoiceId,
                appliedAmountCents: params.appliedAmountCents,
              },
            ],
            reason: `Apply PO deposit to vendor bill ${params.invoiceNumber}`,
          }),
        },
      );
    },
    onSuccess: async (_res, vars) => {
      await queryClient.invalidateQueries({
        predicate: (q) => {
          const key = q.queryKey[0];
          return (
            typeof key === "string" &&
            (key.startsWith(`/api/purchase-orders/${poId}`) ||
              key === "/api/purchase-orders" ||
              key.startsWith("/api/vendor-invoices") ||
              key.startsWith("/api/ap-payments") ||
              key === "/api/ap/summary")
          );
        },
      });
      toast({
        title: "Deposit applied to bill",
        description: `Applied ${formatIntegerCents(vars.appliedAmountCents, "USD")} to ${vars.invoiceNumber}.`,
      });
    },
    onError: (err: Error) => {
      toast({ title: "Could not apply deposit", description: err.message, variant: "destructive" });
    },
  });

  const settleDepositAgainstPoMutation = useMutation({
    mutationFn: async (params: { apPaymentId: number; paymentNumber: string }) => {
      const idempotencyKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `po-dep-settle-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      return financialCommandFetchJson<any>(
        `/api/purchase-orders/${poId}/deposits/${params.apPaymentId}/settle-po`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify({
            reason: `Settle PO payment ${params.paymentNumber} directly against ${po.poNumber || `PO #${poId}`}`,
          }),
        },
      );
    },
    onSuccess: async (_res, vars) => {
      await invalidatePurchaseCosts(queryClient);
      await queryClient.invalidateQueries({
        predicate: (q) => {
          const key = q.queryKey[0];
          return (
            typeof key === "string" &&
            (key.startsWith(`/api/purchase-orders/${poId}`) ||
              key === "/api/purchase-orders" ||
              key.startsWith("/api/vendor-invoices") ||
              key.startsWith("/api/ap-payments") ||
              key === "/api/ap/summary")
          );
        },
      });
      toast({
        title: "Payment settled against PO",
        description: `${vars.paymentNumber} is now settled directly against ${po.poNumber || `PO #${poId}`}.`,
      });
    },
    onError: (err: Error) => {
      toast({ title: "Could not settle payment", description: err.message, variant: "destructive" });
    },
  });

  const totalOrderedPieces = lines.reduce(
    (sum: number, l: any) => sum + (Number(shippingByLine.get(l.id)?.line.orderedPieces ?? l.orderQty) || 0),
    0,
  );
  const totalReceivedPieces = lines.reduce(
    (sum: number, l: any) => sum + (Number(shippingByLine.get(l.id)?.line.receivedPieces ?? l.receivedQty) || 0),
    0,
  );
  const lineReceivingBreakdown = summarizePoLineReceiving(lines, shippingByLine);
  const activeShipments = linkedShipments.filter((s) => s.status !== "cancelled");
  const poDirectLanded = usePoDirectLandedCosts(
    poId,
    activeShipments.length === 0 && (po.currency ?? "USD") === "USD",
  );
  const poDirectCharges = poDirectLanded.data?.charges ?? [];
  const poDirectAllocByLine = new Map(
    (poDirectLanded.data?.lineAllocations ?? []).map((row) => [row.purchaseOrderLineId, row]),
  );

  const removePoDirectChargeMutation = useMutation({
    mutationFn: async (chargeId: number) => {
      const res = await apiRequest("DELETE", `/api/purchase-orders/${poId}/landed-costs/${chargeId}`);
      return res.json();
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        predicate: (q) =>
          typeof q.queryKey[0] === "string" &&
          (q.queryKey[0].startsWith(`/api/purchase-orders/${poId}`) ||
            q.queryKey[0] === "/api/purchase-orders"),
      });
      toast({
        title: "Landed charge removed",
        description: "FIFO inventory lots and order COGS updated.",
      });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const allShipmentsDeliveredOrLater =
    activeShipments.length > 0 &&
    activeShipments.every((s) => ["delivered", "costing", "closed"].includes(s.status));

  const activeInvoices = invoices.filter((inv: any) => inv.status !== "voided");
  const effectiveInventoryCostingStatus =
    activeShipments.length === 0 && poDirectCharges.length > 0
      ? "applied"
      : shipmentCosts.data?.summary.inventoryCosting;

  const stages = computePoLinearStageStates({
    poStatus: po.status,
    physicalStatus: po.physicalStatus,
    linesCount: lines.length,
    totalOrderedPieces,
    totalReceivedPieces,
    linkedShipmentsCount: activeShipments.length,
    allShipmentsDeliveredOrLater,
    financialCompletionSupported,
    financialReviewRequired,
    linkedInvoicesCount: activeInvoices.length,
    inventoryCostingStatus: effectiveInventoryCostingStatus,
    costReviewLinesCount: shipmentCosts.data?.summary.reviewLines ?? 0,
    unallocatedChargeCount: shipmentCosts.data?.summary.unallocatedChargeCount ?? 0,
  });

  const stageMap = new Map(stages.map((s) => [s.id, s]));
  const landedCosts = projectPoLineLandedCosts({ poHeader: po, poLines: lines, costs: shipmentCosts.data });
  const landedByLine = new Map(
    landedCosts.status === "complete"
      ? landedCosts.lines.map((line) => [line.purchaseOrderLineId, line])
      : [],
  );
  const currency = shipmentCosts.data?.summary.currency ?? po.currency ?? "USD";

  const openDraftOrActiveReceipts = linkedReceipts.filter((r) => ["draft", "open"].includes(r.status));
  const receivePct =
    totalOrderedPieces > 0
      ? Math.min(100, Math.round((totalReceivedPieces / totalOrderedPieces) * 100))
      : 0;

  async function fastForwardShipmentDelivered(shipment: RelatedShipmentItem) {
    if (!hasPurchasingEdit || fastForwardingShipmentId !== null) return;
    const steps = computeShipmentDeliverySteps(shipment.status);
    if (steps.length === 0) return;
    setFastForwardingShipmentId(shipment.id);
    try {
      for (const endpoint of steps) {
        if (endpoint === "book" || endpoint === "in-transit") {
          await financialCommandFetchJson(`/api/inbound-shipments/${shipment.id}/${endpoint}`, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          });
        } else {
          await apiRequest("POST", `/api/inbound-shipments/${shipment.id}/${endpoint}`, {});
        }
      }
      await Promise.all([
        queryClient.invalidateQueries({
          predicate: (q) =>
            typeof q.queryKey[0] === "string" &&
            (q.queryKey[0].startsWith(`/api/purchase-orders/${poId}`) ||
              q.queryKey[0].startsWith(`/api/inbound-shipments/${shipment.id}`) ||
              q.queryKey[0] === "/api/inbound-shipments"),
        }),
      ]);
      toast({
        title: "Shipment marked delivered",
        description: `${shipment.number} is now at dock and ready for receiving.`,
      });
    } catch (err: any) {
      toast({
        title: "Could not advance shipment automatically",
        description: err?.message || "Open the shipment to check line setup or measurements.",
        variant: "destructive",
      });
    } finally {
      setFastForwardingShipmentId(null);
    }
  }

  return (
    <div className="space-y-3 min-w-0" data-testid="po-linear-lifecycle">
      {/* Compact 5-Stage Linear Stepper Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
        {stages.map((stage) => (
          <a
            key={stage.id}
            href={`#po-stage-${stage.id}`}
            className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs transition-colors hover:bg-muted/50 min-w-0 ${
              stage.state === "current"
                ? "border-blue-400 bg-blue-50/40 dark:bg-blue-950/20"
                : stage.state === "attention"
                  ? "border-amber-400 bg-amber-50/40 dark:bg-amber-950/20"
                  : "bg-card"
            }`}
          >
            <StageStateIcon state={stage.state} />
            <div className="min-w-0">
              <div className="font-semibold truncate">
                {stage.stepNumber}. {stage.title}
              </div>
              <div className="text-[11px] text-muted-foreground truncate">{stage.badgeLabel}</div>
            </div>
          </a>
        ))}
      </div>

      {/* STAGE 1: ORDER & QUOTE + INLINE LINES */}
      <Card id="po-stage-order" data-testid="po-stage-order" className="min-w-0">
        <CardContent className="p-4 space-y-3 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <StageStateIcon state={stageMap.get("order")!.state} />
              <span className="font-semibold text-sm">1. Order &amp; Supplier Dispatch</span>
              <Badge variant="outline" className={`text-xs ${stageBadgeStyles(stageMap.get("order")!.state)}`}>
                {stageMap.get("order")!.badgeLabel}
              </Badge>
              <span className="text-xs text-muted-foreground">
                {lines.length} line{lines.length === 1 ? "" : "s"} · {totalOrderedPieces.toLocaleString()} pcs ordered
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canEditHeader && po.status === "draft" && useNewPoEditor && (
                <Button size="sm" variant="outline" asChild>
                  <Link href={`/purchase-orders/${poId}/edit`}>
                    <Pencil className="h-3.5 w-3.5 mr-1.5" />
                    Edit Lines in Composer
                  </Link>
                </Button>
              )}
              {canSendPoToVendor && po.status === "draft" && isSoloMode && (
                <Button
                  size="sm"
                  onClick={onSendToVendor}
                  disabled={entryBlocked || !canPreparePurchaseEntry || sendToVendorPending}
                >
                  <Send className="h-3.5 w-3.5 mr-1.5" />
                  {sendToVendorPending ? "Preparing..." : "Prepare & Review PO"}
                </Button>
              )}
              {canSendPo && po.status === "approved" && (
                <Button size="sm" onClick={onOpenEmailDialog}>
                  <Mail className="h-3.5 w-3.5 mr-1.5" />
                  Email PO &amp; Mark Sent
                </Button>
              )}
              {canAcknowledgePo && (
                <Button size="sm" variant="outline" onClick={onOpenAckDialog}>
                  Record Vendor Ack
                </Button>
              )}
              {lines.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="text-xs"
                  onClick={() => setLinesExpanded((prev) => !prev)}
                >
                  {linesExpanded ? (
                    <>
                      <ChevronUp className="h-3.5 w-3.5 mr-1" />
                      Hide items
                    </>
                  ) : (
                    <>
                      <ChevronDown className="h-3.5 w-3.5 mr-1" />
                      Show {lines.length} items
                    </>
                  )}
                </Button>
              )}
            </div>
          </div>

          {linesExpanded && lines.length > 0 && (
            <div className="rounded-md border overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/30">
                    <TableHead className="text-xs">SKU / Item</TableHead>
                    <TableHead className="text-right text-xs">Ordered</TableHead>
                    <TableHead className="text-right text-xs">Received</TableHead>
                    <TableHead className="text-right text-xs">Quote / pc</TableHead>
                    <TableHead className="text-right text-xs">Landed / pc</TableHead>
                    <TableHead className="text-right text-xs">Supplier Total</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {lines.map((line: any) => {
                    const shipInfo = shippingByLine.get(line.id);
                    const ordered = Number(shipInfo?.line.orderedPieces ?? line.orderQty) || 0;
                    const received = Number(shipInfo?.line.receivedPieces ?? line.receivedQty) || 0;
                    const landedLine = landedByLine.get(line.id);
                    const poDirectAlloc = poDirectAllocByLine.get(line.id);
                    const landedUnitDisplay =
                      activeShipments.length === 0 && poDirectCharges.length > 0 && poDirectAlloc
                        ? (formatLandedCostPerPiece(
                            Number(line.lineTotalCents || 0) + poDirectAlloc.totalAllocatedCents,
                            poDirectAlloc.basePieces,
                            currency,
                          ) ?? "—")
                        : landedLine
                          ? (formatLandedCostPerPiece(landedLine.totalCents, landedLine.pieces, currency) ?? "—")
                          : "—";
                    return (
                      <TableRow key={line.id}>
                        <TableCell className="py-2 max-w-[240px]">
                          <div className="font-mono text-xs font-medium truncate">{line.sku || line.lineType || "—"}</div>
                          <div className="text-xs text-muted-foreground truncate">{line.productName || line.description || "—"}</div>
                        </TableCell>
                        <TableCell className="py-2 text-right font-mono text-xs tabular-nums">
                          {ordered.toLocaleString()}
                        </TableCell>
                        <TableCell className="py-2 text-right font-mono text-xs tabular-nums">
                          <span className={received >= ordered && ordered > 0 ? "text-emerald-600 font-medium" : ""}>
                            {received.toLocaleString()}
                          </span>
                        </TableCell>
                        <TableCell className="py-2 text-right font-mono text-xs tabular-nums">
                          {formatLineUnitCost(line)}
                        </TableCell>
                        <TableCell className="py-2 text-right font-mono text-xs tabular-nums font-medium">
                          {landedUnitDisplay}
                        </TableCell>
                        <TableCell className="py-2 text-right font-mono text-xs tabular-nums">
                          {formatCents(line.lineTotalCents)}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* STAGE 2 & 3 SIDE-BY-SIDE ON WIDE SCREENS, LINEAR STACK ON COMPACT */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 min-w-0">
        {/* STAGE 2: DEPOSITS, BILLS & PAYMENTS */}
        <Card id="po-stage-bills" data-testid="po-stage-bills" className="min-w-0">
          <CardContent className="p-4 space-y-3 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 flex-wrap">
                <StageStateIcon state={stageMap.get("bills")!.state} />
                <span className="font-semibold text-sm">2. Payments &amp; Vendor Bills</span>
                <Badge variant="outline" className={`text-xs ${stageBadgeStyles(stageMap.get("bills")!.state)}`}>
                  {stageMap.get("bills")!.badgeLabel}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canApprovePurchasing &&
                  po.status !== "cancelled" &&
                  (po.currency ?? "USD") === "USD" && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setShowDepositDialog(true)}
                    >
                      <DollarSign className="h-3.5 w-3.5 mr-1" />
                      Record Payment / Wire
                    </Button>
                  )}
                {canCreatePurchasing &&
                  ["approved", "sent", "acknowledged", "partially_received", "received", "closed"].includes(po.status) && (
                    <Button size="sm" variant="outline" onClick={() => void onOpenCreateInvoiceDialog()}>
                      <Plus className="h-3.5 w-3.5 mr-1" />
                      Record Vendor Bill
                    </Button>
                  )}
                <Button size="sm" variant="ghost" className="text-xs" asChild>
                  <Link href="/purchasing/bills">Bills Hub →</Link>
                </Button>
              </div>
            </div>

            {financialEvidence.isSuccess && financialEvidence.data.state === "complete" && (() => {
              const currency = financialEvidence.data.currency;
              const poTotalCents = Math.max(0, Math.trunc(Number(po.totalCents || 0)));
              const hasBills = activeInvoices.length > 0;
              const billedOrPoCents = hasBills
                ? financialEvidence.data.invoicedAmountCents
                : poTotalCents;
              const settledBillsCents = financialEvidence.data.settledAmountCents;
              const totalPaidOrSettledCents =
                settledBillsCents != null ? settledBillsCents + unappliedDepositCents : null;
              const remainingCents =
                hasBills
                  ? financialEvidence.data.outstandingAmountCents != null
                    ? Math.max(0, financialEvidence.data.outstandingAmountCents - unappliedDepositCents)
                    : null
                  : Math.max(0, poTotalCents - unappliedDepositCents);

              const overBilledCents =
                hasBills && billedOrPoCents != null && poTotalCents > 0 && billedOrPoCents > poTotalCents
                  ? billedOrPoCents - poTotalCents
                  : 0;

              return (
                <div className="space-y-2">
                  <div className="grid grid-cols-3 gap-2 rounded-md bg-muted/40 p-2.5 text-xs">
                    <div>
                      <div className="text-muted-foreground">{hasBills ? "Billed to PO" : "PO Total"}</div>
                      <div className={`font-mono font-semibold mt-0.5 ${overBilledCents > 0 ? "text-amber-700 dark:text-amber-400" : ""}`}>
                        {billedOrPoCents != null
                          ? formatIntegerCents(billedOrPoCents, currency)
                          : "Unknown"}
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">Paid / Settled</div>
                      <div className="font-mono font-semibold text-emerald-700 dark:text-emerald-400 mt-0.5">
                        {totalPaidOrSettledCents != null
                          ? formatIntegerCents(totalPaidOrSettledCents, currency)
                          : "Unknown"}
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">Remaining</div>
                      <div className="font-mono font-semibold mt-0.5">
                        {remainingCents != null
                          ? formatIntegerCents(remainingCents, currency)
                          : "Unknown"}
                      </div>
                    </div>
                  </div>
                  {overBilledCents > 0 && (
                    <div role="status" className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50/80 dark:bg-amber-950/30 px-2.5 py-1.5 text-xs text-amber-900 dark:text-amber-200">
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" />
                      <span>
                        Billed total exceeds PO total ({formatIntegerCents(poTotalCents, currency)}) by{" "}
                        <strong className="font-mono">{formatIntegerCents(overBilledCents, currency)}</strong>. If a duplicate bill was recorded, click <strong>Void</strong> on the duplicate row below.
                      </span>
                    </div>
                  )}
                </div>
              );
            })()}

            {poDeposits.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  PO Payments &amp; Wires ({poDeposits.length})
                </div>
                {poDeposits.map((dep) => {
                  const canSettleDirectly =
                    canApprovePurchasing &&
                    po.status !== "cancelled" &&
                    dep.balanceState === "available" &&
                    dep.unappliedAmountCents != null &&
                    dep.unappliedAmountCents > 0;
                  return (
                    <div
                      key={dep.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                        <DollarSign className="h-3.5 w-3.5 text-emerald-600 shrink-0" />
                        <span className="font-mono font-medium">{dep.paymentNumber}</span>
                        {dep.depositPercent != null && (
                          <Badge variant="outline" className="text-[11px]">
                            {dep.depositPercent}%
                          </Badge>
                        )}
                        <Badge
                          variant="outline"
                          className={`text-[11px] ${
                            dep.balanceState === "fully_applied"
                              ? "border-emerald-300 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400"
                              : dep.balanceState === "available"
                                ? "border-amber-300 bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300"
                                : "capitalize"
                          }`}
                        >
                          {dep.balanceState === "fully_applied"
                            ? "Settled ✓"
                            : dep.balanceState === "available"
                              ? "Paid (unmatched)"
                              : dep.balanceState.replace(/_/g, " ")}
                        </Badge>
                        {dep.referenceNumber && (
                          <span className="text-muted-foreground font-mono truncate">
                            Ref: {dep.referenceNumber}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        {canSettleDirectly && (
                          <Button
                            size="sm"
                            variant="default"
                            className="h-7 px-2.5 text-xs"
                            disabled={settleDepositAgainstPoMutation.isPending}
                            onClick={() =>
                              settleDepositAgainstPoMutation.mutate({
                                apPaymentId: dep.apPaymentId,
                                paymentNumber: dep.paymentNumber,
                              })
                            }
                          >
                            {settleDepositAgainstPoMutation.isPending ? "Settling…" : "Settle against PO"}
                          </Button>
                        )}
                        <span className="font-mono font-semibold">
                          {formatIntegerCents(dep.totalAmountCents, "USD")}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {activeInvoices.length === 0 && poDeposits.length === 0 && (
              <p className="text-xs text-muted-foreground">
                No payments or vendor bills recorded yet. Click <strong>Record Payment / Wire</strong> to pay &amp; settle against PO prices in one step.
              </p>
            )}
            {activeInvoices.length > 0 && (
              <div className="space-y-1.5">
                {activeInvoices.slice(0, 4).map((inv: any) => {
                  const invBalance = Number(inv.balanceCents || 0);
                  const canApplyDeposit =
                    canApprovePurchasing &&
                    firstAvailableDeposit != null &&
                    firstAvailableDeposit.unappliedAmountCents != null &&
                    firstAvailableDeposit.unappliedAmountCents > 0 &&
                    ["approved", "partially_paid"].includes(inv.status) &&
                    invBalance > 0;
                  const applyCents = canApplyDeposit
                    ? Math.min(firstAvailableDeposit.unappliedAmountCents!, invBalance)
                    : 0;
                  return (
                    <div
                      key={inv.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <FileText className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        <span className="font-mono font-medium truncate">{inv.invoiceNumber}</span>
                        <Badge variant="outline" className="text-[11px] capitalize">
                          {(inv.status || "").replace(/_/g, " ")}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className="font-mono">
                          {formatCents(inv.invoicedAmountCents)}
                          {invBalance > 0 && (
                            <span className="text-muted-foreground ml-1">
                              (due {formatCents(invBalance)})
                            </span>
                          )}
                        </span>
                        {canApplyDeposit && (
                          <Button
                            size="sm"
                            variant="secondary"
                            className="h-7 px-2 text-xs"
                            disabled={applyDepositMutation.isPending}
                            onClick={() =>
                              applyDepositMutation.mutate({
                                apPaymentId: firstAvailableDeposit!.apPaymentId,
                                expectedVersion: firstAvailableDeposit!.balanceVersion,
                                vendorInvoiceId: Number(inv.id),
                                appliedAmountCents: applyCents,
                                invoiceNumber: String(inv.invoiceNumber || `Bill #${inv.id}`),
                              })
                            }
                          >
                            Apply Deposit ({formatIntegerCents(applyCents, "USD")})
                          </Button>
                        )}
                        <Link
                          href={procurementNavigation.childHref(`/ap-invoices/${inv.id}`)}
                          className="font-medium text-primary hover:underline"
                        >
                          {invBalance > 0 ? "Open / Pay Bill →" : "Open Bill →"}
                        </Link>
                        {canApprovePurchasing &&
                          Number(inv.creditedAmountCents ?? 0) === 0 &&
                          !inv.hasSupplierCreditHistory && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-6 px-1.5 text-xs text-muted-foreground hover:text-destructive"
                              aria-label={`Void bill ${inv.invoiceNumber}`}
                              onClick={() => setVoidingInvoiceId(Number(inv.id))}
                            >
                              <XCircle className="h-3.5 w-3.5 mr-1" />
                              Void
                            </Button>
                          )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        {/* STAGE 3: SHIPPING, CONTAINER & FREIGHT / DUTY COSTS */}
        <Card id="po-stage-shipping" data-testid="po-stage-shipping" className="min-w-0">
          <CardContent className="p-4 space-y-3 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 flex-wrap">
                <StageStateIcon state={stageMap.get("shipping")!.state} />
                <span className="font-semibold text-sm">3. Shipping &amp; Freight / Duty</span>
                <Badge variant="outline" className={`text-xs ${stageBadgeStyles(stageMap.get("shipping")!.state)}`}>
                  {stageMap.get("shipping")!.badgeLabel}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {canMarkPoShipped && (
                  <Button size="sm" variant="outline" onClick={onMarkShipped} disabled={markShippedPending}>
                    <Truck className="h-3.5 w-3.5 mr-1" />
                    Mark PO Shipped
                  </Button>
                )}
                {canMarkPoInTransit && (
                  <Button size="sm" variant="outline" onClick={onMarkInTransit} disabled={markInTransitPending}>
                    <Ship className="h-3.5 w-3.5 mr-1" />
                    Mark PO In Transit
                  </Button>
                )}
                {canMarkPoArrived && (
                  <Button size="sm" variant="outline" onClick={onMarkArrived} disabled={markArrivedPending}>
                    <Package className="h-3.5 w-3.5 mr-1" />
                    Mark Arrived at Dock
                  </Button>
                )}
                {hasPurchasingEdit && lines.length > 0 && po.status !== "cancelled" && (
                  <Button
                    size="sm"
                    variant="default"
                    onClick={() => setShowSeamlessFreightDialog(true)}
                  >
                    <DollarSign className="h-3.5 w-3.5 mr-1" />
                    + Add Freight / Duty / Tariff
                  </Button>
                )}
                {hasPurchasingEdit && lines.length > 0 && !["closed", "cancelled"].includes(po.status) && (
                  <Button size="sm" variant="outline" onClick={onOpenCreateShipmentDialog}>
                    <Plus className="h-3.5 w-3.5 mr-1" />
                    Create Inbound Shipment
                  </Button>
                )}
              </div>
            </div>

            {activeShipments.length === 0 ? (
              <div className="space-y-2">
                {poDirectCharges.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    Receive PO-direct and click <strong>+ Add Freight / Duty / Tariff</strong> anytime (before or weeks after dock receipt) to allocate carrier or customs bills into FIFO COGS—or create an Inbound Shipment for multi-PO containers.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {poDirectCharges.map((charge) => (
                      <div
                        key={charge.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-wrap">
                          <Badge variant="outline" className="text-[11px] capitalize">
                            {charge.costType.replace(/_/g, " ")}
                          </Badge>
                          <span className="truncate font-medium">
                            {charge.description || charge.vendorName || "PO Landed Charge"}
                          </span>
                          {charge.invoiceNumber && (
                            <span className="font-mono text-muted-foreground">#{charge.invoiceNumber}</span>
                          )}
                          <span className="text-[11px] text-muted-foreground">
                            ({charge.allocationMethod === "by_value"
                              ? "By Value"
                              : charge.allocationMethod === "by_quantity"
                                ? "By Qty"
                                : "By Line Count"})
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-semibold">{formatCents(charge.amountCents)}</span>
                          {hasPurchasingEdit && po.status !== "cancelled" && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-6 w-6 p-0 text-destructive"
                              aria-label="Remove PO landed charge"
                              disabled={removePoDirectChargeMutation.isPending}
                              onClick={() => removePoDirectChargeMutation.mutate(charge.id)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-1.5">
                {activeShipments.map((shipment) => {
                  const canFastForward =
                    hasPurchasingEdit &&
                    ["booked", "in_transit", "at_port", "customs_clearance"].includes(shipment.status);
                  const isAdvancing = fastForwardingShipmentId === shipment.id;
                  return (
                    <div
                      key={shipment.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <Ship className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        <Link
                          href={procurementNavigation.childHref(`/shipments/${shipment.id}`)}
                          className="font-mono font-medium text-primary hover:underline truncate"
                        >
                          {shipment.number}
                        </Link>
                        <Badge variant="outline" className="text-[11px] capitalize">
                          {shipment.status.replace(/_/g, " ")}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {canFastForward && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs"
                            disabled={fastForwardingShipmentId !== null}
                            onClick={() => void fastForwardShipmentDelivered(shipment)}
                          >
                            {isAdvancing ? "Advancing..." : "Mark Shipment Delivered"}
                          </Button>
                        )}
                        <Link
                          href={procurementNavigation.childHref(`/shipments/${shipment.id}?tab=costs`)}
                          className="font-medium text-primary hover:underline"
                        >
                          + Freight / Duty Bills
                        </Link>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* STAGE 4 & 5 SIDE-BY-SIDE ON WIDE SCREENS, LINEAR STACK ON COMPACT */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 min-w-0">
        {/* STAGE 4: DOCK RECEIVING */}
        <Card id="po-stage-receiving" data-testid="po-stage-receiving" className="min-w-0">
          <CardContent className="p-4 space-y-3 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 flex-wrap">
                <StageStateIcon state={stageMap.get("receiving")!.state} />
                <span className="font-semibold text-sm">4. Dock Receiving</span>
                <Badge variant="outline" className={`text-xs ${stageBadgeStyles(stageMap.get("receiving")!.state)}`}>
                  {stageMap.get("receiving")!.badgeLabel}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {openDraftOrActiveReceipts.length === 1 && (
                  <Button size="sm" variant="default" asChild>
                    <Link href={procurementNavigation.childHref(`/receiving?open=${openDraftOrActiveReceipts[0].id}`)}>
                      <Truck className="h-3.5 w-3.5 mr-1.5" />
                      Resume Receipt {openDraftOrActiveReceipts[0].number}
                    </Link>
                  </Button>
                )}
                {canCreateReceiptForPo && (
                  <Button
                    size="sm"
                    variant={openDraftOrActiveReceipts.length === 1 ? "outline" : "default"}
                    onClick={onOpenReceivePicker}
                  >
                    <Truck className="h-3.5 w-3.5 mr-1.5" />
                    Start / Continue Receiving
                  </Button>
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs gap-2 flex-wrap">
                <span className="text-muted-foreground">
                  Received <strong>{totalReceivedPieces.toLocaleString()}</strong> of{" "}
                  <strong>{totalOrderedPieces.toLocaleString()}</strong> pieces
                  {lineReceivingBreakdown.totalActiveLines > 1 && (
                    <span className="ml-1.5">
                      · <strong>{lineReceivingBreakdown.completedLines}</strong> of{" "}
                      <strong>{lineReceivingBreakdown.totalActiveLines}</strong> lines complete
                    </span>
                  )}
                </span>
                <span className="font-mono font-medium">{receivePct}%</span>
              </div>
              <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
                <div
                  className="h-full rounded-full bg-emerald-600 transition-all"
                  style={{ width: `${receivePct}%` }}
                />
              </div>
              {lineReceivingBreakdown.completedLines > 0 && lineReceivingBreakdown.openLines.length > 0 && (
                <div className="rounded-md border bg-muted/30 px-2.5 py-2 text-xs space-y-1">
                  <div className="font-medium text-foreground">
                    Still awaiting receipt ({lineReceivingBreakdown.openLines.length}{" "}
                    {lineReceivingBreakdown.openLines.length === 1 ? "line" : "lines"}):
                  </div>
                  {lineReceivingBreakdown.openLines.slice(0, 3).map((openLine) => (
                    <div key={openLine.id} className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                      <span className="font-mono text-foreground">{openLine.label}</span>
                      <span>
                        <strong className="font-mono text-foreground">
                          {openLine.receivedPieces.toLocaleString()} / {openLine.orderedPieces.toLocaleString()}
                        </strong>{" "}
                        pcs{" "}
                        {openLine.shippedPieces > openLine.receivedPieces
                          ? "(on inbound shipment — awaiting dock receipt)"
                          : "(not on an inbound shipment yet)"}
                      </span>
                    </div>
                  ))}
                  {lineReceivingBreakdown.openLines.length > 3 && (
                    <div className="text-muted-foreground">
                      +{lineReceivingBreakdown.openLines.length - 3} more open lines
                    </div>
                  )}
                </div>
              )}
            </div>

            {linkedReceipts.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {linkedReceipts.map((rcpt) => (
                  <Link
                    key={rcpt.id}
                    href={procurementNavigation.childHref(`/receiving?open=${rcpt.id}`)}
                    className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs hover:bg-muted/50"
                  >
                    <span className="font-mono font-medium text-primary">{rcpt.number}</span>
                    <span className="text-muted-foreground capitalize">({rcpt.status.replace(/_/g, " ")})</span>
                  </Link>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* STAGE 5: LANDED COGS SUMMARY */}
        <Card id="po-stage-cogs" data-testid="po-stage-cogs" className="min-w-0">
          <CardContent className="p-4 space-y-3 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 flex-wrap">
                <StageStateIcon state={stageMap.get("cogs")!.state} />
                <span className="font-semibold text-sm">5. Landed Cost &amp; FIFO COGS</span>
                <Badge variant="outline" className={`text-xs ${stageBadgeStyles(stageMap.get("cogs")!.state)}`}>
                  {stageMap.get("cogs")!.badgeLabel}
                </Badge>
              </div>
              {(shipmentCosts.data?.summary.reviewLines ?? 0) > 0 && (
                <Button size="sm" variant="outline" onClick={() => setActiveTab("lines")}>
                  <DollarSign className="h-3.5 w-3.5 mr-1" />
                  Review Landed Cost Tasks
                </Button>
              )}
            </div>

            {(() => {
              const poSupplierAmountCents =
                shipmentCosts.data?.summary.poAmountCents ?? Number(po.totalCents ?? 0);
              const poDirectFreightCents =
                activeShipments.length === 0 ? (poDirectLanded.data?.freightCents ?? 0) : 0;
              const poDirectDutyAndOtherCents =
                activeShipments.length === 0
                  ? (poDirectLanded.data?.dutyCents ?? 0) + (poDirectLanded.data?.otherCents ?? 0)
                  : 0;
              const poDirectTotalCents =
                activeShipments.length === 0 ? (poDirectLanded.data?.totalCents ?? 0) : 0;

              if (!shipmentCosts.data && poDirectCharges.length === 0) {
                return (
                  <p className="text-xs text-muted-foreground">
                    Landed cost totals combine supplier quotes, freight, duties, and any post-receipt invoice updates into FIFO inventory lots.
                  </p>
                );
              }

              const freightTotal =
                shipmentCosts.data?.totals.freightCents != null
                  ? shipmentCosts.data.totals.freightCents + poDirectFreightCents
                  : activeShipments.length === 0
                    ? Number(po.shippingCostCents ?? 0) + poDirectFreightCents
                    : null;
              const dutyTotal =
                shipmentCosts.data?.totals.dutyCents != null
                  ? shipmentCosts.data.totals.dutyCents + poDirectDutyAndOtherCents
                  : activeShipments.length === 0
                    ? Number(po.taxCents ?? 0) + poDirectDutyAndOtherCents
                    : null;
              const combinedTotal =
                shipmentCosts.data?.totals.combinedCostCents != null
                  ? shipmentCosts.data.totals.combinedCostCents + poDirectTotalCents
                  : activeShipments.length === 0
                    ? poSupplierAmountCents + poDirectTotalCents
                    : null;

              return (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 rounded-md bg-muted/40 p-2.5 text-xs">
                  <div>
                    <div className="text-muted-foreground">Supplier PO</div>
                    <div className="font-mono font-semibold mt-0.5">
                      {formatIntegerCents(poSupplierAmountCents, currency)}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Freight</div>
                    <div className="font-mono font-semibold mt-0.5">
                      {freightTotal != null ? formatIntegerCents(freightTotal, currency) : "Incomplete"}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Duties &amp; Tax</div>
                    <div className="font-mono font-semibold mt-0.5">
                      {dutyTotal != null ? formatIntegerCents(dutyTotal, currency) : "Incomplete"}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Total Landed</div>
                    <div className="font-mono font-bold text-primary mt-0.5">
                      {combinedTotal != null ? formatIntegerCents(combinedTotal, currency) : "Incomplete"}
                    </div>
                  </div>
                </div>
              );
            })()}
          </CardContent>
        </Card>
      </div>

      <PoSeamlessFreightDutyDialog
        open={showSeamlessFreightDialog}
        onOpenChange={setShowSeamlessFreightDialog}
        poId={poId}
        poNumber={po.poNumber || `PO #${poId}`}
        activeShipments={activeShipments}
      />
      <PoDepositDialog
        open={showDepositDialog}
        onOpenChange={setShowDepositDialog}
        poId={poId}
        poNumber={po.poNumber || `PO #${poId}`}
        poTotalCents={Math.max(0, Number(po.totalCents || 0))}
        alreadyCommittedCashCents={
          (financialEvidence.isSuccess && financialEvidence.data.state === "complete"
            ? Number(financialEvidence.data.paidAmountCents ?? 0)
            : 0) + unappliedDepositCents
        }
      />
      {voidingInvoiceId !== null && (
        <VoidVendorBillDialog
          invoiceId={voidingInvoiceId}
          siblingOpenInvoices={activeInvoices
            .filter(
              (inv: any) =>
                Number(inv.id) !== voidingInvoiceId &&
                ["approved", "partially_paid"].includes(inv.status) &&
                Number(inv.balanceCents || 0) > 0,
            )
            .map((inv: any) => ({
              id: Number(inv.id),
              invoiceNumber: String(inv.invoiceNumber || `Bill #${inv.id}`),
              balanceCents: Math.max(0, Math.trunc(Number(inv.balanceCents || 0))),
            }))}
          onClose={() => setVoidingInvoiceId(null)}
          onSaved={() => {
            setVoidingInvoiceId(null);
            void queryClient.invalidateQueries({
              predicate: (q) => {
                const key = q.queryKey[0];
                return (
                  typeof key === "string" &&
                  (key.startsWith(`/api/purchase-orders/${poId}`) ||
                    key === "/api/purchase-orders" ||
                    key.startsWith("/api/vendor-invoices") ||
                    key.startsWith("/api/ap-payments") ||
                    key === "/api/ap/summary")
                );
              },
            });
          }}
        />
      )}
    </div>
  );
}
