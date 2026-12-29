import { createContext, useContext, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { ArrowRight, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useProcurementSearch } from "@/hooks/use-procurement-navigation";
import { orderDetails, orderDetailSearch } from "@/lib/procurement-order-list";
import type { ProcurementWorkspace, WorkspaceAction, WorkspaceActionId } from "@shared/procurement/workspace";
import { workspaceLink } from "./order-workspace";

// Only translate same-purchase links while the owner is already mounted.
// All other documents retain their validated destination and return journey.
export const IntegratedOrder = createContext<string | null>(null);

export function orderSectionHref(id: string | null, path: string, search: string, href: string) {
  if (!id || path !== "/procurement/orders/" + id) return null;
  const [target, query] = href.split("?");
  if (target !== "/purchase-orders/" + id) return null;
  const destination = new URLSearchParams(query);
  const tab = destination.get("tab");
  const section = destination.get("review") === "costing" ? "costs"
    : tab === "payments" ? "invoices" : tab === "lifecycle" ? "lines" : tab;
  if (!section || !["lines", "invoices", "shipments", "receipts", "exceptions", "costs", "history"].includes(section)) return null;
  const params = new URLSearchParams(search);
  params.delete("focus");
  params.delete("review");
  params.set("tab", section);
  if (destination.get("review") === "costing") params.set("review", "costing");
  return path + "?" + params.toString();
}

const linkStyle = "inline-flex min-h-11 items-center gap-1 rounded-sm text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function OwnerLink({ href, focus, primary, children }: {
  href: string; focus: string; primary?: boolean; children: ReactNode;
}) {
  const [path, navigate] = useLocation();
  const search = useProcurementSearch();
  const local = orderSectionHref(useContext(IntegratedOrder), path, search, href);
  if (local) return <Link href={local} data-order-focus={focus} className={linkStyle} onClick={event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const region = event.currentTarget.closest(".ec-order-overview");
    // Local review links can be well above the selected panel when several
    // issues are expanded. The costing review manages its own arrival focus.
    if (local.includes("review=costing")) return;
    requestAnimationFrame(() => {
      const tab = region?.querySelector<HTMLElement>('.ec-order-tabs [aria-selected="true"]');
      if (!tab?.isConnected) return;
      tab.focus({ preventScroll: true });
      tab.scrollIntoView({ block: "start" });
    });
  }}>
    {children}<ChevronRight aria-hidden="true" className="size-4 shrink-0" />
  </Link>;
  const { origin, destination } = workspaceLink(path, search, href, focus);
  const link = (
    <Link href={destination} data-order-focus={focus} className={primary ? undefined : linkStyle}
      onClick={event => {
        if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) navigate(origin, { replace: true });
      }}>
      {children}
      {primary ? <ArrowRight aria-hidden="true" /> : <ChevronRight aria-hidden="true" className="size-4 shrink-0" />}
    </Link>
  );
  return primary ? <Button asChild>{link}</Button> : link;
}

export function ActionLink({ action, primary }: { action: WorkspaceAction; primary?: boolean }) {
  return <OwnerLink href={action.href} focus={`action-${action.id}`} primary={primary}>{action.label}</OwnerLink>;
}

export function actionsFor(view: ProcurementWorkspace, ...ids: WorkspaceActionId[]) {
  const actions = view.actions.filter(action => action.id !== view.primaryActionId && ids.includes(action.id));
  if (actions.length === 0) return undefined;
  return (
    <div className="flex flex-wrap items-center gap-x-4">
      {actions.map(action => <ActionLink action={action} key={action.id} />)}
    </div>
  );
}

export function OrderDetail({ id, children }: { id: string; children: ReactNode }) {
  const [path, navigate] = useLocation();
  const search = useProcurementSearch();
  const expanded = orderDetails(new URLSearchParams(search)).includes(id);
  return (
    <details className="group" open={expanded} onToggle={event => {
      const open = event.currentTarget.open;
      if (open === expanded) return;
      const next = orderDetailSearch(search, id, open);
      navigate(path + (next ? "?" + next : ""), { replace: true });
    }}>
      {children}
    </details>
  );
}
