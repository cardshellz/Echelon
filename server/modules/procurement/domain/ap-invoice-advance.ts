import { readIntegerCents, sumCents } from "@shared/money-read";
import { invoiceAdvancePlanSchema, type InvoiceAdvancePlan } from "@shared/procurement/ap-invoice-advance";
import { buildPoFinancialEvidence, type PoFinancialEvidenceInput } from "./po-financial-evidence";

type AdvanceCandidate = Omit<InvoiceAdvancePlan["choices"][number], "appliedCents">;
type Settlement = {
  payableCents: number;
  lines: readonly { purchaseOrderId: number | null; approvedCents: number }[];
};

/** A deposit may settle only the approved and unpaid share of its own order.
 * A shared invoice without a provable split has no automatic settlement authority. */
export function advanceCapacity(
  source: PoFinancialEvidenceInput,
  invoiceId: number,
  settlement: Settlement,
): number | null {
  const invoices = source.invoices.filter(row => row.id === invoiceId);
  if (invoices.length !== 1) return null;
  const evidence = buildPoFinancialEvidence({ ...source, invoices });
  if (evidence.state !== "complete" || evidence.settledAmountCents == null || evidence.outstandingAmountCents == null) return null;
  const approved = sumCents(settlement.lines
    .filter(line => line.purchaseOrderId === source.purchaseOrderId)
    .map(line => line.approvedCents), "approved invoice share", true);
  const unpaid = BigInt(approved) - BigInt(evidence.settledAmountCents);
  if (unpaid <= BigInt(0)) return 0;
  return Math.min(readIntegerCents(unpaid, "unpaid invoice share"), evidence.outstandingAmountCents, settlement.payableCents);
}

export function planInvoiceAdvances(input: {
  candidates: readonly AdvanceCandidate[];
  capacity: ReadonlyMap<number, number>;
  invoiceBalanceCents: number;
  payableCents: number;
  choice?: "apply" | "skip";
  unavailableReason?: string;
}): InvoiceAdvancePlan | undefined {
  const capacities = new Map(input.capacity);
  const balance = readIntegerCents(input.invoiceBalanceCents, "invoice balance");
  const payable = readIntegerCents(input.payableCents, "payable amount");
  if (payable > balance) throw new RangeError("Payable amount exceeds the invoice balance.");
  const choice = input.unavailableReason ? "skip" : input.choice ?? "apply";
  let appliedCents = 0;
  const choices: InvoiceAdvancePlan["choices"] = [];
  for (const row of input.candidates) {
    const maximum = readIntegerCents(capacities.get(row.purchaseOrderId), "advance capacity");
    if (!maximum) continue;
    const available = readIntegerCents(row.availableCents, "advance available");
    const amount = choice === "skip" ? 0 : Math.min(available, maximum, payable - appliedCents);
    capacities.set(row.purchaseOrderId, maximum - amount);
    appliedCents += amount;
    choices.push({ ...row, appliedCents: amount });
  }
  if (!choices.length && !input.unavailableReason) return undefined;
  return invoiceAdvancePlanSchema.parse({
    choice, choices, appliedCents, remainingCents: payable - appliedCents,
    invoiceBalanceCents: balance - appliedCents,
    ...(input.unavailableReason ? { unavailableReason: input.unavailableReason } : {}),
  });
}
