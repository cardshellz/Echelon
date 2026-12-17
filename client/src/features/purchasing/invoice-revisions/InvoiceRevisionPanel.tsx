import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { WorkspacePanel } from "@/components/ui/workspace";
import { financialCommandNeedsRecovery } from "@/lib/financial-command";
import { sendRevision, type RevisionRequest } from "./commands";
import { RevisionDialog } from "./RevisionDialog";
import { RevisionHistory, RevisionSummary } from "./RevisionReview";
import type { InvoiceRevisionActions } from "./use-invoice-revisions";

export function PaymentCorrectionButton({ actions, paymentId, paymentNumber }: {
  actions: InvoiceRevisionActions; paymentId: number; paymentNumber: string;
}) {
  const correct = actions.correctionFor(paymentId);
  return correct ? <Button size="sm" variant="outline" aria-label={"Correct " + paymentNumber} onClick={correct}>Correct</Button> : null;
}

export function InvoiceRevisionPanel({ actions, onReload }: { actions: InvoiceRevisionActions; onReload: () => void }) {
  const { start, query, context, current, canOpen, open, refreshRecovery } = actions;

  async function approve(request: RevisionRequest) {
    if (!current) throw new Error("Sign in as the original approver before continuing.");
    const { store } = current;
    try {
      const intent = store.acquire(request, () => crypto.randomUUID());
      // Keep the immutable intent and key until the endpoint confirms a
      // matching receipt or a terminal rejection. A lost response can commit.
      const receipt = await sendRevision(intent).catch(error => {
        if (!financialCommandNeedsRecovery(error)) store.complete(intent.key);
        throw error;
      });
      store.complete(intent.key);
      return receipt;
    } finally {
      refreshRecovery();
      onReload();
    }
  }

  const retry = useMutation({ mutationFn: approve, retry: false });
  if (!actions.allowed) return null;
  const pending = current?.intent;
  const history = context?.history ?? [];
  const available = context?.canReviseCharges || context?.canCorrectPayments;
  const showPanel = !!start || available || history.length || pending || current?.error || retry.data || retry.error;
  if (!showPanel) {
    if (query.error) return <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
      Invoice revision details are unavailable.
      <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Reload revisions</Button>
    </div>;
    if (!context || !["paid", "partially_paid", "approved"].includes(context.status)) return null;
    return <p className="text-sm text-muted-foreground">{context.paymentReason ?? context.chargeReason}</p>;
  }

  return <WorkspacePanel title="Invoice revisions" className="min-w-0 space-y-3 break-words"
    description={available ? "Original records are locked. Review a correction to keep the full history." : undefined}>
    {start && <RevisionDialog start={start} latest={context} approve={approve} onReload={onReload}
      unresolved={actions.unresolved} onClose={actions.close} />}
    {current?.error && <p role="alert">{current.error}</p>}
    {pending && !start && <section aria-label="Recover approval" className="space-y-3 text-sm">
      <p role="alert">The last approval is unconfirmed. Retry the same request before making another change.</p>
      <p>{pending.body.input.reason} · {pending.body.input.evidenceReference}</p>
      <RevisionSummary preview={pending.body.preview} />
      <Button disabled={retry.isPending} onClick={() => retry.mutate(pending.body)}>Retry saved approval</Button>
    </section>}
    {retry.error && <p role="alert" className="text-sm text-destructive">{retry.error.message}</p>}
    {retry.data && !pending && <p role="status" className="text-sm">Revision #{retry.data.revisionId} confirmed.</p>}
    {!actions.unresolved && available && <div className="flex flex-wrap gap-2">
      {context.canReviseCharges && <Button size="sm" variant="outline" disabled={!canOpen} onClick={() => open(true)}>
        Revise invoice
      </Button>}
      {context.canCorrectPayments && <Button size="sm" variant="outline" disabled={!canOpen} onClick={() => open(false)}>
        Correct payments
      </Button>}
    </div>}
    {!context?.canReviseCharges && context?.shipmentId && context.chargeReason && <p className="text-sm text-muted-foreground">{context.chargeReason}</p>}
    <RevisionHistory history={history} />
  </WorkspacePanel>;
}
