import React, { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { AlertTriangle, Mail, Printer } from "lucide-react";
import { linkedBillList } from "./po-invoice-command";
import { formatPaymentAmount } from "@/lib/ap-payment-command";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { usePoInvoiceCreation } from "./use-po-invoice-creation";
import { Checkbox } from "@/components/ui/checkbox";
import { canReviewSkip, dispatchUrl, readDispatchHistory, type DispatchMode } from "@/lib/supplier-dispatch-command";
import { SupplierDispatchDialog } from "./SupplierDispatchDialog";
import { PoScheduleDialog, type PoScheduleDialogProps } from "./PoScheduleDialog";
import {
  buildInvoiceSchedulePresetNote,
  type InvoiceSchedulePreset,
} from "@/features/purchasing/po-linear-workspace-helpers";
import {
  type NavigationSnapshot,
} from "./po-detail-types-and-helpers";

export type PoDocumentMode = "print" | "pdf";

export function usePoDocumentAndEmail(params: {
  poId: number | null;
  po: any;
  hasPermission: (resource: string, action: string) => boolean;
  navigate: (to: string, options?: { replace?: boolean }) => void;
  captureNavigation: () => NavigationSnapshot;
}) {
  const { poId, po, hasPermission, captureNavigation } = params;
  const invoicing = usePoInvoiceCreation(params);
  const queryClient = useQueryClient();

  const [showDocDialog, setShowDocDialog] = useState(false);
  const [documentMode, setDocumentMode] = useState<PoDocumentMode>("print");
  const [dispatch, setDispatch] = useState<{ mode: DispatchMode; visit: NavigationSnapshot } | null>(null);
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
    if (!poId || po?.id !== poId || !hasPermission("purchasing", "view")) return;
    const request = ++documentRequest.current;
    setDocLoading(true);
    setDocHtml(null);
    setDocError(null);
    try {
      const response = await fetch(`/api/purchase-orders/${poId}/document`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Unable to load the purchase order document.");
      if (typeof result.html !== "string" || !result.html.trim()) throw new Error("The document response is incomplete. Please retry.");
      if (request === documentRequest.current) setDocHtml(result.html);
    } catch (error) {
      if (request === documentRequest.current) {
        setDocError(error instanceof Error ? error.message : "Unable to load the purchase order document.");
      }
    } finally {
      if (request === documentRequest.current) setDocLoading(false);
    }
  };

  const openDocumentPreview = async (mode: PoDocumentMode = "print") => {
    if (!poId || po?.id !== poId || !hasPermission("purchasing", "view")) return;
    setDocumentMode(mode);
    setShowDocDialog(true);
    await loadDocumentPreview();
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
    handleDocDialogOpenChange(false);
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

  return {
    showDocDialog,
    documentMode,
    openDocumentPreview,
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
    ...invoicing,
  };
}

export type PoDocumentAndEmailController = ReturnType<typeof usePoDocumentAndEmail>;

export function PoLifecycleDialogs(props: PoScheduleDialogProps & {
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
  // Vendor Acknowledgment
  showAckDialog: boolean;
  setShowAckDialog: (open: boolean) => void;
  ackData: { vendorRefNumber: string; confirmedDeliveryDate: string };
  setAckData: React.Dispatch<React.SetStateAction<{ vendorRefNumber: string; confirmedDeliveryDate: string }>>;
  acknowledgePending: boolean;
  onConfirmAcknowledge: () => void;
  invoiceListReady: boolean;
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
    showAckDialog,
    setShowAckDialog,
    ackData,
    setAckData,
    acknowledgePending,
    onConfirmAcknowledge,
  } = props;
  const documentFrame = React.useRef<HTMLIFrameElement>(null);
  const [printReady, setPrintReady] = useState(false);
  const [printError, setPrintError] = useState("");
  const pdfMode = docAndEmail.documentMode === "pdf";
  useEffect(() => {
    if (docAndEmail.docLoading || !docAndEmail.showDocDialog) {
      setPrintReady(false);
      setPrintError("");
    }
  }, [docAndEmail.docLoading, docAndEmail.showDocDialog, poId]);

  function printReviewedCopy() {
    if (!printReady || !docAndEmail.docHtml || docAndEmail.docLoading || docAndEmail.docError) return;
    setPrintError("");
    try {
      const printer = documentFrame.current?.contentWindow;
      if (!printer || typeof printer.print !== "function") throw new Error("Printing is unavailable.");
      // The browser can save this exact supplier copy as PDF. No second renderer,
      // supplier preparation command, or dispatch is involved.
      printer.print();
    } catch (error) {
      setPrintError("Printing is unavailable in this browser. Open the purchase order in a browser that supports printing.");
    }
  }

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

      <PoScheduleDialog {...props} />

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
                min={props.scheduleMinimumDate || undefined}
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
          <DialogHeader className="border-b px-4 py-4 pr-10 flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between space-y-0 text-left">
            <div className="min-w-0">
              <DialogTitle className="break-words text-base font-semibold">
                Purchase Order — {po?.poNumber}
              </DialogTitle>
              <DialogDescription>{pdfMode
                ? "Choose Save as PDF as the destination in your browser’s print dialog."
                : "Review the supplier copy before printing."}</DialogDescription>
            </div>
            <div className="flex flex-wrap gap-2">
              {!pdfMode && <Button
                size="sm"
                variant="outline"
                disabled={!docAndEmail.canEmail || docAndEmail.docLoading || !docAndEmail.docHtml || !!docAndEmail.docError}
                onClick={() => docAndEmail.openDispatch("email")}
              >
                <Mail className="h-4 w-4 mr-2" />
                Email to Vendor
              </Button>}
              <Button
                size="sm"
                disabled={!printReady || docAndEmail.docLoading || !docAndEmail.docHtml || !!docAndEmail.docError}
                onClick={printReviewedCopy}
              >
                <Printer className="h-4 w-4 mr-2" />
                {pdfMode ? "Open print dialog" : "Print"}
              </Button>
            </div>
          </DialogHeader>
          {printError && <p role="alert" className="px-4 text-destructive">{printError}</p>}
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
                ref={documentFrame}
                onLoad={() => setPrintReady(true)}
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

      {docAndEmail.showCreateInvoiceDialog && (
        <CreatePoInvoiceDialog
          po={po}
          docAndEmail={docAndEmail}
          canCreatePurchasing={canCreatePurchasing}
          invoices={existingInvoices}
          invoiceListReady={props.invoiceListReady}
          childHref={childHref}
        />
      )}
    </>
  );
}

function CreatePoInvoiceDialog({ po, docAndEmail, canCreatePurchasing, invoices, invoiceListReady, childHref }: {
  po: { poNumber: string; vendor?: { name?: string }; vendorId: number; totalCents: number };
  docAndEmail: PoDocumentAndEmailController;
  canCreatePurchasing: boolean;
  invoices: unknown;
  invoiceListReady: boolean;
  childHref: (path: string) => string;
}) {
  const {
    invoiceForm, setInvoiceForm, createInvoiceMutation, savedInvoice, invoiceMessage,
    invoiceSourceChanged, submitInvoice, setShowCreateInvoiceDialog,
  } = docAndEmail;
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const pending = createInvoiceMutation.isPending;
  const locked = pending || !!savedInvoice || invoiceSourceChanged;
  const parsed = invoiceListReady ? linkedBillList.safeParse(invoices) : null;
  const active = parsed?.success ? parsed.data.filter(invoice => invoice.status !== "voided") : [];
  const fingerprint = JSON.stringify(active);
  const needsConfirmation = !savedInvoice && active.length > 0 && confirmed !== fingerprint;
  const close = () => setShowCreateInvoiceDialog(false);

  return (
    <Dialog open onOpenChange={setShowCreateInvoiceDialog}>
      <DialogContent className="max-h-[90dvh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Create Invoice from PO</DialogTitle>
          <DialogDescription>
            {po.poNumber} · {po.vendor?.name || "Supplier #" + po.vendorId} · PO total {formatPaymentAmount(po.totalCents)}
          </DialogDescription>
        </DialogHeader>
        <p className="text-sm">This bill imports all PO lines. AP calculates the amount from those lines.</p>
        {!parsed?.success && <p role="alert" className="text-sm text-destructive">
          Check the linked bills before continuing. Refresh the order if the list is unavailable.
        </p>}
        {active.length > 0 && <div className="space-y-2 rounded-lg border p-3 text-sm">
          <p className="flex items-center gap-2 font-medium"><AlertTriangle aria-hidden="true" className="size-4" />This order already has a bill.</p>
          <div className="flex flex-wrap gap-3">
            {active.map(invoice => <Link key={invoice.id} className="text-primary hover:underline"
              href={childHref("/ap-invoices/" + invoice.id)} onClick={close}>Open {invoice.invoiceNumber}</Link>)}
          </div>
          {!savedInvoice && <Label className="flex items-start gap-2">
            <Checkbox checked={confirmed === fingerprint} disabled={pending}
              onCheckedChange={checked => setConfirmed(checked === true ? fingerprint : null)} />
            I checked the linked bills and want to import all PO lines again.
          </Label>}
        </div>}
        {savedInvoice && !pending && <p role="alert" className="text-sm">
          Check for {savedInvoice.body.invoiceNumber} before retrying. Retry uses the original request and invoice number.
        </p>}
        {invoiceMessage && <p role="alert" className="text-sm text-destructive">{invoiceMessage}</p>}
        <div className="space-y-2">
          <Label htmlFor="po-invoice-number">Invoice Number *</Label>
          <Input id="po-invoice-number" value={invoiceForm.invoiceNumber} disabled={locked} maxLength={100}
            onChange={event => setInvoiceForm(form => ({ ...form, invoiceNumber: event.target.value }))}
            placeholder="Supplier invoice number" />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="po-invoice-date">Invoice Date</Label>
            <Input id="po-invoice-date" type="date" disabled={locked} value={invoiceForm.invoiceDate}
              onChange={event => setInvoiceForm(form => ({ ...form, invoiceDate: event.target.value }))} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="po-invoice-due">Due Date</Label>
            <Input id="po-invoice-due" type="date" disabled={locked} value={invoiceForm.dueDate}
              onChange={event => setInvoiceForm(form => ({ ...form, dueDate: event.target.value }))} />
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor="po-invoice-notes">Notes</Label>
          <Input id="po-invoice-notes" disabled={locked} maxLength={10_000} value={invoiceForm.notes}
            onChange={event => setInvoiceForm(form => ({ ...form, notes: event.target.value }))} placeholder="Optional notes" />
          {!locked && <>
            <p className="text-sm text-muted-foreground">Schedule presets replace the note only. The billed amount stays the same.</p>
            <div className="flex flex-wrap gap-2">
              {(["full", "deposit_30", "deposit_50", "balance_70"] as InvoiceSchedulePreset[]).map(preset => {
                const built = buildInvoiceSchedulePresetNote(preset, po.poNumber, po.totalCents);
                return <Button key={preset} type="button" size="sm" aria-pressed={invoiceForm.notes === built.note}
                  variant={invoiceForm.notes === built.note ? "secondary" : "outline"}
                  onClick={() => setInvoiceForm(form => ({ ...form, notes: built.note }))}>{built.label}</Button>;
              })}
            </div>
          </>}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" disabled={pending} onClick={close}>{savedInvoice ? "Close" : "Cancel"}</Button>
          <Button onClick={submitInvoice} disabled={!canCreatePurchasing || !parsed?.success || pending ||
            invoiceSourceChanged || !invoiceForm.invoiceNumber.trim() || needsConfirmation}>
            {pending ? "Creating…" : savedInvoice ? "Retry saved invoice" : "Create Invoice"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
