import type { InvoiceRevisionContext, InvoiceRevisionHistory, InvoiceRevisionInput, InvoiceRevisionPreview } from "@shared/procurement/invoice-revision";
import type { ShipmentRevisionImpact } from "@shared/procurement/shipment-charge-revision";
import { StatusPill } from "@/components/ui/workspace";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatPaymentAmount as money } from "@/lib/ap-payment-command";
import { friendlyName, paymentMethodLabel } from "./draft";
import { SavedPayment } from "./PaymentEditor";

const outcomes: Record<ShipmentRevisionImpact["state"], string> = {
  applied: "Costs applied",
  pending_finalization: "Cost approval still needed",
  shipment_only: "Shipment costs only",
  review_required: "Cost review required",
};

function CostImpact({ impact }: { impact: ShipmentRevisionImpact }) {
  const needsReview = impact.state === "review_required" || impact.state === "pending_finalization";
  return <section className="space-y-2 rounded-lg border p-3" aria-label="Shipment cost effect">
    <StatusPill tone={needsReview ? "attention" : "info"}>{outcomes[impact.state]}</StatusPill>
    {impact.state === "shipment_only" && <p>No purchase lines are linked. Inventory values stay unchanged.</p>}
    {needsReview && !impact.issues.length && <p>Review provisional stock values separately in shipment costs.</p>}
    <p>Shipment total · {money(impact.previousTotalCents)} → {money(impact.totalCents)}</p>
    <p>{money(impact.allocatedCents)} allocated across {impact.lineCount} shipment lines.</p>
    {impact.retainedChargeIds.length > 0 && <p>Splits kept for charges {impact.retainedChargeIds.map(id => "#" + id).join(", ")}.</p>}
    {impact.issues.map((issue, index) => <p key={index}>{issue}</p>)}
  </section>;
}

export function RevisionSummary({ preview }: { preview: InvoiceRevisionPreview }) {
  const { before, after, changes, impact } = preview;
  const rows = [
    ["Invoice", money(before.amountCents), money(after.amountCents)],
    ["Cash paid", money(before.paidCents), money(after.paidCents)],
    ["Balance", money(before.balanceCents), money(after.balanceCents)],
    ["Status", friendlyName(before.status), friendlyName(after.status)],
  ];
  if (before.overpaidCents || after.overpaidCents) rows.push(["Excess", money(before.overpaidCents), money(after.overpaidCents)]);
  return <div className="min-w-0 space-y-4 text-sm">
    <Table aria-label="Invoice before and after" className="table-fixed tabular-nums">
      <TableHeader>
        <TableRow>
          <TableHead className="px-1">USD</TableHead>
          <TableHead className="px-1 text-right">Before</TableHead>
          <TableHead className="px-1 text-right">After</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map(([label, oldValue, newValue]) => <TableRow key={label}>
          <TableCell className="px-1">{label}</TableCell>
          <TableCell className="px-1 text-right text-muted-foreground">{oldValue}</TableCell>
          <TableCell className="px-1 text-right font-medium">{newValue}</TableCell>
        </TableRow>)}
      </TableBody>
    </Table>
    {impact && <CostImpact impact={impact} />}
    <section className="space-y-1">
      <h3 className="font-medium">Changes</h3>
      <ul className="list-disc space-y-1 pl-5">
        {changes.map((change, index) => <li key={index}>{change}</li>)}
      </ul>
    </section>
  </div>;
}

export function ReviewEvidence({ context, input }: { context: InvoiceRevisionContext; input: InvoiceRevisionInput }) {
  const { payments, replacePaymentId } = input.paymentPlan;
  return <div className="space-y-3 text-sm">
    {context.payments.length + payments.length > 0 && <section className="space-y-2" aria-label="Payment evidence">
      <h3 className="font-medium">Payment records</h3>
      <p className="text-muted-foreground">This updates the records only. No money will be sent or refunded.</p>
      {context.payments.map(row => <div key={row.paymentId} className="space-y-1 border-t pt-2">
        <StatusPill tone={replacePaymentId === row.paymentId ? "attention" : "neutral"}>
          {replacePaymentId === row.paymentId ? "Retire original" : "Keep"}
        </StatusPill>
        <SavedPayment row={row} />
      </div>)}
      {payments.map((row, index) => <div key={index} className="space-y-1 border-t pt-2">
        <StatusPill tone="info">{index === 0 && replacePaymentId ? "Replacement" : "Record existing payment"}</StatusPill>
        <p className="font-medium">{money(row.totalAmountCents)} · {row.paymentDate}</p>
        <p>{paymentMethodLabel(row.paymentMethod)} · {row.referenceNumber}</p>
      </div>)}
    </section>}
    <p className="font-medium">{input.reason}</p>
    <p className="text-muted-foreground">Evidence · {input.evidenceReference}</p>
  </div>;
}

export function RevisionHistory({ history }: { history: InvoiceRevisionHistory[] }) {
  if (!history.length) return null;
  return <section className="min-w-0 space-y-2 border-t pt-3 text-sm" aria-label="Invoice revision history">
    <h3 className="font-medium">Revision history</h3>
    {history.map(row => <details key={row.revisionId}>
      <summary className="cursor-pointer py-1">Revision #{row.revisionId} · {new Date(row.approvedAt).toLocaleString()} · {row.actorId}</summary>
      <div className="space-y-3 pb-2 pt-3">
        <p>{row.reason}</p>
        <p className="text-muted-foreground">Evidence · {row.evidenceReference}</p>
        {row.retiredPaymentId && <p>Original payment #{row.retiredPaymentId} retired</p>}
        {row.recordedPaymentIds.length > 0 && <p>Recorded payments {row.recordedPaymentIds.map(id => "#" + id).join(", ")}</p>}
        <RevisionSummary preview={row.preview} />
      </div>
    </details>)}
  </section>;
}
