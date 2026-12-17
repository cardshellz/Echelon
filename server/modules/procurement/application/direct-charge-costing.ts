import { z } from "zod";
import { directChargeInvoiceIdSchema as id, directChargeInvoicePreviewInputSchema } from "@shared/procurement/direct-charge-invoice";
import { canonicalJson } from "@shared/utils/canonical-json";
import { insertAuditEventSql } from "../../../infrastructure/transactional-audit";
import { CostEvidenceError, costInteger, lockInventoryCostGraph, type CostEvidenceTransaction } from "../../inventory/cost-evidence.repository.api";
import { refreshReceiptProvisional } from "../../inventory/cost-application-public.api";
import { buildPoLandedCostRevisionInputs } from "../domain/po-landed-cost-allocation";
import { attachDirectChargeInvoice, readOrdersWithDirectInvoice } from "../infrastructure/direct-charge-link.repository";
import { recordCostRevision } from "../infrastructure/cost-source-revision.repository";
import { lockPurchaseOrderForLandedCosts, readPoLandedCostRecords, readPoProductLinesForLandedCosts } from "../infrastructure/po-landed-cost.repository";
import { recordReceiptProvisionalAudit } from "../infrastructure/receipt-invoice-costs.repository";

const actor = z.string().min(1).max(100).refine(raw => raw === raw.trim());
const linkInput = directChargeInvoicePreviewInputSchema.extend({
  vendorInvoiceId: id, vendorId: id, actorId: actor, now: z.date(),
});

function conflict(): never {
  throw new CostEvidenceError("DIRECT_CHARGE_LINK_CHANGED", "Review the purchase order, supplier and charge selection again.");
}

async function holdLine(tx: CostEvidenceTransaction, lineId: number, actorId: string, at: Date) {
  const changes = await refreshReceiptProvisional(tx, lineId, [], false);
  await recordReceiptProvisionalAudit(tx, lineId, changes, false, actorId, at);
}

/** AP owns the reviewed invoice and idempotency key. Costing alone attaches
 * the reviewed charges, preserves their original cash amounts and changes
 * the cost source. Only a new valuation approval may revalue inventory. */
export async function linkPoChargesInTransaction(
  tx: CostEvidenceTransaction, purchaseOrderId: number, chargeIds: readonly number[], vendorInvoiceId: number,
  actorId: string, now: Date, vendorId: number,
): Promise<void> {
  const validated = linkInput.parse({ purchaseOrderId, chargeIds, vendorInvoiceId, actorId, now, vendorId });
  const ids = [...validated.chargeIds].sort((a, b) => a - b);
  await lockInventoryCostGraph(tx);
  const order = await lockPurchaseOrderForLandedCosts(tx, purchaseOrderId);
  if (!order || order.currency !== "USD" || ["draft", "pending_approval", "cancelled"].includes(order.status)) conflict();
  const lines = await readPoProductLinesForLandedCosts(tx, purchaseOrderId);
  if (!lines.length) conflict();
  const original = await readPoLandedCostRecords(tx, purchaseOrderId);
  const byId = new Map(original.map(charge => [charge.id, charge]));
  const selected = ids.map(chargeId => {
    const row = byId.get(chargeId);
    if (!row || row.currency !== "USD" || row.amountCents <= 0 || row.vendorInvoiceId !== null
        || (row.vendorId !== null && row.vendorId !== vendorId)) conflict();
    return row;
  });
  if ((await readOrdersWithDirectInvoice(tx, vendorInvoiceId)).length) conflict();
  const written = await attachDirectChargeInvoice(tx, purchaseOrderId, ids, vendorInvoiceId, vendorId, now);
  if (written.length !== ids.length || written.some((value, index) => value !== ids[index])) conflict();
  const charges = await readPoLandedCostRecords(tx, purchaseOrderId);
  const after = charges.filter(row => row.vendorInvoiceId === vendorInvoiceId);
  if (after.length !== selected.length || after.some((row, i) => row.id !== selected[i].id ||
      row.vendorId !== vendorId || row.amountCents !== selected[i].amountCents ||
      row.allocationMethod !== selected[i].allocationMethod)) conflict();

  const sources = buildPoLandedCostRevisionInputs(purchaseOrderId, lines, charges);
  for (const { lineId, input, sourceEvidence } of sources) {
    await recordCostRevision(tx, input, actorId, now, sourceEvidence);
    await holdLine(tx, lineId, actorId, now);
  }
  await insertAuditEventSql(tx, {
    timestamp: now, actor: actorId, action: "procurement.po_charge.invoice_linked",
    target: "purchase_order:" + purchaseOrderId,
    changesJson: canonicalJson({ before: selected, after }),
    contextJson: canonicalJson({ vendorInvoiceId, vendorId, chargeIds: ids }),
  });
}

/** A dispute removes the authority to treat this charge as final. Only
 * Inventory changes the provisional flags, including on descendant lots. */
export async function holdDirectInvoiceValuation(
  tx: CostEvidenceTransaction, invoiceId: number, actorId: string, at: Date,
) {
  const orders = await readOrdersWithDirectInvoice(tx, costInteger(invoiceId, "invoice ID", 1));
  if (!orders.length) return;
  actor.parse(actorId);
  z.date().parse(at);
  await lockInventoryCostGraph(tx);
  for (const orderId of orders) {
    if (!await lockPurchaseOrderForLandedCosts(tx, orderId)) conflict();
    const lines = await readPoProductLinesForLandedCosts(tx, orderId);
    for (const line of lines) await holdLine(tx, line.id, actorId, at);
  }
}
