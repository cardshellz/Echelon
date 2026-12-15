import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { db } from "../../../db";
import { z } from "zod";
import {
  putawayCommand, putawayQueue, putawayResult, type PutawayCommand, type PutawayQueueItemDto, type PutawayResult,
} from "@shared/procurement/putaway-command";
import { readCommandAuthorityActor } from "../../identity";
import { lockInventoryCostGraph } from "../../inventory/cost-evidence.repository.api";
import {
  readPutawayPrimaryPick, readPutawayConsolidation, readPutawayEmptyReserve, transferStock,
  type ManualInventoryTransferService, type TransferStockParams, type TransferStockResult,
} from "../../inventory/transfer-stock.api";
import { insertAuditEventSql } from "../../../infrastructure/transactional-audit";
import { logger } from "../../../platform/observability/logger";
import { finishDockTask, putawayTasks, readCorrectedDockTask, type PutawayTask } from "../infrastructure/putaway-task.repository";

type DrizzleDb = Pick<typeof db, "execute" | "transaction">;
type Transaction = Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];

export interface PutawayTransferOwner {
  withTx(tx: Transaction): { transfer(params: TransferStockParams): Promise<TransferStockResult> };
}

type PutawayNotifications = Pick<ManualInventoryTransferService, "enqueuePutaway" | "recover">;

export class PutawayError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PutawayError";
  }
}

export type PutawayQueueItem = PutawayQueueItemDto;
export type PutawaySuggestionReason = PutawayQueueItem["suggestionReason"];

const authenticatedCommand = putawayCommand.extend({ userId: z.string().trim().min(1).max(100) });
export type ExecuteLinePutawayInput = PutawayCommand & { userId: string };

function fingerprint(fields: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function taskProgress(row: PutawayTask) {
  const netReceivedQty = row.receivedQty - row.reversedQty;
  const remainingQty = Math.max(0, netReceivedQty - row.alreadyPutAwayQty);
  const taskVersion = fingerprint([
    "putaway.v1", row.receivingLineId, row.receivingOrderId, row.warehouseId, row.productVariantId,
    row.unitsPerVariant, row.dockLocationId, row.receiptLotId, row.receivedQty, row.reversedQty, row.alreadyPutAwayQty,
  ]);
  let blockedReason: string | null = null;
  if (row.unverifiedHistory || !row.receiptLotId || row.lotQty !== remainingQty || remainingQty <= 0) {
    blockedReason = "Review this receipt’s movement history. Its dock lot and recorded transfers do not reconcile.";
  } else if (row.dockLocationType !== "receiving" || !row.activeDock) {
    blockedReason = "The receiving dock is inactive, frozen or no longer valid for this warehouse.";
  } else if (!row.unitsPerVariant || row.unitsPerVariant !== row.currentUnits) {
    blockedReason = "Review the receipt unit. It no longer matches the catalog.";
  } else if (row.availableOnDockQty <= 0) {
    blockedReason = "No unreserved stock is available from this receipt’s dock lot.";
  }
  return { netReceivedQty, remainingQty, taskVersion, blockedReason };
}

/** Called on the reversal transaction after the inventory owner has posted.
 * Never clear a task on a missing lot, unmatched legacy credit or reserved
 * dock stock. An ordinary partial correction only changes the task version. */
export async function reconcileCorrectedDockTask(
  tx: Parameters<typeof readCorrectedDockTask>[0],
  input: { receivingLineId: number; reversalId: number; actor: string | null; recordedAt: Date | string; reversed: number },
): Promise<void> {
  const task = await readCorrectedDockTask(tx, input.receivingLineId);
  if (!task || task.unverifiedHistory || !task.receiptLotId || task.alreadyPutAwayQty <= 0) return;
  const { remainingQty } = taskProgress(task);
  if (remainingQty !== 0 || task.lotQty !== 0) return;
  // The database supplies timestamptz. Raw Drizzle queries may return its
  // offset-bearing text, while the PostgreSQL driver may return a Date.
  const recordedAt = z.union([z.date(), z.string().trim().min(1).pipe(z.coerce.date())]).parse(input.recordedAt);
  await finishDockTask(tx, {
    receivingLineId: task.receivingLineId, dockLocationId: task.dockLocationId,
    destinationId: task.dockLocationId, recordedAt,
  });
  await insertAuditEventSql(tx, {
    timestamp: recordedAt, actor: input.actor, action: "procurement.receiving.putaway_resolved_by_reversal",
    target: "receiving-line:" + task.receivingLineId,
    changesJson: JSON.stringify({
      before: { putawayComplete: 0, reversedQty: task.reversedQty - input.reversed },
      after: { putawayComplete: 1, reversedQty: task.reversedQty, remainingQty },
    }),
    contextJson: JSON.stringify({ reversalId: input.reversalId, allocatedQty: task.alreadyPutAwayQty }),
  });
}

export class PutawayService {
  constructor(
    private readonly db: DrizzleDb,
    private readonly transferOwner: PutawayTransferOwner,
    private readonly notifications: PutawayNotifications,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async listPendingPutawayQueue(warehouseId?: number | null): Promise<PutawayQueueItem[]> {
    const whClause =
      typeof warehouseId === "number" && Number.isInteger(warehouseId) && warehouseId > 0
        ? sql`AND ro.warehouse_id = ${warehouseId}`
        : sql``;

    const rowsResult = await this.db.execute<PutawayTask>(putawayTasks(whClause));
    const items: PutawayQueueItem[] = [];
    for (const raw of rowsResult.rows) {
      const { taskVersion, netReceivedQty, remainingQty, blockedReason } = taskProgress(raw);
      const itemWhId = Number(raw.warehouseId);
      const variantId = Number(raw.productVariantId);
      const productId = raw.productId == null ? null : Number(raw.productId);
      const unitsPerVariant = raw.unitsPerVariant;

      const suggestion = blockedReason || !unitsPerVariant ? {
        locationId: null, locationCode: null, locationType: null, reason: "manual_required" as const,
      } : await this.suggestDestination({
        warehouseId: itemWhId,
        productId,
        productVariantId: variantId,
        unitsPerVariant,
        putawayQty: remainingQty,
        excludeLocationId: Number(raw.dockLocationId),
      });

      items.push({
        receivingLineId: Number(raw.receivingLineId),
        receivingOrderId: Number(raw.receivingOrderId),
        receiptNumber: String(raw.receiptNumber || `#${raw.receivingOrderId}`),
        poNumber: raw.poNumber ? String(raw.poNumber) : null,
        warehouseId: itemWhId,
        productId,
        productVariantId: variantId,
        sku: raw.sku ? String(raw.sku) : null,
        barcode: raw.barcode ? String(raw.barcode) : null,
        productName: raw.productName ? String(raw.productName) : null,
        unitsPerVariant,
        netReceivedQty,
        taskVersion,
        blockedReason,
        alreadyPutAwayQty: raw.alreadyPutAwayQty,
        remainingQty,
        availableOnDockQty: Math.max(0, Number(raw.availableOnDockQty || 0)),
        dockLocationId: Number(raw.dockLocationId),
        dockLocationCode: String(raw.dockLocationCode || `LOC-${raw.dockLocationId}`),
        dockLocationType: raw.dockLocationType ? String(raw.dockLocationType) : null,
        suggestedLocationId: suggestion.locationId,
        suggestedLocationCode: suggestion.locationCode,
        suggestedLocationType: suggestion.locationType,
        suggestionReason: suggestion.reason,
        closedDate: raw.closedDate instanceof Date ? raw.closedDate.toISOString() : raw.closedDate,
      });
    }

    return putawayQueue.parse(items);
  }

  async suggestDestination(input: {
    warehouseId: number;
    productId: number | null;
    productVariantId: number;
    unitsPerVariant: number;
    putawayQty: number;
    excludeLocationId: number;
  }): Promise<{
    locationId: number | null;
    locationCode: string | null;
    locationType: string | null;
    reason: PutawaySuggestionReason;
  }> {
    if (!Number.isInteger(input.warehouseId) || input.warehouseId <= 0) {
      return { locationId: null, locationCode: null, locationType: null, reason: "manual_required" };
    }

    // 1. Primary Pick Bin for this exact UOM variant (hungry or fits within max)
    const primary = await readPutawayPrimaryPick(this.db, input);
    if (primary) {
      const currentQty = Number(primary.currentQty || 0);
      const minTrigger = primary.minTrigger == null ? null : Number(primary.minTrigger);
      const maxQty = primary.maxQty == null ? null : Number(primary.maxQty);
      const isHungry = currentQty <= 0 || (minTrigger !== null && currentQty <= minTrigger);
      const fitsMax = maxQty === null || maxQty <= 0 || currentQty + input.putawayQty <= maxQty;
      if (isHungry && fitsMax) {
        return {
          locationId: Number(primary.id),
          locationCode: String(primary.code),
          locationType: primary.locationType ? String(primary.locationType) : "pick",
          reason: "primary_pick_hungry",
        };
      }
      if (input.unitsPerVariant === 1 && fitsMax) {
        return {
          locationId: Number(primary.id),
          locationCode: String(primary.code),
          locationType: primary.locationType ? String(primary.locationType) : "pick",
          reason: "primary_pick_slot",
        };
      }
    }

    // 2. Consolidate into an active Reserve bin already holding this variant (or product)
    const consolidate = await readPutawayConsolidation(this.db, input);
    if (consolidate) {
      return {
        locationId: Number(consolidate.id),
        locationCode: String(consolidate.code),
        locationType: consolidate.locationType ? String(consolidate.locationType) : "reserve",
        reason: "consolidate_reserve",
      };
    }

    // 3. Empty active Reserve bin in the same warehouse (walk-path sorted)
    const emptyReserve = await readPutawayEmptyReserve(this.db, input);
    if (emptyReserve) {
      return {
        locationId: Number(emptyReserve.id),
        locationCode: String(emptyReserve.code),
        locationType: emptyReserve.locationType ? String(emptyReserve.locationType) : "reserve",
        reason: "empty_reserve",
      };
    }

    // 4. Fallback to Primary Pick Bin even if over max, else manual
    if (primary) {
      return {
        locationId: Number(primary.id),
        locationCode: String(primary.code),
        locationType: primary.locationType ? String(primary.locationType) : "pick",
        reason: "primary_pick_slot",
      };
    }

    return { locationId: null, locationCode: null, locationType: null, reason: "manual_required" };
  }

  async executeLinePutaway(input: ExecuteLinePutawayInput): Promise<PutawayResult> {
    const parsed = authenticatedCommand.safeParse(input);
    if (!parsed.success) {
      throw new PutawayError("Review the dock, quantity and destination and submit a versioned putaway command.", 400, {
        code: "INVALID_PUTAWAY_COMMAND",
      });
    }
    const command = parsed.data;
    const { receivingLineId, userId, commandKey, fromLocationId, toLocationId, qty, method, taskVersion } = command;
    const requestHash = fingerprint([
      "putaway.v1", commandKey, userId, receivingLineId, fromLocationId, toLocationId, qty, method, taskVersion,
    ]);
    let notify = false;
    const result = await this.db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('receiving.putaway'), hashtext(${commandKey}))`);
      const actor = await readCommandAuthorityActor(tx, userId);
      if (!actor.active || !actor.permissions.includes("inventory:adjust")) {
        throw new PutawayError("Inventory adjustment permission is required to move or recover stock.", 403, {
          code: "PUTAWAY_FORBIDDEN",
        });
      }
      const saved = await tx.execute(sql`
        SELECT request_hash, result FROM procurement.putaway_movement_allocations WHERE command_key = ${commandKey}
      `);
      const previous = saved.rows[0];
      if (previous) {
        if (previous.request_hash !== requestHash) {
          throw new PutawayError("This command key belongs to a different putaway. Refresh and review the task.", 409, {
            code: "PUTAWAY_KEY_CONFLICT",
          });
        }
        return putawayResult.parse(previous.result);
      }

      const task = await this.lockTask(tx, command);
      const { productVariantId, receivingOrderId, receiptLotId, destinationCode, remainingQty } = task;
      const movement = await transferStock(this.transferOwner.withTx(tx), {
        productVariantId, fromLocationId, toLocationId, qty, userId,
        notes: `Directed putaway from receipt ${task.receiptNumber} (${method})`,
        commandKey: `receiving_putaway:${requestHash}`,
        referenceType: "receiving_putaway",
        referenceId: requestHash,
        receiptLotId,
        deferUntilCommit: () => { /* The durable transfer notification below owns publication. */ },
      });
      const now = z.date().parse(this.clock());
      const after = remainingQty - qty;
      const response = putawayResult.parse({
        commandKey, taskVersion, alreadyComplete: false, receivingLineId, receivingOrderId,
        transferReceiptId: movement.transferReceiptId, putawayComplete: after === 0 ? 1 : 0,
        movedQty: qty, remainingQty: after, fromLocationId, toLocationId, toLocationCode: destinationCode,
      });
      await this.allocate(tx, command, response, requestHash, now);
      if (response.putawayComplete === 1) {
        await finishDockTask(tx, { receivingLineId, dockLocationId: fromLocationId, destinationId: toLocationId, recordedAt: now });
      }
      await this.notifications.enqueuePutaway(tx, response.transferReceiptId, now);
      notify = true;
      return response;
    });

    // Never publish uncommitted stock or repeat effects on a successful replay.
    if (notify) {
      try { await this.notifications.recover(result.transferReceiptId); }
      catch (error) {
        logger.error("procurement.putaway_service", {
          message: "Putaway committed but notification failed", transferId: result.transferReceiptId, error,
        });
      }
    }
    return result;
  }

  private async lockTask(tx: Transaction, input: ExecuteLinePutawayInput) {
    const { receivingLineId, fromLocationId, toLocationId, taskVersion, qty } = input;
    // Same lock order as close/reversal. Reread progress in a *new* statement
    // after waiting so two different keys cannot consume the same task version.
    await lockInventoryCostGraph(tx);
    await tx.execute(sql`SELECT id FROM procurement.receiving_orders WHERE id = (
      SELECT receiving_order_id FROM procurement.receiving_lines WHERE id = ${receivingLineId}
    ) FOR UPDATE`);
    await tx.execute(sql`SELECT id FROM procurement.receiving_lines WHERE id = ${receivingLineId} FOR UPDATE`);
    await tx.execute(sql`SELECT id FROM catalog.product_variants WHERE id = (
      SELECT product_variant_id FROM procurement.receiving_lines WHERE id = ${receivingLineId}
    ) FOR SHARE`);
    const bins = await tx.execute(sql`
      SELECT id, code, warehouse_id, is_active, location_type, cycle_count_freeze_id
      FROM warehouse.warehouse_locations WHERE id IN (${fromLocationId}, ${toLocationId}) ORDER BY id FOR SHARE
    `);
    const destination = bins.rows.find(bin => bin.id === toLocationId);
    const tasks = await tx.execute<PutawayTask>(putawayTasks(sql`AND rl.id = ${receivingLineId}`));
    const row = tasks.rows[0];
    if (!row || row.dockLocationId !== fromLocationId) {
      throw new PutawayError("This line is no longer pending on this dock. Refresh the queue.", 409, {
        code: "PUTAWAY_TASK_NOT_PENDING",
      });
    }
    const progress = taskProgress(row);
    if (progress.taskVersion !== taskVersion) {
      throw new PutawayError("The receipt or transfer balance changed. Review the current task.", 409, {
        code: "PUTAWAY_VERSION_CONFLICT",
      });
    }
    if (progress.blockedReason || !row.receiptLotId) {
      throw new PutawayError(progress.blockedReason ?? "The original dock lot is unavailable.", 409, {
        code: "PUTAWAY_BLOCKED",
      });
    }
    if (fromLocationId === toLocationId || !destination || destination.is_active !== 1 ||
        destination.warehouse_id !== row.warehouseId || destination.cycle_count_freeze_id != null ||
        (destination.location_type !== "pick" && destination.location_type !== "reserve")) {
      throw new PutawayError("Choose an active, unfrozen Pick or Reserve bin in this warehouse.", 409, {
        code: "PUTAWAY_INVALID_DESTINATION",
      });
    }
    const maximum = Math.min(progress.remainingQty, row.availableOnDockQty);
    if (qty > maximum) {
      throw new PutawayError(`Only ${maximum} unreserved units of this receipt are available. Review the quantity.`, 409, {
        code: "PUTAWAY_QUANTITY_EXCEEDED", maximum,
      });
    }
    return { ...row, receiptLotId: row.receiptLotId, destinationCode: destination.code, remainingQty: progress.remainingQty };
  }

  private async allocate(tx: Transaction, input: ExecuteLinePutawayInput, result: PutawayResult, requestHash: string, now: Date) {
    const { userId, method, commandKey, receivingLineId, taskVersion } = input;
    const { transferReceiptId, receivingOrderId, fromLocationId, toLocationId, movedQty, remainingQty } = result;
    const audit = await insertAuditEventSql(tx, {
      timestamp: now, actor: userId, action: "procurement.receiving.putaway_moved",
      target: `receiving-line:${receivingLineId}`,
      changesJson: JSON.stringify({
        transferReceiptId, movedQty, fromLocationId, toLocationId,
        before: { remainingQty: remainingQty + movedQty, putawayComplete: 0 },
        after: { remainingQty, putawayComplete: result.putawayComplete },
      }),
      contextJson: JSON.stringify({ receivingOrderId, method, commandKey, taskVersion }),
      returningId: true,
    });
    const allocation = await tx.execute(sql`
      INSERT INTO procurement.putaway_movement_allocations
        (transfer_id, audit_id, receiving_line_id, command_key, task_version, request_hash, variant_quantity, actor, occurred_at, result)
      VALUES (${transferReceiptId}, ${audit.rows[0]?.id}, ${receivingLineId}, ${commandKey}, ${taskVersion},
        ${requestHash}, ${movedQty}, ${userId}, ${now}, ${JSON.stringify(result)}::jsonb)
      RETURNING transfer_id
    `);
    if (allocation.rows[0]?.transfer_id !== transferReceiptId) {
      throw new PutawayError("Putaway allocation was not recorded.", 500, { code: "PUTAWAY_ALLOCATION_FAILED" });
    }
  }
}

export function createPutawayService(
  db: DrizzleDb,
  transferOwner: PutawayTransferOwner,
  notifications: PutawayNotifications,
  clock?: () => Date,
) {
  return new PutawayService(db, transferOwner, notifications, clock);
}
