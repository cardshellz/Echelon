import { useEffect, useRef, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { useProcurementSearch } from "@/hooks/use-procurement-navigation";
import { orderDetails, orderDetailSearch } from "@/lib/procurement-order-list";
import { ArrowRight, ChevronDown, ChevronRight, ClipboardList, Package, PackageOpen, ReceiptText, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MetricStrip, PageHeader, StatusPill, WorkspacePanel } from "@/components/ui/workspace";
import { formatWorkspaceMoney, formatWorkspaceStatus } from "@/features/purchasing/purchase-workspace-format";
import type { OrderCompletion, ProcurementWorkspace, WorkspaceAction, WorkspaceActionId, WorkspaceOwner } from "@shared/procurement/workspace";
import { workspaceLink } from "./order-workspace";

const ownerNames: Record<WorkspaceOwner, string> = {
  purchasing: "Purchasing", shipping: "Shipping", receiving: "Receiving",
  inventory: "Inventory", costing: "Costing", ap: "Bills and payments",
};

const sections = [
  { key: "physical", title: "Physical" },
  { key: "financial", title: "Financial" },
  { key: "costing", title: "Costing" },
] as const;

const progressTone = {
  open: "info", complete: "positive", closed: "positive", review_required: "attention",
  not_applicable: "neutral", cancelled: "neutral",
} as const;

const quantity = (value: number | null) => value === null ? "Unavailable" : value.toLocaleString("en-US");
const money = (cents: number | null, currency: string) => cents === null ? "Unavailable" : formatWorkspaceMoney(cents, currency);
const linkStyle = "inline-flex min-h-11 items-center gap-1 rounded-sm text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function OwnerLink({ href, focus, primary, children }: {
  href: string; focus: string; primary?: boolean; children: ReactNode;
}) {
  const [path, navigate] = useLocation();
  const search = useProcurementSearch();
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

function ActionLink({ action, primary }: { action: WorkspaceAction; primary?: boolean }) {
  return <OwnerLink href={action.href} focus={`action-${action.id}`} primary={primary}>{action.label}</OwnerLink>;
}

function actionsFor(view: ProcurementWorkspace, ...ids: WorkspaceActionId[]) {
  const actions = view.actions.filter(action => action.id !== view.primaryActionId && ids.includes(action.id)
    && !sections.some(({ key }) => view.completion?.[key].actionId === action.id));
  if (actions.length === 0) return undefined;
  return (
    <div className="flex flex-wrap items-center gap-x-4">
      {actions.map(action => <ActionLink action={action} key={action.id} />)}
    </div>
  );
}

function ProgressSummary({ view, completion }: { view: ProcurementWorkspace; completion: OrderCompletion }) {
  return (
    <WorkspacePanel title="Order progress" action={actionsFor(view, "history")}>
      <div className="grid gap-4 md:grid-cols-3">
        {sections.map(({ key, title }, index) => {
          const section = completion[key];
          // The next step belongs in the header. A shared action appears once.
          const showAction = section.actionId !== view.primaryActionId &&
            sections.findIndex(item => completion[item.key].actionId === section.actionId) === index;
          const action = showAction && view.actions.find(item => item.id === section.actionId);
          return (
            <section key={key} aria-label={title} className="flex min-w-0 flex-col gap-1 border-t pt-3 first:border-0 first:pt-0 md:border-l md:border-t-0 md:pl-4 md:pt-0 md:first:pl-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-semibold">{title}</h3>
                <StatusPill tone={progressTone[section.state]}>{section.label}</StatusPill>
              </div>
              <p className="flex-1 text-sm text-muted-foreground">{section.detail}</p>
              {action && <ActionLink action={action} />}
            </section>
          );
        })}
      </div>
    </WorkspacePanel>
  );
}

function OrderDetail({ id, children }: { id: string; children: ReactNode }) {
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

function SourceLinks({ view, kind }: { view: ProcurementWorkspace; kind: keyof ProcurementWorkspace["sources"] }) {
  const sources = view.sources[kind];
  if (!sources.length) return null;
  return (
    <ul aria-label={formatWorkspaceStatus(kind)} className="divide-y">
      {sources.map(source => (
        <li key={source.id} className="flex min-h-11 flex-wrap items-center justify-between gap-x-3">
          {source.href ? (
            <OwnerLink href={source.href} focus={`${kind}-${source.id}`}>{source.number}</OwnerLink>
          ) : <span className="text-sm">{source.number}</span>}
          <span className="text-sm text-muted-foreground">{formatWorkspaceStatus(source.status)}</span>
        </li>
      ))}
    </ul>
  );
}

function Exceptions({ view }: { view: ProcurementWorkspace }) {
  const action = actionsFor(view, "exceptions");
  if (!view.exceptions.length) return action ?? null;
  return (
    <section aria-labelledby="order-issues" className="flex flex-wrap items-start gap-3 rounded-xl border bg-muted/40 px-4 py-3">
      <TriangleAlert aria-hidden="true" className="mt-1 size-5 shrink-0 text-[var(--ec-attention)]" />
      <div className="min-w-0 flex-1">
        <h2 id="order-issues" className="font-semibold">Needs attention</h2>
        <ul className="mt-1 space-y-1 text-sm">
          {view.exceptions.map((issue, index) => (
            <li key={`${issue.code}-${issue.sourceId}-${index}`}>
              <span className="font-medium">{ownerNames[issue.owner]}</span> · {issue.message}
            </li>
          ))}
        </ul>
      </div>
      {action}
    </section>
  );
}

function OrderLines({ view }: { view: ProcurementWorkspace }) {
  const lines = view.order.lines;
  return (
    <WorkspacePanel title="Order lines" action={actionsFor(view, "review", "edit", "approve", "dispatch")}>
      {!lines.length && <p className="text-sm text-muted-foreground">No lines on this order.</p>}
      <ul className="max-h-96 divide-y overflow-y-auto">
        {lines.map(line => (
          <li key={line.id}>
            <OrderDetail id={line.id}>
              <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 rounded-sm py-3 focus-visible:outline-offset-2">
                <span className="hidden size-11 shrink-0 items-center justify-center rounded-xl bg-muted sm:flex">
                  <Package aria-hidden="true" className="size-6 text-muted-foreground" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{line.productName || line.sku || `Line #${line.id}`}</span>
                  {line.productName && line.sku && <span className="block text-sm text-muted-foreground">{line.sku}</span>}
                </span>
                <span className="max-w-[50%] text-right tabular-nums">
                  <span className="block font-semibold">{quantity(line.receivedPieces)} of {quantity(line.orderedPieces)}</span>
                  <span className="block text-sm text-muted-foreground">pieces received</span>
                </span>
                <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" />
              </summary>
              <dl className="grid grid-cols-2 gap-2 pb-3 text-sm tabular-nums sm:grid-cols-3">
                <div><dt>Open</dt><dd>{quantity(line.openPieces)}</dd></div>
                <div><dt>Assigned</dt><dd>{quantity(line.assignedPieces)}</dd></div>
                <div><dt>Cancelled</dt><dd>{quantity(line.cancelledPieces)}</dd></div>
              </dl>
            </OrderDetail>
          </li>
        ))}
      </ul>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t pt-4 text-sm">
        <StatusPill tone="info">{formatWorkspaceStatus(view.order.physicalStatus)}</StatusPill>
        <span className="text-muted-foreground">Cancelled pieces · {quantity(view.balances.cancelledPieces)}</span>
      </div>
    </WorkspacePanel>
  );
}

function ShipmentPanel({ view }: { view: ProcurementWorkspace }) {
  return (
    <WorkspacePanel title="Shipments" action={actionsFor(view, "shipments")} className="bg-primary/5">
      <img alt="" className="mx-auto my-3 hidden w-44 max-w-full lg:block" width="260" height="156"
        src="/ops/receiving-truck.svg" />
      <dl className="mb-3 space-y-1 text-sm tabular-nums">
        <div className="flex flex-wrap justify-between gap-2"><dt>Assigned pieces</dt><dd className="font-semibold">{quantity(view.balances.assignedPieces)}</dd></div>
        <div className="flex flex-wrap justify-between gap-2"><dt>Unassigned pieces</dt><dd>{quantity(view.balances.unassignedPieces)}</dd></div>
      </dl>
      <SourceLinks view={view} kind="shipments" />
    </WorkspacePanel>
  );
}

function DocumentRow({ title, icon, actions, children }: {
  title: string; icon: ReactNode; actions?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="flex items-start gap-3 py-4 first:pt-0 last:pb-0">
      <span className="hidden size-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary sm:flex">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <h3 className="font-semibold">{title}</h3>
          {actions}
        </div>
        <div className="mt-1 space-y-2 text-sm">{children}</div>
      </div>
    </section>
  );
}

function RelatedDocuments({ view }: { view: ProcurementWorkspace }) {
  const { balances, order, costing } = view;
  return (
    <WorkspacePanel title="Related documents" action={view.completion ? undefined : actionsFor(view, "history")}>
      <div className="divide-y">
        <DocumentRow title="Receiving" icon={<PackageOpen aria-hidden="true" className="size-5" />}
          actions={actionsFor(view, "receive", "putaway")}>
          <p className="text-muted-foreground">Pieces awaiting putaway · {quantity(balances.pendingPutawayPieces)}</p>
          <SourceLinks view={view} kind="receipts" />
        </DocumentRow>
        <DocumentRow title="Bills and payments" icon={<ReceiptText aria-hidden="true" className="size-5" />}
          actions={actionsFor(view, "invoices", "payments")}>
          <p className="text-muted-foreground">Outstanding balance · <strong className="font-semibold text-foreground">{money(balances.outstandingCents, order.currency)}</strong></p>
          <OrderDetail id="balances">
            <summary className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-sm font-medium text-primary">
              Balance details <ChevronDown aria-hidden="true" className="size-4 group-open:rotate-180" />
            </summary>
            <dl className="grid grid-cols-2 gap-3 pb-3 tabular-nums lg:grid-cols-5">
              <div><dt>Billed</dt><dd>{money(balances.billedCents, order.currency)}</dd></div>
              <div><dt>Paid</dt><dd>{money(balances.paidCents, order.currency)}</dd></div>
              <div><dt>Credited</dt><dd>{money(balances.creditedCents, order.currency)}</dd></div>
              <div><dt>Advances</dt><dd>{money(balances.advanceCents, order.currency)}</dd></div>
              <div><dt>Unapplied advances</dt><dd>{money(balances.unappliedAdvanceCents, order.currency)}</dd></div>
            </dl>
          </OrderDetail>
          <SourceLinks view={view} kind="invoices" />
          <SourceLinks view={view} kind="payments" />
        </DocumentRow>
        <DocumentRow title="Receipt costing" icon={<ClipboardList aria-hidden="true" className="size-5" />}
          actions={actionsFor(view, "costing")}>
          <p className="text-muted-foreground">Pending cost requests · {quantity(costing.pendingCount)}</p>
        </DocumentRow>
      </div>
    </WorkspacePanel>
  );
}

export function OrderWorkspace({ view }: { view: ProcurementWorkspace }) {
  const primary = view.actions.find(item => item.id === view.primaryActionId);
  const { order, balances } = view;
  const region = useRef<HTMLDivElement>(null);
  const search = useProcurementSearch();
  const focus = useRef(new URLSearchParams(search).get("focus"));
  useEffect(() => {
    const links = region.current?.querySelectorAll<HTMLElement>("[data-order-focus]");
    const target = Array.from(links ?? []).find(item => item.dataset.orderFocus === focus.current);
    if (target) target.focus();
    else {
      region.current?.closest("[data-app-scroll-container]")?.scrollTo({ top: 0 });
      region.current?.focus({ preventScroll: true });
    }
  }, []);

  return (
    <div ref={region} tabIndex={-1} className="space-y-6 outline-none [overflow-wrap:anywhere]" data-testid="procurement-order-workspace">
      <PageHeader title={order.vendorName || order.poNumber}
        description={order.vendorName ? order.poNumber : "Supplier unavailable"}
        status={view.completion && <StatusPill tone={progressTone[view.completion.state]}>{view.completion.label}</StatusPill>}
        primaryAction={primary ? <ActionLink action={primary} primary /> : undefined} />
      <MetricStrip aria-label="Order balances" metrics={[
        { label: "Ordered pieces", value: quantity(balances.orderedPieces) },
        { label: "Received pieces", value: quantity(balances.receivedPieces) },
        { label: "Open pieces", value: quantity(balances.openPieces) },
        { label: "Order total", value: money(order.totalCents, order.currency) },
      ]} />
      <Exceptions view={view} />
      {view.completion && <ProgressSummary view={view} completion={view.completion} />}
      <div className="grid items-start gap-5 lg:grid-cols-3">
        <div className="min-w-0 lg:col-span-2"><OrderLines view={view} /></div>
        <ShipmentPanel view={view} />
      </div>
      <RelatedDocuments view={view} />
    </div>
  );
}
