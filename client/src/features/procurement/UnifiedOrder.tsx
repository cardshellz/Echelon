import { useEffect, useRef, type ReactNode } from "react";
import { useLocation } from "wouter";
import type { ProcurementWorkspace } from "@shared/procurement/workspace";
import { useProcurementSearch } from "@/hooks/use-procurement-navigation";
import { orderDetailSearch } from "@/lib/procurement-order-list";
import { OrderBalances } from "./OrderBalances";
import { summaryId } from "./OrderCostLines";
import { OrderReview, useOrderFocus } from "./OrderWorkspace";
import { IntegratedOrder } from "./OrderWorkspaceLinks";

export function UnifiedOrder({ view, children }: { view?: ProcurementWorkspace; children: ReactNode }) {
  const region = useOrderFocus();
  if (!view) return <div className="space-y-4 p-2 md:space-y-6 md:p-6">{children}</div>;
  return (
    <IntegratedOrder.Provider value={view.order.id}>
      <div ref={region} tabIndex={-1} className="ec-order-overview outline-none [overflow-wrap:anywhere]" data-testid="procurement-order-workspace">
        {children}
      </div>
    </IntegratedOrder.Provider>
  );
}

export function OrderProgress({ view }: { view: ProcurementWorkspace }) {
  const [path, navigate] = useLocation();
  const search = useProcurementSearch();
  const pending = useRef<string | null>(null);
  const costs = new Map(view.lineCosts?.lines.map(cost => [cost.lineId, cost]));
  const compare = (id: string) => {
    const params = new URLSearchParams(orderDetailSearch(search, id, true));
    params.set("tab", "lines");
    params.delete("review");
    pending.current = id;
    if (params.toString() === search) focusProduct();
    else navigate(path + "?" + params);
  };
  function focusProduct() {
    if (!pending.current) return;
    const target = document.getElementById(summaryId(pending.current));
    if (!target) return;
    pending.current = null;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "center" });
  }
  useEffect(focusProduct, [search]);
  // The owner commands occupy the header. Keep any suggested review/receipt
  // action discoverable in its own section even if it was formerly the CTA.
  const local = { ...view, primaryActionId: null };
  return (
    <div className="ec-order-progress" role="region" aria-label="Order progress">
      <OrderBalances view={local} />
      <OrderReview view={local} costs={costs} compact compare={compare} />
    </div>
  );
}
