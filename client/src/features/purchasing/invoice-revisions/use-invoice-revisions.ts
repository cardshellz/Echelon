import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import type { InvoiceRevisionContext } from "@shared/procurement/invoice-revision";
import type { RevisionPayment } from "@shared/procurement/payment-correction";
import { endpoint, getRevisionContext, revisionRecovery, type RevisionIntent } from "./commands";

export type RevisionStart = {
  context: InvoiceRevisionContext;
  includeCharges: boolean;
  payment?: RevisionPayment;
};

type RecoveryState = {
  store: ReturnType<typeof revisionRecovery>;
  intent: RevisionIntent | null;
  error: string | null;
};

function readRecovery(store: RecoveryState["store"]): RecoveryState {
  try {
    return { store, intent: store.read(), error: null };
  } catch (error) {
    return { store, intent: null, error: error instanceof Error ? error.message : "Revision recovery unavailable." };
  }
}

export function useInvoiceRevisions(invoiceId: number | null, paymentBlocked: boolean) {
  const { user, hasPermission } = useAuth();
  const userId = user?.id;
  const allowed = !!invoiceId && !!userId && ["view", "edit", "approve"].every(action => hasPermission("purchasing", action));
  const store = useMemo(() => allowed && userId && invoiceId ? revisionRecovery(userId, invoiceId) : null, [allowed, invoiceId, userId]);
  const [recovery, setRecovery] = useState<RecoveryState | null>(null);
  const [opening, setOpening] = useState<{ start: RevisionStart; store: RecoveryState["store"] } | null>(null);
  const refreshRecovery = useCallback(() => setRecovery(store ? readRecovery(store) : null), [store]);
  useEffect(() => {
    setOpening(null);
    refreshRecovery();
    window.addEventListener("storage", refreshRecovery);
    return () => window.removeEventListener("storage", refreshRecovery);
  }, [refreshRecovery]);

  const query = useQuery({
    queryKey: [invoiceId ? endpoint(invoiceId) : null, userId],
    enabled: allowed,
    queryFn: ({ signal }) => {
      if (!invoiceId || !allowed) throw new Error("Sign in to review this invoice.");
      return getRevisionContext(invoiceId, signal);
    },
    retry: false,
    staleTime: 0,
  });
  const context = allowed && !query.error && query.data?.invoiceId === invoiceId ? query.data : null;
  const current = store && recovery?.store === store ? recovery : null;
  const unresolved = !!current?.intent || !!current?.error;
  const canOpen = !!current && !!context && !paymentBlocked && !unresolved && !query.isFetching;
  function open(includeCharges: boolean, payment?: RevisionPayment) {
    if (!store || !canOpen || !context) return;
    if (includeCharges ? !context.canReviseCharges : !context.canCorrectPayments) return;
    if (payment && !payment.canReplace) return;
    setOpening({ start: { context, includeCharges, payment }, store });
  }
  return {
    allowed, context, current, refreshRecovery, unresolved, query, canOpen,
    start: opening?.store === store ? opening?.start : undefined,
    open, close: () => setOpening(null),
    correctionFor(paymentId: number) {
      const payment = context?.payments.find(row => row.paymentId === paymentId);
      return canOpen && context?.canCorrectPayments && payment?.canReplace ? () => open(false, payment) : null;
    },
  };
}

export type InvoiceRevisionActions = ReturnType<typeof useInvoiceRevisions>;
