import { formatLandedCostPerPiece } from "@shared/procurement/po-line-landed-cost";
import type { ProcurementWorkspace, WorkspaceLineCosts } from "@shared/procurement/workspace";
import { formatWorkspaceMoney } from "@/features/purchasing/purchase-workspace-format";

export const progressTone = {
  open: "info", complete: "positive", closed: "positive", review_required: "attention",
  not_applicable: "neutral", cancelled: "neutral",
} as const;

export const quantity = (value: number | null) => value === null ? "Unavailable" : value.toLocaleString("en-US");
export const money = (cents: number | null, currency: string) =>
  cents === null ? "Unavailable" : formatWorkspaceMoney(cents, currency);

export function perPiece(cents: number | null, pieces: number | null, currency: string) {
  if (cents === null || pieces === null) return "—";
  const amount = formatLandedCostPerPiece(cents, pieces, currency);
  return amount?.replace(/(\.\d{4})00$/, "$1") ?? "—";
}

// Use integer arithmetic for the display ratio. Only an exact match may show
// completion, even when the remaining cent or piece is less than half a percent.
function progress(done: bigint, total: number, label: string) {
  const denominator = BigInt(total);
  const rounded = Number((done * BigInt(100) + denominator / BigInt(2)) / denominator);
  if (rounded === 100 && done < denominator) return { percent: 99, text: ">99% " + label };
  return { percent: rounded, text: (rounded === 0 && done > BigInt(0) ? "<1" : rounded) + "% " + label };
}

export function paymentProgress({ billedCents, paidCents, creditedCents, outstandingCents }: ProcurementWorkspace["balances"]) {
  if (!billedCents || paidCents === null || creditedCents === null || outstandingCents === null) return null;
  const covered = BigInt(paidCents) + BigInt(creditedCents);
  if (covered + BigInt(outstandingCents) !== BigInt(billedCents)) return null;
  return progress(covered, billedCents, creditedCents ? "paid or credited" : "paid");
}

// Over-receipts and short closures can offset across lines. Only show an
// ordered-quantity percentage when both the lines and open obligations agree.
export function receiptProgress({ balances, order }: ProcurementWorkspace) {
  const { orderedPieces, receivedPieces, openPieces, cancelledPieces } = balances;
  if (!orderedPieces || receivedPieces === null || openPieces === null || cancelledPieces !== 0
    || receivedPieces + openPieces !== orderedPieces || order.lines.some(line =>
      line.orderedPieces === null || line.receivedPieces === null || line.openPieces === null
      || line.cancelledPieces !== 0 || line.receivedPieces + line.openPieces !== line.orderedPieces)) return null;
  return progress(BigInt(receivedPieces), orderedPieces, "received");
}

export type LineCost = WorkspaceLineCosts["lines"][number];

export function priceDifference(cost: LineCost, currency: string) {
  if (!cost.billing?.priceVariance) return null;
  const difference = cost.billing.differenceCents;
  if (!difference) return "Unit rate differs";
  return money(Math.abs(difference), currency) + (difference > 0 ? " above PO" : " below PO");
}
