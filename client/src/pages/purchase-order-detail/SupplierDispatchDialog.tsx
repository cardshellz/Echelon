import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type SupplierDispatchCommand, type SupplierDispatchEntry, type SupplierDispatchReview, supplierDispatchCommand,
} from "@shared/procurement/po-dispatch";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/lib/auth";
import {
  type DispatchMode, type DispatchRequest, DispatchRejected, dispatchLabels, dispatchUrl,
  canReviewSkip, readDispatchReview, readDispatchCopy, executeDispatch,
} from "@/lib/supplier-dispatch-command";

type Props = {
  poId: number;
  poNumber: string;
  defaultEmail: string;
  initialMode: DispatchMode;
  canSkipSending: boolean;
  isCurrent: () => boolean;
  close: () => void;
};

const titles = {
  skip_sending: "Skip sending this PO?",
  external: "Record an external supplier send",
  email: "Email PO to Vendor",
  history: "Supplier dispatch history",
};
const completion = {
  skip_sending: "Order placed without sending",
  external: "External send recorded", email: "Email queued", approve_copy: "Supplier copy approved",
  delivered: "Delivery confirmed", resolve_sent: "Send confirmed", resolve_failed: "Failed send confirmed",
};

function Copy({ html, title }: { html: string; title: string }) {
  return <iframe sandbox="allow-same-origin" referrerPolicy="no-referrer" className="w-full h-64" title={title} srcDoc={html} />;
}

function SavedCopy({ poId, item }: { poId: number; item: SupplierDispatchEntry }) {
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: [dispatchUrl(poId), item.channel, item.id], enabled: open, gcTime: 0, retry: false,
    queryFn: ({ signal }) => readDispatchCopy(poId, item, signal),
  });
  return <>
    <Button variant="outline" size="sm" onClick={() => setOpen(!open)} aria-expanded={open}>
      {open ? "Hide copy" : "View saved copy"}
    </Button>
    {open && (query.isError ? <p role="alert">Saved copy could not be verified.</p>
      : query.data ? <Copy html={query.data.html} title={`Saved ${item.channel} #${item.id}`} />
        : <p role="status">Loading copy…</p>)}
  </>;
}

type Confirm = (command: SupplierDispatchCommand) => void;

function HistoryItem({ item, review, canApprove, confirm }: {
  item: SupplierDispatchEntry; review: SupplierDispatchReview; canApprove: boolean; confirm: Confirm;
}) {
  const [reference, setReference] = useState("");
  const unknown = item.state === "unknown";
  const accepted = item.reason === "LOCAL_FINALIZE_FAILED_AFTER_SMTP_ACCEPT";
  const record = (kind: "resolve_failed" | "resolve_sent" | "delivered") => confirm({
    kind, channel: item.channel, dispatchId: item.id, reviewVersion: review.reviewVersion,
    evidenceReference: reference, confirmed: true,
  });
  const id = `evidence-${item.channel}-${item.id}`;
  return <li className="grid min-w-0 gap-2 break-words">
    <p><strong>{dispatchLabels[item.state]}</strong> · {item.channel === "external" ? "External" : "Email"} #{item.id}
      {item.destination && ` to ${item.destination}`}</p>
    <p className="text-sm text-muted-foreground">
      {new Date(item.requestedAt).toLocaleString()} · {item.actorId ?? "Operator unknown"}
      {item.intent && ` · ${item.intent}`}{item.documentId && ` · copy #${item.documentId}`}
    </p>
    {item.reference && <p className="text-sm">Reference · {item.reference}</p>}
    {item.deliveredAt && <p>Confirmed {new Date(item.deliveredAt).toLocaleString()}</p>}
    {item.state === "sent" && <p>Recipient delivery has not been confirmed.</p>}
    {item.state === "failed" && <p>Check the destination and approved copy before requesting a resend.</p>}
    {unknown && <p>{accepted
      ? "The provider accepted this message. Verify the reference to repair the order history."
      : "Verify the outcome with the supplier or provider before trying again."}</p>}
    {item.sourceRevision && item.reason !== "DOCUMENT_HELD"
      ? <SavedCopy poId={review.purchaseOrderId} item={item} />
      : <p>Verified original copy unavailable.</p>}
    {canApprove && (unknown || item.state === "sent") && <details>
      <summary>{unknown ? "Resolve provider outcome" : "Record delivery evidence"}</summary>
      <div className="grid gap-2 pt-2">
        <Label htmlFor={id}>Supplier reply or provider reference</Label>
        <Input id={id} maxLength={500} value={reference} onChange={event => setReference(event.target.value)} />
        {unknown ? <>
          <Button disabled={!reference.trim()} onClick={() => record("resolve_sent")}>Confirm sent</Button>
          {!accepted && <Button variant="outline" disabled={!reference.trim()} onClick={() => record("resolve_failed")}>
            Confirm failed
          </Button>}
        </> : <Button disabled={!reference.trim()} onClick={() => record("delivered")}>Confirm delivery</Button>}
      </div>
    </details>}
  </li>;
}

function Issue({ mode, review, defaultEmail, confirm }: {
  mode: "email" | "external"; review: SupplierDispatchReview; defaultEmail: string; confirm: Confirm;
}) {
  const [to, setTo] = useState(defaultEmail);
  const [cc, setCc] = useState("");
  const [message, setMessage] = useState("");
  const [reference, setReference] = useState("");
  const [checked, setChecked] = useState(false);
  const { intent, document, reviewVersion } = review;
  if (!document?.id) return null;
  const email = mode === "email";
  const details = { intent, documentId: document.id, reviewVersion, confirmed: true as const };
  const command = supplierDispatchCommand.safeParse(email
    ? { ...details, kind: mode, toEmail: to, ccEmail: cc.trim() || undefined, message: message.trim() || undefined }
    : { ...details, kind: mode, evidenceReference: reference });
  const repeat = intent !== "initial";
  return <div className="grid gap-2">
    {email ? <>
      <Label htmlFor="dispatch-to">Supplier email</Label>
      <Input id="dispatch-to" type="email" value={to} onChange={e => setTo(e.target.value)} placeholder="vendor@example.com" maxLength={320} />
      <Label htmlFor="dispatch-cc">Copy to (optional)</Label>
      <Input id="dispatch-cc" type="email" value={cc} onChange={e => setCc(e.target.value)} maxLength={320} />
      <Label htmlFor="dispatch-note">Message (optional)</Label>
      <Textarea id="dispatch-note" value={message} onChange={e => setMessage(e.target.value)} maxLength={10_000} />
    </> : <>
      <Label htmlFor="dispatch-reference">Where did you send this copy?</Label>
      <Input id="dispatch-reference" placeholder="Supplier portal receipt or email reference" value={reference}
        onChange={e => setReference(e.target.value)} maxLength={500} />
    </>}
    {repeat && <div className="flex items-center gap-2">
      <Checkbox id="dispatch-repeat" checked={checked} onCheckedChange={value => setChecked(value === true)} />
      <Label htmlFor="dispatch-repeat">{intent === "resend"
        ? "I confirm a resend of this supplier copy." : "I confirm dispatch of the amended order."}</Label>
    </div>}
    <Button disabled={!command.success || (repeat && !checked)} onClick={() => command.success && confirm(command.data)}>
      {email ? intent === "initial" ? "Queue Email" : intent === "resend" ? "Queue resend" : "Queue amended order"
        : "Confirm external send"}
    </Button>
  </div>;
}

export function SupplierDispatchDialog({ poId, poNumber, defaultEmail, initialMode, canSkipSending, isCurrent, close }: Props) {
  const { hasPermission } = useAuth();
  const { toast } = useToast();
  const client = useQueryClient();
  const [mode, setMode] = useState(initialMode);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [retry, setRetry] = useState<DispatchRequest>();
  const [problem, setProblem] = useState("");
  const review = useQuery({
    queryKey: [dispatchUrl(poId)], queryFn: ({ signal }) => readDispatchReview(poId, signal),
    retry: false, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const refresh = async () => {
    setProblem("");
    const updated = await review.refetch();
    if (updated.isSuccess) setRetry(undefined);
  };
  const record = async (request: DispatchRequest) => {
    if (submitting.current || !isCurrent()) return;
    submitting.current = true;
    setBusy(true);
    setProblem("");
    try {
      const receipt = await executeDispatch(request);
      if (!isCurrent()) return;
      setRetry(undefined);
      toast({ title: completion[receipt.kind] });
      if (receipt.kind === "approve_copy") await refresh();
      else close();
    } catch (error) {
      if (!isCurrent()) return;
      // A lost reply has no known outcome. Freeze the request, including its
      // key and document, until the user retries or reads current history.
      if (!(error instanceof DispatchRejected)) setRetry(request);
      setProblem(error instanceof DispatchRejected ? error.message
        : "Dispatch result could not be verified. Check history or retry the same request.");
    } finally {
      const order = `/api/purchase-orders/${poId}`;
      for (const url of [order, order + "/history", order + "/workspace", dispatchUrl(poId) + "/history", "/api/purchase-orders"]) {
        void client.invalidateQueries({ queryKey: [url] });
      }
      void client.invalidateQueries({ queryKey: ["/api/v1/procurement/orders", poId] });
      submitting.current = false;
      setBusy(false);
    }
  };
  const confirm: Confirm = command => {
    if (typeof globalThis.crypto?.randomUUID !== "function") {
      setProblem("Use a secure browser connection to record supplier dispatch.");
      return;
    }
    void record({ poId, key: crypto.randomUUID(), command });
  };
  const data = review.data;
  const copy = data?.document;
  const email = hasPermission("purchasing", "edit");
  const external = hasPermission("purchasing", "create");
  const approve = hasPermission("purchasing", "approve");
  const skipping = mode === "skip_sending";
  const reviewed = data && !review.isError && !review.isFetching && !busy && !retry;
  // Intent describes the next email. Even a definitively failed attempt
  // makes the next email a resend. Only the server can verify that failure.
  const skipAllowed = canSkipSending && external && data?.canSkipSending === true && !data.blocked &&
    canReviewSkip(data);
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent className={skipping ? "max-w-md" : "max-w-2xl overflow-y-auto"}>
      <DialogHeader>
        <DialogTitle>{titles[mode]}</DialogTitle>
        <DialogDescription>{poNumber} · {skipping
          ? "Mark the order as placed without emailing the supplier or recording an external send."
          : mode === "external"
          ? "Confirm only after sending this exact copy outside Echelon. This does not send an email."
          : mode === "email" ? "Check this copy and its destination before queuing email."
            : "Review previous sends and delivery evidence."}</DialogDescription>
      </DialogHeader>
      {problem && <p role="alert">{problem}</p>}
      {review.isError && <p role="alert">Dispatch information could not be verified. Refresh to check the order.</p>}
      {review.isFetching && <p role="status">Checking supplier dispatch…</p>}
      {busy && <p role="status">Saving confirmation…</p>}
      {reviewed && data && skipping && !skipAllowed && <p role="status">
        {data.sendingSkipped ? "Sending was already skipped." : data.blocked || "Skipping is unavailable. Check the order and supplier dispatch history."}
      </p>}
      {reviewed && data && !skipping && <div className="grid min-w-0 gap-4" key={data.reviewVersion}>
        {mode === "external" && skipAllowed && <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm">Order already in progress?</span>
          <Button size="sm" variant="outline" onClick={() => setMode("skip_sending")}>Skip sending</Button>
        </div>}
        {mode === "history" && data.sendingSkipped && <p>Sending was skipped when the order was placed.</p>}
        {data.blocked && <p role="status">{data.blocked}</p>}
        {data.entries.length > 0 ? <ul className="grid min-w-0 gap-4">
          {data.entries.map(item => <HistoryItem key={item.channel + item.id} item={item} review={data}
            canApprove={approve} confirm={confirm} />)}
        </ul> : mode === "history" && <p>No recorded supplier dispatches.</p>}
        {!data.blocked && copy && <>
          <p><strong>Revision {copy.revisionNumber}</strong>
            {copy.id && ` · Approved copy #${copy.id} by ${copy.approvedBy}`}</p>
          {(!copy.id || mode !== "history") && <Copy html={copy.html} title="Supplier copy for review" />}
          {!copy.id ? <>
            <p>This order has no saved approved copy. A purchasing approver must review this document before dispatch.</p>
            {approve && <Button onClick={() => confirm({ kind: "approve_copy", reviewVersion: data.reviewVersion, confirmed: true })}>
              Approve this copy without sending
            </Button>}
          </> : mode === "history" ? <div className="flex flex-wrap gap-2">
            {email && <Button onClick={() => setMode("email")}>Email supplier</Button>}
            {external && <Button variant="outline" onClick={() => setMode("external")}>Record external send</Button>}
          </div> : (mode === "email" ? email : external) && <Issue mode={mode} review={data}
            defaultEmail={defaultEmail} confirm={confirm} />}
        </>}
      </div>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" disabled={busy} onClick={close}>Cancel</Button>
        {(!skipping || review.isError || problem || (reviewed && !skipAllowed)) &&
          <Button variant="outline" disabled={busy || review.isFetching} onClick={() => void refresh()}>Refresh history</Button>}
        {skipping && reviewed && data && skipAllowed && !problem && (
          <Button onClick={() => confirm({ kind: "skip_sending", reviewVersion: data.reviewVersion, confirmed: true })}>
            Skip sending
          </Button>
        )}
        {retry && <Button disabled={busy || review.isFetching} onClick={() => void record(retry)}>Retry same request</Button>}
      </div>
    </DialogContent>
  </Dialog>;
}
