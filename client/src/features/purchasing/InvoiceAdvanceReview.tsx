import type { InvoiceAdvancePlan } from "@shared/procurement/ap-invoice-advance";
import { formatIntegerCents } from "@shared/utils/format-integer-cents";

const dollars = (amount: number) => formatIntegerCents(amount, "USD");

/** All amounts, including the balance after approval, come from AP's preview. */
export function InvoiceAdvanceReview({ plan }: { plan: InvoiceAdvancePlan }) {
  return (
    <section aria-label="Supplier advances" className="space-y-2 rounded-lg border p-3">
      <h3 className="text-sm font-medium">Supplier advances</h3>
      {plan.unavailableReason && <p role="status" className="text-sm">{plan.unavailableReason}</p>}
      <ul className="space-y-2 text-sm">
        {plan.choices.map(row => (
          <li key={row.paymentId} className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 break-words">
              <p>{row.paymentNumber} · {row.poNumber}</p>
              <p className="text-muted-foreground">{dollars(row.availableCents)} available</p>
            </div>
            <span className="tabular-nums">{row.appliedCents ? dollars(row.appliedCents) : "Unused"}</span>
          </li>
        ))}
      </ul>
      <dl className="space-y-1 border-t pt-2 text-sm tabular-nums">
        <div className="flex flex-wrap justify-between gap-2">
          <dt>Advance applied</dt><dd>{dollars(plan.appliedCents)}</dd>
        </div>
        <div className="flex flex-wrap justify-between gap-2 font-medium">
          <dt>Payable after approval</dt><dd>{dollars(plan.remainingCents)}</dd>
        </div>
        {plan.invoiceBalanceCents !== plan.remainingCents && (
          <div className="flex flex-wrap justify-between gap-2">
            <dt>Invoice balance including holds</dt><dd>{dollars(plan.invoiceBalanceCents)}</dd>
          </div>
        )}
      </dl>
      <p className="text-sm text-muted-foreground">Approval sends no new payment.</p>
    </section>
  );
}
