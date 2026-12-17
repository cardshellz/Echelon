import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { directChargeInvoiceApprovalInputSchema, directChargeInvoicePreviewInputSchema,
  type DirectChargeInvoicePreview } from "@shared/procurement/direct-charge-invoice";
import type { PoLandedCostsResponse } from "@shared/procurement/po-landed-cost";
import { formatIntegerCents } from "@shared/utils/format-integer-cents";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ActionFooter, MetricStrip } from "@/components/ui/workspace";
import { useDebounce } from "@/hooks/use-debounce";
import { useToast } from "@/hooks/use-toast";
import { financialCommandNeedsRecovery, financialCommandRetryDelay, shouldRetryFinancialCommand } from "@/lib/financial-command";
import { invalidatePurchaseCosts } from "@/lib/invalidate-purchase-costs";
import {
  approveDirectChargeLink, createDirectChargeLinkStore, listDirectChargeBills, matchesReviewedCharges,
  previewDirectChargeLink, type BillOption, type DirectChargeIntent,
} from "./direct-charge-link";

const SEARCH_DELAY_MS = 300;
const money = (cents: number) => formatIntegerCents(cents, "USD");
const message = (error: unknown) => error instanceof Error ? error.message : "The link could not be verified. Check the bill again.";

function BillPicker({ orderId, userId, vendorId, disabled, onChoose }: {
  orderId: number; userId: string; vendorId?: number; disabled: boolean; onChoose(bill: BillOption): void;
}) {
  const [filter, setFilter] = useState("");
  const search = useDebounce(filter.trim(), SEARCH_DELAY_MS);
  const endpoint = `/api/purchase-orders/${orderId}/direct-charge-invoices`;
  const bills = useQuery({
    queryKey: [endpoint, userId, vendorId, search],
    queryFn: ({ signal }) => listDirectChargeBills(endpoint, { search, vendorId }, signal),
    gcTime: 0, staleTime: 0, retry: false,
  });
  return <section aria-label="Available bills" className="min-w-0 space-y-2 text-sm">
    <Label className="block space-y-2">Choose a supplier and bill
      <Input type="search" placeholder="Supplier or bill number" maxLength={100} value={filter} disabled={disabled}
        onChange={event => setFilter(event.target.value)} />
    </Label>
    {filter.trim() !== search || bills.isFetching ? <p role="status">Finding bills…</p> :
      bills.isError ? <p role="alert">{message(bills.error)} <Button size="sm" variant="outline" onClick={() => void bills.refetch()}>Retry</Button></p> :
      !bills.data?.invoices.length ? <p>{bills.data?.hasMore
        ? "Narrow the search by supplier or bill number to check more results."
        : "No match found. Check Accounts payable for an approved manual bill without a PO link."}</p> :
      <div className="max-h-56 space-y-2 overflow-y-auto">
        {bills.data.invoices.map(bill => <Button type="button" variant="outline" key={bill.invoiceId}
          className="h-auto w-full justify-between whitespace-normal py-2 text-left" disabled={disabled}
          onClick={() => onChoose(bill)}>
          <span className="min-w-0 break-words">{bill.vendorName} · {bill.invoiceNumber}
            <span className="block text-xs text-muted-foreground">{bill.status.replaceAll("_", " ")}</span>
          </span>
          <span className="tabular-nums">{money(bill.amountCents)}</span>
        </Button>)}
        {bills.data.hasMore && <p>Search by supplier or bill number to see more results.</p>}
      </div>}
  </section>;
}

function LinkReview({ review }: { review: DirectChargeInvoicePreview }) {
  return <section aria-label="Bill match" className="min-w-0 space-y-3 break-words text-sm">
    <div>
      <h3 className="font-semibold">{review.vendorName} · {review.invoiceNumber}</h3>
      <p>{review.poNumber} · {review.invoiceStatus.replaceAll("_", " ")}</p>
    </div>
    <MetricStrip metrics={[
      { label: "Bill total", value: money(review.amountCents) }, { label: "Paid", value: money(review.paidCents) },
      { label: "Credited", value: money(review.creditedCents) }, { label: "Balance", value: money(review.balanceCents) },
    ]} />
    <ul className="space-y-2">{review.charges.map(row => <li key={row.id} className="flex justify-between gap-2">
      <span className="min-w-0">{row.costType.replaceAll("_", " ")}{row.invoiceNumber && ` · ${row.invoiceNumber}`}
        {row.vendorId === null && <span className="block text-muted-foreground">Assign to {review.vendorName}</span>}
      </span>
      <span className="tabular-nums">{money(row.amountCents)}</span>
    </li>)}</ul>
    <p>Accounts payable will manage these charges. Review and approve final costs again after linking.</p>
  </section>;
}

export function DirectChargeBillLink({ costs, userId, available }: {
  costs: PoLandedCostsResponse; userId: string; available: boolean;
}) {
  const orderId = costs.purchaseOrderId;
  const client = useQueryClient();
  const { toast } = useToast();
  const [store] = useState(() => createDirectChargeLinkStore(userId, orderId, () => sessionStorage));
  const [recovery, setRecovery] = useState(() => {
    try { return { pending: store.read(), blocked: "" }; }
    catch (error) { return { pending: null, blocked: message(error) }; }
  });
  const { pending, blocked } = recovery;
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<number[]>([]);
  const [review, setReview] = useState<DirectChargeInvoicePreview | null>(null);
  const [error, setError] = useState("");
  const [reason, setReason] = useState("");
  const [assigned, setAssigned] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const active = useRef(false);
  const unlinked = costs.charges.filter(row => row.vendorInvoiceId === null);
  const selected = unlinked.filter(row => chosen.includes(row.id));
  const vendorId = selected.find(row => row.vendorId !== null)?.vendorId ?? undefined;
  const selectionValid = selected.length === chosen.length &&
    directChargeInvoicePreviewInputSchema.safeParse({ purchaseOrderId: orderId, chargeIds: chosen }).success;
  const shown = pending?.body.preview ?? review;
  const stale = !!review && !pending && !matchesReviewedCharges(review, selected);

  function resetReview() {
    setError("");
    setAssigned(false);
    setConfirmed(false);
    setReview(null);
  }
  const preview = useMutation({
    mutationFn: (bill: BillOption) => previewDirectChargeLink(orderId, bill, selected),
    onSuccess: value => setReview(value),
    onError: failure => setError(message(failure)),
  });
  function release(intent: DirectChargeIntent) {
    try { store.complete(intent.key); setRecovery({ pending: null, blocked: "" }); }
    catch (failure) { setRecovery({ pending: null, blocked: message(failure) }); }
  }
  const approve = useMutation({
    mutationFn: approveDirectChargeLink, retry: shouldRetryFinancialCommand, retryDelay: financialCommandRetryDelay,
    onSuccess: (_, intent) => {
      release(intent);
      setOpen(false);
      resetReview();
      setChosen([]);
      setReason("");
      toast({ title: "Bill linked", description: "Review final costs again. Payments are unchanged." });
    },
    onError: (failure, intent) => {
      if (!financialCommandNeedsRecovery(failure)) {
        release(intent);
        resetReview();
      }
      setError(message(failure));
    },
    onSettled: () => {
      active.current = false;
      void invalidatePurchaseCosts(client);
      void client.invalidateQueries({ queryKey: ["/api/v1/procurement/orders", orderId] });
    },
  });
  const busy = approve.isPending || preview.isPending;
  const needsSupplier = shown?.charges.some(row => row.vendorId === null);
  const input = review && directChargeInvoiceApprovalInputSchema.safeParse({
    purchaseOrderId: orderId, chargeIds: review.charges.map(row => row.id), previewVersion: review.previewVersion,
    reason, approvalConfirmed: confirmed,
  });
  const ready = available && !busy && !blocked && (!!pending || (!stale && input?.success && (!needsSupplier || assigned)));
  function submit() {
    if (active.current || !ready) return;
    try {
      const intent = pending ?? (review && input?.success && store.acquire({ preview: review, request: input.data }, () => crypto.randomUUID()));
      if (!intent) return;
      active.current = true;
      setError("");
      setRecovery({ pending: intent, blocked: "" });
      approve.mutate(intent);
    } catch (failure) { setError(message(failure)); }
  }

  if (blocked) return <p role="alert" className="text-sm text-destructive">{blocked}</p>;
  if (!unlinked.length && !pending) return null;
  return <Dialog open={open} onOpenChange={next => {
    if (busy) return;
    if (!next) resetReview();
    setOpen(next);
  }}>
    <DialogTrigger asChild>
      <Button type="button" size="sm" variant="outline" disabled={!available}>
        {pending ? "Recover bill link" : "Link supplier bill"}
      </Button>
    </DialogTrigger>
    <DialogContent className="max-h-[90dvh] min-w-0 grid-cols-1 overflow-y-auto sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>{shown ? "Review bill link" : "Link supplier bill"}</DialogTitle>
        <DialogDescription>Match direct charges to one existing approved bill. This creates no bill or payment.</DialogDescription>
      </DialogHeader>
      {!shown ? <>
        <fieldset className="min-w-0 space-y-2 text-sm" disabled={busy || !available}>
          <legend className="font-medium">Select charges with the same supplier and exact bill total</legend>
          {unlinked.map(row => <Label key={row.id} className="flex items-start gap-2 py-1">
            <Checkbox checked={chosen.includes(row.id)} disabled={busy || !available ||
              (!!vendorId && row.vendorId !== null && row.vendorId !== vendorId)}
              onCheckedChange={checked => {
                setError("");
                setReason("");
                setChosen(current => checked === true ? [...current, row.id] : current.filter(id => id !== row.id));
              }} />
            <span className="min-w-0 grow break-words">{row.description || row.costType.replaceAll("_", " ")}
              <span className="block text-xs text-muted-foreground">
                {row.vendorId === null ? "No supplier" : row.vendorName || "Assigned supplier"}{row.invoiceNumber && ` · ${row.invoiceNumber}`}
              </span>
            </span>
            <span className="tabular-nums">{money(row.amountCents)}</span>
          </Label>)}
        </fieldset>
        {selectionValid && open && <BillPicker orderId={orderId} vendorId={vendorId} userId={userId}
          disabled={busy || !available} onChoose={bill => { resetReview(); preview.mutate(bill); }} />}
        {chosen.length > 0 && !selectionValid && <p role="alert">Select up to 100 current charges.
          <Button size="sm" variant="outline" onClick={() => setChosen([])}>Clear selection</Button></p>}
        {preview.isPending && <p role="status">Checking the match…</p>}
      </> : <>
        <LinkReview review={shown} />
        {pending ? <div className="min-w-0 break-words text-sm">
          <p>{pending.body.request.reason}</p>
          {!approve.isPending && <p role="status">The result is unconfirmed. Retry sends the same approval.</p>}
        </div> : <>
          <Label className="block space-y-2">Reason for linking
            <Textarea maxLength={500} value={reason} placeholder="Enter at least 3 characters" onChange={event => setReason(event.target.value)} />
          </Label>
          {needsSupplier && <Label className="flex min-w-0 items-start gap-2">
            <Checkbox checked={assigned} onCheckedChange={value => setAssigned(value === true)} />
            <span className="min-w-0 break-words">Assign {shown.vendorName} to all selected charges missing a supplier.</span>
          </Label>}
          <Label className="flex items-start gap-2">
            <Checkbox checked={confirmed} onCheckedChange={value => setConfirmed(value === true)} />
            I verified the supplier, bill and charges.
          </Label>
        </>}
      </>}
      {stale && <p role="alert">These charges changed. Choose the current charges again.</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {shown && <ActionFooter
        secondaryAction={pending ? undefined : <Button variant="outline" onClick={resetReview}>Back</Button>}
        primaryAction={<Button disabled={!ready} onClick={submit}>
          {approve.isPending ? "Saving…" : pending ? "Retry saved link" : "Approve link"}
        </Button>} />}
    </DialogContent>
  </Dialog>;
}
