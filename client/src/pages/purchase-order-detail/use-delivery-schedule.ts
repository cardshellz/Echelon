import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { readIntegerCents } from "@shared/money-read";
import { useAuth } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import { procurementScheduleDateInput } from "@/lib/procurement-schedule-date";
import type { PoRevision } from "@/features/po-edit/use-po-revision";
import type { NavigationSnapshot } from "./po-detail-types-and-helpers";

type Source = {
  id: number; status: string; physicalStatus?: string; updatedAt?: string;
  expectedDeliveryDate?: string | null; confirmedDeliveryDate?: string | null; totalCents: unknown;
};
type ReviewedSchedule = {
  visit: NavigationSnapshot; version: string; requested: string; confirmed: string;
  requiresApproval: boolean; expectedTotalCents: number;
};

export function useDeliverySchedule(po: Source | undefined, revision: PoRevision, capture: () => NavigationSnapshot) {
  const { toast } = useToast();
  const { hasPermission } = useAuth();
  const client = useQueryClient();
  const [review, setReview] = useState<ReviewedSchedule | null>(null);
  const [data, setData] = useState({ expectedDeliveryDate: "", confirmedDeliveryDate: "", notes: "" });
  const [error, setError] = useState("");
  const current = review?.visit.isCurrent() ? review : null;
  const terminal = ["received", "closed", "cancelled", "short_closed"];
  const canEdit = !!po?.updatedAt && !terminal.includes(po.status) && !terminal.includes(po.physicalStatus ?? "")
    && !revision.blocked;
  const canConfirm = !!po && !["draft", "pending_approval", "approved"].includes(po.status);
  const canRequest = !current?.requiresApproval || hasPermission("purchasing", "approve");
  const requestedChanged = !!current && data.expectedDeliveryDate !== current.requested;
  const confirmedChanged = !!current && data.confirmedDeliveryDate !== current.confirmed;
  const approve = requestedChanged && current?.requiresApproval === true;
  const saved = revision.saved?.body.kind === "schedule" ? revision.saved : null;

  function open() {
    const visit = capture();
    if (!canEdit || !po?.updatedAt || po.id !== visit.poId) return;
    const requested = procurementScheduleDateInput(po.expectedDeliveryDate);
    const confirmed = procurementScheduleDateInput(po.confirmedDeliveryDate);
    try {
      setReview({ visit, version: po.updatedAt, requested, confirmed, expectedTotalCents: readIntegerCents(po.totalCents),
        requiresApproval: !["draft", "pending_approval"].includes(po.status) });
      setData({ expectedDeliveryDate: requested, confirmedDeliveryDate: confirmed, notes: "" });
      setError("");
    } catch {
      toast({ title: "Check the purchase total before changing the delivery schedule.", variant: "destructive" });
    }
  }

  const mutation = useMutation({
    retry: false, networkMode: "always",
    mutationFn: async ({ retry, visit }: { retry: boolean; visit: NavigationSnapshot }) => {
      if (!po || po.id !== visit.poId || !visit.isCurrent()) throw new Error("Review the selected order.");
      if (retry && saved) return revision.submit(saved.body, saved);
      if (retry || !current || !canEdit || po.updatedAt !== current.version) {
        throw new Error("The order changed. Close this dialog and review the latest delivery dates.");
      }
      return revision.submit({ kind: "schedule", purchaseOrderId: po.id, change: {
        expectedUpdatedAt: current.version,
        ...(requestedChanged ? { expectedDeliveryDate: data.expectedDeliveryDate || null } : {}),
        ...(confirmedChanged ? { confirmedDeliveryDate: data.confirmedDeliveryDate || null } : {}),
        ...(approve ? { approval: { approveRequestedDate: true, expectedTotalCents: current.expectedTotalCents } } : {}),
        ...(data.notes.trim() ? { notes: data.notes.trim() } : {}),
      } });
    },
    onSuccess: (_result, { visit }) => {
      void client.invalidateQueries({ queryKey: ["/api/procurement/health"] });
      if (!visit.isCurrent()) return;
      setReview(null);
      toast({ title: "Schedule updated", description: "No supplier message was sent." });
    },
    onError: (failure: Error, { visit }) => {
      if (!visit.isCurrent()) return;
      setError(failure.message);
      toast({ title: "Could not confirm schedule change", description: failure.message, variant: "destructive" });
      if (revision.saved) setReview(null);
    },
  });

  return {
    canEdit, open, retry: saved && !revision.pending ? () => mutation.mutate({ retry: true, visit: capture() }) : null,
    dialog: {
      showScheduleDialog: !!current && (!saved || mutation.isPending),
      setShowScheduleDialog: (show: boolean) => { if (!show && !mutation.isPending) setReview(null); },
      canSetRequestedDelivery: canRequest, canSetConfirmedDelivery: canConfirm, approveSchedule: approve, scheduleError: error,
      canSaveSchedule: canEdit && (requestedChanged || confirmedChanged) && (!approve || (canRequest && !!data.notes.trim())),
      scheduleData: data, setScheduleData: setData, updateSchedulePending: mutation.isPending,
      onSaveSchedule: () => current && mutation.mutate({ retry: false, visit: current.visit }),
    },
  };
}
