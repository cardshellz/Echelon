import { z } from "zod";
import { centsToMills } from "@shared/utils/money";
import { purchaseReceiptCapacity, type ReceiptAssignment } from "./receipt-admission";

const id = z.number().int().positive().max(2_147_483_647);
const money = z.union([z.string().regex(/^(0|[1-9]\d*)$/).transform(Number), z.number()])
  .pipe(z.number().int().safe().nonnegative());
export const quarantineClosure = z.object({
  dispositionId: id, observationId: id, purchaseOrderLineId: id, inboundShipmentLineId: id.nullable(),
  pieces: id, kind: z.enum(["return_credit", "scrap_credit", "scrap_loss"]),
  actorId: z.string().trim().min(1), reason: z.string().trim().min(1), at: z.date(),
}).strict();
export type QuarantineClosure = z.infer<typeof quarantineClosure>;
export const closureLine = z.object({
  id, status: z.string(), orderQty: id, receivedQty: id.or(z.literal(0)), cancelledQty: id.or(z.literal(0)),
  unitCostMills: money.nullable(), unitCostCents: money,
});
export type ClosureLine = z.infer<typeof closureLine>;
type PriorLoss = { closedPieces: number; unitCostMills: number; lossCents: number };

// One cent is 100 mills. Round the cumulative loss, then allocate only the
// increment. The same damaged lot costs the same across any number of splits.
export function incrementalLossCents(prior: readonly PriorLoss[], unitMills: number, pieces: number): number {
  const round = (mills: bigint) => (mills + BigInt(50)) / BigInt(100);
  let previous = BigInt(0);
  let recorded = BigInt(0);
  for (const entry of prior) {
    previous += BigInt(money.parse(entry.unitCostMills)) * BigInt(id.parse(entry.closedPieces));
    recorded += BigInt(money.parse(entry.lossCents));
  }
  if (round(previous) !== recorded) throw new Error("Inconsistent purchase loss history");
  const next = previous + BigInt(money.parse(unitMills)) * BigInt(id.parse(pieces));
  return money.parse((round(next) - recorded).toString());
}

export function planQuarantineClosure(input: QuarantineClosure, lines: ClosureLine[], assignments: ReceiptAssignment[]) {
  const line = lines.find(row => row.id === input.purchaseOrderLineId);
  if (!line || !["open", "partially_received"].includes(line.status)) return null;
  const balance = purchaseReceiptCapacity(line, assignments);
  if (balance.conflictingCredits) return null;
  const source = assignments.find(row => row.id === input.inboundShipmentLineId && row.purchaseOrderLineId === line.id);
  const available = input.inboundShipmentLineId === null ? balance.directPieces
    : source ? source.qtyShipped - source.receivedPieces - (source.releasedPieces ?? 0) : 0;
  const cancelledQty = line.cancelledQty + input.pieces;
  // Quantity credited to one assignment can exceed its commitment. It must
  // never consume an outstanding quantity on a different source.
  const outstanding = balance.directPieces + balance.outstandingAssignments;
  if (input.pieces > available || input.pieces > outstanding || cancelledQty > line.orderQty) return null;
  const complete = input.pieces === outstanding;
  const closeOrder = complete && lines.every(row => row.id === line.id ||
    (["received", "closed", "cancelled"].includes(row.status) && row.receivedQty + row.cancelledQty >= row.orderQty));
  return {
    before: line, cancelledQty, complete, closeOrder,
    unitCostMills: line.unitCostMills ?? centsToMills(line.unitCostCents),
  };
}
