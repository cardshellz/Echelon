import { readIntegerMills } from "@shared/money-read";
import { ValidationError } from "@shared/errors";
import type { ReceiptReversalAction, ReceiptReversalOrderInput } from "@shared/procurement/receipt-reversal-command";
import { ReceiptReversalError } from "../domain/receipt-reversal-error";
export { ReceiptReversalError } from "../domain/receipt-reversal-error";
import { assertReceiptCorrectionReplay, checkReceiptCorrection, receiptCorrectionAuthority, receiptCorrectionSnapshot } from "./receipt-correction-review";
import { flagInvoicesForReceiptChange } from "./ap-receipt-rematch";
import { purchaseReceiptCapacity } from "../domain/receipt-admission";
import { readPurchaseAssignments } from "../infrastructure/purchase-receipt-assignments.repository";
/**
 * Receipt Reversal service (Spec D, 2026-08-07).
 *
 * Posted (closed) receipts are immutable. Corrections happen via a reversal:
 * a compensating transaction linked to the original receiving order/line.
 * The original posted counts stay immutable. A reversal increments the
 * reversed quantity and lets Putaway reconcile an outstanding dock task.
 *
 * One reversal = ONE DB transaction (Rule #7) that:
 *   1. Inserts uniquely identified reversal evidence. The HTTP command owner
 *      saves its exact response in this transaction; old groups need review.
 *   2. Decrements the lot(s) created by that receiving line at the ORIGINAL
 *      lot cost (integer mills). Additional review never allows the
 *      removal of reserved or missing stock.
 *   3. Decrements purchase_order_lines.received_qty by qty × units_per_variant
 *      from the frozen receipt or exact original PO posting, and re-evaluates the
 *      PO line status + PO header status (received → partially_received when
 *      warranted).
 *   4. Flags live AP invoice lines for quantity review. Existing exceptions
 *      and financial facts remain intact.
 *   5. Writes inventory_transactions audit rows (transaction_type
 *      'receipt_reversal') referencing the original receipt + reversal id.
 *
 * Money discipline (Rule #3): integer mills only; no floats anywhere.
 */

import { sql } from "drizzle-orm";
import { reconcileCorrectedDockTask } from "./putaway.service";
import { readReceiptReturnCapabilities } from "../infrastructure/receipt-reversal-return.repository";
import { readReversalKeyEvidence } from "../infrastructure/receipt-reversal.repository";
import { RECEIPT_REVERSAL_MAX_QUANTITY, RECEIPT_REVERSAL_MAX_REASON_LENGTH, receiptReversalLineResultSchema } from "@shared/procurement/receipt-reversal-command";
import { lockInventoryCostGraph } from "../../inventory/cost-evidence.repository.api";
import { readPostedReceiptUnitEvidence, resolveReceivingUnitSnapshot, ReceivingUnitSnapshotError } from "./receiving-unit-snapshot";

const MAX_RECEIPT_BASE_QUANTITY = RECEIPT_REVERSAL_MAX_QUANTITY;

// ── Minimal dependency interfaces (same style as receiving.service.ts) ──────

export type ReceiptReversalTransaction = { execute: (query: any) => Promise<{ rows: any[] }> };

type DrizzleDb = {
  execute: (query: any) => Promise<{ rows: any[] }>;
  transaction: <T>(fn: (tx: any) => Promise<T>) => Promise<T>;
};

/**
 * The inventory module's public reversal API (writer-ratchet P2.1:
 * procurement NEVER writes inventory.inventory_lots / inventory_levels /
 * inventory_transactions directly — it calls this).
 */
export interface ReversalInventoryCore {
  reverseReceiptInventory(params: {
    receivingLineId: number;
    receivingOrderId: number;
    productVariantId: number;
    warehouseLocationId: number | null;
    qty: number;
    reversalId: number;
    reason: string;
    userId?: string | null;
    allowNegative?: boolean;
  }, tx?: any): Promise<{ lotUnitCostMills: number | null }>;
}

export type ReversalLineResult = {
  reversalId: number;
  receivingOrderId: number;
  receivingLineId: number;
  qty: number;
  baseUnitsReversed: number;
  lotUnitCostMills: number | null;
  apReconciliationReopened: boolean;
  idempotentReplay: boolean;
};

export type ReversalResult = {
  receivingOrderId: number;
  reversals: ReversalLineResult[];
  poStatusUpdate: {
    purchaseOrderId: number;
    legacyStatus: string;
    physicalStatus: string;
  } | null;
};

// ── Pure helpers (exported for unit tests) ──────────────────────────────────

/**
 * Re-evaluate a PO line's receipt status after a decrement. Mirrors the
 * forward direction in purchase-order-receipt-reconciliation.service.ts:
 * remaining <= 0 → 'received'; some received → 'partially_received';
 * nothing received → back to 'open' (poLineStatusEnum has no 'expected').
 */
export function reevaluatePoLineStatusAfterReversal(params: {
  orderQty: number;
  receivedQty: number;
  cancelledQty: number;
  currentStatus: string;
  openObligationPieces?: number;
}): string {
  const { orderQty, receivedQty, cancelledQty, currentStatus } = params;
  if (currentStatus === "cancelled" || currentStatus === "closed") return currentStatus;
  const remaining = params.openObligationPieces ?? (orderQty - receivedQty - cancelledQty);
  if (remaining <= 0 && receivedQty > 0) return "received";
  if (receivedQty > 0) return "partially_received";
  return "open";
}

/**
 * Re-evaluate the PO header status after one or more line reversals.
 * Mirror-image of updatePurchaseOrderReceiptStatus in the reconciliation
 * service, deliberately conservative:
 *   - all lines received → received/received (same as forward path);
 *   - some received → partially_received/receiving (the spec's core case:
 *     'received' → 'partially_received' when warranted);
 *   - none received → partially_received/receiving when the PO is currently
 *     in a received-ish state. We never guess the pre-receiving track
 *     (draft/placed/sent/acknowledged is unknowable from here), and never touch
 *     closed/cancelled POs.
 */
export function reevaluatePoStatusAfterReversal(params: {
  poStatus: string;
  physicalStatus: string | null;
  lines: Array<{ status: string; lineType?: string }>;
}): { legacyStatus: string; physicalStatus: string } | null {
  const { poStatus, physicalStatus, lines } = params;
  if (["closed", "cancelled"].includes(poStatus)) return null;

  const activeLines = lines.filter(
    (line) => line.status !== "cancelled" && (line.lineType ?? "product") === "product",
  );
  if (activeLines.length === 0) return null;

  const allReceived = activeLines.every((line) => line.status === "received");

  if (allReceived) {
    if (poStatus !== "received" || physicalStatus !== "received") {
      return { legacyStatus: "received", physicalStatus: "received" };
    }
    return null;
  }

  // Some or none received: the PO is not fully received anymore.
  if (poStatus !== "partially_received" || !["receiving"].includes(physicalStatus ?? "")) {
    // Only downgrade from a received-ish state; a PO that was never marked
    // received/partially_received keeps its current track.
    if (["received", "partially_received"].includes(poStatus) || physicalStatus === "received") {
      return { legacyStatus: "partially_received", physicalStatus: "receiving" };
    }
  }
  return null;
}

export const __testing__ = {
  reevaluatePoLineStatusAfterReversal,
  reevaluatePoStatusAfterReversal,
};

// ── Service ─────────────────────────────────────────────────────────────────

export interface ReverseOrderParams extends ReceiptReversalOrderInput {
  receivingOrderId: number; idempotencyKey: string; userId?: string | null;
}
export interface ReverseLineParams extends Omit<ReverseOrderParams, "receivingOrderId"> { receivingLineId: number; qty: number; }

function validateReversalParams(params: Omit<ReverseOrderParams, "receivingOrderId">, targetId: number, action: "line" | "order", qty?: unknown): void {
  const line = action === "line";
  if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId > MAX_RECEIPT_BASE_QUANTITY) throw new ReceiptReversalError("Receiving identity must be a positive database integer", 400, { code: line ? "INVALID_RECEIVING_LINE_ID" : "INVALID_RECEIVING_ORDER_ID" });
  if (line && (typeof qty !== "number" || !Number.isSafeInteger(qty) || qty <= 0 || qty > MAX_RECEIPT_BASE_QUANTITY)) throw new ReceiptReversalError("qty must be a positive database integer", 400, { code: "INVALID_REVERSAL_QTY" });
  if (typeof params.reason !== "string" || !params.reason.trim() || params.reason.trim().length > RECEIPT_REVERSAL_MAX_REASON_LENGTH) throw new ReceiptReversalError(`reason is required (max ${RECEIPT_REVERSAL_MAX_REASON_LENGTH} characters)`, 400, { code: "REVERSAL_REASON_REQUIRED" });
  if (typeof params.idempotencyKey !== "string" || !params.idempotencyKey.trim() || params.idempotencyKey.length > 100) throw new ReceiptReversalError("idempotencyKey is required (max 100 chars)", 400, { code: "INVALID_IDEMPOTENCY_KEY" });
  if (params.allowNegative !== undefined && typeof params.allowNegative !== "boolean") throw new ReceiptReversalError("allowNegative must be boolean", 400, { code: "INVALID_REVERSAL_OVERRIDE" });
}

function rejectNegativeOverride(input: ReceiptReversalOrderInput): void {
  if (input.allowNegative) throw new ValidationError("Negative stock cannot be used for a receipt correction.");
}

export function reversalEvidenceReviewRequired(): ReceiptReversalError {
  return new ReceiptReversalError("This reversal key has historical posting evidence without a matching saved command response. Review reversal history before starting another correction.", 409, { code: "RECEIPT_REVERSAL_EVIDENCE_REVIEW_REQUIRED" });
}

export class ReceiptReversalService {
  constructor(
    private db: DrizzleDb,
    private inventoryCore: ReversalInventoryCore | null = null,
    private clock: () => Date = () => new Date(),
  ) {}

  async reviewCorrection(action: ReceiptReversalAction, targetId: number, actorId: string) {
    return this.db.transaction(async tx => {
      await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
      const authority = await receiptCorrectionAuthority(tx, actorId, false);
      return (await receiptCorrectionSnapshot(tx, action, targetId, authority, false)).review;
    });
  }

  /**
   * Reverse a single receiving line (partial qty allowed).
   *
   * @param params.qty Quantity in the line's VARIANT units (same unit as
   *   receiving_lines.received_qty). Must be a positive safe integer and
   *   <= received_qty - reversed_qty.
   * @param params.idempotencyKey Required. Unique across all reversals; a
   *   retry must match the original operator, scope, target and intent.
   * @param params.allowNegative Legacy field. A negative override is rejected.
   */
  async reverseReceivingLine(params: ReverseLineParams): Promise<ReversalLineResult> {
    validateReversalParams(params, params.receivingLineId, "line", params.qty);
    return this.db.transaction((tx) => this.reverseReceivingLineInTransaction(tx, params));
  }

  async reverseReceivingLineInTransaction(tx: ReceiptReversalTransaction, params: ReverseLineParams): Promise<ReversalLineResult> {
    validateReversalParams(params, params.receivingLineId, "line", params.qty);
    await lockInventoryCostGraph(tx);
    const authority = await receiptCorrectionAuthority(tx, params.userId, true);
    const existing = await readReversalKeyEvidence(tx, params.idempotencyKey);
    if (existing.length > 0) {
      const row = existing[0];
      // Replay only complete immutable evidence with exactly the same intent.
      if (existing.length !== 1 || row.idempotency_key !== params.idempotencyKey || row.reversal_scope !== "line"
        || Number(row.receiving_line_id) !== params.receivingLineId || Number(row.qty) !== params.qty
        || row.reason !== params.reason.trim() || row.created_by !== (params.userId ?? null)
        || row.allow_negative === null || Number(row.allow_negative) !== (params.allowNegative === true ? 1 : 0) || row.order_reversal_id !== null) throw reversalEvidenceReviewRequired();
      const parsed = receiptReversalLineResultSchema.safeParse({
        reversalId: Number(row.id), receivingOrderId: Number(row.receiving_order_id), receivingLineId: Number(row.receiving_line_id),
        qty: Number(row.qty), baseUnitsReversed: Number(row.base_units_reversed), lotUnitCostMills: row.lot_unit_cost_mills === null ? null : readIntegerMills(row.lot_unit_cost_mills, "lot unit cost", true),
        apReconciliationReopened: Number(row.ap_reconciliation_reopened) === 1, idempotentReplay: true,
      });
      if (!parsed.success || row.ap_reconciliation_reopened === null || ![0, 1].includes(Number(row.ap_reconciliation_reopened))) throw reversalEvidenceReviewRequired();
      await assertReceiptCorrectionReplay(tx, parsed.data, params, authority);
      return parsed.data;
    }
    rejectNegativeOverride(params);
    const receivingOrderId = await this.lockLineSource(tx, params.receivingLineId);
    const recordReview = await checkReceiptCorrection(tx, "line", params.receivingLineId, params, authority);
    const result = await this.applyLineReversal(tx, {
      ...params, receivingOrderId, reason: params.reason.trim(), allowNegative: false,
      userId: params.userId ?? null, reversalScope: "line", orderReversalId: null,
    });
    if (result.purchaseOrderId) await this.reevaluatePo(tx, result.purchaseOrderId, params.userId ?? null, params.reason.trim());
    const { purchaseOrderId: _poId, ...lineResult } = result;
    await recordReview([lineResult], this.clock());
    return lineResult;
  }

  /**
   * Reverse an entire closed receiving order — every line with remaining
   * reversible qty, each for its full remaining amount. One transaction;
   * one order_reversal_id group linking the per-line reversal rows.
   */
  async reverseReceivingOrder(params: ReverseOrderParams): Promise<ReversalResult> {
    validateReversalParams(params, params.receivingOrderId, "order");
    return this.db.transaction((tx) => this.reverseReceivingOrderInTransaction(tx, params));
  }

  async reverseReceivingOrderInTransaction(tx: ReceiptReversalTransaction, params: ReverseOrderParams): Promise<ReversalResult> {
    validateReversalParams(params, params.receivingOrderId, "order");
    await lockInventoryCostGraph(tx);
    const authority = await receiptCorrectionAuthority(tx, params.userId, true);
    // Old groups cannot prove their original PO response or complete membership.
    if ((await readReversalKeyEvidence(tx, params.idempotencyKey)).length > 0) throw reversalEvidenceReviewRequired();
    rejectNegativeOverride(params);
    const { receivingOrderId, idempotencyKey, userId } = params;
    const normalizedReason = params.reason.trim();
    const allowNegative = false;
    // Lock the order; must be closed.
    const orderRows = await tx.execute(sql`
      SELECT id, status, purchase_order_id
      FROM procurement.receiving_orders
      WHERE id = ${receivingOrderId}
      FOR UPDATE
    `);
    const order = orderRows.rows?.[0];
    if (!order) throw new ReceiptReversalError("Receiving order not found", 404);
    if (order.status !== "closed") {
      throw new ReceiptReversalError("Only closed receiving orders can be reversed", 409, {
        code: "RECEIPT_NOT_CLOSED",
        receivingOrderId,
        status: order.status,
      });
    }

    await this.lockReceiptPurchaseSources(tx, receivingOrderId);
    const lineRows = await tx.execute(sql`
      SELECT id, received_qty, reversed_qty
      FROM procurement.receiving_lines
      WHERE receiving_order_id = ${receivingOrderId}
      ORDER BY id
      FOR UPDATE
    `);
    const reversible = lineRows.rows.filter(
      (row: any) => (Number(row.received_qty) || 0) - (Number(row.reversed_qty) || 0) > 0,
    );
    if (reversible.length === 0) {
      throw new ReceiptReversalError("No lines have remaining reversible quantity", 409, {
        code: "NOTHING_TO_REVERSE",
        receivingOrderId,
      });
    }

    const capability = (await readReceiptReturnCapabilities(tx, receivingOrderId)).order;
    if (!capability.allowed) throw new ReceiptReversalError(capability.reason, 409, { code: capability.code, receivingOrderId });
    const recordReview = await checkReceiptCorrection(tx, "order", receivingOrderId, params, authority);

    const reversals: ReversalLineResult[] = [];
    let orderReversalGroupId: number | null = null;
    const touchedPoIds = new Set<number>();

    for (const row of reversible) {
      const lineId = Number(row.id);
      const remaining = (Number(row.received_qty) || 0) - (Number(row.reversed_qty) || 0);
      if (`${idempotencyKey}:line:${lineId}`.length > 100) throw new ReceiptReversalError("Reversal audit key is too long", 400, { code: "INVALID_IDEMPOTENCY_KEY" });
      const result = await this.applyLineReversal(tx, {
        receivingOrderId, receivingLineId: lineId,
        qty: remaining,
        reason: normalizedReason,
        idempotencyKey: `${idempotencyKey}:line:${lineId}`,
        allowNegative,
        userId: userId ?? null,
        reversalScope: "order",
        orderReversalId: orderReversalGroupId,
      });
      // The first line's reversal id becomes the group id for the rest.
      if (orderReversalGroupId === null) {
        orderReversalGroupId = result.reversalId;
        await tx.execute(sql`
          UPDATE procurement.receipt_reversals
          SET order_reversal_id = ${orderReversalGroupId}
          WHERE id = ${orderReversalGroupId}
        `);
      }
      if (result.purchaseOrderId) touchedPoIds.add(result.purchaseOrderId);
      const { purchaseOrderId: _poId, ...lineResult } = result;
      reversals.push(lineResult);
    }

    // Re-evaluate PO status for each touched PO (usually one).
    let poStatusUpdate: ReversalResult["poStatusUpdate"] = null;
    for (const poId of Array.from(touchedPoIds).sort((a, b) => a - b)) {
      const update = await this.reevaluatePo(tx, poId, userId ?? null, normalizedReason);
      if (update) poStatusUpdate = update;
    }

    await recordReview(reversals, this.clock());
    return { receivingOrderId, reversals, poStatusUpdate };
  }

  /** Reversal history for one receiving order (newest first). */
  async getReversalsForOrder(receivingOrderId: number) {
    const result = await this.db.execute(sql`
      SELECT id, receiving_order_id, receiving_line_id, qty, reason, reversal_scope,
             order_reversal_id, base_units_reversed, lot_unit_cost_mills,
             allow_negative, ap_reconciliation_reopened, idempotency_key,
             created_by, created_at
      FROM procurement.receipt_reversals
      WHERE receiving_order_id = ${receivingOrderId}
      ORDER BY created_at DESC, id DESC
    `);
    return result.rows.map((row: any) => ({
      id: Number(row.id),
      receivingOrderId: Number(row.receiving_order_id),
      receivingLineId: Number(row.receiving_line_id),
      qty: Number(row.qty),
      reason: row.reason,
      reversalScope: row.reversal_scope,
      orderReversalId: row.order_reversal_id === null ? null : Number(row.order_reversal_id),
      baseUnitsReversed: row.base_units_reversed === null ? null : Number(row.base_units_reversed),
      lotUnitCostMills: row.lot_unit_cost_mills === null ? null : readIntegerMills(row.lot_unit_cost_mills, "lot unit cost", true),
      allowNegative: Number(row.allow_negative) === 1,
      apReconciliationReopened: Number(row.ap_reconciliation_reopened) === 1,
      idempotencyKey: row.idempotency_key,
      createdBy: row.created_by,
      createdAt: row.created_at,
    }));
  }

  async getReturnReversalCapabilities(receivingOrderId: number) {
    return readReceiptReturnCapabilities(this.db, receivingOrderId);
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  /** Receipt mutations already lock their header first. Acquire all selected
   * purchase headers, then PO lines, before receipt-line and inventory locks;
   * shipment capacity commands use this same PO header -> line order. */
  private async lockReceiptPurchaseSources(tx: any, receivingOrderId: number, receivingLineId?: number): Promise<void> {
    const lineFilter = receivingLineId === undefined ? sql`TRUE` : sql`rl.id = ${receivingLineId}`;
    await tx.execute(sql`
      SELECT po.id FROM procurement.purchase_orders po
      WHERE po.id IN (
        SELECT pol.purchase_order_id FROM procurement.receiving_lines rl
        JOIN procurement.purchase_order_lines pol ON pol.id = rl.purchase_order_line_id
        WHERE rl.receiving_order_id = ${receivingOrderId} AND ${lineFilter}
      )
      ORDER BY po.id FOR UPDATE
    `);
    await tx.execute(sql`
      SELECT pol.id FROM procurement.purchase_order_lines pol
      WHERE pol.id IN (
        SELECT rl.purchase_order_line_id FROM procurement.receiving_lines rl
        WHERE rl.receiving_order_id = ${receivingOrderId} AND ${lineFilter}
      )
      ORDER BY pol.id FOR UPDATE
    `);
  }

  private async lockLineSource(tx: ReceiptReversalTransaction, receivingLineId: number): Promise<number> {
    // Identify without a lock, then take the parent before any child/source lock.
    const identity = await tx.execute(sql`
      SELECT receiving_order_id FROM procurement.receiving_lines WHERE id = ${receivingLineId}
    `);
    const receivingOrderId = Number(identity.rows?.[0]?.receiving_order_id);
    if (!Number.isSafeInteger(receivingOrderId) || receivingOrderId <= 0) throw new ReceiptReversalError("Receiving line not found", 404);
    const parentRows = await tx.execute(sql`
      SELECT id, status FROM procurement.receiving_orders WHERE id = ${receivingOrderId} FOR UPDATE
    `);
    if (parentRows.rows?.[0]?.status !== "closed") throw new ReceiptReversalError("Only closed receiving orders can be reversed", 409, {
      code: "RECEIPT_NOT_CLOSED", receivingOrderId,
    });
    await this.lockReceiptPurchaseSources(tx, receivingOrderId, receivingLineId);
    return receivingOrderId;
  }

  /**
   * Apply one line reversal inside an existing transaction. Returns the
   * reversal row plus the touched PO id (for header re-evaluation by the
   * caller).
   */

  private async applyLineReversal(
    tx: any,
    params: {
      receivingOrderId: number;
      receivingLineId: number;
      qty: number;
      reason: string;
      idempotencyKey: string;
      allowNegative: boolean;
      userId: string | null;
      reversalScope: "line" | "order";
      orderReversalId: number | null;
    },
  ): Promise<ReversalLineResult & { purchaseOrderId: number | null }> {
    const { receivingOrderId, receivingLineId, qty, reason, idempotencyKey, allowNegative, userId } = params;

    // 1. Lock and re-read the line after the parent and purchase source locks.
    const lineRows = await tx.execute(sql`
      SELECT rl.id, rl.receiving_order_id, rl.received_qty, rl.reversed_qty,
             rl.product_variant_id, rl.purchase_order_line_id, rl.putaway_location_id,
             rl.units_per_variant_snapshot, rl.putaway_complete,
             ro.status AS order_status, ro.purchase_order_id AS order_po_id,
             ro.receipt_number
      FROM procurement.receiving_lines rl
      JOIN procurement.receiving_orders ro ON ro.id = rl.receiving_order_id
      WHERE rl.id = ${receivingLineId} AND rl.receiving_order_id = ${receivingOrderId}
      FOR UPDATE OF rl
    `);
    const line = lineRows.rows?.[0];
    if (!line) throw new ReceiptReversalError("Receiving line not found", 404);
    if (line.order_status !== "closed") {
      throw new ReceiptReversalError("Only lines on closed receiving orders can be reversed", 409, {
        code: "RECEIPT_NOT_CLOSED",
        receivingLineId,
        status: line.order_status,
      });
    }

    const capability = (await readReceiptReturnCapabilities(tx, receivingOrderId)).lines.get(receivingLineId);
    if (!capability) throw new Error("Receipt line disappeared while checking supplier return history");
    if (!capability.allowed) throw new ReceiptReversalError(capability.reason, 409, { code: capability.code, receivingOrderId, receivingLineId });

    const receivedQty = Number(line.received_qty) || 0;
    const reversedQty = Number(line.reversed_qty) || 0;
    const remainingReversible = receivedQty - reversedQty;
    if (qty > remainingReversible) {
      throw new ReceiptReversalError(
        `Cannot reverse ${qty}; only ${remainingReversible} remaining (received ${receivedQty}, already reversed ${reversedQty})`,
        409,
        {
          code: "REVERSAL_QTY_EXCEEDS_REMAINING",
          receivingLineId,
          qty,
          receivedQty,
          reversedQty,
          remainingReversible,
        },
      );
    }

    const productVariantId = Number(line.product_variant_id);
    if (!Number.isSafeInteger(productVariantId) || productVariantId <= 0) {
      throw new ReceiptReversalError("Receiving line has no product variant; cannot reverse inventory", 409, {
        code: "REVERSAL_MISSING_VARIANT",
        receivingLineId,
      });
    }

    // 2. Unit evidence and PO capacity must be valid before any compensation.
    const poLineId = Number(line.purchase_order_line_id);
    const linkedPo = Number.isSafeInteger(poLineId) && poLineId > 0;
    const poLineRows = linkedPo ? await tx.execute(sql`
      SELECT id, purchase_order_id, order_qty, received_qty, damaged_qty, cancelled_qty, status
      FROM procurement.purchase_order_lines WHERE id = ${poLineId} FOR UPDATE
    `) : { rows: [] };
    const poLine = poLineRows.rows?.[0];
    if (linkedPo && !poLine) throw new ReceiptReversalError("The receipt's purchase source is missing. Review its posting before reversing.", 409, {
      code: "RECEIVING_UNIT_SNAPSHOT_REVIEW_REQUIRED", receivingLineId,
    });
    if (poLine && line.order_po_id != null && Number(line.order_po_id) !== Number(poLine.purchase_order_id)) {
      throw new ReceivingUnitSnapshotError(receivingLineId, "receipt and PO line ownership disagree");
    }
    const postedReceipts = await readPostedReceiptUnitEvidence(tx, receivingLineId);
    if (linkedPo && postedReceipts.length !== 1) throw new ReceivingUnitSnapshotError(receivingLineId, "the linked PO receipt has no unique original posting");
    const unitsPerVariant = resolveReceivingUnitSnapshot({
      receivingLineId, receivingOrderId: Number(line.receiving_order_id),
      purchaseOrderLineId: linkedPo ? poLineId : null,
      purchaseOrderId: poLine ? Number(poLine.purchase_order_id) : null,
      receivedQty,
      unitsPerVariantSnapshot: line.units_per_variant_snapshot,
      receiptStatus: String(line.order_status),
      postedReceipts,
    });
    const reversalEvidence = await tx.execute(sql`
      SELECT COALESCE(SUM(qty), 0) AS "reversedQty",
             COALESCE(SUM(base_units_reversed), 0) AS "reversedBaseQty",
             COUNT(*) FILTER (WHERE base_units_reversed IS NULL OR base_units_reversed <= 0 OR qty <= 0) AS "invalidRows"
      FROM procurement.receipt_reversals WHERE receiving_line_id = ${receivingLineId}
    `);
    const prior = reversalEvidence.rows?.[0];
    if (!prior || Number(prior.invalidRows) !== 0 || Number(prior.reversedQty) !== reversedQty ||
        Number(prior.reversedBaseQty) !== reversedQty * unitsPerVariant) {
      throw new ReceivingUnitSnapshotError(receivingLineId, "prior reversal snapshots disagree with the recorded reversed quantity");
    }
    const baseUnits = qty * unitsPerVariant;
    if (!Number.isSafeInteger(baseUnits) || baseUnits > MAX_RECEIPT_BASE_QUANTITY) throw new ReceiptReversalError("Reversal quantity overflows the supported integer range", 400, {
      code: "REVERSAL_QTY_OVERFLOW", receivingLineId, qty, unitsPerVariant,
    });
    if (poLine && (!Number.isSafeInteger(Number(poLine.received_qty)) || Number(poLine.received_qty) < baseUnits)) {
      throw new ReceivingUnitSnapshotError(receivingLineId, "the PO received counter is below this reversal's recorded base quantity");
    }

    // 3. Increment reversed_qty on the line. The CHECK constraint
    //    (reversed_qty <= received_qty) is the DB-level backstop.
    await tx.execute(sql`
      UPDATE procurement.receiving_lines
      SET reversed_qty = reversed_qty + ${qty},
          updated_at = NOW()
      WHERE id = ${receivingLineId}
    `);

    // An unexpected unique violation aborts the entire transaction. Never read
    // a winner through another connection after PostgreSQL aborts this one.
    const inserted = await tx.execute(sql`
      INSERT INTO procurement.receipt_reversals
        (receiving_order_id, receiving_line_id, qty, reason, reversal_scope,
         order_reversal_id, base_units_reversed, lot_unit_cost_mills,
         allow_negative, ap_reconciliation_reopened, idempotency_key, created_by)
      VALUES (${Number(line.receiving_order_id)}, ${receivingLineId}, ${qty}, ${reason},
        ${params.reversalScope}, ${params.orderReversalId}, ${baseUnits},
        ${null}, ${allowNegative ? 1 : 0}, ${0}, ${idempotencyKey}, ${userId}) RETURNING id, created_at
    `);
    const reversalId = Number(inserted.rows?.[0]?.id);
    if (!Number.isSafeInteger(reversalId) || reversalId <= 0) throw new ReceiptReversalError("Reversal audit identity is missing", 500, { code: "REVERSAL_RESULT_INVALID" });

    // 5. Inventory: decrement lot(s) at the ORIGINAL cost + location level +
    //    ledger row — via the inventory module's public API (writer-ratchet:
    //    procurement never writes inventory.* tables directly). Throws
    //    InsufficientOnHandForReversalError if stock has become unavailable.
    //    The whole transaction rolls back on failure.
    if (!this.inventoryCore) {
      throw new ReceiptReversalError("Inventory reversal service is unavailable", 500, {
        code: "REVERSAL_INVENTORY_UNAVAILABLE",
        receivingLineId,
      });
    }
    const locationId = Number(line.putaway_location_id);
    let inventoryResult: { lotUnitCostMills: number | null };
    try {
      inventoryResult = await this.inventoryCore.reverseReceiptInventory({
        receivingLineId,
        receivingOrderId: Number(line.receiving_order_id),
        productVariantId,
        warehouseLocationId: Number.isSafeInteger(locationId) && locationId > 0 ? locationId : null,
        qty,
        reversalId,
        reason: `Reversal #${reversalId} of receipt ${line.receipt_number ?? line.receiving_order_id}: ${reason}`,
        userId,
        allowNegative,
      }, tx);
    } catch (error: any) {
      if (error instanceof Error && "code" in error && error.code === "LOCATION_FROZEN") {
        throw new ReceiptReversalError(error.message, 409, { code: "LOCATION_FROZEN", receivingLineId });
      }
      if (error?.code === "REVERSAL_INSUFFICIENT_ON_HAND") {
        throw new ReceiptReversalError(error.message, 409, {
          code: "REVERSAL_INSUFFICIENT_ON_HAND",
          receivingLineId,
          qty,
          ...(error.context ?? {}),
        });
      }
      throw error;
    }
    const lotUnitCostMills = inventoryResult.lotUnitCostMills;
    if (line.putaway_complete === 0 && remainingReversible > qty) {
      await reconcileCorrectedDockTask(tx, {
        receivingLineId, reversalId, actor: userId, reversed: qty, recordedAt: inserted.rows[0].created_at,
      });
    }

    // 6. PO line: decrement received_qty by qty × units_per_variant and
    //    re-evaluate the line status.
    let purchaseOrderId: number | null = null;
    let apReopened = false;
    if (poLine) {
      purchaseOrderId = Number(poLine.purchase_order_id);
      const currentReceived = Number(poLine.received_qty) || 0;
      const newReceivedQty = currentReceived - baseUnits;
      const orderQty = Number(poLine.order_qty);
      const cancelledQty = Number(poLine.cancelled_qty ?? 0);
      // A reversal can reopen an assignment even when gross receipts still
      // cover the order. Coverage now includes the compensation inserted above.
      let openObligationPieces: number | undefined;
      if (newReceivedQty > 0 && orderQty <= newReceivedQty + cancelledQty &&
          !["closed", "cancelled"].includes(poLine.status)) {
        const assignments = await readPurchaseAssignments(tx, purchaseOrderId, true);
        const capacity = purchaseReceiptCapacity({ id: poLineId, orderQty, receivedQty: newReceivedQty, cancelledQty }, assignments);
        openObligationPieces = capacity.directPieces + capacity.outstandingAssignments;
      }
      const newStatus = reevaluatePoLineStatusAfterReversal({
        orderQty,
        receivedQty: newReceivedQty,
        cancelledQty,
        openObligationPieces,
        currentStatus: String(poLine.status),
      });
      await tx.execute(sql`
        UPDATE procurement.purchase_order_lines
        SET received_qty = ${newReceivedQty},
            status = ${newStatus},
            fully_received_date = CASE WHEN ${newStatus} = 'received' THEN fully_received_date ELSE NULL END,
            updated_at = NOW()
        WHERE id = ${poLineId}
      `);

      apReopened = await flagInvoicesForReceiptChange(tx, poLineId, newReceivedQty, this.clock());
    }

    // 8. Backfill the reversal row with the lot cost snapshot + AP flag.
    await tx.execute(sql`
      UPDATE procurement.receipt_reversals
      SET lot_unit_cost_mills = ${lotUnitCostMills},
          ap_reconciliation_reopened = ${apReopened ? 1 : 0}
      WHERE id = ${reversalId}
    `);

    return {
      reversalId,
      receivingOrderId: Number(line.receiving_order_id),
      receivingLineId,
      qty,
      baseUnitsReversed: baseUnits,
      lotUnitCostMills,
      apReconciliationReopened: apReopened,
      idempotentReplay: false,
      purchaseOrderId,
    };
  }

  /**
   * Re-evaluate the PO header status after line reversals and write the
   * status-history audit row when a transition is warranted.
   */
  private async reevaluatePo(
    tx: any,
    poId: number,
    userId: string | null,
    reason: string,
  ): Promise<ReversalResult["poStatusUpdate"]> {
    const poRows = await tx.execute(sql`
      SELECT id, status, physical_status
      FROM procurement.purchase_orders
      WHERE id = ${poId}
      FOR UPDATE
    `);
    const po = poRows.rows?.[0];
    if (!po) return null;

    const lineRows = await tx.execute(sql`
      SELECT status, line_type
      FROM procurement.purchase_order_lines
      WHERE purchase_order_id = ${poId}
    `);
    const update = reevaluatePoStatusAfterReversal({
      poStatus: String(po.status),
      physicalStatus: po.physical_status === null ? null : String(po.physical_status),
      lines: lineRows.rows.map((row: any) => ({
        status: String(row.status),
        lineType: row.line_type ?? "product",
      })),
    });
    if (!update) return null;

    await tx.execute(sql`
      UPDATE procurement.purchase_orders
      SET status = ${update.legacyStatus},
          physical_status = ${update.physicalStatus},
          actual_delivery_date = CASE
            WHEN ${update.legacyStatus} = 'received' THEN actual_delivery_date
            ELSE NULL
          END,
          updated_at = NOW()
      WHERE id = ${poId}
    `);
    await tx.execute(sql`
      INSERT INTO procurement.po_status_history
        (purchase_order_id, from_status, to_status, changed_by, notes)
      VALUES (
        ${poId},
        ${String(po.status)},
        ${update.legacyStatus},
        ${userId},
        ${`Receipt reversal re-evaluated PO status: ${reason}`}
      )
    `);
    return { purchaseOrderId: poId, ...update };
  }
}

export function createReceiptReversalService(
  db: DrizzleDb,
  inventoryCore?: ReversalInventoryCore | null,
) {
  return new ReceiptReversalService(db, inventoryCore ?? null);
}
