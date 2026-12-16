import type { PoAmendmentImpact } from "@shared/procurement/po-amendment-impact";
import { readIntegerCents } from "@shared/money-read";
import type { readAp } from "../infrastructure/workspace/ap";

type AP = Awaited<ReturnType<typeof readAp>>;
type Settlement = NonNullable<PoAmendmentImpact["settlement"]>;

/** Compare cash with the revised commitment. The AP owner already attributes
 * applied advances to bills, so only the unused part is added here. Credit
 * applications are shown separately and never become cash or a refund. */
export function amendmentSettlement(ap: AP, revisedCents: number): Settlement {
  const { billedCents, paidCents, creditedCents, unappliedAdvanceCents } = ap.balances;
  const cash = paidCents === null || unappliedAdvanceCents === null ? null :
    readIntegerCents(BigInt(paidCents) + BigInt(unappliedAdvanceCents), "purchase cash");
  const delta = cash === null ? null : BigInt(cash) - BigInt(readIntegerCents(revisedCents, "revised PO"));
  const overpaymentCents = delta === null ? null : Number(delta > 0 ? delta : 0);
  const credits = ap.evidence.input.invoices.flatMap(invoice => invoice.credits ?? []);
  return {
    invoiceCount: ap.invoices.length, paymentCount: ap.payments.length,
    creditCount: new Set(credits.filter(row => row.reversalId === null).map(row => row.creditId)).size,
    invoiceCents: billedCents, paidCents: cash, creditCents: creditedCents,
    overpaymentCents, openCents: delta === null ? null : Number(delta < 0 ? -delta : 0),
    reviewRequired: ap.exceptions.length > 0 || overpaymentCents !== 0 ||
      billedCents === null || creditedCents === null || billedCents > revisedCents,
  };
}
