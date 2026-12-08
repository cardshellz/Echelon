import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Archive,
  Ban,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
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

type LifecycleActionKind = "pause" | "resume" | "suspend" | "close" | "reset_test";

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
  connectedStoreCount: number;
  totalStoreCount: number;
  activeListingCount: number;
  selectedVariantCount: number;
  inFlightOrderCount: number;
  openRmaCount: number;
  availableBalanceCents: number;
  pendingBalanceCents: number;
  rewardsBalanceCents: number;
  refundableCashBalanceCents: number;
  autoReloadEnabled: boolean;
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
  const [submitting, setSubmitting] = useState(false);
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
        : "",
    );
    setResetConfirmation("");
    setErrorMessage("");
  }

  async function submitLifecycleAction() {
    if (!dialogTarget) return;
    const trimmedReason = reason.trim();
    if (trimmedReason.length < 3) {
      setErrorMessage("Enter a brief reason (at least 3 characters) for the audit log.");
      return;
    }
    if (dialogTarget.action === "reset_test" && resetConfirmation.trim() !== "RESET") {
      setErrorMessage('Type RESET in all caps to confirm resetting this internal test account.');
      return;
    }

    setSubmitting(true);
    setErrorMessage("");
    setFeedback("");
    try {
      const endpointAction =
        dialogTarget.action === "reset_test" ? "reset-test" : dialogTarget.action;
      const body: Record<string, unknown> = {
        reason: trimmedReason,
        idempotencyKey: createDropshipIdempotencyKey(`vendor-${dialogTarget.action}`),
      };
      if (dialogTarget.action === "reset_test") {
        body.confirmation = "RESET";
      }

      const response = await postJson<AdminVendorLifecycleMutationResponse>(
        `/api/dropship/admin/vendors/${dialogTarget.vendor.vendorId}/${endpointAction}`,
        body,
      );
      setFeedback(response.summary);
      setDialogTarget(null);
      await Promise.all([
        vendorsQuery.refetch(),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/admin/ops/overview"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/admin/store-connections"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/admin/audit-events"] }),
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
              Manage `.ops` seller standing from onboarding through operator pause, suspension, permanent closure, or internal QA reset. Financial and fulfillment ledgers are always preserved immutably.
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
                  const canClose = vendor.status !== "closed";

                  return (
                    <TableRow key={vendor.vendorId}>
                      <TableCell>
                        <div className="font-medium">
                          {vendor.businessName || vendor.contactName || vendor.email || `Partner #${vendor.vendorId}`}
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
                          Wallet: <strong>{formatMoney(vendor.availableBalanceCents)}</strong>
                          {vendor.rewardsBalanceCents > 0 && (
                            <span className="text-muted-foreground">
                              {" "}({formatMoney(vendor.rewardsBalanceCents)} rewards)
                            </span>
                          )}
                        </div>
                        <div className="text-muted-foreground">
                          {vendor.inFlightOrderCount} in-flight order(s) · {vendor.openRmaCount} open RMA(s) · Autopay {vendor.autoReloadEnabled ? "ON" : "OFF"}
                        </div>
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
                            className="h-8 gap-1 border-amber-300 bg-amber-50/50 text-amber-900 hover:bg-amber-100"
                            onClick={() => openActionDialog(vendor, "reset_test")}
                            data-testid={`vendor-reset-test-${vendor.vendorId}`}
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            Reset Test (QA)
                          </Button>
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
          "Immediately suspends this partner account, revokes stored eBay/Shopify OAuth tokens, disables wallet auto-reload, locks `.ops` portal login, and holds stock at 0 while preserving all financial and fulfillment records for dispute resolution.",
        warning:
          "Use this for fraud, chargebacks, or Terms of Service termination. For temporary holds where store tokens should stay intact, use Pause instead.",
        confirmLabel: "Suspend Account",
        destructive: true,
      };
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
          `${formatMoney(vendor.refundableCashBalanceCents)} refundable cash / ${formatMoney(vendor.pendingBalanceCents)} pending funds`,
        );
      }
      return {
        title: `Permanently Close Account — ${label}`,
        description:
          "Finalizes offboarding: revokes all marketplace tokens, archives saved payment methods, removes passkeys and active sessions, and marks the partner permanently closed while archiving immutable wallet, order, and audit ledgers.",
        warning:
          blockers.length > 0
            ? `Closure currently blocked until settled: ${blockers.join(", ")}.`
            : "Permanent closure cannot be undone.",
        confirmLabel: "Close Account Permanently",
        destructive: true,
      };
    }
    case "reset_test":
      return {
        title: `Reset Internal Test Account — ${label}`,
        description:
          "Internal QA only: resets this partner back to Step 1 onboarding (clears catalog picks, listing policies/prices, store OAuth tokens, saved funding methods, autopay, passkeys, and active sessions) while keeping append-only financial/audit ledgers and marketplace account bindings intact so you can reconnect the exact same eBay store cleanly.",
        warning:
          "Do NOT use on real customers. Pair this with 'Reset Test Account (QA)' on the member in Shellz Club Admin if you also want to re-purchase the .ops subscription from scratch.",
        confirmLabel: "Reset Test Account",
        destructive: true,
      };
  }
}
