import { useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import {
  AlertCircle,
  CheckCircle2,
  ClipboardList,
  Eye,
  Fingerprint,
  Mail,
  MapPin,
  Package,
  ReceiptText,
  Search,
  Truck,
  Wallet,
  XCircle,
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
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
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
  allDropshipOpsOrderIntakeStatuses,
  buildDropshipOrderAcceptInput,
  buildDropshipOrderRejectInput,
  buildQueryUrl,
  createDropshipIdempotencyKey,
  fetchJson,
  formatCents,
  formatDateTime,
  postJson,
  DropshipApiError,
  type DropshipOrderAcceptResponse,
  type DropshipOnboardingState,
  type DropshipOrderListItem,
  type DropshipOrderListResponse,
  type DropshipOrderRejectResponse,
  type DropshipOrderTrackingLineItemSummary,
  type DropshipPaymentHoldSummaryResponse,
} from "@/lib/dropship-ops-surface";
import {
  type DropshipVendorOrderDetail,
  type DropshipVendorOrderDetailResponse,
} from "@shared/dropship/vendor-order-detail";
import {
  vendorErrorMessage,
  vendorMarketplaceOrderLabel,
  vendorIntakeLabel,
  vendorCancellationLabel,
  vendorPlatformName,
  vendorStoreStatusLabel,
  vendorTrackingStatusLabel,
} from "@/lib/dropship-vendor-labels";
import { describeHeldOrderNeed, describeOrderAcceptance, describeOrderPayment } from "@/lib/dropship-order-payment";
import { orderIntakeIdFromSearch } from "@/lib/dropship-wallet-order-link";
import { dropshipPortalPath } from "@/lib/dropship-auth";
import { useOrderVerification, type PendingOrderAction } from "./use-order-verification";
import {
  PAYMENT_HOLD_STATUS,
  PAYMENT_HOLD_SUMMARY_PATH,
  describeHeldOrder,
  orderHoldDeadline,
  describePaymentHoldSummary,
  ordersStatusFilterFromSearch,
} from "@/lib/dropship-payment-holds";
import { isPausedForFunding } from "@/lib/dropship-vendor-standing";
import { usePaymentHoldClock } from "@/lib/use-payment-hold-clock";
import { PaymentHoldDeadline } from "./PaymentHoldDeadline";
import { DropshipPortalShell } from "./DropshipPortalShell";

import { ShopifyTestReceipts } from "./ShopifyTestReceipts";

const statusOptions = ["all", ...allDropshipOpsOrderIntakeStatuses];

const acceptanceStatuses = new Set(["received", "retrying", "failed", "payment_hold", "processing"]);
const rejectionStatuses = new Set(["received", "retrying", "failed", "payment_hold"]);

export default function DropshipPortalOrders() {
  const queryClient = useQueryClient();
  const [, setLocation] = useLocation();
  const {
    challenge, verificationCode, setVerificationCode, expired, pendingOrderAction, actingIntakeId,
    codeReady, message, setMessage, error, clearChallenge, runOrderAction,
  } = useOrderVerification();
  const rejectionAttempt = useRef<{ intakeId: number; reason: string; key: string } | null>(null);
  const [search, setSearch] = useState("");
  // A link from the dashboard can open the page already filtered to the
  // orders that are waiting on payment.
  const [status, setStatus] = useState(() => ordersStatusFilterFromSearch(window.location.search, statusOptions));
  const [applied, setApplied] = useState(() => ({
    search: "",
    status: ordersStatusFilterFromSearch(window.location.search, statusOptions),
  }));
  const [rejectTarget, setRejectTarget] = useState<DropshipOrderListItem | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [selectedIntakeId, setSelectedIntakeId] = useState<number | null>(() => orderIntakeIdFromSearch(window.location.search));
  const ordersUrl = useMemo(() => buildQueryUrl("/api/dropship/orders", {
    search: applied.search,
    statuses: applied.status === "all" ? undefined : applied.status,
    page: 1,
    limit: 50,
  }), [applied]);
  const ordersQuery = useQuery<DropshipOrderListResponse>({
    queryKey: [ordersUrl],
    queryFn: () => fetchJson<DropshipOrderListResponse>(ordersUrl),
  });
  const shopifyTests = ordersQuery.data?.shopifyTests;
  const orderDetailQuery = useQuery<DropshipVendorOrderDetailResponse>({
    queryKey: ["dropship-order-detail", selectedIntakeId],
    queryFn: () => fetchJson<DropshipVendorOrderDetailResponse>(`/api/dropship/orders/${selectedIntakeId}`),
    enabled: selectedIntakeId !== null,
  });
  const holdSummaryQuery = useQuery<DropshipPaymentHoldSummaryResponse>({
    queryKey: [PAYMENT_HOLD_SUMMARY_PATH],
    queryFn: () => fetchJson<DropshipPaymentHoldSummaryResponse>(PAYMENT_HOLD_SUMMARY_PATH),
  });
  // Standing decides what a held order is waiting for: the order total, or
  // the wallet minimum while the vendor is paused for funding.
  const onboardingQuery = useQuery<DropshipOnboardingState>({
    queryKey: ["/api/dropship/onboarding/state"],
    queryFn: () => fetchJson<DropshipOnboardingState>("/api/dropship/onboarding/state"),
  });
  const now = usePaymentHoldClock(ordersQuery, holdSummaryQuery);
  const holdNotice = holdSummaryQuery.data
    ? describePaymentHoldSummary(holdSummaryQuery.data.summary, now, {
      pausedForFunding: onboardingQuery.data ? isPausedForFunding(onboardingQuery.data.vendor) : false,
    })
    : null;
  const verificationPanel = challenge ? (
    <SensitiveActionVerificationPanel
      pendingOrderAction={pendingOrderAction}
      verificationCode={verificationCode}
      expired={expired}
      onVerificationCodeChange={setVerificationCode}
      onResend={() => runOrderAction(challenge.operation, challenge.intakeId)}
      onCancel={challenge.operation === "accept" ? clearChallenge : undefined}
    />
  ) : null;

  async function acceptOrder(order: DropshipOrderListItem) {
    await runOrderAction("accept", order.intakeId, async () => {
      const response = await postJson<DropshipOrderAcceptResponse>(
        `/api/dropship/orders/${order.intakeId}/accept`,
        buildDropshipOrderAcceptInput({
          idempotencyKey: createDropshipIdempotencyKey(`order-accept:${order.intakeId}`),
        }),
      );
      await Promise.all([
        ordersQuery.refetch(),
        queryClient.invalidateQueries({ queryKey: ["dropship-order-detail", order.intakeId] }),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/wallet?limit=50"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/settings"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/onboarding/state"] }),
        // Accepting or rejecting a held order changes what the rest still need.
        queryClient.invalidateQueries({ queryKey: [PAYMENT_HOLD_SUMMARY_PATH] }),
      ]);
      setMessage(describeOrderAcceptance(response.result));
    });
  }

  async function rejectOrder() {
    if (!rejectTarget) return;
    const order = rejectTarget;
    await runOrderAction("reject", order.intakeId, async () => {
      // The order may have changed while the seller was verifying it.
      const latest = queryClient.getQueryState<DropshipOrderListResponse>([ordersUrl]);
      const current = latest?.data?.items.find(item => item.intakeId === order.intakeId);
      if (latest?.status !== "success" || !current || !canRejectOrder(current) ||
        current.externalOrderId !== order.externalOrderId || current.vendor.vendorId !== order.vendor.vendorId ||
        current.storeConnection.storeConnectionId !== order.storeConnection.storeConnectionId) {
        throw new DropshipApiError({
          code: "DROPSHIP_ORDER_REJECTION_NOT_ALLOWED", status: 409, message: "Order unavailable for rejection",
        });
      }
      const reason = rejectReason.trim();
      if (rejectionAttempt.current?.intakeId !== order.intakeId || rejectionAttempt.current.reason !== reason) {
        rejectionAttempt.current = {
          intakeId: order.intakeId, reason, key: createDropshipIdempotencyKey(`order-reject:${order.intakeId}`),
        };
      }
      const response = await postJson<DropshipOrderRejectResponse>(
        `/api/dropship/orders/${order.intakeId}/reject`,
        buildDropshipOrderRejectInput({
          idempotencyKey: rejectionAttempt.current.key,
          reason,
        }),
      );
      const result = response?.result;
      if (result?.intakeId !== order.intakeId || result.externalOrderId !== order.externalOrderId ||
        result.storeConnectionId !== order.storeConnection.storeConnectionId || result.vendorId !== order.vendor.vendorId ||
        result.rejectionReason !== reason || !["rejected", "cancelled"].includes(result.status)) {
        throw new Error("Unexpected rejection response");
      }
      await Promise.all([
        ordersQuery.refetch(),
        queryClient.invalidateQueries({ queryKey: ["dropship-order-detail", order.intakeId] }),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/settings"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/dropship/onboarding/state"] }),
        // Accepting or rejecting a held order changes what the rest still need.
        queryClient.invalidateQueries({ queryKey: [PAYMENT_HOLD_SUMMARY_PATH] }),
      ]);
      setRejectTarget(null);
      setRejectReason("");
      setMessage(orderRejectionMessage(response.result, order.platform));
    });
  }

  return (
    <DropshipPortalShell>
      <div className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <h1 className="flex items-center gap-2 text-2xl font-semibold">
              <ClipboardList className="h-6 w-6 text-[#C060E0]" />
              Orders
            </h1>
            <p className="mt-1 text-sm text-zinc-500">Orders from your store, what each one needs from you, and where it is in shipping.</p>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative min-w-0 sm:w-80">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
              <Input value={search} onChange={(event) => setSearch(event.target.value)} className="pl-9" placeholder="Search orders" />
            </div>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger className="sm:w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {statusOptions.map((option) => (
                  <SelectItem key={option} value={option}>{option === "all" ? "All statuses" : vendorIntakeLabel(option)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button className="bg-[#C060E0] hover:bg-[#a94bc9]" onClick={() => setApplied({ search, status })}>
              Apply
            </Button>
          </div>
        </div>

        {shopifyTests !== undefined && (
          <>
            <ShopifyTestReceipts
              panel={ordersQuery.isError ? { status: "unavailable" } : shopifyTests}
              refreshing={ordersQuery.isFetching}
              onRefresh={() => void ordersQuery.refetch()}
            />
            <h2 className="mt-6 text-lg font-semibold">Live orders</h2>
          </>
        )}

        {holdNotice && (
          <Alert
            className={holdNotice.needsFunds
              ? "mt-5 border-amber-300 bg-amber-50 text-amber-950"
              : "mt-5 border-emerald-200 bg-emerald-50 text-emerald-900"}
            data-testid="orders-payment-hold-banner"
          >
            <Wallet className="h-4 w-4" />
            <AlertDescription>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="font-semibold" data-testid="orders-payment-hold-title">{holdNotice.title}</div>
                  <div className="mt-1 text-sm" data-testid="orders-payment-hold-detail">
                    {holdNotice.needs} {holdNotice.action}{holdNotice.deadline ? ` ${holdNotice.deadline}` : ""}
                  </div>
                  <PaymentHoldDeadline date={holdSummaryQuery.data?.summary.earliestExpiresAt} />
                </div>
                <div className="flex flex-wrap gap-2">
                  {holdNotice.needsFunds && (
                    <Button type="button" size="sm" className="h-9 bg-[#C060E0] hover:bg-[#a94bc9]" onClick={() => setLocation(dropshipPortalPath("/wallet"))}>
                      Add funds
                    </Button>
                  )}
                  {applied.status !== PAYMENT_HOLD_STATUS && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-9"
                      onClick={() => {
                        setStatus(PAYMENT_HOLD_STATUS);
                        setApplied({ search, status: PAYMENT_HOLD_STATUS });
                      }}
                    >
                      Show waiting orders
                    </Button>
                  )}
                </div>
              </div>
            </AlertDescription>
          </Alert>
        )}

        {holdSummaryQuery.error && (
          <Alert variant="destructive" className="mt-5" data-testid="orders-payment-hold-error">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              {vendorErrorMessage(holdSummaryQuery.error, "We couldn't check for orders waiting on payment. Reload the page to try again.")}
            </AlertDescription>
          </Alert>
        )}

        {ordersQuery.error && (
          <Alert variant="destructive" className="mt-5">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              {vendorErrorMessage(ordersQuery.error, "We couldn't load your orders. Reload the page to try again.")}
            </AlertDescription>
          </Alert>
        )}
        {!rejectTarget && error && (
          <Alert variant="destructive" className="mt-5">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {message && (
          <Alert className="mt-5 border-emerald-200 bg-emerald-50 text-emerald-900">
            <CheckCircle2 className="h-4 w-4" />
            <AlertDescription>{message}</AlertDescription>
          </Alert>
        )}

        {challenge?.operation === "accept" && verificationPanel}

        <div className="mt-5 rounded-md border border-zinc-200 bg-white">
          {ordersQuery.isLoading ? (
            <div className="space-y-2 p-4">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : ordersQuery.error ? (
            <Empty className="p-8">
              <EmptyMedia variant="icon"><AlertCircle /></EmptyMedia>
              <EmptyHeader>
                <EmptyTitle>Orders unavailable</EmptyTitle>
                <EmptyDescription>We couldn't load your orders. Reload the page to try again.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : ordersQuery.data?.items.length ? (
            <OrdersTable
              actingIntakeId={actingIntakeId}
              verifyingIntakeId={challenge?.operation === "accept" ? challenge.intakeId : null}
              now={now}
              orders={ordersQuery.data.items}
              pendingOrderAction={pendingOrderAction}
              total={ordersQuery.data.total}
              codeReady={codeReady}
              onAccept={acceptOrder}
              onReject={(order) => {
                setRejectTarget(order);
                setRejectReason("");
                clearChallenge();
              }}
              onView={(order) => setSelectedIntakeId(order.intakeId)}
            />
          ) : (
            <Empty className="p-8">
              <EmptyMedia variant="icon"><ClipboardList /></EmptyMedia>
              <EmptyHeader>
                <EmptyTitle>{shopifyTests === undefined ? "No orders" : "No live orders"}</EmptyTitle>
                <EmptyDescription>{shopifyTests === undefined ? "No orders match these filters." : "No live orders match these filters."}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </div>
        <OrderDetailSheet
          error={orderDetailQuery.error}
          isLoading={orderDetailQuery.isLoading}
          order={orderDetailQuery.data?.order ?? null}
          open={selectedIntakeId !== null}
          onOpenChange={(open) => {
            if (!open) setSelectedIntakeId(null);
          }}
        />
        <RejectOrderDialog
          error={error}
          verificationPanel={challenge?.operation === "reject" ? verificationPanel : null}
          codeReady={codeReady}
          order={rejectTarget}
          pendingOrderAction={pendingOrderAction}
          reason={rejectReason}
          onOpenChange={(open) => {
            if (!open && pendingOrderAction === null) {
              clearChallenge();
              setRejectTarget(null);
              setRejectReason("");
            }
          }}
          onReasonChange={setRejectReason}
          onReject={rejectOrder}
        />
      </div>
    </DropshipPortalShell>
  );
}

function OrderDetailSheet({
  error,
  isLoading,
  onOpenChange,
  open,
  order,
}: {
  error: unknown;
  isLoading: boolean;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  order: DropshipVendorOrderDetail | null;
}) {
  // The two ledger rows behind an accepted order (cash and rewards) are read
  // into the page's words once per detail load, never added up in the JSX.
  const orderPayment = order ? describeOrderPayment(order) : null;
  const cancellation = order ? vendorCancellationLabel(order.cancellationStatus, order.platform) : null;
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>{order ? order.externalOrderNumber || order.externalOrderId : "Order details"}</SheetTitle>
          <SheetDescription>
            {order ? vendorMarketplaceOrderLabel({ platform: order.platform }) : "Order details"}
          </SheetDescription>
        </SheetHeader>

        {isLoading ? (
          <div className="mt-6 space-y-3">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-28 w-full" />
          </div>
        ) : error ? (
          <Alert variant="destructive" className="mt-6">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>{vendorErrorMessage(error, "We couldn't load this order. Reload the page to try again.")}</AlertDescription>
          </Alert>
        ) : order ? (
          <div className="mt-6 space-y-6">
            <section className="grid gap-3 text-sm sm:grid-cols-2">
              <DetailField label="Status" value={vendorIntakeLabel(order.status)} />
              {cancellation && <DetailField label="Marketplace cancellation" value={cancellation} />}
              <DetailField label="Store" value={order.storeConnection.externalDisplayName || vendorPlatformName(order.storeConnection.platform)} />
              <DetailField label={`${vendorPlatformName(order.platform)} order ID`} value={order.externalOrderId} />
              <DetailField label="Received" value={formatDateTime(order.receivedAt)} />
              <DetailField label="Accepted" value={formatDateTime(order.acceptedAt)} />
              {order.paymentHoldExpiresAt && (
                <DetailField label="Pay by" value={formatDateTime(order.paymentHoldExpiresAt)} />
              )}
              {order.paymentHold && describeHeldOrderNeed(order.paymentHold).map((part) => (
                <DetailField key={part.label} label={part.label} value={part.value} />
              ))}
            </section>

            <Separator />

            <OrderDetailSection icon={<Package className="h-4 w-4" />} title="Items">
              <div className="rounded-md border border-zinc-200">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Item</TableHead>
                      <TableHead>SKU</TableHead>
                      <TableHead className="text-right">Qty</TableHead>
                      <TableHead className="text-right">Retail</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {order.lines.map((line) => (
                      <TableRow key={`${line.lineIndex}:${line.externalLineItemId ?? line.sku ?? "line"}`}>
                        <TableCell>
                          <div className="font-medium">{line.title || "Untitled item"}</div>
                        </TableCell>
                        <TableCell className="font-mono text-xs">{line.sku || "None"}</TableCell>
                        <TableCell className="text-right font-mono">{line.quantity}</TableCell>
                        <TableCell className="text-right">
                          {line.lineRetailTotalCents === null ? "Not available" : formatCents(line.lineRetailTotalCents)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </OrderDetailSection>

            <OrderDetailSection icon={<MapPin className="h-4 w-4" />} title="Ship to">
              <div className="space-y-1 text-sm text-zinc-700">
                {shipToAddressLines(order).map((line) => <div key={line}>{line}</div>)}
              </div>
            </OrderDetailSection>

            <OrderDetailSection icon={<ReceiptText className="h-4 w-4" />} title="What your buyer paid">
              <div className="grid gap-2 text-sm sm:grid-cols-2">
                <DetailField label="Retail subtotal" value={formatNullableCents(order.totals?.retailSubtotalCents)} />
                <DetailField label="Shipping paid" value={formatNullableCents(order.totals?.shippingPaidCents)} />
                <DetailField label="Tax" value={formatNullableCents(order.totals?.taxCents)} />
                <DetailField label="Grand total" value={formatNullableCents(order.totals?.grandTotalCents)} />
              </div>
            </OrderDetailSection>

            <OrderDetailSection icon={<Wallet className="h-4 w-4" />} title="Your cost">
              {order.economicsSnapshot ? (
                <div className="grid gap-2 text-sm sm:grid-cols-2">
                  <DetailField label="Products" value={formatCents(order.economicsSnapshot.wholesaleSubtotalCents)} />
                  <DetailField label="Shipping" value={formatCents(order.economicsSnapshot.shippingCents)} />
                  <DetailField label="Total" value={formatCents(order.economicsSnapshot.totalDebitCents)} />
                </div>
              ) : (
                <p className="text-sm text-zinc-500">Your cost shows here once the order is accepted.</p>
              )}
            </OrderDetailSection>

            <OrderDetailSection icon={<Truck className="h-4 w-4" />} title="Shipping">
              {(order.trackingPushes ?? []).length ? (
                <div className="rounded-md border border-zinc-200">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Items</TableHead>
                        <TableHead>Tracking</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Updated</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(order.trackingPushes ?? []).map((push) => (
                        <TableRow key={push.pushId}>
                          <TableCell>
                            <div className="space-y-1">
                              {push.lineItems.length ? push.lineItems.map((line, index) => (
                                <div
                                  key={`${push.pushId}:${line.externalLineItemId ?? line.sku ?? index}`}
                                  className="max-w-72 text-xs text-zinc-600"
                                >
                                  <span className="font-mono text-zinc-800">{line.quantity}x</span>{" "}
                                  <span>{trackingLineLabel(line)}</span>
                                </div>
                              )) : (
                                <div className="text-xs text-zinc-500">Whole order</div>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="font-medium">{push.carrier}</div>
                            <div className="font-mono text-xs text-zinc-600">{push.trackingNumber}</div>
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline" className={statusTone(push.status)}>{vendorTrackingStatusLabel(push.status)}</Badge>
                            {push.status === "failed" && (
                              <div className="mt-1 max-w-60 text-xs text-rose-700">
                                {push.retryable === false
                                  ? `We couldn't send tracking to ${vendorPlatformName(push.platform)}. Card Shellz is looking into it.`
                                  : `We couldn't send tracking to ${vendorPlatformName(push.platform)} yet. We'll keep trying.`}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-sm text-zinc-500">
                            <div>{formatDateTime(push.updatedAt)}</div>
                            <div className="text-xs">Shipped {formatDateTime(push.shippedAt)}</div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <p className="text-sm text-zinc-500">No tracking yet. It shows here once the order ships.</p>
              )}
            </OrderDetailSection>

            <OrderDetailSection icon={<Wallet className="h-4 w-4" />} title="Paid from your wallet">
              {orderPayment ? (
                <div className="grid gap-2 text-sm sm:grid-cols-2" data-testid="order-wallet-payment">
                  {orderPayment.map((part) => <DetailField key={part.label} label={part.label} value={part.value} />)}
                </div>
              ) : (
                <p className="text-sm text-zinc-500">Nothing has been charged to your wallet for this order.</p>
              )}
            </OrderDetailSection>
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function OrdersTable({
  actingIntakeId,
  verifyingIntakeId,
  now,
  onAccept,
  onReject,
  onView,
  orders,
  pendingOrderAction,
  total,
  codeReady,
}: {
  actingIntakeId: number | null;
  verifyingIntakeId: number | null;
  now: Date;
  onAccept: (order: DropshipOrderListItem) => void;
  onReject: (order: DropshipOrderListItem) => void;
  onView: (order: DropshipOrderListItem) => void;
  orders: DropshipOrderListItem[];
  pendingOrderAction: PendingOrderAction;
  total: number;
  codeReady: boolean;
}) {
  return (
    <>
      <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 text-sm text-zinc-500">
        <span>{total} order{total === 1 ? "" : "s"}</span>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Order</TableHead>
            <TableHead>Store</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Ship to</TableHead>
            <TableHead>Lines</TableHead>
            <TableHead>Updated</TableHead>
            <TableHead className="text-right">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {orders.map((order) => {
            const canAccept = canAcceptOrder(order);
            const canReject = canRejectOrder(order);
            const heldDetail = describeHeldOrder(order, now);
            const emailCodeSent = verifyingIntakeId === order.intakeId;
            const actionDisabled = pendingOrderAction !== null
              || (verifyingIntakeId !== null && (!emailCodeSent || !codeReady));
            return (
              <TableRow key={order.intakeId}>
                <TableCell>
                  <div className="font-medium">{order.externalOrderNumber || order.externalOrderId}</div>
                  <div className="text-xs text-zinc-500">{vendorMarketplaceOrderLabel({ platform: order.platform })}</div>
                </TableCell>
                <TableCell>
                  <div className="font-medium">{order.storeConnection.externalDisplayName || vendorPlatformName(order.storeConnection.platform)}</div>
                  <div className="text-xs text-zinc-500">{order.storeConnection.shopDomain || vendorStoreStatusLabel(order.storeConnection.status)}</div>
                  {!order.storeConnection.launchReady && (
                    <div className="mt-1 text-xs text-amber-700">Store needs attention</div>
                  )}
                </TableCell>
                <TableCell>
                  <Badge variant="outline" className={statusTone(order.status)}>{vendorIntakeLabel(order.status)}</Badge>
                  {order.cancellationStatus && <div className="text-xs">{vendorCancellationLabel(order.cancellationStatus, order.platform)}</div>}
                  {heldDetail && <PaymentHoldDeadline date={orderHoldDeadline(order)} />}
                  {heldDetail && <div className="mt-1 text-xs font-medium text-amber-800" data-testid="order-hold-detail">{heldDetail}</div>}
                  {/* Only a rejected order's reason is the vendor's own words; on a failed or retrying order the
                      field holds the system's error text, which is not for vendors. */}
                  {order.status === "rejected" && order.rejectionReason && <div className="mt-1 max-w-60 truncate text-xs text-zinc-500">{order.rejectionReason}</div>}
                </TableCell>
                <TableCell>{shipToLabel(order)}</TableCell>
                <TableCell className="font-mono">{order.lineCount} / {order.totalQuantity}</TableCell>
                <TableCell className="whitespace-nowrap text-sm text-zinc-500">{formatDateTime(order.updatedAt)}</TableCell>
                <TableCell className="text-right">
                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-9 gap-2"
                      onClick={() => onView(order)}
                    >
                      <Eye className="h-4 w-4" />
                      Details
                    </Button>
                    {canAccept ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-9 gap-2"
                        disabled={actionDisabled}
                        onClick={() => onAccept(order)}
                      >
                        {acceptButtonIcon(order, actingIntakeId, emailCodeSent, pendingOrderAction)}
                        {acceptButtonLabel(order, actingIntakeId, emailCodeSent, pendingOrderAction)}
                      </Button>
                    ) : (
                      <span className="text-sm text-zinc-500">{acceptanceStateLabel(order)}</span>
                    )}
                    {canReject ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-9 gap-2 border-rose-200 text-rose-700 hover:bg-rose-50"
                        disabled={pendingOrderAction !== null || verifyingIntakeId !== null}
                        onClick={() => onReject(order)}
                      >
                        <XCircle className="h-4 w-4" />
                        Reject
                      </Button>
                    ) : null}
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </>
  );
}

function RejectOrderDialog({
  error,
  verificationPanel,
  codeReady,
  onOpenChange,
  onReasonChange,
  onReject,
  order,
  pendingOrderAction,
  reason,
}: {
  error: string;
  verificationPanel: ReactNode;
  codeReady: boolean;
  onOpenChange: (open: boolean) => void;
  onReasonChange: (value: string) => void;
  onReject: () => void;
  order: DropshipOrderListItem | null;
  pendingOrderAction: PendingOrderAction;
  reason: string;
}) {
  const pending = pendingOrderAction !== null;
  const confirmDisabled = pending
    || reason.trim().length < 3
    || (!!verificationPanel && !codeReady);

  return (
    <Dialog open={order !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Reject order</DialogTitle>
          <DialogDescription>
            {order
              ? `${order.externalOrderNumber || order.externalOrderId} will be rejected. We'll request cancellation on ${vendorPlatformName(order.platform)}.`
              : "Reject this order."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor="dropship-order-reject-reason">Reason</Label>
          <Textarea
            id="dropship-order-reject-reason"
            disabled={pending}
            value={reason}
            onChange={(event) => onReasonChange(event.target.value)}
            maxLength={1000}
            rows={4}
            placeholder="Why this order cannot be fulfilled"
          />
        </div>
        {verificationPanel}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            className="gap-2 bg-rose-600 hover:bg-rose-700"
            disabled={confirmDisabled}
            onClick={onReject}
          >
            {pendingOrderAction === "reject-passkey-proof" ? <Fingerprint className="h-4 w-4" /> : <XCircle className="h-4 w-4" />}
            {rejectButtonLabel(pendingOrderAction)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function OrderDetailSection({
  children,
  icon,
  title,
}: {
  children: ReactNode;
  icon: ReactNode;
  title: string;
}) {
  return (
    <section className="space-y-3">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-900">
        {icon}
        {title}
      </h2>
      {children}
    </section>
  );
}

function DetailField({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs font-medium uppercase tracking-normal text-zinc-500">{label}</div>
      <div className="mt-1 break-words text-zinc-900">{value}</div>
    </div>
  );
}

function trackingLineLabel(line: DropshipOrderTrackingLineItemSummary): string {
  if (line.title && line.sku) return `${line.title} (${line.sku})`;
  if (line.title) return line.title;
  if (line.sku) return line.sku;
  return "Item";
}

function shipToAddressLines(order: DropshipVendorOrderDetail): string[] {
  const shipTo = order.shipTo;
  if (!shipTo) return ["No shipping address yet."];
  const lines = [
    shipTo.name,
    shipTo.company,
    shipTo.address1,
    shipTo.address2,
    [shipTo.city, shipTo.region, shipTo.postalCode].filter(Boolean).join(", "),
    shipTo.country,
    shipTo.phone ? `Phone: ${shipTo.phone}` : null,
    shipTo.email ? `Email: ${shipTo.email}` : null,
  ].filter((line): line is string => typeof line === "string" && line.trim().length > 0);
  return lines.length ? lines : ["No shipping address yet."];
}

function formatNullableCents(value: number | null | undefined): string {
  return typeof value === "number" ? formatCents(value) : "Not available";
}

function SensitiveActionVerificationPanel({
  expired,
  onResend,
  onCancel,
  onVerificationCodeChange,
  pendingOrderAction,
  verificationCode,
}: {
  expired: boolean;
  onResend: () => void;
  onCancel?: () => void;
  onVerificationCodeChange: (value: string) => void;
  pendingOrderAction: PendingOrderAction;
  verificationCode: string;
}) {
  return (
    <section className="min-w-0 rounded-md border border-zinc-200 bg-white p-3">
      <div className="max-w-sm space-y-2">
        <div role="status" className="text-sm">
          {expired ? "That code expired. Request a new code." : "Enter the six-digit code we emailed you."}
        </div>
        <Label htmlFor="order-verification">Verification code</Label>
        <InputOTP
          id="order-verification"
          autoFocus
          inputMode="numeric"
          pattern="^[0-9]*$"
          maxLength={6}
          value={verificationCode}
          onChange={onVerificationCodeChange}
          containerClassName="justify-between"
          disabled={pendingOrderAction !== null || expired}
        >
          <InputOTPGroup>
            {Array.from({ length: 6 }).map((_, index) => (
              <InputOTPSlot key={index} index={index} className="h-10 w-8 text-sm sm:w-10" />
            ))}
          </InputOTPGroup>
        </InputOTP>
        <Button type="button" variant="outline" disabled={pendingOrderAction !== null} onClick={onResend}>
          Resend code
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" disabled={pendingOrderAction !== null} onClick={onCancel}>
            Cancel verification
          </Button>
        )}
      </div>
    </section>
  );
}

function shipToLabel(order: DropshipOrderListItem): string {
  const shipTo = order.shipTo;
  if (!shipTo) return "None";
  const locality = [shipTo.city, shipTo.region, shipTo.postalCode].filter(Boolean).join(", ");
  return locality || shipTo.country || shipTo.name || "Available";
}

function canAcceptOrder(order: DropshipOrderListItem): boolean {
  return acceptanceStatuses.has(order.status) && order.storeConnection.launchReady;
}

function canRejectOrder(order: DropshipOrderListItem): boolean {
  return rejectionStatuses.has(order.status) && order.storeConnection.launchReady && order.omsOrderId === null;
}

function orderRejectionMessage(result: DropshipOrderRejectResponse["result"], platform: string): string {
  return `Order rejected. ${vendorCancellationLabel(result.cancellationStatus, platform) ?? "Check marketplace status."}`;
}

function acceptanceStateLabel(order: DropshipOrderListItem): string {
  if (["accepted", "cancelled", "rejected"].includes(order.status)) return vendorIntakeLabel(order.status);
  if (order.storeConnection.status !== "connected") return "Reconnect your store";
  if (!order.storeConnection.launchReady) return "Store needs attention";
  return "Not available";
}

function acceptButtonLabel(
  order: DropshipOrderListItem,
  acceptingIntakeId: number | null,
  emailCodeSent: boolean,
  pendingOrderAction: PendingOrderAction,
): string {
  if (acceptingIntakeId !== order.intakeId) return emailCodeSent ? "Verify and accept" : "Accept";
  if (pendingOrderAction === "accept-send-code") return "Sending code";
  if (pendingOrderAction === "accept-verify-code") return "Verifying code";
  if (pendingOrderAction === "accept-passkey-proof") return "Waiting for passkey";
  if (pendingOrderAction === "accept") return "Accepting";
  return emailCodeSent ? "Verify and accept" : "Accept";
}

function acceptButtonIcon(
  order: DropshipOrderListItem,
  acceptingIntakeId: number | null,
  emailCodeSent: boolean,
  pendingOrderAction: PendingOrderAction,
) {
  if (acceptingIntakeId === order.intakeId && pendingOrderAction === "accept-passkey-proof") {
    return <Fingerprint className="h-4 w-4" />;
  }
  if (
    acceptingIntakeId === order.intakeId
    && (pendingOrderAction === "accept-send-code" || pendingOrderAction === "accept-verify-code")
  ) {
    return <Mail className="h-4 w-4" />;
  }
  if (emailCodeSent) return <Mail className="h-4 w-4" />;
  return <CheckCircle2 className="h-4 w-4" />;
}

function rejectButtonLabel(pendingOrderAction: PendingOrderAction): string {
  if (pendingOrderAction === "reject-send-code") return "Sending code";
  if (pendingOrderAction === "reject-verify-code") return "Verifying code";
  if (pendingOrderAction === "reject-passkey-proof") return "Waiting for passkey";
  if (pendingOrderAction === "reject") return "Rejecting";
  return "Reject order";
}

function statusTone(status: string): string {
  if (status === "accepted" || status === "processing" || status === "succeeded") return "border-emerald-200 bg-emerald-50 text-emerald-800";
  if (status === "payment_hold" || status === "retrying" || status === "queued") return "border-amber-200 bg-amber-50 text-amber-900";
  if (status === "failed" || status === "exception" || status === "rejected") return "border-rose-200 bg-rose-50 text-rose-800";
  return "border-zinc-200 bg-zinc-50 text-zinc-700";
}
