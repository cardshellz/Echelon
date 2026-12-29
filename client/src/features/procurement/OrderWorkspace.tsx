import { useEffect, useRef } from "react";
import { TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageHeader, StatusPill, WorkspacePanel } from "@/components/ui/workspace";
import { formatWorkspaceStatus } from "@/features/purchasing/purchase-workspace-format";
import { useProcurementSearch } from "@/hooks/use-procurement-navigation";
import type { ProcurementWorkspace, WorkspaceActionId, WorkspaceOwner } from "@shared/procurement/workspace";
import { balanceDetail, OrderBalances } from "./OrderBalances";
import { lineName, OrderCostLines, summaryId } from "./OrderCostLines";
import { ActionLink, actionsFor, OwnerLink } from "./OrderWorkspaceLinks";
import { perPiece, priceDifference, progressTone, quantity, receiptReview, type LineCost } from "./order-progress";

const ownerNames: Record<WorkspaceOwner, string> = {
  purchasing: "Purchasing", shipping: "Shipping", receiving: "Receiving",
  inventory: "Inventory", costing: "Costing", ap: "Bills and payments",
};

// An exception source can be the order, a line or a document. Use only
// owner-provided destinations instead of treating a source ID as a bill ID.
const reviewActions: Record<WorkspaceOwner, WorkspaceActionId[]> = {
  purchasing: ["exceptions", "review"], shipping: ["shipments"], receiving: ["receive", "review"],
  inventory: ["putaway", "review"], costing: ["costing", "shipments"], ap: ["invoices"],
};

function ExceptionList({ view, issues }: { view: ProcurementWorkspace; issues: ProcurementWorkspace["exceptions"] }) {
  const actions = new Map(view.actions.map(item => [item.id, item]));
  return issues.map((issue, index) => {
    const preferred = issue.owner === "ap" && ["PAYMENT_EVIDENCE_REVIEW", "MISSING_PAYMENT"].includes(issue.code)
      ? actions.get("payments") : undefined;
    const action = preferred ?? reviewActions[issue.owner].map(id => actions.get(id)).find(Boolean);
    const focus = `issue-${issue.owner}-${index}`;
    return (
      <li className="flex flex-wrap items-center justify-between gap-x-4 py-1" key={focus}>
        <span><span className="font-medium">{ownerNames[issue.owner]}</span> · {issue.message}</span>
        {action && <OwnerLink focus={focus} href={action.href}>Review {ownerNames[issue.owner].toLowerCase()}</OwnerLink>}
      </li>
    );
  });
}

const documentGroups = [
  ["invoices", "Invoices"], ["payments", "Payments"], ["shipments", "Shipments"], ["receipts", "Receipts"],
] as const;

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

function RelatedDocuments({ view }: { view: ProcurementWorkspace }) {
  // A single shipment already has its own link and status in Goods received.
  const groups = documentGroups.filter(([kind]) => kind !== "shipments" || view.sources.shipments.length > 1);
  return (
    <WorkspacePanel title="Documents" action={actionsFor(view, "history")}>
      <div className={groups.length === 3 ? "grid gap-4 md:grid-cols-3" : "grid gap-4 sm:grid-cols-2"}>
        {groups.map(([kind, title]) => (
          <div key={kind} className="min-w-0">
            <h3 className="border-b pb-2 text-sm font-semibold">{title}</h3>
            {view.sources[kind].length ? <SourceLinks view={view} kind={kind} />
              : <p className="pt-2 text-sm text-muted-foreground">None linked</p>}
          </div>
        ))}
      </div>
    </WorkspacePanel>
  );
}

function revealProduct(id: string) {
  const target = document.getElementById(summaryId(id));
  const detail = target?.closest("details");
  if (!target || !detail) return;
  detail.open = true;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "center" });
}

export function OrderReview({ view, costs, compare, compact = false }: {
  view: ProcurementWorkspace; costs: Map<string, LineCost>; compare?: (id: string) => void; compact?: boolean;
}) {
  const { completion, order } = view;
  const stage = completion?.costing;
  const invoices = new Map(view.sources.invoices.map(invoice => [invoice.id, invoice]));
  const differences = order.lines.flatMap(line => {
    const cost = costs.get(line.id);
    const bill = cost?.billing;
    if (!cost || !bill || !(bill.priceVariance || receiptReview(bill))) return [];
    const reasons = [
      priceDifference(cost, order.currency),
      receiptReview(bill) ? quantity(bill.unmatchedPieces) + " billed pieces unmatched to receipts" : null,
    ].filter(Boolean);
    const invoice = bill.invoiceIds.length === 1 ? invoices.get(bill.invoiceIds[0]) : undefined;
    return [{ line, cost, bill, invoice, reason: reasons.join(" · ") }];
  });
  // Only suppress an exception if its detail is already visible in the summary.
  const visibleDetails = completion ? [
    !compact || completion.costing.state === "review_required" || view.lineCosts?.landedIssue ? completion.costing.detail : undefined,
    !compact || completion.physical.state === "review_required" ? balanceDetail(completion.physical) : undefined,
    compact ? view.lineCosts?.billingReview?.message : balanceDetail(completion.financial),
  ] : [];
  const waiting = new Set(view.lineCosts?.awaitingExceptions?.map(row => row.index));
  const issues = view.exceptions.filter((issue, index) => !waiting.has(index) && !visibleDetails.includes(issue.message));
  const issueActions = waiting.size && waiting.size === view.exceptions.length ? undefined : actionsFor(view, "exceptions");
  const issueCount = issues.length + differences.length;
  const showIssues = !!(issueCount || issueActions);
  const entries = (
    <ul className="min-w-0 divide-y">
      {differences.map(({ line, cost, bill, invoice, reason }) => (
        <li key={line.id} className="flex flex-wrap items-center justify-between gap-x-3">
          <div className="min-w-0">
            <strong className="font-semibold text-[var(--ec-attention)]">{reason}</strong>
            {" · "}{lineName(line)}
            <p className="tabular-nums text-muted-foreground">
              {bill.priceVariance && bill.differenceCents
                ? <>PO {perPiece(cost.orderCents, line.orderedPieces, order.currency)} · Billed {perPiece(bill.billedCents, bill.billedPieces, order.currency)} per piece</>
                : <>{quantity(bill.billedPieces)} invoiced · {quantity(line.receivedPieces)} received · {quantity(line.openPieces)} still expected</>}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-x-4">
            <Button type="button" variant="link" className="min-h-11 px-0" onClick={() => (compare ?? revealProduct)(line.id)}
              aria-label={"Compare " + lineName(line)}>Compare line</Button>
            {invoice?.href && <OwnerLink href={invoice.href} focus={"compare-" + line.id}>Open {invoice.number}</OwnerLink>}
          </div>
        </li>
      ))}
      <ExceptionList view={view} issues={issues} />
    </ul>
  );
  return (
    <div className="ec-order-review">
      {showIssues && (
        <section aria-label="Needs attention">
          <div className="ec-review-heading">
            <h2 className="flex items-center gap-2 font-semibold">
              <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-[var(--ec-attention)]" />
              Needs attention
            </h2>
            {issueActions}
          </div>
          {compact && issueCount > 1 ? (
            <details className="min-w-0">
              <summary className="cursor-pointer py-2 font-medium text-primary">Review {issueCount} issues</summary>
              {entries}
            </details>
          ) : entries}
        </section>
      )}
      {(!compact || stage?.state === "review_required" || view.lineCosts?.landedIssue) && <section aria-label="Costing">
        <div className="ec-review-heading">
          <h2 className="font-semibold">Receipt costing</h2>
          {stage && <StatusPill tone={progressTone[stage.state]}>{stage.label}</StatusPill>}
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3">
          <div className="min-w-0 flex-1 basis-64">
            <p className="text-muted-foreground">{stage?.detail ?? "Pending cost requests · " + quantity(view.costing.pendingCount)}</p>
            {view.lineCosts?.landedIssue && <p className="text-[var(--ec-attention)]">
              Landed estimates unavailable. {view.lineCosts.landedIssue}
            </p>}
          </div>
          {view.lineCosts?.landedIssue ? actionsFor(view, "shipments", "costing") : actionsFor(view, "costing")}
        </div>
      </section>}
    </div>
  );
}

export function useOrderFocus() {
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
  return region;
}

export function OrderWorkspace({ view }: { view: ProcurementWorkspace }) {
  const primary = view.actions.find(item => item.id === view.primaryActionId);
  const { order } = view;
  const costs = new Map(view.lineCosts?.lines.map(item => [item.lineId, item]));
  const region = useOrderFocus();

  return (
    <div ref={region} tabIndex={-1} className="ec-order-overview outline-none [overflow-wrap:anywhere]" data-testid="procurement-order-workspace">
      <PageHeader title={order.vendorName || order.poNumber}
        description={order.vendorName ? order.poNumber : "Supplier unavailable"}
        status={view.completion && <StatusPill tone={progressTone[view.completion.state]}>{view.completion.label}</StatusPill>}
        primaryAction={primary ? <ActionLink action={primary} primary /> : undefined} />
      <div role={view.completion ? "region" : undefined} aria-label={view.completion ? "Order progress" : undefined}
        className="ec-order-progress">
        <OrderBalances view={view} />
        <OrderReview view={view} costs={costs} />
      </div>
      <OrderCostLines view={view} costs={costs} />
      <RelatedDocuments view={view} />
    </div>
  );
}
