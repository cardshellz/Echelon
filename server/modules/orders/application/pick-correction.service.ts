import { sql } from "drizzle-orm";
import {
  answerPickCorrectionSchema, canTakeOverPickCorrection, completeCorrectivePickSchema,
  normalizeScanCode, takeOverPickCorrectionSchema, type PickCorrection,
} from "@shared/pick-corrections";
import { isUnmappedOrderLine } from "@shared/unmapped-order-line";
import {
  correctionHash, PickCorrectionError, readPickCorrection, readPickCorrections,
  recordCorrectionEvent, resolveCorrectivePick, savePickCorrectionAnswer, savePickCorrectionReview,
  saveCorrectivePickIntent, hasNewerPickDeclaration, readConfirmedCorrectionsDueForRetry,
  touchPickCorrectionRetry, reassignPickCorrection, readCorrectionScanCodes, type CorrectionExecutor,
} from "../../wms/pick-corrections-and-holds.api";
import type { PickingUseCases } from "./picking.use-cases";
import { confirmedShipmentHoldRelease } from "../../wms/pick-corrections-and-holds.api";
import { releaseLineHoldInTransaction } from "../../wms/pick-corrections-and-holds.api";
import { releaseWmsOrderHoldIfHeldInWms } from "../../wms/wms-order-mutations.api";
import { logger } from "../../../platform/observability/logger";

/**
 * Recording what already shipped is never blocked by a hold; a hold only
 * blocks a new physical pick (the corrective scan after "No").
 */
type HoldPolicy = "record_despite_hold" | "refuse_held_order";

/**
 * A saved Yes whose inventory record failed waits on the books (a receipt, a
 * count, stock freed elsewhere), which this service cannot observe. Retrying at
 * most this often bounds the work and keeps a stuck card from flooding logs.
 */
export const CONFIRMED_PICK_RETRY_INTERVAL_MS = 30 * 60 * 1000;
// Leave a short lease on a fresh/claimed answer so concurrent workers do not
// start the same inventory operation. A crashed attempt remains recoverable.
const CONFIRMED_PICK_ATTEMPT_LEASE_MS = 30_000;
const RETRY_ACTOR = "system:pick-correction-retry";

export interface CorrectionDatabase extends CorrectionExecutor {
  transaction<T>(work: (tx: CorrectionExecutor) => Promise<T>): Promise<T>;
}
export interface CorrectivePicker {
  (input: { correction: PickCorrection; targetQuantity: number; actor: string; method: "scan" | "manual" | "missed_pick_confirmation" }): Promise<void>;
}

/** Durable answer first; inventory movement is then committed by the existing picker owner.
 * A crash between the two leaves an actionable, replayable correction, never a lost Yes.
 */
export class PickCorrectionService {
  constructor(private readonly db: CorrectionDatabase, private readonly pick: CorrectivePicker,
    private readonly clock: () => Date = () => new Date()) {}

  list(): Promise<PickCorrection[]> { return readPickCorrections(this.db); }

  private async lock(tx: CorrectionExecutor, id: number, holds: HoldPolicy): Promise<PickCorrection> {
    if (!Number.isSafeInteger(id) || id <= 0) throw new PickCorrectionError("INVALID_INPUT", "Invalid correction ID.");
    const initial = await readPickCorrection(tx, id);
    const order = await tx.execute(sql`SELECT warehouse_status,on_hold FROM wms.orders
      WHERE id=${initial.orderId} FOR UPDATE`);
    if (!order.rows[0] || order.rows[0].warehouse_status === "cancelled")
      throw new PickCorrectionError("ORDER_NOT_PICKABLE", "This order is cancelled.");
    if (holds === "refuse_held_order" && Number(order.rows[0].on_hold) === 1)
      throw new PickCorrectionError("ORDER_NOT_PICKABLE", "This order is on hold. Release it before picking.");
    await tx.execute(sql`SELECT id FROM wms.order_items WHERE id=${initial.orderItemId} FOR UPDATE`);
    await tx.execute(sql`SELECT id FROM wms.pick_corrections WHERE id=${id} FOR UPDATE`);
    return readPickCorrection(tx, id);
  }

  async answer(id: number, raw: unknown, actor: string): Promise<PickCorrection> {
    const command = answerPickCorrectionSchema.parse(raw);
    if (!actor.trim()) throw new PickCorrectionError("INVALID_ACTOR", "A signed-in picker is required.");
    const hash = correctionHash({ id, actor, command });
    const correction = await this.db.transaction(async tx => {
      const before = await this.lock(tx, id, "record_despite_hold");
      const replay = await tx.execute(sql`SELECT request_hash,after_state FROM wms.pick_correction_events WHERE command_id=${command.commandId}`);
      if (replay.rows.length) {
        if (replay.rows[0].request_hash !== hash) throw new PickCorrectionError("IDEMPOTENCY_CONFLICT", "This command was already used for a different answer.");
        if (before.state !== "resolved" && (before.declaredQuantity !== replay.rows[0].after_state.declaredQuantity
          || before.answer !== command.answer
          || await hasNewerPickDeclaration(tx, id, command.expectedRevision)))
          throw new PickCorrectionError("CORRECTION_CHANGED", "A newer shipment declaration needs a new answer.");
        return before;
      }
      const retryConfirmed = before.state === "picking_required" && before.answer === "yes" && command.answer === "yes";
      if (before.revision !== command.expectedRevision || (before.state !== "confirmation_required" && !retryConfirmed)
        || (before.assignedPickerId !== null && before.assignedPickerId !== actor)) {
        throw new PickCorrectionError("CORRECTION_CHANGED", "This correction changed or belongs to another picker. Refresh it.");
      }
      if (!retryConfirmed) await savePickCorrectionAnswer(tx, id, command.answer, actor, this.clock());
      const after = await readPickCorrection(tx, id);
      await recordCorrectionEvent(tx, { correctionId: id, commandId: command.commandId, requestHash: hash,
        actor, action: command.answer === "yes" ? "pick_confirmed_by_operator" : "corrective_pick_requested",
        before, after, occurredAt: this.clock() });
      if (command.answer === "yes") await this.retireHoldsOnShippedUnits(tx, after, actor, command.commandId);
      if (command.answer === "no" && after.pickedQuantity >= after.declaredQuantity) {
        await resolveCorrectivePick(tx, id, actor, this.clock());
      }
      return readPickCorrection(tx, id);
    });
    // A saved Yes is the durable work item. The picker can continue as soon
    // as the answer commits, even if inventory is locked or needs review.
    return correction;
  }

  /** Moves an idle "No" (corrective scan not done) to the requesting picker. */
  async takeOver(id: number, raw: unknown, actor: string, options: { supervisor?: boolean } = {}): Promise<PickCorrection> {
    const command = takeOverPickCorrectionSchema.parse(raw);
    if (!actor.trim()) throw new PickCorrectionError("INVALID_ACTOR", "A signed-in picker is required.");
    const hash = correctionHash({ id, actor, command, action: "take_over" });
    return this.db.transaction(async tx => {
      const before = await this.lock(tx, id, "record_despite_hold");
      const replay = await tx.execute(sql`SELECT request_hash FROM wms.pick_correction_events WHERE command_id=${command.commandId}`);
      if (replay.rows.length) {
        if (replay.rows[0].request_hash !== hash) throw new PickCorrectionError("IDEMPOTENCY_CONFLICT", "This command was already used.");
        return before;
      }
      const now = this.clock();
      if (before.revision !== command.expectedRevision || !canTakeOverPickCorrection(before, actor, now, options.supervisor === true)) {
        throw new PickCorrectionError("CORRECTION_CHANGED", "This correction changed or is not idle long enough to take over. Refresh it.");
      }
      await reassignPickCorrection(tx, id, actor, now);
      const after = await readPickCorrection(tx, id);
      await recordCorrectionEvent(tx, { correctionId: id, commandId: command.commandId, requestHash: hash,
        actor, action: "corrective_pick_taken_over", before, after, occurredAt: now });
      return after;
    });
  }

  /**
   * The picker confirmed these units shipped. Holds that only protected those
   * units are retired in the same transaction as the answer, so a held, shipped
   * item stops blocking its own pick record, the queue and shipment posting.
   */
  private async retireHoldsOnShippedUnits(tx: CorrectionExecutor, correction: PickCorrection,
    actor: string, commandId: string): Promise<void> {
    const facts = await tx.execute(sql`SELECT o.warehouse_status, o.on_hold AS order_on_hold,
        oi.on_hold AS line_on_hold, oi.quantity
      FROM wms.order_items oi JOIN wms.orders o ON o.id = oi.order_id
      WHERE oi.id = ${correction.orderItemId}`);
    const row = facts.rows[0];
    if (!row) throw new PickCorrectionError("ITEM_NOT_FOUND", "The order item no longer exists.");
    const lineOnHold = row.line_on_hold === true;
    const orderOnHold = Number(row.order_on_hold) === 1;
    const release = confirmedShipmentHoldRelease({
      lineOnHold,
      lineQuantity: Number(row.quantity),
      declaredShippedQuantity: correction.declaredQuantity,
      orderOnHold,
      orderShipped: row.warehouse_status === "shipped",
    });
    if (!release.releaseLine && !release.releaseOrder) return;
    const now = this.clock();
    const line = release.releaseLine
      ? await releaseLineHoldInTransaction(tx, { wmsOrderId: correction.orderId, orderItemId: correction.orderItemId, now })
      : null;
    if (release.releaseOrder) {
      await releaseWmsOrderHoldIfHeldInWms(tx, correction.orderId);
    }
    await recordCorrectionEvent(tx, { correctionId: correction.id, commandId: `holds-retired:${commandId}`,
      requestHash: correctionHash({ correctionId: correction.id, commandId, release }), actor,
      action: "holds_retired_for_confirmed_shipment",
      before: { lineOnHold, orderOnHold },
      after: { lineOnHold: lineOnHold && !release.releaseLine, orderOnHold: orderOnHold && !release.releaseOrder,
        heldShipmentAction: line?.action ?? null, retiredShipmentId: line?.retiredShipmentId ?? null },
      occurredAt: now });
  }

  async complete(id: number, raw: unknown, actor: string): Promise<PickCorrection> {
    const command = completeCorrectivePickSchema.parse(raw);
    if (!actor.trim()) throw new PickCorrectionError("INVALID_ACTOR", "A signed-in picker is required.");
    const hash = correctionHash({ id, actor, command });
    const correction = await this.db.transaction(async tx => {
      const before = await this.lock(tx, id, "refuse_held_order");
      const replay = await tx.execute(sql`SELECT request_hash,before_state FROM wms.pick_correction_events WHERE command_id=${command.commandId}`);
      if (replay.rows.length) {
        if (replay.rows[0].request_hash !== hash) throw new PickCorrectionError("IDEMPOTENCY_CONFLICT", "This command was already used for another pick.");
        if (before.state !== "resolved" && (before.state !== "picking_required"
          || before.answer !== "no"
          || before.declaredQuantity !== replay.rows[0].before_state.declaredQuantity
          || await hasNewerPickDeclaration(tx, id, command.expectedRevision)))
          throw new PickCorrectionError("CORRECTION_CHANGED", "A newer shipment declaration needs a new answer.");
        return before;
      }
      if (before.state !== "picking_required" || before.answer !== "no"
        || before.assignedPickerId !== actor || before.revision !== command.expectedRevision
        || command.pickedQuantity <= before.pickedQuantity || command.pickedQuantity > before.declaredQuantity) {
        throw new PickCorrectionError("CORRECTION_CHANGED", "Refresh the correction before confirming this pick.");
      }
      if (command.method === "scan") {
        const scanned = normalizeScanCode(command.barcode);
        const accepted = await readCorrectionScanCodes(tx, before.orderItemId);
        if (scanned === null || !accepted.includes(scanned))
          throw new PickCorrectionError("WRONG_ITEM", "That barcode does not match the item that needs picking.");
      }
      await saveCorrectivePickIntent(tx, id, this.clock());
      await recordCorrectionEvent(tx, { correctionId: id, commandId: command.commandId, requestHash: hash,
        actor, action: command.method === "manual" ? "corrective_pick_marked_manually" : "corrective_pick_scanned",
        before, after: command, occurredAt: this.clock() });
      return readPickCorrection(tx, id);
    });
    if (correction.state !== "resolved" && correction.pickedQuantity < command.pickedQuantity)
      await this.applyPick(correction, command.pickedQuantity, actor, command.method);
    await this.finishIfPicked(id, actor);
    return readPickCorrection(this.db, id);
  }

  private async finishIfPicked(id: number, actor: string): Promise<void> {
    await this.db.transaction(async tx => {
      await this.lock(tx, id, "record_despite_hold");
      await resolveCorrectivePick(tx, id, actor, this.clock());
    });
  }

  /**
   * Retry the inventory record of one saved Yes. The answer and its retired
   * holds are re-applied idempotently, then the pick is attempted as the picker
   * who confirmed it (the physical act is theirs; only the retry is automatic).
   */
  private async retryConfirmedPick(id: number, due: {
    freshAnswerBefore: Date; lastAttemptBefore: Date;
  }): Promise<PickCorrection> {
    const { correction, claimed } = await this.db.transaction(async tx => {
      const current = await this.lock(tx, id, "record_despite_hold");
      const cutoff = current.reviewReason === null ? due.freshAnswerBefore : due.lastAttemptBefore;
      if (current.state !== "picking_required" || current.answer !== "yes" || current.assignedPickerId === null
        || current.updatedAt.getTime() > cutoff.getTime()) return { correction: current, claimed: false };
      // Yes answers saved before holds were retired on confirmation still carry them.
      await this.retireHoldsOnShippedUnits(tx, current, RETRY_ACTOR, `retry:${id}:${current.revision}`);
      await touchPickCorrectionRetry(tx, id, this.clock());
      return { correction: current, claimed: true };
    });
    if (!claimed || correction.assignedPickerId === null) return correction;
    if (correction.pickedQuantity < correction.declaredQuantity) {
      await this.applyPick(correction, correction.declaredQuantity, correction.assignedPickerId,
        "missed_pick_confirmation", { quietRepeat: true });
    }
    await this.finishIfPicked(id, correction.assignedPickerId);
    return readPickCorrection(this.db, id);
  }

  /** One bounded sweep over saved Yes answers that have not posted. */
  async retryConfirmedPicks(limit: number): Promise<{ resolved: number; waiting: number }> {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new PickCorrectionError("INVALID_INPUT", "Invalid retry limit.");
    const now = this.clock().getTime();
    const cutoffs = {
      freshAnswerBefore: new Date(now - CONFIRMED_PICK_ATTEMPT_LEASE_MS),
      lastAttemptBefore: new Date(now - CONFIRMED_PICK_RETRY_INTERVAL_MS),
    };
    const due = await readConfirmedCorrectionsDueForRetry(this.db, { ...cutoffs, limit });
    const totals = { resolved: 0, waiting: 0 };
    for (const id of due) {
      try {
        const after = await this.retryConfirmedPick(id, cutoffs);
        if (after.state === "resolved") totals.resolved += 1; else totals.waiting += 1;
      } catch (error) {
        // Expected while the books still lack the stock: the reason is saved on
        // the correction and listed in Control Tower; the next sweep retries.
        totals.waiting += 1;
        logger.debug("pick_correction_retry", { outcome: "waiting", correction_id: id, error_code: error instanceof PickCorrectionError ? error.code
            : (error as { code?: unknown })?.code ?? null, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return totals;
  }

  private async applyPick(correction: PickCorrection, targetQuantity: number, actor: string,
    method: "scan" | "manual" | "missed_pick_confirmation", options: { quietRepeat?: boolean } = {}): Promise<void> {
    try {
      await this.pick({ correction, targetQuantity, actor, method });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Corrective pick failed. No completion was recorded.";
      const committedByAnotherAttempt = await this.db.transaction(async tx => {
        const before = await this.lock(tx, correction.id, "record_despite_hold");
        if (before.pickedQuantity >= targetQuantity) return true;
        // A stale attempt must not add its error to a newer operator decision.
        if (before.state === "resolved" || before.revision !== correction.revision) return false;
        // An automatic retry that hit the same failure records only that it tried.
        if (options.quietRepeat && before.reviewReason === message.slice(0, 1000)) {
          await touchPickCorrectionRetry(tx, correction.id, this.clock());
          return false;
        }
        await savePickCorrectionReview(tx, correction.id, message, this.clock());
        const after = await readPickCorrection(tx, correction.id);
        await recordCorrectionEvent(tx, { correctionId: correction.id, commandId: `review:${correction.id}:${after.revision}`,
          requestHash: correctionHash(after), actor, action: "pick_needs_review", before, after, occurredAt: this.clock() });
        return false;
      });
      if (committedByAnotherAttempt) return;
      throw error;
    }
  }
}

/** Compose with the existing inventory-owning picker, never a second stock writer. */
export function createPickCorrectionService(
  db: CorrectionDatabase,
  storage: {
    getOrderItemById(id: number): Promise<{
      id: number; quantity: number; sku: string; productId?: number | null;
      inventoryTracking?: boolean | null; catalogProductId?: number | null;
    } | undefined>;
    getOrderById(id: number): Promise<{ warehouseId: number | null } | undefined>;
    getAllWarehouseLocations(): Promise<Array<{ id: number; code: string; warehouseId: number | null }>>;
  },
  picking: Pick<PickingUseCases, "pickItem">,
  clock: () => Date = () => new Date(),
): PickCorrectionService {
  return new PickCorrectionService(db, async ({ correction, targetQuantity, actor, method }) => {
    const item = await storage.getOrderItemById(correction.orderItemId);
    if (!item) throw new PickCorrectionError("ITEM_NOT_FOUND", "The order item no longer exists.");
    let warehouseLocationId: number | undefined;
    // The frozen non-inventory policy still uses the normal confirmation owner,
    // but must not invent a bin or stock movement for a non-stock physical item.
    const { sku, productId, catalogProductId, inventoryTracking } = item;
    const nonStock = (inventoryTracking === false && catalogProductId != null)
      || isUnmappedOrderLine({ sku, productId, catalogProductId });
    if (!nonStock) {
      if (["", "U", "UNASSIGNED"].includes(correction.location.trim().toUpperCase()))
        throw new PickCorrectionError("SOURCE_BIN_REQUIRED", "The original source bin is not recorded. Inventory review is required; no stock was moved.");
      const order = await storage.getOrderById(correction.orderId);
      const locations = await storage.getAllWarehouseLocations();
      const sources = locations.filter(location => order?.warehouseId != null
        && location.warehouseId === order.warehouseId
        && location.code.trim().toUpperCase() === correction.location.trim().toUpperCase());
      if (sources.length !== 1) throw new PickCorrectionError("SOURCE_BIN_REQUIRED",
        "The recorded bin must identify one location in this order's warehouse. No stock was moved.");
      warehouseLocationId = sources[0].id;
    }
    const result = await picking.pickItem(item.id, {
      status: targetQuantity === item.quantity ? "completed" : "in_progress",
      pickedQuantity: targetQuantity, pickMethod: method, userId: actor,
      pickCorrectionId: correction.id,
      pickCorrectionRevision: correction.revision,
      warehouseLocationId,
    });
    if (!result.success) throw new PickCorrectionError(result.error ?? "PICK_FAILED", result.message ?? "The correction could not be saved.");
    if (result.item.pickedQuantity !== targetQuantity) throw new PickCorrectionError("PICK_NOT_RECORDED",
      "The inventory owner did not confirm this pick. The correction remains open for review.");
    // The service closes the workflow from committed progress, including crash recovery.
  }, clock);
}
