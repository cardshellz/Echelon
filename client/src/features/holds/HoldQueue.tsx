import { useState } from "react";
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { StatusPill, WorkspacePanel } from "@/components/ui/workspace";
import { HOLD_PAGE_SIZE } from "@shared/types/warehouse-holds";
import { HoldDialog, HoldSummary } from "./HoldDialog";
import { useHoldPage, type HoldTarget } from "./hold-api";

export function HoldQueue() {
  const { hasPermission } = useAuth();
  const [page, setPage] = useState(0);
  const [target, setTarget] = useState<HoldTarget | null>(null);
  const queue = useHoldPage(true, page);
  const data = queue.data;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      <WorkspacePanel
        title="Holds & exceptions"
        description="Overdue holds appear first for management review. Deadlines never release an order."
        action={
          <Button variant="outline" disabled={queue.isFetching} onClick={() => void queue.refetch()}>
            Refresh holds
          </Button>
        }
      >
        {queue.isLoading && <p role="status">Loading holds…</p>}
        {queue.isError && (
          <p role="alert">Could not refresh the hold queue. Check again before making a decision.</p>
        )}
        {data && (
          <>
            <div className="flex flex-wrap items-center gap-2" aria-live="polite">
              <StatusPill tone={data.overdue ? "error" : "neutral"}>{data.overdue + " overdue"}</StatusPill>
              <span>{data.total} holds and exceptions</span>
            </div>
            {!data.rows.length && (
              <p>{page ? "This page is now empty. Go back to see remaining holds." : "No active holds."}</p>
            )}
            {data.rows.map((h, i) => (
              <section
                key={[h.orderId, h.itemId, h.kind, i].join("-")}
                className="flex flex-wrap items-start justify-between gap-3 border-b py-4"
              >
                <div className="min-w-0 space-y-2">
                  <a className="font-semibold text-primary underline" href={"/orders?orderId=" + h.orderId}>
                    {h.orderNumber}
                  </a>
                  <HoldSummary hold={h} />
                </div>
                {h.kind !== "system" && hasPermission("orders", "hold") && (
                  <Button
                    variant="outline"
                    onClick={() => setTarget({ orderId: h.orderId, itemId: h.itemId, review: true })}
                  >
                    Review hold
                  </Button>
                )}
              </section>
            ))}
            {(page > 0 || data.total > HOLD_PAGE_SIZE) && (
              <div className="flex flex-wrap items-center gap-2 pt-3">
                <Button variant="outline" disabled={!page} onClick={() => setPage(page - 1)}>
                  Previous
                </Button>
                <span>Page {page + 1}</span>
                <Button
                  variant="outline"
                  disabled={(page + 1) * HOLD_PAGE_SIZE >= data.total}
                  onClick={() => setPage(page + 1)}
                >
                  Next
                </Button>
              </div>
            )}
          </>
        )}
      </WorkspacePanel>
      {target && <HoldDialog target={target} close={() => setTarget(null)} />}
    </div>
  );
}
