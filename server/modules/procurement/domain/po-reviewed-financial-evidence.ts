import type { InvoiceSettlement } from "@shared/procurement/ap-invoice-settlement";
import { costInteger } from "../../inventory/cost-evidence-values.api";
import type { SettlementInvoice } from "./ap-invoice-settlement";
import type { PoFinancialEvidenceInput } from "./po-financial-evidence";

function nonnegativeCents(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Legacy amounts and partial documents remain reviewable by the normal
 * evidence validator. Only a genuine difference can require a header review. */
export function headerSettlementTargets(sources: Iterable<PoFinancialEvidenceInput>): SettlementInvoice[] {
  const targets = new Map<number, SettlementInvoice>();
  for (const source of sources) {
    for (const invoice of source.invoices) {
      const { id, status, invoicedAmountCents, creditedAmountCents, paidAmountCents } = invoice;
      if (targets.has(id) || !["approved", "paid", "partially_paid", "disputed"].includes(status)
        || !invoice.links.length || !invoice.lines.length || !nonnegativeCents(invoicedAmountCents)
        || !nonnegativeCents(creditedAmountCents) || !nonnegativeCents(paidAmountCents)
        || invoice.lines.some(line => !Number.isSafeInteger(line.lineTotalCents))) continue;
      const total = invoice.lines.reduce((sum, line) => sum + BigInt(String(line.lineTotalCents)), BigInt(0));
      if (total === BigInt(invoicedAmountCents)) continue;
      targets.set(id, { id, status, invoicedAmountCents, creditedAmountCents, paidAmountCents });
    }
  }
  return [...targets.values()].sort((a, b) => a.id - b.id);
}

/** The match owner includes only current, approved supplier header shares.
 * Pass those exact line extensions to the PO attribution policy. Never derive
 * a cash split from the PO total or an invoice header percentage. */
export function attributedPoFinancialEvidence(
  source: PoFinancialEvidenceInput, matches: ReadonlyMap<number, InvoiceSettlement>,
): PoFinancialEvidenceInput {
  const invoices = source.invoices.map(invoice => {
    const current = matches.get(invoice.id);
    if (!current || current.sourceIssue || invoice.status === "voided") return invoice;
    const lines = new Map(current.lines.map(line => [line.invoiceLineId, line]));
    return { ...invoice, lines: invoice.lines.map(line => {
      const match = lines.get(line.id);
      if (!match) return line;
      const extension = BigInt(match.approvedCents) + BigInt(match.heldCents);
      return { ...line, lineTotalCents: costInteger(extension.toString(), "invoice extension", -Number.MAX_SAFE_INTEGER) };
    }) };
  });
  return { ...source, invoices };
}
