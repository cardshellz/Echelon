import { useAuth } from "@/lib/auth";
import { z } from "zod";
import { usePurchaseOrderEntry } from "@/hooks/use-purchase-order-entry";
import { PurchaseOrderEntryRecoveryNotice } from "@/features/purchasing/PurchaseOrderEntryRecovery";
import { PurchaseOrderStatusBadge } from "@/features/purchasing/PurchaseOrderStatusBadge";
import { canUseFullPurchaseOrderEditor } from "@/features/po-edit/purchase-order-editability";
import { PageHeader, StatusPill } from "@/components/ui/workspace";
import { WorkListPagination } from "@/features/purchasing/WorkListPagination";
import { useDebounce } from "@/hooks/use-debounce";
import { useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import { useProcurementSearch } from "@/hooks/use-procurement-navigation";
import { MAX_FILTER_LENGTH, ORDER_LIST_STAGES, ORDER_PAGE_SIZE, orderListFilters, orderListReturnHref, orderListSearch, orderOverviewHref } from "@/lib/procurement-order-list";
import { formatProcurementScheduleDate } from "@/lib/procurement-schedule-date";
import { purchaseOrderFinancialDisplay, PO_FINANCIAL_WORKFLOW_LABELS } from "@/lib/po-financial-display";
import { poFinancialWorkflowStateSchema } from "@shared/procurement/po-financial-workflow";
import { parseSupplierSaveResult } from "@/lib/supplier-dispatch";
import { poStatusEnum } from "@shared/schema/procurement.schema";
import type { PoLinePricingInput } from "@shared/utils/po-line-pricing";

// Spec A feature flag shape. Only `useNewPoEditor` matters on this page;
// the rest of the keys are queried together and ignored here.
type ProcurementSettings = {
  useNewPoEditor: boolean;
  [key: string]: unknown;
};
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandInput, CommandList, CommandGroup, CommandItem, CommandEmpty } from "@/components/ui/command";
import { useToast } from "@/hooks/use-toast";
import {
  PoLinePricingEditor,
  createEmptyPoLinePricingDraft,
  createVendorCatalogPricingDraft,
  evaluatePoLinePricingDraft,
  formatVendorCatalogQuote,
  isVendorCatalogQuoteReusable,
  vendorCatalogQuoteStatus,
  type PoLinePricingEditorDraft,
} from "@/features/po-edit/PoLinePricingEditor";
import {
  PoLineQuoteMetadataEditor,
  createEmptyPoLineQuoteMetadataDraft,
  createPoLineQuoteMetadataDraftFromStored,
  evaluatePoLineQuoteMetadataDraft,
  populatedPoLineQuoteMetadata,
  type PoLineQuoteMetadataPayload,
  type PoLineQuoteMetadataDraft,
} from "@/features/po-edit/PoLineQuoteMetadataEditor";
import {
  Plus,
  Search,
  ChevronsUpDown,
  Check,
  AlertCircle,
  Trash2,
} from "lucide-react";

import { formatPurchaseCents as formatCents, formatWorkspaceDate, formatWorkspaceMoney, formatWorkspaceStatus, purchaseTotalCents } from "@/features/purchasing/purchase-workspace-format";


type Vendor = { id: number; name: string; code: string; defaultIncoterms?: string | null; email?: string | null; country?: string | null; };
// Validate identities and amounts before rendering links or controls. The
// financial evidence reader validates its own payload independently per row.
const recordId = z.number().int().positive().max(2_147_483_647);
const count = z.number().int().safe().nonnegative();
const purchaseListRow = z.object({
  id: recordId, poNumber: z.string().trim().min(1), vendorId: recordId,
  vendor: z.object({ name: z.string() }).nullish(),
  status: z.string().min(1), physicalStatus: z.string().nullish(), financialWorkflow: z.unknown(),
  poType: z.string().nullish(), priority: z.string().nullish(), lineCount: count.nullish(),
  totalCents: z.number().int().safe().nullable(), currency: z.string().regex(/^[A-Z]{3}$/).nullish(),
  expectedDeliveryDate: z.string().nullish(), createdAt: z.string().nullable(),
  metadata: z.unknown(), openExceptionCount: count.optional(), maxOpenSeverity: z.string().nullish(),
});
const purchaseListPage = z.object({
  purchaseOrders: z.array(purchaseListRow).max(ORDER_PAGE_SIZE),
  total: count,
}).refine(({ purchaseOrders, total }) => purchaseOrders.length <= total &&
  new Set(purchaseOrders.map(item => item.id)).size === purchaseOrders.length);
type PurchaseOrder = z.infer<typeof purchaseListRow>;

const SEARCH_DELAY_MS = 250;
const ACTIVE_ORDER_STATUSES = poStatusEnum.filter(status => status !== "closed" && status !== "cancelled");

function OrderStatus({ po }: { po: PurchaseOrder }) {
  const financial = purchaseOrderFinancialDisplay(po.id, po.financialWorkflow);
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <PurchaseOrderStatusBadge purchaseOrder={po} />
      <span className="text-muted-foreground">{financial.label}</span>
      {!!po.openExceptionCount && (
        <StatusPill tone={po.maxOpenSeverity === "error" ? "error" : "attention"}>
          {`${po.openExceptionCount} exception${po.openExceptionCount === 1 ? "" : "s"}`}
        </StatusPill>
      )}
    </div>
  );
}

function orderAmount(po: PurchaseOrder) {
  return formatWorkspaceMoney(purchaseTotalCents([po.totalCents]), po.currency ?? null);
}

type InlineLineItem = {
  id: string; // temp client-side id
  productId: number;
  expectedReceiveVariantId: number;
  expectedReceiveUnitsPerVariant: number;
  productName: string;
  sku: string;
  orderQty: number;
  lineTotalCents: number;
  unitCostMills: number;
  unitCostCents: number;
  pricing: PoLinePricingInput;
  pricingSource: "manual" | "vendor_catalog";
  vendorSku: string;
  vendorProductId?: number;
  saveToVendorCatalog: boolean;
  quoteMetadata: PoLineQuoteMetadataPayload;
};


export default function PurchaseOrders() {
  const { toast } = useToast();
  const purchaseEntry = usePurchaseOrderEntry();
  const { hasPermission } = useAuth();
  const entryBlocked = !purchaseEntry.ready || !purchaseEntry.allowed("create") || purchaseEntry.pending || Boolean(purchaseEntry.recovery || purchaseEntry.error);
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();

  // Filters
  const query = useProcurementSearch();
  const filters = orderListFilters(query);
  const { scope, search, financial, physical, offset = 0 } = filters;
  const settledSearch = useDebounce(search, SEARCH_DELAY_MS);
  const listSearch = orderListSearch(filters);
  function changeFilters(changes: Partial<typeof filters>) {
    const next = orderListSearch({ ...filters, offset: 0, ...changes });
    navigate(next ? "/purchase-orders?" + next : "/purchase-orders", { replace: true });
  }
  const restoreFocus = useRef(new URLSearchParams(query).get("focusOrder"));

  function overviewLink(po: PurchaseOrder) {
    return (
      <Link
        className="inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline"
        aria-label={`Overview for ${po.poNumber}`}
        data-order-overview={po.id}
        href={orderOverviewHref(po.id, listSearch)}
        onClick={event => {
          if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
            navigate(orderListReturnHref(po.id, listSearch), { replace: true });
          }
        }}
      >
        {po.poNumber}
      </Link>
    );
  }

  // Spec A feature flag. Default to the full-page spreadsheet editor unless an
  // admin explicitly disables `useNewPoEditor` in Purchasing Settings.
  const { data: procurementSettings } = useQuery<ProcurementSettings>({
    queryKey: ["/api/settings/procurement"],
    queryFn: async () => {
      const res = await fetch("/api/settings/procurement");
      if (!res.ok) throw new Error("Failed to load procurement settings");
      return res.json();
    },
    // Not critical for the rest of the page; default staleTime is fine.
    retry: false,
  });
  const useNewPoEditor = procurementSettings?.useNewPoEditor !== false;

  function handleNewPoClick() {
    if (entryBlocked) return;
    if (useNewPoEditor) {
      navigate("/purchase-orders/new");
      return;
    }
    setShowCreateDialog(true);
  }

  function openOrder(id: number) {
    navigate(orderListReturnHref(id, listSearch), { replace: true });
    navigate(orderOverviewHref(id, listSearch));
  }

  // Create dialog
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [vendorOpen, setVendorOpen] = useState(false);
  const [replacementVendor, setReplacementVendor] = useState<Vendor | null>(null);
  const [vendorSearch, setVendorSearch] = useState("");

  // New vendor dialog
  const [showNewVendorDialog, setShowNewVendorDialog] = useState(false);
  const [newVendor, setNewVendor] = useState({ code: "", name: "", contactName: "", email: "", phone: "", address: "", notes: "" });
  const [newPO, setNewPO] = useState({
    vendorId: 0,
    poType: "standard",
    priority: "normal",
    incoterms: "",
    expectedDeliveryDate: "",
    vendorNotes: "",
    internalNotes: "",
  });

  // Inline line items for PO creation
  const [inlineLines, setInlineLines] = useState<InlineLineItem[]>([]);
  const [inlineProductOpen, setInlineProductOpen] = useState(false);
  const [inlineProductSearch, setInlineProductSearch] = useState("");
  const [inlineVariantOpen, setInlineVariantOpen] = useState(false);
  const [addingLine, setAddingLine] = useState(false);
  const [inlineSelectedProduct, setInlineSelectedProduct] = useState<any>(null);
  const [inlineSelectedVariant, setInlineSelectedVariant] = useState<any>(null);
  const [inlinePricing, setInlinePricing] = useState<PoLinePricingEditorDraft>(
    createEmptyPoLinePricingDraft,
  );
  const [inlineQuoteMetadata, setInlineQuoteMetadata] = useState<PoLineQuoteMetadataDraft>(
    createEmptyPoLineQuoteMetadataDraft,
  );
  const [inlineVendorSku, setInlineVendorSku] = useState("");
  const [inlineCatalogMode, setInlineCatalogMode] = useState<"catalog" | "search">("catalog");
  const [inlineCatalogSearch, setInlineCatalogSearch] = useState("");
  const [inlineSelectedCatalogEntry, setInlineSelectedCatalogEntry] = useState<any>(null);
  const [inlineCatalogPricingUntouched, setInlineCatalogPricingUntouched] = useState(false);
  const [inlineSaveToVendorCatalog, setInlineSaveToVendorCatalog] = useState(false);

  // Queries
  const { data: poData, isPending: poListLoading, isFetching, isError: poListError, refetch: refetchPoList } = useQuery<{ purchaseOrders: PurchaseOrder[]; total: number }>({
    queryKey: ["/api/purchase-orders", scope, settledSearch, physical, financial, offset],
    enabled: search === settledSearch,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ limit: String(ORDER_PAGE_SIZE), offset: String(offset) });
      // Scope uses the recorded PO status only. The overview owns overall completion.
      if (scope === "active") params.set("status", ACTIVE_ORDER_STATUSES.join(","));
      if (scope === "draft") params.set("status", "draft");
      if (scope === "archived") params.set("status", "cancelled,closed");
      if (settledSearch) params.set("search", settledSearch);
      if (physical) params.set("physical_status", physical);
      if (financial) params.set("financial_workflow", financial);
      const res = await fetch(`/api/purchase-orders?${params}`, { signal });
      if (!res.ok) throw new Error("Failed to fetch POs");
      const result = purchaseListPage.safeParse(await res.json());
      if (!result.success) throw new Error("Purchase order list could not be verified.");
      return result.data;
    },
  });
  const poListRefreshing = isFetching || search !== settledSearch;

  useEffect(() => {
    if (!restoreFocus.current || poListLoading || poListRefreshing || poListError) return;
    // The desktop table and mobile cards share the result. Only the visible
    // link can receive focus when returning from a workspace.
    const visible = Array.from(document.querySelectorAll<HTMLElement>("[data-order-overview]"))
      .find(link => link.dataset.orderOverview === restoreFocus.current && link.getClientRects().length);
    restoreFocus.current = null;
    visible?.focus();
  }, [poListLoading, poListRefreshing, poListError]);

  const { data: vendors = [] } = useQuery<Vendor[]>({
    queryKey: ["/api/vendors"],
  });

  // Products for inline line editor
  const { data: products = [] } = useQuery<any[]>({
    queryKey: ["/api/products"],
    enabled: showCreateDialog,
  });

  // Vendor catalog for inline line editor
  const { data: vendorCatalog = [] } = useQuery<any[]>({
    queryKey: ["/api/vendor-products", newPO.vendorId],
    queryFn: async () => {
      if (!newPO.vendorId) return [];
      const res = await fetch(`/api/vendor-products?vendorId=${newPO.vendorId}&isActive=1`);
      const data = await res.json();
      return Array.isArray(data) ? data : (data.vendorProducts ?? []);
    },
    enabled: showCreateDialog && !!newPO.vendorId,
  });

  // Check if solo mode (no approval tiers) for supplier preparation.
  const { data: approvalTiersData } = useQuery<{ tiers: any[] }>({
    queryKey: ["/api/purchasing/approval-tiers"],
  });
  const isSoloMode = (approvalTiersData?.tiers?.length ?? 0) === 0;

  const purchaseOrders = poData?.purchaseOrders ?? [];

  // Create atomically, then optionally prepare the supplier document for review.
  const createMutation = useMutation({
    // Persist immediately even offline; reconnecting must never auto-submit a saved form.
    networkMode: "always",
    onMutate: () => purchaseEntry.captureVisit(),
    mutationFn: async ({ poData, lines, prepareForSupplier }: { poData: typeof newPO; lines: InlineLineItem[]; prepareForSupplier: boolean }) => {
      if (lines.length === 0) {
        throw new Error("Add at least one line before creating the purchase order.");
      }
      // Header and lines are one atomic, idempotent purchasing command.
      const body = {
        vendorId: poData.vendorId,
        poType: poData.poType,
        priority: poData.priority,
        incoterms: poData.incoterms || undefined,
        expectedDeliveryDate: poData.expectedDeliveryDate || undefined,
        vendorNotes: poData.vendorNotes || undefined,
        internalNotes: poData.internalNotes || undefined,
        lines: lines.map((line) => ({
          productId: line.productId,
          expectedReceiveVariantId: line.expectedReceiveVariantId,
          expectedReceiveUnitsPerVariant: line.expectedReceiveUnitsPerVariant,
          vendorProductId: line.vendorProductId,
          vendorSku: line.vendorSku || undefined,
          pricingSource: line.pricingSource,
          pricing: line.pricing,
          ...populatedPoLineQuoteMetadata(line.quoteMetadata),
          ...(line.saveToVendorCatalog &&
            line.pricingSource === "manual" &&
            line.pricing.basis !== "extended_total"
            ? { catalogWrite: { mode: "upsert" as const } }
            : {}),
        })),
        prepare_for_supplier: prepareForSupplier,
      };
      if (entryBlocked) throw new Error("Recover the saved purchase request before creating another purchase.");
      return parseSupplierSaveResult(await purchaseEntry.execute({ action: "create", targetId: null, payload: body }), prepareForSupplier);
    },
    onSuccess: ({ po, preparationError }, _variables, visit) => {
      if (!visit?.isCurrent()) return;
      queryClient.invalidateQueries({ queryKey: ["/api/purchase-orders"] });
      setShowCreateDialog(false);
      setNewPO({ vendorId: 0, poType: "standard", priority: "normal", incoterms: "", expectedDeliveryDate: "", vendorNotes: "", internalNotes: "" });
      setInlineLines([]);
      if (preparationError) {
        toast({ title: "PO saved; preparation needs attention", description: `${preparationError} Open the saved PO to resolve this. No supplier dispatch was recorded.`, variant: "destructive" });
      } else if (po.status === "approved") {
        toast({ title: "PO ready for supplier review", description: `${po.poNumber} is approved. Review the document before sending it externally. No supplier dispatch was recorded.` });
      } else if (po.status === "pending_approval") {
        toast({ title: "PO awaiting approval", description: `${po.poNumber} requires approval before supplier review. No supplier dispatch was recorded.` });
      } else {
        toast({ title: "Purchase order created", description: `${po.poNumber} created as draft` });
      }
      // This dialog only runs when the new editor flag is OFF; send users
      // to the detail page as today.
      navigate(`/purchase-orders/${po.id}`);
    },
    onError: (err: Error, _variables, visit) => {
      if (visit?.isCurrent()) toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const priorOperator = useRef(purchaseEntry.operatorId);
  useEffect(() => {
    if (priorOperator.current === purchaseEntry.operatorId) return;
    priorOperator.current = purchaseEntry.operatorId;
    setShowCreateDialog(false); setVendorOpen(false); setShowNewVendorDialog(false);
    setInlineLines([]);
    setNewPO({ vendorId: 0, poType: "standard", priority: "normal", incoterms: "", expectedDeliveryDate: "", vendorNotes: "", internalNotes: "" });
    resetInlineLineForm();
  }, [purchaseEntry.operatorId]);

  async function recoverPurchaseEntry() {
    const saved = purchaseEntry.recovery;
    if (!saved) return;
    const visit = purchaseEntry.captureVisit();
    try {
      const result = await purchaseEntry.execute(saved.body, saved);
      queryClient.invalidateQueries({ queryKey: ["/api/purchase-orders"] });
      if (!visit.isCurrent()) return;
      setShowCreateDialog(false);
      navigate(`/purchase-orders/${result.po.id}`);
    } catch { /* Recovery retains the exact request and displays the error. */ }
  }
  const recoveryPanel = <PurchaseOrderEntryRecoveryNotice recovery={purchaseEntry.recovery} storageError={purchaseEntry.error}
    error={purchaseEntry.commandError} pending={purchaseEntry.pending} allowed={purchaseEntry.recovery ? purchaseEntry.allowed(purchaseEntry.recovery.body.action) : false}
    onRecover={recoverPurchaseEntry} onDiscard={purchaseEntry.discard} onRead={purchaseEntry.refresh} />;

  const createVendorMutation = useMutation({
    mutationFn: async (data: typeof newVendor) => {
      const res = await fetch("/api/vendors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to create vendor");
      }
      return res.json();
    },
    onSuccess: (vendor) => {
      queryClient.invalidateQueries({ queryKey: ["/api/vendors"] });
      requestSupplier(vendor);
      setShowNewVendorDialog(false);
      setNewVendor({ code: "", name: "", contactName: "", email: "", phone: "", address: "", notes: "" });
      toast({ title: "Supplier created", description: `${vendor.code} — ${vendor.name} added.` });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await fetch(`/api/purchase-orders/${id}`, { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to delete PO");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/purchase-orders"] });
      toast({ title: "Purchase order deleted" });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const selectedVendor = vendors.find(v => v.id === newPO.vendorId);
  const filteredVendors = vendors.filter(v =>
    !vendorSearch || v.name.toLowerCase().includes(vendorSearch.toLowerCase()) || v.code.toLowerCase().includes(vendorSearch.toLowerCase())
  ).slice(0, 50);

  // Inline line item helpers
  const inlinePricingEvaluation = evaluatePoLinePricingDraft(inlinePricing);
  const inlineQuoteMetadataEvaluation = evaluatePoLineQuoteMetadataDraft(inlineQuoteMetadata);
  const inlineLinesTotal = purchaseTotalCents(inlineLines.map(line => line.lineTotalCents));
  const filteredInlineProducts = products
    .filter((p: any) =>
      !inlineProductSearch ||
      p.name?.toLowerCase().includes(inlineProductSearch.toLowerCase()) ||
      p.sku?.toLowerCase().includes(inlineProductSearch.toLowerCase())
    )
    .slice(0, 50);

  const filteredInlineCatalog = vendorCatalog.filter((entry: any) => {
    if (!inlineCatalogSearch) return true;
    const s = inlineCatalogSearch.toLowerCase();
    const product = products.find((p: any) => p.id === entry.productId);
    const variant = product?.variants?.find((v: any) => v.id === entry.productVariantId);
    return (
      product?.name?.toLowerCase().includes(s) ||
      entry.vendorSku?.toLowerCase().includes(s) ||
      variant?.sku?.toLowerCase().includes(s) ||
      product?.sku?.toLowerCase().includes(s)
    );
  });

  function selectSupplier(vendor: Vendor) {
    setNewPO(prev => ({ ...prev, vendorId: vendor.id, incoterms: vendor.defaultIncoterms ?? "" }));
    setInlineLines([]);
    resetInlineLineForm();
  }

  function requestSupplier(vendor: Vendor) {
    setVendorOpen(false);
    setVendorSearch("");
    if (!showCreateDialog || newPO.vendorId === vendor.id) return;
    if (inlineLines.length || inlineSelectedProduct || inlineSelectedCatalogEntry) {
      setReplacementVendor(vendor);
      return;
    }
    selectSupplier(vendor);
  }

  function resetInlineLineForm() {
    setInlineSelectedProduct(null);
    setInlineSelectedVariant(null);
    setInlinePricing(createEmptyPoLinePricingDraft());
    setInlineQuoteMetadata(createEmptyPoLineQuoteMetadataDraft());
    setInlineVendorSku("");
    setInlineProductSearch("");
    setInlineCatalogSearch("");
    setInlineSelectedCatalogEntry(null);
    setInlineCatalogPricingUntouched(false);
    setInlineSaveToVendorCatalog(false);
    setAddingLine(false);
  }

  function addInlineLine() {
    const pricing = inlinePricingEvaluation.pricing;
    const normalized = inlinePricingEvaluation.normalized;
    const quoteMetadata = inlineQuoteMetadataEvaluation.metadata;
    if (!inlineSelectedVariant || !pricing || !normalized || !quoteMetadata) return;
    const catalogMatchesReceiveVariant =
      Boolean(inlineSelectedCatalogEntry) &&
      (inlineSelectedCatalogEntry.productVariantId == null ||
        Number(inlineSelectedCatalogEntry.productVariantId) === Number(inlineSelectedVariant.id));
    const newItem: InlineLineItem = {
      id: `temp-${Date.now()}-${Math.random()}`,
      productId: inlineSelectedProduct?.id || 0,
      expectedReceiveVariantId: inlineSelectedVariant.id,
      expectedReceiveUnitsPerVariant: inlineSelectedVariant.unitsPerVariant || 1,
      productName: inlineSelectedProduct?.name || "",
      sku: inlineSelectedVariant.sku,
      orderQty: normalized.orderQty,
      lineTotalCents: normalized.totalProductCostCents,
      unitCostMills: normalized.unitCostMills,
      unitCostCents: normalized.unitCostCents,
      pricing,
      pricingSource: catalogMatchesReceiveVariant && inlineCatalogPricingUntouched
        ? "vendor_catalog"
        : "manual",
      vendorSku: inlineVendorSku,
      vendorProductId: catalogMatchesReceiveVariant ? inlineSelectedCatalogEntry?.id : undefined,
      saveToVendorCatalog:
        inlineSaveToVendorCatalog &&
        pricing.basis !== "extended_total" &&
        quoteMetadata.quotedAt !== null,
      quoteMetadata,
    };
    setInlineLines(prev => [...prev, newItem]);
    resetInlineLineForm();
  }

  function removeInlineLine(id: string) {
    setInlineLines(prev => prev.filter(l => l.id !== id));
  }

  return (
    <div className="p-2 md:p-6 space-y-4 md:space-y-6">
      {!showCreateDialog && recoveryPanel}
      <PageHeader title="Purchase Orders" description="Open an order to review deliveries, bills and final costs."
        primaryAction={<Button onClick={handleNewPoClick} disabled={entryBlocked} className="min-h-11">
          <Plus aria-hidden="true" /> New Purchase Order
        </Button>} />

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-0 flex-1 basis-64">
          <Search aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
          <Input aria-label="Search purchase orders" placeholder="Search PO#, reference..." className="h-11 pl-9"
            maxLength={MAX_FILTER_LENGTH} value={search} onChange={event => changeFilters({ search: event.target.value })} />
        </div>
        <div className="grid w-full grid-cols-2 gap-2 sm:w-auto">
          <Select value={physical ?? "all"} onValueChange={value => changeFilters({ physical: ORDER_LIST_STAGES.find(stage => stage === value) ?? null })}>
            <SelectTrigger aria-label="Physical status" className="h-11 min-w-0 sm:w-44"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All deliveries</SelectItem>
              {ORDER_LIST_STAGES.map(value => <SelectItem key={value} value={value}>{value === "short_closed" ? "Closed short" : formatWorkspaceStatus(value)}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={financial ?? "all"} onValueChange={value => changeFilters({ financial: poFinancialWorkflowStateSchema.safeParse(value).data ?? null })}>
            <SelectTrigger aria-label="Financial status" className="h-11 min-w-0 sm:w-52"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All billing states</SelectItem>
              {poFinancialWorkflowStateSchema.options.map(value => <SelectItem key={value} value={value}>{PO_FINANCIAL_WORKFLOW_LABELS[value]}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-wrap items-center gap-1 rounded-xl bg-muted p-1" role="group" aria-label="Purchase order status">
          {(["all", "draft", "active", "archived"] as const).map(value => (
            <Button key={value} type="button" size="sm" aria-pressed={scope === value}
              onClick={() => changeFilters({ scope: value })} variant={scope === value ? "secondary" : "ghost"}
              className={scope === value ? "bg-background shadow-sm" : undefined} data-testid={`scope-${value}`}>
              {formatWorkspaceStatus(value)}
            </Button>
          ))}
        </div>
      </div>

      {(poListLoading || poListRefreshing) && <p role="status">Loading current purchase orders and financial evidence…</p>}
      {poListError && !poListRefreshing && <div role="alert" className="rounded-md border p-4 space-y-2"><p>Purchase orders and financial evidence could not be loaded.</p><Button variant="outline" onClick={() => void refetchPoList()}>Reload purchase orders</Button></div>}
      {/* Mobile Card View */}
      {!poListLoading && !poListRefreshing && !poListError && <div className="md:hidden space-y-3">
        {purchaseOrders.length === 0 ? (
          <Card>
            <CardContent className="p-4 text-center text-muted-foreground">
              No purchase orders found.
            </CardContent>
          </Card>
        ) : (
          purchaseOrders.map(po => (
            <Card
              key={po.id}
              className="cursor-pointer active:bg-accent/50"
              onClick={event => {
                if (!(event.target instanceof Element && event.target.closest("a,button"))) openOrder(po.id);
              }}
            >
              <CardContent className="p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      {overviewLink(po)}
                      {po.priority === "rush" && <Badge variant="destructive" className="text-xs">Rush</Badge>}
                      {po.priority === "high" && <Badge variant="outline" className="text-xs text-orange-600 border-orange-300">High</Badge>}
                    </div>
                    <div className="text-sm mt-1">{po.vendor?.name || `Vendor #${po.vendorId}`}</div>
                    <div className="flex gap-4 mt-1 text-xs text-muted-foreground">
                      <span>{po.lineCount == null ? "Line count unavailable" : `${po.lineCount} ${po.lineCount === 1 ? "line" : "lines"}`}</span>
                      <span>{orderAmount(po)}</span>
                    </div>
                    <div className="mt-2"><OrderStatus po={po} /></div>
                    <div className="text-xs text-muted-foreground mt-1">
                      {formatWorkspaceDate(po.createdAt)}
                      {po.expectedDeliveryDate && ` • ETA ${formatProcurementScheduleDate(po.expectedDeliveryDate, { includeYear: false })}`}
                    </div>
                  </div>
                  {canUseFullPurchaseOrderEditor(po) && hasPermission("purchasing", "edit") && (
                    <Button
                      aria-label={`Delete draft ${po.poNumber}`}
                      variant="ghost"
                      size="sm"
                      className="min-h-[44px] min-w-[44px] p-0 shrink-0"
                      onClick={e => {
                        e.stopPropagation();
                        if (confirm(`Delete ${po.poNumber}? This cannot be undone.`)) {
                          deleteMutation.mutate(po.id);
                        }
                      }}
                    >
                      <Trash2 className="h-4 w-4 text-destructive" />
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          ))
        )}
      </div>}

      {/* Desktop Table */}
      {!poListLoading && !poListRefreshing && !poListError && <Card className="hidden md:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>PO #</TableHead>
              <TableHead>Vendor</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Order and billing</TableHead>
              <TableHead className="text-right">Lines</TableHead>
              <TableHead className="text-right">Total</TableHead>
              <TableHead>Expected</TableHead>
              <TableHead>Created</TableHead>
              <TableHead className="w-10"></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {purchaseOrders.length === 0 ? (
              <TableRow>
                <TableCell colSpan={9} className="text-center text-muted-foreground py-8">
                  No purchase orders found. Click "New Purchase Order" to create one.
                </TableCell>
              </TableRow>
            ) : (
              purchaseOrders.map(po => (
                <TableRow
                  key={po.id}
                  className="cursor-pointer"
                  onClick={event => {
                    if (!(event.target instanceof Element && event.target.closest("a,button"))) openOrder(po.id);
                  }}
                >
                  <TableCell className="font-mono font-medium">
                    <div className="flex items-center gap-2">
                      {overviewLink(po)}
                      {po.priority === "rush" && <Badge variant="destructive" className="text-xs">Rush</Badge>}
                      {po.priority === "high" && <Badge variant="outline" className="text-xs text-orange-600 border-orange-300">High</Badge>}
                    </div>
                  </TableCell>
                  <TableCell>{po.vendor?.name || `Vendor #${po.vendorId}`}</TableCell>
                  <TableCell className="capitalize">{po.poType}</TableCell>
                  <TableCell><OrderStatus po={po} /></TableCell>
                  <TableCell className="text-right">{po.lineCount ?? "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{orderAmount(po)}</TableCell>
                  <TableCell>
                    {formatProcurementScheduleDate(po.expectedDeliveryDate, { empty: "-" })}
                  </TableCell>
                  <TableCell className="text-sm">{formatWorkspaceDate(po.createdAt)}</TableCell>
                  <TableCell onClick={e => e.stopPropagation()}>
                    {canUseFullPurchaseOrderEditor(po) && hasPermission("purchasing", "edit") && (
                      <Button
                        aria-label={`Delete draft ${po.poNumber}`}
                        variant="ghost"
                        size="sm"
                        className="h-8 w-8 p-0"
                        onClick={() => {
                          if (confirm(`Delete ${po.poNumber}? This cannot be undone.`)) {
                            deleteMutation.mutate(po.id);
                          }
                        }}
                      >
                        <Trash2 className="h-4 w-4 text-destructive" />
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>}

      {!poListError && !poListRefreshing && poData && <WorkListPagination label="purchase orders" busy={false}
        onOffset={next => changeFilters({ offset: next })}
        page={{ total: poData.total, offset, limit: ORDER_PAGE_SIZE,
          nextOffset: offset + ORDER_PAGE_SIZE < poData.total ? offset + ORDER_PAGE_SIZE : null }} />}

      {/* Create PO Dialog — Full page style with inline line items */}
      <AlertDialog open={!!replacementVendor} onOpenChange={open => { if (!open) setReplacementVendor(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Start new lines for {replacementVendor?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Switching suppliers clears the current items and quotes. Keep this supplier to finish your draft.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep current supplier</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (replacementVendor) selectSupplier(replacementVendor); }}>Switch supplier and clear items</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Dialog open={showCreateDialog} onOpenChange={(open) => {
        if (purchaseEntry.pending) return;
        setShowCreateDialog(open);
        if (!open) {
          setNewPO({ vendorId: 0, poType: "standard", priority: "normal", incoterms: "", expectedDeliveryDate: "", vendorNotes: "", internalNotes: "" });
          setInlineLines([]);
          resetInlineLineForm();
        }
      }}>
        <DialogContent className="max-w-[calc(100vw-1rem)] sm:max-w-2xl max-h-[90vh] flex flex-col overflow-hidden p-0">
          <DialogHeader className="px-4 pt-4 pb-2 sm:px-6">
            <DialogTitle>New Purchase Order</DialogTitle>
            <DialogDescription>Select a vendor and add line items. Create &amp; Review prepares the PO; it does not send it to the supplier.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 overflow-y-auto flex-1 px-4 pb-4 sm:px-6">
            {recoveryPanel}
            <fieldset disabled={entryBlocked} className="contents">
            {/* Vendor typeahead */}
            <div className="space-y-2">
              <Label>Vendor *</Label>
              <Popover open={vendorOpen} onOpenChange={setVendorOpen}>
                <PopoverTrigger asChild>
                  <Button
                    variant="outline"
                    role="combobox"
                    aria-label="Vendor"
                    className="w-full justify-between h-11 font-normal min-w-0"
                  >
                    <span className="truncate">{selectedVendor ? `${selectedVendor.code} — ${selectedVendor.name}` : "Select vendor..."}</span>
                    <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
                  <Command shouldFilter={false}>
                    <CommandInput
                      placeholder="Search vendors..."
                      value={vendorSearch}
                      onValueChange={setVendorSearch}
                    />
                    <CommandList>
                      <CommandEmpty>No vendors found.</CommandEmpty>
                      <CommandGroup>
                        {filteredVendors.map(v => (
                          <CommandItem
                            key={v.id}
                            value={String(v.id)}
                            onSelect={() => requestSupplier(v)}
                          >
                            <Check className={`mr-2 h-4 w-4 ${newPO.vendorId === v.id ? "opacity-100" : "opacity-0"}`} />
                            <span className="font-mono text-xs mr-2">{v.code}</span>
                            {v.name}
                          </CommandItem>
                        ))}
                      </CommandGroup>
                      <CommandGroup>
                        <CommandItem
                          onSelect={() => {
                            setVendorOpen(false);
                            setShowNewVendorDialog(true);
                          }}
                          className="text-primary"
                        >
                          <Plus className="mr-2 h-4 w-4" />
                          Add New Vendor
                        </CommandItem>
                      </CommandGroup>
                    </CommandList>
                  </Command>
                </PopoverContent>
              </Popover>
            </div>

            {/* Incoterms + optional fields — collapsible */}
            <details className="group">
              <summary className="text-sm font-medium cursor-pointer list-none flex items-center gap-2">
                <span className="text-muted-foreground group-open:rotate-90 transition-transform">▶</span>
                Options{newPO.incoterms ? ` (${newPO.incoterms})` : ""}
              </summary>
              <div className="space-y-3 mt-3 pl-4 border-l-2">
                <div className="grid grid-cols-2 gap-3">
                  {(!selectedVendor || selectedVendor.country !== 'US') && (
                    <div className="space-y-1">
                      <Label className="text-xs">Incoterms</Label>
                      <Select value={newPO.incoterms} onValueChange={v => setNewPO(prev => ({ ...prev, incoterms: v }))}>
                        <SelectTrigger className="h-10">
                          <SelectValue placeholder="Select..." />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="EXW">EXW</SelectItem>
                          <SelectItem value="FCA">FCA</SelectItem>
                          <SelectItem value="FOB">FOB</SelectItem>
                          <SelectItem value="CFR">CFR</SelectItem>
                          <SelectItem value="CIF">CIF</SelectItem>
                          <SelectItem value="CPT">CPT</SelectItem>
                          <SelectItem value="CIP">CIP</SelectItem>
                          <SelectItem value="DAP">DAP</SelectItem>
                          <SelectItem value="DPU">DPU</SelectItem>
                          <SelectItem value="DDP">DDP</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                  <div className="space-y-1">
                    <Label className="text-xs">Expected Delivery</Label>
                    <Input
                      type="date"
                      value={newPO.expectedDeliveryDate}
                      onChange={e => setNewPO(prev => ({ ...prev, expectedDeliveryDate: e.target.value }))}
                      className="h-10"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label className="text-xs">Type</Label>
                    <Select value={newPO.poType} onValueChange={v => setNewPO(prev => ({ ...prev, poType: v }))}>
                      <SelectTrigger className="h-10"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="standard">Standard</SelectItem>
                        <SelectItem value="blanket">Blanket</SelectItem>
                        <SelectItem value="dropship">Dropship</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Priority</Label>
                    <Select value={newPO.priority} onValueChange={v => setNewPO(prev => ({ ...prev, priority: v }))}>
                      <SelectTrigger className="h-10"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="normal">Normal</SelectItem>
                        <SelectItem value="high">High</SelectItem>
                        <SelectItem value="rush">Rush</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>
            </details>

            {/* ── Inline Line Items ── */}
            {newPO.vendorId > 0 && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <Label className="text-sm font-medium">Line Items ({inlineLines.length})</Label>
                  {inlineLinesTotal === null ? (
                    <span className="text-sm text-destructive" role="alert">Check line amounts before saving.</span>
                  ) : inlineLines.length > 0 && (
                    <span className="text-sm font-mono font-medium">{formatCents(inlineLinesTotal)}</span>
                  )}
                </div>

                {/* Existing lines */}
                {inlineLines.length > 0 && (
                  <div className="rounded-md border divide-y">
                    {inlineLines.map(line => (
                      <div key={line.id} className="flex items-center gap-2 p-2">
                        <div className="flex-1 min-w-0">
                          <div className="text-sm font-medium truncate">{line.productName}</div>
                          <div className="text-xs text-muted-foreground flex gap-2">
                            <span className="font-mono">{line.sku}</span>
                            <span>Qty: {line.orderQty.toLocaleString()}</span>
                            <span className="font-mono">{formatCents(line.lineTotalCents)}</span>
                          </div>
                        </div>
                        <Button variant="ghost" size="sm" className="min-h-[44px] min-w-[44px] p-0 shrink-0" onClick={() => removeInlineLine(line.id)}>
                          <Trash2 className="h-4 w-4 text-red-500" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}

                {/* Add line form */}
                {!addingLine ? (
                  <Button variant="outline" className="w-full min-h-[44px]" onClick={() => { setAddingLine(true); setInlineCatalogMode("catalog"); }}>
                    <Plus className="h-4 w-4 mr-2" />
                    Add Line Item
                  </Button>
                ) : (
                  <div className="rounded-md border p-3 space-y-3 bg-muted/20">
                    {/* Mode toggle */}
                    <div className="flex rounded-lg border p-0.5 gap-0.5 bg-muted/30">
                      <Button
                        variant={inlineCatalogMode === "catalog" ? "default" : "ghost"}
                        size="sm" className="flex-1 h-8 text-xs"
                        onClick={() => { setInlineCatalogMode("catalog"); setInlineSelectedProduct(null); setInlineSelectedVariant(null); setInlineSelectedCatalogEntry(null); setInlineCatalogPricingUntouched(false); setInlinePricing(createEmptyPoLinePricingDraft()); setInlineQuoteMetadata(createEmptyPoLineQuoteMetadataDraft()); }}
                      >
                        Catalog{vendorCatalog.length > 0 ? ` (${vendorCatalog.length})` : ""}
                      </Button>
                      <Button
                        variant={inlineCatalogMode === "search" ? "default" : "ghost"}
                        size="sm" className="flex-1 h-8 text-xs"
                        onClick={() => { setInlineCatalogMode("search"); setInlineSelectedCatalogEntry(null); setInlineCatalogPricingUntouched(false); setInlineSelectedProduct(null); setInlineSelectedVariant(null); setInlinePricing(createEmptyPoLinePricingDraft()); setInlineQuoteMetadata(createEmptyPoLineQuoteMetadataDraft()); }}
                      >
                        All Products
                      </Button>
                    </div>

                    {/* Catalog mode */}
                    {inlineCatalogMode === "catalog" && !inlineSelectedCatalogEntry && !inlineSelectedVariant && (
                      <>
                        <Input
                          placeholder="Filter catalog..."
                          value={inlineCatalogSearch}
                          onChange={e => setInlineCatalogSearch(e.target.value)}
                          className="h-9"
                        />
                        {vendorCatalog.length === 0 ? (
                          <div className="text-center text-xs text-muted-foreground py-2">
                            No catalog entries.{" "}
                            <button className="text-primary underline" onClick={() => setInlineCatalogMode("search")}>Search all products</button>
                          </div>
                        ) : (
                          <div className="rounded-md border divide-y max-h-36 overflow-y-auto">
                            {filteredInlineCatalog.slice(0, 30).map((entry: any) => {
                              const product = products.find((p: any) => p.id === entry.productId);
                              const variant = product?.variants?.find((v: any) => v.id === entry.productVariantId);
                              const quoteStatus = vendorCatalogQuoteStatus(entry);
                              return (
                                <button
                                  key={entry.id}
                                  type="button"
                                  className="w-full text-left p-2 hover:bg-muted/50 transition-colors"
                                  onClick={() => {
                                    setInlineSelectedCatalogEntry(entry);
                                    setInlineSaveToVendorCatalog(false);
                                    setInlineCatalogPricingUntouched(
                                      isVendorCatalogQuoteReusable(entry),
                                    );
                                    setInlineSelectedProduct(product || null);
                                    setInlineVendorSku(entry.vendorSku || "");
                                    setInlinePricing(createVendorCatalogPricingDraft(entry));
                                    setInlineQuoteMetadata(createPoLineQuoteMetadataDraftFromStored(entry));
                                    if (variant) {
                                      setInlineSelectedVariant(variant);
                                    }
                                  }}
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="min-w-0">
                                      <div className="text-sm font-medium truncate">{product?.name || entry.vendorProductName || `Product #${entry.productId}`}</div>
                                      <div className="text-xs text-muted-foreground flex gap-1.5 flex-wrap">
                                        {variant && <span className="font-mono">{variant.sku}</span>}
                                        {entry.vendorSku && <span>· {entry.vendorSku}</span>}
                                        {(!entry.pricingBasis || entry.pricingBasis === "legacy_unknown") && (
                                          <span className="text-amber-700">· Verify legacy price</span>
                                        )}
                                        {quoteStatus !== "usable" && quoteStatus !== "legacy" && (
                                          <span className="text-amber-700">· Quote review required</span>
                                        )}
                                      </div>
                                    </div>
                                    <div className="text-sm font-mono shrink-0">
                                      {formatVendorCatalogQuote(entry)}
                                    </div>
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </>
                    )}

                    {inlineCatalogMode === "catalog" && inlineSelectedCatalogEntry && !inlineSelectedVariant && inlineSelectedProduct && (
                      <div className="space-y-2 rounded-md border p-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-sm font-medium truncate">{inlineSelectedProduct.name}</div>
                            {inlineSelectedCatalogEntry.vendorSku && (
                              <div className="text-xs text-muted-foreground font-mono">{inlineSelectedCatalogEntry.vendorSku}</div>
                            )}
                          </div>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 w-7 p-0"
                            onClick={() => {
                              setInlineSelectedCatalogEntry(null);
                              setInlineCatalogPricingUntouched(false);
                              setInlineSelectedProduct(null);
                              setInlinePricing(createEmptyPoLinePricingDraft());
                              setInlineQuoteMetadata(createEmptyPoLineQuoteMetadataDraft());
                            }}
                          >
                            <AlertCircle className="h-3 w-3" />
                          </Button>
                        </div>
                        <Label className="text-xs">Receive as *</Label>
                        <Popover open={inlineVariantOpen} onOpenChange={setInlineVariantOpen}>
                          <PopoverTrigger asChild>
                            <Button variant="outline" className="w-full justify-between h-10 font-normal overflow-hidden">
                              <span className="truncate">Select receiving configuration...</span>
                              <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
                            <Command>
                              <CommandList>
                                <CommandEmpty>No receiving configurations.</CommandEmpty>
                                <CommandGroup>
                                  {(inlineSelectedProduct.variants || []).map((variant: any) => (
                                    <CommandItem
                                      key={variant.id}
                                      value={String(variant.id)}
                                      onSelect={() => {
                                        setInlineSelectedVariant(variant);
                                        setInlineVariantOpen(false);
                                      }}
                                    >
                                      <span className="font-mono text-xs mr-2">{variant.sku}</span>
                                      <span className="truncate">{variant.name}</span>
                                      {(variant.unitsPerVariant || 1) > 1 && (
                                        <span className="ml-auto text-xs text-muted-foreground">{variant.unitsPerVariant} pcs</span>
                                      )}
                                    </CommandItem>
                                  ))}
                                </CommandGroup>
                              </CommandList>
                            </Command>
                          </PopoverContent>
                        </Popover>
                      </div>
                    )}

                    {/* Search mode - product picker */}
                    {inlineCatalogMode === "search" && !inlineSelectedVariant && (
                      <>
                        <Popover open={inlineProductOpen} onOpenChange={setInlineProductOpen}>
                          <PopoverTrigger asChild>
                            <Button variant="outline" className="w-full justify-between h-10 font-normal overflow-hidden">
                              <span className="truncate">{inlineSelectedProduct ? inlineSelectedProduct.name : "Search product..."}</span>
                              <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
                            <Command shouldFilter={false}>
                              <CommandInput placeholder="Search name or SKU..." value={inlineProductSearch} onValueChange={setInlineProductSearch} />
                              <CommandList>
                                <CommandEmpty>No products found.</CommandEmpty>
                                <CommandGroup>
                                  {filteredInlineProducts.map((p: any) => (
                                    <CommandItem
                                      key={p.id}
                                      value={String(p.id)}
                                      onSelect={() => {
                                        setInlineSelectedProduct(p);
                                        setInlinePricing(createEmptyPoLinePricingDraft());
                                        setInlineQuoteMetadata(createEmptyPoLineQuoteMetadataDraft());
                                        setInlineVendorSku("");
                                        setInlineSaveToVendorCatalog(false);
                                        setInlineProductOpen(false);
                                        setInlineProductSearch("");
                                        // Auto-select if only one variant
                                        if (p.variants?.length === 1) {
                                          setInlineSelectedVariant(p.variants[0]);
                                        }
                                      }}
                                    >
                                      <span className="font-mono text-xs mr-2 text-muted-foreground">{p.sku}</span>
                                      <span className="truncate">{p.name}</span>
                                    </CommandItem>
                                  ))}
                                </CommandGroup>
                              </CommandList>
                            </Command>
                          </PopoverContent>
                        </Popover>

                        {/* Variant picker */}
                        {inlineSelectedProduct && inlineSelectedProduct.variants?.length > 1 && (
                          <Popover open={inlineVariantOpen} onOpenChange={setInlineVariantOpen}>
                            <PopoverTrigger asChild>
                              <Button variant="outline" className="w-full justify-between h-10 font-normal overflow-hidden">
                                <span className="truncate">{inlineSelectedVariant ? `${inlineSelectedVariant.sku} — ${inlineSelectedVariant.name}` : "Select variant..."}</span>
                                <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                              </Button>
                            </PopoverTrigger>
                            <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
                              <Command>
                                <CommandList>
                                  <CommandEmpty>No variants.</CommandEmpty>
                                  <CommandGroup>
                                    {(inlineSelectedProduct.variants || []).map((v: any) => (
                                      <CommandItem key={v.id} value={String(v.id)} onSelect={() => { setInlineSelectedVariant(v); setInlineVariantOpen(false); }}>
                                        <span className="font-mono text-xs mr-2">{v.sku}</span>
                                        <span className="truncate">{v.name}</span>
                                        {(v.unitsPerVariant || 1) > 1 && <span className="ml-auto text-xs text-muted-foreground">{v.unitsPerVariant} pcs</span>}
                                      </CommandItem>
                                    ))}
                                  </CommandGroup>
                                </CommandList>
                              </Command>
                            </PopoverContent>
                          </Popover>
                        )}
                      </>
                    )}

                    {/* Qty + Cost fields (shown when variant selected) */}
                    {inlineSelectedVariant && (
                      <>
                        <div className="flex items-center gap-2 p-2 rounded bg-muted text-sm">
                          <span className="font-mono">{inlineSelectedVariant.sku}</span>
                          <span className="text-muted-foreground">—</span>
                          <span className="truncate">{inlineSelectedProduct?.name}</span>
                          <Button variant="ghost" size="sm" className="h-6 w-6 p-0 ml-auto shrink-0" onClick={() => { setInlineSelectedVariant(null); setInlineSelectedProduct(inlineCatalogMode === "catalog" ? null : inlineSelectedProduct); setInlineSelectedCatalogEntry(null); setInlineCatalogPricingUntouched(false); setInlinePricing(createEmptyPoLinePricingDraft()); setInlineQuoteMetadata(createEmptyPoLineQuoteMetadataDraft()); }}>
                            <AlertCircle className="h-3 w-3" />
                          </Button>
                        </div>
                        <PoLinePricingEditor
                          value={inlinePricing}
                          onChange={(next) => {
                            setInlinePricing(next);
                            setInlineCatalogPricingUntouched(false);
                          }}
                          receiveConfiguration={{
                            label: `${inlineSelectedVariant.sku} — ${inlineSelectedVariant.name}`,
                            unitsPerVariant: inlineSelectedVariant.unitsPerVariant || 1,
                          }}
                        />
                        <PoLineQuoteMetadataEditor
                          value={inlineQuoteMetadata}
                          onChange={(next) => {
                            setInlineQuoteMetadata(next);
                            setInlineCatalogPricingUntouched(false);
                          }}
                        />
                        {inlineSelectedCatalogEntry && (!inlineSelectedCatalogEntry.pricingBasis || inlineSelectedCatalogEntry.pricingBasis === "legacy_unknown") && (
                          <p className="text-xs text-amber-700">
                            This legacy catalog price has no verified quote basis. Confirm it before adding; the line will be recorded as manual pricing.
                          </p>
                        )}
                        <div className="space-y-1">
                          <Label className="text-xs">Vendor SKU</Label>
                          <Input
                            value={inlineVendorSku}
                            onChange={(event) => setInlineVendorSku(event.target.value)}
                            placeholder="Supplier's catalog number"
                          />
                        </div>
                        <div className="space-y-2 rounded-md border p-3">
                          <div className="flex items-center gap-2">
                            <Checkbox
                              id="inlineSaveToVendorCatalog"
                              checked={
                                inlineSaveToVendorCatalog &&
                                inlinePricing.basis !== "extended_total"
                              }
                              onCheckedChange={(value) => setInlineSaveToVendorCatalog(!!value)}
                              disabled={inlinePricing.basis === "extended_total"}
                            />
                            <label
                              htmlFor="inlineSaveToVendorCatalog"
                              className="text-sm cursor-pointer select-none"
                            >
                              Update supplier price with this quote
                            </label>
                          </div>
                          {inlineSaveToVendorCatalog &&
                            inlinePricing.basis !== "extended_total" &&
                            !inlineQuoteMetadata.quotedAt && (
                              <p className="text-xs text-amber-700 ml-6" role="alert">
                                Enter a quote date to save this reusable supplier price, or turn this option off.
                              </p>
                            )}
                        </div>
                        {inlinePricing.basis === "extended_total" && (
                          <p className="text-xs text-muted-foreground">
                            This quantity-specific total will stay on the PO and will not be saved as a reusable catalog price.
                          </p>
                        )}
                        <div className="flex gap-2">
                          <Button variant="outline" size="sm" className="min-h-[44px] flex-1" onClick={resetInlineLineForm}>Cancel</Button>
                          <Button
                            size="sm"
                            className="min-h-[44px] flex-1"
                            onClick={addInlineLine}
                            disabled={
                              !inlinePricingEvaluation.pricing ||
                              !inlineQuoteMetadataEvaluation.metadata ||
                              (
                                inlineSaveToVendorCatalog &&
                                inlinePricing.basis !== "extended_total" &&
                                !inlineQuoteMetadata.quotedAt
                              )
                            }
                          >
                            <Plus className="h-4 w-4 mr-1" /> Add
                          </Button>
                        </div>
                      </>
                    )}

                    {/* Cancel adding without variant selected */}
                    {!inlineSelectedVariant && (
                      <Button variant="ghost" size="sm" className="w-full min-h-[44px] text-muted-foreground" onClick={resetInlineLineForm}>Cancel</Button>
                    )}
                  </div>
                )}
              </div>
            )}

            </fieldset>
            {/* Action buttons */}
            <div className="flex gap-2 justify-end pt-2 border-t">
              <Button variant="outline" className="min-h-[44px]" disabled={purchaseEntry.pending} onClick={() => setShowCreateDialog(false)}>Cancel</Button>
              {isSoloMode && inlineLines.length > 0 && (
                <Button
                  variant="outline"
                  className="min-h-[44px]"
                  onClick={() => createMutation.mutate({ poData: newPO, lines: inlineLines, prepareForSupplier: false })}
                  disabled={inlineLinesTotal === null || entryBlocked || !newPO.vendorId || inlineLines.length === 0 || createMutation.isPending}
                >
                  {createMutation.isPending ? "Creating..." : "Save Draft"}
                </Button>
              )}
              <Button
                className="min-h-[44px]"
                onClick={() => createMutation.mutate({ poData: newPO, lines: inlineLines, prepareForSupplier: isSoloMode && inlineLines.length > 0 })}
                disabled={inlineLinesTotal === null || entryBlocked || !newPO.vendorId || inlineLines.length === 0 || createMutation.isPending}
              >
                {createMutation.isPending ? "Creating..." : (
                  isSoloMode && inlineLines.length > 0 ? "Create & Review" : "Create Draft"
                )}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Quick Add Vendor Dialog */}
      <Dialog open={showNewVendorDialog} onOpenChange={setShowNewVendorDialog}>
        <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Add New Supplier</DialogTitle>
            <DialogDescription>Create a supplier to use in this purchase order.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label>Code *</Label>
                <Input
                  value={newVendor.code}
                  onChange={e => setNewVendor(prev => ({ ...prev, code: e.target.value.toUpperCase() }))}
                  placeholder="e.g. ULTRA-PRO"
                  className="h-10 font-mono"
                />
              </div>
              <div className="space-y-2">
                <Label>Name *</Label>
                <Input
                  value={newVendor.name}
                  onChange={e => setNewVendor(prev => ({ ...prev, name: e.target.value }))}
                  placeholder="Supplier name"
                  className="h-10"
                />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-2">
                <Label>Contact Name</Label>
                <Input
                  value={newVendor.contactName}
                  onChange={e => setNewVendor(prev => ({ ...prev, contactName: e.target.value }))}
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label>Email</Label>
                <Input
                  type="email"
                  value={newVendor.email}
                  onChange={e => setNewVendor(prev => ({ ...prev, email: e.target.value }))}
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label>Phone</Label>
                <Input
                  value={newVendor.phone}
                  onChange={e => setNewVendor(prev => ({ ...prev, phone: e.target.value }))}
                  className="h-10"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Address</Label>
              <Input
                value={newVendor.address}
                onChange={e => setNewVendor(prev => ({ ...prev, address: e.target.value }))}
                className="h-10"
              />
            </div>
            <div className="space-y-2">
              <Label>Notes</Label>
              <Textarea
                value={newVendor.notes}
                onChange={e => setNewVendor(prev => ({ ...prev, notes: e.target.value }))}
                placeholder="Internal notes..."
                rows={2}
              />
            </div>
            <div className="flex gap-2 justify-end">
              <Button variant="outline" onClick={() => setShowNewVendorDialog(false)}>Cancel</Button>
              <Button
                onClick={() => createVendorMutation.mutate(newVendor)}
                disabled={!newVendor.code || !newVendor.name || createVendorMutation.isPending}
              >
                {createVendorMutation.isPending ? "Creating..." : "Create Supplier"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
