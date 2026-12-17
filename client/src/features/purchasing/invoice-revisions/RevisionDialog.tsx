import { useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { invoiceRevisionInputSchema, type InvoiceRevisionContext, type InvoiceRevisionInput, type InvoiceRevisionPreview, type InvoiceRevisionResult } from "@shared/procurement/invoice-revision";
import { canonicalJson } from "@shared/utils/canonical-json";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ActionFooter, StatusPill } from "@/components/ui/workspace";
import { FinancialCommandRequestError } from "@/lib/financial-command";
import { formatPaymentAmount as money } from "@/lib/ap-payment-command";
import { approvalRequest, previewRevision, type RevisionRequest } from "./commands";
import { captureDraft, costInputs, paymentInputs, savedCost, type CashDraft } from "./draft";
import { ChargeEditor } from "./ChargeEditor";
import { PaymentEditor } from "./PaymentEditor";
import { ReviewEvidence, RevisionSummary } from "./RevisionReview";
import type { RevisionStart } from "./use-invoice-revisions";

type Reviewed = { input: InvoiceRevisionInput; preview: InvoiceRevisionPreview };
type Props = {
  start: RevisionStart;
  latest: InvoiceRevisionContext | null;
  unresolved: boolean;
  approve: (request: RevisionRequest) => Promise<InvoiceRevisionResult>;
  onClose: () => void;
  onReload: () => void;
};

export function RevisionDialog({ start, latest, unresolved, approve, onClose, onReload }: Props) {
  const { includeCharges, payment } = start;
  const [context, setContext] = useState(start.context);
  const [costs, setCosts] = useState(() => context.charges.filter(row => row.linked).map(savedCost));
  const [cash, setCash] = useState<CashDraft>(() => ({
    replacement: payment ? { paymentId: payment.paymentId, capture: captureDraft(payment) } : null,
    additions: [],
  }));
  const [reason, setReason] = useState("");
  const [evidenceReference, setReference] = useState("");
  const [reviewed, setReviewed] = useState<Reviewed | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [atCosts, setAtCosts] = useState(includeCharges);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<InvoiceRevisionResult | null>(null);
  const [discard, setDiscard] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const posting = useRef(false);
  function focusHeader() {
    requestAnimationFrame(() => {
      body.current?.scrollTo({ top: 0 });
      heading.current?.focus();
    });
  }
  function handleError(problem: unknown) {
    const stale = problem instanceof FinancialCommandRequestError && problem.status === 409;
    if (stale) onReload();
    setError(problem instanceof Error ? problem.message : "The revision could not be verified.");
    requestAnimationFrame(() => message.current?.focus());
  }
  const preview = useMutation({
    retry: false,
    mutationFn: async () => {
      const parsed = invoiceRevisionInputSchema.safeParse({
        sourceVersion: context.sourceVersion, charges: includeCharges ? costInputs(context, costs) : null,
        paymentPlan: paymentInputs(cash), evidenceReference, reason,
      });
      if (!parsed.success) {
        if (!includeCharges && !cash.replacement && !cash.additions.length) throw new Error("Choose a payment to correct or add a missing payment.");
        throw new Error("Check your reason and supporting reference. Each must be a single line of text.");
      }
      return { input: parsed.data, preview: await previewRevision(context, parsed.data) };
    },
    onSuccess: result => { setReviewed(result); setConfirmed(false); focusHeader(); },
    onError: handleError,
  });
  const submit = useMutation({
    retry: false,
    mutationFn: approve,
    onSuccess: result => { setSaved(result); focusHeader(); },
    onError: problem => { setConfirmed(false); handleError(problem); },
    onSettled: () => { posting.current = false; },
  });
  const pending = preview.isPending || submit.isPending;
  const recovering = unresolved && !pending && !saved;
  const changed = !pending && !saved && !recovering && latest?.sourceVersion !== context.sourceVersion;
  // A new version can reflect other downstream evidence. Reuse a draft only
  // when every invoice, payment and charge field still has the same source.
  const canRefreshDraft = changed && latest && canonicalJson({ ...latest, sourceVersion: context.sourceVersion }) === canonicalJson(context);
  const title = saved ? "Revision saved" : reviewed ? "Review revision" : atCosts ? "Shipment costs" : "Payments and evidence";
  const step = reviewed ? (includeCharges ? 3 : 2) : atCosts || !includeCharges ? 1 : 2;

  function next() {
    if (pending || posting.current || recovering || changed) return;
    setError("");
    if (atCosts) {
      try { costInputs(context, costs); }
      catch (problem) { handleError(problem); return; }
      setAtCosts(false);
      focusHeader();
    } else if (!reviewed) {
      preview.mutate();
    } else if (confirmed) {
      posting.current = true;
      submit.mutate(approvalRequest(reviewed.input, reviewed.preview));
    }
  }

  function back() {
    setError("");
    setConfirmed(false);
    if (reviewed) setReviewed(null);
    else setAtCosts(true);
    focusHeader();
  }

  function close() {
    if (pending) return;
    if (saved || recovering) onClose();
    else setDiscard(true);
  }

  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent className="max-h-[92dvh] max-w-2xl grid-cols-1 grid-rows-[auto_minmax(6rem,1fr)_auto] overflow-y-auto break-words" onInteractOutside={event => event.preventDefault()}>
      <DialogHeader>
        <DialogTitle ref={heading} tabIndex={-1}>{title}</DialogTitle>
        <DialogDescription>Invoice #{context.invoiceNumber} · {context.vendorName} · {money(context.amountCents)}</DialogDescription>
      </DialogHeader>
      {discard ? <>
        <p className="text-sm">Closing this draft will discard the changes. Nothing has been posted.</p>
        <ActionFooter primaryAction={<Button onClick={() => setDiscard(false)}>Keep editing</Button>}
          secondaryAction={<Button variant="outline" onClick={onClose}>Discard draft</Button>} />
      </> : saved ? <>
        <div className="min-w-0 space-y-4 overflow-y-auto">
          <p role="status" className="text-sm">Revision #{saved.revisionId} saved. The original records remain in history.</p>
          <RevisionSummary preview={saved.preview} />
        </div>
        <ActionFooter primaryAction={<Button onClick={onClose}>Done</Button>} />
      </> : <>
        <div ref={body} role="region" aria-label="Revision details" tabIndex={0}
          className="min-w-0 space-y-4 overflow-y-auto overscroll-contain px-1 py-1">
          <div><StatusPill tone="info">{"Step " + step + " of " + (includeCharges ? 3 : 2)}</StatusPill></div>
          {reviewed ? <>
            <RevisionSummary preview={reviewed.preview} />
            <ReviewEvidence context={context} input={reviewed.input} />
            {!recovering && <Label className="flex items-start gap-3 rounded-lg border p-3">
              <Checkbox checked={confirmed} disabled={pending || changed || !!error} onCheckedChange={value => setConfirmed(value === true)} />
              I verified the supplier bill, the payment records and the changes shown above.
            </Label>}
          </> : <fieldset disabled={pending} className="min-w-0 space-y-4">
            {atCosts ? <ChargeEditor context={context} costs={costs} onChange={rows => { setCosts(rows); setError(""); }} /> : <>
              <PaymentEditor context={context} cash={cash} onChange={draft => { setCash(draft); setError(""); }} />
              <div className="space-y-3 border-t pt-4">
                <Label className="grid grid-cols-1 gap-2">Supporting reference
                  <Input placeholder="Supplier statement or bank record" maxLength={200} value={evidenceReference} onChange={event => setReference(event.target.value)} />
                </Label>
                <Label className="grid grid-cols-1 gap-2">Reason for revision
                  <Input placeholder="What changed and why?" maxLength={500} value={reason} onChange={event => setReason(event.target.value)} />
                </Label>
                <p className="text-xs text-muted-foreground">Use references only. Leave out full bank and card numbers.</p>
              </div>
            </>}
          </fieldset>}
          {error && <p role="alert" ref={message} tabIndex={-1} className="text-sm text-destructive">{error}</p>}
          {changed && <div className="space-y-2 rounded-lg border p-3 text-sm" role="status">
            {!latest ? <>
              <p>The current invoice could not be verified. Your draft is still here.</p>
              <Button variant="outline" onClick={onReload}>Reload invoice</Button>
            </> : canRefreshDraft ? <>
              <p>AP needs another review. The amounts and records shown here are unchanged.</p>
              <Button variant="outline" onClick={() => { setContext(latest); back(); }}>Keep edits and review again</Button>
            </> : <>
              <p>The source records have changed. Keep this draft open to check your entries, or start over with the current records.</p>
              <Button variant="outline" onClick={close}>Close this draft</Button>
            </>}
          </div>}
          {recovering && <p className="text-sm">The outcome is uncertain. Use the saved approval on the invoice to check it safely.</p>}
        </div>
        {recovering ? <>
          <ActionFooter primaryAction={<Button onClick={onClose}>Return to invoice</Button>} />
        </> : <ActionFooter
          secondaryAction={(reviewed || (includeCharges && !atCosts))
            ? <Button variant="outline" disabled={pending} onClick={back}>{reviewed ? "Edit draft" : "Back"}</Button>
            : <Button variant="outline" disabled={pending} onClick={close}>Cancel</Button>}
          primaryAction={<Button disabled={pending || changed || (!!reviewed && (!confirmed || !!error))
            || (!atCosts && !reviewed && (!reason.trim() || !evidenceReference.trim()))} onClick={next}>
            {pending ? "Checking…" : atCosts ? "Continue to payments" : reviewed ? "Approve revision" : "Review changes"}
          </Button>} />}
      </>}
    </DialogContent>
  </Dialog>;
}
