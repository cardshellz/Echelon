import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ActionFooter, MetricStrip, StatusPill } from "@/components/ui/workspace";
import { DockRetryAvailable, loadDockReview, type DockCommand, type DockRecovery, type DockReview } from "@/lib/dock-posting";

const quantity = (value: number) => value.toLocaleString("en-US");

function UnknownPacks({ holds }: { holds: DockReview["unconvertedHolds"] }) {
  if (!holds.length) return null;
  return <div className="space-y-1 rounded-lg border p-3 text-sm">
    <p className="font-medium">Held separately · piece count unknown</p>
    {holds.map(hold => <p key={hold.observationId}>Hold #{hold.observationId} · {quantity(hold.quantity)} {hold.unitLabel ?? "units"}</p>)}
  </div>;
}

function PostingReview({ review, pending, blocked, onCancel, onPost }: {
  review: DockReview; pending: boolean; blocked: boolean; onCancel(): void; onPost(command: DockCommand): void;
}) {
  const [confirmExtra, setConfirmExtra] = useState(false);
  const noStock = !review.acceptedPieces && !review.heldPieces && !review.unconvertedHolds.length;
  const empty = noStock && !review.resolvedHoldIds;
  const staged = review.lines.some(line => line.staged);
  const hasExtra = review.overLines.length > 0;
  return <>
    <MetricStrip aria-label="Pieces to post" metrics={[
      { label: "Accepted pieces", value: quantity(review.acceptedPieces), detail: "To add to inventory" },
      { label: "Held pieces", value: quantity(review.heldPieces), detail: "Unavailable for sale" },
    ]} />
    <UnknownPacks holds={review.unconvertedHolds} />
    {noStock && review.resolvedHoldIds && <p className="text-sm">All holds have been resolved. Closing this receipt adds no stock.</p>}
    {review.lines.length > 0 && <ul aria-label="Receipt destinations" className="min-w-0 divide-y">
      {review.lines.map(line => <li key={line.lineId} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-3 text-sm">
        <div className="min-w-0">
          <p className="break-words font-medium">{line.productName || line.sku || `Receipt line #${line.lineId}`}</p>
          <p className="text-xs text-muted-foreground">
            {line.productName && line.sku && `${line.sku} · `}
            {line.poNumber ? `${line.poNumber} · ` : line.purchaseOrderId && `PO #${line.purchaseOrderId} · `}
            {line.orderLineNumber ? `Line ${line.orderLineNumber} · ` : line.purchaseOrderLineId && `Order line #${line.purchaseOrderLineId} · `}
            {line.inboundShipmentLineId && `Shipment line #${line.inboundShipmentLineId} · `}
            {line.expectedPieces === null ? "Expected unknown" : quantity(line.expectedPieces) + " expected"}
          </p>
        </div>
        <div className="min-w-0 text-right">
          <p className="font-semibold tabular-nums">{quantity(line.acceptedPieces)} accepted</p>
          {!!line.unitsPerVariant && line.unitsPerVariant > 1 && line.receivedQty !== undefined &&
            <p className="text-xs text-muted-foreground">{quantity(line.receivedQty)} packs × {quantity(line.unitsPerVariant)} pieces</p>}
          {line.acceptedPieces > 0 && <p className="break-words text-xs text-muted-foreground">
            {line.staged ? "Dock" : "Direct to bin"} · {line.destinationCode}
          </p>}
        </div>
      </li>)}
    </ul>}
    {review.lines.some(line => line.purchaseOrderLineId) &&
      <p className="text-sm text-muted-foreground">Shortages stay open on the order. Payment is reviewed separately.</p>}
    {hasExtra && <div className="space-y-2 rounded-lg border p-3 text-sm">
      <StatusPill tone="attention">Extra pieces</StatusPill>
      {review.overLines.map(line => <p key={line.lineId}>
        {line.sku || `Line #${line.lineId}`} · order line #{line.purchaseOrderLineId}
        {line.inboundShipmentLineId && ` · shipment line #${line.inboundShipmentLineId}`} · {quantity(line.expectedQty)} expected, {quantity(line.receivedQty)} received
      </p>)}
      <Label className="flex min-h-11 items-center gap-3 font-medium">
        <Checkbox checked={confirmExtra} onCheckedChange={value => setConfirmExtra(value === true)} disabled={pending || blocked} />
        I confirm these extra pieces on this delivery.
      </Label>
    </div>}
    {empty && <p role="alert">Count or hold at least one item before posting.</p>}
    <ActionFooter className="sticky bottom-0" summary={staged ? "Directed putaway follows posting." : undefined}
      secondaryAction={<Button variant="outline" className="min-h-11" onClick={onCancel} disabled={pending}>Back to count</Button>}
      primaryAction={<Button className="min-h-11" data-testid="btn-post-receipt"
        disabled={pending || blocked || empty || hasExtra !== confirmExtra}
        onClick={() => onPost({ kind: "post", review, confirmExtra })}>
        {pending ? "Posting…" : noStock ? "Close receipt" : staged ? "Post to dock" : review.acceptedPieces ? "Post receipt" : "Post holds only"}
      </Button>} />
  </>;
}

export function DockReviewDialog({ receiptId, receiptNumber, pending, blocked, onCancel, onPost }: {
  receiptId: number; receiptNumber: string; pending: boolean; blocked: boolean; onCancel(): void; onPost(command: DockCommand): void;
}) {
  // Mount for a single explicit review. Never swap a fresh stock snapshot in
  // underneath a confirmation after focus, reconnect or background refresh.
  const result = useQuery({
    queryKey: ["dock-review", receiptId],
    queryFn: ({ signal }) => loadDockReview(receiptId, signal),
    gcTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  return <Dialog open onOpenChange={open => { if (!open && !pending) onCancel(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] min-w-0 max-w-2xl overflow-y-auto [&>*]:min-w-0" data-testid="dock-review">
      <DialogHeader className="pr-8 text-left">
        <DialogTitle>Review receipt</DialogTitle>
        <DialogDescription>{receiptNumber} · Confirm the saved counts and where the goods will go.</DialogDescription>
      </DialogHeader>
      {result.isFetching ? <p role="status">Checking saved counts…</p>
        : result.isError || !result.data ? <>
          <p role="alert" className="text-sm text-destructive">{result.error?.message || "The receipt could not be reviewed."}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={onCancel}>Back to count</Button>
            <Button onClick={() => void result.refetch()}>Check again</Button>
          </div>
        </> : <PostingReview key={result.data.reviewVersion} review={result.data} pending={pending} blocked={blocked} onCancel={onCancel} onPost={onPost} />}
    </DialogContent>
  </Dialog>;
}

export function DockPostingRecovery({ saved, pending, failure, disabled, onRecover }: {
  saved: DockRecovery; pending: boolean; failure: Error | null; disabled: boolean; onRecover(command: DockCommand): void;
}) {
  const { acceptedPieces, heldPieces, unconvertedHolds, allowOverReceipt } = saved.body;
  const retry = failure instanceof DockRetryAvailable && failure.record.key === saved.key ? failure : null;
  return <div role="alert" className="space-y-2 rounded-lg border p-3 text-sm">
    <p className="font-semibold">Check the saved posting</p>
    <p>Receipt #{saved.body.receivingOrderId} · {quantity(acceptedPieces)} accepted pieces · {quantity(heldPieces)} held pieces
      {allowOverReceipt && " · extra pieces confirmed"}</p>
    <UnknownPacks holds={unconvertedHolds} />
    {failure && <p>{failure.message}</p>}
    <div className="flex flex-wrap gap-2">
      <Button className="min-h-11" disabled={disabled || pending} onClick={() => onRecover({ kind: "check", saved })}>Check posting status</Button>
      {retry && <Button className="min-h-11" variant="outline" disabled={disabled || pending}
        onClick={() => onRecover({ kind: "retry", authorization: retry })}>Retry this exact posting</Button>}
    </div>
  </div>;
}
