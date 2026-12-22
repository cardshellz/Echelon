import { useContext, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Progress } from "@/components/ui/progress";
import { StatusPill, WorkspacePanel } from "@/components/ui/workspace";
import { formatWorkspaceStatus } from "@/features/purchasing/purchase-workspace-format";
import type { OrderCompletion, ProcurementWorkspace } from "@shared/procurement/workspace";
import { actionsFor, IntegratedOrder, OrderDetail, OwnerLink } from "./OrderWorkspaceLinks";
import { money, paymentProgress, progressTone, quantity, receiptProgress } from "./order-progress";

type BalanceStage = OrderCompletion["financial"] | OrderCompletion["physical"];

export function balanceDetail(stage?: BalanceStage) {
  return stage?.state === "complete" ? undefined : stage?.detail;
}

function BalancePanel({ title, progressLabel, progress, stage, fallback, children, actions }: {
  title: string;
  progressLabel: string;
  progress: ReturnType<typeof paymentProgress>;
  stage?: BalanceStage;
  fallback: string;
  children: ReactNode;
  actions: ReactNode;
}) {
  const detail = balanceDetail(stage);
  return (
    <WorkspacePanel title={title} className="ec-balance" action={<>
      <StatusPill tone={stage ? progressTone[stage.state] : "neutral"}>
        {stage?.label ?? formatWorkspaceStatus(fallback)}
      </StatusPill>
      {progress && <span className="ec-balance-percent">{progress.text}</span>}
    </>}>
      {progress && <Progress className="h-1" value={progress.percent} aria-label={progressLabel} aria-valuetext={progress.text} />}
      {children}
      {detail && <p className="ec-balance-detail">{detail}</p>}
      <div className="ec-balance-actions">{actions}</div>
    </WorkspacePanel>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}

function SupplierBalance({ view }: { view: ProcurementWorkspace }) {
  const integrated = useContext(IntegratedOrder);
  const bills = view.actions.find(action => action.id === "invoices" || action.id === "payments");
  const { balances, order, completion } = view;
  const amount = (cents: number | null) => money(cents, order.currency);
  return (
    <section aria-label="Financial" className="min-w-0">
      <BalancePanel
        title="Supplier payments"
        progressLabel="Invoice payments"
        progress={paymentProgress(balances)}
        stage={balanceStage(view, completion?.financial)}
        fallback={order.financialStatus}
        actions={<>
          {integrated && bills
            ? <OwnerLink href={bills.href} focus="action-invoices">Bills &amp; payments</OwnerLink>
            : actionsFor(view, "invoices", "payments")}
          <OrderDetail id="balances">
            <summary className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-sm text-sm font-medium text-primary hover:underline">
              Balance details <ChevronDown aria-hidden="true" className="size-4 group-open:rotate-180" />
            </summary>
            <dl className="ec-balance-figures ec-balance-breakdown">
              <Figure label="Credited" value={amount(balances.creditedCents)} />
              <Figure label="Advances" value={amount(balances.advanceCents)} />
              <Figure label="Unapplied advances" value={amount(balances.unappliedAdvanceCents)} />
            </dl>
          </OrderDetail>
        </>}
      >
        <dl className="ec-balance-figures">
          <Figure label="PO total" value={amount(order.totalCents)} />
          <Figure label="Invoiced" value={amount(balances.billedCents)} />
          <Figure label="Paid" value={amount(balances.paidCents)} />
          <Figure label="Outstanding" value={amount(balances.outstandingCents)} />
        </dl>
        {balances.creditedCents !== 0 && <p className="text-sm">Credited · {amount(balances.creditedCents)}</p>}
        {balances.unappliedAdvanceCents !== 0 && (
          <p className="text-sm">Advance still available · {amount(balances.unappliedAdvanceCents)}</p>
        )}
      </BalancePanel>
    </section>
  );
}

// Before placement there is no short delivery or bill to reconcile. Keep the
// stage label and clear generic guidance only when no activity has been recorded.
function balanceStage(view: ProcurementWorkspace, stage?: BalanceStage): BalanceStage | undefined {
  if (view.order.status !== "approved" || view.order.physicalStatus !== "draft" ||
      stage?.state !== "open" || view.exceptions.length || Object.values(view.sources).some(docs => docs.length)) return stage;
  return { ...stage, detail: "" };
}

function GoodsBalance({ view }: { view: ProcurementWorkspace }) {
  const { balances, completion } = view;
  const shipments = view.sources.shipments;
  const shipment = shipments.length === 1 ? shipments[0] : null;
  return (
    <section aria-label="Physical" className="min-w-0">
      <BalancePanel
        title="Goods received"
        progressLabel="Goods received"
        progress={receiptProgress(view)}
        stage={balanceStage(view, completion?.physical)}
        fallback={view.order.physicalStatus}
        actions={<>
          {shipment && <div className="flex min-h-11 flex-wrap items-center gap-x-2 text-sm">
            <span className="text-muted-foreground">Shipment</span>
            {shipment.href
              ? <OwnerLink href={shipment.href} focus={"shipments-" + shipment.id}>{shipment.number}</OwnerLink>
              : shipment.number}
            <span className="text-muted-foreground">{formatWorkspaceStatus(shipment.status)}</span>
          </div>}
          {shipments.length > 1 && <span className="flex min-h-11 items-center text-sm">{quantity(shipments.length)} shipments</span>}
          {view.lineCosts?.landedIssue ? actionsFor(view, "receive", "putaway") : actionsFor(view, "shipments", "receive", "putaway")}
        </>}
      >
        <dl className="ec-balance-figures">
          <Figure label="Ordered" value={quantity(balances.orderedPieces)} />
          <Figure label="Received" value={quantity(balances.receivedPieces)} />
          <Figure label="Still open" value={quantity(balances.openPieces)} />
          <Figure label="To put away" value={quantity(balances.pendingPutawayPieces)} />
        </dl>
        {balances.cancelledPieces !== 0 && <p className="text-sm">Cancelled · {quantity(balances.cancelledPieces)}</p>}
        {(balances.assignedPieces !== 0 || (shipments.length > 0 && balances.unassignedPieces !== 0)) && (
          <p className="text-sm">Open on shipments · {quantity(balances.assignedPieces)} &nbsp; Unassigned · {quantity(balances.unassignedPieces)}</p>
        )}
      </BalancePanel>
    </section>
  );
}

export function OrderBalances({ view }: { view: ProcurementWorkspace }) {
  return (
    <div role="group" aria-label="Order balances" className="ec-balance-pair">
      <SupplierBalance view={view} />
      <GoodsBalance view={view} />
    </div>
  );
}
