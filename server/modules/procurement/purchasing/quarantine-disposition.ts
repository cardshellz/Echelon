import { RECEIVABLE_PO_STATUSES } from "@shared/procurement/purchase-order-status";
import { incrementalLossCents, planQuarantineClosure, quarantineClosure, type QuarantineClosure } from "../domain/purchase-quarantine";
import type { ReceivingIntegrityTransaction } from "../infrastructure/receiving-close-integrity.repository";
import { readPriorPurchaseLoss } from "../application/receiving-custody-public";
import { lockClosureOrder, writeQuarantineClosure } from "../infrastructure/purchase-quarantine.repository";
import { readPurchaseAssignments } from "../infrastructure/purchase-receipt-assignments.repository";
import { PurchasingError } from "./purchasing.types";

function conflict(): never {
  throw new PurchasingError("These pieces are no longer open on the original order and shipment. Review the source before resolving the hold.",
    409, { code: "QUARANTINE_PURCHASE_CONFLICT" });
}

/** Receiving holds the cost graph, custody fence and observation lock. Only
 * Purchasing retires undelivered pieces. No stock, invoice or payment posts. */
export async function settleQuarantineDisposition(tx: ReceivingIntegrityTransaction, raw: QuarantineClosure) {
  const input = quarantineClosure.parse(raw);
  const current = await lockClosureOrder(tx, input.purchaseOrderLineId);
  if (!current || current.order.currency !== "USD" ||
      !RECEIVABLE_PO_STATUSES.includes(current.order.status) ||
      ["cancelled", "received", "short_closed"].includes(current.order.physicalStatus ?? "")) return conflict();
  const purchaseOrderId = current.order.id;
  const assignments = await readPurchaseAssignments(tx, purchaseOrderId, true);
  const plan = planQuarantineClosure(input, current.lines, assignments);
  if (!plan) return conflict();
  const lossCents = input.kind === "scrap_loss"
    ? incrementalLossCents(await readPriorPurchaseLoss(tx, purchaseOrderId, input.purchaseOrderLineId), plan.unitCostMills, input.pieces)
    : null;
  await writeQuarantineClosure(tx, input, current.order, plan, lossCents);
  return { purchaseOrderId, closedPieces: input.pieces, unitCostMills: plan.unitCostMills, lossCents, currency: "USD" as const };
}
