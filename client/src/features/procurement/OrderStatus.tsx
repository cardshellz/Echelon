import { Check, Package, Wallet } from "lucide-react";
import { Progress } from "@/components/ui/progress";
import { StatusPill } from "@/components/ui/workspace";
import { formatWorkspaceStatus } from "@/features/purchasing/purchase-workspace-format";
import type { ProcurementWorkspace } from "@shared/procurement/workspace";
import { actionsFor, OwnerLink } from "./OrderWorkspaceLinks";
import { fullyInvoiced, money, paymentProgress, quantity, receiptProgress, receiptReview, receivingLabel } from "./order-progress";

type Props = { view: ProcurementWorkspace };

function Meter({ label, progress }: { label: string; progress: ReturnType<typeof paymentProgress> }) {
  return progress && <Progress className="h-1" value={progress.percent} aria-label={label} aria-valuetext={progress.text} />;
}

export function OrderStatus({ view }: Props) {
  const { balances, completion, order, lineCosts } = view;
  const { billedCents, paidCents, outstandingCents, orderedPieces, receivedPieces } = balances;
  const amount = (value: number | null) => money(value, order.currency);
  const payment = paymentProgress(balances);
  const receipt = receiptProgress(view);
  const shipment = view.sources.shipments.length === 1 ? view.sources.shipments[0] : undefined;
  const financial = completion?.financial;
  const physical = completion?.physical;
  const checkBill = financial?.state === "review_required" && !lineCosts?.awaitingReceipts;
  const itemizedHold = lineCosts?.billingReview?.code === "AP_UNMATCHED_INVOICE"
    && lineCosts.lines.some(cost => receiptReview(cost.billing));
  const checkGoods = physical?.state === "review_required";
  const full = !checkBill && fullyInvoiced(view);
  const paidLabel = payment?.text ?? (billedCents === 0 ? "No bills" : financial?.label);
  return (
    <div role="group" aria-label="Order balances" className="ec-order-status">
      <div className="ec-order-totals">
        <span>PO total <strong>{amount(order.totalCents)}</strong></span>
        {full ? <span className="ec-order-full"><Check aria-hidden="true" /> All products invoiced</span>
          : <span>Invoiced <strong>{amount(billedCents)}</strong></span>}
      </div>
      <div className="ec-balance-pair">
        <section aria-label="Financial">
          <div className="ec-progress-title">
            <h2><Wallet aria-hidden="true" />Supplier payments</h2>
            {checkBill && <StatusPill tone="attention">{financial.label}</StatusPill>}
            {paidLabel && (!checkBill || payment) && <span className="ec-progress-state">{paidLabel}</span>}
          </div>
          <div className="ec-status-values">
            <span><strong>{amount(paidCents)}</strong> paid</span>
            <span><strong>{amount(outstandingCents)}</strong> balance</span>
          </div>
          <Meter label="Invoice payments" progress={payment} />
          {balances.creditedCents !== 0 && <p>Credited · {amount(balances.creditedCents)}</p>}
          {balances.unappliedAdvanceCents !== 0 && <p>Available deposit · {amount(balances.unappliedAdvanceCents)}</p>}
          {checkBill && !itemizedHold && <p>{lineCosts?.billingReview?.message ?? financial.detail}</p>}
        </section>
        <section aria-label="Physical">
          <div className="ec-progress-title">
            <h2><Package aria-hidden="true" />Receiving</h2>
            {checkGoods ? <StatusPill tone="attention">{physical.label}</StatusPill>
              : <span className="ec-progress-state">{receivingLabel(view) ?? formatWorkspaceStatus(order.physicalStatus)}</span>}
          </div>
          <div className="ec-status-values">
            <span><strong>{quantity(receivedPieces)}</strong> received</span>
            <span><strong>{quantity(orderedPieces)}</strong> ordered</span>
          </div>
          <Meter label="Goods received" progress={receipt} />
          {checkGoods && <p>{physical.detail}</p>}
          {balances.cancelledPieces !== 0 && <p>Cancelled · {quantity(balances.cancelledPieces)}</p>}
          {shipment && <div className="flex flex-wrap items-center gap-x-2">
            {shipment.href ? <OwnerLink href={shipment.href} focus={"shipments-" + shipment.id}>{shipment.number}</OwnerLink>
              : shipment.number}
            <span>{formatWorkspaceStatus(shipment.status)}</span>
          </div>}
          {view.sources.shipments.length > 1 && <p>{quantity(view.sources.shipments.length)} shipments</p>}
          {balances.pendingPutawayPieces !== 0 && <div className="flex flex-wrap items-center gap-x-3">
            <p>To put away · {quantity(balances.pendingPutawayPieces)}</p>
            {actionsFor(view, "putaway")}
          </div>}
        </section>
      </div>
    </div>
  );
}

/** Source documents can span orders. These are the amounts attributed to this PO. */
export function OrderStatement({ view: { order, balances } }: Props) {
  const rows = [
    ["Invoiced", balances.billedCents, true],
    ["Paid", balances.paidCents, true],
    ["Supplier credits", balances.creditedCents, false],
    ["Invoice balance", balances.outstandingCents, true],
    ["Deposits recorded", balances.advanceCents, false],
    ["Unapplied deposits", balances.unappliedAdvanceCents, false],
  ] as const;
  return (
    <dl aria-label="This order’s balance" className="ec-order-statement">
      {rows.map(([label, value, showZero]) =>
        value === 0 && !showZero ? null :
          <div key={label}><dt>{label}</dt><dd>{money(value, order.currency)}</dd></div>)}
    </dl>
  );
}

/** Billing is aggregated by PO line. Never imply an aggregate is an invoice
 * line when the same product has been billed across multiple documents. */
export function InvoicedProducts({ view: { order, lineCosts } }: Props) {
  const byId = new Map(order.lines.map(line => [line.id, line]));
  const billed = lineCosts?.lines.filter(row => row.billing);
  if (!billed?.length) return null;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer py-2 font-medium text-primary">Invoiced PO lines ({billed.length})</summary>
      <ul className="divide-y tabular-nums">
        {billed.map(({ lineId, billing }) => {
          const line = byId.get(lineId);
          return billing && <li key={lineId} className="flex flex-wrap items-baseline gap-x-4 py-2">
            <span className="flex-1 basis-64">{line?.productName || line?.sku || "Line #" + lineId}</span>
            <span>{quantity(billing.billedPieces)} pcs</span>
            <span className="min-w-24 text-right font-medium">{money(billing.billedCents, order.currency)}</span>
          </li>;
        })}
      </ul>
    </details>
  );
}

export function DeliverySummary({ view, headerHasReceive }: Props & { headerHasReceive: boolean }) {
  const { assignedPieces, unassignedPieces, openPieces } = view.balances;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-sm">
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span>Still expected · <strong>{quantity(openPieces)}</strong></span>
        {assignedPieces !== 0 && <span>On shipments · {quantity(assignedPieces)}</span>}
        {unassignedPieces !== 0 && assignedPieces !== 0 && <span>Unassigned · {quantity(unassignedPieces)}</span>}
      </div>
      {!headerHasReceive && actionsFor({ ...view, primaryActionId: null }, "receive")}
    </div>
  );
}
