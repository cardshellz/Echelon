import React, { type ReactNode } from "react";
import type { PoAmendmentImpact as Impact } from "@shared/procurement/po-amendment-impact";
import { exactMoneyAsInput } from "@/lib/exact-money-input";
import { CompactPoLineTable } from "@/features/po-edit/CompactPoLineTable";
import { MetricStrip } from "@/components/ui/workspace";
import { formatWorkspaceMoney } from "./purchase-workspace-format";
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useProcurementNavigation } from "@/hooks/use-procurement-navigation";

function SettlementReview({ impact, currency }: { impact: Impact; currency: string }) {
  const navigation = useProcurementNavigation();
  const { settlement, receipts } = impact;
  // Historical approvals predate this evidence. Never infer a zero balance.
  if (!settlement || !receipts) return null;
  const money = (cents: number | null) =>
    cents === null ? "Needs AP review" : formatWorkspaceMoney(cents, currency);
  return (
    <section className="space-y-2" aria-label="Payment and receipt impact">
      <h3 className="font-semibold">Payments against the revised order</h3>
      <MetricStrip aria-label="Supplier settlement" metrics={[
        { label: `Invoices (${settlement.invoiceCount})`, value: money(settlement.invoiceCents) },
        { label: `Paid including advances (${settlement.paymentCount})`, value: money(settlement.paidCents) },
        { label: `Applied credits (${settlement.creditCount})`, value: money(settlement.creditCents) },
        { label: "Order value above cash paid", value: money(settlement.openCents) },
        { label: "Cash above revised total", value: money(settlement.overpaymentCents) },
      ]} />
      {settlement.reviewRequired && (
        <p className="rounded-lg border bg-muted p-3">
          {settlement.overpaymentCents !== null && settlement.overpaymentCents > 0
            ? `Review ${money(settlement.overpaymentCents)} with Accounts Payable for a supplier credit or refund.`
            : "Review the supplier balance with Accounts Payable."}{" "}
          Changing this order does not issue a credit, refund cash or edit an invoice.
        </p>
      )}
      {receipts.length > 0 && (
        <details>
          <summary className="cursor-pointer py-2 font-medium">Original receipt postings ({receipts.length})</summary>
          <p className="text-muted-foreground">These are the original counts. Current balances include later corrections.</p>
          <ul className="space-y-1 py-2">
            {receipts.map((receipt, postingIndex) => (
              <li key={`${receipt.receiptId}-${receipt.lineId}-${postingIndex}`}>
                <a className="underline" href={navigation.childHref(`/receiving?open=${receipt.receiptId}`)}>{receipt.receiptNumber}</a>
                {" · "}{receipt.status} · {impact.quantities.find(line => line.lineId === receipt.lineId)?.name ?? `Line ${receipt.lineId}`} · {receipt.acceptedPieces.toLocaleString()} pieces accepted
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function Comparison({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <CompactPoLineTable aria-label={label} className="min-w-[480px]">
      <TableHeader>
        <TableRow>
          <TableHead>{label}</TableHead>
          <TableHead className="text-right">Before</TableHead>
          <TableHead className="text-right">After</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>{children}</TableBody>
    </CompactPoLineTable>
  );
}
function Row({
  name,
  before,
  after,
}: {
  name: string;
  before: string;
  after: string;
}) {
  return (
    <TableRow>
      <TableCell className="py-2">{name}</TableCell>
      <TableCell className="py-2 text-right font-mono">{before}</TableCell>
      <TableCell className="py-2 text-right font-mono">{after}</TableCell>
    </TableRow>
  );
}

/** Render the server's measured transaction result, including unresolved work.
 * This component never estimates a second set of financial effects. */
export function PoAmendmentImpact({
  impact,
  currency,
  purchaseOrderId,
  approved = false,
}: {
  impact: Impact;
  currency: string;
  purchaseOrderId: number;
  approved?: boolean;
}) {
  const navigation = useProcurementNavigation();
  const amount = (value: number | null, places: 2 | 4 = 2) =>
    value === null
      ? "Not recorded"
      : `${exactMoneyAsInput(value, places)} ${currency}`;
  const changedLots = impact.lots.filter(
    (lot) => lot.unitCostMills.before !== lot.unitCostMills.after,
  );
  const changedOrders = impact.orderCosts.filter(
    (cost) => cost.totalMills.before !== cost.totalMills.after,
  );
  const returnedCosts = impact.applications.flatMap((application, applicationIndex) =>
    (application.returnedCosts ?? []).map(cost => ({ ...cost, applicationIndex })),
  );
  const issues = impact.applications.filter(
    (application) => application.status !== "applied",
  );
  return (
    <section
      aria-label="Dependent quantity and cost changes"
      className="space-y-3 border-t pt-3 text-sm"
    >
      <SettlementReview impact={impact} currency={currency} />
      <h3 className="font-semibold">Quantity balances and downstream costs</h3>
      {impact.quantities.map((line) => (
        <div key={line.lineId} className="space-y-1">
          <p className="font-medium">{line.name}</p>
          <p className="text-xs text-muted-foreground">
            Actual quantities: {line.received.toLocaleString()} received ·{" "}
            {line.shipped.toLocaleString()} shipped ·{" "}
            {line.invoiced.toLocaleString()} invoiced
          </p>
          <Comparison label="Remaining pieces">
            {(
              [
                ["To receive", line.remainingToReceive],
                ["Available for a new shipment", line.remainingToShip],
                ["To invoice", line.remainingToInvoice],
              ] as const
            ).map(([label, pair]) => (
              <Row
                key={label}
                name={label}
                before={pair.before?.toLocaleString() ?? "Needs review"}
                after={pair.after?.toLocaleString() ?? "Needs review"}
              />
            ))}
          </Comparison>
          {line.shipmentCapacityReview && (
            <p className="text-amber-800">
              {line.shipmentCapacityReview}{" "}
              <a
                className="underline"
                href={navigation.childHref(
                  `/purchase-orders/${purchaseOrderId}?tab=receipts`,
                )}
              >
                Review receiving records
              </a>
            </p>
          )}
        </div>
      ))}
      {impact.shipments.map((shipment) => (
        <details key={shipment.shipmentId} className="rounded border p-2">
          <summary className="cursor-pointer">
            {shipment.shipmentNumber} · shipment charges{" "}
            {amount(shipment.chargeCents)} · {shipment.lines.length} lines
            reviewed
          </summary>
          <p className="my-2 text-xs">
            The full shipment allocation is refreshed, including lines from
            other POs. Actual shipped quantities and the total charge are
            preserved.
          </p>
          <Comparison label="Shipment costs">
            {shipment.lines.flatMap((line) => [
              <Row
                key={`${line.lineId}:charges`}
                name={`${line.name} · allocated charges`}
                before={amount(line.allocatedCents.before)}
                after={amount(line.allocatedCents.after)}
              />,
              <Row
                key={`${line.lineId}:landed`}
                name={`${line.name} · product plus shipment`}
                before={amount(line.landedTotalCents.before)}
                after={amount(line.landedTotalCents.after)}
              />,
            ])}
          </Comparison>
        </details>
      ))}
      <p>
        {changedLots.length} inventory lot cost
        {changedLots.length === 1 ? "" : "s"} and {changedOrders.length}{" "}
        recorded order cost{changedOrders.length === 1 ? "" : "s"} change. Stock
        and sold quantities are preserved.
      </p>
      {(changedLots.length > 0 || changedOrders.length > 0) && (
        <details className="rounded border p-2">
          <summary className="cursor-pointer">
            Inventory and sold-cost changes
          </summary>
          <Comparison label="Cost record">
            {changedLots.map((lot) => (
              <Row
                key={`lot:${lot.lotId}`}
                name={`${lot.lotNumber} · cost per stock unit (${lot.onHandUnits.toLocaleString()} on hand)`}
                before={amount(lot.unitCostMills.before, 4)}
                after={amount(lot.unitCostMills.after, 4)}
              />
            ))}
            {changedOrders.map((cost) => (
              <Row
                key={`order:${cost.costId}`}
                name={`Order #${cost.orderId} · cost record #${cost.costId}`}
                before={amount(cost.totalMills.before, 4)}
                after={amount(cost.totalMills.after, 4)}
              />
            ))}
          </Comparison>
        </details>
      )}
      {returnedCosts.length > 0 && (
        <section aria-label="Supplier-return value changes" className="rounded border p-3 space-y-3">
          <h4 className="font-semibold">
            {approved ? "Returned value recorded at approval" : "Returned stock value changes"}
          </h4>
          <p>
            These adjustments change the recorded value of goods already returned.
            They do not record a new physical return or supplier credit.
          </p>
          {returnedCosts.map(cost => (
            <article
              key={`${cost.applicationIndex}:${cost.returnAllocationId}:${cost.component}`}
              className="space-y-2 border-t pt-3"
            >
              <p className="font-medium">
                <a className="underline" href={navigation.childHref(`/supplier-returns/${cost.returnId}`)}>
                  Return #{cost.returnId}
                </a>
                {` · line #${cost.returnLineId} · ${cost.component} · ${cost.quantity.toLocaleString()} returned units`}
              </p>
              <p className="font-mono">Change: {amount(cost.deltaMills, 4)}</p>
              <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="min-w-0 rounded bg-muted/40 p-2">
                  <dt className="text-xs text-muted-foreground">Before</dt>
                  <dd className="font-mono break-words">{amount(cost.beforeMills, 4)}</dd>
                </div>
                <div className="min-w-0 rounded bg-muted/40 p-2">
                  <dt className="text-xs text-muted-foreground">After</dt>
                  <dd className="font-mono break-words">{amount(cost.afterMills, 4)}</dd>
                </div>
              </dl>
              <p className="text-xs text-muted-foreground">
                Lot #{cost.inventoryLotId} · return allocation #{cost.returnAllocationId}
              </p>
            </article>
          ))}
        </section>
      )}
      {impact.historicalCosts.length > 0 && (
        <details className="rounded border p-2">
          <summary className="cursor-pointer">
            Previously approved historical costs
          </summary>
          <p className="my-2 text-xs">
            Existing approval destinations are retained. Any cost change is
            recorded as a new adjustment.
          </p>
          <Comparison label="Historical cost balance">
            {impact.historicalCosts.map((cost, index) => (
              <Row
                key={index}
                name={`${cost.shipmentLineId ? `Shipment line #${cost.shipmentLineId}` : `PO line #${cost.purchaseOrderLineId}`} · ${cost.component} · ${cost.destination === "historical_cogs" ? "cost of goods sold" : "inventory expense"}`}
                before={amount(cost.totalMills.before, 4)}
                after={amount(cost.totalMills.after, 4)}
              />
            ))}
          </Comparison>
        </details>
      )}
      {issues.length > 0 && (
        <div className="rounded border border-amber-300 p-3">
          <p className="font-semibold">
            {approved
              ? "Cost work recorded at approval"
              : "Remaining cost work"}
          </p>
          <p className="my-1">
            {approved
              ? "These issues were recorded with this approval. Open the current cost review to see what remains outstanding."
              : "These costs still require the evidence described below after the PO edit."}
          </p>
          {issues.map((application, index) => (
            <div className="mt-2" key={index}>
              <p className="font-medium">
                {application.shipmentId
                  ? (impact.shipments.find(
                      (shipment) =>
                        shipment.shipmentId === application.shipmentId,
                    )?.shipmentNumber ?? `Shipment #${application.shipmentId}`)
                  : (impact.quantities.find(
                      (line) => line.lineId === application.purchaseOrderLineId,
                    )?.name ?? `PO line #${application.purchaseOrderLineId}`)}
                {application.shipmentLineId
                  ? ` · line #${application.shipmentLineId}`
                  : ""}{" "}
                ·{" "}
                {
                  {
                    product: "Product cost",
                    packaging: "Packaging cost",
                    landed: "Shipment costs",
                  }[application.component]
                }
              </p>
              {application.issues.map((issue, issueIndex) => (
                <p key={issueIndex}>{issue.message}</p>
              ))}
              <a
                className="underline"
                href={
                  application.shipmentId
                    ? navigation.childHref(
                        `/shipments/${application.shipmentId}?tab=allocation`,
                      )
                    : `${navigation.childHref(`/purchase-orders/${purchaseOrderId}?tab=lines`)}&costReview=1`
                }
              >
                Open cost review
              </a>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
