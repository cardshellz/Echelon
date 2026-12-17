import { useDeliverySource } from "@/hooks/use-delivery-source";
import { shipmentSource } from "@/lib/delivery-source";
import { procurementListChildHref } from "@/lib/procurement-navigation";
import { DocumentRelationships } from "@/features/purchasing/DocumentRelationships";
import { computeShipmentDeliverySteps } from "@/features/purchasing/po-linear-workspace-helpers";
import { PurchaseTaxReview } from "@/features/purchasing/PurchaseTaxReview";
import { usePurchaseTaxTypes } from "@/features/purchasing/PurchaseTaxTypes";
import { ShipmentHistoryCorrection } from "@/features/purchasing/ShipmentHistoryCorrection";
import { formatPaymentAmount } from "@/lib/ap-payment-command";
import { SupplierCreditLink } from "@/features/purchasing/SupplierCreditLink";
import { shipmentRecordedUnitSummary, shipmentDimensionBasisLabel } from "@/lib/shipment-unit-entry";
import { ShipmentQuantityEditor } from "@/features/purchasing/ReceiptShipmentQuantityCorrection";
import { InboundShipmentTracking } from "@/components/purchasing/InboundShipmentTracking";
import { clearReceiptUnitDraft, fetchShipmentReceiptResolution, requiresReceiptUnitReview, shipmentReceiveCoverageLabel } from "@/lib/shipment-receipt-units";
import type { ShipmentReceiptUnitSelection } from "@shared/procurement/shipment-receipt-plan";
import type { ShipmentOperationalState } from "@shared/procurement/shipment-operational-state";
import { shipmentReceivingSetupSchema } from "@shared/procurement/shipment-receiving-setup";
import { ShipmentCustodyReceiptLinks } from "@/components/purchasing/ShipmentCustodyReceiptLinks";
import { formatWorkspaceMills } from "@/features/purchasing/purchase-workspace-format";
import { MoneyInputError, readIntegerCents, readIntegerMills } from "@shared/money-read";
import { useEffect, useMemo, useState, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import { useProcurementNavigation, useProcurementSearch } from "@/hooks/use-procurement-navigation";
import { ShipmentPurchaseOrderLinks } from "@/features/purchasing/ShipmentPurchaseOrderLinks";
import { ShipmentCostUpdateAction } from "@/features/purchasing/ShipmentCostUpdateAction";
import { ShipmentCostApplicationReview } from "@/features/purchasing/ShipmentCostApplicationReview";
import { useShipmentCostReview } from "@/features/purchasing/use-shipment-cost-review";
import { ShipmentMeasurementCorrection } from "@/features/purchasing/ShipmentMeasurementCorrection";
import { isShipmentCostLinePosted } from "@shared/procurement/shipment-cost-workflow";
import { shipmentCostWorkflowError } from "@/lib/shipment-cost-workflow";
import { Decimal } from "decimal.js";
import { parseProcurementJourney, procurementRecordHref } from "@/lib/procurement-navigation";
import { ProcurementContext } from "@/components/procurement-context";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { createFinancialCommandIntentStore, financialCommandFetchJson, FinancialCommandRequestError, financialCommandNeedsRecovery } from "@/lib/financial-command";
import { ChargeAllocationReview, useChargePreview } from "@/features/purchasing/ChargeAllocationReview";
import { defaultChargeMethod, fixedChargeMethods, shipmentDefaultAllocation } from "@shared/procurement/charge-allocation-policy";
import { useAuth } from "@/lib/auth";
import { ValuationApproval } from "@/features/purchasing/ValuationApproval";
import { createShipmentCostRecoveryStore, type ShipmentCostCreateRecovery } from "@/lib/shipment-cost-create-recovery";
import {
  createShipmentCostCommandClient,
  createShipmentCostPayload,
  effectiveShipmentCostCents,
  deleteShipmentCostPayload,
  canEditShipmentCostEconomics,
  shipmentCostEditorFromRecord,
  shipmentCostFormFromCreate,
  shipmentCostNeedsRefresh,
  updateShipmentCostPayload,
  type ShipmentCostEditor,
  type ShipmentCostForm,
} from "@/lib/shipment-cost-command";
import { parseShipmentInvoices } from "@/lib/shipment-invoice-reads";
import { shipmentCostBillingOwnershipSchema } from "@shared/procurement/shipment-billing-ownership";
import { AddInvoiceFromCostsModal } from "@/components/shipment/AddInvoiceFromCostsModal";
import { ShipmentCostVendorSelect } from "@/components/shipment/ShipmentCostVendorSelect";
import { shipmentCostVendorListSchema, type ShipmentCostVendorOption } from "@/lib/shipment-cost-vendors";
import {
  ShipmentReceiptPackResolutionDialog,
  type ShipmentReceiptPackResolution,
  type ShipmentReceiptPackResolutionLine,
} from "@/components/purchasing/ShipmentReceiptPackResolutionDialog";
import { format } from "date-fns";
import { useShipmentLineActions } from "@/features/purchasing/use-shipment-line-actions";
import {
  ArrowLeft,
  Ship,
  Truck,
  Plane,
  Package,
  Plus,
  Trash2,
  AlertTriangle,
  Ban,
  Clock,
  DollarSign,
  Upload,
  RefreshCw,
  Pencil,
  Anchor,
  MapPin,
  Calendar,
  FileText,
  CheckCircle,
} from "lucide-react";

// ── Status badges ──

const STATUS_BADGES: Record<string, { variant: "default" | "secondary" | "outline" | "destructive"; label: string; color?: string }> = {
  draft: { variant: "secondary", label: "Draft" },
  booked: { variant: "outline", label: "Booked", color: "text-blue-600 border-blue-300" },
  in_transit: { variant: "default", label: "In Transit", color: "bg-blue-500" },
  at_port: { variant: "default", label: "At Port", color: "bg-indigo-500" },
  customs_clearance: { variant: "outline", label: "Customs Clearance", color: "text-amber-600 border-amber-300" },
  delivered: { variant: "default", label: "Delivered", color: "bg-green-600" },
  costing: { variant: "outline", label: "Costing", color: "text-purple-600 border-purple-300" },
  closed: { variant: "secondary", label: "Closed" },
  cancelled: { variant: "destructive", label: "Cancelled" },
};

const MODE_BADGES: Record<string, { label: string; icon: React.ReactNode }> = {
  ocean: { label: "Ocean", icon: <Ship className="h-3 w-3" /> },
  air: { label: "Air", icon: <Plane className="h-3 w-3" /> },
  truck: { label: "Truck", icon: <Truck className="h-3 w-3" /> },
  rail: { label: "Rail", icon: <Package className="h-3 w-3" /> },
  courier: { label: "Courier", icon: <Package className="h-3 w-3" /> },
};

const COST_TYPE_OPTIONS = [
  { value: "freight", label: "Freight" },
  { value: "dimensions_adjustment", label: "Dimensions Adjustment" },
  { value: "duty", label: "Duty" },
  { value: "tax", label: "Tax" },
  { value: "insurance", label: "Insurance" },
  { value: "brokerage", label: "Brokerage" },
  { value: "platform_fee", label: "Platform Fee" },
  { value: "port_handling", label: "Port Handling" },
  { value: "drayage", label: "Drayage" },
  { value: "warehousing", label: "Warehousing" },
  { value: "inspection", label: "Inspection" },
  { value: "other", label: "Other" },
];


const ALLOCATION_METHOD_LABELS: Record<string, string> = {
  by_volume: "By Volume",
  by_weight: "By Weight",
  by_chargeable_weight: "By Chargeable Weight",
  by_value: "By Value",
  by_quantity: "By Quantity (Pieces)",
  by_line_count: "By Line Count",
};


const ALLOCATION_METHOD_OPTIONS = [
  { value: "default", label: "Default" },
  { value: "by_volume", label: "By Volume" },
  { value: "by_weight", label: "By Weight" },
  { value: "by_chargeable_weight", label: "By Chargeable Weight" },
  { value: "by_value", label: "By Value" },
  { value: "by_quantity", label: "By Quantity (Pieces)" },
  { value: "by_line_count", label: "By Line Count" },
];

function parsePositiveInt(value: string | null): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

type LandedCostPushResult = {
  status: "applied" | "review_required";
  updated: number;
  total: number;
  skipped?: Array<{
    applicationId: number | null;
    reason: string;
    message: string;
  }>;
};

type AllocationStatus = {
  status: "blocked" | "no_costs" | "needs_allocation" | "allocated_with_warnings" | "allocated";
  lineCount: number;
  costCount: number;
  allocatableCostCount: number;
  effectiveCostCents: number;
  allocatedCostCents: number;
  unallocatedCents: number;
  blockerCount: number;
  warningCount: number;
  costs: Array<{
    costId: number;
    costType: string;
    description?: string | null;
    effectiveCents: number;
    allocatedCents: number;
    allocationCount: number;
    method: string;
    methodSource: string;
    rawBasisTotal: number | null;
    basisTotal: number | null;
    usedFallback: boolean;
    status: string;
  }>;
  issues: Array<{
    severity: "blocker" | "warning";
    code: string;
    message: string;
    costId?: number;
    lineId?: number;
  }>;
};

const ALLOCATION_STATUS_LABELS: Record<AllocationStatus["status"], string> = {
  blocked: "Check shipment details",
  no_costs: "No shipment charges",
  needs_allocation: "Cost update needed",
  allocated_with_warnings: "Charge split needs review",
  allocated: "Charge split current",
};

const ALLOCATION_COST_STATUS_LABELS: Record<string, string> = {
  zero_amount: "Zero Amount",
  needs_allocation: "Not split yet",
  stale_allocation: "Update needed",
  stale_allocation_basis: "Update needed",
  invalid_value_basis: "Data needs review",
  invalid_allocation_basis: "Data needs review",
  missing_dimensions: "Measurements needed",
  allocation_mismatch: "Totals differ",
  allocated_with_fallback: "Even Split",
  allocated: "Split recorded",
};

function compareShipmentLinesByEntryOrder(a: any, b: any): number {
  const aCreatedAt = Date.parse(a?.createdAt ?? "");
  const bCreatedAt = Date.parse(b?.createdAt ?? "");
  const aHasCreatedAt = Number.isFinite(aCreatedAt);
  const bHasCreatedAt = Number.isFinite(bCreatedAt);

  if (aHasCreatedAt && bHasCreatedAt && aCreatedAt !== bCreatedAt) {
    return aCreatedAt - bCreatedAt;
  }
  if (aHasCreatedAt !== bHasCreatedAt) {
    return aHasCreatedAt ? -1 : 1;
  }

  return Number(a?.id ?? 0) - Number(b?.id ?? 0);
}

function allocationBasisLabel(cost: AllocationStatus["costs"][number]): string {
  if (typeof cost.basisTotal !== "number" || !Number.isFinite(cost.basisTotal)
    || ["invalid_value_basis", "invalid_allocation_basis"].includes(cost.status)) return "—";
  // This presentation value may contain subcent precision. Decimal prevents
  // the display conversion from adding binary rounding to the server basis.
  if (cost.method === "by_value") return `$${new Decimal(cost.basisTotal).div(100).toFixed(2)}`;
  return cost.basisTotal.toLocaleString(undefined, { maximumFractionDigits: 3 });
}

function allocationIssueLabel(issue: AllocationStatus["issues"][number], costs: AllocationStatus["costs"], canUpdateCosts: boolean): string {
  const cost = costs.find(item => item.costId === issue.costId);
  const name = cost?.costType.replace(/_/g, " ") ?? "shipment charge";
  if (issue.code === "stale_allocation_basis") return `The ${name} charge is saved, but its split across products uses older shipment or PO values. ${canUpdateCosts ? "Update shipment costs" : "Recalculate the charge split"} to use the current values.`;
  if (issue.code === "cost_not_allocated") return `The ${name} charge is saved and still needs to be split across the shipment's products.`;
  if (issue.code === "allocation_total_mismatch") return `The saved product shares do not add up to the ${name} charge. Recalculate them with the cost update.`;
  if (issue.code === "stale_allocation_line") return `The ${name} charge includes a product line that has changed. Recalculate its split with the cost update.`;
  return issue.message;
}

const PAYMENT_STATUS_BADGES: Record<string, { label: string; variant: "default" | "secondary" | "outline" | "destructive"; className?: string }> = {
  unlinked: { label: "—", variant: "outline" },
  unpaid: { label: "Unpaid", variant: "outline", className: "border-amber-500 text-amber-600" },
  partial: { label: "Partial", variant: "outline", className: "border-yellow-500 text-yellow-600" },
  paid: { label: "Paid", variant: "outline", className: "border-green-500 text-green-600" },
  disputed: { label: "Disputed", variant: "destructive" },
  voided: { label: "Voided", variant: "secondary" },
};

// ── Helpers ──

// Credits can make an allocation negative even if the shipment total is positive.
function formatCents(cents: number | string | null | undefined): string {
  if (cents == null) return "—";
  try {
    return formatPaymentAmount(readIntegerCents(cents, "shipment amount", true));
  } catch (error) {
    if (error instanceof MoneyInputError) return "Invalid amount";
    throw error;
  }
}

function formatMillsPerUnit(mills: number | null | undefined): string {
  if (mills === null || mills === undefined) return "—";
  return `${formatMillsOrDash(mills)}/unit`;
}

function formatMillsOrDash(mills: number | null | undefined): string {
  if (mills === null || mills === undefined) return "—";
  try {
    return formatWorkspaceMills(readIntegerMills(mills, "shipment unit cost", true), "USD");
  } catch (error) {
    if (error instanceof MoneyInputError) return "Invalid amount";
    throw error;
  }
}

function AllocationAmountCell({
  cents,
  millsPerUnit,
  strong = false,
  pending = false,
}: {
  cents: number | string | null | undefined;
  millsPerUnit?: number | null;
  strong?: boolean;
  pending?: boolean;
}) {
  if (cents === null || cents === undefined) return pending ? <span className="text-xs text-muted-foreground">Awaiting measurements</span> : <>—</>;
  return (
    <div className={`font-mono ${strong ? "font-medium" : ""}`}>
      <div>{formatCents(cents)}</div>
      <div className="text-xs font-normal text-muted-foreground">{formatMillsPerUnit(millsPerUnit)}</div>
    </div>
  );
}

function formatNumber(val: string | number | null | undefined, decimals = 2): string {
  if (val === null || val === undefined || val === "") return "—";
  return Number(val).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function formatDate(val: string | Date | null | undefined): string {
  if (!val) return "—";
  return format(new Date(val), "MMM d, yyyy");
}

// ── Component ──

export default function InboundShipmentDetail() {
  const { toast } = useToast();
  const { user, hasPermission } = useAuth();
  const delivery = useDeliverySource();
  const queryClient = useQueryClient();
  const [location, navigate] = useLocation();
  const searchStr = useProcurementSearch();
  const procurementNavigation = useProcurementNavigation();
  const shipmentId = procurementNavigation.record?.kind === "shipment" ? procurementNavigation.record.id : null;
  const navigationIdentity = procurementNavigation.record
    ? procurementRecordHref(procurementNavigation.record, parseProcurementJourney(searchStr))
    : location;
  const navigationVisit = useRef({ identity: navigationIdentity, generation: 0, mounted: true });
  if (navigationVisit.current.identity !== navigationIdentity) {
    navigationVisit.current = {
      identity: navigationIdentity,
      generation: navigationVisit.current.generation + 1,
      mounted: navigationVisit.current.mounted,
    };
  }
  useEffect(() => {
    navigationVisit.current.mounted = true;
    return () => { navigationVisit.current.mounted = false; };
  }, []);

  const captureNavigation = () => {
    const generation = navigationVisit.current.generation;
    return {
      childHref: procurementNavigation.childHref,
      isCurrent: () => navigationVisit.current.mounted && navigationVisit.current.generation === generation,
    };
  };
  type NavigationSnapshot = ReturnType<typeof captureNavigation>;
  const shipmentDetailQueryKey = [`/api/inbound-shipments/${shipmentId}`] as const;
  const shipmentAllocationStatusQueryKey = [`/api/inbound-shipments/${shipmentId}/allocation-status`] as const;

  const activeTab = procurementNavigation.tab;
  const setActiveTab = procurementNavigation.setTab;

  // Dialog states
  const [showEditDialog, setShowEditDialog] = useState(false);
  const [showCancelDialog, setShowCancelDialog] = useState(false);
  const [showMeasurementCorrection, setShowMeasurementCorrection] = useState(false);


  const [showAddCostDialog, setShowAddCostDialog] = useState(false);
  const [showEditCostDialog, setShowEditCostDialog] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelError, setCancelError] = useState<string | null>(null);
  useEffect(() => {
    setShowCancelDialog(false);
    setShowMeasurementCorrection(false);
    setCancelReason("");
    setCancelError(null);
  }, [shipmentId]);
  const [shipmentReceiptPackResolution, setShipmentReceiptPackResolution] = useState<ShipmentReceiptPackResolution | null>(null);
  const [pendingShipmentReceipt, setPendingShipmentReceipt] = useState<{ shipmentId: number; purchaseOrderId: number } | null>(null);
  const [checkingShipmentReceiptPacks, setCheckingShipmentReceiptPacks] = useState(false);
  const [creatingShipmentReceipt, setCreatingShipmentReceipt] = useState(false);
  // Multi-PO shipments: per-PO receive picker + Guided Close-Out receipt progress
  const [poPickerOpen, setPoPickerOpen] = useState(false);
  const resumeShipmentReceiptHandled = useRef<string | null>(null);

  // Edit shipment form
  const [editForm, setEditForm] = useState<any>({});

  // Add cost form
  const [newCost, setNewCost] = useState<ShipmentCostForm>({
    costType: "freight",
    description: "",
    amount: "",
    allocationMethod: "default",
    vendorName: "",
    vendorId: null as number | null,
    performedByVendorId: null,
    performedByName: "",
    costDate: "",
  });
  const purchaseTaxTypes = usePurchaseTaxTypes(newCost.costType === "tax");
  const canOverrideAllocation = hasPermission("purchasing", "approve");
  const chargeReview = useChargePreview({ shipmentId, newCost });
  const [proposedMethod, setProposedMethod] = useState<"by_value" | "by_quantity" | null>(null);
  const splitReview = useChargePreview({ shipmentId, proposedMethod });


  // Edit cost form
  const [editingCost, setEditingCost] = useState<ShipmentCostEditor | null>(null);
  const [costEditConflict, setCostEditConflict] = useState(false);
  const [reloadingCost, setReloadingCost] = useState(false);
  const [costCreateRecovery, setCostCreateRecovery] = useState<ShipmentCostCreateRecovery | null>(null);
  const [costCreateRecoveryError, setCostCreateRecoveryError] = useState<string | null>(null);
  const costRecoveryStore = useMemo(() => user?.id
    ? createShipmentCostRecoveryStore(() => window.sessionStorage, user.id) : null, [user?.id]);
  const costCommands = useMemo(() => createShipmentCostCommandClient(
    () => `shipment-cost-${crypto.randomUUID()}`, costRecoveryStore ?? undefined,
  ), [costRecoveryStore]);

  const refreshCreateRecovery = () => {
    if (!shipmentId || !costRecoveryStore) return;
    try {
      const recovery = costRecoveryStore.read(shipmentId);
      setCostCreateRecovery(recovery);
      setCostCreateRecoveryError(null);
      if (recovery) {
        setNewCost(shipmentCostFormFromCreate(recovery.body));
        setShowAddCostDialog(true);
      }
    } catch (error) {
      setCostCreateRecoveryError(error instanceof Error ? error.message : "Saved cost commands could not be read.");
    }
  };
  useEffect(() => {
    // A cost draft/version belongs to one shipment. Recovery never executes a command.
    setShowAddCostDialog(false);
    setShowEditCostDialog(false);
    setEditingCost(null);
    setCostEditConflict(false);
    setReloadingCost(false);
    setCostCreateRecovery(null);
    setCostCreateRecoveryError(null);
    setNewCost({ costType: "freight", description: "", amount: "", allocationMethod: "default", vendorName: "", vendorId: null, performedByVendorId: null, performedByName: "", costDate: "" });
    refreshCreateRecovery();
  }, [shipmentId, costRecoveryStore]);
  // Add Invoice modal (multi-step: vendor picker → invoice preview)
  const [showAddInvoiceModal, setShowAddInvoiceModal] = useState(false);

  // Quick-add vendor
  const [showNewVendorDialog, setShowNewVendorDialog] = useState(false);
  const [newVendorTarget, setNewVendorTarget] = useState<{
    role: "provider" | "performer";
  } & ({ form: "create"; costId: null } | { form: "edit"; costId: number }) | null>(null);
  const [newVendor, setNewVendor] = useState({ code: "", name: "", contactName: "", email: "", phone: "", address: "", notes: "" });
  const openNewCostVendor = (form: "create" | "edit", role: "provider" | "performer") => {
    if (createVendorMutation.isPending) {
      toast({ title: "Vendor creation in progress", description: "Wait for the current vendor to finish saving." });
      return;
    }
    if (form === "edit") {
      if (!editingCost) {
        toast({ title: "Cost is no longer open", description: "Open the cost again before adding a vendor.", variant: "destructive" });
        return;
      }
      setNewVendorTarget({ form, role, costId: editingCost.id });
    } else {
      setNewVendorTarget({ form, role, costId: null });
    }
    setShowNewVendorDialog(true);
  };

  // ── Queries ──

  const {
    data: shipment,
    isLoading,
    isFetching: shipmentRefreshing,
    error: shipmentError,
    refetch: refetchShipment,
  } = useQuery<any>({
    queryKey: shipmentDetailQueryKey,
    enabled: !!shipmentId,
  });

  const freightDefault = shipment?.allocationMethodDefault ?? shipmentDefaultAllocation(shipment?.mode);
  const { data: shipmentPoReceiveOptions, isLoading: loadingShipmentPoReceiveOptions } = useQuery<any>({
    queryKey: [`/api/inbound-shipments/${shipmentId}/po-receive-options`],
    enabled: poPickerOpen && !!shipmentId,
    staleTime: 0,
  });

  const { data: allocationStatus, isError: allocationStatusError, refetch: refetchAllocationStatus } = useQuery<AllocationStatus>({
    queryKey: shipmentAllocationStatusQueryKey,
    // Loaded whenever the shipment is open so the missing-dimensions banner + fix modal
    // (and the close-blocked auto-open) always have allocation data, regardless of tab.
    enabled: !!shipmentId,
  });

  const costReview = useShipmentCostReview(shipmentId, !!shipment && ["costing", "closed"].includes(shipment.status));
  const receivingSetup = useQuery({ queryKey: [`/api/inbound-shipments/${shipmentId}/receiving-setup`],
    enabled: !!shipmentId && ["draft", "booked"].includes(shipment?.status), staleTime: 0, retry: false,
    queryFn: async () => {
      const result = shipmentReceivingSetupSchema.parse(await financialCommandFetchJson(`/api/inbound-shipments/${shipmentId}/receiving-setup`, { credentials: "include" }));
      if (result.shipmentId !== shipmentId) throw new Error("Receiving setup belongs to a different shipment. Reload before continuing.");
      return result;
    } });
  const costsPosted = costReview.isSuccess && costReview.data.lines.length > 0
    && costReview.data.lines.every(isShipmentCostLinePosted) && allocationStatus?.blockerCount === 0;

  const { data: vendorsData = [], isPending: vendorsLoading, isError: vendorsError, refetch: refetchVendors } = useQuery({
    queryKey: ["/api/vendors"],
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/vendors");
      return shipmentCostVendorListSchema.parse(await response.json());
    },
    enabled: showAddCostDialog || !!editingCost,
  });
  const { data: invoicesData, isPending: invoicesLoading, isFetching: invoicesRefreshing, isError: invoicesError, refetch: refetchInvoices } = useQuery({
    queryKey: [`/api/inbound-shipments/${shipmentId}/invoices`],
    enabled: !!shipmentId,
    queryFn: async () => {
      const response = await apiRequest("GET", `/api/inbound-shipments/${shipmentId}/invoices`);
      return parseShipmentInvoices(await response.json(), Number(shipmentId));
    },
  });

  const lines = useMemo(
    () => (Array.isArray(shipment?.lines) ? [...shipment.lines].sort(compareShipmentLinesByEntryOrder) : []),
    [shipment?.lines],
  );
  const linkedPurchaseOrderIds = useMemo(
    () => [...new Set<number>(
      [shipment?.purchaseOrderId, ...lines.map((line: any) => line.purchaseOrderId)]
        .filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0 && id <= 2_147_483_647),
    )],
    [shipment?.purchaseOrderId, lines],
  );
  const costs = shipment?.costs ?? [];
  const shipmentBillingReadVerified = !shipmentRefreshing && !shipmentError && shipment?.id === shipmentId;
  const canReplaceShipmentInvoice = hasPermission("purchasing", "create") && hasPermission("purchasing", "edit");
  function costInvoiceStatus(cost: { billingOwnership?: unknown; derivedStatus?: string }) {
    if (!shipmentBillingReadVerified) return "Invoice ownership unavailable";
    const parsed = shipmentCostBillingOwnershipSchema.safeParse(cost.billingOwnership);
    if (!parsed.success) return "Invoice ownership unavailable";
    if (parsed.data.state === "review_required") return "Invoice ownership needs review";
    if (parsed.data.state === "voided") return "Voided invoice — replacement required";
    if (parsed.data.state === "unbilled") return "Unbilled";
    return cost.derivedStatus === "paid" ? "Settled" : "Invoiced";
  }
  function invoiceRecoveryLink(cost: { billingOwnership?: unknown; linkedInvoice?: { id: number; status?: string } | null }) {
    if (!shipmentBillingReadVerified) return null;
    const parsed = shipmentCostBillingOwnershipSchema.safeParse(cost.billingOwnership);
    if (!parsed.success) return <p className="text-xs text-amber-700 mt-1">Reload the shipment to verify invoice ownership.</p>;
    if (parsed.data.state === "review_required") return <div className="text-xs text-amber-700 mt-1"><p>{parsed.data.message}</p>{parsed.data.referencedInvoiceIds.map(id => <Link key={id} href={procurementNavigation.childHref(`/ap-invoices/${id}`)} className="text-primary underline mr-2">Review invoice #{id}</Link>)}</div>;
    if (parsed.data.state !== "voided" || !cost.linkedInvoice || !parsed.data.referencedInvoiceIds.includes(cost.linkedInvoice.id)) return null;
    return <p className="text-xs mt-1">{canReplaceShipmentInvoice
      ? <Link href={procurementNavigation.childHref(`/ap-invoices/${cost.linkedInvoice.id}`)} className="text-primary underline">Review invoice replacement</Link>
      : "A user with purchasing create and edit permissions can review replacement of this voided invoice."}</p>;
  }
  const costBillingVerified = shipmentBillingReadVerified && costs.every((cost: { billingOwnership?: unknown }) => {
    const parsed = shipmentCostBillingOwnershipSchema.safeParse(cost.billingOwnership);
    return parsed.success && parsed.data.state !== "review_required";
  });
  const paymentStatus = costBillingVerified ? shipment?.paymentStatus ?? null : null;
  const statusHistory = shipment?.statusHistory ?? [];


  const lineAllocatedTotalCents = lines.reduce(
    (sum: number, line: any) => sum + Number(line.allocatedCostCents || 0),
    0,
  );
  const allocatableCostTotalCents = allocationStatus?.effectiveCostCents ?? costs.reduce(
    (sum: number, cost: any) => sum + Number(cost.actualCents ?? cost.estimatedCents ?? 0),
    0,
  );
  const allocationChecksumDeltaCents = allocatableCostTotalCents - lineAllocatedTotalCents;

  const isEditable = !["closed", "cancelled"].includes(shipment?.status || "");
  const opState: ShipmentOperationalState | undefined = shipment?.operationalState;
  const canEditLinesDirectly = opState ? opState.capabilities.canEditLinesDirectly : isEditable;
  const useAuditedMeasurementCorrection =
    !["draft", "cancelled"].includes(shipment?.status || "") &&
    (["costing", "closed"].includes(shipment?.status || "") || !canEditLinesDirectly);
  const lineActions = useShipmentLineActions({ shipmentId, navigationIdentity, lines, editable: canEditLinesDirectly, draftAllowed: shipment?.status === "draft" });
  const isPreClosed = !["closed", "cancelled"].includes(shipment?.status || "");

  // Container utilization
  const containerCapacityCbm = Number(shipment?.containerCapacityCbm || 0);
  const totalGrossVolumeCbm = Number(shipment?.totalGrossVolumeCbm || 0);
  const utilization = containerCapacityCbm > 0 ? (totalGrossVolumeCbm / containerCapacityCbm * 100) : null;

  // ── Mutations ──

  // A shipment links to its PO only through its lines, and the PO page reads its shipment
  // list (and receipts) from SEPARATE /api/purchase-orders/:id/* queries. Global staleTime is
  // Infinity ("fetch once, cache forever"), so unless we explicitly invalidate those keys, the
  // PO's Receive picker keeps showing a stale shipment status (e.g. "draft" after we delivered).
  const invalidatePoViews = () =>
    queryClient.invalidateQueries({
      predicate: (q) =>
        typeof q.queryKey[0] === "string" && q.queryKey[0].startsWith("/api/purchase-orders/"),
    });
  const refreshActiveQuery = async (queryKey: readonly [string]) => {
    await queryClient.invalidateQueries({ queryKey });
    await queryClient.refetchQueries({ queryKey, type: "active" });
  };
  const refreshShipmentCostingViews = async () => {
    const results = await Promise.allSettled([
      refreshActiveQuery(shipmentDetailQueryKey),
      refreshActiveQuery(shipmentAllocationStatusQueryKey),
    ]);
    const failedRefreshes = results.filter((result) => result.status === "rejected");
    if (failedRefreshes.length > 0) {
      console.error("Failed to refresh shipment costing views after mutation", {
        shipmentId,
        failedRefreshes: failedRefreshes.map((result) => String((result as PromiseRejectedResult).reason)),
      });
    }
  };

  async function fetchShipmentReceiptPackResolution(params: { shipmentId: number; purchaseOrderId: number }, selections?: ShipmentReceiptUnitSelection[]) {
    return fetchShipmentReceiptResolution(params, selections);
  }

  async function createReceiptForShipment(
    params: { shipmentId: number; purchaseOrderId: number },
    navigation: NavigationSnapshot = captureNavigation(),
    receiptUnitSelections: ShipmentReceiptUnitSelection[] = [],
  ) {
    if (navigation.isCurrent()) setCreatingShipmentReceipt(true);
    try {
      const body = await delivery.start(shipmentSource(params.shipmentId, [params.purchaseOrderId], receiptUnitSelections));
      clearReceiptUnitDraft(params);
      toast({ title: "Receipt created", description: `${body.receiptNumber} created from shipment` });
      invalidatePoViews();
      if (!navigation.isCurrent()) return;
      setShipmentReceiptPackResolution(null);
      setPendingShipmentReceipt(null);
      navigate(navigation.childHref(`/receiving?open=${body.id}`));
    } catch (err: any) {
      if (!navigation.isCurrent()) return;
      const openedBlocker = await openShipmentReceiptPackBlocker(params);
      if (openedBlocker) return;
      toast({ title: "Error", description: err.message, variant: "destructive" });
    } finally {
      if (navigation.isCurrent()) setCreatingShipmentReceipt(false);
    }
  }

  async function openShipmentReceiptPackBlocker(params: { shipmentId: number; purchaseOrderId: number } | undefined | null): Promise<boolean> {
    if (!params) return false;
    const navigation = captureNavigation();
    setCheckingShipmentReceiptPacks(true);
    setPendingShipmentReceipt(params);
    try {
      const resolution = await fetchShipmentReceiptPackResolution(params);
      if (!navigation.isCurrent()) return false;
      if (requiresReceiptUnitReview(resolution)) {
        setShipmentReceiptPackResolution(resolution);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      if (navigation.isCurrent()) setCheckingShipmentReceiptPacks(false);
    }
  }

  async function checkAndCreateReceiptForShipment(
    params: { shipmentId: number; purchaseOrderId: number },
    navigation: NavigationSnapshot = captureNavigation(),
    reviewOnly = false,
  ) {
    if (!delivery.allowed) return;
    if (navigation.isCurrent()) {
      setCheckingShipmentReceiptPacks(true);
      setPendingShipmentReceipt(params);
    }
    try {
      const resolution = await fetchShipmentReceiptPackResolution(params);
      if (!navigation.isCurrent()) return;
      if (reviewOnly || requiresReceiptUnitReview(resolution)) {
        setShipmentReceiptPackResolution(resolution);
        return;
      }
      await createReceiptForShipment(params, navigation);
    } catch (err: any) {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    } finally {
      if (navigation.isCurrent()) setCheckingShipmentReceiptPacks(false);
    }
  }

  async function refreshShipmentReceiptPackResolution(selections?: ShipmentReceiptUnitSelection[]) {
    if (!pendingShipmentReceipt) return;
    const navigation = captureNavigation();
    setCheckingShipmentReceiptPacks(true);
    try {
      const resolution = await fetchShipmentReceiptPackResolution(pendingShipmentReceipt, selections);
      if (!navigation.isCurrent()) return;
      setShipmentReceiptPackResolution(resolution);
    } catch (err: any) {
      throw err;
    } finally {
      if (navigation.isCurrent()) setCheckingShipmentReceiptPacks(false);
    }
  }

  function createPendingShipmentReceipt(selections: ShipmentReceiptUnitSelection[] = []) {
    if (!pendingShipmentReceipt) return;
    createReceiptForShipment(pendingShipmentReceipt, captureNavigation(), selections);
  }

  function openReceiptVariantSetup(line?: ShipmentReceiptPackResolutionLine) {
    const context = pendingShipmentReceipt ?? (shipmentReceiptPackResolution
      ? {
          shipmentId: shipmentReceiptPackResolution.shipmentId,
          purchaseOrderId: shipmentReceiptPackResolution.purchaseOrderId,
        }
      : null);
    // Keep the purchase journey and selected tab through catalog setup.
    const returnParams = new URLSearchParams(searchStr);
    if (context) {
      returnParams.set("resumeShipmentReceipt", "1");
      returnParams.set("purchaseOrderId", String(context.purchaseOrderId));
    }
    const returnTo = `/shipments/${shipmentId ?? ""}${returnParams.size ? `?${returnParams.toString()}` : ""}`;
    const setupParams = new URLSearchParams({
      receiptSetup: "1",
      returnTo,
    });
    // Open the source product for explicit receive-variant setup; the catalog
    // URL currently cannot seed a one-piece UOM without defaulting to a case.
    if (line?.sku) setupParams.set("shipmentSku", line.sku);

    if (line?.productId) {
      navigate(`/products/${line.productId}?${setupParams.toString()}`);
      return;
    }

    navigate(`/catalog/variants?${setupParams.toString()}`);
  }

  useEffect(() => {
    if (!shipmentId) return;
    const searchParams = new URLSearchParams(searchStr);
    if (searchParams.get("resumeShipmentReceipt") !== "1") return;

    const purchaseOrderId = parsePositiveInt(searchParams.get("purchaseOrderId"));
    searchParams.delete("resumeShipmentReceipt");
    searchParams.delete("purchaseOrderId");
    const returnHref = `/shipments/${shipmentId}${searchParams.size ? `?${searchParams.toString()}` : ""}`;
    if (!purchaseOrderId) {
      toast({
        title: "Cannot resume receipt",
        description: "The return link is missing the PO context.",
        variant: "destructive",
      });
      navigate(returnHref, { replace: true });
      return;
    }

    const resumeKey = `${shipmentId}:${purchaseOrderId}`;
    if (resumeShipmentReceiptHandled.current === resumeKey) return;
    resumeShipmentReceiptHandled.current = resumeKey;
    navigate(returnHref, { replace: true });
    void checkAndCreateReceiptForShipment({ shipmentId, purchaseOrderId }, captureNavigation(), true);
  }, [shipmentId, searchStr]);

  function createTransitionMutation(endpoint: string) {
    return useMutation({
      onMutate: () => captureNavigation(),
      mutationFn: async (body: any = {}) => {
        if (endpoint === "book" || endpoint === "in-transit" || endpoint === "close") return financialCommandFetchJson(`/api/inbound-shipments/${shipmentId}/${endpoint}`,
          { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const res = await apiRequest("POST", `/api/inbound-shipments/${shipmentId}/${endpoint}`, body || undefined);
        return res.json();
      },
      onSuccess: (result: { costApplication?: LandedCostPushResult | { status: "retry_required"; code: string } }, _body, context) => {
        queryClient.invalidateQueries({ queryKey: [`/api/inbound-shipments/${shipmentId}`] });
        queryClient.invalidateQueries({ queryKey: [`/api/inbound-shipments/${shipmentId}/po-receive-options`] });
        queryClient.invalidateQueries({ queryKey: ["/api/inbound-shipments"] });
        invalidatePoViews();
        if (!context?.isCurrent()) return;
        const costResult = result.costApplication;
        if (costResult) {
          void queryClient.invalidateQueries({ queryKey: [`/api/inbound-shipments/${shipmentId}/cost-review`] });
          if (costResult.status !== "applied") {
            setActiveTab("allocation");
            toast({ title: "Shipment closed; inventory costs need attention",
              description: costResult.status === "retry_required"
                ? "Use Update shipment costs in Cost review to retry the update."
                : "See the saved reasons in Cost review.",
              variant: "destructive" });
            return;
          }
        }
        toast({ title: "Success", description: `Shipment ${endpoint.replace(/-/g, " ")} completed` });
      },
      onError: (err: Error, _body, context) => {
        if (!context?.isCurrent()) return;
        if (endpoint === "book" || endpoint === "in-transit") void receivingSetup.refetch();
        if (endpoint === "close" && err instanceof FinancialCommandRequestError && err.code === "MISSING_ALLOCATION_DIMENSIONS") {
          setActiveTab("allocation"); setShowMeasurementCorrection(true);
          return;
        }
        toast({ title: "Error", description: err.message, variant: "destructive" });
      },
    });
  }

  const bookMutation = createTransitionMutation("book");
  const inTransitMutation = createTransitionMutation("in-transit");
  const atPortMutation = createTransitionMutation("at-port");
  const customsClearanceMutation = createTransitionMutation("customs-clearance");
  const deliveredMutation = createTransitionMutation("delivered");
  const startCostingMutation = createTransitionMutation("start-costing");
  const closeMutation = createTransitionMutation("close");

  const reopenCostingMutation = useMutation({
    onMutate: () => captureNavigation(),
    mutationFn: async (opts?: { openAddCost?: boolean }) => {
      const res = await apiRequest("POST", `/api/inbound-shipments/${shipmentId}/reopen-costing`, {});
      const data = await res.json();
      return { data, openAddCost: Boolean(opts?.openAddCost) };
    },
    onSuccess: async ({ openAddCost }, _vars, context) => {
      await refreshShipmentCostingViews();
      queryClient.invalidateQueries({ queryKey: ["/api/inbound-shipments"] });
      invalidatePoViews();
      if (!context?.isCurrent()) return;
      if (openAddCost) {
        setActiveTab("costs");
        setShowAddCostDialog(true);
        toast({
          title: "Shipment reopened for late bill",
          description: "Add the late freight or duty charge, then click Close Shipment to update inventory COGS.",
        });
      } else {
        toast({
          title: "Costing reopened",
          description: "Shipment is back in Costing status. Add or edit charges, then close to push landed costs.",
        });
      }
    },
    onError: (err: Error, _vars, context) => {
      if (!context?.isCurrent()) return;
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const fastForwardDeliveredMutation = useMutation({
    onMutate: () => captureNavigation(),
    mutationFn: async (currentStatus: string) => {
      const steps = computeShipmentDeliverySteps(currentStatus);
      for (const endpoint of steps) {
        if (endpoint === "book" || endpoint === "in-transit") {
          await financialCommandFetchJson(`/api/inbound-shipments/${shipmentId}/${endpoint}`, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          });
        } else {
          await apiRequest("POST", `/api/inbound-shipments/${shipmentId}/${endpoint}`, {});
        }
      }
    },
    onSuccess: (_res, _status, context) => {
      queryClient.invalidateQueries({ queryKey: [`/api/inbound-shipments/${shipmentId}`] });
      queryClient.invalidateQueries({ queryKey: [`/api/inbound-shipments/${shipmentId}/po-receive-options`] });
      queryClient.invalidateQueries({ queryKey: ["/api/inbound-shipments"] });
      invalidatePoViews();
      if (!context?.isCurrent()) return;
      toast({ title: "Delivered at dock", description: "Shipment advanced to Delivered and ready for receiving." });
    },
    onError: (err: Error, _status, context) => {
      queryClient.invalidateQueries({ queryKey: [`/api/inbound-shipments/${shipmentId}`] });
      invalidatePoViews();
      if (!context?.isCurrent()) return;
      void receivingSetup.refetch();
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const cancelMutation = useMutation({
    retry: false,
    onMutate: () => { setCancelError(null); return captureNavigation(); },
    mutationFn: async (reason: string) => {
      const originatingShipmentId = shipmentId;
      const result = await financialCommandFetchJson<unknown>(`/api/inbound-shipments/${originatingShipmentId}/cancel`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason }),
      });
      if (!result || typeof result !== "object" || !("id" in result) || result.id !== originatingShipmentId
        || !("status" in result) || result.status !== "cancelled") {
        throw new Error("Shipment cancellation response could not be verified.");
      }
      return { shipmentId: originatingShipmentId };
    },
    onSuccess: (result, _reason, context) => {
      queryClient.invalidateQueries({ queryKey: [`/api/inbound-shipments/${result.shipmentId}`] });
      queryClient.invalidateQueries({ queryKey: ["/api/inbound-shipments"] });
      invalidatePoViews();
      if (!context?.isCurrent()) return;
      setShowCancelDialog(false);
      setCancelReason("");
      setCancelError(null);
      toast({ title: "Cancelled", description: "Shipment cancelled" });
    },
    onError: (error: unknown, _reason, context) => {
      if (!context?.isCurrent()) return;
      const fallback = "We could not confirm shipment cancellation. Reload the shipment before trying again.";
      // Cancellation has no durable intent key. Never display a transport
      // helper's promise of replay; preserve the reason and require a readback.
      if (error instanceof FinancialCommandRequestError) {
        if (["SHIPMENT_CANCELLATION_HISTORY_PROTECTED", "SHIPMENT_CANCELLATION_INPUT_INVALID", "SHIPMENT_CANCELLATION_UNAVAILABLE"].includes(error.code ?? "")) {
          setCancelError(error.message);
        } else if (error.status === 401) setCancelError("Your session expired. Sign in again before cancelling the shipment.");
        else if (error.status === 403) setCancelError("Purchasing edit permission is required to cancel this shipment.");
        else setCancelError(fallback);
      } else setCancelError(fallback);
    },
  });

  const updateShipmentMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("PATCH", `/api/inbound-shipments/${shipmentId}`, data);
      return res.json();
    },
    onSuccess: async () => {
      await refreshShipmentCostingViews();
      queryClient.invalidateQueries({ queryKey: ["/api/inbound-shipments"] });
      invalidatePoViews();
      setShowEditDialog(false);
      toast({ title: "Updated", description: "Shipment details updated" });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  // Cost commands retain the submitted version and key until the outcome is known.
  const refreshCostCommandViews = async (originatingShipmentId: number): Promise<boolean> => {
    try {
      await queryClient.invalidateQueries({
        predicate: (query) => {
          const key = query.queryKey[0];
          return typeof key === "string" && (
            key === "/api/inbound-shipments"
            || key === `/api/inbound-shipments/${originatingShipmentId}`
            || key.startsWith(`/api/inbound-shipments/${originatingShipmentId}/`)
            || key.startsWith("/api/purchase-orders/")
          );
        },
      }, { throwOnError: true });
      return true;
    } catch (error) {
      console.error("Shipment cost command views could not be refreshed", { shipmentId: originatingShipmentId, error });
      return false;
    }
  };
  const openCostEditor = (cost: unknown) => {
    try {
      setEditingCost(shipmentCostEditorFromRecord(cost, shipmentId ?? undefined));
      setCostEditConflict(false);
      setShowEditCostDialog(true);
    } catch (error) {
      toast({ title: "Cannot edit cost", description: error instanceof Error ? error.message : "Refresh cost details and try again.", variant: "destructive" });
    }
  };
  const reloadCostEditor = async () => {
    if (!shipmentId || !editingCost) return;
    const origin = captureNavigation();
    const costId = editingCost.id;
    setReloadingCost(true);
    try {
      const response = await apiRequest("GET", `/api/inbound-shipments/${shipmentId}/costs`);
      const records: unknown = await response.json();
      if (!Array.isArray(records)) throw new Error("The latest cost details could not be verified.");
      const cost = records.find((record: unknown) => typeof record === "object" && record !== null && "id" in record && record.id === costId);
      const editor = shipmentCostEditorFromRecord(cost, shipmentId ?? undefined);
      if (origin.isCurrent()) {
        setEditingCost(editor);
        setCostEditConflict(false);
      }
    } catch (error) {
      if (origin.isCurrent()) toast({ title: "Cannot reload cost", description: error instanceof Error ? error.message : "Refresh the shipment and try again.", variant: "destructive" });
    } finally {
      if (origin.isCurrent()) setReloadingCost(false);
    }
  };
  const costCommandError = async (error: Error, originatingShipmentId: number, context: NavigationSnapshot | undefined, editing = false) => {
    const conflict = shipmentCostNeedsRefresh(error);
    if (conflict && context?.isCurrent() && editing) setCostEditConflict(true);
    if (context?.isCurrent()) {
      toast({
        title: conflict ? "Cost changed — review latest details" : "Cost command failed",
        description: conflict
          ? editing ? "Your draft is preserved. Load the latest cost before saving again." : `${error.message} The shipment is being refreshed.`
          : error.message,
        variant: "destructive",
      });
    }
    if (conflict) await refreshCostCommandViews(originatingShipmentId);
  };
  const addCostMutation = useMutation({
    mutationFn: async ({ originatingShipmentId, form, recoveryBody }: { originatingShipmentId: number; form: ShipmentCostForm; recoveryBody?: ReturnType<typeof createShipmentCostPayload> }) => {
      if (!costRecoveryStore) throw new Error("Sign in before creating a shipment cost.");
      await costCommands.execute({ method: "POST", shipmentId: originatingShipmentId, body: recoveryBody ?? {
        ...createShipmentCostPayload(form), ...(chargeReview.result ? { allocationVersion: chargeReview.result.version } : {}),
      } });
      chargeReview.clear();
    },
    onMutate: () => captureNavigation(),
    onSuccess: async (_data, variables, context) => {
      const refreshed = await refreshCostCommandViews(variables.originatingShipmentId);
      if (!context?.isCurrent()) return;
      setShowAddCostDialog(false);
      setCostCreateRecovery(null);
      setNewCost({ costType: "freight", description: "", amount: "", allocationMethod: "default", vendorName: "", vendorId: null, performedByVendorId: null, performedByName: "", costDate: "" });
      toast({ title: "Cost added", description: refreshed ? undefined : "The cost was saved, but the view could not refresh. Refresh the shipment to see current details." });
    },
    onError: (error: Error, variables, context) => {
      if (context?.isCurrent()) refreshCreateRecovery();
      return costCommandError(error, variables.originatingShipmentId, context);
    },
  });
  const updateCostMutation = useMutation({
    mutationFn: async ({ originatingShipmentId, editor }: { originatingShipmentId: number; editor: ShipmentCostEditor }) => {
      if (editor.inboundShipmentId !== originatingShipmentId) throw new Error("This edit belongs to a different shipment. Reopen its cost details.");
      await costCommands.execute({ method: "PATCH", shipmentId: originatingShipmentId, costId: editor.id, body: updateShipmentCostPayload(editor) });
    },
    onMutate: () => captureNavigation(),
    onSuccess: async (_data, variables, context) => {
      const refreshed = await refreshCostCommandViews(variables.originatingShipmentId);
      if (!context?.isCurrent()) return;
      setShowEditCostDialog(false);
      setEditingCost(null);
      setCostEditConflict(false);
      toast({ title: "Cost updated", description: refreshed ? undefined : "The cost was saved, but the view could not refresh. Refresh the shipment to see current details." });
    },
    onError: (error: Error, variables, context) => costCommandError(error, variables.originatingShipmentId, context, true),
  });
  const deleteCostMutation = useMutation({
    mutationFn: async ({ originatingShipmentId, cost }: { originatingShipmentId: number; cost: { id: number } }) => {
      await costCommands.execute({ method: "DELETE", shipmentId: originatingShipmentId, costId: cost.id, body: deleteShipmentCostPayload(cost, originatingShipmentId) });
    },
    onMutate: () => captureNavigation(),
    onSuccess: async (_data, variables, context) => {
      const refreshed = await refreshCostCommandViews(variables.originatingShipmentId);
      if (context?.isCurrent()) toast({ title: "Cost removed", description: refreshed ? undefined : "The cost was removed, but the view could not refresh. Refresh the shipment to see current details." });
    },
    onError: (error: Error, variables, context) => costCommandError(error, variables.originatingShipmentId, context),
  });
  const costCommandPending = addCostMutation.isPending || updateCostMutation.isPending || deleteCostMutation.isPending;
  useEffect(() => {
    if (!costCreateRecovery && !addCostMutation.isPending) return;
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving);
  }, [costCreateRecovery, addCostMutation.isPending]);


  const createVendorMutation = useMutation({
    mutationFn: async ({ data, target }: { data: typeof newVendor; target: typeof newVendorTarget }) => {
      if (!target) throw new Error("Select the cost field before adding a vendor.");
      const res = await apiRequest("POST", "/api/vendors", data);
      return shipmentCostVendorListSchema.element.parse(await res.json());
    },
    onMutate: () => captureNavigation(),
    onSuccess: (vendor: ShipmentCostVendorOption, variables, context) => {
      queryClient.invalidateQueries({ queryKey: ["/api/vendors"] });
      if (!context?.isCurrent()) return;
      setShowNewVendorDialog(false);
      setNewVendor({ code: "", name: "", contactName: "", email: "", phone: "", address: "", notes: "" });
      const selection = variables.target?.role === "performer"
        ? { performedByVendorId: vendor.id, performedByName: vendor.name }
        : { vendorId: vendor.id, vendorName: vendor.name };
      if (variables.target?.form === "create") {
        if (showAddCostDialog) setNewCost((prev) => ({ ...prev, ...selection }));
      } else if (variables.target?.form === "edit") {
        const targetCostId = variables.target.costId;
        setEditingCost((prev) => prev?.id === targetCostId ? { ...prev, ...selection } : prev);
      }
      setNewVendorTarget(null);
      toast({ title: "Vendor created", description: vendor.name });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  // Allocation mutations
  const runAllocationMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/inbound-shipments/${shipmentId}/allocate`);
      return res.json();
    },
    onSuccess: async () => {
      await refreshShipmentCostingViews();
      await invalidatePoViews();
      toast({ title: "Charge split recalculated", description: "The shipment charges have been split across its products." });
    },
    onError: (err: Error) => {
      toast({ title: "Could not recalculate the charge split", description: shipmentCostWorkflowError(err), variant: "destructive" });
    },
  });

  const [splitIntents] = useState(() => createFinancialCommandIntentStore(() => crypto.randomUUID()));
  const switchAllocationMethodMutation = useMutation({
    mutationFn: async (method: "by_value" | "by_quantity") => {
      if (!splitReview.result || splitReview.result.pending) throw new Error("Review the charge split first.");
      const body = { method, expectedVersion: splitReview.result.version };
      const key = splitIntents.acquire({ shipmentId, body });
      try {
        const result = await financialCommandFetchJson<{ costSync: { synced: boolean; lotsUpdated: number } }>(
          `/api/inbound-shipments/${shipmentId}/switch-allocation-method`, {
            method: "POST", credentials: "include", body: JSON.stringify(body),
            headers: { "Content-Type": "application/json", "Idempotency-Key": key },
          });
        splitIntents.complete(key);
        return result;
      } catch (error) {
        splitIntents.fail(key, error);
        throw error;
      }
    },
    onSuccess: async (data, method) => {
      splitReview.clear();
      setProposedMethod(null);
      await refreshShipmentCostingViews();
      void queryClient.invalidateQueries({ queryKey: [`/api/inbound-shipments/${shipmentId}/cost-review`] });
      void queryClient.invalidateQueries({ queryKey: ["/api/inbound-shipments"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/cogs/unit-margins"] });
      await invalidatePoViews();
      const label = ALLOCATION_METHOD_LABELS[method] || method;
      toast({
        title: `Allocation switched to ${label}`,
        description: data?.costSync?.synced
          ? `Freight allocated and applied across ${data.costSync.lotsUpdated} FIFO lot(s).`
          : "Shipment charge split updated.",
      });
    },
    onError: (err: Error) => {
      if (!financialCommandNeedsRecovery(err)) splitReview.clear();
      toast({ title: "Could not switch allocation basis", description: err.message, variant: "destructive" });
    },
  });

  const applyProvisionalMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/inbound-shipments/${shipmentId}/apply-provisional-costs`, { confirmedApply: true });
      return res.json();
    },
    onSuccess: async (data) => {
      await refreshShipmentCostingViews();
      void queryClient.invalidateQueries({ queryKey: [`/api/inbound-shipments/${shipmentId}/cost-review`] });
      void queryClient.invalidateQueries({ queryKey: [`/api/inbound-shipments/${shipmentId}/po-receive-options`] });
      void queryClient.invalidateQueries({ queryKey: ["/api/inbound-shipments"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/cogs/unit-margins"] });
      await invalidatePoViews();
      toast({
        title: data?.synced ? "Provisional landed cost applied" : "Costing status updated",
        description: data?.synced
          ? `Allocated freight & duty applied across ${data.lotsUpdated} FIFO lot(s).`
          : data?.hasClosedReceipts === false
            ? "Receive items at the dock first so FIFO lots exist to carry provisional freight."
            : "Review freight charges or split basis in Cost review.",
      });
    },
    onError: (err: Error) => {
      toast({ title: "Could not apply provisional freight", description: err.message, variant: "destructive" });
    },
  });

  const completeCostingMutation = useMutation({
    onMutate: () => captureNavigation(),
    mutationFn: async () => {
      return financialCommandFetchJson<{
        status: string;
        costApplication?: LandedCostPushResult;
        finalizedLotFlagsCleared?: number;
      }>(`/api/inbound-shipments/${shipmentId}/complete-costing`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
    },
    onSuccess: async (result, _vars, context) => {
      await refreshShipmentCostingViews();
      void queryClient.invalidateQueries({ queryKey: [`/api/inbound-shipments/${shipmentId}/cost-review`] });
      void queryClient.invalidateQueries({ queryKey: [`/api/inbound-shipments/${shipmentId}/po-receive-options`] });
      void queryClient.invalidateQueries({ queryKey: ["/api/inbound-shipments"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/procurement/landed-cost-health"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/cogs/unit-margins"] });
      await invalidatePoViews();
      if (!context?.isCurrent()) return;
      if (result.costApplication && result.costApplication.status !== "applied") {
        setActiveTab("allocation");
        toast({
          title: "Shipment closed; review lot cost details",
          description: "See Cost review for remaining reconciliation items.",
          variant: "destructive",
        });
        return;
      }
      toast({
        title: "Shipment closed",
        description: "Review final costs on each purchase order to approve the inventory value.",
      });
    },
    onError: (err: Error, _vars, context) => {
      if (!context?.isCurrent()) return;
      if (err instanceof FinancialCommandRequestError && err.code === "MISSING_ALLOCATION_DIMENSIONS") {
        setActiveTab("allocation");
        if (useAuditedMeasurementCorrection) {
          setShowMeasurementCorrection(true);
          return;
        }
        toast({
          title: "Missing carton dimensions",
          description: "Enter carton dimensions or click 'Split by Product Value' to unblock freight allocation.",
          variant: "destructive",
        });
        return;
      }
      toast({ title: "Could not complete costing", description: err.message, variant: "destructive" });
    },
  });

  async function triggerShipmentReceiptCreation() {
    if (!shipment) return;
    const positiveLines = lines.filter((sl: any) => Number(sl.qtyShipped) > 0);
    const unlinkedLineCount = positiveLines.filter((sl: any) => !sl.purchaseOrderId || !sl.purchaseOrderLineId).length;
    if (positiveLines.length === 0) {
      toast({ title: "No receivable lines", description: "Shipment has no positive-quantity lines to receive.", variant: "destructive" });
      return;
    }
    if (unlinkedLineCount > 0) {
      toast({ title: "PO links required", description: `${unlinkedLineCount} positive shipment line(s) are missing PO links. Link every line before creating a receipt from the shipment page.`, variant: "destructive" });
      return;
    }
    const poIds = [...new Set(positiveLines.map((sl: any) => Number(sl.purchaseOrderId)).filter((id: number) => Number.isInteger(id) && id > 0))];
    if (poIds.length === 0) {
      toast({ title: "No PO linked", description: "Link shipment lines to a PO first.", variant: "destructive" });
      return;
    }
    if (poIds.length > 1) {
      setPoPickerOpen(true);
      return;
    }
    await checkAndCreateReceiptForShipment({ shipmentId: shipment.id, purchaseOrderId: poIds[0] });
  }

  // ── Loading / Not Found ──

  if (isLoading) {
    return (
      <div className="p-2 md:p-6 space-y-4">
        <ProcurementContext navigation={procurementNavigation} />
        <Button variant="ghost" size="sm" asChild>
          <Link href={procurementNavigation.backHref("/shipments")}>
            {procurementNavigation.backLabel ?? "Back to shipments"}
          </Link>
        </Button>
        <div className="flex items-center justify-center min-h-[50vh]" role="status" aria-label="Loading shipment">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
        </div>
      </div>
    );
  }

  if (shipmentError && !shipment) {
    const message = shipmentError instanceof Error
      ? shipmentError.message
      : "The shipment request failed.";
    const notFound = message.startsWith("404:");
    return (
      <div className="p-6 min-h-[50vh] flex items-center justify-center">
        <div className="max-w-lg text-center space-y-3">
          <ProcurementContext navigation={procurementNavigation} />
          <AlertTriangle className="h-8 w-8 mx-auto text-destructive" />
          <p className="font-medium">
            {notFound ? "Shipment not found." : "Unable to load shipment."}
          </p>
          {!notFound && <p className="text-sm text-muted-foreground break-words">{message}</p>}
          <div className="flex justify-center gap-2">
            {!notFound && (
              <Button variant="outline" onClick={() => void refetchShipment()}>
                <RefreshCw className="h-4 w-4 mr-2" />
                Retry
              </Button>
            )}
            <Button variant="link" asChild>
              <Link href={procurementNavigation.backHref("/shipments")}>
                {procurementNavigation.backLabel ?? "Back to shipments"}
              </Link>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (!shipment) {
    return (
      <div className="p-6 text-center">
        <p className="text-muted-foreground">Shipment not found.</p>
        <ProcurementContext navigation={procurementNavigation} />
        <Button variant="link" asChild>
          <Link href={procurementNavigation.backHref("/shipments")}>
            {procurementNavigation.backLabel ?? "Back to shipments"}
          </Link>
        </Button>
      </div>
    );
  }

  // ── Render ──

  return (
    <div className="p-2 md:p-6 space-y-4 md:space-y-6">
      <ProcurementContext navigation={procurementNavigation} />
      {/* ═══════ Header ═══════ */}
      <div className="flex flex-col sm:flex-row items-start gap-4">
        <Button variant="ghost" size="sm" asChild className="min-h-[44px]">
          <Link href={procurementNavigation.backHref("/shipments")}>
            <ArrowLeft className="h-4 w-4 mr-2" />
            {procurementNavigation.backLabel ?? "Back to shipments"}
          </Link>
        </Button>
        <div className="flex-1">
          <div className="flex items-center gap-2.5 flex-wrap">
            <h1 className="text-xl md:text-2xl font-bold font-mono">{shipment.shipmentNumber}</h1>
            <Badge
              variant={STATUS_BADGES[shipment.status]?.variant || "secondary"}
              className={`text-sm ${STATUS_BADGES[shipment.status]?.color || ""}`}
            >
              {STATUS_BADGES[shipment.status]?.label || shipment.status}
            </Badge>
            {shipment.mode && MODE_BADGES[shipment.mode] && (
              <Badge variant="outline" className="text-sm gap-1">
                {MODE_BADGES[shipment.mode].icon}
                {MODE_BADGES[shipment.mode].label}
              </Badge>
            )}
            {opState && shipment.status !== "draft" && shipment.status !== "cancelled" && (() => {
              const rcv = opState.receiving;
              if (rcv.state === "received") {
                const label = rcv.receipts.length === 1
                  ? `Received ✓ · ${rcv.receipts[0].receiptNumber} (100%)`
                  : `Received ✓ · ${rcv.receipts.length} Receipts (100%)`;
                return (
                  <button
                    type="button"
                    onClick={() => setActiveTab("receipts")}
                    className="inline-flex items-center rounded-full border border-emerald-300 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-800 hover:bg-emerald-100 transition-colors dark:border-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-200"
                    data-testid="pill-shipment-receiving-state"
                  >
                    {label}
                  </button>
                );
              }
              if (rcv.state === "in_progress") {
                return (
                  <button
                    type="button"
                    onClick={() => setActiveTab("receipts")}
                    className="inline-flex items-center rounded-full border border-blue-300 bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-800 hover:bg-blue-100 transition-colors dark:border-blue-700 dark:bg-blue-950/50 dark:text-blue-200"
                    data-testid="pill-shipment-receiving-state"
                  >
                    {`Open on Dock · ${rcv.activeReceiptNumber ?? "In Progress"}`}
                  </button>
                );
              }
              if (rcv.state === "partially_received") {
                return (
                  <button
                    type="button"
                    onClick={() => setActiveTab("receipts")}
                    className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-900 hover:bg-amber-100 transition-colors"
                    data-testid="pill-shipment-receiving-state"
                  >
                    {`Partial Receipt (${rcv.receivedBaseUnits.toLocaleString()} / ${rcv.expectedBaseUnits.toLocaleString()})`}
                  </button>
                );
              }
              return (
                <span
                  className="inline-flex items-center rounded-full border border-slate-300 bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                  data-testid="pill-shipment-receiving-state"
                >
                  {`Not Received (0 / ${rcv.expectedBaseUnits.toLocaleString()})`}
                </span>
              );
            })()}
            {opState && shipment.status !== "draft" && shipment.status !== "cancelled" && (() => {
              const c = opState.costing;
              if (c.state === "finalized_closed") {
                return (
                  <span className="inline-flex items-center rounded-full border border-emerald-600 bg-emerald-600 px-2.5 py-0.5 text-xs font-medium text-white">
                    Shipment closed
                  </span>
                );
              }
              if (c.state === "provisional_live") {
                return (
                  <span className="inline-flex items-center rounded-full border border-sky-300 bg-sky-50 px-2.5 py-0.5 text-xs font-medium text-sky-900 dark:border-sky-700 dark:bg-sky-950/50 dark:text-sky-200">
                    Provisional freight
                  </span>
                );
              }
              if (c.state === "blocked") {
                return (
                  <span className="inline-flex items-center rounded-full border border-red-300 bg-red-50 px-2.5 py-0.5 text-xs font-medium text-red-800">
                    Cost Split Needs Review
                  </span>
                );
              }
              if (c.state === "no_charges") {
                return (
                  <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-900">
                    $0.00 Freight Entered
                  </span>
                );
              }
              return null;
            })()}
          </div>

          {(shipment.purchaseOrders !== undefined || linkedPurchaseOrderIds.length > 0) && (
            <div className="flex items-center gap-2 mt-1 text-sm flex-wrap" data-testid="shipment-purchase-links">
              <span className="text-muted-foreground">Purchase orders:</span>
              <ShipmentPurchaseOrderLinks
                purchaseOrders={shipment.purchaseOrders}
                legacyPurchaseOrderIds={linkedPurchaseOrderIds}
                hrefFor={(id, poNumber) => procurementNavigation.childHref(`/purchase-orders/${id}?tab=shipments&poScope=${id}&document=${encodeURIComponent(poNumber)}`, { currentLabel: shipment.shipmentNumber })}
              />
              {user?.id && hasPermission("purchasing", "approve") && ["costing", "closed", "delivered"].includes(shipment.status)
                && linkedPurchaseOrderIds.map(orderId => <ValuationApproval key={`${user.id}:${orderId}`}
                  orderId={orderId} userId={user.id} label={linkedPurchaseOrderIds.length > 1 ? `Review PO #${orderId} costs` : "Review final costs"} />)}
            </div>
          )}

          {/* Shipper / Carrier / Container / BOL */}
          <div className="flex items-center gap-4 mt-1 text-sm text-muted-foreground flex-wrap">
            {shipment.shipperName && <span>Shipper: {shipment.shipperName}</span>}
            {shipment.forwarderName && <span>Fwd: {shipment.forwarderName}</span>}
            {shipment.carrierName && <span>{shipment.carrierName}</span>}
            {shipment.containerNumber && (
              <span className="flex items-center gap-1">
                <Package className="h-3 w-3" />
                {shipment.containerNumber}
                {shipment.containerSize && ` (${shipment.containerSize})`}
              </span>
            )}
            {shipment.bolNumber && (
              <span className="flex items-center gap-1">
                <FileText className="h-3 w-3" />
                BOL: {shipment.bolNumber}
              </span>
            )}
          </div>

          {/* Utilization bar */}
          {utilization !== null && (
            <div className="flex items-center gap-2 mt-1 text-sm">
              <span className="text-muted-foreground">Utilization:</span>
              <div className="w-32 h-2 bg-muted rounded-full overflow-hidden">
                <div
                  className={`h-full rounded-full ${utilization > 95 ? "bg-red-500" : utilization > 80 ? "bg-amber-500" : "bg-green-500"}`}
                  style={{ width: `${Math.min(utilization, 100)}%` }}
                />
              </div>
              <span className="font-mono">{utilization.toFixed(1)}%</span>
              <span className="text-muted-foreground text-xs">
                ({formatNumber(shipment.totalGrossVolumeCbm, 2)} / {formatNumber(shipment.containerCapacityCbm, 2)} CBM)
              </span>
            </div>
          )}

          {/* Origin → Destination */}
          {(shipment.originPort || shipment.destinationPort) && (
            <div className="flex items-center gap-2 mt-1 text-sm">
              <MapPin className="h-3 w-3 text-muted-foreground" />
              <span>
                {shipment.originPort || shipment.originCountry || "Origin"}
                {" → "}
                {shipment.destinationPort || shipment.destinationCountry || "Destination"}
              </span>
            </div>
          )}

          {/* Key dates */}
          <div className="flex items-center gap-4 mt-1 text-xs text-muted-foreground flex-wrap">
            {shipment.etd && <span>ETD: {formatDate(shipment.etd)}</span>}
            {shipment.eta && <span>ETA: {formatDate(shipment.eta)}</span>}
            {shipment.shipDate && <span>Ship: {formatDate(shipment.shipDate)}</span>}
            {shipment.deliveredDate && <span>Delivered: {formatDate(shipment.deliveredDate)}</span>}
          </div>
        </div>

        {/* Action buttons — strictly gated by server operationalState.capabilities */}
        <div className="flex flex-col items-stretch sm:items-end gap-2 w-full sm:w-auto">
          <div className="flex gap-2 flex-wrap justify-end">
            {shipment.status === "draft" && (
              <Button onClick={() => bookMutation.mutate({})} disabled={bookMutation.isPending || receivingSetup.isFetching || !receivingSetup.data?.ready || receivingSetup.isError} className="flex-1 sm:flex-none min-h-[40px]">
                <CheckCircle className="h-4 w-4 mr-2" />
                Confirm
              </Button>
            )}

            {shipment.status === "booked" && (
              <Button onClick={() => inTransitMutation.mutate({})} disabled={inTransitMutation.isPending || receivingSetup.isFetching || !receivingSetup.data?.ready || receivingSetup.isError} className="flex-1 sm:flex-none min-h-[40px]">
                <Ship className="h-4 w-4 mr-2" />
                Mark In Transit
              </Button>
            )}

            {shipment.status === "in_transit" && (
              <>
                <Button onClick={() => atPortMutation.mutate({})} disabled={atPortMutation.isPending} className="flex-1 sm:flex-none min-h-[40px]">
                  <Anchor className="h-4 w-4 mr-2" />
                  At Port
                </Button>
                <Button variant="outline" onClick={() => deliveredMutation.mutate({})} disabled={deliveredMutation.isPending} className="flex-1 sm:flex-none min-h-[40px]">
                  <CheckCircle className="h-4 w-4 mr-2" />
                  Delivered
                </Button>
              </>
            )}

            {shipment.status === "at_port" && (!opState || opState.capabilities.canAdvanceTransit) && (
              <Button onClick={() => customsClearanceMutation.mutate({})} disabled={customsClearanceMutation.isPending} className="flex-1 sm:flex-none min-h-[40px]">
                <FileText className="h-4 w-4 mr-2" />
                Customs Clearance
              </Button>
            )}

            {shipment.status === "customs_clearance" && (!opState || opState.capabilities.canAdvanceTransit) && (
              <Button onClick={() => deliveredMutation.mutate({})} disabled={deliveredMutation.isPending} className="flex-1 sm:flex-none min-h-[40px]">
                <CheckCircle className="h-4 w-4 mr-2" />
                Delivered
              </Button>
            )}

            {hasPermission("purchasing", "edit") &&
              ["draft", "booked", "at_port"].includes(shipment.status) &&
              (!opState || opState.capabilities.canAdvanceTransit) && (
                <Button
                  variant="outline"
                  onClick={() => fastForwardDeliveredMutation.mutate(shipment.status)}
                  disabled={
                    fastForwardDeliveredMutation.isPending ||
                    (["draft", "booked"].includes(shipment.status) &&
                      (receivingSetup.isFetching || !receivingSetup.data?.ready || receivingSetup.isError))
                  }
                  className="flex-1 sm:flex-none min-h-[40px]"
                >
                  <CheckCircle className="h-4 w-4 mr-2" />
                  {fastForwardDeliveredMutation.isPending ? "Advancing..." : "Fast-Forward to Delivered"}
                </Button>
              )}

            {/* Active Open Receipt at Dock -> Continue Receiving (never duplicate) */}
            {opState?.capabilities.canOpenActiveReceipt && opState.receiving.activeReceiptId && (
              <Button
                onClick={() => navigate(procurementNavigation.childHref(`/receiving?open=${opState.receiving.activeReceiptId}`))}
                className="flex-1 sm:flex-none min-h-[40px]"
              >
                <Truck className="h-4 w-4 mr-2" />
                {`Continue Receipt ${opState.receiving.activeReceiptNumber ?? `#${opState.receiving.activeReceiptId}`} →`}
              </Button>
            )}

            {/* Create Receipt — ONLY rendered when server capabilities allow creating a receipt */}
            {["delivered", "costing", "closed"].includes(shipment.status) &&
              lines.length > 0 &&
              (opState ? opState.capabilities.canCreateReceipt : true) && (
                <Button
                  variant="outline"
                  onClick={() => void triggerShipmentReceiptCreation()}
                  disabled={!delivery.allowed || checkingShipmentReceiptPacks || creatingShipmentReceipt}
                  className="flex-1 sm:flex-none min-h-[40px]"
                >
                  <Truck className="h-4 w-4 mr-2" />
                  {checkingShipmentReceiptPacks ? "Checking..." : creatingShipmentReceipt ? "Creating..." : "Create Receipt"}
                </Button>
              )}

            {shipment.status === "delivered" && (
              <Button onClick={() => startCostingMutation.mutate({})} disabled={startCostingMutation.isPending} variant="outline" className="flex-1 sm:flex-none min-h-[40px]">
                <DollarSign className="h-4 w-4 mr-2" />
                Start Costing
              </Button>
            )}

            {shipment.status === "costing" && (
              <Button
                onClick={() => closeMutation.mutate({})}
                disabled={closeMutation.isPending || (opState ? !opState.capabilities.canCloseShipment : false)}
                title={opState && !opState.capabilities.canCloseShipment ? "Complete physical dock receipt before closing shipment" : undefined}
                className="flex-1 sm:flex-none min-h-[40px]"
              >
                <CheckCircle className="h-4 w-4 mr-2" />
                Close Shipment
              </Button>
            )}

            {shipment.status === "closed" && hasPermission("purchasing", "edit") && (
              <Button
                variant="outline"
                onClick={() => reopenCostingMutation.mutate({ openAddCost: false })}
                disabled={reopenCostingMutation.isPending}
                className="flex-1 sm:flex-none min-h-[40px]"
              >
                <RefreshCw className="h-4 w-4 mr-2" />
                {reopenCostingMutation.isPending ? "Reopening..." : "Reopen Costing"}
              </Button>
            )}
          </div>

          {/* Quiet secondary metadata / audit correction strip */}
          <div className="flex items-center gap-1.5 flex-wrap justify-end text-xs">
            <ShipmentHistoryCorrection key={`history-${shipment.id}`} shipmentId={shipment.id} />
            {shipment.status !== "cancelled" && (
              <ShipmentQuantityEditor key={shipment.id} shipmentId={shipment.id} shipmentStatus={shipment.status} shipmentLines={lines} />
            )}
            {isEditable && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setEditForm({
                    carrierName: shipment.carrierName || "",
                    forwarderName: shipment.forwarderName || "",
                    shipperName: shipment.shipperName || "",
                    mode: shipment.mode || "",
                    originPort: shipment.originPort || "",
                    destinationPort: shipment.destinationPort || "",
                    originCountry: shipment.originCountry || "",
                    destinationCountry: shipment.destinationCountry || "",
                    containerNumber: shipment.containerNumber || "",
                    containerSize: shipment.containerSize || "",
                    containerCapacityCbm: shipment.containerCapacityCbm || "",
                    sealNumber: shipment.sealNumber || "",
                    bolNumber: shipment.bolNumber || "",
                    houseBol: shipment.houseBol || "",
                    bookingReference: shipment.bookingReference || "",
                    trackingNumber: shipment.trackingNumber || "",
                    grossWeightKg: shipment.grossWeightKg || "",
                    totalGrossVolumeCbm: shipment.totalGrossVolumeCbm || "",
                    palletCount: shipment.palletCount ?? "",
                    etd: shipment.etd ? format(new Date(shipment.etd), "yyyy-MM-dd") : "",
                    eta: shipment.eta ? format(new Date(shipment.eta), "yyyy-MM-dd") : "",
                    notes: shipment.notes || "",
                    internalNotes: shipment.internalNotes || "",
                  });
                  setShowEditDialog(true);
                }}
              >
                <Pencil className="h-3.5 w-3.5 mr-1.5" />
                Shipment details
              </Button>
            )}
            {(opState ? opState.capabilities.canCancel : isPreClosed) && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => { setCancelError(null); setShowCancelDialog(true); }}
                className="text-red-600 hover:text-red-700"
              >
                <Ban className="h-3.5 w-3.5 mr-1.5" />
                Cancel
              </Button>
            )}
          </div>
        </div>
      </div>

      {["draft", "booked"].includes(shipment.status) && <section aria-label="Shipment receiving setup" className="rounded-lg border p-4 space-y-2">
        <h2 className="font-semibold">Receiving setup</h2>
        {receivingSetup.isFetching && <p className="text-sm">Checking configurations before booking or shipping…</p>}
        {receivingSetup.isError && <p role="alert" className="text-sm">Receiving setup could not be verified. Booking and shipping are unavailable until it is checked. <Button size="sm" variant="outline" onClick={() => void receivingSetup.refetch()}>Retry receiving setup</Button></p>}
        {!receivingSetup.isError && receivingSetup.data?.ready && <p className="text-sm text-green-700">Every item has a valid receiving configuration.</p>}
        {!receivingSetup.isError && receivingSetup.data && !receivingSetup.data.ready && <>
          <p className="text-sm">{receivingSetup.data.lines.length ? "Choose or add the configurations below before booking or shipping. Your draft is saved." : "Add shipment items and their receiving configurations before booking or shipping."}</p>
          {receivingSetup.data.lines.filter(line => line.issue).map(line => <div key={line.lineId} className="rounded border p-3 text-sm">
            <p className="font-medium">{line.sku ?? line.name}</p><p>{line.issue?.message}</p>
          </div>)}
        </>}
        {receivingSetup.data && receivingSetup.data.lines.length > 0 && <ShipmentQuantityEditor shipmentId={shipment.id} shipmentStatus={shipment.status}
          shipmentLines={lines} buttonLabel={receivingSetup.data.ready ? "Edit receiving setup" : "Set up receiving"} onSaved={() => void receivingSetup.refetch()} />}
      </section>}

      {/* ═══════ 3-Owner Lifecycle Tracker (Transit → Dock Receipt → Landed Cost & Close) ═══════ */}
      {!["draft", "cancelled"].includes(shipment.status) && lines.length > 0 && (() => {
        const totalShippedUnits = opState?.receiving.expectedBaseUnits
          ?? lines.reduce((s: number, l: any) => s + Number(l.qtyShipped || 0), 0);
        const rcv = opState?.receiving;
        const caps = opState?.capabilities;
        const isArrived = opState
          ? opState.transitStage === "arrived"
          : ["delivered", "costing", "closed"].includes(shipment.status);
        const dimBlockerCount = (allocationStatus?.issues ?? []).filter((i) => i.code === "missing_dimensions").length;
        const effectiveChargesCents =
          allocationStatus?.effectiveCostCents ??
          costs.reduce((sum: number, c: any) => sum + (effectiveShipmentCostCents(c) ?? 0), 0);
        const isProvisionalLive = opState?.costing.state === "provisional_live" || (costsPosted && effectiveChargesCents > 0);
        const canApplyProvisional =
          hasPermission("purchasing", "edit") &&
          (caps ? caps.canApplyProvisionalCosts : (
            shipment.status !== "closed" &&
            effectiveChargesCents > 0 &&
            !costsPosted &&
            (allocationStatus?.blockerCount ?? 0) === 0
          ));
        const canCloseOut =
          hasPermission("purchasing", "approve") &&
          shipment.status !== "closed" &&
          (caps ? caps.canCloseShipment : ["delivered", "costing"].includes(shipment.status)) &&
          (allocationStatus?.blockerCount ?? 0) === 0;

        return (
          <Card className="overflow-hidden border-border shadow-sm" data-testid="shipment-guided-closeout-card">
            <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-border">
              {/* Stage 1: Physical Transit & Arrival (ShipmentTrackingService) */}
              <div className="p-4 flex flex-col justify-between gap-3">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        1. Transit &amp; Arrival
                      </div>
                      <div className="text-[11px] text-muted-foreground/80">
                        Owner: <span className="font-mono">ShipmentTracking</span>
                      </div>
                    </div>
                    {isArrived ? (
                      <Badge variant="outline" className="border-emerald-300 bg-emerald-50 text-emerald-700 text-[11px]">
                        Delivered ✓
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-[11px]">
                        {STATUS_BADGES[shipment.status]?.label || shipment.status}
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed pt-1">
                    {isArrived
                      ? `Delivered to warehouse${shipment.deliveredDate ? ` on ${formatDate(shipment.deliveredDate)}` : ""}.`
                      : shipment.eta
                        ? `In transit · ETA ${formatDate(shipment.eta)}.`
                        : "Advance shipment transit milestones as carrier documents arrive."}
                  </p>
                </div>
                <div className="pt-1 text-xs">
                  {isArrived ? (
                    <span className="text-emerald-700 font-medium">✓ Physical transit complete</span>
                  ) : (
                    <span className="text-muted-foreground">Use top transit milestone button when arrived</span>
                  )}
                </div>
              </div>

              {/* Stage 2: Dock Receipt & Custody (Purchasing + ReceivingService) */}
              <div className="p-4 flex flex-col justify-between gap-3">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        2. Dock Receipt
                      </div>
                      <div className="text-[11px] text-muted-foreground/80">
                        Owner: <span className="font-mono">Warehouse Receiving</span>
                      </div>
                    </div>
                    {rcv?.state === "received" ? (
                      <Badge className="bg-emerald-600 text-white text-[11px]">
                        100% Received ✓
                      </Badge>
                    ) : rcv?.state === "in_progress" ? (
                      <Badge variant="outline" className="border-blue-300 bg-blue-50 text-blue-800 text-[11px]">
                        Counting on Dock
                      </Badge>
                    ) : rcv?.state === "partially_received" ? (
                      <Badge variant="outline" className="border-amber-300 bg-amber-50 text-amber-900 text-[11px]">
                        Partial Receipt
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-[11px]">
                        Not Received
                      </Badge>
                    )}
                  </div>

                  {rcv?.state === "received" ? (
                    <p className="text-xs text-muted-foreground leading-relaxed pt-1">
                      <strong className="font-mono text-foreground">
                        {rcv.receivedBaseUnits.toLocaleString()} / {rcv.expectedBaseUnits.toLocaleString()}
                      </strong>{" "}
                      units received{rcv.putawayComplete ? " & put away" : ""} on{" "}
                      <button
                        type="button"
                        onClick={() => setActiveTab("receipts")}
                        className="font-mono font-medium text-primary underline"
                      >
                        {rcv.receipts.length === 1
                          ? rcv.receipts[0].receiptNumber
                          : `${rcv.receipts.length} receipts`}
                      </button>
                      {rcv.receipts[0]?.closedDate ? ` (Closed ${formatDate(rcv.receipts[0].closedDate)})` : ""}.
                    </p>
                  ) : rcv?.state === "in_progress" ? (
                    <p className="text-xs text-muted-foreground leading-relaxed pt-1">
                      Active dock receipt{" "}
                      <strong className="font-mono text-foreground">
                        {rcv.activeReceiptNumber ?? `#${rcv.activeReceiptId}`}
                      </strong>{" "}
                      is currently open in Warehouse Receiving.
                    </p>
                  ) : rcv?.state === "partially_received" ? (
                    <p className="text-xs text-muted-foreground leading-relaxed pt-1">
                      <strong className="font-mono text-foreground">
                        {rcv.receivedBaseUnits.toLocaleString()} / {rcv.expectedBaseUnits.toLocaleString()}
                      </strong>{" "}
                      units received ({rcv.remainingBaseUnits.toLocaleString()} remaining).
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground leading-relaxed pt-1">
                      <span className="font-mono font-medium text-foreground">
                        0 / {totalShippedUnits.toLocaleString()}
                      </span>{" "}
                      units received across {lines.length} line{lines.length === 1 ? "" : "s"}.
                    </p>
                  )}
                </div>

                <div className="pt-1">
                  {rcv?.state === "received" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="w-full text-xs"
                      onClick={() => setActiveTab("receipts")}
                    >
                      {rcv.receipts.length === 1
                        ? `View Receipt ${rcv.receipts[0].receiptNumber} →`
                        : `View ${rcv.receipts.length} Receipts →`}
                    </Button>
                  ) : rcv?.state === "in_progress" && rcv.activeReceiptId ? (
                    <Button
                      size="sm"
                      className="w-full text-xs"
                      onClick={() => navigate(procurementNavigation.childHref(`/receiving?open=${rcv.activeReceiptId}`))}
                    >
                      <Truck className="h-3.5 w-3.5 mr-1.5" />
                      {`Continue Receipt ${rcv.activeReceiptNumber ?? `#${rcv.activeReceiptId}`} →`}
                    </Button>
                  ) : (caps ? caps.canCreateReceipt : ["at_port", "customs_clearance", "delivered", "costing"].includes(shipment.status)) ? (
                    <Button
                      size="sm"
                      variant={rcv?.state === "partially_received" ? "outline" : "default"}
                      className="w-full text-xs"
                      disabled={!delivery.allowed || checkingShipmentReceiptPacks || creatingShipmentReceipt}
                      onClick={() => void triggerShipmentReceiptCreation()}
                    >
                      <Truck className="h-3.5 w-3.5 mr-1.5" />
                      {checkingShipmentReceiptPacks
                        ? "Checking..."
                        : creatingShipmentReceipt
                          ? "Creating..."
                          : rcv?.state === "partially_received"
                            ? `Receive Remaining (${rcv.remainingBaseUnits.toLocaleString()} units)`
                            : "Start Dock Receipt"}
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {rcv?.blockedReason ?? "Awaiting arrival to start dock receipt"}
                    </span>
                  )}
                </div>
              </div>

              {/* Stage 3: Landed Cost & Close-Out (ShipmentTracking → COGSService) */}
              <div className="p-4 flex flex-col justify-between gap-3">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        3. Shipment charges
                      </div>
                      <div className="text-[11px] text-muted-foreground/80">
                        Approve final costs on each purchase order.
                      </div>
                    </div>
                    {shipment.status === "closed" ? (
                      <Badge className="bg-emerald-600 text-white text-[11px]">
                        Shipment closed
                      </Badge>
                    ) : dimBlockerCount > 0 ? (
                      <Badge variant="destructive" className="text-[11px]">
                        Missing CBM / Weight
                      </Badge>
                    ) : isProvisionalLive ? (
                      <Badge variant="outline" className="border-sky-300 bg-sky-50 text-sky-800 text-[11px]">
                        Provisional Live ✓
                      </Badge>
                    ) : effectiveChargesCents === 0 ? (
                      <Badge variant="outline" className="border-amber-400 bg-amber-50 text-amber-900 text-[11px]">
                        $0.00 Entered
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-[11px]">
                        {costs.length} charge{costs.length === 1 ? "" : "s"}
                      </Badge>
                    )}
                  </div>

                  <p className="text-xs text-muted-foreground leading-relaxed pt-1">
                    {shipment.status === "closed" ? (
                      <>
                        <strong className="font-mono text-foreground">{formatCents(effectiveChargesCents)}</strong> in recorded charges. Review changes before updating previously approved costs.
                      </>
                    ) : dimBlockerCount > 0 ? (
                      <>
                        <strong className="font-mono text-foreground">{formatCents(effectiveChargesCents)}</strong> entered, but carton CBM/weight is 0 — enter dimensions or switch split basis:
                      </>
                    ) : isProvisionalLive ? (
                      <>
                        <strong className="font-mono text-foreground">{formatCents(effectiveChargesCents)}</strong> across {costs.length} charge{costs.length === 1 ? "" : "s"} is live on FIFO lots. Close when final bills are confirmed.
                      </>
                    ) : rcv && (rcv.state === "not_started" || rcv.state === "in_progress") ? (
                      <>
                        <strong className="font-mono text-foreground">{formatCents(effectiveChargesCents)}</strong> entered. Complete dock receipt first before closing shipment.
                      </>
                    ) : (
                      <>
                        <strong className="font-mono text-foreground">{formatCents(effectiveChargesCents)}</strong> total freight &amp; duty ({costs.length} charge{costs.length === 1 ? "" : "s"}).
                      </>
                    )}
                  </p>
                </div>

                <div className="pt-1 flex flex-col gap-1.5">
                  {shipment.status === "closed" ? (
                    <span className="text-xs text-emerald-700 font-medium">✓ Shipment closed out</span>
                  ) : dimBlockerCount > 0 && isEditable ? (
                    <div className="flex flex-wrap gap-1.5">
                      <Button
                        size="sm"
                        className="text-xs bg-red-600 hover:bg-red-700"
                        disabled={useAuditedMeasurementCorrection ? false : !canEditLinesDirectly || lineActions.busy}
                        onClick={() =>
                          useAuditedMeasurementCorrection
                            ? setShowMeasurementCorrection(true)
                            : lineActions.openDimensions()
                        }
                      >
                        {useAuditedMeasurementCorrection ? "Correct Box Dimensions" : "Enter Box Dimensions"}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="flex-1 text-xs"
                        disabled={!canOverrideAllocation || switchAllocationMethodMutation.isPending}
                        onClick={() => setProposedMethod("by_value")}
                      >
                        Split by Product Value
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-xs"
                        disabled={!canOverrideAllocation || switchAllocationMethodMutation.isPending}
                        onClick={() => setProposedMethod("by_quantity")}
                      >
                        By Qty
                      </Button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {isEditable && (
                        <Button
                          size="sm"
                          variant={effectiveChargesCents === 0 ? "default" : "outline"}
                          className={effectiveChargesCents === 0 && !canCloseOut ? "w-full text-xs" : "text-xs"}
                          onClick={() => {
                            setActiveTab("costs");
                            setShowAddCostDialog(true);
                          }}
                        >
                          <Plus className="h-3.5 w-3.5 mr-1" />
                          {effectiveChargesCents === 0 ? "Enter Freight / Duty" : "Add / Edit Bill"}
                        </Button>
                      )}
                      {canApplyProvisional && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="text-xs"
                          disabled={applyProvisionalMutation.isPending}
                          onClick={() => applyProvisionalMutation.mutate()}
                        >
                          <DollarSign className="h-3.5 w-3.5 mr-1" />
                          {applyProvisionalMutation.isPending ? "Applying..." : "Apply Provisional"}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        className="flex-1 text-xs"
                        disabled={!canCloseOut || completeCostingMutation.isPending}
                        onClick={() => completeCostingMutation.mutate()}
                      >
                        <CheckCircle className="h-3.5 w-3.5 mr-1" />
                        {completeCostingMutation.isPending ? "Closing..." : "Close shipment"}
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </Card>
        );
      })()}

      {/* ═══════ Summary Cards ═══════ */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-2 md:gap-4">
        <Card>
          <CardContent className="p-3">
            <div className="text-xs text-muted-foreground">Lines / Cartons</div>
            <div className="font-mono font-medium">{lines.length} / {shipment.totalCartons ?? 0}</div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-3">
            <div className="text-xs text-muted-foreground">Net Weight / CBM</div>
            <div className="font-mono font-medium">{formatNumber(shipment.totalWeightKg, 1)} kg</div>
            <div className="font-mono text-xs text-muted-foreground">{formatNumber(shipment.totalVolumeCbm, 4)} CBM</div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-3">
            <div className="text-xs text-muted-foreground">Gross (BOL)</div>
            <div className="font-mono font-medium">{shipment.grossWeightKg ? `${formatNumber(shipment.grossWeightKg, 1)} kg` : "—"}</div>
            <div className="font-mono text-xs text-muted-foreground">
              {shipment.totalGrossVolumeCbm ? `${formatNumber(shipment.totalGrossVolumeCbm, 3)} CBM` : "—"}
              {shipment.palletCount ? ` · ${shipment.palletCount} plt` : ""}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-3">
            <div className="text-xs text-muted-foreground">Est. Cost</div>
            <div className="font-mono font-medium">{shipment.estimatedTotalCostCents == null ? "Not recorded" : formatCents(shipment.estimatedTotalCostCents)}</div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-3">
            <div className="text-xs text-muted-foreground">Actual Cost</div>
            <div className="font-mono font-bold text-lg">{shipment.actualTotalCostCents == null ? "Not recorded" : formatCents(shipment.actualTotalCostCents)}</div>
          </CardContent>
        </Card>
      </div>

      {/* ═══════ Tabs ═══════ */}
      {lineActions.recoveryBanner}
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList className="h-auto flex-wrap justify-start gap-1">
          <TabsTrigger value="lines">Lines ({lines.length})</TabsTrigger>
          {opState && (
            <TabsTrigger value="receipts">
              Receipts ({opState.receiving.receipts.length})
            </TabsTrigger>
          )}
          <TabsTrigger value="costs">Costs ({costs.length})</TabsTrigger>
          <TabsTrigger value="allocation">Cost review</TabsTrigger>
          <TabsTrigger value="invoices">Invoices ({invoicesData?.summary?.invoiceCount ?? 0})</TabsTrigger>
          <TabsTrigger value="timeline">Timeline</TabsTrigger>
          <TabsTrigger value="tracking">Tracking</TabsTrigger>
        </TabsList>

        {/* ══ Tab: Receipts (Warehouse Receiving Records) ══ */}
        {opState && (
          <TabsContent value="receipts" className="space-y-4">
            <Card>
              <CardHeader className="py-3 px-4 flex flex-row items-center justify-between space-y-0 border-b">
                <div>
                  <CardTitle className="text-sm font-semibold">Linked Warehouse Receipts</CardTitle>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Owned by Warehouse Receiving (<code className="font-mono">procurement.receiving_orders</code>). Physical counts and FIFO inventory lots originate from these receipts.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {opState.receiving.state === "received" ? (
                    <span className="text-xs font-medium text-emerald-700">
                      ✓ All {opState.receiving.expectedBaseUnits.toLocaleString()} shipped units accounted for
                    </span>
                  ) : opState.capabilities.canOpenActiveReceipt && opState.receiving.activeReceiptId ? (
                    <Button
                      size="sm"
                      onClick={() => navigate(procurementNavigation.childHref(`/receiving?open=${opState.receiving.activeReceiptId}`))}
                    >
                      {`Continue ${opState.receiving.activeReceiptNumber ?? "Open Receipt"} →`}
                    </Button>
                  ) : opState.capabilities.canCreateReceipt ? (
                    <Button
                      size="sm"
                      disabled={!delivery.allowed || checkingShipmentReceiptPacks || creatingShipmentReceipt}
                      onClick={() => void triggerShipmentReceiptCreation()}
                    >
                      <Truck className="h-3.5 w-3.5 mr-1.5" />
                      Start Dock Receipt
                    </Button>
                  ) : null}
                </div>
              </CardHeader>
              <CardContent className="p-0">
                {opState.receiving.receipts.length === 0 ? (
                  <div className="p-6 text-center text-sm text-muted-foreground">
                    No warehouse receipts have been created for this shipment yet.
                  </div>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Receipt #</TableHead>
                        <TableHead>Purchase Order</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Closed Date</TableHead>
                        <TableHead className="text-right">Received Base Units</TableHead>
                        <TableHead>Putaway</TableHead>
                        <TableHead className="text-right"></TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {opState.receiving.receipts.map((rcpt) => (
                        <TableRow key={rcpt.id}>
                          <TableCell className="font-mono font-medium">
                            <Link
                              href={procurementNavigation.childHref(`/receiving?open=${rcpt.id}`, { currentLabel: shipment.shipmentNumber })}
                              className="text-primary hover:underline"
                            >
                              {rcpt.receiptNumber}
                            </Link>
                          </TableCell>
                          <TableCell className="font-mono text-sm">
                            {rcpt.purchaseOrderId && rcpt.poNumber ? (
                              <Link
                                href={procurementNavigation.childHref(`/purchase-orders/${rcpt.purchaseOrderId}`, { currentLabel: shipment.shipmentNumber })}
                                className="text-primary hover:underline"
                              >
                                {rcpt.poNumber}
                              </Link>
                            ) : (
                              rcpt.poNumber ?? "—"
                            )}
                          </TableCell>
                          <TableCell>
                            {rcpt.status === "closed" ? (
                              <Badge variant="outline" className="border-emerald-300 bg-emerald-50 text-emerald-700">
                                Closed ✓
                              </Badge>
                            ) : (
                              <Badge variant="outline" className="border-blue-300 bg-blue-50 text-blue-800">
                                {rcpt.status}
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell className="text-sm text-muted-foreground">
                            {rcpt.closedDate ? formatDate(rcpt.closedDate) : rcpt.createdAt ? `Opened ${formatDate(rcpt.createdAt)}` : "—"}
                          </TableCell>
                          <TableCell className="text-right font-mono font-medium">
                            {rcpt.receivedBaseUnits.toLocaleString()} / {rcpt.expectedBaseUnits.toLocaleString()}
                          </TableCell>
                          <TableCell className="text-sm">
                            {rcpt.putawayComplete ? (
                              <span className="text-emerald-700 font-medium">✓ Put away</span>
                            ) : rcpt.status === "closed" ? (
                              <span className="text-amber-700">Staged on dock</span>
                            ) : (
                              <span className="text-muted-foreground">Pending</span>
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button variant="ghost" size="sm" asChild>
                              <Link href={procurementNavigation.childHref(`/receiving?open=${rcpt.id}`, { currentLabel: shipment.shipmentNumber })}>
                                Open Receipt →
                              </Link>
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        )}

        {/* ══ Tab 1: Lines ══ */}
        <TabsContent value="lines" className="space-y-4">
          {(() => {
            const dimIssues = (allocationStatus?.issues ?? []).filter((i) => i.code === "missing_dimensions");
            if (dimIssues.length === 0) return null;
            return (
              <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-red-600" />
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-red-800">{shipment.status === "closed" ? "Saved measurements need a cost update" : "Measurements are needed before shipment costs can be finalized"}</div>
                    <ul className="mt-1 list-disc pl-4 text-red-700 space-y-0.5">
                      {dimIssues.map((issue, i) => (
                        <li key={i}>{issue.message}</li>
                      ))}
                    </ul>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        className="bg-red-600 hover:bg-red-700"
                        onClick={() =>
                          useAuditedMeasurementCorrection
                            ? setShowMeasurementCorrection(true)
                            : lineActions.openDimensions()
                        }
                        disabled={useAuditedMeasurementCorrection ? false : !canEditLinesDirectly || lineActions.busy}
                      >
                        {useAuditedMeasurementCorrection ? "Correct measurements and costs" : "Enter dimensions"}
                      </Button>
                      {isEditable && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="border-destructive/40 text-destructive hover:bg-destructive/10"
                          disabled={!canOverrideAllocation || switchAllocationMethodMutation.isPending}
                          onClick={() => setProposedMethod("by_value")}
                        >
                          Split by Product Value Instead
                        </Button>
                      )}
                      {!useAuditedMeasurementCorrection && canEditLinesDirectly && <Button
                        size="sm"
                        variant="outline"
                        className="border-red-300"
                        onClick={() => lineActions.resolve()}
                        disabled={!canEditLinesDirectly || lineActions.busy || lines.length === 0}
                      >
                        <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${lineActions.busy ? "animate-spin" : ""}`} />
                        Resolve from product data
                      </Button>}
                    </div>
                  </div>
                </div>
              </div>
            );
          })()}

          {canEditLinesDirectly && (
            <div className="flex gap-2 flex-wrap">
              <Button variant="outline" onClick={lineActions.openAdd} className="min-h-[44px]">
                <Plus className="h-4 w-4 mr-2" />
                Add from PO
              </Button>
              <Button variant="outline" onClick={lineActions.openImport} className="min-h-[44px]">
                <Upload className="h-4 w-4 mr-2" />
                Import Packing List
              </Button>
              <Button
                variant="outline"
                onClick={() => lineActions.resolve()}
                disabled={!canEditLinesDirectly || lineActions.busy || lines.length === 0}
                className="min-h-[44px]"
              >
                <RefreshCw className={`h-4 w-4 mr-2 ${lineActions.busy ? "animate-spin" : ""}`} />
                Resolve Dimensions
              </Button>
            </div>
          )}

          {opState && !canEditLinesDirectly && opState.receiving.receipts.length > 0 && shipment.status !== "cancelled" && (
            <div className="rounded-md border border-emerald-200 bg-emerald-50/60 px-3 py-2 text-xs text-emerald-900 flex flex-wrap items-center justify-between gap-2">
              <span>
                Shipment lines are locked to warehouse receipt{" "}
                <strong className="font-mono">
                  {opState.receiving.receipts[0].receiptNumber}
                </strong>
                . Use <strong>Edit shipment</strong> in the header for audited quantity corrections.
              </span>
              <button
                type="button"
                onClick={() => setActiveTab("receipts")}
                className="font-medium text-primary underline"
              >
                View Receipt Record →
              </button>
            </div>
          )}

          <DocumentRelationships root={{ kind: "shipment", id: shipment.id }} lineActions={canEditLinesDirectly ? (relationshipLine) => {
            const source = lines.find((line: { id: number }) => line.id === relationshipLine.id);
            return source ? <div className="flex gap-1">
              <Button variant="outline" size="sm" aria-label="Edit shipment line" onClick={() => lineActions.openEditor(source)}>Edit line</Button>
              <Button variant="ghost" size="sm" aria-label="Remove shipment line" disabled={lineActions.busy} onClick={() => lineActions.remove(source)}><Trash2 className="h-4 w-4 text-destructive" /></Button>
            </div> : null;
          } : undefined} />
          <details className="rounded-lg border p-3">
            <summary className="cursor-pointer text-sm font-medium">Packing and measurements</summary>
          {/* Mobile cards */}
          <div className="md:hidden space-y-3">
            {lines.length === 0 ? (
              <Card>
                <CardContent className="p-4 text-center text-muted-foreground">
                  No lines. Add items from a PO or import a packing list.
                </CardContent>
              </Card>
            ) : (
              lines.map((line: any) => {
                return (
                  <Card key={line.id} className={canEditLinesDirectly ? "cursor-pointer hover:border-primary/50 transition-colors" : ""} onClick={() => canEditLinesDirectly && lineActions.openEditor(line)}>
                    <CardContent className="p-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <div className="font-mono text-sm">{line.sku || "—"}</div>
                          {line.productName && <div className="text-xs text-muted-foreground truncate">{line.productName}</div>}
                          <div className="flex gap-3 mt-1 text-xs text-muted-foreground">
                            <span>{line.cartonCount ?? "—"} shipping cartons</span>
                            <span>{Number(line.qtyShipped).toLocaleString()} pieces</span>
                            <span>{formatNumber(line.totalWeightKg, 1)} kg</span>
                            <span>{formatNumber(line.totalVolumeCbm, 4)} CBM</span>
                          </div>
                          <p className="mt-1 text-xs text-muted-foreground">{shipmentRecordedUnitSummary(line)}</p>
                          <p className="text-xs text-muted-foreground">Measurements per {shipmentDimensionBasisLabel(line) === "carton" ? "shipping carton" : "piece"}</p>
                          {line.allocatedCostCents != null && (
                            <div className="text-xs mt-1">
                              Allocated: {formatCents(line.allocatedCostCents)} ({formatMillsPerUnit(line.totalAllocatedMillsPerUnit)}) | Landed: {formatMillsOrDash(line.landedUnitCostMills)}
                            </div>
                          )}
                        </div>
                        {canEditLinesDirectly && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="min-h-[44px] min-w-[44px] p-0"
                            aria-label="Remove shipment line" disabled={lineActions.busy}
                            onClick={(e) => { e.stopPropagation(); lineActions.remove(line); }}
                          >
                            <Trash2 className="h-4 w-4 text-red-500" />
                          </Button>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                );
              })
            )}
          </div>

          {/* Desktop table */}
          <Card className="hidden md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>SKU</TableHead>
                  <TableHead>Product</TableHead>
                  <TableHead className="text-right">Shipping cartons</TableHead>
                  <TableHead className="text-right">Pieces</TableHead>
                  <TableHead className="text-right">Weight / measurement unit</TableHead>
                  <TableHead className="text-right">Net Weight</TableHead>
                  <TableHead className="text-right">Net CBM</TableHead>
                  <TableHead className="text-right">Alloc. Cost</TableHead>
                  <TableHead className="text-right">Landed $/unit</TableHead>
                  {canEditLinesDirectly && <TableHead className="w-20"></TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {lines.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={canEditLinesDirectly ? 10 : 9} className="text-center text-muted-foreground py-8">
                      No lines. Click "Add from PO" or "Import Packing List" to add items.
                    </TableCell>
                  </TableRow>
                ) : (
                  lines.map((line: any) => {
                    return (
                      <TableRow key={line.id}>
                        <TableCell className="font-mono">{line.sku || "—"}</TableCell>
                        <TableCell className="max-w-[180px] truncate">{line.productName || line.sku || "—"}</TableCell>
                        <TableCell className="text-right">{line.cartonCount ? line.cartonCount : "—"}</TableCell>
                        <TableCell className="text-right">{Number(line.qtyShipped).toLocaleString()}<div className="max-w-56 text-xs text-muted-foreground">{shipmentRecordedUnitSummary(line)}</div></TableCell>
                        <TableCell className="text-right">{formatNumber(line.weightKg, 2)}<div className="text-xs text-muted-foreground">per {shipmentDimensionBasisLabel(line) === "carton" ? "shipping carton" : "piece"}</div></TableCell>
                        <TableCell className="text-right">{formatNumber(line.totalWeightKg, 1)}</TableCell>
                        <TableCell className="text-right">{formatNumber(line.totalVolumeCbm, 4)}</TableCell>
                        <TableCell className="text-right">
                          <AllocationAmountCell cents={line.allocatedCostCents} millsPerUnit={line.totalAllocatedMillsPerUnit} pending={line.allocationPending} />
                        </TableCell>
                        <TableCell className="text-right font-mono">{formatMillsOrDash(line.landedUnitCostMills)}</TableCell>
                        {canEditLinesDirectly && (
                          <TableCell>
                            <div className="flex gap-1">
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label="Edit shipment line"
                                onClick={() => lineActions.openEditor(line)}
                              >
                                <Pencil className="h-4 w-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label="Remove shipment line"
                                onClick={() => { lineActions.remove(line); }}
                                disabled={lineActions.busy}
                              >
                                <Trash2 className="h-4 w-4 text-red-500" />
                              </Button>
                            </div>
                          </TableCell>
                        )}
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </Card>
          {lines.length > 0 && (
            <div className="grid gap-3 rounded-md border bg-muted/20 p-3 text-sm md:grid-cols-3">
              <div>
                <div className="text-xs text-muted-foreground">Allocatable cost total</div>
                <div className="font-mono font-medium">{formatCents(allocatableCostTotalCents)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Allocated to lines</div>
                <div className="font-mono font-medium">{formatCents(lineAllocatedTotalCents)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Checksum delta</div>
                <div className={`font-mono font-medium ${allocationChecksumDeltaCents === 0 ? "" : "text-destructive"}`}>
                  {formatCents(allocationChecksumDeltaCents)}
                </div>
              </div>
            </div>
          )}
          </details>
        </TabsContent>

        {/* ══ Tab 2: Costs ══ */}
        <TabsContent value="costs" className="space-y-4">
          <SupplierCreditLink inboundShipmentId={shipment.id} />
          <div className="flex flex-wrap items-center gap-2">
            {isEditable && (
              <Button variant="outline" onClick={() => setShowAddCostDialog(true)} disabled={!!costCreateRecoveryError} className="min-h-[44px]">
                <Plus className="h-4 w-4 mr-2" />
                Add Cost
              </Button>
            )}
            {shipment.status === "closed" && hasPermission("purchasing", "edit") && (
              <Button
                variant="outline"
                onClick={() => reopenCostingMutation.mutate({ openAddCost: true })}
                disabled={reopenCostingMutation.isPending}
                className="min-h-[44px]"
              >
                <Plus className="h-4 w-4 mr-2" />
                {reopenCostingMutation.isPending ? "Reopening..." : "Add Late Cost (Reopen)"}
              </Button>
            )}
            {shipmentBillingReadVerified && hasPermission("purchasing", "edit") && shipment.status !== "cancelled" && costs.some((cost: any) => {
              const ownership = shipmentCostBillingOwnershipSchema.safeParse(cost.billingOwnership);
              const amount = effectiveShipmentCostCents(cost);
              return ownership.success && ownership.data.canCreateInvoice && amount !== null && amount >= 0 && Number.isInteger(cost.vendorId) && cost.vendorId > 0 && cost.vendorId <= 2_147_483_647;
            }) && (
              <Button variant="outline" onClick={() => setShowAddInvoiceModal(true)} className="min-h-[44px]">
                <FileText className="h-4 w-4 mr-2" />
                Add Invoice
              </Button>
            )}
          </div>

          {costCreateRecovery && (
            <div role="status" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
              <p className="font-medium">Cost creation needs review</p>
              <p>The original request is retained. Review its result or retry it before creating another cost.</p>
              <Button type="button" variant="outline" className="mt-2" onClick={() => setShowAddCostDialog(true)}>Review pending cost</Button>
            </div>
          )}

          {costCreateRecoveryError && (
            <div role="alert" className="rounded-md border border-destructive p-3 text-sm">
              <p>{costCreateRecoveryError}</p>
              <Button type="button" variant="outline" onClick={refreshCreateRecovery} className="mt-2">Check saved command</Button>
            </div>
          )}

          {!shipmentBillingReadVerified && <div role="alert" className="rounded-md border p-3 text-sm space-y-2">
            <p>{shipmentRefreshing ? "Refreshing shipment ownership. Billing actions and totals are unavailable until verification completes." : "Shipment ownership could not be refreshed. Displayed charge records may be stale; billing actions and totals are unavailable."}</p>
            <Button variant="outline" disabled={shipmentRefreshing} onClick={() => void refetchShipment()}>Reload shipment ownership</Button>
          </div>}
          {/* Payment summary bar */}
          {!costBillingVerified && costs.length > 0 && <p role="alert" className="text-sm text-amber-700">Shipment billing totals are unavailable until charge ownership is verified.</p>}
          {paymentStatus?.summary && costs.length > 0 && (
            <div className="flex flex-wrap gap-4 text-sm px-1">
              <span>Total: <strong className="font-mono">{formatCents(paymentStatus.summary.totalCents)}</strong></span>
              <span>Linked: <strong className="font-mono">{formatCents(paymentStatus.summary.linkedCents)}</strong></span>
              <span className="text-green-600">Cash paid: <strong className="font-mono">{formatCents(paymentStatus.summary.paidCents)}</strong></span>
              <span>Credits applied: <strong className="font-mono">{formatPaymentAmount(paymentStatus.summary.creditedCents)}</strong></span>
              <span className="text-amber-600">Outstanding: <strong className="font-mono">{formatCents(paymentStatus.summary.outstandingCents)}</strong></span>
            </div>
          )}

          {/* Mobile cards */}
          <div className="md:hidden space-y-3">
            {costs.length === 0 ? (
              <Card>
                <CardContent className="p-4 text-center text-muted-foreground">
                  No costs recorded yet.
                </CardContent>
              </Card>
            ) : (
              <>
                {costs.map((cost: any) => (
                  <Card key={cost.id}>
                    <CardContent className="p-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <Badge variant="outline" className="text-xs capitalize">{cost.costType.replace(/_/g, " ")}</Badge>
                            {cost.invoiceDate && <span className="text-xs text-muted-foreground">{format(new Date(cost.invoiceDate), "MMM d, yyyy")}</span>}
                          </div>
                          {cost.description && <div className="text-sm mt-1 truncate">{cost.description}</div>}
                          <div className="flex flex-wrap items-center gap-2 mt-1 break-words">
                            <span className="text-sm font-mono">{formatCents(effectiveShipmentCostCents(cost))}</span>
                            {cost.vendorName && <span className="text-xs text-muted-foreground">Billed by {cost.vendorName}</span>}
                            {cost.performedByName && <span className="text-xs text-muted-foreground">Performed by {cost.performedByName}</span>}
                            <Badge variant="outline" className="text-xs whitespace-normal">{costInvoiceStatus(cost)}</Badge>
                          </div>
                          {cost.linkedInvoice && (
                            <Link href={procurementNavigation.childHref(`/ap-invoices/${cost.linkedInvoice.id}`)} className="text-xs text-blue-600 hover:underline mt-1 block">
                              {cost.linkedInvoice.invoiceNumber}
                            </Link>
                          )}
                          {invoiceRecoveryLink(cost)}
                          {["tax", "duty"].includes(cost.costType) && <div className="mt-2"><PurchaseTaxReview target={{ kind: "shipment_charge", id: cost.id }} label="Tax treatment" /></div>}
                        </div>
                        {isEditable && (
                          <div className="flex gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="min-h-[44px] min-w-[44px] p-0"
                              aria-label="Edit cost" onClick={() => openCostEditor(cost)} disabled={costCommandPending}
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                            {canEditShipmentCostEconomics(cost) && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="min-h-[44px] min-w-[44px] p-0"
                              disabled={costCommandPending} aria-label="Remove cost" onClick={() => { if (confirm("Remove this cost?")) deleteCostMutation.mutate({ originatingShipmentId: shipmentId!, cost }); }}
                            >
                              <Trash2 className="h-4 w-4 text-red-500" />
                            </Button>
                            )}
                          </div>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                ))}
                {/* Mobile totals */}
                <Card>
                  <CardContent className="p-3">
                    <div className="flex justify-between text-sm font-medium">
                      <span>Total</span>
                      <span className="font-mono">{formatCents(costs.reduce((sum: number, c: any) => sum + (effectiveShipmentCostCents(c) ?? 0), 0))}</span>
                    </div>
                  </CardContent>
                </Card>
              </>
            )}
          </div>

          {/* Desktop table */}
          <Card className="hidden md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Description</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead>Billed by</TableHead>
                  <TableHead>Performed by</TableHead>
                  <TableHead>Invoice</TableHead>
                  <TableHead>Method</TableHead>
                  <TableHead>Status</TableHead>
                  {isEditable && <TableHead className="w-20"></TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {costs.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={isEditable ? 9 : 8} className="text-center text-muted-foreground py-8">
                      No costs recorded yet. Click "Add Cost" to add shipment costs.
                    </TableCell>
                  </TableRow>
                ) : (
                  <>
                    {costs.map((cost: any) => (
                      <TableRow key={cost.id}>
                        <TableCell className="text-sm text-muted-foreground whitespace-nowrap">
                          {cost.invoiceDate ? format(new Date(cost.invoiceDate), "MMM d, yyyy") : "—"}
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline" className="text-xs capitalize">{cost.costType.replace(/_/g, " ")}</Badge>
                          {["tax", "duty"].includes(cost.costType) && <div className="mt-2"><PurchaseTaxReview target={{ kind: "shipment_charge", id: cost.id }} label="Tax treatment" /></div>}
                        </TableCell>
                        <TableCell className="max-w-[200px] truncate">{cost.description || "—"}</TableCell>
                        <TableCell className="text-right font-mono">{formatCents(effectiveShipmentCostCents(cost))}</TableCell>
                        <TableCell className="text-sm">
                          {cost.vendorName || "—"}
                          {cost.linkedInvoice && (
                            <span className="ml-1 text-muted-foreground" title="Cannot change vendor on invoiced cost row">🔒</span>
                          )}
                        </TableCell>
                        <TableCell className="text-sm">{cost.performedByName || "—"}</TableCell>
                        <TableCell>
                          {cost.linkedInvoice ? (
                            <Link
                              href={procurementNavigation.childHref(`/ap-invoices/${cost.linkedInvoice.id}`)}
                              className="text-xs text-blue-600 hover:underline font-mono"
                            >
                              {cost.linkedInvoice.invoiceNumber}
                            </Link>
                          ) : <span className="text-xs text-muted-foreground">{costInvoiceStatus(cost)}</span>}
                          {invoiceRecoveryLink(cost)}
                        </TableCell>
                        <TableCell className="text-xs">
                          {cost.allocationMethod
                            ? ALLOCATION_METHOD_LABELS[cost.allocationMethod] || cost.allocationMethod.replace(/_/g, " ")
                            : `Default (${ALLOCATION_METHOD_LABELS[freightDefault] || "By Volume"})`}
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline" className="text-xs whitespace-normal">{costInvoiceStatus(cost)}</Badge>
                        </TableCell>
                        {isEditable && (
                          <TableCell>
                            <div className="flex gap-1">
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label="Edit cost" onClick={() => openCostEditor(cost)} disabled={costCommandPending}
                              >
                                <Pencil className="h-4 w-4" />
                              </Button>
                            {canEditShipmentCostEconomics(cost) && (
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label="Remove cost" onClick={() => { if (confirm("Remove this cost?")) deleteCostMutation.mutate({ originatingShipmentId: shipmentId!, cost }); }}
                                disabled={costCommandPending}
                              >
                                <Trash2 className="h-4 w-4 text-red-500" />
                              </Button>
                            )}
                            </div>
                          </TableCell>
                        )}
                      </TableRow>
                    ))}
                    {/* Summary row */}
                    <TableRow className="bg-muted/50 font-medium">
                      <TableCell colSpan={3} className="text-right">Total</TableCell>
                      <TableCell className="text-right font-mono">
                        {formatCents(costs.reduce((sum: number, c: any) => sum + (effectiveShipmentCostCents(c) ?? 0), 0))}
                      </TableCell>
                      <TableCell colSpan={isEditable ? 5 : 4} />
                    </TableRow>
                  </>
                )}
              </TableBody>
            </Table>
          </Card>
        </TabsContent>

        {/* ══ Tab 3: Allocation ══ */}
        <TabsContent value="allocation" className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Review how shipment charges are split across products and applied to stock and sold orders.
            Any items that still need attention are listed here.
          </p>

          {allocationStatusError && <div role="alert" className="rounded-md border p-4 space-y-2 text-sm">
            <p>The current charge split could not be loaded. Reload it before updating costs.</p>
            <Button variant="outline" onClick={() => void refetchAllocationStatus()}>Reload charge split</Button>
          </div>}

          {allocationStatus && (
            <Card role="region" aria-label="Allocation status">
              <CardHeader className="pb-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <CardTitle className="text-base">Shipment cost review</CardTitle>
                  <Badge
                    variant={allocationStatus.blockerCount > 0 ? "destructive" : allocationStatus.warningCount > 0 ? "outline" : "secondary"}
                    className={allocationStatus.warningCount > 0 && allocationStatus.blockerCount === 0 ? "border-amber-500 text-amber-700" : undefined}
                  >
                    {ALLOCATION_STATUS_LABELS[allocationStatus.status]}
                  </Badge>
                </div>
              </CardHeader>
              <CardContent className="space-y-4">
                {allocationStatus.costs.some((cost) => cost.method === "by_value") && (
                  <p className="text-sm text-muted-foreground">Charges split by product value use the PO value of the pieces in this shipment.</p>
                )}
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <div className="text-xs text-muted-foreground">Lines</div>
                    <div className="font-mono text-sm">{allocationStatus.lineCount}</div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">Shipment charges</div>
                    <div className="font-mono text-sm">{allocationStatus.allocatableCostCount}</div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">Total charges</div>
                    <div className="font-mono text-sm">{formatCents(allocationStatus.effectiveCostCents)}</div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">Amount not yet split</div>
                    <div className={`font-mono text-sm ${allocationStatus.unallocatedCents === 0 ? "" : "text-amber-700"}`}>
                      {formatCents(allocationStatus.unallocatedCents)}
                    </div>
                  </div>
                </div>

                {allocationStatus.issues.length > 0 && (
                  <div className="space-y-2">
                    {allocationStatus.issues.map((issue) => (
                      <div key={`${issue.code}-${issue.costId ?? issue.lineId ?? "shipment"}`} className="flex flex-wrap items-center gap-2 text-sm">
                        <AlertTriangle className={`h-4 w-4 ${issue.severity === "blocker" ? "text-destructive" : "text-amber-600"}`} />
                        <span>{allocationIssueLabel(issue, allocationStatus.costs, useAuditedMeasurementCorrection)}</span>
                      </div>
                    ))}
                  </div>
                )}
                {useAuditedMeasurementCorrection && <div className="space-y-2">
                  <Button variant="outline" className="min-h-[44px]" onClick={() => setShowMeasurementCorrection(true)}>Measurements and approvals</Button>
                  <p className="text-xs text-muted-foreground">Correct saved box dimensions or weights here, then approve their cost impact. Existing receiving history stays unchanged.</p>
                </div>}
                {useAuditedMeasurementCorrection ? costsPosted ? <div className="space-y-2 rounded-md bg-green-50 p-3 dark:bg-green-950/30">
                  <p className="text-sm font-medium text-green-800 dark:text-green-300">Costs posted. No update or approval is needed for the saved charges.</p>
                  <details className="text-sm">
                    <summary className="cursor-pointer">Reapply costs (optional)</summary>
                    <p className="my-2 text-muted-foreground">Use this only to refresh costs after a change. The recorded postings remain in the audit.</p>
                    <ShipmentCostUpdateAction key={shipment.id} shipmentId={shipment.id} onMeasurementsNeeded={() => setShowMeasurementCorrection(true)} />
                  </details>
                </div> : <div className="space-y-2 rounded-md bg-muted/40 p-3">
                  <p className="text-sm">Updating shipment costs recalculates this split. Changes to approved costs require a new purchase order review.</p>
                  <ShipmentCostUpdateAction key={shipment.id} shipmentId={shipment.id} disabled={allocationStatusError || lines.length === 0} onMeasurementsNeeded={() => setShowMeasurementCorrection(true)} />
                </div> : shipment.status !== "cancelled" && <div className="space-y-2">
                  <p className="text-sm text-muted-foreground">Changing charges recalculates the split when measurements are available. Review and approve final costs on the purchase order.</p>
                  {hasPermission("purchasing", "edit") && <Button variant="outline" className="min-h-[44px]" disabled={runAllocationMutation.isPending || lines.length === 0 || allocationStatusError} onClick={() => runAllocationMutation.mutate()}>
                    {runAllocationMutation.isPending ? "Recalculating…" : "Recalculate charge split"}
                  </Button>}
                </div>}

                {allocationStatus.costs.length > 0 && (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Cost</TableHead>
                        <TableHead>Split by</TableHead>
                        <TableHead className="text-right">Charge amount</TableHead>
                        <TableHead className="text-right">Assigned to products</TableHead>
                        <TableHead className="text-right">Value used for split</TableHead>
                        <TableHead>Status</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {allocationStatus.costs.map((cost) => (
                        <TableRow key={cost.costId}>
                          <TableCell>
                            <div className="font-medium">{cost.costType.replace(/_/g, " ")}</div>
                            {cost.description && <div className="text-xs text-muted-foreground">{cost.description}</div>}
                          </TableCell>
                          <TableCell className="text-sm">
                            {ALLOCATION_METHOD_LABELS[cost.method] || cost.method.replace(/_/g, " ")}
                          </TableCell>
                          <TableCell className="text-right font-mono">{formatCents(cost.effectiveCents)}</TableCell>
                          <TableCell className="text-right font-mono">{formatCents(cost.allocatedCents)}</TableCell>
                          <TableCell className="text-right font-mono">
                            {allocationBasisLabel(cost)}
                            {cost.method === "by_value" && <div className="text-xs font-sans text-muted-foreground">PO product value</div>}
                          </TableCell>
                          <TableCell>
                            <Badge
                              variant={["needs_allocation", "missing_dimensions", "stale_allocation", "stale_allocation_basis", "invalid_value_basis", "invalid_allocation_basis", "allocation_mismatch"].includes(cost.status) ? "destructive" : cost.status === "allocated_with_fallback" ? "outline" : "secondary"}
                              className={cost.status === "allocated_with_fallback" ? "border-amber-500 text-amber-700" : undefined}
                            >
                              {ALLOCATION_COST_STATUS_LABELS[cost.status] || cost.status.replace(/_/g, " ")}
                            </Badge>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>
          )}

          {["costing", "closed"].includes(shipment.status) && <ShipmentCostApplicationReview key={shipment.id} shipmentId={shipment.id} />}

          <Card>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>SKU</TableHead>
                  <TableHead className="text-right">PO $/unit</TableHead>
                  <TableHead className="text-right">Freight</TableHead>
                  <TableHead className="text-right">Duty/Customs</TableHead>
                  <TableHead className="text-right">Insurance</TableHead>
                  <TableHead className="text-right">Other</TableHead>
                  <TableHead className="text-right">Total Allocated</TableHead>
                  <TableHead className="text-right">Landed $/unit</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {lines.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={8} className="text-center text-muted-foreground py-8">
                      No lines to show allocation for. Add shipment lines first.
                    </TableCell>
                  </TableRow>
                ) : (
                  lines.map((line: any) => (
                    <TableRow key={line.id}>
                      <TableCell className="font-mono">{line.sku || "—"}</TableCell>
                      <TableCell className="text-right font-mono">{formatMillsOrDash(line.poUnitCostMills)}</TableCell>
                      <TableCell className="text-right"><AllocationAmountCell cents={line.freightAllocatedCents} millsPerUnit={line.freightAllocatedMillsPerUnit} pending={line.freightAllocationPending} /></TableCell>
                      <TableCell className="text-right"><AllocationAmountCell cents={line.dutyAllocatedCents} millsPerUnit={line.dutyAllocatedMillsPerUnit} /></TableCell>
                      <TableCell className="text-right"><AllocationAmountCell cents={line.insuranceAllocatedCents} millsPerUnit={line.insuranceAllocatedMillsPerUnit} /></TableCell>
                      <TableCell className="text-right"><AllocationAmountCell cents={line.otherAllocatedCents} millsPerUnit={line.otherAllocatedMillsPerUnit} /></TableCell>
                      <TableCell className="text-right"><AllocationAmountCell cents={line.allocatedCostCents} millsPerUnit={line.totalAllocatedMillsPerUnit} pending={line.allocationPending} strong /></TableCell>
                      <TableCell className="text-right font-mono font-medium">{formatMillsOrDash(line.landedUnitCostMills)}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </Card>
        </TabsContent>

        {/* ══ Tab 4: Invoices ══ */}
        <TabsContent value="invoices" className="space-y-4">
          <SupplierCreditLink inboundShipmentId={shipment.id} />
          {/* Summary bar */}
          {!invoicesLoading && !invoicesRefreshing && !invoicesError && invoicesData?.summary && (
            <div className="flex flex-wrap gap-6 text-sm px-1">
              <span>Total Invoiced: <strong className="font-mono">{formatCents(invoicesData.summary.totalInvoicedCents)}</strong></span>
              <span>Cash paid: <strong className="font-mono">{formatCents(invoicesData.summary.totalPaidCents)}</strong></span>
              <span>Credits applied: <strong className="font-mono">{formatPaymentAmount(invoicesData.summary.totalCreditedCents)}</strong></span>
              <span className={invoicesData.summary.outstandingCents > 0 ? "text-amber-600" : "text-green-600"}>Outstanding: <strong className="font-mono">{formatCents(invoicesData.summary.outstandingCents)}</strong></span>
            </div>
          )}

          {invoicesLoading || invoicesRefreshing ? (
            <p role="status" className="text-sm text-muted-foreground">{invoicesData ? "Refreshing shipment invoices…" : "Loading shipment invoices…"}</p>
          ) : invoicesError || !invoicesData ? (
            <div role="alert" className="rounded-md border p-4 space-y-2">
              <p>Shipment invoices could not be loaded. Their amounts and payment status are unavailable.</p>
              <Button variant="outline" onClick={() => void refetchInvoices()}>Reload shipment invoices</Button>
            </div>
          ) : invoicesData.invoices.length === 0 ? (
            <Card>
              <CardContent className="p-8 text-center text-muted-foreground">
                <FileText className="h-8 w-8 mx-auto mb-2 opacity-30" />
                <p className="text-sm">No invoices linked to this shipment yet.</p>
                <p className="text-xs mt-1">Create an invoice from verified unbilled charges in the Costs tab.</p>
              </CardContent>
            </Card>
          ) : (
            <Card>
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Invoice Date</TableHead>
                      <TableHead>Invoice #</TableHead>
                      <TableHead>Vendor</TableHead>
                      <TableHead className="text-right">Total</TableHead>
                      <TableHead className="text-right">Cash paid / credits</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {invoicesData.invoices.map((inv: any) => (
                      <TableRow key={inv.id} className={inv.status === "voided" ? "opacity-40" : ""}>
                        <TableCell className="text-sm">
                          {inv.invoiceDate ? format(new Date(inv.invoiceDate), "MMM d, yyyy") : "—"}
                        </TableCell>
                        <TableCell className={`font-mono font-medium ${inv.status === "voided" ? "line-through" : ""}`}>{inv.invoiceNumber}</TableCell>
                        <TableCell className="text-sm">{inv.vendorName || "—"}</TableCell>
                        <TableCell className="text-right font-mono">{formatCents(inv.invoicedAmountCents)}</TableCell>
                        <TableCell className="text-right font-mono">
                          {formatPaymentAmount(inv.paidAmountCents)}<div className="text-xs">Credits {formatPaymentAmount(inv.creditedAmountCents)}</div>
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline" className="text-xs">{inv.status === "paid" && inv.creditedAmountCents > 0 ? "settled" : inv.status?.replace(/_/g, " ")}</Badge>
                        </TableCell>
                        <TableCell>
                          <Button
                            variant="ghost"
                            size="sm"
                            asChild
                          >
                            <Link href={procurementNavigation.childHref(`/ap-invoices/${inv.id}`)}>View</Link>
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
        </TabsContent>

        {/* Carrier observations are separate from the operational timeline. */}
        <TabsContent value="tracking" className="space-y-4">
          <InboundShipmentTracking key={shipment.id} shipmentId={shipment.id} shipmentStatus={shipment.status} containerNumber={shipment.containerNumber} trackingNumber={shipment.trackingNumber} bolNumber={shipment.bolNumber} bookingReference={shipment.bookingReference} />
        </TabsContent>

        {/* ══ Tab 5: Timeline ══ */}
        <TabsContent value="timeline" className="space-y-4">
          <ShipmentHistoryCorrection shipmentId={shipment.id} buttonLabel="View history corrections and approvals" />
          {useAuditedMeasurementCorrection && <Button variant="outline" onClick={() => setShowMeasurementCorrection(true)}>View measurement changes and approvals</Button>}
          {statusHistory.length === 0 ? (
            <Card>
              <CardContent className="p-4 text-center text-muted-foreground">
                No status history.
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-3">
              {[...statusHistory].reverse().map((h: any, i: number) => (
                <Card key={h.id || i}>
                  <CardContent className="p-3 flex items-start gap-3">
                    <div className="mt-1">
                      <Clock className="h-4 w-4 text-muted-foreground" />
                    </div>
                    <div className="flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        {h.fromStatus && (
                          <>
                            <Badge variant="outline" className="text-xs">
                              {STATUS_BADGES[h.fromStatus]?.label || h.fromStatus}
                            </Badge>
                            <span className="text-xs text-muted-foreground">{"\u2192"}</span>
                          </>
                        )}
                        <Badge
                          variant={STATUS_BADGES[h.toStatus]?.variant || "secondary"}
                          className={`text-xs ${STATUS_BADGES[h.toStatus]?.color || ""}`}
                        >
                          {STATUS_BADGES[h.toStatus]?.label || h.toStatus}
                        </Badge>
                      </div>
                      {h.notes && <p className="text-sm mt-1">{h.notes}</p>}
                      <p className="text-xs text-muted-foreground mt-1">
                        {h.changedAt ? format(new Date(h.changedAt), "MMM d, yyyy h:mm a") : ""}
                        {h.changedBy && ` \u2022 ${h.changedBy}`}
                      </p>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>

      {/* ═══════ Edit Shipment Dialog ═══════ */}
      <Dialog open={showEditDialog} onOpenChange={setShowEditDialog}>
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Edit Shipment Details</DialogTitle>
            <DialogDescription>Update shipment information.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>Shipper (Origin Supplier)</Label>
              <Input
                value={editForm.shipperName}
                onChange={(e) => setEditForm((prev: any) => ({ ...prev, shipperName: e.target.value }))}
                placeholder="e.g. factory name"
                className="h-10"
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Carrier</Label>
                <Input
                  value={editForm.carrierName}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, carrierName: e.target.value }))}
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label>Forwarder</Label>
                <Input
                  value={editForm.forwarderName}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, forwarderName: e.target.value }))}
                  className="h-10"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Mode</Label>
                <Select value={editForm.mode || ""} onValueChange={(v) => setEditForm((prev: any) => ({ ...prev, mode: v }))}>
                  <SelectTrigger className="h-10">
                    <SelectValue placeholder="Select mode" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ocean">Ocean</SelectItem>
                    <SelectItem value="air">Air</SelectItem>
                    <SelectItem value="truck">Truck</SelectItem>
                    <SelectItem value="rail">Rail</SelectItem>
                    <SelectItem value="courier">Courier</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Booking Reference</Label>
                <Input
                  value={editForm.bookingReference}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, bookingReference: e.target.value }))}
                  className="h-10"
                />
              </div>
            </div>

            <Separator />

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Origin Port</Label>
                <Input
                  value={editForm.originPort}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, originPort: e.target.value }))}
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label>Destination Port</Label>
                <Input
                  value={editForm.destinationPort}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, destinationPort: e.target.value }))}
                  className="h-10"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Origin Country</Label>
                <Input
                  value={editForm.originCountry}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, originCountry: e.target.value }))}
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label>Destination Country</Label>
                <Input
                  value={editForm.destinationCountry}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, destinationCountry: e.target.value }))}
                  className="h-10"
                />
              </div>
            </div>

            <Separator />

            <div className="grid grid-cols-3 gap-4">
              <div className="space-y-2">
                <Label>Container #</Label>
                <Input
                  value={editForm.containerNumber}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, containerNumber: e.target.value }))}
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label>Container Size</Label>
                <Select value={editForm.containerSize || ""} onValueChange={(v) => setEditForm((prev: any) => ({ ...prev, containerSize: v }))}>
                  <SelectTrigger className="h-10">
                    <SelectValue placeholder="Size" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="20GP">20GP</SelectItem>
                    <SelectItem value="40GP">40GP</SelectItem>
                    <SelectItem value="40HC">40HC</SelectItem>
                    <SelectItem value="45HC">45HC</SelectItem>
                    <SelectItem value="LCL">LCL</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Capacity (CBM)</Label>
                <Input
                  type="number"
                  step="0.01"
                  value={editForm.containerCapacityCbm}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, containerCapacityCbm: e.target.value }))}
                  className="h-10"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Seal #</Label>
                <Input
                  value={editForm.sealNumber}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, sealNumber: e.target.value }))}
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label>BOL #</Label>
                <Input
                  value={editForm.bolNumber}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, bolNumber: e.target.value }))}
                  className="h-10"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>House BOL</Label>
                <Input
                  value={editForm.houseBol}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, houseBol: e.target.value }))}
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label>Tracking #</Label>
                <Input
                  value={editForm.trackingNumber}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, trackingNumber: e.target.value }))}
                  className="h-10"
                />
              </div>
            </div>

            <Separator />

            {/* Gross totals from BOL */}
            <h4 className="text-sm font-medium text-muted-foreground uppercase tracking-wide">Gross Totals (from BOL)</h4>
            <div className="grid grid-cols-3 gap-4">
              <div className="space-y-2">
                <Label>Gross Weight (kg)</Label>
                <Input
                  type="number"
                  step="0.001"
                  value={editForm.grossWeightKg}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, grossWeightKg: e.target.value }))}
                  className="h-10"
                  placeholder="0.000"
                />
              </div>
              <div className="space-y-2">
                <Label>Gross Volume (CBM)</Label>
                <Input
                  type="number"
                  step="0.001"
                  value={editForm.totalGrossVolumeCbm}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, totalGrossVolumeCbm: e.target.value }))}
                  className="h-10"
                  placeholder="0.000"
                />
              </div>
              <div className="space-y-2">
                <Label>Pallets</Label>
                <Input
                  type="number"
                  min="0"
                  value={editForm.palletCount}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, palletCount: e.target.value }))}
                  className="h-10"
                  placeholder="0"
                />
              </div>
            </div>

            <Separator />

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>ETD</Label>
                <Input
                  type="date"
                  value={editForm.etd}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, etd: e.target.value }))}
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label>ETA</Label>
                <Input
                  type="date"
                  value={editForm.eta}
                  onChange={(e) => setEditForm((prev: any) => ({ ...prev, eta: e.target.value }))}
                  className="h-10"
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label>Notes</Label>
              <Textarea
                value={editForm.notes}
                onChange={(e) => setEditForm((prev: any) => ({ ...prev, notes: e.target.value }))}
                rows={3}
              />
            </div>

            <div className="space-y-2">
              <Label>Internal Notes</Label>
              <Textarea
                value={editForm.internalNotes}
                onChange={(e) => setEditForm((prev: any) => ({ ...prev, internalNotes: e.target.value }))}
                rows={2}
              />
            </div>

            <div className="flex gap-2 justify-end">
              <Button variant="outline" onClick={() => setShowEditDialog(false)}>Cancel</Button>
              <Button
                onClick={() => {
                  const data: any = { ...editForm };
                  // Convert empty strings to null
                  if (!data.etd) data.etd = null;
                  if (!data.eta) data.eta = null;
                  if (data.containerCapacityCbm === "") data.containerCapacityCbm = null;
                  if (data.grossWeightKg === "") data.grossWeightKg = null;
                  if (data.totalGrossVolumeCbm === "") data.totalGrossVolumeCbm = null;
                  if (data.palletCount === "") data.palletCount = null;
                  else data.palletCount = Number(data.palletCount);
                  updateShipmentMutation.mutate(data);
                }}
                disabled={updateShipmentMutation.isPending}
              >
                {updateShipmentMutation.isPending ? "Saving..." : "Save Changes"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ═══════ Cancel Dialog ═══════ */}
      <Dialog open={showCancelDialog} onOpenChange={setShowCancelDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-red-500" />
              Cancel Shipment
            </DialogTitle>
            <DialogDescription>This action cannot be undone. Please provide a reason.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>Reason *</Label>
              <Textarea
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="Why is this shipment being cancelled?"
                rows={3}
              />
            </div>
            {cancelError && <div role="alert" className="rounded-md border border-destructive/40 p-3 text-sm text-destructive">{cancelError}</div>}
            <div className="flex gap-2 justify-end">
              <Button variant="outline" onClick={() => setShowCancelDialog(false)}>Back</Button>
              <Button
                variant="destructive"
                onClick={() => cancelMutation.mutate(cancelReason)}
                disabled={!cancelReason.trim() || cancelMutation.isPending}
              >
                {cancelMutation.isPending ? "Cancelling..." : "Confirm Cancel"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ═══════ Add Cost Dialog ═══════ */}
      <Dialog open={!!proposedMethod} onOpenChange={open => {
        if (!open && !switchAllocationMethodMutation.isPending) { splitReview.clear(); setProposedMethod(null); }
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Review the shipment split</DialogTitle>
            <DialogDescription>
              {proposedMethod === "by_value" ? "Split by product value" : "Split by quantity"}.
              This replaces measurement-based overrides. Invoice-linked charges stay protected.
            </DialogDescription>
          </DialogHeader>
          {splitReview.result && <ChargeAllocationReview result={splitReview.result} />}
          <Button disabled={!canOverrideAllocation || splitReview.pending || switchAllocationMethodMutation.isPending || !!splitReview.result?.pending}
            onClick={() => proposedMethod && (splitReview.result
              ? switchAllocationMethodMutation.mutate(proposedMethod)
              : splitReview.preview(() => ({ endpoint: "/api/inbound-shipments/" + shipmentId + "/allocation", body: { method: proposedMethod } })))}>
            {splitReview.result ? "Apply split" : "Preview split"}
          </Button>
        </DialogContent>
      </Dialog>

      <Dialog open={showAddCostDialog} onOpenChange={(open) => { if (!addCostMutation.isPending) setShowAddCostDialog(open); }}>
        <DialogContent className="max-w-3xl max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add Shipment Cost</DialogTitle>
            <DialogDescription>Record a cost associated with this shipment.</DialogDescription>
          </DialogHeader>
          <div className="min-w-0 space-y-4">
            {costCreateRecovery && <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">This cost may already be saved. Retry sends the original request and key to confirm the result. Its details stay locked until that result is known.</p>}
            <fieldset disabled={addCostMutation.isPending || !!costCreateRecovery} className="min-w-0 space-y-4">
            <div className="space-y-2">
              <Label>Cost Type *</Label>
              <Select value={newCost.costType} onValueChange={(v) => setNewCost((prev) => ({
                ...prev,
                costType: v,
                ...(v !== "tax" ? { taxTypeId: "" } : {}),
                allocationMethod: fixedChargeMethods[v] || "default",
              }))}>
                <SelectTrigger className="h-10">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {COST_TYPE_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {newCost.costType === "tax" && <div className="space-y-2"><Label htmlFor="new-cost-tax-type">Tax type *</Label>
              <select id="new-cost-tax-type" className="w-full rounded border bg-background p-2" value={newCost.taxTypeId ?? ""} onChange={event => setNewCost(previous => ({ ...previous, taxTypeId: event.target.value }))}>
                <option value="">Choose a tax type</option>{purchaseTaxTypes.data?.map(type => <option value={type.id} key={type.id}>{type.code} · {type.name}</option>)}</select>
              {purchaseTaxTypes.error && <p role="alert">{purchaseTaxTypes.error.message}</p>}
              {!purchaseTaxTypes.isLoading && (purchaseTaxTypes.data?.length ?? 0) === 0 ? (
                <p className="text-xs text-amber-700">No VAT/sales tax types are configured in Settings → Procurement. For US customs import duties or tariffs (included in landed inventory COGS), select Cost Type = Duty.</p>
              ) : (
                <p className="text-xs text-muted-foreground">Uses the treatment saved in Settings → Procurement. Receiving inherits it automatically.</p>
              )}
            </div>}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="charge-reference">Bill or line reference</Label>
                <Input id="charge-reference" value={newCost.sourceReference ?? ""} maxLength={100}
                  onChange={event => setNewCost({ ...newCost, sourceReference: event.target.value })} />
                <Label>Date</Label>
                <Input
                  type="date"
                  value={newCost.costDate}
                  onChange={(e) => setNewCost((prev) => ({ ...prev, costDate: e.target.value }))}
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="new-cost-provider">Billed by</Label>
                <ShipmentCostVendorSelect id="new-cost-provider" label="Billed by"
                  vendorId={newCost.vendorId} recordedName={newCost.vendorName} vendors={vendorsData}
                  loading={vendorsLoading} error={vendorsError} onRetry={() => { void refetchVendors(); }}
                  disabled={addCostMutation.isPending || !!costCreateRecovery || !!costCreateRecoveryError}
                  onSelect={(vendor) => setNewCost((prev) => ({ ...prev, vendorId: vendor?.id ?? null, vendorName: vendor?.name ?? "" }))}
                  onAddVendor={() => openNewCostVendor("create", "provider")} />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="new-cost-performer">Performed by</Label>
              <ShipmentCostVendorSelect id="new-cost-performer" label="Performed by" allowClear
                vendorId={newCost.performedByVendorId} recordedName={newCost.performedByName} vendors={vendorsData}
                loading={vendorsLoading} error={vendorsError} onRetry={() => { void refetchVendors(); }}
                disabled={addCostMutation.isPending || !!costCreateRecovery || !!costCreateRecoveryError}
                onSelect={(vendor) => setNewCost((prev) => ({ ...prev, performedByVendorId: vendor?.id ?? null, performedByName: vendor?.name ?? "" }))}
                onAddVendor={() => openNewCostVendor("create", "performer")} />
            </div>

            <div className="space-y-2">
              <Label>Description</Label>
              <Input
                value={newCost.description}
                onChange={(e) => setNewCost((prev) => ({ ...prev, description: e.target.value }))}
                placeholder="Cost description"
                className="h-10"
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Amount ($) *</Label>
                <Input
                  type="number"
                  step="0.01"
                  value={newCost.amount}
                  onChange={(e) => setNewCost((prev) => ({ ...prev, amount: e.target.value }))}
                  placeholder="0.00"
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label>Allocation Method</Label>
                <Select disabled={!canOverrideAllocation || !!fixedChargeMethods[newCost.costType]} value={newCost.allocationMethod} onValueChange={(v) => setNewCost((prev) => ({ ...prev, allocationMethod: v }))}>
                  <SelectTrigger className="h-10">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ALLOCATION_METHOD_OPTIONS.map((opt) => {
                      const label = opt.value === "default"
                        ? `Default (${ALLOCATION_METHOD_LABELS[defaultChargeMethod(newCost.costType, freightDefault)] || "By Volume"})`
                        : opt.label;
                      return <SelectItem key={opt.value} value={opt.value}>{label}</SelectItem>;
                    })}
                  </SelectContent>
                </Select>
              </div>
            </div>

            </fieldset>
            {chargeReview.result && <ChargeAllocationReview result={chargeReview.result} />}
            <div className="flex flex-wrap gap-2 justify-end">
              {!costCreateRecovery && <Button type="button" variant="outline"
                disabled={chargeReview.pending || addCostMutation.isPending || !newCost.amount}
                onClick={() => chargeReview.preview(() => ({
                  endpoint: "/api/inbound-shipments/" + shipmentId + "/costs", body: createShipmentCostPayload(newCost),
                }))}>Preview split</Button>}
              <Button variant="outline" disabled={addCostMutation.isPending} onClick={() => setShowAddCostDialog(false)}>{costCreateRecovery ? "Close" : "Cancel"}</Button>
              <Button
                onClick={() => addCostMutation.mutate({ originatingShipmentId: shipmentId!, form: newCost, recoveryBody: costCreateRecovery?.body })}
                disabled={addCostMutation.isPending}
              >
                {addCostMutation.isPending ? "Saving..." : costCreateRecovery ? "Retry cost" : "Add Cost"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ═══════ Edit Cost Dialog ═══════ */}
      <Dialog open={showEditCostDialog} onOpenChange={(open) => { if (!updateCostMutation.isPending && !reloadingCost) { setShowEditCostDialog(open); if (!open) { setEditingCost(null); setCostEditConflict(false); } } }}>
        <DialogContent className="max-w-3xl max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Edit Cost</DialogTitle>
            <DialogDescription>Update cost details.</DialogDescription>
            {editingCost?.economicFieldsLocked && <p className="text-sm text-muted-foreground">This cost is controlled by an invoice or requires currency review. Only its description and performer can be edited here.</p>}
          </DialogHeader>
          {editingCost && (
            <fieldset disabled={updateCostMutation.isPending || reloadingCost} className="min-w-0 space-y-4">
              {costEditConflict && (
                <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
                  <p>Your draft is preserved. Loading the latest cost replaces this draft so you can review the current details before editing again.</p>
                  <Button type="button" variant="outline" className="mt-2" disabled={reloadingCost} onClick={reloadCostEditor}>
                    {reloadingCost ? "Loading..." : "Load latest cost"}
                  </Button>
                </div>
              )}
              <div className="space-y-2">
                <Label>Cost Type</Label>
                <Select disabled={editingCost.economicFieldsLocked} value={editingCost.costType} onValueChange={(v) => setEditingCost((prev: any) => ({
                  ...prev,
                  costType: v,
                  allocationMethod: fixedChargeMethods[v] || prev.allocationMethod,
                }))}>
                  <SelectTrigger className="h-10">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {COST_TYPE_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label>Date</Label>
                  <Input
                    type="date"
                    disabled={editingCost.economicFieldsLocked} value={editingCost.costDate}
                    onChange={(e) => setEditingCost((prev: any) => ({ ...prev, costDate: e.target.value }))}
                    className="h-10"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="edit-cost-provider">Billed by</Label>
                  <ShipmentCostVendorSelect id="edit-cost-provider" label="Billed by"
                    vendorId={editingCost.vendorId} recordedName={editingCost.vendorName} vendors={vendorsData}
                    loading={vendorsLoading} error={vendorsError} onRetry={() => { void refetchVendors(); }}
                    disabled={editingCost.economicFieldsLocked || updateCostMutation.isPending || reloadingCost || costEditConflict}
                    onSelect={(vendor) => setEditingCost((prev) => prev ? { ...prev, vendorId: vendor?.id ?? null, vendorName: vendor?.name ?? "" } : null)}
                    onAddVendor={() => openNewCostVendor("edit", "provider")} />
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="edit-cost-performer">Performed by</Label>
                <ShipmentCostVendorSelect id="edit-cost-performer" label="Performed by" allowClear
                  vendorId={editingCost.performedByVendorId} recordedName={editingCost.performedByName} vendors={vendorsData}
                  loading={vendorsLoading} error={vendorsError} onRetry={() => { void refetchVendors(); }}
                  disabled={updateCostMutation.isPending || reloadingCost || costEditConflict}
                  onSelect={(vendor) => setEditingCost((prev) => prev ? { ...prev, performedByVendorId: vendor?.id ?? null, performedByName: vendor?.name ?? "" } : null)}
                  onAddVendor={() => openNewCostVendor("edit", "performer")} />
              </div>

              <div className="space-y-2">
                <Label>Description</Label>
                <Input
                  value={editingCost.description}
                  onChange={(e) => setEditingCost((prev: any) => ({ ...prev, description: e.target.value }))}
                  className="h-10"
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Amount ($) *</Label>
                  <Input
                    type="number"
                    step="0.01"
                    disabled={editingCost.economicFieldsLocked} value={editingCost.amount}
                    onChange={(e) => setEditingCost((prev: any) => ({ ...prev, amount: e.target.value }))}
                    placeholder="0.00"
                    className="h-10"
                  />
                </div>
                <div className="space-y-2">
                  <Label>Allocation Method</Label>
                  <Select disabled={editingCost.economicFieldsLocked || !canOverrideAllocation || !!fixedChargeMethods[editingCost.costType]} value={editingCost.allocationMethod || "default"} onValueChange={(v) => setEditingCost((prev: any) => ({ ...prev, allocationMethod: v }))}>
                    <SelectTrigger className="h-10">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {ALLOCATION_METHOD_OPTIONS.map((opt) => {
                        const label = opt.value === "default"
                          ? `Default (${ALLOCATION_METHOD_LABELS[freightDefault] || "By Volume"})`
                          : opt.label;
                        return <SelectItem key={opt.value} value={opt.value}>{label}</SelectItem>;
                      })}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="flex gap-2 justify-end">
                <Button variant="outline" disabled={updateCostMutation.isPending || reloadingCost} onClick={() => { setShowEditCostDialog(false); setEditingCost(null); setCostEditConflict(false); }}>Cancel</Button>
                <Button
                  onClick={() => updateCostMutation.mutate({ originatingShipmentId: shipmentId!, editor: editingCost })}
                  disabled={updateCostMutation.isPending || costEditConflict || reloadingCost}
                >
                  {updateCostMutation.isPending ? "Saving..." : "Save Changes"}
                </Button>
              </div>
            </fieldset>
          )}
        </DialogContent>
      </Dialog>

      {/* ═══════ Add Invoice Modal (vendor picker → invoice preview) ═══════ */}
      <AddInvoiceFromCostsModal
        key={`${user?.id ?? "signed-out"}:${shipmentId}`}
        open={showAddInvoiceModal}
        onOpenChange={setShowAddInvoiceModal}
        shipmentId={shipmentId!}
        sourceVerified={shipmentBillingReadVerified}
        invoiceHref={invoiceId => procurementNavigation.childHref(`/ap-invoices/${invoiceId}`)}
      />

      {/* ═══════ Quick Add Vendor Dialog ═══════ */}
      <Dialog open={showNewVendorDialog} onOpenChange={setShowNewVendorDialog}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Add New Vendor</DialogTitle>
            <DialogDescription>Create a vendor to use for this shipment cost or invoice.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Code *</Label>
                <Input
                  value={newVendor.code}
                  onChange={(e) => setNewVendor((prev) => ({ ...prev, code: e.target.value.toUpperCase() }))}
                  placeholder="e.g. MAERSK"
                  className="h-10 font-mono"
                />
              </div>
              <div className="space-y-2">
                <Label>Name *</Label>
                <Input
                  value={newVendor.name}
                  onChange={(e) => setNewVendor((prev) => ({ ...prev, name: e.target.value }))}
                  placeholder="Vendor name"
                  className="h-10"
                />
              </div>
            </div>
            <div className="grid grid-cols-3 gap-4">
              <div className="space-y-2">
                <Label>Contact Name</Label>
                <Input
                  value={newVendor.contactName}
                  onChange={(e) => setNewVendor((prev) => ({ ...prev, contactName: e.target.value }))}
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label>Email</Label>
                <Input
                  type="email"
                  value={newVendor.email}
                  onChange={(e) => setNewVendor((prev) => ({ ...prev, email: e.target.value }))}
                  className="h-10"
                />
              </div>
              <div className="space-y-2">
                <Label>Phone</Label>
                <Input
                  value={newVendor.phone}
                  onChange={(e) => setNewVendor((prev) => ({ ...prev, phone: e.target.value }))}
                  className="h-10"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Address</Label>
              <Input
                value={newVendor.address}
                onChange={(e) => setNewVendor((prev) => ({ ...prev, address: e.target.value }))}
                className="h-10"
              />
            </div>
            <div className="space-y-2">
              <Label>Notes</Label>
              <Textarea
                value={newVendor.notes}
                onChange={(e) => setNewVendor((prev) => ({ ...prev, notes: e.target.value }))}
                placeholder="Internal notes..."
                rows={2}
              />
            </div>
            <div className="flex gap-2 justify-end">
              <Button variant="outline" onClick={() => setShowNewVendorDialog(false)}>Cancel</Button>
              <Button
                onClick={() => createVendorMutation.mutate({ data: newVendor, target: newVendorTarget })}
                disabled={!newVendor.code || !newVendor.name || createVendorMutation.isPending}
              >
                {createVendorMutation.isPending ? "Creating..." : "Create Vendor"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {lineActions.dialogs}
      {useAuditedMeasurementCorrection && <ShipmentMeasurementCorrection key={`measurements-${shipment.id}`} shipmentId={shipment.id}
        hideTrigger open={showMeasurementCorrection} onOpenChange={setShowMeasurementCorrection} />}
      <ShipmentReceiptPackResolutionDialog
        open={delivery.allowed && !!shipmentReceiptPackResolution}
        onOpenChange={(open) => {
          if (!open) setShipmentReceiptPackResolution(null);
        }}
        resolution={shipmentReceiptPackResolution}
        creating={creatingShipmentReceipt}
        refreshing={checkingShipmentReceiptPacks}
        onCreateReceipt={createPendingShipmentReceipt}
        onRefresh={refreshShipmentReceiptPackResolution}
        onOpenCatalog={openReceiptVariantSetup}
      />


      <Dialog open={poPickerOpen} onOpenChange={setPoPickerOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Receive shipment — choose a PO</DialogTitle>
            <DialogDescription>
              Choose one purchase order or combine orders that arrived on the same delivery.
            </DialogDescription>
          </DialogHeader>
          {delivery.allowed && <Button className="min-h-11" onClick={() =>
            navigate(procurementListChildHref(`/shipments/${shipmentId}`, searchStr, `/receiving?shipmentId=${shipmentId}`))}>
            Combine orders in one receipt
          </Button>}
          {loadingShipmentPoReceiveOptions ? (
            <div className="py-6 text-center text-sm text-muted-foreground">Loading PO breakdown…</div>
          ) : (
            <div className="space-y-3">
              {(shipmentPoReceiveOptions?.purchaseOrders ?? []).map((option: any) => {
                const { fullyReceived, text: coverageLabel } = shipmentReceiveCoverageLabel(option);
                return (
                  <div key={option.purchaseOrderId} data-testid={`shipment-receive-option-${option.purchaseOrderId}`} className="flex flex-col items-start justify-between gap-3 rounded-md border p-3 sm:flex-row sm:items-center">
                    <div className="min-w-0">
                      <div className="font-medium truncate">{option.poNumber ?? `PO #${option.purchaseOrderId}`}</div>
                      <div className="text-sm text-muted-foreground">
                        {option.lineCount} line{option.lineCount === 1 ? "" : "s"} ·{" "}
                        {coverageLabel}
                      </div>
                      {!fullyReceived && option.reason && (
                        <div className="text-xs text-muted-foreground mt-1">{option.reason}</div>
                      )}
                      <ShipmentCustodyReceiptLinks coverage={option} />
                    </div>
                    {fullyReceived ? (
                      <Badge variant="outline" className="text-green-600 border-green-300 shrink-0">
                        <CheckCircle className="h-3 w-3 mr-1" /> Received
                      </Badge>
                    ) : option.action === "open_existing_receipt" && option.existingReceiptId ? (
                      <Button
                        variant="outline"
                        size="sm"
                        className="shrink-0"
                        onClick={() => {
                          setPoPickerOpen(false);
                          navigate(procurementNavigation.childHref(`/receiving?open=${option.existingReceiptId}`));
                        }}
                      >
                        Open receipt
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        className="shrink-0"
                        disabled={!delivery.allowed || !option.receivable || checkingShipmentReceiptPacks || creatingShipmentReceipt}
                        onClick={async () => {
                          setPoPickerOpen(false);
                          await checkAndCreateReceiptForShipment({
                            shipmentId: option.shipmentId,
                            purchaseOrderId: option.purchaseOrderId,
                          });
                        }}
                      >
                        <Truck className="h-4 w-4 mr-1" /> Receive
                      </Button>
                    )}
                  </div>
                );
              })}
              {(shipmentPoReceiveOptions?.unlinkedLineCount ?? 0) > 0 && (
                <div className="text-xs text-destructive">
                  {shipmentPoReceiveOptions.unlinkedLineCount} positive line(s) have no PO link and are not receivable
                  from this shipment. Link them to a PO first.
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
