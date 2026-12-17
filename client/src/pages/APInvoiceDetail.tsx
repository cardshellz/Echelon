import { SupplierHeaderCosts } from "@/features/purchasing/SupplierHeaderCosts";
import { ReceiptInvoiceCosts } from "@/features/purchasing/ReceiptInvoiceCosts";
import { FreightInvoiceCosts } from "@/features/purchasing/FreightInvoiceCosts";
import { InvoiceTransitionHistory, InvoiceTransitionReview } from "@/features/purchasing/InvoiceTransitionReview";
import { InvoiceSettlementReview } from "@/features/purchasing/InvoiceSettlementReview";
import { InvoiceRevisionPanel, PaymentCorrectionButton } from "@/features/purchasing/invoice-revisions/InvoiceRevisionPanel";
import { useInvoiceRevisions } from "@/features/purchasing/invoice-revisions/use-invoice-revisions";
import { disputeOverrideHistorySchema, invoiceSettlementSchema } from "@shared/procurement/ap-invoice-settlement";
import { VoidVendorBillDialog } from "@/features/purchasing/VoidVendorBillDialog";
import type { ApInvoiceTransitionAction } from "@shared/procurement/ap-invoice-transition";
import { createFinancialCommandIntentStore, financialCommandFetchJson } from "@/lib/financial-command";
import { SupplierCreditLink } from "@/features/purchasing/SupplierCreditLink";
import { ApPaymentRecovery } from "@/features/purchasing/ApPaymentRecovery";
import { useApPaymentCommands } from "@/features/purchasing/use-ap-payment-commands";
import { formatPaymentAmount, parsePaymentAmount, recordPaymentInputSchema } from "@/lib/ap-payment-command";
import { formatPaymentCalendarDate } from "@shared/procurement/ap-payment-contract";
import { InvoicePurchaseOrderSelector } from "@/features/purchasing/InvoicePurchaseOrderSelector";
import { invalidateApPaymentQueries } from "@/features/purchasing/ap-work-list-query";
import { InvoiceLineCostReview } from "@/features/purchasing/InvoiceLineCostReview";
import { PurchaseTaxReview } from "@/features/purchasing/PurchaseTaxReview";
import { invalidatePurchaseCosts } from "@/lib/invalidate-purchase-costs";
import { InvoiceShipmentReplacement } from "@/features/purchasing/InvoiceShipmentReplacement";
import { invoiceSourceCapabilitiesSchema } from "@shared/procurement/shipment-billing-ownership";
import { apInvoiceEditCapabilitySchema } from "@shared/procurement/ap-invoice-capabilities";
import { useAuth } from "@/lib/auth";
import { InvoiceQuantityCorrection } from "@/features/purchasing/InvoiceQuantityCorrection";
import { InvoicePoQuantity } from "@/features/purchasing/InvoicePoQuantity";
import { centsToDollarString, dollarsToCents, dollarsToMills } from "@shared/utils/money";
import { formatWorkspaceMills } from "@/features/purchasing/purchase-workspace-format";
import React, { useEffect, useState, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { ProcurementContext } from "@/components/procurement-context";
import { useProcurementNavigation } from "@/hooks/use-procurement-navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import {
  ChevronLeft,
  CheckCircle,
  AlertTriangle,
  XCircle,
  Link2,
  Plus,
  CreditCard,
  Pencil,
  Upload,
  Download,
  Trash2,
  FileText,
  RefreshCw,
  Ship,
} from "lucide-react";
import { format, parseISO } from "date-fns";
const formatCents = formatPaymentAmount;

function formatUnitCost(mills: number | null | undefined, cents: number | null | undefined): string {
  // Older freight discounts have signed cents only. Preserve the four-place
  // unit display even when scaling that amount would exceed safe integers.
  if (mills == null) return Number.isSafeInteger(cents) ? formatPaymentAmount(cents) + "00" : "Unavailable";
  return Number.isSafeInteger(mills) ? formatWorkspaceMills(mills, "USD") : "Invalid amount";
}

function formatDate(d: string | null | undefined) {
  if (!d) return "—";
  try { return format(parseISO(d), "MMM d, yyyy"); } catch { return d; }
}

function createApCommandIdempotencyKey(prefix: string): string {
  return (
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? (crypto as any).randomUUID()
      : `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  ) as string;
}

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const STATUS_COLORS: Record<string, string> = {
  received: "bg-blue-100 text-blue-700",
  approved: "bg-indigo-100 text-indigo-700",
  partially_paid: "bg-amber-100 text-amber-700",
  paid: "bg-green-100 text-green-700",
  disputed: "bg-red-100 text-red-700",
  voided: "bg-slate-100 text-slate-400",
};

const MATCH_COLORS: Record<string, { label: string; className: string }> = {
  pending: { label: "Pending", className: "bg-slate-100 text-slate-600" },
  matched: { label: "Matched", className: "bg-green-100 text-green-700" },
  po_line_missing: { label: "PO Line Missing", className: "bg-red-100 text-red-700" },
  qty_discrepancy: { label: "Qty Mismatch", className: "bg-amber-100 text-amber-700" },
  price_discrepancy: { label: "Price Mismatch", className: "bg-red-100 text-red-700" },
  over_billed: { label: "Over-billed", className: "bg-red-100 text-red-700" },
};

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  ach: "ACH",
  check: "Check",
  wire: "Wire",
  credit_card: "Credit Card",
  other: "Other",
};

// ── Link PO Dialog Content ──
function LinkPoDialogContent({ invoice, linkPoId, setLinkPoId, linkPoMutation, onClose, canEdit, editUnavailableReason }: {
  invoice: { vendorId: number; poLinks?: Array<{ purchaseOrderId: number }> };
  linkPoId: string;
  setLinkPoId: (id: string) => void;
  linkPoMutation: { mutate: () => void; isPending: boolean };
  onClose: () => void;
  canEdit: boolean;
  editUnavailableReason: string;
}) {
  return (
    <div className="space-y-4">
      <InvoicePurchaseOrderSelector key={invoice.vendorId} vendorId={invoice.vendorId} selectedId={linkPoId} onSelect={setLinkPoId}
        purpose="invoice-link" excludeIds={(invoice.poLinks ?? []).map(link => link.purchaseOrderId)} />
      <p className="text-xs text-muted-foreground">PO line items will be automatically imported.</p>
      {!canEdit && <p role="alert" className="text-sm text-destructive">{editUnavailableReason}</p>}
      <div className="flex gap-2 justify-end">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={() => linkPoMutation.mutate()} disabled={!canEdit || !linkPoId || linkPoMutation.isPending}>
          {linkPoMutation.isPending ? "Linking..." : "Link & Import Lines"}
        </Button>
      </div>
    </div>
  );
}

// ── Main Component ──
function recordableAmount(input: string): number | null {
  try { return parsePaymentAmount(input); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    return null;
  }
}

export default function APInvoiceDetail() {
  const { hasPermission } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const paymentCommands = useApPaymentCommands();
  const procurementNavigation = useProcurementNavigation();
  const invoiceId = procurementNavigation.record?.kind === "invoice" ? procurementNavigation.record.id : null;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [matchIntent] = useState(() => createFinancialCommandIntentStore(() => crypto.randomUUID()));

  // Tabs
  const activeTab = procurementNavigation.tab;
  const setActiveTab = procurementNavigation.setTab;

  // Dialogs
  const [transitionAction, setTransitionAction] = useState<ApInvoiceTransitionAction | null>(null);
  const [showPaidVoidDialog, setShowPaidVoidDialog] = useState(false);
  const [voidingPaymentRow, setVoidingPaymentRow] = useState<{ apPaymentId: number; paymentNumber: string } | null>(null);
  const [paymentVoidReason, setPaymentVoidReason] = useState("");
  const [showLinkPoDialog, setShowLinkPoDialog] = useState(false);
  const [showPaymentDialog, setShowPaymentDialog] = useState(false);
  const [overrideReason, setOverrideReason] = useState("");
  const [showAddLineDialog, setShowAddLineDialog] = useState(false);
  const [linkPoId, setLinkPoId] = useState("");

  // Editing
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState({
    invoiceNumber: "", ourReference: "",
    invoiceDate: "", dueDate: "", paymentTermsDays: "", notes: "",
  });

  // Add line form
  const [newLine, setNewLine] = useState({ sku: "", productName: "", description: "", qtyInvoiced: "", unitCostDollars: "" });

  // Payment form
  const [payment, setPayment] = useState({
    paymentDate: format(new Date(), "yyyy-MM-dd"),
    paymentMethod: "ach",
    referenceNumber: "",
    checkNumber: "",
    bankAccountLabel: "",
    amountDollars: "",
    notes: "",
  });

  // Queries
  const { data: invoice, isLoading, isFetching: invoiceRefreshing, error: invoiceError, refetch: refetchInvoice } = useQuery<any>({
    queryKey: [`/api/vendor-invoices/${invoiceId}`],
    enabled: !!invoiceId,
  });
  const revisions = useInvoiceRevisions(invoice?.id === invoiceId ? invoiceId : null,
    paymentCommands.blocked || invoiceRefreshing || !!invoiceError);

  const sourceCapabilities = invoiceSourceCapabilitiesSchema.safeParse(!invoiceRefreshing && !invoiceError && invoice?.id === invoiceId ? invoice.sourceCapabilities : undefined);
  const matchResult = invoiceSettlementSchema.safeParse(invoice?.match);
  const settlement = matchResult.success ? matchResult.data : undefined;
  const payable = settlement?.payableCents ?? invoice?.balanceCents;
  const overrideAuthorized = hasPermission("purchasing", "approve") && hasPermission("purchasing", "override_disputed_payment");
  const overrideHistory = overrideAuthorized && !invoiceError && !invoiceRefreshing && invoice?.id === invoiceId && invoice?.overrideHistory !== undefined
    ? disputeOverrideHistorySchema.safeParse(invoice.overrideHistory) : undefined;
  const canOverride = overrideAuthorized && settlement && !settlement.sourceIssue
    && settlement.heldCents > 0 && !settlement.lines.some(line => line.basis === "missing_link");
  const amountInput = recordableAmount(payment.amountDollars);
  const overrideAmount = amountInput !== null && amountInput > payable ? amountInput - payable : 0;
  const paymentLimitError = amountInput !== null && amountInput > invoice?.balanceCents ? "This exceeds the open balance."
    : overrideAmount > 0 && !canOverride ? "Pay the matched amount or request a disputed payment override." : null;
  function openPayment() {
    setPayment(previous => ({ ...previous, amountDollars: centsToDollarString(payable) }));
    setOverrideReason("");
    setShowPaymentDialog(true);
  }
  const sourceUnavailableReason = "Invoice source ownership could not be verified. Reload the invoice before changing its financial records.";
  const poLinkCapability = sourceCapabilities.success ? sourceCapabilities.data.purchaseOrderLinks : null;
  const editCapability = apInvoiceEditCapabilitySchema.safeParse(invoice?.capabilities?.edit);
  const canEdit = hasPermission("purchasing", "edit") && editCapability.success && editCapability.data.allowed;
  const editUnavailableReason = !hasPermission("purchasing", "edit") ? "You have read-only access to invoice edits."
    : editCapability.success ? editCapability.data.reason : "Invoice editing availability could not be verified. Reload the invoice before editing.";
  const canEditPoLinks = canEdit && poLinkCapability?.allowed === true;
  const poLinkUnavailableReason = !canEdit ? editUnavailableReason : poLinkCapability?.reason ?? sourceUnavailableReason;
  function requireEditablePoLinks(): void {
    if (!canEditPoLinks) throw new Error(poLinkUnavailableReason);
  }
  function requireEditableInvoice(): void {
    if (!canEdit) throw new Error(editUnavailableReason);
  }
  function lineDeletionUnavailableReason(line: { id: number; freightCostId?: number | null }): string | null {
    if (!canEdit) return editUnavailableReason;
    if (!sourceCapabilities.success) return sourceUnavailableReason;
    if (!sourceCapabilities.data.approval.allowed) return sourceCapabilities.data.approval.reason;
    if (!sourceCapabilities.data.payment.allowed) return sourceCapabilities.data.payment.reason;
    if (line.freightCostId != null || sourceCapabilities.data.freightSourceLineIds.includes(line.id)) {
      return "Shipment source lines are retained for audit history. Review voiding and replacing the invoice to correct its source.";
    }
    return null;
  }

  const invalidate = () => {
    void invalidatePurchaseCosts(queryClient);
    queryClient.invalidateQueries({ queryKey: [`/api/vendor-invoices/${invoiceId}`] });
    void invalidateApPaymentQueries(queryClient);
    queryClient.invalidateQueries({ queryKey: ["/api/ap/summary"] });
    queryClient.invalidateQueries({ queryKey: ["/api/ap/command-events?limit=8"] });
    queryClient.invalidateQueries({ queryKey: [`/api/vendor-invoices/${invoiceId}/transition-history`] });
  };

  const linkPoMutation = useMutation({
    mutationFn: () => {
      requireEditablePoLinks();
      const idempotencyKey = createApCommandIdempotencyKey("ap-invoice-link-po");
      return fetch(`/api/vendor-invoices/${invoiceId}/po-links`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({ purchaseOrderId: parseInt(linkPoId) }),
      }).then(async (r) => { if (!r.ok) throw new Error((await r.json()).error); return r.json(); });
    },
    onSuccess: () => { invalidate(); setShowLinkPoDialog(false); setLinkPoId(""); toast({ title: "PO linked & lines imported" }); },
    onError: (e: Error) => { invalidate(); toast({ title: "Error", description: e.message, variant: "destructive" }); },
  });

  const unlinkPoMutation = useMutation({
    mutationFn: (poId: number) => {
      requireEditablePoLinks();
      return fetch(`/api/vendor-invoices/${invoiceId}/po-links/${poId}`, { method: "DELETE" })
        .then(async (r) => { if (!r.ok) throw new Error((await r.json()).error); return r.json(); });
    },
    onSuccess: () => { invalidate(); toast({ title: "PO unlinked" }); },
    onError: (e: Error) => { invalidate(); toast({ title: "Error", description: e.message, variant: "destructive" }); },
  });

  const updateInvoiceMutation = useMutation({
    mutationFn: async () => {
      requireEditableInvoice();
      const res = await fetch(`/api/vendor-invoices/${invoiceId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invoiceNumber: editForm.invoiceNumber || undefined,
          ourReference: editForm.ourReference || undefined,
          invoiceDate: editForm.invoiceDate || undefined,
          dueDate: editForm.dueDate || undefined,
          paymentTermsDays: editForm.paymentTermsDays ? parseInt(editForm.paymentTermsDays) : undefined,
          notes: editForm.notes,
        }),
      });
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    onSuccess: () => { invalidate(); setEditing(false); toast({ title: "Invoice updated" }); },
    onError: (e: Error) => { invalidate(); toast({ title: "Error", description: e.message, variant: "destructive" }); },
  });

  const paymentMutation = useMutation({
    mutationFn: async () => {
      if (!canPay || !invoiceId) throw new Error("Payment recording is unavailable. Reload the invoice and verify approval permission before continuing.");
      if (!sourceCapabilities.success || !sourceCapabilities.data.payment.allowed) throw new Error(sourceCapabilities.success ? sourceCapabilities.data.payment.reason : sourceUnavailableReason);
      const amount = parsePaymentAmount(payment.amountDollars);
      if (paymentLimitError) throw new Error(paymentLimitError);
      const disputeOverride = overrideAmount > 0 && canOverride && settlement ? {
        amountCents: overrideAmount, reason: overrideReason, settlementVersion: settlement.version,
      } : undefined;
      const payload = recordPaymentInputSchema.parse({ vendorId: invoice.vendorId, paymentDate: payment.paymentDate, paymentMethod: payment.paymentMethod,
        referenceNumber: payment.referenceNumber || undefined, checkNumber: payment.checkNumber || undefined, bankAccountLabel: payment.bankAccountLabel || undefined,
        totalAmountCents: amount, notes: payment.notes || undefined, allocations: [{ vendorInvoiceId: invoiceId, appliedAmountCents: amount, disputeOverride }] });
      return paymentCommands.execute({ operation: "record_payment", originInvoiceId: invoiceId, payload });
    },
    onError: (error: Error) => { invalidate(); toast({ title: "Payment request requires attention", description: error.message, variant: "destructive" }); },
  });
  useEffect(() => {
    if (paymentCommands.confirmed?.operation === "record_payment") {
      setShowPaymentDialog(false);
      setPayment({ paymentDate: format(new Date(), "yyyy-MM-dd"), paymentMethod: "ach", referenceNumber: "", checkNumber: "", bankAccountLabel: "", amountDollars: "", notes: "" });
      invalidate();
    } else if (paymentCommands.confirmed?.operation === "void_payment") {
      setVoidingPaymentRow(null);
      setPaymentVoidReason("");
      invalidate();
    }
  }, [paymentCommands.confirmed]);

  useEffect(() => {
    setShowPaymentDialog(false);
    setPayment({ paymentDate: format(new Date(), "yyyy-MM-dd"), paymentMethod: "ach", referenceNumber: "", checkNumber: "", bankAccountLabel: "", amountDollars: "", notes: "" });
  }, [paymentCommands.userId]);

  // ── Line Mutations ──

  const addLineMutation = useMutation({
    mutationFn: () => {
      requireEditableInvoice();
      const idempotencyKey = createApCommandIdempotencyKey("ap-invoice-add-line");
      return fetch(`/api/vendor-invoices/${invoiceId}/lines`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          sku: newLine.sku || undefined,
          productName: newLine.productName || undefined,
          description: newLine.description || undefined,
          qtyInvoiced: parseInt(newLine.qtyInvoiced) || 1,
          unitCostMills: dollarsToMills(newLine.unitCostDollars || "0"),
        }),
      }).then(async (r) => { if (!r.ok) throw new Error((await r.json()).error); return r.json(); });
    },
    onSuccess: () => {
      invalidate();
      setShowAddLineDialog(false);
      setNewLine({ sku: "", productName: "", description: "", qtyInvoiced: "", unitCostDollars: "" });
      toast({ title: "Line added" });
    },
    onError: (e: Error) => { invalidate(); toast({ title: "Error", description: e.message, variant: "destructive" }); },
  });

  const deleteLineMutation = useMutation({
    mutationFn: (lineId: number) => {
      requireEditableInvoice();
      const line = invoice?.lines?.find((candidate: { id: number }) => candidate.id === lineId);
      if (!line) throw new Error("Invoice line could not be verified. Reload the invoice before removing a line.");
      const unavailableReason = lineDeletionUnavailableReason(line);
      if (unavailableReason) throw new Error(unavailableReason);
      return fetch(`/api/vendor-invoice-lines/${lineId}`, { method: "DELETE" })
        .then(async (r) => { if (!r.ok) throw new Error((await r.json()).error); return r.json(); });
    },
    onSuccess: () => { invalidate(); toast({ title: "Line removed" }); },
    onError: (e: Error) => { invalidate(); toast({ title: "Error", description: e.message, variant: "destructive" }); },
  });

  const matchMutation = useMutation({
    mutationFn: async () => {
      const url = `/api/vendor-invoices/${invoiceId}/match`;
      const key = matchIntent.acquire({ method: "POST", url, body: null });
      try { await financialCommandFetchJson(url, { method: "POST", headers: { "Idempotency-Key": key } }); return key; }
      catch (error) { matchIntent.fail(key, error); throw error; }
    },
    onSuccess: key => { matchIntent.complete(key); invalidate(); toast({ title: "Match completed" }); },
    onError: (e: Error) => { invalidate(); toast({ title: "Error", description: e.message, variant: "destructive" }); },
  });

  // ── Attachment Mutations ──

  const uploadMutation = useMutation({
    mutationFn: async (file: File) => {
      const formData = new FormData();
      formData.append("file", file);
      const res = await fetch(`/api/vendor-invoices/${invoiceId}/attachments`, { method: "POST", body: formData });
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    onSuccess: () => { invalidate(); toast({ title: "File uploaded" }); },
    onError: (e: Error) => toast({ title: "Upload failed", description: e.message, variant: "destructive" }),
  });

  const deleteAttachmentMutation = useMutation({
    mutationFn: (id: number) => fetch(`/api/vendor-invoice-attachments/${id}`, { method: "DELETE" })
      .then(async (r) => { if (!r.ok) throw new Error((await r.json()).error); return r.json(); }),
    onSuccess: () => { invalidate(); toast({ title: "Attachment removed" }); },
    onError: (e: Error) => { invalidate(); toast({ title: "Error", description: e.message, variant: "destructive" }); },
  });

  function startEditing() {
    setEditForm({
      invoiceNumber: invoice?.invoiceNumber || "",
      ourReference: invoice?.ourReference || "",
      invoiceDate: invoice?.invoiceDate ? invoice.invoiceDate.slice(0, 10) : "",
      dueDate: invoice?.dueDate ? invoice.dueDate.slice(0, 10) : "",
      paymentTermsDays: invoice?.paymentTermsDays ? String(invoice.paymentTermsDays) : "",
      notes: invoice?.notes || "",
    });
    setEditing(true);
  }

  const backLink = (
    <Button variant="ghost" size="sm" className="pointer-events-auto" asChild>
      <Link href={procurementNavigation.backHref("/ap-invoices")}>
        <ChevronLeft className="h-4 w-4 mr-1" />
        {procurementNavigation.backLabel ?? "Invoices"}
      </Link>
    </Button>
  );

  if (isLoading) {
    return (
      <div className="p-2 md:p-6 max-w-5xl mx-auto space-y-4">
        <ProcurementContext navigation={procurementNavigation} />
      <ApPaymentRecovery commands={paymentCommands} />
        {backLink}
        <div role="status" aria-label="Loading invoice" className="flex items-center justify-center h-64">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
        </div>
      </div>
    );
  }

  if (invoiceError && !invoice) {
    return (
      <div className="p-2 md:p-6 max-w-5xl mx-auto space-y-4">
        <ProcurementContext navigation={procurementNavigation} />
      <ApPaymentRecovery commands={paymentCommands} />
        {backLink}
        <div role="alert" className="rounded-lg border p-4 space-y-3">
          <p className="font-medium">Unable to load invoice.</p>
          <p className="text-sm text-muted-foreground">
            The invoice could not be retrieved. Try again or return to the previous record.
          </p>
          <Button variant="outline" size="sm" onClick={() => void refetchInvoice()}>
            <RefreshCw className="h-4 w-4 mr-1" />
            Retry
          </Button>
        </div>
      </div>
    );
  }

  if (!invoice) {
    return (
      <div className="p-2 md:p-6 max-w-5xl mx-auto space-y-4">
        <ProcurementContext navigation={procurementNavigation} />
      <ApPaymentRecovery commands={paymentCommands} />
        {backLink}
        <p className="text-muted-foreground">Invoice not found.</p>
      </div>
    );
  }

  const status = invoice.status;
  const canApprove = hasPermission("purchasing", "approve") && sourceCapabilities.success && sourceCapabilities.data.approval.allowed && ["received", "disputed"].includes(status);
  // Keep a financial review mounted while its parent invoice refetches. This
  // cached document identity only opens the review; its own current context and
  // locked server approval enforce authority and source/impact versions.
  const recordedSourceCapabilities = invoiceSourceCapabilitiesSchema.safeParse(invoice.id === invoiceId ? invoice.sourceCapabilities : undefined);
  const canDispute = !revisions.unresolved && hasPermission("purchasing", "edit") && ["received", "approved", "partially_paid"].includes(status);
  const canVoid = !revisions.unresolved && hasPermission("purchasing", "approve") && status !== "voided" && (invoice.creditedAmountCents ?? 0) === 0 && invoice.hasSupplierCreditHistory === false;
  const hasActivePaidAmount = Number(invoice.paidAmountCents ?? 0) > 0;
  const canPay = !revisions.unresolved && !invoiceError && !invoiceRefreshing && hasPermission("purchasing", "approve") && sourceCapabilities.success && sourceCapabilities.data.payment.allowed && !invoice.paymentReviewRequired && !invoice.settlementReviewRequired && ["approved", "partially_paid"].includes(status)
    && (invoice.match === undefined || settlement) && !settlement?.sourceIssue && (payable > 0 || canOverride);
  // Evidence attachments and reviewed quantity corrections retain their own owners.
  const canManageAttachments = hasPermission("purchasing", "edit") && status !== "voided";
  const canRunMatch = hasPermission("purchasing", "edit") && status !== "voided";
  const lines: any[] = invoice.lines ?? [];
  const attachments: any[] = invoice.attachments ?? [];
  // The original freight approval accepts positive charge evidence only.
  // Signed corrections to an approved bill belong to the revision review.
  const signedShipmentBill = ["approved", "partially_paid", "paid"].includes(status)
    && lines.some(line => line.lineTotalCents < 0 || line.unitCostCents < 0 || line.unitCostMills < 0);
  const revisionExplainsLock = editCapability.success
    && ["AP_INVOICE_FINANCIAL_HISTORY", "AP_INVOICE_IMMUTABLE"].includes(editCapability.data.code)
    && (revisions.context?.canCorrectPayments || revisions.context?.canReviseCharges);

  const isVoided = status === "voided";

  return (
    <div className="p-2 md:p-6 max-w-5xl mx-auto space-y-4 md:space-y-6">
      <ProcurementContext navigation={procurementNavigation} />
      <ApPaymentRecovery commands={paymentCommands} />
      {/* ── Voided Banner ── */}
      {!isVoided && !canEdit && !revisionExplainsLock && (
        <p role="status" className="rounded-lg border px-4 py-3 text-sm text-muted-foreground">
          {editUnavailableReason}
        </p>
      )}
      {invoice.paymentReviewRequired && (
        <p role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm">
          A payment has an unsupported historical status. Review its recorded evidence before changing the invoice balance; existing balances have been preserved.
        </p>
      )}
      {invoice.settlementReviewRequired && (
        <p role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm">
          {invoice.overpaidAmountCents > 0
            ? <>Recorded cash exceeds this invoice by {formatPaymentAmount(invoice.overpaidAmountCents)}. Review the retained payment applications before applying further settlement; the original invoice and cash history are preserved.</>
            : "Historical settlement requires review. The original invoice and recorded settlements are preserved."}
        </p>
      )}
      {isVoided && (
        <div className="bg-slate-100 border border-slate-300 rounded-lg px-4 py-3 text-center pointer-events-auto">
          <p className="text-sm font-medium text-slate-500">This invoice has been voided and is read-only.</p>
          {invoice.internalNotes && invoice.internalNotes.includes("VOIDED:") && (
            <p className="text-xs text-slate-400 mt-1">{invoice.internalNotes.split("\n").filter((l: string) => l.startsWith("VOIDED:")).pop()}</p>
          )}
        </div>
      )}

      <InvoiceShipmentReplacement invoiceId={invoice.id} invoiceStatus={invoice.status} shipmentId={invoice.inboundShipmentId ?? null}
        capability={invoice.replacementCapability} history={invoice.replacementHistory} childHref={procurementNavigation.childHref} onReload={async () => {
          const refreshed = await refetchInvoice();
          if (refreshed.error) throw refreshed.error;
        }} />

      {(!sourceCapabilities.success || !sourceCapabilities.data.approval.allowed || !sourceCapabilities.data.payment.allowed) && !isVoided && (
        <div role="alert" className="rounded-lg border border-amber-300 p-4 text-sm space-y-2">
          <p>{!sourceCapabilities.success ? sourceUnavailableReason : !sourceCapabilities.data.approval.allowed ? sourceCapabilities.data.approval.reason : sourceCapabilities.data.payment.reason}</p>
          <Button variant="outline" onClick={() => void refetchInvoice()}>Reload invoice ownership</Button>
        </div>
      )}
      {/* ── Header ── */}
      <div className="flex flex-col sm:flex-row items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          {backLink}
          <div>
            <div className="flex items-center gap-3">
              <h1 className={`text-lg md:text-xl font-bold ${isVoided ? "line-through" : ""}`}>Invoice #{invoice.invoiceNumber}</h1>
              <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${STATUS_COLORS[status] ?? ""}`}>
                {status === "paid" && invoice.creditedAmountCents > 0 ? "settled" : status.replace("_", " ")}
              </span>
            </div>
            <p className="text-sm text-muted-foreground">{invoice.vendorName}</p>
            {invoice.inboundShipmentId && (
              <Link href={procurementNavigation.childHref(`/shipments/${invoice.inboundShipmentId}`)} className="inline-flex items-center gap-1 text-xs text-blue-600 hover:underline mt-0.5">
                <Ship className="h-3 w-3" />
                Source: Shipment
              </Link>
            )}
          </div>
        </div>

        {!isVoided && (
          <div className="flex gap-2 flex-wrap justify-end">
            {invoiceId !== null && <SupplierHeaderCosts target={{ kind: "invoice", id: invoiceId }} />}
            {invoiceId !== null && !signedShipmentBill && recordedSourceCapabilities.success && recordedSourceCapabilities.data.freightSourceLineIds.length > 0 && (
              <FreightInvoiceCosts invoiceId={invoiceId} label={canApprove ? "Review & approve" : "Shipment costs"} />
            )}
            {canApprove && sourceCapabilities.success && sourceCapabilities.data.freightSourceLineIds.length === 0 && (
              <Button size="sm" onClick={() => setTransitionAction("approve")}>
                <CheckCircle className="h-4 w-4 mr-1" />
                Approve
              </Button>
            )}
            {canPay && (
              <Button size="sm" disabled={paymentCommands.blocked} onClick={openPayment}>
                <CreditCard className="h-4 w-4 mr-1" />
                Record Payment
              </Button>
            )}
            {canDispute && (
              <Button size="sm" variant="outline" className="text-red-600 border-red-200" onClick={() => setTransitionAction("dispute")}>
                <AlertTriangle className="h-4 w-4 mr-1" />
                Dispute
              </Button>
            )}
            {canVoid && (
              <Button
                size="sm"
                variant="ghost"
                className="text-muted-foreground hover:text-destructive"
                onClick={() => {
                  if (hasActivePaidAmount) {
                    setShowPaidVoidDialog(true);
                  } else {
                    setTransitionAction("void");
                  }
                }}
              >
                <XCircle className="h-4 w-4 mr-1" />
                Void
              </Button>
            )}
          </div>
        )}
      </div>

      <div className="flex flex-wrap gap-4"><SupplierCreditLink sourceInvoiceId={invoice.id} />{hasPermission("purchasing", "edit") && ["approved", "partially_paid", "paid"].includes(status) && <SupplierCreditLink sourceInvoiceId={invoice.id} create>Record supplier credit</SupplierCreditLink>}</div>
      {invoice.hasSupplierCreditHistory === true && <p className="text-sm text-muted-foreground">This invoice retains supplier credit history. Review its original credit documents and applications; voiding or replacing the original invoice is unavailable.</p>}
      {/* ── Amount Cards ── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 md:gap-4">
        <Card>
          <CardContent className="pt-4 pb-3 text-center">
            <p className="text-xs text-muted-foreground mb-1">Invoiced</p>
            <p className="text-xl md:text-2xl font-bold">{formatCents(invoice.invoicedAmountCents)}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4 pb-3 text-center">
            <p className="text-xs text-muted-foreground mb-1">Cash paid</p>
            <p className="text-xl md:text-2xl font-bold text-green-600">{formatCents(invoice.paidAmountCents)}</p>
          </CardContent>
        </Card>
        <Card><CardContent className="pt-4 pb-3 text-center"><p className="text-xs text-muted-foreground mb-1">Credits applied</p><p className="text-xl md:text-2xl font-bold">{formatPaymentAmount(invoice.creditedAmountCents)}</p></CardContent></Card>
        <Card className={invoice.balanceCents > 0 ? "border-amber-200" : ""}>
          <CardContent className="pt-4 pb-3 text-center">
            <p className="text-xs text-muted-foreground mb-1">Balance</p>
            <p className={`text-xl md:text-2xl font-bold ${invoice.balanceCents > 0 ? "text-amber-700" : "text-muted-foreground"}`}>
              {formatCents(invoice.balanceCents)}
            </p>
          </CardContent>
        </Card>
      </div>

      <InvoiceRevisionPanel key={invoiceId} actions={revisions} onReload={invalidate} />

      {settlement && status !== "voided" && (settlement.sourceIssue || settlement.hasPriceVariance || settlement.heldCents > 0) &&
        <InvoiceSettlementReview match={settlement} approved={status !== "received"} currency={invoice.currency} />}
      {invoice.match !== undefined && !settlement && <p role="alert">Reload this invoice to verify its payable amount.</p>}

      {/* ── Tabs ── */}
      <div className="flex gap-1 border-b">
        {(["lines", "details", "attachments"] as const).map((tab) => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              activeTab === tab
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {tab === "lines" ? `Lines (${lines.length})` : tab === "attachments" ? `Attachments (${attachments.length})` : "Details"}
          </button>
        ))}
      </div>

      {/* ── Lines Tab ── */}
      {activeTab === "lines" && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between py-3">
            <CardTitle className="text-sm">Invoice Line Items</CardTitle>
            {(canEdit || (canRunMatch && lines.length > 0)) && (
              <div className="flex gap-2">
                {canEditPoLinks && <Button size="sm" variant="outline" onClick={() => setShowLinkPoDialog(true)}>
                  <Link2 className="h-4 w-4 mr-1" />
                  Link PO
                </Button>}
                {canEdit && <>
                <Button size="sm" variant="outline" onClick={() => setShowAddLineDialog(true)}>
                  <Plus className="h-4 w-4 mr-1" />
                  Add Line
                </Button>
                </>}
                {canRunMatch && lines.length > 0 && (
                  <Button size="sm" variant="outline" onClick={() => matchMutation.mutate()} disabled={matchMutation.isPending}>
                    <RefreshCw className={`h-4 w-4 mr-1 ${matchMutation.isPending ? "animate-spin" : ""}`} />
                    Run Match
                  </Button>
                )}
              </div>
            )}
          </CardHeader>
          {!canEditPoLinks && canEdit && <p role="status" className="px-6 pb-3 text-sm text-muted-foreground">{poLinkUnavailableReason}</p>}
          {/* Linked POs */}
          {invoice.poLinks?.length > 0 && (
            <div className="px-6 pb-2 flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">POs:</span>
              {invoice.poLinks.map((link: any) => (
                <span key={link.id} className="inline-flex items-center gap-1 text-xs bg-muted/60 rounded px-2 py-0.5">
                  <Link href={procurementNavigation.childHref(`/purchase-orders/${link.purchaseOrderId}`)} className="font-mono text-blue-600 hover:underline">
                    {link.poNumber}
                  </Link>
                  <Button asChild variant="outline" size="sm" className="ml-1 min-h-[44px]">
                    <Link href={procurementNavigation.childHref(`/purchase-orders/${link.purchaseOrderId}`, { editPo: true })} aria-label={`Edit PO ${link.poNumber}`}>Edit PO</Link>
                  </Button>
                  {canEditPoLinks && (
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-red-500 ml-0.5 min-h-[44px] min-w-[44px] inline-flex items-center justify-center"
                      disabled={unlinkPoMutation.isPending || linkPoMutation.isPending}
                      onClick={() => unlinkPoMutation.mutate(link.purchaseOrderId)}
                      title="Unlink PO"
                      aria-label={`Unlink PO ${link.poNumber}`}
                    >
                      <XCircle className="h-3 w-3" />
                    </button>
                  )}
                </span>
              ))}
            </div>
          )}
          <CardContent className="p-0">
            {lines.length === 0 ? (
              <p className="px-6 py-4 text-sm text-muted-foreground">
                No line items yet. Click "Link PO" to import lines from a purchase order.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-8">#</TableHead>
                      <TableHead>SKU</TableHead>
                      <TableHead className="hidden md:table-cell">Product</TableHead>
                      <TableHead className="text-right">Qty Invoiced</TableHead>
                      <TableHead className="text-right hidden md:table-cell">PO Qty Ordered</TableHead>
                      <TableHead className="text-right hidden md:table-cell">PO Qty Received</TableHead>
                      <TableHead className="text-right">Unit Cost</TableHead>
                      <TableHead className="text-right">Line Total</TableHead>
                      <TableHead>Match</TableHead>
                      <TableHead>Cost evidence</TableHead>
                      {canEdit && <TableHead></TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {lines.map((line: any) => {
                      const currentMatch = line.currentMatchStatus ?? line.matchStatus;
                      const match = MATCH_COLORS[currentMatch] ?? MATCH_COLORS.pending;
                      const deletionUnavailableReason = lineDeletionUnavailableReason(line);
                      const isShipmentSource = line.freightCostId != null || (sourceCapabilities.success && sourceCapabilities.data.freightSourceLineIds.includes(line.id));
                      return (
                        <TableRow key={line.id}>
                          <TableCell className="text-muted-foreground text-xs">{line.lineNumber}</TableCell>
                          <TableCell className="font-mono text-xs">{line.sku || "—"}</TableCell>
                          <TableCell className="hidden md:table-cell text-sm max-w-[200px] truncate">{line.productName || "—"}</TableCell>
                          <TableCell className="text-right font-mono">
                            {line.qtyInvoiced}
                            {line.purchaseOrderLineId != null && <div className="md:hidden mt-1 text-xs text-muted-foreground font-normal font-sans">
                              <div>PO ordered: <InvoicePoQuantity comparison={line.poQuantities} recordedQuantity={line.qtyOrdered} quantity="ordered" /></div>
                              <div>PO received: <InvoicePoQuantity comparison={line.poQuantities} recordedQuantity={line.qtyReceived} quantity="received" /></div>
                            </div>}
                          </TableCell>
                          <TableCell className="text-right font-mono text-muted-foreground hidden md:table-cell">
                            <InvoicePoQuantity comparison={line.poQuantities} recordedQuantity={line.qtyOrdered} quantity="ordered" />
                          </TableCell>
                          <TableCell className="text-right font-mono text-muted-foreground hidden md:table-cell">
                            <InvoicePoQuantity comparison={line.poQuantities} recordedQuantity={line.qtyReceived} quantity="received" />
                          </TableCell>
                          <TableCell className="text-right font-mono text-sm">{formatUnitCost(line.unitCostMills, line.unitCostCents)}</TableCell>
                          <TableCell className="text-right font-mono font-medium">{formatCents(line.lineTotalCents)}</TableCell>
                          <TableCell>
                            <span className={`text-xs px-1.5 py-0.5 rounded ${match.className}`}>{match.label}</span>
                            <InvoiceQuantityCorrection lineId={line.id} lineNumber={line.lineNumber} needsCorrection={["qty_discrepancy", "over_billed", "price_discrepancy"].includes(currentMatch)} allowMatched={line.purchaseOrderLineId != null && invoice.status !== "voided"} onSaved={invalidate} />
                          </TableCell>
                          <TableCell><div className="flex flex-wrap gap-2"><InvoiceLineCostReview line={line} invoiceId={invoice.id} currency={invoice.currency} invoiceStatus={invoice.status} onSaved={invalidate} />
                            {line.purchaseOrderLineId && <ReceiptInvoiceCosts purchaseOrderLineId={line.purchaseOrderLineId} />}
                            {line.purchaseOrderLineId && invoice.status !== "voided" && <PurchaseTaxReview target={{ kind: "invoice_line", id: line.id }} label="Tax amounts" />}</div></TableCell>
                          {canEdit && (
                            <TableCell>
                              <Button size="sm" variant="ghost" className="min-h-[44px] min-w-[44px] text-muted-foreground"
                                aria-label={`Remove invoice line ${line.lineNumber}`}
                                title={deletionUnavailableReason ?? "Remove invoice line"}
                                onClick={() => deleteLineMutation.mutate(line.id)}
                                disabled={deleteLineMutation.isPending || deletionUnavailableReason !== null}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                              {isShipmentSource && <p className="min-w-[150px] text-xs text-muted-foreground">Shipment source retained. Review voiding and replacing the invoice to correct its source.</p>}
                            </TableCell>
                          )}
                        </TableRow>
                      );
                    })}
                    {/* Summary row */}
                    <TableRow className="bg-muted/30 font-medium">
                      <TableCell colSpan={3} className="hidden md:table-cell" />
                      <TableCell className="text-right font-mono">{lines.reduce((s: number, l: any) => s + l.qtyInvoiced, 0)}</TableCell>
                      <TableCell className="hidden md:table-cell" />
                      <TableCell className="hidden md:table-cell" />
                      <TableCell />
                      <TableCell className="text-right font-mono">{formatCents(lines.reduce((s: number, l: any) => s + Number(l.lineTotalCents), 0))}</TableCell>
                      <TableCell />
                      <TableCell />
                      {canEdit && <TableCell />}
                    </TableRow>
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* ── Details Tab ── */}
      {activeTab === "details" && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between py-3">
            <CardTitle className="text-sm">Invoice Details</CardTitle>
            {!editing && canEdit && (
              <Button size="sm" variant="ghost" onClick={startEditing}>
                <Pencil className="h-3.5 w-3.5 mr-1" /> Edit
              </Button>
            )}
          </CardHeader>
          <CardContent>
            {editing ? (
              <div className="space-y-4">
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  <div className="space-y-1">
                    <Label className="text-xs">Invoice Number</Label>
                    <Input aria-label="Invoice Number" value={editForm.invoiceNumber} disabled={invoice.replacesInvoiceId != null} onChange={e => setEditForm(f => ({ ...f, invoiceNumber: e.target.value }))} />
                    {invoice.replacesInvoiceId != null && <p className="text-xs text-muted-foreground">The supplier invoice number is preserved across replacements.</p>}
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Our Reference</Label>
                    <Input value={editForm.ourReference} onChange={e => setEditForm(f => ({ ...f, ourReference: e.target.value }))} placeholder="Internal ref" />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Payment Terms (days)</Label>
                    <Input type="number" value={editForm.paymentTermsDays} onChange={e => setEditForm(f => ({ ...f, paymentTermsDays: e.target.value }))} placeholder="30" />
                  </div>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  <div className="space-y-1">
                    <Label className="text-xs">Invoice Date</Label>
                    <Input type="date" value={editForm.invoiceDate} onChange={e => setEditForm(f => ({ ...f, invoiceDate: e.target.value }))} />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Due Date</Label>
                    <Input type="date" value={editForm.dueDate} onChange={e => setEditForm(f => ({ ...f, dueDate: e.target.value }))} />
                  </div>
                  <div className="space-y-1 col-span-2">
                    <Label className="text-xs">Notes</Label>
                    <Input value={editForm.notes} onChange={e => setEditForm(f => ({ ...f, notes: e.target.value }))} placeholder="Optional notes" />
                  </div>
                </div>
                <div className="flex gap-2 justify-end">
                  <Button size="sm" variant="outline" onClick={() => setEditing(false)}>Cancel</Button>
                  <Button size="sm" onClick={() => updateInvoiceMutation.mutate()} disabled={!canEdit || updateInvoiceMutation.isPending}>
                    {updateInvoiceMutation.isPending ? "Saving..." : "Save Changes"}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                <div><p className="text-muted-foreground">Invoice Date</p><p className="font-medium">{formatDate(invoice.invoiceDate)}</p></div>
                <div><p className="text-muted-foreground">Due Date</p><p className="font-medium">{formatDate(invoice.dueDate)}</p></div>
                <div><p className="text-muted-foreground">Our Reference</p><p className="font-medium">{invoice.ourReference || "—"}</p></div>
                <div><p className="text-muted-foreground">Payment Terms</p><p className="font-medium">{invoice.paymentTermsDays ? `Net ${invoice.paymentTermsDays}` : "—"}</p></div>
                {invoice.approvedAt && <div><p className="text-muted-foreground">Approved</p><p className="font-medium">{formatDate(invoice.approvedAt)}</p></div>}
                {invoice.disputeReason && <div className="col-span-2"><p className="text-muted-foreground">Dispute Reason</p><p className="font-medium text-red-600">{invoice.disputeReason}</p></div>}
                {invoice.notes && <div className="col-span-2"><p className="text-muted-foreground">Notes</p><p className="font-medium">{invoice.notes}</p></div>}
                {invoice.internalNotes && <div className="col-span-2"><p className="text-muted-foreground">Internal Notes</p><p className="font-medium text-muted-foreground">{invoice.internalNotes}</p></div>}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* ── Attachments Tab ── */}
      {activeTab === "attachments" && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between py-3">
            <CardTitle className="text-sm">Attachments</CardTitle>
            {canManageAttachments && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  className="hidden"
                  accept=".xlsx,.xls,.csv,.pdf,.png,.jpg,.jpeg"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) uploadMutation.mutate(file);
                    e.target.value = "";
                  }}
                />
                <Button size="sm" variant="outline" onClick={() => fileInputRef.current?.click()} disabled={uploadMutation.isPending}>
                  <Upload className="h-4 w-4 mr-1" />
                  {uploadMutation.isPending ? "Uploading..." : "Upload File"}
                </Button>
              </>
            )}
          </CardHeader>
          <CardContent className="p-0">
            {attachments.length === 0 ? (
              <p className="px-6 py-4 text-sm text-muted-foreground">No attachments. Upload vendor invoices (Excel, PDF) for record keeping.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>File</TableHead>
                    <TableHead>Size</TableHead>
                    <TableHead>Uploaded</TableHead>
                    <TableHead></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {attachments.map((att: any) => (
                    <TableRow key={att.id}>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
                          <span className="text-sm truncate max-w-[250px]">{att.fileName}</span>
                        </div>
                      </TableCell>
                      <TableCell className="text-sm text-muted-foreground">{formatBytes(att.fileSizeBytes)}</TableCell>
                      <TableCell className="text-sm text-muted-foreground">{formatDate(att.uploadedAt)}</TableCell>
                      <TableCell>
                        <div className="flex gap-1 justify-end">
                          <Button size="sm" variant="ghost" className="h-7" asChild>
                            <a href={`/api/vendor-invoice-attachments/${att.id}/download`} download>
                              <Download className="h-3.5 w-3.5" />
                            </a>
                          </Button>
                          {canManageAttachments && (
                            <Button size="sm" variant="ghost" className="h-7 text-muted-foreground"
                              onClick={() => deleteAttachmentMutation.mutate(att.id)}
                              disabled={deleteAttachmentMutation.isPending}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      )}

      {/* ── Payment History ── */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between py-3">
          <CardTitle className="text-sm">Payment History</CardTitle>
          {canPay && (
            <Button size="sm" variant="outline" disabled={paymentCommands.blocked} onClick={openPayment}>
              <Plus className="h-4 w-4 mr-1" />
              Record Payment
            </Button>
          )}
        </CardHeader>
        <CardContent className="p-0">
          {overrideHistory && (overrideHistory.success ? overrideHistory.data.map(entry => (
            <section key={entry.paymentId} aria-label={`Held payment approval ${entry.paymentNumber}`} className="border-b px-6 py-3 text-sm">
              <p className="font-medium">{entry.paymentNumber} · {formatPaymentAmount(entry.amountCents)} approved from hold</p>
              <p className="break-words">{entry.reason}</p>
              <p className="text-xs text-muted-foreground">Approved by {entry.actorId} · {formatDate(entry.recordedAt)}</p>
            </section>
          )) : <p role="alert" className="px-6 py-3 text-sm">Payment approval history could not be verified. Reload this invoice.</p>)}
          {invoice.payments?.length === 0 ? (
            <p className="px-6 py-4 text-sm text-muted-foreground">No payments recorded yet.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Payment #</TableHead>
                  <TableHead>Date</TableHead>
                  <TableHead>Method</TableHead>
                  <TableHead>Reference</TableHead>
                  <TableHead className="text-right">Applied</TableHead>
                  <TableHead>Status</TableHead>
                  {hasPermission("purchasing", "approve") && <TableHead></TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {invoice.payments.map((p: any) => (
                  <TableRow key={p.id} className={p.paymentStatus === "voided" ? "opacity-50" : ""}>
                    <TableCell>
                      <Link href={`/ap-payments?paymentId=${p.apPaymentId}`} className="font-mono text-blue-600 hover:underline">
                        {p.paymentNumber}
                      </Link>
                    </TableCell>
                    <TableCell className="text-sm">{formatPaymentCalendarDate(p)}</TableCell>
                    <TableCell className="text-sm">{PAYMENT_METHOD_LABELS[p.paymentMethod] ?? p.paymentMethod}</TableCell>
                    <TableCell className="text-sm font-mono text-muted-foreground">{p.referenceNumber || "—"}</TableCell>
                    <TableCell className="text-right font-mono font-medium">{formatCents(p.appliedAmountCents)}</TableCell>
                    <TableCell><Badge variant="outline" className="text-xs">{p.paymentStatus}</Badge></TableCell>
                    {hasPermission("purchasing", "approve") && (
                      <TableCell className="text-right">
                        {p.paymentStatus === "completed" && <PaymentCorrectionButton
                          actions={revisions} paymentId={p.apPaymentId} paymentNumber={p.paymentNumber} />}
                        {p.paymentStatus === "completed" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                            aria-label={`Void payment ${p.paymentNumber}`}
                            disabled={paymentCommands.blocked || revisions.unresolved}
                            onClick={() => {
                              setVoidingPaymentRow({ apPaymentId: Number(p.apPaymentId), paymentNumber: String(p.paymentNumber) });
                              setPaymentVoidReason("");
                            }}
                          >
                            <XCircle className="h-3.5 w-3.5 mr-1" />
                            Void
                          </Button>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {invoiceId !== null && <InvoiceTransitionHistory invoiceId={invoiceId} />}
      {invoiceId !== null && transitionAction && <InvoiceTransitionReview key={`${invoiceId}:${transitionAction}`} invoiceId={invoiceId}
        action={transitionAction} onClose={() => setTransitionAction(null)} onSaved={invalidate} />}
      {invoiceId !== null && showPaidVoidDialog && (
        <VoidVendorBillDialog
          invoiceId={invoiceId}
          onClose={() => setShowPaidVoidDialog(false)}
          onSaved={() => {
            setShowPaidVoidDialog(false);
            invalidate();
          }}
        />
      )}

      {/* ── Void Applied Payment Dialog ── */}
      <Dialog open={voidingPaymentRow !== null} onOpenChange={(open) => { if (!open && !paymentCommands.pending) { setVoidingPaymentRow(null); setPaymentVoidReason(""); } }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Void Payment {voidingPaymentRow?.paymentNumber}</DialogTitle>
            <DialogDescription>
              Voiding this payment reverses its applied amount on {invoice.invoiceNumber} while preserving audit history.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="ap-invoice-void-payment-reason">Reason *</Label>
              <Textarea
                id="ap-invoice-void-payment-reason"
                rows={2}
                value={paymentVoidReason}
                onChange={(e) => setPaymentVoidReason(e.target.value)}
                placeholder="e.g. Duplicate payment entry"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={paymentCommands.pending} onClick={() => { setVoidingPaymentRow(null); setPaymentVoidReason(""); }}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={paymentCommands.blocked || !paymentVoidReason.trim() || !voidingPaymentRow}
                onClick={() => {
                  if (!voidingPaymentRow) return;
                  void paymentCommands.execute({
                    operation: "void_payment",
                    paymentId: voidingPaymentRow.apPaymentId,
                    payload: { reason: paymentVoidReason.trim() },
                  });
                }}
              >
                {paymentCommands.pending ? "Voiding…" : "Void Payment"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ── Link PO Dialog ── */}
      <Dialog open={showLinkPoDialog} onOpenChange={setShowLinkPoDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Link Purchase Order</DialogTitle>
            <DialogDescription>Select a PO from {invoice.vendorName}. Line items will be imported automatically.</DialogDescription>
          </DialogHeader>
          <LinkPoDialogContent
            invoice={invoice}
            linkPoId={linkPoId}
            setLinkPoId={setLinkPoId}
            linkPoMutation={linkPoMutation}
            canEdit={canEditPoLinks}
            editUnavailableReason={poLinkUnavailableReason}
            onClose={() => setShowLinkPoDialog(false)}
          />
        </DialogContent>
      </Dialog>

      {/* ── Add Line Dialog ── */}
      <Dialog open={showAddLineDialog} onOpenChange={setShowAddLineDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Add Invoice Line</DialogTitle>
            <DialogDescription>Manually add a line item.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {!canEdit && <p role="alert" className="text-sm text-destructive">{editUnavailableReason}</p>}
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>SKU</Label>
                <Input value={newLine.sku} onChange={e => setNewLine(f => ({ ...f, sku: e.target.value }))} placeholder="Optional" className="font-mono" />
              </div>
              <div className="space-y-2">
                <Label>Product Name</Label>
                <Input value={newLine.productName} onChange={e => setNewLine(f => ({ ...f, productName: e.target.value }))} placeholder="Optional" />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Description</Label>
              <Input value={newLine.description} onChange={e => setNewLine(f => ({ ...f, description: e.target.value }))} placeholder="Optional" />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Quantity *</Label>
                <Input type="number" min="1" value={newLine.qtyInvoiced} onChange={e => setNewLine(f => ({ ...f, qtyInvoiced: e.target.value }))} placeholder="1" />
              </div>
              <div className="space-y-2">
                <Label>Unit Cost ($) *</Label>
                <Input type="number" step="0.0001" min="0" value={newLine.unitCostDollars} onChange={e => setNewLine(f => ({ ...f, unitCostDollars: e.target.value }))} placeholder="0.0000" />
              </div>
            </div>
            <div className="flex gap-2 justify-end">
              <Button variant="outline" onClick={() => setShowAddLineDialog(false)}>Cancel</Button>
              <Button onClick={() => addLineMutation.mutate()} disabled={!canEdit || !newLine.qtyInvoiced || !newLine.unitCostDollars || addLineMutation.isPending}>
                {addLineMutation.isPending ? "Adding..." : "Add Line"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ── Record Payment Dialog ── */}
      <Dialog open={showPaymentDialog} onOpenChange={setShowPaymentDialog}>
        <DialogContent className="max-w-md max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Record Payment</DialogTitle>
            <DialogDescription>Record cash already paid. {formatCents(payable)} payable{settlement?.heldCents ? ` · ${formatCents(settlement.heldCents)} held` : ""}. To use an existing payment, open AP Payments.</DialogDescription>
          </DialogHeader>
          <ApPaymentRecovery commands={paymentCommands} />
          <fieldset disabled={paymentCommands.blocked} className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Payment Date *</Label>
                <Input aria-label="Payment date" type="date" value={payment.paymentDate} onChange={(e) => setPayment(p => ({ ...p, paymentDate: e.target.value }))} />
              </div>
              <div className="space-y-2">
                <Label>Method *</Label>
                <select className="w-full border rounded-md h-10 px-3 text-sm bg-background" value={payment.paymentMethod} onChange={(e) => setPayment(p => ({ ...p, paymentMethod: e.target.value }))}>
                  <option value="ach">ACH</option>
                  <option value="check">Check</option>
                  <option value="wire">Wire</option>
                  <option value="credit_card">Credit Card</option>
                  <option value="other">Other</option>
                </select>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="invoice-payment-amount">Amount ($) *</Label>
              <Input id="invoice-payment-amount" type="number" step="0.01" min="0" value={payment.amountDollars}
                onChange={(e) => { setOverrideReason(""); setPayment(p => ({ ...p, amountDollars: e.target.value })); }} />
              {paymentLimitError && <p role="alert" className="text-sm text-destructive">{paymentLimitError}</p>}
              {payment.amountDollars && !amountInput && <p role="alert" className="text-sm text-destructive">Enter a positive amount with at most two decimal places.</p>}
              {overrideAmount > 0 && !paymentLimitError && canOverride && <>
                <Label htmlFor="invoice-payment-override">Reason for paying {formatCents(overrideAmount)} on hold</Label>
                <Input id="invoice-payment-override" maxLength={2000} value={overrideReason} onChange={event => setOverrideReason(event.target.value)} />
              </>}
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Reference # <span className="text-muted-foreground text-xs">(ACH/wire)</span></Label>
                <Input placeholder="Trace / wire ref" value={payment.referenceNumber} onChange={(e) => setPayment(p => ({ ...p, referenceNumber: e.target.value }))} />
              </div>
              <div className="space-y-2">
                <Label>Check #</Label>
                <Input placeholder="If paying by check" value={payment.checkNumber} onChange={(e) => setPayment(p => ({ ...p, checkNumber: e.target.value }))} />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Bank Account</Label>
              <Input placeholder="e.g. Chase Operating" value={payment.bankAccountLabel} onChange={(e) => setPayment(p => ({ ...p, bankAccountLabel: e.target.value }))} />
            </div>
            <div className="space-y-2">
              <Label>Notes</Label>
              <Input placeholder="Optional" value={payment.notes} onChange={(e) => setPayment(p => ({ ...p, notes: e.target.value }))} />
            </div>

            {!canPay && <p role="alert" className="text-sm text-destructive">Payment recording is unavailable. Reload the invoice and verify approval permission before continuing.</p>}
          </fieldset>
            <div className="flex gap-2 justify-end">
              <Button variant="outline" onClick={() => setShowPaymentDialog(false)}>Cancel</Button>
              <Button onClick={() => paymentMutation.mutate()} disabled={paymentCommands.blocked || !canPay || !amountInput || !!paymentLimitError || (overrideAmount > 0 && !overrideReason.trim()) || paymentMutation.isPending}>
                {paymentMutation.isPending ? "Recording..." : overrideAmount > 0 && canOverride ? "Override and record payment" : "Record Payment"}
              </Button>
            </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
