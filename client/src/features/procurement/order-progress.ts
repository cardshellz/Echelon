import { formatLandedCostPerPiece } from "@shared/procurement/po-line-landed-cost";
import type { ProcurementWorkspace, WorkspaceLineCosts } from "@shared/procurement/workspace";
import { formatWorkspaceMills, formatWorkspaceMoney } from "@/features/purchasing/purchase-workspace-format";

export const progressTone = {
  open: "info", complete: "positive", closed: "positive", review_required: "attention",
  not_applicable: "neutral", cancelled: "neutral",
} as const;

export const quantity = (value: number | null) => value === null ? "Unavailable" : value.toLocaleString("en-US");
export const money = (cents: number | null, currency: string) =>
  cents === null ? "Unavailable" : formatWorkspaceMoney(cents, currency);

export function perPiece(cents: number | null, pieces: number | null, currency: string) {
  if (cents === null || pieces === null) return "—";
  return formatLandedCostPerPiece(cents, pieces, currency, 5) ?? "—";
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

type ReceiptPrices = {
  poUnitCostMills?: number | null;
  poUnitCostCents?: number | null;
  actualUnitCostMills?: number | null;
  actualUnitCostCents?: number | null;
  varianceCents?: number | null;
};

/** Receipt variance is stored after rounding each rate to cents. For a
 * per-piece comparison subtract the original rates at their recorded scale. */
export function receiptRateDifference(row: ReceiptPrices, currency: string): string {
  const millsPerCent = BigInt(100);
  const asMills = (mills?: number | null, cents?: number | null) => {
    if (mills != null) return BigInt(mills);
    return cents == null ? null : BigInt(cents) * millsPerCent;
  };
  const po = asMills(row.poUnitCostMills, row.poUnitCostCents);
  const actual = asMills(row.actualUnitCostMills, row.actualUnitCostCents);
  if (actual === null || po === null) return formatWorkspaceMoney(row.varianceCents ?? null, currency);
  const delta = Number(actual - po);
  return Number.isSafeInteger(delta) ? formatWorkspaceMills(delta, currency, 5) : "Unavailable";
}

type MatchRecord = {
  id: number;
  poId: number;
  kind: string;
  severity: string;
  detectedBy: string;
  payload?: { sourceVersion?: unknown; sourceFingerprint?: unknown } | null;
};

/** The Exceptions tab has a separate refresh cycle. A newer alert for the
 * same invoice must remain visible until the order is verified again. */
export function waitingMatchIds(view: ProcurementWorkspace | undefined, records: readonly MatchRecord[]): Set<number> {
  const references = new Map(view?.lineCosts?.awaitingExceptions?.map(row => [row.id, row.sourceFingerprint]));
  const waiting = new Set<number>();
  if (!view || !references.size) return waiting;
  for (const record of records) {
    if (record.kind !== "match_mismatch" || record.severity !== "warn" || record.detectedBy !== "system"
      || !Number.isSafeInteger(record.id)
      || String(record.poId) !== view.order.id || record.payload?.sourceVersion !== 1) continue;
    const fingerprint = references.get(String(record.id));
    if (fingerprint && record.payload.sourceFingerprint === fingerprint) waiting.add(record.id);
  }
  return waiting;
}

// Equal totals alone can hide an overbilled line and an unbilled line.
export function fullyInvoiced({ order, balances, lineCosts }: ProcurementWorkspace): boolean {
  if (!lineCosts || !order.totalCents || balances.billedCents !== order.totalCents || !order.lines.length) return false;
  const byId = new Map(lineCosts.lines.map(row => [row.lineId, row.billing]));
  return order.lines.every(line => {
    const bill = byId.get(line.id);
    return line.cancelledPieces === 0 && line.orderedPieces !== null && !!bill
      && bill.billedPieces === line.orderedPieces && !bill.priceVariance;
  });
}

/** A payment hold still applies while goods are en route. Only AP can
 * distinguish that case from missing evidence or a quantity discrepancy. */
export function receiptReview(bill: LineCost["billing"] | undefined) {
  return !!bill?.unmatchedPieces && bill.receiptState !== "waiting" && bill.receiptState !== "matched";
}

export function receivingLabel({ balances, completion, order }: ProcurementWorkspace) {
  const stage = completion?.physical;
  if (!stage) return null;
  if (stage.state !== "open" || (stage.actionId && stage.actionId !== "receive")) return stage.label;
  if (balances.receivedPieces && balances.openPieces) return quantity(balances.openPieces) + " still expected";
  if (balances.openPieces && balances.receivedPieces === 0 && order.status !== "draft") return "Awaiting delivery";
  return stage.label;
}

export function priceDifference(cost: LineCost, currency: string) {
  if (!cost.billing?.priceVariance) return null;
  const difference = cost.billing.differenceCents;
  if (!difference) return "Unit rate differs";
  return money(Math.abs(difference), currency) + (difference > 0 ? " above PO" : " below PO");
}
