import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { receiptCorrectionReviewSchema } from "@shared/procurement/receipt-reversal-command";
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";

type Target = { scope: "line" | "order"; lineId?: number } | null;

export function useCorrectionReview(target: Target, receiptId: number | undefined, quantity: string, disabled: boolean) {
  const { user } = useAuth();
  const scope = target?.scope;
  const targetId = scope === "line" ? target?.lineId : receiptId;
  const [reference, setReference] = useState("");
  const [confirmed, setConfirmed] = useState("");
  const read = useQuery({
    queryKey: ["receipt-correction-review", user?.id, scope, targetId, receiptId],
    enabled: !!scope && !!targetId && !!receiptId && !!user?.id && !disabled,
    staleTime: 0, gcTime: 0, retry: false, refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const resource = scope === "line" ? "receiving-lines" : "receiving-orders";
      const response = await fetch(`/api/procurement/${resource}/${targetId}/reverse/review`, { credentials: "include", signal });
      if (!response.ok) throw new Error("Unable to verify current receipt and inventory evidence.");
      const result = receiptCorrectionReviewSchema.parse(await response.json());
      if (result.action !== scope || result.targetId !== targetId || result.receivingOrderId !== receiptId ||
          (scope === "line" && (result.lines.length !== 1 || result.lines[0].lineId !== targetId))) {
        throw new Error("The correction review does not match this receipt.");
      }
      return result;
    },
  });
  const review = read.data;
  const insufficient = review?.lines.some(line =>
    (scope === "line" ? Number(quantity) : line.remainingQty) > Math.min(line.remainingQty, line.availableQty));
  const confirmation = review ? JSON.stringify([review.reviewVersion, quantity, reference.trim()]) : "";
  const blocked = !review || read.isFetching || read.isError || insufficient || (review.requiresConsumptionReview &&
    (!review.canReviewConsumption || reference.trim().length < 3 || confirmed !== confirmation));
  function reset() { setReference(""); setConfirmed(""); }
  return {
    blocked, reset,
    payload: !blocked && review ? { reviewVersion: review.reviewVersion, ...(review.requiresConsumptionReview
      ? { consumptionReview: { confirmed: true as const, evidenceReference: reference.trim() } } : {}) } : null,
    panel: disabled ? null : <section className="space-y-2 text-sm" aria-label="Correction review">
      {read.isFetching ? <p>Checking available stock…</p> : read.isError || !review
        ? <p role="alert">Unable to verify the current receipt and inventory. Refresh the review.</p>
        : <>
          {review.lines.map(line => <p key={line.lineId}>Line #{line.lineId} · {line.availableQty.toLocaleString()} free of {line.remainingQty.toLocaleString()} recorded units
            {line.unitsPerVariant ? ` · ${line.unitsPerVariant} pieces per unit` : ""}
            {line.linkedInvoiceCount ? ` · ${line.linkedInvoiceCount} invoice(s) will be flagged for AP review` : ""}</p>)}
          {insufficient && <p role="alert">Only free stock from the original receipt can be corrected. Choose fewer units or reconcile the unavailable stock first.</p>}
          {review.requiresConsumptionReview && <>
            <p>Some stock was sold or used. Confirm the remaining physical count and check the original sale or use.</p>
            {!review.canReviewConsumption ? <p role="alert">An operator with the additional review permission must confirm this correction.</p>
              : <>
                <Label htmlFor="correction-reference">Recount or sale reference</Label>
                <Input id="correction-reference" value={reference} maxLength={500}
                  onChange={event => { setReference(event.target.value); setConfirmed(""); }} />
                <Label className="flex items-start gap-2">
                  <Checkbox checked={confirmed === confirmation} onCheckedChange={value => setConfirmed(value === true ? confirmation : "")} />
                  I verified the prior use and the count being corrected.
                </Label>
              </>}
          </>}
        </>}
      <Button size="sm" variant="ghost" disabled={read.isFetching} onClick={() => { setConfirmed(""); void read.refetch(); }}>Refresh correction review</Button>
    </section>,
  };
}
