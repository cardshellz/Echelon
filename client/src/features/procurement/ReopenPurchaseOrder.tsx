import { useId, useState } from "react";
import { poReopenRequest, type PoReopenPreview } from "@shared/procurement/po-reopen";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/lib/auth";
import { previewReopen } from "@/features/po-edit/po-revision-command";
import type { PoRevision } from "@/features/po-edit/use-po-revision";
import { formatWorkspaceMoney } from "@/features/purchasing/purchase-workspace-format";

interface Props {
  poId: number;
  updatedAt: string;
  revision: PoRevision;
  disabled?: boolean;
  recoveryOnly?: boolean;
  onReopened?: () => void;
}

export function ReopenPurchaseOrder({ poId, updatedAt, revision, disabled, recoveryOnly, onReopened }: Props) {
  const { hasPermission } = useAuth();
  const inputId = useId();
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<PoReopenPreview | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saved = revision.saved?.body.kind === "reopen" ? revision.saved : null;
  if (!hasPermission("purchasing", "approve") || !hasPermission("purchasing", "edit") || !!recoveryOnly !== !!saved) return null;

  const current = preview?.purchaseOrderId === poId && preview.expectedUpdatedAt === updatedAt ? preview : null;
  const request = poReopenRequest.safeParse({ reason, expectedUpdatedAt: updatedAt });
  const busy = revision.pending || reviewing;
  async function proceed() {
    setError(null);
    try {
      if (saved) {
        await revision.submit(saved.body, saved, onReopened);
      } else if (!request.success || disabled || revision.blocked) {
        throw new Error("Enter a reason of at least 10 characters and check the current order.");
      } else if (!current) {
        setReviewing(true);
        setPreview(await previewReopen(poId, request.data));
        return;
      } else {
        await revision.submit({ kind: "reopen", purchaseOrderId: poId,
          change: { ...request.data, previewVersion: current.previewVersion } }, undefined, onReopened);
      }
    } catch (failure) {
      setPreview(null);
      setError(failure instanceof Error ? failure.message : "Unable to confirm the change. Check this order again.");
    } finally {
      setReviewing(false);
    }
  }

  return <div className="w-full space-y-2 text-sm">
    {saved?.body.kind === "reopen" ? <p role="status">Return to draft is unconfirmed. Reason: {saved.body.change.reason}</p> : <>
      <Label htmlFor={inputId}>Reason for reopening</Label>
      <Input id={inputId} value={reason} maxLength={1000} placeholder="Describe the change in at least 10 characters"
        disabled={busy || disabled || revision.blocked}
        onChange={event => { setReason(event.target.value); setPreview(null); setError(null); }} />
      {current && <p role="status">{current.poNumber} · Revision {current.revisionNumber} · {current.lineCount} lines · {formatWorkspaceMoney(current.totalCents, current.currency)}.
        {" "}This removes approval. All amounts stay unchanged and nothing is sent to the supplier.</p>}
    </>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <Button type="button" disabled={busy || (!saved && (disabled || revision.blocked || !request.success))}
      onClick={proceed}>{saved ? "Retry saved return to draft" : current ? "Return to draft" : "Review reopening"}</Button>
  </div>;
}
