import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { useDeliverySchedule } from "./use-delivery-schedule";

export type PoScheduleDialogProps = ReturnType<typeof useDeliverySchedule>["dialog"] & {
  scheduleMinimumDate: string;
};

export function PoScheduleDialog(props: PoScheduleDialogProps) {
  const {
    showScheduleDialog,
    setShowScheduleDialog,
    scheduleMinimumDate,
    canSetRequestedDelivery,
    approveSchedule,
    canSaveSchedule,
    scheduleError,
    canSetConfirmedDelivery,
    scheduleData,
    setScheduleData,
    updateSchedulePending,
    onSaveSchedule,
  } = props;
  return (
    <Dialog open={showScheduleDialog} onOpenChange={setShowScheduleDialog}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Delivery Schedule</DialogTitle>
          <DialogDescription>Update requested and vendor-confirmed delivery dates.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="schedule-requested">Requested Delivery Date</Label>
            <Input id="schedule-requested"
              disabled={!canSetRequestedDelivery || updateSchedulePending}
              type="date"
              min={scheduleMinimumDate || undefined}
              value={scheduleData.expectedDeliveryDate}
              onChange={event => setScheduleData(previous => ({
                ...previous,
                expectedDeliveryDate: event.target.value,
              }))}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="schedule-confirmed">Vendor Confirmed Delivery Date</Label>
            <Input id="schedule-confirmed"
              type="date"
              min={scheduleMinimumDate || undefined}
              value={scheduleData.confirmedDeliveryDate}
              disabled={!canSetConfirmedDelivery || updateSchedulePending}
              onChange={event => setScheduleData(previous => ({
                ...previous,
                confirmedDeliveryDate: event.target.value,
              }))}
            />
          </div>
          <div className="space-y-2">
            {!canSetRequestedDelivery && <p>A purchasing approver can change the requested date.</p>}
            {approveSchedule && <p>This approves a revised supplier copy. Dispatch it separately after saving.</p>}
            <Label htmlFor="schedule-reason">{approveSchedule ? "Reason for changing the requested date" : "Change Note"}</Label>
            <Textarea id="schedule-reason" maxLength={500} disabled={updateSchedulePending}
              value={scheduleData.notes}
              onChange={event => setScheduleData(previous => ({ ...previous, notes: event.target.value }))}
              placeholder="Reason for the schedule correction"
              rows={3}
            />
          </div>
          {scheduleError && <p role="alert">{scheduleError}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" disabled={updateSchedulePending} onClick={() => setShowScheduleDialog(false)}>Cancel</Button>
            <Button
              onClick={onSaveSchedule}
              disabled={updateSchedulePending || !canSaveSchedule}
            >
              {updateSchedulePending ? "Saving..." : approveSchedule ? "Approve revised date" : "Save Schedule"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
