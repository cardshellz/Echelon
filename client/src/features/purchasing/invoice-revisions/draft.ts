import { centsToDollarString } from "@shared/utils/money";
import type { InvoiceRevisionContext } from "@shared/procurement/invoice-revision";
import { paymentCorrectionPlanSchema, type RevisionPayment } from "@shared/procurement/payment-correction";
import { shipmentRevisionChargeSchema, type ShipmentRevisionCharge, type ShipmentRevisionOption } from "@shared/procurement/shipment-charge-revision";
import { parsePaymentAmount } from "@/lib/ap-payment-command";

export type CostDraft = Omit<ShipmentRevisionCharge, "amountCents"> & {
  amount: string;
  reduction: boolean;
};

export type CaptureDraft = {
  paymentMethod: string;
  paymentDate: string;
  referenceNumber: string;
  amount: string;
};

export type CashDraft = {
  replacement: { paymentId: number; capture: CaptureDraft } | null;
  additions: CaptureDraft[];
};

export function savedCost(row: ShipmentRevisionOption): CostDraft {
  return {
    chargeId: row.chargeId, invoiceLineId: row.invoiceLineId,
    costType: row.costType, description: row.description, invoiceDate: row.invoiceDate,
    allocationMethod: row.allocationMethod, performedByName: row.performedByName,
    amount: centsToDollarString(Math.abs(row.amountCents)), reduction: row.amountCents < 0,
  };
}

export function newCost(): CostDraft {
  return {
    chargeId: null, invoiceLineId: null, description: "", performedByName: null, costType: "other",
    invoiceDate: null, allocationMethod: null, amount: "", reduction: false,
  };
}

export function captureDraft(source?: RevisionPayment): CaptureDraft {
  return {
    paymentDate: source?.paymentDate ?? "", paymentMethod: source?.paymentMethod ?? "",
    referenceNumber: source?.referenceNumber ?? "",
    amount: source ? centsToDollarString(source.totalAmountCents) : "",
  };
}

function amountInCents(value: string): number {
  if (!value.trim()) throw new Error("Enter an amount for each entry.");
  const cents = parsePaymentAmount(value);
  if (!cents) throw new Error("Each amount must be greater than zero.");
  return cents;
}

/** An equal amount is never sufficient to assign an invoice line. Existing
 * links stay fixed and all original AP lines must be accounted for once. */
export function costInputs(context: Pick<InvoiceRevisionContext, "lines">, costs: readonly CostDraft[]): ShipmentRevisionCharge[] {
  const inputs = costs.map(({ amount, reduction, ...row }) => {
    const cents = amountInCents(amount);
    const parsed = shipmentRevisionChargeSchema.safeParse({ ...row, amountCents: reduction ? -cents : cents });
    if (!parsed.success) throw new Error("Check the description, date and amount of each shipment cost.");
    return parsed.data;
  });
  if (!inputs.length) throw new Error("Choose a shipment cost or add an adjustment.");
  const lineIds = inputs.flatMap(row => row.invoiceLineId === null ? [] : [row.invoiceLineId]);
  const matched = new Set(lineIds);
  if (matched.size !== lineIds.length || context.lines.length !== matched.size
    || context.lines.some(line => !matched.has(line.invoiceLineId))) {
    throw new Error("Match each original invoice line to one shipment cost.");
  }
  return inputs;
}

export function paymentInputs(draft: CashDraft) {
  const { replacement, additions } = draft;
  const rows = replacement ? [replacement.capture, ...additions] : additions;
  const parsed = paymentCorrectionPlanSchema.safeParse({
    ...(replacement ? { replacePaymentId: replacement.paymentId } : {}),
    payments: rows.map(({ amount, ...row }) => ({ ...row, totalAmountCents: amountInCents(amount) })),
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const [group, index, field] = issue.path;
    if (group === "payments" && typeof index === "number" && field === "referenceNumber") {
      const target = replacement && index === 0 ? "the replacement payment" : "missing payment " + (replacement ? index : index + 1);
      throw new Error(`Enter a payment reference for ${target}. Use the bank or card reference, up to 100 characters.`);
    }
    throw new Error(issue.code === "custom" ? issue.message : "Check the date, method, amount and reference on each payment.");
  }
  return parsed.data;
}

export function paymentMethodLabel(method: string) {
  if (method === "ach") return "ACH";
  return friendlyName(method);
}

export function friendlyName(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1).replace(/_/g, " ");
}
