import { ChevronDown } from "lucide-react";
import { Progress } from "@/components/ui/progress";
import { StatusPill, WorkspacePanel } from "@/components/ui/workspace";
import { formatWorkspaceStatus } from "@/features/purchasing/purchase-workspace-format";
import type { OrderCompletion, ProcurementWorkspace } from "@shared/procurement/workspace";
import { actionsFor, OrderDetail, OwnerLink } from "./OrderWorkspaceLinks";
import { money, paymentProgress, progressTone, quantity, receiptProgress } from "./order-progress";

function Stage({ stage, fallback }: { stage?: OrderCompletion["financial"]; fallback: string }) {
  return stage ? <StatusPill tone={progressTone[stage.state]}>{stage.label}</StatusPill>
    : <StatusPill tone="neutral">{formatWorkspaceStatus(fallback)}</StatusPill>;
}

function Measure({ value, label, progress, progressLabel }: {
  value: string; label: string; progressLabel: string; progress: ReturnType<typeof paymentProgress>;
}) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <strong className="text-3xl font-semibold tracking-tight tabular-nums">{value}</strong>
          <span className="text-sm text-muted-foreground">{label}</span>
        </div>
        {progress && <span className="text-sm font-medium tabular-nums">{progress.text}</span>}
      </div>
      {progress && <Progress value={progress.percent} aria-label={progressLabel} aria-valuetext={progress.text} />}
    </div>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return <div><dt className="text-sm text-muted-foreground">{label}</dt>
    <dd className="mt-0.5 font-semibold tracking-tight tabular-nums">{value}</dd></div>;
}

function SupplierBalance({ view }: { view: ProcurementWorkspace }) {
  const { balances, order, completion } = view;
  const amount = (cents: number | null) => money(cents, order.currency);
  const stage = completion?.financial;
  return (
    <section aria-label="Financial" className="min-w-0">
      <WorkspacePanel title="Supplier payments" action={<Stage stage={stage} fallback={order.financialStatus} />} className="ec-balance">
        <Measure value={amount(balances.outstandingCents)} label="outstanding" progressLabel="Invoice payments" progress={paymentProgress(balances)} />
        <dl className="ec-balance-figures">
          <Figure label="PO total" value={amount(order.totalCents)} />
          <Figure label="Invoiced" value={amount(balances.billedCents)} />
          <Figure label="Paid" value={amount(balances.paidCents)} />
        </dl>
        {balances.creditedCents !== 0 && <p className="text-sm">Credited · {amount(balances.creditedCents)}</p>}
        {balances.unappliedAdvanceCents !== 0 && (
          <p className="text-sm">Advance still available · {amount(balances.unappliedAdvanceCents)}</p>
        )}
        {stage && <p className="text-sm text-muted-foreground">{stage.detail}</p>}
        <div className="ec-balance-actions">
          {actionsFor(view, "invoices", "payments")}
          <OrderDetail id="balances">
            <summary className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-sm text-sm font-medium text-primary hover:underline">
              Balance details <ChevronDown aria-hidden="true" className="size-4 group-open:rotate-180" />
            </summary>
            <dl className="ec-balance-figures pb-2">
              <Figure label="Credited" value={amount(balances.creditedCents)} />
              <Figure label="Advances" value={amount(balances.advanceCents)} />
              <Figure label="Unapplied advances" value={amount(balances.unappliedAdvanceCents)} />
            </dl>
          </OrderDetail>
        </div>
      </WorkspacePanel>
    </section>
  );
}

function GoodsBalance({ view }: { view: ProcurementWorkspace }) {
  const { balances, completion } = view;
  const stage = completion?.physical;
  const shipments = view.sources.shipments;
  const shipment = shipments.length === 1 ? shipments[0] : null;
  return (
    <section aria-label="Physical" className="min-w-0">
      <WorkspacePanel title="Goods received" action={<Stage stage={stage} fallback={view.order.physicalStatus} />} className="ec-balance">
        <Measure value={quantity(balances.receivedPieces)} label="pieces" progressLabel="Goods received" progress={receiptProgress(view)} />
        <dl className="ec-balance-figures">
          <Figure label="Ordered" value={quantity(balances.orderedPieces)} />
          <Figure label="Still open" value={quantity(balances.openPieces)} />
          <Figure label="To put away" value={quantity(balances.pendingPutawayPieces)} />
        </dl>
        {balances.cancelledPieces !== 0 && <p className="text-sm">Cancelled · {quantity(balances.cancelledPieces)}</p>}
        {(balances.assignedPieces !== 0 || balances.unassignedPieces !== 0) && (
          <p className="text-sm">Open on shipments · {quantity(balances.assignedPieces)} &nbsp; Unassigned · {quantity(balances.unassignedPieces)}</p>
        )}
        {stage && <p className="text-sm text-muted-foreground">{stage.detail}</p>}
        <div className="ec-balance-actions">
          {shipment && <div className="flex min-h-11 flex-wrap items-center gap-x-2 text-sm">
            <span className="text-muted-foreground">Shipment</span>
            {shipment.href
              ? <OwnerLink href={shipment.href} focus={"shipments-" + shipment.id}>{shipment.number}</OwnerLink>
              : shipment.number}
            <span className="text-muted-foreground">{formatWorkspaceStatus(shipment.status)}</span>
          </div>}
          {shipments.length > 1 && <span className="flex min-h-11 items-center text-sm">{quantity(shipments.length)} shipments</span>}
          {view.lineCosts?.landedIssue ? actionsFor(view, "receive", "putaway") : actionsFor(view, "shipments", "receive", "putaway")}
        </div>
      </WorkspacePanel>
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
