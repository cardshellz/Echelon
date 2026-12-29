import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  holdReasons,
  holdTeams,
  reviewPolicy,
  placeHoldSchema,
  reviewHoldSchema,
  type HoldDetail,
  type HoldRecord,
  type HoldResult,
  type HoldTeam,
  type PlaceHold,
  type ReviewHold,
} from "@shared/types/warehouse-holds";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { StatusPill } from "@/components/ui/workspace";
import { useToast } from "@/hooks/use-toast";
import { holdKey, sendHold, useHoldDetail, type HoldTarget } from "./hold-api";

const syncLabels = {
  queued: "Shipping update pending",
  processed: "Shipping update processed",
  failed: "Shipping update failed",
  unknown: "Shipping status unverified",
  review: "Shipment review required",
  none: "No shipping update needed",
};
const scopeKey = (itemId: number | null) => (itemId === null ? "order" : String(itemId));
const time = (value: string) => new Date(value).toLocaleString();

export function HoldSummary({ hold }: { hold: HoldRecord }) {
  return (
    <div className="space-y-1 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill tone={hold.overdue ? "error" : "attention"}>
          {hold.kind === "system"
            ? hold.sync === "queued"
              ? "Pending"
              : "System review"
            : hold.overdue
              ? "Overdue"
              : "On hold"}
        </StatusPill>
        <strong>
          {hold.sku ?? (hold.itemId ? "Line " + hold.itemId : "Entire order")} · {hold.reason}
        </strong>
      </div>
      {hold.kind === "system" && hold.sync === "failed" && (
        <p className="text-destructive">Shipping update failed. Review this order in shipping.</p>
      )}
      {hold.note && <p className="break-words">{hold.note}</p>}
      {hold.kind !== "system" && (
        <>
          <p>
            {hold.placedBy ?? "Unknown staff member"} · {hold.placedAt ? time(hold.placedAt) : "Time unavailable"}
          </p>
          <p>
            {hold.owner && holdTeams[hold.owner]} ·{" "}
            {hold.reviewAt ? "Review by " + time(hold.reviewAt) : "Review required now"}
          </p>
          {hold.overdue && <strong className="text-destructive">Escalated to management</strong>}
          {hold.lastDecision && <p className="break-words">Last decision · {hold.lastDecision}</p>}
          <p className={hold.sync === "failed" ? "text-destructive" : "text-muted-foreground"}>
            {syncLabels[hold.sync]}
          </p>
        </>
      )}
    </div>
  );
}

type Props = { target: HoldTarget; close: () => void; onSaved?: (result: HoldResult) => void };
type Submission = { itemId: number | null; body: PlaceHold | ReviewHold };

export function HoldDialog({ target, close, onSaved }: Props) {
  const detail = useHoldDetail(target.orderId);
  const client = useQueryClient();
  const { toast } = useToast();
  const [scope, setScope] = useState(target.itemId === undefined ? "" : scopeKey(target.itemId));
  const [decision, setDecision] = useState("");
  const [team, setTeam] = useState("");
  const [note, setNote] = useState("");
  const [reviewAt, setReviewAt] = useState("");
  const last = useRef<{ key: string; id: string } | undefined>(undefined);
  const sending = useRef(false);
  const mutation = useMutation({
    mutationFn: (submission: Submission) => sendHold(target.orderId, submission.itemId, submission.body),
    retry: false,
    onSettled: () => {
      sending.current = false;
    },
    onSuccess: (result) => {
      for (const key of [holdKey, "picking-queue", "/api/wms/orders", "exception-orders"]) {
        void client.invalidateQueries({ queryKey: [key] });
      }
      const title = {
        place: "Hold recorded",
        assign: "Hold reassigned",
        extend: "Review extended",
        release: "Selected hold released",
        override: "Override recorded",
      };
      toast({ title: title[result.action], description: syncLabels[result.sync] });
      onSaved?.(result);
      close();
    },
  });
  const data = detail.data;
  const review = target.review === true;
  const manual = data?.holds.filter((h) => h.kind !== "system") ?? [];
  const held = manual.find((h) => scopeKey(h.itemId) === scope);
  const line = data?.items.find((i) => String(i.id) === scope);
  const whole = scope === "order";
  const qty = whole ? data?.items.reduce((sum, i) => sum + i.quantity, 0) : line?.quantity;
  const releases = decision === "release" || decision === "override";
  const needsTime = decision === "customer" || decision === "extend";
  const needsNote = review || decision === "other";
  const protectedSync =
    held &&
    (held.sync === "queued" || held.sync === "failed" || (held.sync === "unknown" && held.kind === "manual"));
  const eligible =
    !!data &&
    !data.blocked &&
    (review ? data.canReview && !!held && !(releases && protectedSync) : whole ? !data.wholeHeld : line?.eligible);
  const invalidTime =
    needsTime &&
    !!reviewAt &&
    (!Number.isFinite(Date.parse(reviewAt)) ||
      Date.parse(reviewAt) <= Date.now() ||
      (decision === "extend" && !!held?.reviewAt && Date.parse(reviewAt) <= Date.parse(held.reviewAt)));
  const ready =
    !invalidTime &&
    eligible &&
    !detail.isFetching &&
    !detail.isError &&
    decision &&
    (!needsNote || note.trim()) &&
    (!needsTime || (reviewAt && Number.isFinite(Date.parse(reviewAt)))) &&
    (decision !== "assign" || team);
  function submit(snapshot: HoldDetail) {
    if (!ready || sending.current) return;
    const itemId = whole ? null : line?.id;
    if (itemId === undefined) return;
    const key = JSON.stringify([snapshot.version, itemId, decision, team, note.trim(), reviewAt]);
    if (last.current?.key !== key) last.current = { key, id: crypto.randomUUID() };
    const fields = {
      commandId: last.current.id,
      version: snapshot.version,
      note: note.trim() || undefined,
      ...(needsTime ? { reviewAt: new Date(reviewAt).toISOString() } : {}),
    };
    const body = review
      ? reviewHoldSchema.parse({ ...fields, action: decision, ...(decision === "assign" ? { team } : {}) })
      : placeHoldSchema.parse({ ...fields, reason: decision });
    sending.current = true;
    mutation.mutate({ itemId, body });
  }
  const selectScope = (value: string) => {
    setScope(value);
    setDecision("");
    setNote("");
    setTeam("");
    setReviewAt("");
    mutation.reset();
  };
  const choices = review
    ? {
        extend: "Extend review",
        assign: "Reassign team",
        release: "Release selected hold",
        ...(data?.canOverride ? { override: "Administrator override" } : {}),
      }
    : holdReasons;
  const action = review
    ? !decision
      ? "Confirm decision"
      : decision === "assign"
        ? "Reassign hold"
        : decision === "extend"
          ? "Keep held and extend"
          : decision === "override"
            ? "Override selected hold"
            : whole
              ? "Release order hold"
              : "Release line hold"
    : whole
      ? "Hold all " + qty + " units"
      : line
        ? "Hold " + qty + " units"
        : "Confirm hold";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !sending.current) close();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {review ? "Review holds" : "Report a problem"}
            {data && " · " + data.orderNumber}
          </DialogTitle>
          <DialogDescription>
            {review
              ? "Each decision applies to one hold. All other holds stay in place."
              : "Choose what to pause. No inventory is deducted."}
          </DialogDescription>
        </DialogHeader>
        {detail.isLoading && <p role="status">Loading current order…</p>}
        {detail.isError && <p role="alert">{detail.error.message}</p>}
        {data?.holds.map((h, i) => <HoldSummary key={i} hold={h} />)}
        {data?.blocked && <p role="alert">{data.blocked}</p>}
        {data && !data.blocked && review && (!manual.length || !data.canReview) && (
          <p>{manual.length ? "A supervisor must review this hold." : "No manual holds to release."}</p>
        )}
        {data && !data.blocked && (!review || (data.canReview && manual.length > 0)) && (
          <fieldset disabled={mutation.isPending} className="min-w-0 space-y-3">
            <div className="space-y-1">
              <Label htmlFor="hold-scope">{review ? "Which hold needs review?" : "What needs to stop?"}</Label>
              <Select value={scope} onValueChange={selectScope} disabled={mutation.isPending}>
                <SelectTrigger id="hold-scope">
                  <SelectValue placeholder="Choose an item or entire order" />
                </SelectTrigger>
                <SelectContent>
                  {review ? (
                    manual.map((h) => (
                      <SelectItem key={scopeKey(h.itemId)} value={scopeKey(h.itemId)}>
                        {h.sku ?? "Entire order"}
                        {h.itemId && " · Line " + h.itemId} · {h.reason}
                      </SelectItem>
                    ))
                  ) : (
                    <>
                      {data.items.map((i) => (
                        <SelectItem key={i.id} value={String(i.id)} disabled={!i.eligible}>
                          {i.sku} × {i.quantity} · Line {i.id}
                          {!i.eligible && " · unavailable"}
                        </SelectItem>
                      ))}
                      <SelectItem value="order" disabled={data.wholeHeld}>
                        Entire order · {data.items.length} lines
                      </SelectItem>
                    </>
                  )}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="hold-reason">{review ? "Decision" : "Reason"}</Label>
              <Select
                value={decision}
                disabled={!scope || mutation.isPending}
                onValueChange={(value) => {
                  setDecision(value);
                  setTeam("");
                  setReviewAt("");
                  mutation.reset();
                }}
              >
                <SelectTrigger id="hold-reason">
                  <SelectValue placeholder={review ? "Choose a decision" : "Choose a reason"} />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(choices).map(([key, label]) => (
                    <SelectItem key={key} value={key} disabled={key === "address" && !whole}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {decision === "assign" && (
              <div className="space-y-1">
                <Label htmlFor="hold-team">Responsible team</Label>
                <Select value={team} onValueChange={setTeam} disabled={mutation.isPending}>
                  <SelectTrigger id="hold-team">
                    <SelectValue placeholder="Choose a team" />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(holdTeams).map(([key, label]) => (
                      <SelectItem key={key} value={key}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            {needsTime && (
              <div className="space-y-1">
                <Label htmlFor="hold-time">Review by · local time</Label>
                <Input
                  type="datetime-local"
                  id="hold-time"
                  value={reviewAt}
                  onChange={(e) => setReviewAt(e.target.value)}
                />
                {invalidTime && (
                  <p role="alert" className="text-destructive">
                    Choose a future time later than the current deadline.
                  </p>
                )}
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="hold-note">
                {review ? "Resolution or next step" : "What should the lead check?"}
                {!needsNote && " (optional)"}
              </Label>
              <Textarea id="hold-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
            {scope && (
              <div className="space-y-1 rounded-md border p-3 text-sm" aria-live="polite">
                <strong>
                  {whole ? "Entire order" : line?.sku} · {qty} units
                </strong>
                {whole && (
                  <ul className="max-h-28 overflow-y-auto">
                    {data.items.map((item) => (
                      <li key={item.id}>
                        {item.sku} × {item.quantity} · Line {item.id}
                      </li>
                    ))}
                  </ul>
                )}
                <p>
                  {review
                    ? releases
                      ? "Release only this hold. Other shipping checks still apply."
                      : "Keep the hold active."
                    : whole
                      ? "Pause picking and shipping for every item."
                      : "Pause this line only. Other eligible items can still ship."}
                </p>
                {!review && decision && <p>{reviewPolicy(decision).label} · No automatic release</p>}
                {review && protectedSync && <p>Verify the pending or failed shipping update before release.</p>}
                {((!review && !eligible) || (review && !held)) && (
                  <p>That selection is unavailable. Choose another scope.</p>
                )}
              </div>
            )}
          </fieldset>
        )}
        {mutation.error && (
          <p role="alert" className="text-destructive">
            {mutation.error.message}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" disabled={mutation.isPending} onClick={close}>
            Cancel
          </Button>
          <Button
            variant="outline"
            disabled={mutation.isPending || detail.isFetching}
            onClick={() => {
              selectScope("");
              void detail.refetch();
            }}
          >
            Refresh review
          </Button>
          {(!review || (data?.canReview && manual.length > 0)) && (
            <Button disabled={!ready || mutation.isPending} onClick={() => data && submit(data)}>
              {mutation.isPending ? "Saving…" : action}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
