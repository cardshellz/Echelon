import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Archive,
  Ban,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  DollarSign,
  FlaskConical,
  PauseCircle,
  PlayCircle,
  RotateCcw,
  Search,
  ShieldAlert,
  Users,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import {
  createDropshipIdempotencyKey,
  fetchJson,
  formatStatus,
  postJson,
  queryErrorMessage,
} from "@/lib/dropship-ops-surface";
import {
  CatalogMetric,
  subscriptionStatusLabel,
  subscriptionStatusTone,
} from "./dropship-admin-shared";

type VendorStatusFilter =
  | "all"
  | "onboarding"
  | "active"
  | "paused"
  | "lapsed"
  | "suspended"
  | "closed";

type LifecycleActionKind =
  | "pause"
  | "resume"
  | "suspend"
  | "settle_wallet"
  | "close"
  | "set_qa_test_mode"
  | "reset_test";

function requiresFinancePasswordStepUp(action: LifecycleActionKind): boolean {
  return (
    action === "settle_wallet"
    || action === "close"
    || action === "set_qa_test_mode"
    || action === "reset_test"
  );
}

type SettlementMethodOption =
  | "stripe_refund"
  | "split_stripe_and_external"
  | "external_payout";

interface AdminWalletSettlementPreviewSlice {
  fundingLedgerEntryId: number;
  referenceType: string;
  paymentIntentId: string | null;
  rail: string | null;
  displayLabel: string | null;
  createdAt: string | null;
  settledAt: string | null;
  ageDays: number | null;
  creditedCents: number;
  ledgerCapacityCents: number;
  stripeEligibleCents: number;
  unrecoveredDepositFeeCents: number;
  plannedStripeRefundCents: number;
  plannedDeductedFeeCents: number;
  plannedNetStripeRefundCents: number;
  eligibility:
    | "eligible"
    | "expired_ach_180d"
    | "already_refunded_in_stripe"
    | "disputed_in_stripe"
    | "missing_in_stripe_mode"
    | "non_stripe_funding"
    | "inspection_failed";
  detail: string | null;
}

interface AdminWalletSettlementPreviewResponse {
  vendorId: number;
  availableBalanceCents: number;
  pendingBalanceCents: number;
  rewardsBalanceCents: number;
  stripeEligibleCashCents: number;
  externalRequiredCashCents: number;
  totalDeductedFeeCents: number;
  netPayoutToVendorCents: number;
  stripeDeductedFeeCents: number;
  netStripeRefundCents: number;
  externalDeductedFeeCents: number;
  netExternalPayoutCents: number;
  plannedAchRefundCents: number;
  plannedCardRefundCents: number;
  stripeAvailableUsdCents: number | null;
  stripePendingUsdCents: number | null;
  achBalanceShortfallCents: number;
  achCoolingHoldDaysRemaining: number;
  achCoolingHoldEndsAt: string | null;
  recommendedMethod: SettlementMethodOption;
  slices: AdminWalletSettlementPreviewSlice[];
}

interface AdminPendingWalletSettlement {
  status: "awaiting_topup" | "topup_failed";
  topupId: string;
  topupAmountCents: number;
  grossBalanceCents: number;
  deductedFeeCents: number;
  netRefundCents: number;
  expectedAvailabilityAt: string | null;
  queuedAt: string;
  lastCheckedAt: string | null;
  lastError: string | null;
}

interface AdminVendorSummaryItem {
  vendorId: number;
  memberId: string;
  businessName: string | null;
  contactName: string | null;
  email: string | null;
  status: "onboarding" | "active" | "paused" | "lapsed" | "suspended" | "closed";
  standingReason: string | null;
  pausedAt: string | null;
  entitlementStatus: string;
  listingHoldState: "released" | "held";
  isQaTestAccount: boolean;
  connectedStoreCount: number;
  totalStoreCount: number;
  activeListingCount: number;
  selectedVariantCount: number;
  inFlightOrderCount: number;
  unfundedHoldOrderCount: number;
  openRmaCount: number;
  lastShippedOrderAt: string | null;
  settlementHoldEndsAt: string | null;
  settlementHoldDaysRemaining: number;
  availableBalanceCents: number;
  pendingBalanceCents: number;
  rewardsBalanceCents: number;
  refundableCashBalanceCents: number;
  autoReloadEnabled: boolean;
  pendingWalletSettlement?: AdminPendingWalletSettlement | null;
  createdAt: string;
  updatedAt: string;
}

interface AdminVendorListResponse {
  items: AdminVendorSummaryItem[];
  total: number;
  page: number;
  limit: number;
  counts: {
    total: number;
    active: number;
    onboarding: number;
    paused: number;
    lapsed: number;
    suspended: number;
    closed: number;
  };
}

interface AdminVendorLifecycleMutationResponse {
  vendor: AdminVendorSummaryItem;
  idempotentReplay: boolean;
  action: LifecycleActionKind;
  summary: string;
  partialWarning?: string | null;
}

function formatMoney(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

function vendorStandingTone(status: AdminVendorSummaryItem["status"]): string {
  switch (status) {
    case "active":
      return "border-emerald-200 bg-emerald-50 text-emerald-800";
    case "onboarding":
      return "border-sky-200 bg-sky-50 text-sky-800";
    case "paused":
      return "border-amber-200 bg-amber-50 text-amber-900";
    case "lapsed":
      return "border-zinc-200 bg-zinc-100 text-zinc-700";
    case "suspended":
      return "border-rose-200 bg-rose-50 text-rose-800";
    case "closed":
      return "border-zinc-300 bg-zinc-200 text-zinc-800";
  }
}

export default function PartnerLifecycleOpsTab() {
  const queryClient = useQueryClient();
  const [searchInput, setSearchInput] = useState("");
  const [statusFilter, setStatusFilter] = useState<VendorStatusFilter>("all");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [appliedStatus, setAppliedStatus] = useState<VendorStatusFilter>("all");
  const [page, setPage] = useState(1);
  const limit = 25;

  const [dialogTarget, setDialogTarget] = useState<{
    vendor: AdminVendorSummaryItem;
    action: LifecycleActionKind;
  } | null>(null);
  const [reason, setReason] = useState("");
  const [resetConfirmation, setResetConfirmation] = useState("");
  const [settlementMethod, setSettlementMethod] = useState<SettlementMethodOption>("stripe_refund");
  const [userPickedMethod, setUserPickedMethod] = useState(false);
  const [allowPartialStripeOnly, setAllowPartialStripeOnly] = useState(false);
  const [waiveProcessingFee, setWaiveProcessingFee] = useState(false);
  const [externalReference, setExternalReference] = useState("");
  const [waiveReturnWindowHold, setWaiveReturnWindowHold] = useState(false);
  const [waiveAchCoolingHold, setWaiveAchCoolingHold] = useState(false);
  const [authorizeBankMandate, setAuthorizeBankMandate] = useState(true);
  const [cancelOpenTestOrdersAndRmas, setCancelOpenTestOrdersAndRmas] = useState(false);
  const [wipeTestWalletBalance, setWipeTestWalletBalance] = useState(false);
  const [adminPassword, setAdminPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [reconcilingVendorId, setReconcilingVendorId] = useState<number | null>(null);
  const [feedback, setFeedback] = useState("");
  const [errorMessage, setErrorMessage] = useState("");

  const queryParams = new URLSearchParams();
  if (appliedStatus !== "all") queryParams.set("status", appliedStatus);
  if (appliedSearch.trim()) queryParams.set("search", appliedSearch.trim());
  queryParams.set("page", String(page));
  queryParams.set("limit", String(limit));
  const listUrl = `/api/dropship/admin/vendors?${queryParams.toString()}`;

  const vendorsQuery = useQuery({
    queryKey: [listUrl],
    queryFn: () => fetchJson<AdminVendorListResponse>(listUrl),
  });

  const settlePreviewVendorId =
    dialogTarget?.action === "settle_wallet" ? dialogTarget.vendor.vendorId : null;
  const settlementPreviewQuery = useQuery({
    queryKey: ["/api/dropship/admin/vendors/wallet-settlement-preview", settlePreviewVendorId, waiveProcessingFee],
    queryFn: () =>
      fetchJson<AdminWalletSettlementPreviewResponse>(
        `/api/dropship/admin/vendors/${settlePreviewVendorId}/wallet-settlement-preview?waiveProcessingFee=${waiveProcessingFee ? "true" : "false"}`,
      ),
    enabled: settlePreviewVendorId !== null,
  });
  const settlementPreview = settlementPreviewQuery.data ?? null;

  useEffect(() => {
    if (settlementPreview && !userPickedMethod) {
      setSettlementMethod(settlementPreview.recommendedMethod);
    }
  }, [settlementPreview, userPickedMethod]);

  const counts = vendorsQuery.data?.counts ?? {
    total: 0,
    active: 0,
    onboarding: 0,
    paused: 0,
    lapsed: 0,
    suspended: 0,
    closed: 0,
  };
  const items = vendorsQuery.data?.items ?? [];
  const total = vendorsQuery.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));

  function applyFilters() {
    setAppliedSearch(searchInput);
    setAppliedStatus(statusFilter);
    setPage(1);
  }

  function openActionDialog(vendor: AdminVendorSummaryItem, action: LifecycleActionKind) {
    setDialogTarget({ vendor, action });
    setReason(
      action === "reset_test"
        ? "Internal pre-launch QA walkthrough reset"
        : action === "set_qa_test_mode"
          ? vendor.isQaTestAccount
            ? "Lock QA test mode on account"
            : "Designate internal pre-launch QA test account"
          : "",
    );
    setResetConfirmation("");
    setSettlementMethod("stripe_refund");
    setUserPickedMethod(false);
    setAllowPartialStripeOnly(false);
    setWaiveProcessingFee(false);
    setExternalReference("");
    setWaiveReturnWindowHold(false);
    setWaiveAchCoolingHold(false);
    setAuthorizeBankMandate(true);
    setCancelOpenTestOrdersAndRmas(
      action === "reset_test" && (vendor.inFlightOrderCount > 0 || vendor.openRmaCount > 0),
    );
    setWipeTestWalletBalance(
      action === "reset_test" && (vendor.refundableCashBalanceCents > 0 || vendor.rewardsBalanceCents > 0),
    );
    setAdminPassword("");
    setErrorMessage("");
  }

  async function checkQueuedSettlementNow(vendorId: number) {
    setReconcilingVendorId(vendorId);
    setErrorMessage("");
    setFeedback("");
    try {
      const res = await postJson<{
        settledQueuedCount: number;
        stillPendingCount: number;
        failedTopupCount: number;
      }>(`/api/dropship/admin/vendors/${vendorId}/reconcile-queued-settlement`, {});
      await Promise.all([
        vendorsQuery.refetch(),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/admin/wallets"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/admin/audit-events"] }),
      ]);
      if (res.settledQueuedCount > 0) {
        setFeedback(`Partner #${vendorId} queued Stripe refund completed and wallet settled to $0.00.`);
      } else if (res.failedTopupCount > 0) {
        setErrorMessage(`Partner #${vendorId} bank transfer into Stripe failed — open Settle Wallet to inspect and retry.`);
      } else {
        setFeedback(`Partner #${vendorId} bank transfer into Stripe is still clearing; Echelon will issue the refund automatically as soon as it lands.`);
      }
    } catch (caught) {
      setErrorMessage(queryErrorMessage(caught, "Failed to check queued settlement status."));
    } finally {
      setReconcilingVendorId(null);
    }
  }

  async function submitLifecycleAction() {
    if (!dialogTarget) return;
    const trimmedReason = reason.trim();
    if (trimmedReason.length < 3) {
      setErrorMessage("Enter a brief reason (at least 3 characters) for the audit log.");
      return;
    }
    if (dialogTarget.action === "reset_test" && resetConfirmation.trim() !== "RESET") {
      setErrorMessage("Type RESET in all caps to confirm resetting this internal test account.");
      return;
    }
    if (
      dialogTarget.action === "settle_wallet"
      && dialogTarget.vendor.refundableCashBalanceCents > 0
      && (settlementMethod === "external_payout" || settlementMethod === "split_stripe_and_external")
      && !externalReference.trim()
    ) {
      setErrorMessage("Enter the external payout reference (ACH / wire / check / USDC tx hash).");
      return;
    }
    const needsStepUp = requiresFinancePasswordStepUp(dialogTarget.action);
    if (needsStepUp && !adminPassword.trim()) {
      setErrorMessage("Enter your Echelon admin password to authorize this financial or QA test action.");
      return;
    }

    setSubmitting(true);
    setErrorMessage("");
    setFeedback("");
    try {
      const endpointMap: Record<LifecycleActionKind, string> = {
        pause: "pause",
        resume: "resume",
        suspend: "suspend",
        settle_wallet: "settle-wallet",
        close: "close",
        set_qa_test_mode: "qa-test-mode",
        reset_test: "reset-test",
      };
      const endpointAction = endpointMap[dialogTarget.action];
      const body: Record<string, unknown> = {
        reason: trimmedReason,
        idempotencyKey: createDropshipIdempotencyKey(`vendor-${dialogTarget.action}`),
      };
      if (dialogTarget.action === "reset_test") {
        body.confirmation = "RESET";
        body.cancelOpenTestOrdersAndRmas = cancelOpenTestOrdersAndRmas;
        body.wipeTestWalletBalance = wipeTestWalletBalance;
      } else if (dialogTarget.action === "set_qa_test_mode") {
        body.enabled = !dialogTarget.vendor.isQaTestAccount;
      } else if (dialogTarget.action === "settle_wallet") {
        if ((settlementPreview?.achBalanceShortfallCents ?? 0) > 0 && !authorizeBankMandate) {
          setErrorMessage(
            "Keep the Stripe bank debit authorization checked so Echelon can pull the shortfall from Card Shellz's payout bank automatically.",
          );
          setSubmitting(false);
          return;
        }
        body.method = settlementMethod;
        if (
          (settlementMethod === "external_payout" || settlementMethod === "split_stripe_and_external")
          && externalReference.trim()
        ) {
          body.externalReference = externalReference.trim();
        }
        if (settlementMethod === "stripe_refund" && allowPartialStripeOnly) {
          body.allowPartialStripeOnly = true;
        }
        body.waiveProcessingFee = waiveProcessingFee;
        body.waiveReturnWindowHold = waiveReturnWindowHold;
        body.waiveAchCoolingHold = waiveAchCoolingHold;
        body.authorizeBankMandate = authorizeBankMandate;
      } else if (dialogTarget.action === "close") {
        body.waiveReturnWindowHold = waiveReturnWindowHold;
      }

      const response = await postJson<AdminVendorLifecycleMutationResponse>(
        `/api/dropship/admin/vendors/${dialogTarget.vendor.vendorId}/${endpointAction}`,
        body,
        needsStepUp
          ? { headers: { "X-Dropship-Admin-Password": adminPassword } }
          : undefined,
      );
      setAdminPassword("");
      setFeedback(response.summary);
      setDialogTarget(null);
      await Promise.all([
        vendorsQuery.refetch(),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/admin/ops/overview"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/admin/store-connections"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/admin/audit-events"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/admin/wallets"] }),
      ]);
    } catch (caught) {
      setErrorMessage(
        queryErrorMessage(caught, "Partner lifecycle action failed."),
      );
    } finally {
      setSubmitting(false);
    }
  }

  const actionMeta = dialogTarget ? describeActionDialog(dialogTarget.action, dialogTarget.vendor) : null;

  return (
    <div className="space-y-5">
      {(vendorsQuery.error || errorMessage) && !dialogTarget && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>
            {errorMessage ||
              queryErrorMessage(vendorsQuery.error, "Failed to load partner accounts.")}
          </AlertDescription>
        </Alert>
      )}

      {feedback && (
        <Alert className="border-emerald-200 bg-emerald-50 text-emerald-900">
          <CheckCircle2 className="h-4 w-4" />
          <AlertDescription>{feedback}</AlertDescription>
        </Alert>
      )}

      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        <CatalogMetric
          icon={<Users className="h-4 w-4" />}
          label="Total partners"
          value={String(counts.total)}
        />
        <CatalogMetric
          icon={<CheckCircle2 className="h-4 w-4" />}
          label="Active / Onboarding"
          value={`${counts.active} active · ${counts.onboarding} setup`}
        />
        <CatalogMetric
          icon={<PauseCircle className="h-4 w-4" />}
          label="Paused / Lapsed"
          value={`${counts.paused} paused · ${counts.lapsed} lapsed`}
        />
        <CatalogMetric
          icon={<ShieldAlert className="h-4 w-4" />}
          label="Suspended / Closed"
          value={`${counts.suspended} suspended · ${counts.closed} closed`}
        />
      </div>

      <section className="rounded-md border bg-card p-4">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <h2 className="text-lg font-semibold">Partner account lifecycle</h2>
            <p className="text-sm text-muted-foreground">
              Manage `.ops` seller standing, 30-day post-shipment wallet settlement & cash refunds, suspension for cause, permanent closure, and fenced QA test resets. Financial and fulfillment ledgers are always preserved immutably.
            </p>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative min-w-0 sm:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="pl-9"
                placeholder="Search email, name, member ID, #id"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") applyFilters();
                }}
              />
            </div>
            <Select
              value={statusFilter}
              onValueChange={(val) => {
                const next = val as VendorStatusFilter;
                setStatusFilter(next);
                setAppliedStatus(next);
                setPage(1);
              }}
            >
              <SelectTrigger className="sm:w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All standings</SelectItem>
                <SelectItem value="onboarding">Onboarding</SelectItem>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="paused">Paused</SelectItem>
                <SelectItem value="lapsed">Lapsed</SelectItem>
                <SelectItem value="suspended">Suspended</SelectItem>
                <SelectItem value="closed">Closed</SelectItem>
              </SelectContent>
            </Select>
            <Button
              type="button"
              className="gap-2 bg-[#C060E0] hover:bg-[#a94bc9]"
              onClick={applyFilters}
            >
              Filter
            </Button>
          </div>
        </div>

        {vendorsQuery.isLoading ? (
          <div className="mt-4 space-y-2">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : items.length === 0 ? (
          <Empty className="mt-4 rounded-md border border-dashed p-8">
            <EmptyMedia variant="icon">
              <Users />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>No partner accounts found</EmptyTitle>
              <EmptyDescription>
                No `.ops` partner accounts match the current filter.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="mt-4 rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Partner</TableHead>
                  <TableHead>Standing</TableHead>
                  <TableHead>Membership</TableHead>
                  <TableHead>Stores & Catalog</TableHead>
                  <TableHead>Orders & Wallet</TableHead>
                  <TableHead className="text-right">Lifecycle Controls</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((vendor) => {
                  const canPause =
                    vendor.status !== "paused" &&
                    vendor.status !== "suspended" &&
                    vendor.status !== "closed";
                  const canResume =
                    vendor.status === "paused" || vendor.status === "suspended";
                  const canSuspend =
                    vendor.status !== "suspended" && vendor.status !== "closed";
                  const canSettleWallet =
                    vendor.status !== "closed" &&
                    (vendor.refundableCashBalanceCents > 0 || vendor.rewardsBalanceCents > 0);
                  const canClose = vendor.status !== "closed";

                  return (
                    <TableRow key={vendor.vendorId}>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5 font-medium">
                          <span>
                            {vendor.businessName || vendor.contactName || vendor.email || `Partner #${vendor.vendorId}`}
                          </span>
                          {vendor.isQaTestAccount && (
                            <Badge
                              variant="outline"
                              className="border-amber-300 bg-amber-50 text-[10px] text-amber-900"
                            >
                              QA Test
                            </Badge>
                          )}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {vendor.email || "No email"} · Partner #{vendor.vendorId}
                        </div>
                        <div className="font-mono text-[11px] text-muted-foreground">
                          Member: {vendor.memberId}
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant="outline"
                          className={vendorStandingTone(vendor.status)}
                        >
                          {formatStatus(vendor.status)}
                        </Badge>
                        {vendor.standingReason && (
                          <div className="mt-1 text-xs text-amber-800">
                            Reason: {formatStatus(vendor.standingReason)}
                          </div>
                        )}
                        <div className="mt-0.5 text-xs text-muted-foreground">
                          Stock hold: {vendor.listingHoldState === "held" ? "Held at 0" : "Released"}
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant="outline"
                          className={subscriptionStatusTone(vendor.entitlementStatus)}
                        >
                          {subscriptionStatusLabel(vendor.entitlementStatus)}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs">
                        <div>
                          <strong>{vendor.connectedStoreCount}</strong>/{vendor.totalStoreCount} store(s) connected
                        </div>
                        <div className="text-muted-foreground">
                          {vendor.activeListingCount} active listing(s) · {vendor.selectedVariantCount} picked SKU(s)
                        </div>
                      </TableCell>
                      <TableCell className="text-xs">
                        <div>
                          Cash: <strong>{formatMoney(vendor.refundableCashBalanceCents)}</strong>
                          {vendor.pendingBalanceCents > 0 && (
                            <span className="text-amber-800">
                              {" "}· {formatMoney(vendor.pendingBalanceCents)} pending
                            </span>
                          )}
                          {vendor.rewardsBalanceCents > 0 && (
                            <span className="text-muted-foreground">
                              {" "}· {formatMoney(vendor.rewardsBalanceCents)} non-cash pts
                            </span>
                          )}
                        </div>
                        <div className="text-muted-foreground">
                          {vendor.inFlightOrderCount} in-flight
                          {vendor.unfundedHoldOrderCount > 0
                            ? ` (${vendor.unfundedHoldOrderCount} unfunded hold)`
                            : ""}{" "}
                          · {vendor.openRmaCount} open RMA(s) · Autopay {vendor.autoReloadEnabled ? "ON" : "OFF"}
                        </div>
                        {vendor.settlementHoldDaysRemaining > 0 && (
                          <div className="mt-0.5 flex items-center gap-1 text-[11px] text-amber-800">
                            <Clock className="h-3 w-3" />
                            30d return hold: {vendor.settlementHoldDaysRemaining}d remaining
                          </div>
                        )}
                        {vendor.pendingWalletSettlement?.status === "awaiting_topup" && (
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 rounded border bg-muted/40 px-2 py-1 text-xs">
                            <span>
                              Auto-refund queued: {formatMoney(vendor.pendingWalletSettlement.netRefundCents)} transferring via Stripe
                              {vendor.pendingWalletSettlement.expectedAvailabilityAt
                                ? ` (ETA ${vendor.pendingWalletSettlement.expectedAvailabilityAt.slice(0, 10)})`
                                : ""}
                            </span>
                            <Button
                              type="button"
                              variant="link"
                              size="sm"
                              disabled={reconcilingVendorId === vendor.vendorId}
                              onClick={() => checkQueuedSettlementNow(vendor.vendorId)}
                              className="h-auto p-0 text-xs font-semibold"
                            >
                              {reconcilingVendorId === vendor.vendorId ? "Checking..." : "Check now"}
                            </Button>
                          </div>
                        )}
                        {vendor.pendingWalletSettlement?.status === "topup_failed" && (
                          <div className="mt-1 rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-xs text-destructive">
                            Stripe bank pull failed: {vendor.pendingWalletSettlement.lastError || "Click Settle Wallet to retry."}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap justify-end gap-1.5">
                          {canPause && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-8 gap-1"
                              onClick={() => openActionDialog(vendor, "pause")}
                              data-testid={`vendor-pause-${vendor.vendorId}`}
                            >
                              <PauseCircle className="h-3.5 w-3.5" />
                              Pause
                            </Button>
                          )}
                          {canResume && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-8 gap-1 border-emerald-300 text-emerald-800 hover:bg-emerald-50"
                              onClick={() => openActionDialog(vendor, "resume")}
                              data-testid={`vendor-resume-${vendor.vendorId}`}
                            >
                              <PlayCircle className="h-3.5 w-3.5" />
                              Resume
                            </Button>
                          )}
                          {canSuspend && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-8 gap-1 border-rose-200 text-rose-700 hover:bg-rose-50"
                              onClick={() => openActionDialog(vendor, "suspend")}
                              data-testid={`vendor-suspend-${vendor.vendorId}`}
                            >
                              <Ban className="h-3.5 w-3.5" />
                              Suspend
                            </Button>
                          )}
                          {canSettleWallet && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-8 gap-1 border-sky-300 text-sky-900 hover:bg-sky-50"
                              onClick={() => openActionDialog(vendor, "settle_wallet")}
                              data-testid={`vendor-settle-wallet-${vendor.vendorId}`}
                            >
                              <DollarSign className="h-3.5 w-3.5" />
                              Settle Wallet
                            </Button>
                          )}
                          {canClose && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-8 gap-1"
                              onClick={() => openActionDialog(vendor, "close")}
                              data-testid={`vendor-close-${vendor.vendorId}`}
                            >
                              <Archive className="h-3.5 w-3.5" />
                              Close
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-8 gap-1 border-zinc-300 text-zinc-700"
                            onClick={() => openActionDialog(vendor, "set_qa_test_mode")}
                            data-testid={`vendor-qa-mode-${vendor.vendorId}`}
                          >
                            <FlaskConical className="h-3.5 w-3.5" />
                            {vendor.isQaTestAccount ? "QA Mode: ON" : "QA Mode"}
                          </Button>
                          {vendor.isQaTestAccount && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-8 gap-1 border-amber-300 bg-amber-50/50 text-amber-900 hover:bg-amber-100"
                              onClick={() => openActionDialog(vendor, "reset_test")}
                              data-testid={`vendor-reset-test-${vendor.vendorId}`}
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              Reset Test (QA)
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>

            <div className="flex items-center justify-between border-t px-3 py-3 text-sm text-muted-foreground">
              <span>
                Page {page} of {totalPages} ({total} partner{total === 1 ? "" : "s"})
              </span>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft className="h-4 w-4" />
                  Previous
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  Next
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </div>
            </div>
          </div>
        )}
      </section>

      <Dialog
        open={dialogTarget !== null}
        onOpenChange={(open) => {
          if (!open && !submitting) {
            setDialogTarget(null);
            setErrorMessage("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{actionMeta?.title}</DialogTitle>
            <DialogDescription>{actionMeta?.description}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {errorMessage && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>{errorMessage}</AlertDescription>
              </Alert>
            )}

            {actionMeta?.warning && (
              <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                {actionMeta.warning}
              </div>
            )}

            {dialogTarget?.action === "settle_wallet" && (
              <div className="space-y-3 rounded-md border bg-muted/30 p-3 text-xs">
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <div className="text-muted-foreground">Wallet Cash Balance</div>
                    <div className="text-sm font-semibold">
                      {formatMoney(dialogTarget.vendor.refundableCashBalanceCents)}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Less Stripe Fee</div>
                    <div className="text-sm font-semibold text-amber-800">
                      {settlementPreview
                        ? `-${formatMoney(settlementPreview.totalDeductedFeeCents)}`
                        : "—"}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Net Refund to Vendor</div>
                    <div className="text-sm font-semibold text-emerald-700">
                      {settlementPreview
                        ? formatMoney(settlementPreview.netPayoutToVendorCents)
                        : formatMoney(dialogTarget.vendor.refundableCashBalanceCents)}
                    </div>
                  </div>
                </div>

                {dialogTarget.vendor.rewardsBalanceCents > 0 && (
                  <div className="text-[11px] text-muted-foreground">
                    Non-cash promotional rewards forfeited at closure:{" "}
                    <strong>{formatMoney(dialogTarget.vendor.rewardsBalanceCents)}</strong>
                  </div>
                )}

                {settlementPreviewQuery.isLoading && (
                  <div className="rounded border bg-background p-2 text-muted-foreground">
                    Checking Stripe deposits, processing fees, and Stripe balance...
                  </div>
                )}

                {settlementPreview && dialogTarget.vendor.refundableCashBalanceCents > 0 && (
                  <div className="space-y-2 rounded border bg-background p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 font-medium">
                      <span>
                        Sendable via Stripe:&nbsp;
                        <strong className="text-emerald-700">
                          {formatMoney(settlementPreview.netStripeRefundCents)}
                        </strong>
                        {settlementPreview.stripeDeductedFeeCents > 0 && (
                          <span className="text-[11px] font-normal text-muted-foreground">
                            {" "}({formatMoney(settlementPreview.stripeDeductedFeeCents)} fee deducted)
                          </span>
                        )}
                      </span>
                      {settlementPreview.externalRequiredCashCents > 0 && (
                        <span>
                          External payout:&nbsp;
                          <strong className="text-amber-800">
                            {formatMoney(settlementPreview.netExternalPayoutCents)}
                          </strong>
                        </span>
                      )}
                    </div>

                    {settlementPreview.slices.length > 0 && (
                      <div className="max-h-28 space-y-1 overflow-y-auto border-t pt-1.5 text-[11px]">
                        {settlementPreview.slices.map((s) => (
                          <div key={s.fundingLedgerEntryId} className="flex flex-col gap-0.5 border-b pb-1 last:border-b-0 last:pb-0">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate font-medium">
                                {s.displayLabel || s.paymentIntentId || s.referenceType}
                                {s.rail ? ` (${s.rail === "stripe_ach" ? "ACH" : s.rail === "stripe_card" ? "Card" : s.rail})` : ""}
                                {s.ageDays !== null ? ` · ${s.ageDays}d old` : ""}
                              </span>
                              <span className={s.eligibility === "eligible" ? "text-emerald-700" : "text-amber-800"}>
                                {s.eligibility === "eligible"
                                  ? s.plannedDeductedFeeCents > 0
                                    ? `${formatMoney(s.plannedNetStripeRefundCents)} net (-${formatMoney(s.plannedDeductedFeeCents)} fee)`
                                    : `${formatMoney(s.plannedNetStripeRefundCents)} net`
                                  : s.eligibility === "expired_ach_180d"
                                    ? "Over 180d (External payout)"
                                    : s.eligibility === "already_refunded_in_stripe"
                                      ? "Already refunded in Stripe"
                                      : "External payout"}
                              </span>
                            </div>
                            {s.detail && <div className="text-[10px] text-muted-foreground">{s.detail}</div>}
                          </div>
                        ))}
                      </div>
                    )}

                    {(settlementPreview.totalDeductedFeeCents > 0 || waiveProcessingFee) && (
                      <div className="flex items-start gap-2 rounded border border-zinc-200 bg-zinc-50 p-2 text-[11px]">
                        <Checkbox
                          id="waive-processing-fee"
                          checked={waiveProcessingFee}
                          onCheckedChange={(checked) => setWaiveProcessingFee(checked === true)}
                        />
                        <label htmlFor="waive-processing-fee" className="cursor-pointer leading-snug">
                          Waive Stripe processing fee deduction (Card Shellz absorbs the fee instead of deducting it from the vendor&apos;s balance)
                        </label>
                      </div>
                    )}

                    {settlementPreview.plannedAchRefundCents > 0
                      && settlementPreview.stripeAvailableUsdCents !== null
                      && settlementPreview.achBalanceShortfallCents > 0 && (
                        <div className="space-y-2 rounded border bg-muted/40 p-2.5 text-xs">
                          <div className="font-semibold">
                            Automatic Bank Pull &amp; Refund ({formatMoney(settlementPreview.achBalanceShortfallCents)} needed in Stripe)
                          </div>
                          <div className="text-muted-foreground">
                            Your settled Stripe balance is currently{" "}
                            <strong className="text-foreground">{formatMoney(settlementPreview.stripeAvailableUsdCents)}</strong>. Clicking{" "}
                            <strong className="text-foreground">Settle &amp; Refund Wallet</strong> will automatically pull{" "}
                            <strong className="text-foreground">{formatMoney(settlementPreview.achBalanceShortfallCents)}</strong> from Card Shellz&apos;s payout bank into Stripe and automatically refund{" "}
                            <strong className="text-foreground">{formatMoney(settlementPreview.netStripeRefundCents)}</strong> to the vendor (closing the wallet to $0.00) as soon as that bank transfer clears.
                          </div>
                          <div className="flex items-start gap-2 rounded border bg-background p-2">
                            <Checkbox
                              id="authorize-stripe-bank-mandate"
                              checked={authorizeBankMandate}
                              onCheckedChange={(checked) => setAuthorizeBankMandate(checked === true)}
                            />
                            <Label htmlFor="authorize-stripe-bank-mandate" className="cursor-pointer text-xs font-normal leading-snug">
                              Authorize Stripe ACH debit on Card Shellz&apos;s payout bank account to fund this vendor refund automatically
                            </Label>
                          </div>
                        </div>
                      )}
                  </div>
                )}

                {dialogTarget.vendor.refundableCashBalanceCents > 0
                  && (settlementPreview?.externalRequiredCashCents ?? 0) > 0 && (
                  <div className="space-y-2 pt-1">
                    <Label className="text-xs font-medium" htmlFor="wallet-settlement-method">
                      How to pay the non-Stripe / &gt;180-day portion
                    </Label>
                    <Select
                      value={settlementMethod}
                      onValueChange={(v) => {
                        setUserPickedMethod(true);
                        setSettlementMethod(v as SettlementMethodOption);
                      }}
                    >
                      <SelectTrigger id="wallet-settlement-method">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(settlementPreview?.stripeEligibleCashCents ?? 0) > 0 && (
                          <SelectItem value="split_stripe_and_external">
                            Split: {formatMoney(settlementPreview!.netStripeRefundCents)} via Stripe +{" "}
                            {formatMoney(settlementPreview!.netExternalPayoutCents)} External Payout
                          </SelectItem>
                        )}
                        {(settlementPreview?.stripeEligibleCashCents ?? 0) > 0 && (
                          <SelectItem value="stripe_refund">
                            Send eligible {formatMoney(settlementPreview!.netStripeRefundCents)} via Stripe first
                          </SelectItem>
                        )}
                        <SelectItem value="external_payout">
                          Record external payout (USDC / &gt;180-day bank wire)
                        </SelectItem>
                      </SelectContent>
                    </Select>

                    {settlementMethod === "stripe_refund"
                      && (settlementPreview?.stripeEligibleCashCents ?? 0) > 0
                      && (settlementPreview?.externalRequiredCashCents ?? 0) > 0 && (
                        <div className="flex items-start gap-2 rounded border bg-muted/40 p-2 text-xs">
                          <Checkbox
                            id="allow-partial-stripe-only"
                            checked={allowPartialStripeOnly}
                            onCheckedChange={(checked) => setAllowPartialStripeOnly(checked === true)}
                          />
                          <Label htmlFor="allow-partial-stripe-only" className="cursor-pointer text-xs font-normal leading-snug">
                            <strong>
                              Send {formatMoney(settlementPreview!.netStripeRefundCents)} via Stripe right now
                            </strong>{" "}
                            and leave {formatMoney(settlementPreview!.externalRequiredCashCents)} in the wallet until you send the external payout.
                          </Label>
                        </div>
                      )}

                    {(settlementMethod === "external_payout" || settlementMethod === "split_stripe_and_external") && (
                      <div className="space-y-1">
                        <label className="text-xs font-medium" htmlFor="wallet-external-ref">
                          External payout reference *
                          {settlementPreview
                            ? ` (pay vendor ${formatMoney(
                                settlementMethod === "split_stripe_and_external"
                                  ? settlementPreview.netExternalPayoutCents
                                  : settlementPreview.netPayoutToVendorCents,
                              )})`
                            : ""}
                        </label>
                        <Input
                          id="wallet-external-ref"
                          value={externalReference}
                          onChange={(e) => setExternalReference(e.target.value)}
                          placeholder="e.g. ach_20261214_01, check_1042, or 0x..."
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {dialogTarget?.action === "settle_wallet"
              && (settlementPreview?.achCoolingHoldDaysRemaining ?? 0) > 0 && (
                <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50/70 p-3 text-xs text-amber-950">
                  <Checkbox
                    id="waive-ach-cooling-hold"
                    checked={waiveAchCoolingHold}
                    onCheckedChange={(checked) => setWaiveAchCoolingHold(checked === true)}
                  />
                  <label htmlFor="waive-ach-cooling-hold" className="cursor-pointer leading-snug">
                    <strong>Waive 14-day newly-settled ACH deposit return hold early</strong> (
                    {settlementPreview!.achCoolingHoldDaysRemaining} day(s) remaining until{" "}
                    {settlementPreview!.achCoolingHoldEndsAt?.slice(0, 10) ?? "expiry"}). Prevents double-crediting if the customer&apos;s bank returns a recent ACH debit.
                  </label>
                </div>
              )}

            {(dialogTarget?.action === "settle_wallet" || dialogTarget?.action === "close")
              && (dialogTarget.vendor.settlementHoldDaysRemaining ?? 0) > 0 && (
                <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50/70 p-3 text-xs text-amber-950">
                  <Checkbox
                    id="waive-return-hold"
                    checked={waiveReturnWindowHold}
                    onCheckedChange={(checked) => setWaiveReturnWindowHold(checked === true)}
                  />
                  <label htmlFor="waive-return-hold" className="cursor-pointer leading-snug">
                    <strong>Waive 30-day post-shipment buyer return hold early</strong> (
                    {dialogTarget.vendor.settlementHoldDaysRemaining} day(s) remaining until{" "}
                    {dialogTarget.vendor.settlementHoldEndsAt?.slice(0, 10) ?? "expiry"}). Only check this if you accept post-closure return/chargeback risk.
                  </label>
                </div>
              )}

            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="vendor-lifecycle-reason">
                Audit reason *
              </label>
              <Textarea
                id="vendor-lifecycle-reason"
                rows={3}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Recorded permanently in the Dropship Audit Log..."
              />
            </div>

            {dialogTarget?.action === "reset_test" && (
              <div className="space-y-3">
                {(dialogTarget.vendor.inFlightOrderCount > 0 || dialogTarget.vendor.openRmaCount > 0) && (
                  <div className="flex items-start gap-2 rounded-md border bg-muted/40 p-3 text-xs">
                    <Checkbox
                      id="cancel-open-test-orders-rmas"
                      checked={cancelOpenTestOrdersAndRmas}
                      onCheckedChange={(checked) => setCancelOpenTestOrdersAndRmas(checked === true)}
                    />
                    <Label htmlFor="cancel-open-test-orders-rmas" className="cursor-pointer text-xs font-normal leading-snug">
                      <strong>
                        Cancel {dialogTarget.vendor.inFlightOrderCount} unshipped QA test order(s) &amp; close{" "}
                        {dialogTarget.vendor.openRmaCount} open test RMA(s)
                      </strong>
                      : stops any unshipped OMS/WMS test orders, refunds debited test order funds back to the wallet ledger cleanly, and closes uncredited test RMAs.
                    </Label>
                  </div>
                )}

                {(dialogTarget.vendor.refundableCashBalanceCents > 0 || dialogTarget.vendor.rewardsBalanceCents > 0) && (
                  <div className="flex items-start gap-2 rounded-md border bg-muted/40 p-3 text-xs">
                    <Checkbox
                      id="wipe-qa-test-wallet-balance"
                      checked={wipeTestWalletBalance}
                      onCheckedChange={(checked) => setWipeTestWalletBalance(checked === true)}
                    />
                    <Label htmlFor="wipe-qa-test-wallet-balance" className="cursor-pointer text-xs font-normal leading-snug">
                      <strong>
                        Also wipe remaining QA test wallet balance (
                        {formatMoney(dialogTarget.vendor.refundableCashBalanceCents)}
                        {dialogTarget.vendor.rewardsBalanceCents > 0
                          ? ` + ${formatMoney(dialogTarget.vendor.rewardsBalanceCents)} pts`
                          : ""}
                        ) to $0.00
                      </strong>{" "}
                      (no Stripe money transfer — strictly locked to internal QA Test Mode accounts; uncheck if you want to test a live Stripe refund via Settle Wallet instead).
                    </Label>
                  </div>
                )}

                <div className="space-y-1.5">
                  <label className="text-sm font-medium" htmlFor="vendor-reset-confirm">
                    Type <span className="font-mono font-bold">RESET</span> to confirm internal QA wipe *
                  </label>
                  <Input
                    id="vendor-reset-confirm"
                    value={resetConfirmation}
                    onChange={(e) => setResetConfirmation(e.target.value)}
                    placeholder="RESET"
                    className="font-mono"
                  />
                </div>
              </div>
            )}

            {dialogTarget && requiresFinancePasswordStepUp(dialogTarget.action) && (
              <div className="space-y-1.5 rounded-md border bg-muted/40 p-3">
                <Label className="text-sm font-medium" htmlFor="vendor-finance-step-up-password">
                  Confirm your Echelon admin password *
                </Label>
                <Input
                  id="vendor-finance-step-up-password"
                  type="password"
                  autoComplete="current-password"
                  value={adminPassword}
                  onChange={(e) => setAdminPassword(e.target.value)}
                  placeholder="Required to authorize money movement & QA controls"
                  className="bg-background"
                />
              </div>
            )}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              onClick={() => setDialogTarget(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant={actionMeta?.destructive ? "destructive" : "default"}
              disabled={submitting}
              onClick={submitLifecycleAction}
            >
              {submitting ? "Applying..." : actionMeta?.confirmLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function describeActionDialog(
  action: LifecycleActionKind,
  vendor: AdminVendorSummaryItem,
): {
  title: string;
  description: string;
  warning: string | null;
  confirmLabel: string;
  destructive: boolean;
} {
  const label = vendor.email || vendor.businessName || `Partner #${vendor.vendorId}`;
  switch (action) {
    case "pause":
      return {
        title: `Operator Pause — ${label}`,
        description:
          "Places this partner on temporary operator hold. Live eBay listings are held at quantity 0 (preserving listing SEO and sales history), and new listing pushes and order intake are paused until an admin resumes the account.",
        warning: null,
        confirmLabel: "Place on Operator Pause",
        destructive: false,
      };
    case "resume":
      return {
        title: `Resume Partner — ${label}`,
        description:
          "Clears the operator pause or suspension, re-enables `.ops` portal access, and restores standing based on the partner's current Shellz Club `.ops` entitlement.",
        warning:
          vendor.status === "suspended"
            ? "Note: Store OAuth tokens were revoked during suspension, so the partner will need to reconnect their eBay account after resuming."
            : null,
        confirmLabel: "Resume Partner",
        destructive: false,
      };
    case "suspend":
      return {
        title: `Suspend Account (For Cause) — ${label}`,
        description:
          "Immediately suspends this partner account, revokes stored eBay/Shopify OAuth tokens, disables wallet auto-reload, locks `.ops` portal login, holds stock at 0, and rejects any unfunded payment-hold order intakes while allowing already-funded warehouse orders to finish shipping.",
        warning:
          vendor.unfundedHoldOrderCount > 0
            ? `${vendor.unfundedHoldOrderCount} unfunded payment-hold order(s) will be rejected immediately. Prepaid wallet cash remains held during the 30-day post-shipment buyer return window.`
            : "Use this for fraud, chargebacks, or Terms of Service termination. Prepaid wallet cash remains held during the 30-day post-shipment buyer return window.",
        confirmLabel: "Suspend Account",
        destructive: true,
      };
    case "settle_wallet": {
      const blockers: string[] = [];
      if (vendor.status === "active") {
        blockers.push("partner standing is still Active (pause, lapse, or suspend first)");
      }
      if (vendor.inFlightOrderCount > 0) {
        blockers.push(`${vendor.inFlightOrderCount} in-flight order(s)`);
      }
      if (vendor.openRmaCount > 0) {
        blockers.push(`${vendor.openRmaCount} open RMA(s)`);
      }
      if (vendor.pendingBalanceCents > 0) {
        blockers.push(`${formatMoney(vendor.pendingBalanceCents)} pending deposits`);
      }
      return {
        title: `Settle & Refund Prepaid Wallet — ${label}`,
        description:
          "Settles 100% of remaining wallet cash after all warehouse orders, RMAs, and the 30-day post-shipment buyer return window have cleared, deducting any non-refundable Stripe processing fees from the refund payout so the wallet closes cleanly at $0.00.",
        warning:
          blockers.length > 0
            ? `Settlement currently blocked until cleared: ${blockers.join(", ")}.`
            : "Non-refundable Stripe processing fees on refunded deposits are automatically deducted from the vendor's refund payout.",
        confirmLabel: "Settle & Refund Wallet",
        destructive: false,
      };
    }
    case "close": {
      const blockers: string[] = [];
      if (vendor.inFlightOrderCount > 0) {
        blockers.push(`${vendor.inFlightOrderCount} in-flight order(s)`);
      }
      if (vendor.openRmaCount > 0) {
        blockers.push(`${vendor.openRmaCount} open RMA(s)`);
      }
      if (vendor.refundableCashBalanceCents > 0 || vendor.pendingBalanceCents > 0) {
        blockers.push(
          `${formatMoney(vendor.refundableCashBalanceCents)} refundable cash / ${formatMoney(vendor.pendingBalanceCents)} pending funds (run Settle Wallet first)`,
        );
      }
      return {
        title: `Permanently Close Account — ${label}`,
        description:
          "Finalizes offboarding: revokes all marketplace tokens, archives saved payment methods, removes passkeys and active sessions, forfeits any leftover non-cash rewards points, and marks the partner permanently closed while archiving immutable wallet, order, and audit ledgers.",
        warning:
          blockers.length > 0
            ? `Closure currently blocked until settled: ${blockers.join(", ")}.`
            : "Permanent closure cannot be undone.",
        confirmLabel: "Close Account Permanently",
        destructive: true,
      };
    }
    case "set_qa_test_mode":
      return {
        title: `${vendor.isQaTestAccount ? "Disable" : "Enable"} QA Test Mode — ${label}`,
        description: vendor.isQaTestAccount
          ? "Locks 'Reset Test (QA)' on this partner so it behaves like a standard production customer account."
          : "Designates this partner as an internal QA test account, unlocking 'Reset Test (QA)' in both Echelon and Shellz Club Admin.",
        warning: vendor.isQaTestAccount
          ? null
          : "Only enable QA Test Mode on internal staff/founder test accounts — never on real external customers.",
        confirmLabel: vendor.isQaTestAccount ? "Disable QA Test Mode" : "Enable QA Test Mode",
        destructive: false,
      };
    case "reset_test":
      return {
        title: `Reset Internal Test Account — ${label}`,
        description:
          "Internal QA only: resets this partner back to Step 1 onboarding (clears catalog picks, listing policies/prices, store OAuth tokens, saved funding methods, autopay, passkeys, and active sessions) while keeping append-only financial/audit ledgers and marketplace account bindings intact so you can reconnect the exact same eBay store cleanly.",
        warning:
          "QA Test Mode stays ON after reset. Pair this with 'Reset Test Account (QA)' on the member in Shellz Club Admin if you also want to re-purchase the .ops subscription from scratch.",
        confirmLabel: "Reset Test Account",
        destructive: true,
      };
  }
}
