import React from "react";
import { Button } from "@/components/ui/button";
import { formatWorkspaceMoney } from "@/features/purchasing/purchase-workspace-format";
import type { PurchaseApprovalRecovery as Recovery, PurchaseApprovalRetryAvailable } from "@/lib/purchase-approval-command";

export function PurchaseApprovalRecovery({ recovery, error, pending, allowed, retry, onRecover, onRefresh }: {
  recovery: Recovery | null; error: string | null; pending: boolean; allowed: boolean;
  retry: PurchaseApprovalRetryAvailable | null;
  onRecover: (recovery: Recovery, retry?: PurchaseApprovalRetryAvailable) => void; onRefresh: () => void;
}) {
  const checkOnly = Boolean(recovery?.body.workspaceVersion);
  const canRetry = checkOnly && retry && retry.record.key === recovery?.key;
  function confirmRetry() {
    if (!canRetry || !retry || !recovery || !allowed || pending) return;
    const total = formatWorkspaceMoney(recovery.body.expectedTotalCents, "USD");
    if (window.confirm(`Retry the original approval of purchase #${recovery.body.purchaseOrderId} for ${total}? This can approve the order if the first request did not finish.`)) {
      onRecover(recovery, retry);
    }
  }
  return <>
    {error && <div role="alert" className="rounded-md border border-destructive p-3 text-sm">
      <p>{error}</p><Button type="button" variant="outline" onClick={onRefresh}>Retry approval recovery read</Button>
    </div>}
    {recovery && <div role="alert" className="space-y-2 rounded-md border border-amber-500 p-3 text-sm">
      <p className="font-medium">Purchase approval needs confirmation</p>
      <p>The saved request contains your previously reviewed terms for purchase #{recovery.body.purchaseOrderId}. Recover that request before approving another purchase.</p>
      {checkOnly && <p>Recover checks the saved result without sending another approval.</p>}
      {!allowed && <p>Approval permission is required to recover this saved request.</p>}
      <Button type="button" variant="outline" disabled={pending || !allowed} onClick={() => onRecover(recovery)}>{pending ? "Recovering approval..." : "Recover purchase approval"}</Button>
      {canRetry && <div className="space-y-2">
        <p>No final result was found. You can check again or retry the original approval with the same terms.</p>
        <Button type="button" variant="outline" disabled={pending || !allowed} onClick={confirmRetry}>Retry saved approval</Button>
      </div>}
    </div>}
  </>;
}
