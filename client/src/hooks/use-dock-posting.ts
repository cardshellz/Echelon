import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/lib/auth";
import { createDockRecoveryStore, sendDockCommand, type DockCommand, type DockRecovery } from "@/lib/dock-posting";

export function useDockPosting(receiptId: number | null) {
  const { user, hasPermission } = useAuth();
  const allowed = hasPermission("inventory", "adjust");
  const store = useMemo(() => user?.id && receiptId
    ? createDockRecoveryStore(() => window.sessionStorage, user.id, receiptId)
    : null, [receiptId, user?.id]);
  const active = useRef(store);
  active.current = store;
  const [snapshot, setSnapshot] = useState<{ store: typeof store; saved: DockRecovery | null; error: string | null } | null>(null);

  const refresh = useCallback(() => {
    if (active.current !== store) return;
    try { setSnapshot({ store, saved: store?.read() ?? null, error: null }); }
    catch (error) {
      setSnapshot({ store, saved: null, error: error instanceof Error ? error.message : "Could not check the saved posting." });
    }
  }, [store]);
  useEffect(() => {
    active.current = store;
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener("storage", refresh);
    return () => {
      if (active.current === store) active.current = null;
      window.removeEventListener("focus", refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [store, refresh]);

  const current = store && store === snapshot?.store ? snapshot : null;
  return {
    refresh,
    saved: current?.saved,
    error: current?.error,
    blocked: !!receiptId && (!current || !!current.error || !!current.saved),
    async execute(command: DockCommand) {
      if (!allowed || !store || active.current !== store || !current) throw new Error("Verify the current receipt and receiving access before posting.");
      try {
        const pending = sendDockCommand(command, store, () => "dock-" + crypto.randomUUID());
        refresh();
        return await pending;
      } finally { refresh(); }
    },
  };
}
