import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { valuationApprovalResultSchema, valuationPreviewSchema, type ValuationPreview } from "@shared/procurement/valuation-approval";
import { canonicalJson } from "@shared/utils/canonical-json";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { ActionFooter, MetricStrip, StatusPill } from "@/components/ui/workspace";
import { financialCommandFetchJson, FinancialCommandRequestError, financialCommandNeedsRecovery,
  shouldRetryFinancialCommand, financialCommandRetryDelay } from "@/lib/financial-command";
import { invalidatePurchaseCosts } from "@/lib/invalidate-purchase-costs";
import { exactMoneyAsInput } from "@/lib/exact-money-input";
import { createValuationIntentStore, type ValuationIntent } from "./valuation-intent";

const money = (amount: number | null, scale: 2 | 4 = 4) => amount === null ? "Unverified"
  : `${amount < 0 ? "−" : ""}$${exactMoneyAsInput(Math.abs(amount), scale)}`;

function Impact({ review, finalized }: { review: ValuationPreview; finalized: boolean }) {
  const delta = review.deltaMills;
  return <>
    <MetricStrip aria-label="Change in cost" metrics={[
      { label: "Stock value change", value: money(delta.stock) },
      { label: "Past sales cost change", value: money(delta.costOfGoodsSold) },
      ...(delta.variance ? [{ label: "Inventory variance", value: money(delta.variance) }] : []),
      ...(delta.returns ? [{ label: "Supplier returns", value: money(delta.returns) }] : []),
    ]} />
    {review.charges.length > 0 ? <section aria-label="Charges" className="space-y-2 text-sm">
      <p className="font-medium">{finalized ? "Confirmed charges" : "Charges to confirm"}</p>
      {review.charges.map(row => <p key={`${row.shipmentId}:${row.chargeId}`} className="flex justify-between gap-2">
        <span>{row.kind.replaceAll("_", " ")} · {row.shipmentId ? `Shipment #${row.shipmentId}` : "Purchase order"}</span>
        <strong className="tabular-nums">{money(row.amountCents, 2)}</strong>
      </p>)}
      <p className="text-muted-foreground">Shipment totals may cover more than one order. Only this order’s share applies here.</p>
    </section> : <p className="text-sm">No additional charges are recorded.</p>}
    <details className="space-y-2 text-sm">
      <summary className="cursor-pointer font-medium">Cost breakdown</summary>
      {review.sources.map(row => <p key={`${row.lineId}:${row.shipmentLineId}:${row.component}`}>
        Line #{row.lineId} · {row.component}{row.shipmentLineId && ` · Shipment line #${row.shipmentLineId}`} · {money(row.totalMills)} for {row.basePieces.toLocaleString()} pieces
      </p>)}
      {review.inventory.map(row => <p key={row.lotId}>{row.lotNumber} · {row.onHandUnits.toLocaleString()} on hand · {money(row.beforeMills)} → {money(row.afterMills)}</p>)}
      {review.impact.orderCosts.map(row => <p key={row.costId}>Order #{row.orderId} · {money(row.totalMills.before)} → {money(row.totalMills.after)}</p>)}
    </details>
  </>;
}

export function ValuationApproval({ userId, orderId, label = "Review final costs", focusOnArrival }: {
  userId: string; orderId: number; label?: string; focusOnArrival?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focusOnArrival) return;
    // Opening the dialog requests a fresh preview. Navigation only focuses the trigger.
    trigger.current?.focus({ preventScroll: true });
    trigger.current?.scrollIntoView({ block: "center" });
  }, [focusOnArrival]);
  const client = useQueryClient();
  const [store] = useState(() => createValuationIntentStore(userId, orderId, () => sessionStorage));
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<ValuationPreview | null>(null);
  const [saved, setSaved] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState<ValuationIntent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const active = useRef(false);
  const preview = useMutation({
    mutationFn: async () => {
      const value = valuationPreviewSchema.parse(await financialCommandFetchJson(`/api/purchase-orders/${orderId}/cost-revisions/preview`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }));
      if (value.purchaseOrderId !== orderId) throw new Error("The costs belong to another order.");
      return value;
    },
    onSuccess: value => setReview(value),
    onError: failure => setError(failure.message),
  });
  function load() {
    setConfirmed(false);
    setReview(null);
    setError(null);
    setSaved(false);
    try {
      const intent = store.read();
      setPending(intent);
      if (intent) setReview(intent.body.preview);
      else preview.mutate();
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Browser recovery is unavailable."); }
  }
  const approval = useMutation({
    mutationFn: async (intent: ValuationIntent) => {
      const result = valuationApprovalResultSchema.safeParse(await financialCommandFetchJson(
        `/api/cost-revisions/${intent.body.preview.sourceVersion}/finalizations`, {
          method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": intent.key },
          body: JSON.stringify(intent.body.request),
        }));
      if (!result.success || canonicalJson(result.data.preview) !== canonicalJson(intent.body.preview))
        throw new FinancialCommandRequestError("Retry this approval to verify the result.", {
          status: 200, ambiguous: true, retryable: true, code: "VALUATION_RESULT_UNVERIFIED",
        });
    },
    retry: shouldRetryFinancialCommand, retryDelay: financialCommandRetryDelay,
    onSuccess: (_, intent) => {
      setSaved(true);
      setPending(null);
      try { store.complete(intent.key); }
      catch (failure) { setError(failure instanceof Error ? failure.message : "Reopen to verify this saved approval."); }
    },
    onError: (failure, intent) => {
      setError(failure instanceof Error ? failure.message : "Retry the saved approval to verify its result.");
      if (!financialCommandNeedsRecovery(failure)) {
        try { store.complete(intent.key); setPending(null); setReview(null); }
        catch { setError("Reopen the review to verify this approval before retrying."); }
      }
    },
    onSettled: () => { active.current = false; void invalidatePurchaseCosts(client); },
  });
  function submit() {
    if (!review || active.current || saved || review.state !== "ready" || (!confirmed && !pending)) return;
    try {
      const intent = pending ?? store.acquire({ preview: review, request: {
        purchaseOrderId: orderId, previewVersion: review.previewVersion,
        chargeConfirmation: review.charges.length ? "all_confirmed" : "no_charges",
      } }, () => crypto.randomUUID());
      active.current = true;
      setError(null);
      setPending(intent);
      approval.mutate(intent);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Could not save the approval for retry."); }
  }
  const busy = approval.isPending || preview.isPending;
  const finalized = saved || review?.state === "finalized";
  return <Dialog open={open} onOpenChange={next => {
    if (busy) return;
    setOpen(next);
    if (next) load();
  }}>
    <DialogTrigger asChild><Button ref={trigger} className="focus:ring-2 focus:ring-ring" size="sm" variant="outline">{label}</Button></DialogTrigger>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>{finalized ? "Approved costs" : review?.previous ? "Review cost changes" : "Review final costs"}</DialogTitle>
        <DialogDescription>Purchase order #{orderId} · Approval updates stock value and historical cost of goods sold. Quantities and payments stay the same.</DialogDescription>
      </DialogHeader>
      {preview.isPending && <p role="status">Checking receipts, supplier bills and stock…</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {review && <><div><StatusPill tone={finalized ? "positive" : "attention"}>{finalized ? "Finalized" : pending ? "Awaiting confirmation" : "Provisional"}</StatusPill></div>
        <Impact review={review} finalized={finalized} />
        {!finalized && !pending && <Label className="flex items-start gap-2 text-sm">
          <Checkbox checked={confirmed} onCheckedChange={value => setConfirmed(value === true)} />
          {review.charges.length ? "I confirm all charges are included and correct." : "I confirm no additional charges apply."}
        </Label>}
      </>}
      {review && !finalized ? <ActionFooter primaryAction={<Button onClick={submit} disabled={busy || (!pending && !confirmed)}>
        {approval.isPending ? "Saving…" : pending ? "Retry saved approval" : review.previous ? "Approve adjustments" : "Approve final costs"}
      </Button>} /> : !busy && <Button variant="outline" onClick={() => finalized ? setOpen(false) : load()}>
        {finalized ? "Done" : "Check costs again"}
      </Button>}
    </DialogContent>
  </Dialog>;
}
