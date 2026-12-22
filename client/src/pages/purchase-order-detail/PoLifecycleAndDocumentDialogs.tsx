import React, { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { format } from "date-fns";
import { AlertTriangle, Mail, Printer } from "lucide-react";
import { readIntegerCents } from "@shared/money-read";
import { formatPaymentAmount } from "@/lib/ap-payment-command";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { canReviewSkip, dispatchUrl, readDispatchHistory, type DispatchMode } from "@/lib/supplier-dispatch-command";
import { SupplierDispatchDialog } from "./SupplierDispatchDialog";
import {
  buildInvoiceSchedulePresetNote,
  type InvoiceSchedulePreset,
} from "@/features/purchasing/po-linear-workspace-helpers";
import {
  type NavigationSnapshot,
} from "./po-detail-types-and-helpers";

export function usePoDocumentAndEmail(params: {
  poId: number | null;
  po: any;
  hasPermission: (resource: string, action: string) => boolean;
  navigate: (to: string, options?: { replace?: boolean }) => void;
  captureNavigation: () => NavigationSnapshot;
}) {
  const { poId, po, hasPermission, navigate, captureNavigation } = params;
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [showDocDialog, setShowDocDialog] = useState(false);
  const [dispatch, setDispatch] = useState<{ mode: DispatchMode; visit: NavigationSnapshot } | null>(null);
  const [showCreateInvoiceDialog, setShowCreateInvoiceDialog] = useState(false);
  const [invoiceForm, setInvoiceForm] = useState({
    invoiceNumber: "",
    amountDollars: "",
    invoiceDate: "",
    dueDate: "",
    notes: "",
  });
  const [docHtml, setDocHtml] = useState<string | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);
  const documentRequest = React.useRef(0);

  useEffect(() => {
    documentRequest.current += 1;
    setDocHtml(null);
    setDocError(null);
    setDocLoading(false);
    setShowDocDialog(false);
  }, [poId]);

  const loadDocumentPreview = async () => {
    const request = ++documentRequest.current;
    setDocLoading(true);
    setDocHtml(null);
    setDocError(null);
    try {
      const response = await fetch(`/api/purchase-orders/${poId}/document`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Unable to load the purchase order document.");
      if (typeof result.html !== "string" || !result.html) throw new Error("The document response is incomplete. Please retry.");
      if (request === documentRequest.current) setDocHtml(result.html);
    } catch (error) {
      if (request === documentRequest.current) {
        setDocError(error instanceof Error ? error.message : "Unable to load the purchase order document.");
      }
    } finally {
      if (request === documentRequest.current) setDocLoading(false);
    }
  };

  const handleDocDialogOpenChange = (open: boolean) => {
    setShowDocDialog(open);
    if (!open) {
      documentRequest.current += 1;
      setDocHtml(null);
      setDocError(null);
      setDocLoading(false);
    }
  };

  const openDispatch = (mode: DispatchMode) => {
    if (!poId || po?.id !== poId) return;
    setShowDocDialog(false);
    setDispatch({ mode, visit: captureNavigation() });
  };
  const canEmail = hasPermission("purchasing", "edit")
    && ["approved", "placed", "sent", "acknowledged", "partially_received", "received", "closed"].includes(po?.status);
  const { data, isError: deliveryReadFailed } = useQuery({
    queryKey: [poId && dispatchUrl(poId) + "/history"],
    enabled: !!poId && po?.id === poId && hasPermission("purchasing", "view") && po.status !== "draft",
    queryFn: async ({ signal }) => {
      if (!poId) throw new Error("No purchase order selected");
      return readDispatchHistory(poId, signal);
    },
    refetchInterval: query => query.state.data?.entries.some(item => item.state === "queued") ? 5_000 : false,
  });
  const latestDispatch = data?.entries[0];
  useEffect(() => {
    if (latestDispatch && latestDispatch.state !== "queued") {
      void queryClient.invalidateQueries({ queryKey: [`/api/purchase-orders/${poId}`] });
      void queryClient.invalidateQueries({ queryKey: [`/api/purchase-orders/${poId}/history`] });
      void queryClient.invalidateQueries({ queryKey: ["/api/purchase-orders"] });
    }
  }, [poId, latestDispatch?.id, latestDispatch?.state, latestDispatch?.channel, queryClient]);

  const createInvoiceMutation = useMutation({
    onMutate: captureNavigation,
    mutationFn: async () => {
      if (!hasPermission("purchasing", "create")) throw new Error("Purchasing create permission is required to create an invoice.");
      const idempotencyKey = (
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? (crypto as any).randomUUID()
          : `po-invoice-${Date.now()}-${Math.random().toString(36).slice(2)}`
      ) as string;
      const res = await fetch("/api/vendor-invoices", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          vendorId: po.vendorId,
          invoiceNumber: invoiceForm.invoiceNumber,
          currency: po.currency || "USD",
          paymentTermsDays: po.paymentTermsDays,
          paymentTermsType: po.paymentTermsType,
          invoiceDate: invoiceForm.invoiceDate || undefined,
          dueDate: invoiceForm.dueDate || undefined,
          notes: invoiceForm.notes || undefined,
          internalNotes: `Auto-created from ${po.poNumber}`,
          poIds: [po.id],
        }),
      });
      if (!res.ok) { const err = await res.json(); throw new Error(err.error || "Failed to create invoice"); }
      return res.json();
    },
    onSuccess: (invoice, _variables, context) => {
      if (context?.poId) queryClient.invalidateQueries({ queryKey: [`/api/purchase-orders/${context.poId}`] });
      toast({ title: "Invoice created", description: `Invoice ${invoice.invoiceNumber} created and linked to this PO.` });
      if (!context?.isCurrent()) return;
      setShowCreateInvoiceDialog(false);
      navigate(context.childHref(`/ap-invoices/${invoice.id}`));
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const openCreateInvoiceDialogFromPo = async () => {
    if (!hasPermission("purchasing", "create")) return;
    let invoiceNumber = "";
    try {
      const res = await fetch("/api/vendor-invoices/next-number");
      if (res.ok) {
        const data = await res.json();
        invoiceNumber = data.invoiceNumber;
      }
    } catch {}
    setInvoiceForm({
      invoiceNumber,
      amountDollars: ((Number(po?.totalCents) || 0) / 100).toString(),
      invoiceDate: new Date().toISOString().slice(0, 10),
      dueDate: "",
      notes: "",
    });
    setShowCreateInvoiceDialog(true);
  };

  return {
    showDocDialog,
    setShowDocDialog,
    handleDocDialogOpenChange,
    docHtml,
    docLoading,
    docError,
    loadDocumentPreview,
    canEmail,
    dispatch: dispatch?.visit.isCurrent() ? dispatch : null,
    openDispatch,
    closeDispatch: () => setDispatch(null),
    deliveryReadFailed,
    latestDispatch,
    sendingSkipped: po?.status === "placed" || po?.physicalStatus === "placed" || data?.sendingSkipped === true,
    canReviewSkip: !deliveryReadFailed && !!data && canReviewSkip(data),
    showCreateInvoiceDialog,
    setShowCreateInvoiceDialog,
    invoiceForm,
    setInvoiceForm,
    createInvoiceMutation,
    openCreateInvoiceDialogFromPo,
  };
}

export type PoDocumentAndEmailController = ReturnType<typeof usePoDocumentAndEmail>;

export function PoLifecycleDialogs(props: {
  po: any;
  poId: number | null;
  docAndEmail: PoDocumentAndEmailController;
  canSkipSending: boolean;
  canCreatePurchasing: boolean;
  // Close short
  showCloseShortDialog: boolean;
  setShowCloseShortDialog: (open: boolean) => void;
  closeShortReason: string;
  setCloseShortReason: (reason: string) => void;
  canCloseShortPo: boolean;
  closeShortEndpoint: string | undefined;
  closeShortPending: boolean;
  closeShortError: Error | null;
  onConfirmCloseShort: (command: { purchaseOrderId: number; endpoint: string; reason: string }) => void;
  // Cancel
  showCancelDialog: boolean;
  setShowCancelDialog: (open: boolean) => void;
  canCancelPo: boolean;
  cancellationLabel: string;
  cancelReason: string;
  setCancelReason: (reason: string) => void;
  cancelPending: boolean;
  cancelError: string | null;
  onConfirmCancel: (reason: string) => void;
  // Delivery Schedule
  showScheduleDialog: boolean;
  setShowScheduleDialog: (open: boolean) => void;
  canSetRequestedDelivery: boolean;
  approveSchedule: boolean;
  canSaveSchedule: boolean;
  scheduleError: string;
  scheduleMinimumDate: string;
  canSetConfirmedDelivery: boolean;
  scheduleData: { expectedDeliveryDate: string; confirmedDeliveryDate: string; notes: string };
  setScheduleData: React.Dispatch<React.SetStateAction<{ expectedDeliveryDate: string; confirmedDeliveryDate: string; notes: string }>>;
  updateSchedulePending: boolean;
  onSaveSchedule: () => void;
  // Vendor Acknowledgment
  showAckDialog: boolean;
  setShowAckDialog: (open: boolean) => void;
  ackData: { vendorRefNumber: string; confirmedDeliveryDate: string };
  setAckData: React.Dispatch<React.SetStateAction<{ vendorRefNumber: string; confirmedDeliveryDate: string }>>;
  acknowledgePending: boolean;
  onConfirmAcknowledge: () => void;
  existingInvoices?: any[];
  childHref?: (path: string) => string;
}) {
  const {
    po,
    poId,
    docAndEmail,
    canCreatePurchasing,
    existingInvoices = [],
    childHref = (p: string) => p,
    showCloseShortDialog,
    setShowCloseShortDialog,
    closeShortReason,
    setCloseShortReason,
    canCloseShortPo,
    closeShortEndpoint,
    closeShortPending,
    closeShortError,
    onConfirmCloseShort,
    showCancelDialog,
    setShowCancelDialog,
    canCancelPo,
    cancellationLabel,
    cancelReason,
    setCancelReason,
    cancelPending,
    cancelError,
    onConfirmCancel,
    showScheduleDialog,
    setShowScheduleDialog,
    scheduleMinimumDate,
    canSetRequestedDelivery,
    approveSchedule,
    canSaveSchedule,
    scheduleError,
    canSetConfirmedDelivery,
    scheduleData,
    setScheduleData,
    updateSchedulePending,
    onSaveSchedule,
    showAckDialog,
    setShowAckDialog,
    ackData,
    setAckData,
    acknowledgePending,
    onConfirmAcknowledge,
  } = props;

  return (
    <>
      <Dialog open={showCloseShortDialog} onOpenChange={(open) => { if (!closeShortPending) setShowCloseShortDialog(open); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Close Purchase Order Short</DialogTitle>
            <DialogDescription>
              {po.status === "closed" && po.physicalStatus === "short_closed"
                ? "The saved purchase order is already closed short. Close this dialog to review its current state."
                : canCloseShortPo
                  ? "Close the remaining receipt work with an approved reason. This does not record additional received goods."
                  : "Close-short is unavailable for the current purchase order or your current permissions. Reload the purchase order to review its state."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <Label htmlFor="po-close-short-reason">Reason *</Label>
            <Textarea
              id="po-close-short-reason"
              value={closeShortReason}
              disabled={closeShortPending}
              onChange={(event) => setCloseShortReason(event.target.value)}
              placeholder="Why will the remaining goods not be received?"
              rows={3}
            />
            {closeShortError && <p role="alert" className="text-sm text-destructive">{closeShortError.message}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={closeShortPending} onClick={() => setShowCloseShortDialog(false)}>Back</Button>
              <Button
                disabled={!canCloseShortPo || !closeShortReason.trim() || closeShortPending}
                onClick={() => {
                  if (poId && closeShortEndpoint) {
                    onConfirmCloseShort({ purchaseOrderId: poId, endpoint: closeShortEndpoint, reason: closeShortReason });
                  }
                }}
              >
                {closeShortPending ? "Saving…" : "Confirm close short"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ── Cancel Dialog ── */}
      <Dialog open={showCancelDialog} onOpenChange={setShowCancelDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-red-500" />
              {cancellationLabel} Purchase Order
            </DialogTitle>
            <DialogDescription>
              {canCancelPo
                ? `This permanently cancels ${po.poNumber}. Give a reason before confirming.`
                : po.status === "cancelled"
                  ? "The saved purchase order is already cancelled. Close this dialog to review its current state."
                  : "Cancellation is unavailable for the current purchase order or your current permissions."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="po-cancel-reason">Reason *</Label>
              <Textarea
                id="po-cancel-reason"
                disabled={cancelPending}
                value={cancelReason}
                onChange={e => setCancelReason(e.target.value)}
                placeholder="Why is this PO being cancelled?"
                rows={3}
              />
            </div>
            {cancelError && po.status !== "cancelled" && <p role="alert" className="text-sm text-destructive">{cancelError}</p>}
            <div className="flex gap-2 justify-end">
              <Button variant="outline" disabled={cancelPending} onClick={() => setShowCancelDialog(false)}>Back</Button>
              <Button
                variant="destructive"
                onClick={() => onConfirmCancel(cancelReason)}
                disabled={!canCancelPo || !cancelReason.trim() || cancelPending || !!cancelError}
              >
                {cancelPending ? "Saving..." : `Confirm ${cancellationLabel}`}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ── Delivery Schedule Dialog ── */}
      <Dialog open={showScheduleDialog} onOpenChange={setShowScheduleDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delivery Schedule</DialogTitle>
            <DialogDescription>Update requested and vendor-confirmed delivery dates.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="schedule-requested">Requested Delivery Date</Label>
              <Input id="schedule-requested"
                disabled={!canSetRequestedDelivery || updateSchedulePending}
                type="date"
                min={scheduleMinimumDate || undefined}
                value={scheduleData.expectedDeliveryDate}
                onChange={event => setScheduleData(previous => ({
                  ...previous,
                  expectedDeliveryDate: event.target.value,
                }))}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="schedule-confirmed">Vendor Confirmed Delivery Date</Label>
              <Input id="schedule-confirmed"
                type="date"
                min={scheduleMinimumDate || undefined}
                value={scheduleData.confirmedDeliveryDate}
                disabled={!canSetConfirmedDelivery || updateSchedulePending}
                onChange={event => setScheduleData(previous => ({
                  ...previous,
                  confirmedDeliveryDate: event.target.value,
                }))}
              />
            </div>
            <div className="space-y-2">
              {!canSetRequestedDelivery && <p>A purchasing approver can change the requested date.</p>}
              {approveSchedule && <p>This approves a revised supplier copy. Dispatch it separately after saving.</p>}
              <Label htmlFor="schedule-reason">{approveSchedule ? "Reason for changing the requested date" : "Change Note"}</Label>
              <Textarea id="schedule-reason" maxLength={500} disabled={updateSchedulePending}
                value={scheduleData.notes}
                onChange={event => setScheduleData(previous => ({ ...previous, notes: event.target.value }))}
                placeholder="Reason for the schedule correction"
                rows={3}
              />
            </div>
            {scheduleError && <p role="alert">{scheduleError}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" disabled={updateSchedulePending} onClick={() => setShowScheduleDialog(false)}>Cancel</Button>
              <Button
                onClick={onSaveSchedule}
                disabled={updateSchedulePending || !canSaveSchedule}
              >
                {updateSchedulePending ? "Saving..." : approveSchedule ? "Approve revised date" : "Save Schedule"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={showAckDialog} onOpenChange={setShowAckDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Vendor Acknowledgment</DialogTitle>
            <DialogDescription>Record the vendor's acknowledgment of this PO.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>Vendor Reference #</Label>
              <Input
                value={ackData.vendorRefNumber}
                onChange={e => setAckData(prev => ({ ...prev, vendorRefNumber: e.target.value }))}
                placeholder="Vendor's order confirmation number"
                className="h-10"
              />
            </div>
            <div className="space-y-2">
              <Label>Confirmed Delivery Date</Label>
              <Input
                type="date"
                min={scheduleMinimumDate || undefined}
                value={ackData.confirmedDeliveryDate}
                onChange={e => setAckData(prev => ({ ...prev, confirmedDeliveryDate: e.target.value }))}
                className="h-10"
              />
            </div>
            <div className="flex gap-2 justify-end">
              <Button variant="outline" onClick={() => setShowAckDialog(false)}>Cancel</Button>
              <Button
                onClick={onConfirmAcknowledge}
                disabled={acknowledgePending}
              >
                {acknowledgePending ? "Saving..." : "Record Acknowledgment"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ── PO Document Dialog ── */}
      <Dialog open={docAndEmail.showDocDialog} onOpenChange={docAndEmail.handleDocDialogOpenChange}>
        <DialogContent className="max-w-4xl w-[95vw] h-[90vh] flex flex-col p-0">
          <DialogHeader className="px-6 py-4 border-b flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between space-y-0">
            <DialogTitle className="text-base font-semibold pr-8">
              Purchase Order — {po?.poNumber}
            </DialogTitle>
            <div className="flex gap-2 self-end sm:self-auto">
              <Button
                size="sm"
                variant="outline"
                disabled={!docAndEmail.canEmail || docAndEmail.docLoading || !docAndEmail.docHtml || !!docAndEmail.docError}
                onClick={() => docAndEmail.openDispatch("email")}
              >
                <Mail className="h-4 w-4 mr-2" />
                Email to Vendor
              </Button>
              <Button
                size="sm"
                disabled={docAndEmail.docLoading || !docAndEmail.docHtml || !!docAndEmail.docError}
                onClick={() => {
                  const iframe = document.getElementById("po-doc-iframe") as HTMLIFrameElement | null;
                  iframe?.contentWindow?.print();
                }}
              >
                <Printer className="h-4 w-4 mr-2" />
                Print
              </Button>
            </div>
          </DialogHeader>
          <div className="flex-1 overflow-hidden">
            {docAndEmail.docLoading ? (
              <div className="flex items-center justify-center h-full">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
              </div>
            ) : docAndEmail.docError ? (
              <div role="alert" className="p-6 space-y-3">
                <p className="font-medium">The supplier document could not be generated.</p>
                <p className="text-sm text-muted-foreground">{docAndEmail.docError}</p>
                <Button variant="outline" onClick={() => void docAndEmail.loadDocumentPreview()}>Retry document</Button>
              </div>
            ) : docAndEmail.docHtml ? (
              <iframe
                id="po-doc-iframe"
                sandbox="allow-same-origin allow-modals"
                referrerPolicy="no-referrer"
                srcDoc={docAndEmail.docHtml}
                className="w-full h-full border-0"
                title="PO Document"
              />
            ) : null}
          </div>
        </DialogContent>
      </Dialog>

      {poId && docAndEmail.dispatch && docAndEmail.dispatch.visit.poId === poId && (
        <SupplierDispatchDialog poId={poId} poNumber={po.poNumber}
          canSkipSending={props.canSkipSending}
          defaultEmail={po.vendor?.email || po.vendorContactEmail || ""}
          initialMode={docAndEmail.dispatch.mode} isCurrent={docAndEmail.dispatch.visit.isCurrent}
          close={docAndEmail.closeDispatch} />
      )}

      {/* ── Create Invoice from PO Dialog ── */}
      {(() => {
        const activePoInvoices = existingInvoices.filter((inv: any) => inv?.status && inv.status !== "voided");
        const existingBilledCents = activePoInvoices.reduce(
          (sum: number, inv: any) => sum + readIntegerCents(inv.invoicedAmountCents ?? 0, "inv.invoicedAmountCents", true),
          0,
        );
        const poTotalCents = readIntegerCents(po?.totalCents ?? 0, "po.totalCents", true);
        const isAlreadyFullyBilled = activePoInvoices.length > 0 && poTotalCents > 0 && existingBilledCents >= poTotalCents;

        return (
          <CreatePoInvoiceDialog
            po={po}
            docAndEmail={docAndEmail}
            canCreatePurchasing={canCreatePurchasing}
            activePoInvoices={activePoInvoices}
            existingBilledCents={existingBilledCents}
            poTotalCents={poTotalCents}
            isAlreadyFullyBilled={isAlreadyFullyBilled}
            childHref={childHref}
          />
        );
      })()}
    </>
  );
}

function CreatePoInvoiceDialog(props: {
  po: any;
  docAndEmail: PoDocumentAndEmailController;
  canCreatePurchasing: boolean;
  activePoInvoices: any[];
  existingBilledCents: number;
  poTotalCents: number;
  isAlreadyFullyBilled: boolean;
  childHref: (path: string) => string;
}) {
  const {
    po,
    docAndEmail,
    canCreatePurchasing,
    activePoInvoices,
    existingBilledCents,
    poTotalCents,
    isAlreadyFullyBilled,
    childHref,
  } = props;
  const [confirmOverBilling, setConfirmOverBilling] = useState(false);

  useEffect(() => {
    if (docAndEmail.showCreateInvoiceDialog) {
      setConfirmOverBilling(false);
    }
  }, [docAndEmail.showCreateInvoiceDialog]);

  return (
    <Dialog open={docAndEmail.showCreateInvoiceDialog} onOpenChange={docAndEmail.setShowCreateInvoiceDialog}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Create Invoice from PO</DialogTitle>
          <DialogDescription>
            Pre-filled from {po?.poNumber}. Edit any field before creating.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {isAlreadyFullyBilled && (
            <div role="alert" className="rounded-md border border-amber-400 bg-amber-50 dark:bg-amber-950/35 p-3 text-xs space-y-2">
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="font-semibold text-amber-950 dark:text-amber-200">
                    {po?.poNumber} is already 100% billed ({formatPaymentAmount(existingBilledCents)} of {formatPaymentAmount(poTotalCents)})
                  </p>
                  <p className="text-amber-900 dark:text-amber-300">
                    To record a payment against an existing bill, open it directly instead of creating a duplicate full-PO bill:
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5 pl-6">
                {activePoInvoices.map((inv: any) => (
                  <Button
                    key={inv.id}
                    asChild
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs bg-background"
                    onClick={() => docAndEmail.setShowCreateInvoiceDialog(false)}
                  >
                    <Link href={childHref(`/ap-invoices/${inv.id}`)}>
                      Open {inv.invoiceNumber} ({formatPaymentAmount(readIntegerCents(inv.invoicedAmountCents ?? 0, "inv.invoicedAmountCents", true))}) →
                    </Link>
                  </Button>
                ))}
              </div>
              <label className="flex items-start gap-2 pl-6 pt-1 cursor-pointer text-amber-950 dark:text-amber-200 font-medium">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={confirmOverBilling}
                  onChange={(e) => setConfirmOverBilling(e.target.checked)}
                />
                <span>I confirm this is an intentional additional vendor bill (will exceed PO total)</span>
              </label>
            </div>
          )}
          <div className="space-y-2">
            <Label>Vendor</Label>
            <div className="text-sm font-medium p-2 bg-muted rounded-md">{po?.vendor?.name || `Vendor #${po?.vendorId}`}</div>
          </div>
          <div className="space-y-2">
            <Label>Invoice Number *</Label>
            <Input
              value={docAndEmail.invoiceForm.invoiceNumber}
              onChange={(e) => docAndEmail.setInvoiceForm(f => ({ ...f, invoiceNumber: e.target.value }))}
              placeholder="INV-..."
            />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label>Invoice Date</Label>
              <Input
                type="date"
                value={docAndEmail.invoiceForm.invoiceDate}
                onChange={(e) => docAndEmail.setInvoiceForm(f => ({ ...f, invoiceDate: e.target.value }))}
              />
            </div>
            <div className="space-y-2">
              <Label>Due Date</Label>
              <Input
                type="date"
                value={docAndEmail.invoiceForm.dueDate}
                onChange={(e) => docAndEmail.setInvoiceForm(f => ({ ...f, dueDate: e.target.value }))}
              />
            </div>
          </div>
          <div className="space-y-2">
            <Label>Payment Schedule / Deposit Tag</Label>
            <div className="flex flex-wrap gap-1.5">
              {(["full", "deposit_30", "deposit_50", "balance_70"] as InvoiceSchedulePreset[]).map((preset) => {
                const built = buildInvoiceSchedulePresetNote(
                  preset,
                  po?.poNumber || `PO #${po?.id ?? ""}`,
                  po?.totalCents,
                  po?.currency || "USD",
                );
                const isActive =
                  preset === "full"
                    ? !docAndEmail.invoiceForm.notes.includes("deposit schedule") && !docAndEmail.invoiceForm.notes.includes("balance schedule")
                    : docAndEmail.invoiceForm.notes === built.note;
                return (
                  <Button
                    key={preset}
                    type="button"
                    size="sm"
                    variant={isActive ? "default" : "outline"}
                    className="h-7 text-xs"
                    onClick={() =>
                      docAndEmail.setInvoiceForm((f) => ({
                        ...f,
                        notes: built.note,
                      }))
                    }
                  >
                    {built.label}
                  </Button>
                );
              })}
            </div>
          </div>
          <div className="space-y-2">
            <Label>Notes</Label>
            <Input
              value={docAndEmail.invoiceForm.notes}
              onChange={(e) => docAndEmail.setInvoiceForm(f => ({ ...f, notes: e.target.value }))}
              placeholder="Optional notes"
            />
          </div>
          <div className="p-2 bg-muted/50 rounded text-xs text-muted-foreground">
            This invoice will be linked to {po?.poNumber} and PO line items will be auto-imported.
          </div>
          <div className="flex gap-2 justify-end">
            <Button variant="outline" onClick={() => docAndEmail.setShowCreateInvoiceDialog(false)}>Cancel</Button>
            <Button
              onClick={() => docAndEmail.createInvoiceMutation.mutate()}
              disabled={
                !canCreatePurchasing ||
                docAndEmail.createInvoiceMutation.isPending ||
                !docAndEmail.invoiceForm.invoiceNumber.trim() ||
                (isAlreadyFullyBilled && !confirmOverBilling)
              }
            >
              {docAndEmail.createInvoiceMutation.isPending ? "Creating..." : "Create Invoice"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
