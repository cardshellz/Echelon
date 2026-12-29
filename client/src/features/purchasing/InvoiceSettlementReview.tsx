import type { InvoiceSettlement } from "@shared/procurement/ap-invoice-settlement";
import { formatIntegerCents } from "@shared/utils/format-integer-cents";
import { StatusPill } from "@/components/ui/workspace";
import { invoiceMatchSummary, type InvoiceTableLine } from "./invoice-line-display";
import { formatWorkspaceMills } from "./purchase-workspace-format";

export function InvoiceSettlementReview({ match, approved, accepted = false, currency, lines = [] }: {
  match: InvoiceSettlement; approved: boolean; accepted?: boolean; currency: string;
  lines?: readonly InvoiceTableLine[];
}) {
  const { issues, waiting } = invoiceMatchSummary(match, lines);
  const awaitingOnly = waiting && !issues.length && !match.sourceIssue;
  const price = (amount: number) => formatWorkspaceMills(amount, currency).replace(/(\.\d{2})00(?= |$)/, "$1");
  return <section aria-label="Invoice matching" className="space-y-2 rounded-lg border p-3 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">{awaitingOnly ? "Awaiting delivery" : "Invoice matching"}</h3>
      <StatusPill tone={match.heldCents && !awaitingOnly ? "attention" : "neutral"}>{`${approved ? "Payable" : "Matched"} ${formatIntegerCents(approved ? match.payableCents : match.approvedCents, currency)}${match.heldCents > 0 ? ` · Held ${formatIntegerCents(match.heldCents, currency)}` : ""}`}</StatusPill>
    </div>
    {match.sourceIssue && <p role="alert">{match.sourceIssue === "missing_order_lines"
      ? "Payment is on hold. Link the invoice lines to the purchase order before paying."
      : "Payment is on hold. Reconcile the invoice total with its lines and charges before paying."}</p>}
    {issues.length > 0 && <ul className="divide-y">
      {issues.map(row => <li className="space-y-1 py-2 tabular-nums" key={row.invoiceLineId}>
        <p className="font-medium">Line {row.lineNumber} · {row.matchedQty.toLocaleString()} of {row.invoicedQty.toLocaleString()} matched</p>
        {row.basis === "missing_link" && <p>Review the missing purchase order link before paying this line.</p>}
        {row.heldQty > 0 && <p>{row.heldQty.toLocaleString()} unmatched · {formatIntegerCents(row.heldCents, currency)} held on this line</p>}
        {row.differenceMills !== null && row.differenceMills !== 0 && row.orderUnitMills !== null &&
          <p>{row.basis === "accepted" ? "Product prices" : "Recorded unit prices"} · Ordered {price(row.orderUnitMills)} · Invoiced {price(row.invoiceUnitMills)} · {row.differenceMills > 0 ? "+" : "−"}{price(Math.abs(row.differenceMills))} per unit</p>}
      </li>)}
    </ul>}
    {match.hasPriceVariance && <p className="text-muted-foreground">{accepted ? "Supplier prices accepted. " : ""}The original purchase order prices stay unchanged.</p>}
  </section>;
}
