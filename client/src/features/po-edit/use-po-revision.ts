import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { executeRevision, revisionStore, type ChangeReceipt } from "./po-revision-command";

type Store = ReturnType<typeof revisionStore>;
interface Snapshot { store: Store; saved: ChangeReceipt | null; error: string | null }

/** Charges, delivery changes and supplier reviews share a single pending
 * intent. Resolving a lost response is a deliberate, same-key operation. */
export function usePoRevision(purchaseOrderId: number | null) {
  const { user, hasPermission } = useAuth();
  const queryClient = useQueryClient();
  const store = useMemo(() => user?.id && purchaseOrderId
    ? revisionStore(() => sessionStorage, user.id, purchaseOrderId) : null, [user?.id, purchaseOrderId]);
  const active = useRef(store);
  active.current = store;
  const running = useRef(new Set<Store>());
  const [busy, setBusy] = useState<Store | null>(null);
  const [view, setView] = useState<Snapshot | null>(null);
  const refresh = useCallback(() => {
    if (!store || active.current !== store) return;
    try { setView({ store, saved: store.read(), error: null }); }
    catch (error) {
      setView({ store, saved: null, error: error instanceof Error ? error.message : "Saved order change unavailable." });
    }
  }, [store]);
  useEffect(() => {
    active.current = store;
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      if (active.current === store) active.current = null;
      window.removeEventListener("focus", refresh);
    };
  }, [store, refresh]);

  const current = view?.store === store ? view : null;
  const pending = !!store && busy === store;
  const canEdit = hasPermission("purchasing", "edit");
  return {
    pending, saved: current?.saved, error: current?.error, refresh,
    blocked: !canEdit || !current || !!current.error || !!current.saved || pending,
    async submit(body: ChangeReceipt["body"], retry?: ChangeReceipt, onReopened?: () => void) {
      if (!canEdit || !current || !store || active.current !== store || running.current.has(store) ||
          body.purchaseOrderId !== purchaseOrderId || ((body.kind === "supplier" && body.change.preview.requiresReapproval ||
          body.kind === "reopen" || body.kind === "schedule" && body.change.approval) &&
          !hasPermission("purchasing", "approve"))) throw new Error("Verify this order and your purchasing access.");
      if (!retry && store.read()) throw new Error("Confirm the saved change first.");
      const saved = retry ?? store.acquire(body, () => crypto.randomUUID());
      running.current.add(store);
      setBusy(store);
      refresh();
      try {
        const result = await executeRevision(store, saved);
        // A verified return to draft removes the approved workspace on refresh.
        // Transition to its editor while the originating tab is still mounted.
        if (saved.body.kind === "reopen" && active.current === store) onReopened?.();
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: [`/api/purchase-orders/${purchaseOrderId}`] }),
          queryClient.invalidateQueries({ queryKey: [`/api/purchase-orders/${purchaseOrderId}/history`] }),
          queryClient.invalidateQueries({ queryKey: ["/api/purchase-orders"] }),
          queryClient.invalidateQueries({ queryKey: ["/api/v1/procurement/orders"] }),
        ]);
        return result;
      } finally {
        running.current.delete(store);
        if (active.current === store) { setBusy(null); refresh(); }
      }
    },
  };
}
export type PoRevision = ReturnType<typeof usePoRevision>;
