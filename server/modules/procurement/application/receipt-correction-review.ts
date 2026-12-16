import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "@shared/utils/canonical-json";
import { receiptCorrectionReviewSchema, receiptReversalIdSchema as id, consumptionReviewSchema,
  type ReceiptReversalAction, type ReceiptReversalOrderInput } from "@shared/procurement/receipt-reversal-command";
import { readCommandAuthorityActor } from "../../identity/command-authority.api";
import { readReceiptCorrectionStock } from "../../inventory/receipt-correction.api";
import { insertAuditEventSql } from "../../../infrastructure/transactional-audit";
import { ReceiptReversalError } from "../domain/receipt-reversal-error";
import { readReceiptReturnCapabilities } from "../infrastructure/receipt-reversal-return.repository";
import type { ReceiptReversalTransaction, ReversalLineResult } from "./receipt-reversal.service";

const quantity = z.number().int().nonnegative();
const lineSchema = z.object({
  id, receiptId: id, variant: id.nullable(), count: quantity, reversed: quantity,
  units: id.nullable(), purchaseLineId: id.nullable(), shipmentLineId: id.nullable(), revision: z.string(),
});
const invoiceSchema = z.object({ id, invoiceId: id, purchaseLineId: id, match: z.string(), revision: z.string() });
const CONSUMED = "purchasing:review_consumed_receipts";
const CORRECT = "purchasing:correct_receipts";

export async function receiptCorrectionAuthority(tx: ReceiptReversalTransaction, actorId: string | null | undefined, lock: boolean) {
  const actor = actorId && await readCommandAuthorityActor(tx, actorId, { lock });
  if (!actor || !actor.active || !actor.permissions.includes(CORRECT) || !actor.permissions.includes("purchasing:approve")) {
    throw new ReceiptReversalError("A current receipt correction grant and purchasing approval are required.", 403,
      { code: "RECEIPT_CORRECTION_DENIED" });
  }
  return { actorId: actor.userId, canReviewConsumption: actor.permissions.includes(CONSUMED) };
}
type Authority = Awaited<ReturnType<typeof receiptCorrectionAuthority>>;

/** HTTP replays are bound by the durable command request hash. The older
 * in-process line API also needs to compare the actual reviewed evidence,
 * since its reversal row alone cannot prove that identity. */
export async function assertReceiptCorrectionReplay(tx: ReceiptReversalTransaction, prior: ReversalLineResult,
  input: ReceiptReversalOrderInput, authority: Authority) {
  const rows = (await tx.execute(sql`
    SELECT context::jsonb->>'version' AS version, context::jsonb->'evidence' AS evidence
    FROM public.audit_events
    WHERE actor=${authority.actorId} AND target=${"receiving-order:" + prior.receivingOrderId}
      AND action='procurement.receiving.receipt_corrected'
      AND changes::jsonb#>>'{after,reversals,0,reversalId}'=${String(prior.reversalId)}`)).rows;
  const sameReview = rows.length === 1 && rows[0].version === input.reviewVersion
    && canonicalJson(rows[0].evidence) === canonicalJson(input.consumptionReview ?? null);
  const unreviewed = !input.reviewVersion && !input.consumptionReview
    && (rows.length === 0 || (rows.length === 1 && rows[0].version === null && rows[0].evidence === null));
  if ((!sameReview && !unreviewed) || (input.consumptionReview && !authority.canReviewConsumption)) {
    throw new ReceiptReversalError("The correction evidence could not be verified against the original command.", 409,
      { code: "RECEIPT_REVERSAL_EVIDENCE_REVIEW_REQUIRED" });
  }
}

/** Reviewed and locked snapshots share the inventory lineage and grants.
 * A completed transfer stays in scope. Neither reservations nor picked stock
 * can substitute for free stock, even with the additional permission. */
export async function receiptCorrectionSnapshot(tx: ReceiptReversalTransaction, action: ReceiptReversalAction,
  targetId: number, authority: Authority, lock: boolean) {
  const selector = action === "line" ? sql`l.id=${targetId}` : sql`r.id=${targetId}`;
  const lines = z.array(lineSchema).parse((await tx.execute(sql`
    SELECT l.id, r.id AS "receiptId", l.product_variant_id AS variant, l.received_qty AS count,
      l.reversed_qty AS reversed, l.units_per_variant_snapshot AS units,
      l.purchase_order_line_id AS "purchaseLineId",l.inbound_shipment_line_id AS "shipmentLineId",l.updated_at::text AS revision
    FROM procurement.receiving_orders r JOIN procurement.receiving_lines l ON l.receiving_order_id=r.id
    WHERE ${selector} AND r.status='closed' AND l.received_qty>l.reversed_qty
    ORDER BY l.id ${lock ? sql`FOR UPDATE OF r,l` : sql``}`)).rows);
  if (lines.length === 0) throw new ReceiptReversalError("No posted quantity remains available for this correction.", 409,
    { code: action === "line" ? "REVERSAL_QTY_EXCEEDS_REMAINING" : "NOTHING_TO_REVERSE" });
  const receivingOrderId = lines[0].receiptId;
  const capabilities = await readReceiptReturnCapabilities(tx, receivingOrderId);
  const capability = action === "line" ? capabilities.lines.get(targetId) : capabilities.order;
  if (!capability) throw new Error("Receipt line unavailable during correction review");
  if (!capability.allowed) throw new ReceiptReversalError(capability.reason, 409, { code: capability.code, receivingOrderId });
  const purchaseLines = [...new Set(lines.flatMap(line => line.purchaseLineId ? [line.purchaseLineId] : []))];
  const invoices = purchaseLines.length ? z.array(invoiceSchema).parse((await tx.execute(sql`
    SELECT il.id, il.vendor_invoice_id AS "invoiceId", il.purchase_order_line_id AS "purchaseLineId",
      il.match_status AS match,il.updated_at::text AS revision
    FROM procurement.vendor_invoice_lines il JOIN procurement.vendor_invoices invoice ON invoice.id=il.vendor_invoice_id
    WHERE il.purchase_order_line_id=ANY(${sql.param(purchaseLines)}::int[]) AND invoice.status NOT IN ('void','voided','cancelled')
    ORDER BY il.id ${lock ? sql`FOR UPDATE OF il` : sql``}`)).rows) : [];
  const stock = await readReceiptCorrectionStock(tx, lines.map(line => line.id), lock);
  const summary = lines.map(line => {
    const lots = stock.filter(lot => lot.lineId === line.id && lot.variantId === line.variant);
    const remainingQty = line.count - line.reversed;
    const availableQty = lots.reduce((n,lot) => n + Math.max(0, lot.onHand - lot.reserved), 0);
    const retained = lots.reduce((n, lot) => n + lot.onHand, 0);
    const used = lots.reduce((n, lot) => n + lot.consumed + lot.picked + lot.packed, 0);
    const consumedQty = Math.max(used, remainingQty - retained);
    return { lineId: line.id, remainingQty, availableQty, consumedQty, unitsPerVariant: line.units,
      linkedInvoiceCount: new Set(invoices.filter(row => row.purchaseLineId === line.purchaseLineId).map(row => row.invoiceId)).size };
  });
  const reviewVersion = createHash("sha256").update(canonicalJson({ policy: 1, action, targetId, authority, lines, stock, invoices })).digest("hex");
  const review = receiptCorrectionReviewSchema.parse({ action, targetId, receivingOrderId, reviewVersion,
    canReviewConsumption: authority.canReviewConsumption, requiresConsumptionReview: summary.some(line => line.consumedQty > 0), lines: summary });
  return { review, stock, lines, invoices };
}

export async function checkReceiptCorrection(tx: ReceiptReversalTransaction, action: ReceiptReversalAction,
  targetId: number, input: ReceiptReversalOrderInput & { qty?: number }, authority: Authority) {
  const before = await receiptCorrectionSnapshot(tx, action, targetId, authority, true);
  const { review } = before;
  if (input.reviewVersion !== undefined && review.reviewVersion !== input.reviewVersion) {
    throw new ReceiptReversalError("Stock, invoice or receipt evidence changed. Review this correction again.", 412,
      { code: "RECEIPT_CORRECTION_STALE" });
  }
  if (review.requiresConsumptionReview) {
    for (const line of review.lines) {
      const requested = action === "line" ? input.qty! : line.remainingQty;
      if (requested > line.availableQty) {
        throw new ReceiptReversalError("The correction exceeds free stock from this receipt. Reconcile the consumed stock first.", 409,
          { code: "REVERSAL_INSUFFICIENT_ON_HAND", receivingLineId: line.lineId, available: line.availableQty });
      }
    }
    if (!authority.canReviewConsumption) throw new ReceiptReversalError("Sold or consumed stock requires an additional review grant.",
      403, { code: "RECEIPT_CONSUMPTION_REVIEW_DENIED" });
    if (!input.reviewVersion || !consumptionReviewSchema.safeParse(input.consumptionReview).success) {
      throw new ReceiptReversalError("Review prior use and record the supporting evidence before correcting this receipt.", 409,
        { code: "RECEIPT_CONSUMPTION_REVIEW_REQUIRED" });
    }
  } else if (input.consumptionReview) {
    throw new ReceiptReversalError("Refresh the receipt before confirming the consumption review.", 409,
      { code: "RECEIPT_CORRECTION_STALE" });
  }
  return async (reversals: ReversalLineResult[], timestamp: Date) => {
    await insertAuditEventSql(tx, { timestamp, actor: authority.actorId, action: "procurement.receiving.receipt_corrected",
      target: "receiving-order:" + review.receivingOrderId,
      changesJson: canonicalJson({ before, after: { reversals } }),
       contextJson: canonicalJson({ authority, version: input.reviewVersion ?? null, checkedVersion: review.reviewVersion,
         evidence: input.consumptionReview ?? null, reason: input.reason }),
    });
  };
}
