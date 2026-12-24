import { createHash } from "node:crypto";
import { sql, eq } from "drizzle-orm";
import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { orderItems, type OrderItem } from "@shared/schema";
import { canonicalJson } from "@shared/utils/canonical-json";
import { foundOnShelfObservationSchema } from "@shared/types/picking-command";
import { IntegrityError, ValidationError } from "@shared/errors";
import type { db } from "../../../db";
import type { CanonicalClaimTransactionClient } from "../../inventory-planning/canonical-claim-inventory.port.api";
import { persistAuditEvent } from "../../../infrastructure/auditLogger";
import {
  canonicalAvailabilityClaimPickCommandSchema,
  canonicalAvailabilityClaimUnpickCommandSchema,
  canonicalAvailabilityClaimPickResultSchema,
} from "@shared/types/inventory-availability-claims";
import { logger } from "../../../platform/observability/logger";

export type PickingCommandTransaction = Pick<
  typeof db,
  "select" | "update" | "insert" | "delete"
> & {
  execute(
    query: ReturnType<typeof sql>,
  ): PromiseLike<{ rows: Record<string, unknown>[] }>;
};
type Transaction = PickingCommandTransaction;
type Database = Transaction & {
  transaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T>;
};
const keySchema = z.string().regex(/^wms-(pick|unpick):[a-f0-9-]{36}$/);
export const pickingReceiptItemSchema = createSelectSchema(orderItems).extend({
  pickedAt: z.coerce.date().nullable(),
});
const beforeSchema = pickingReceiptItemSchema;
const requestSchema = z
  .object({
    action: z.enum(["pick", "unpick"]),
    itemId: z.number().int().positive(),
    actor: z.string().min(1),
    params: z.record(z.unknown()),
    pickingAssignmentRevision: z.string().regex(/^(0|[1-9][0-9]*)$/).optional(),
  })
  .strict();
const recordSchema = z
  .object({
    command_key: keySchema,
    request_payload: requestSchema,
    assignment_revision: z.string().regex(/^(0|[1-9][0-9]*)$/).nullish(),
    order_id: z.number().int().positive(),
    order_item_id: z.number().int().positive(),
    request_hash: z.string().regex(/^[a-f0-9]{64}$/),
    before_item: beforeSchema,
    canonical_request: z.record(z.unknown()).nullable(),
    physical_receipt: z.record(z.unknown()).nullable(),
    followup_result: z.record(z.unknown()).nullable(),
    committed_at: z.coerce.date().nullable(),
    completed_at: z.coerce.date().nullable(),
    attempt_count: z.number().int().nonnegative().optional(),
    last_error: z.string().nullable().optional(),
  })
  .passthrough();
export type PickingCommandRecord = z.infer<typeof recordSchema>;

export function assertPickingAssignmentRevision(expected: string | undefined, current: unknown) {
  if (expected !== undefined && current !== expected) {
    throw new IntegrityError("The picking assignment changed. Refresh the queue before recording work.", {
      reason: "picking_assignment_changed",
    });
  }
}

export async function requirePreparedPickingAssignment(database: Transaction, command: PickingCommandRecord) {
  const expected = preparedPickingAssignmentRevision(command);
  if (expected === undefined) {
    throw new IntegrityError("This unsaved request predates assignment checks. Refresh the queue and verify the physical count.", {
      reason: "picking_assignment_refresh_required",
    });
  }
  // Fast rejection before touching a claim; the physical owner checks again under lock.
  await assertCurrentPickingAssignment(database, command.order_id, expected);
}

export function preparedPickingAssignmentRevision(command?: PickingCommandRecord | null): string | undefined {
  return command?.assignment_revision ?? command?.request_payload.pickingAssignmentRevision;
}

export async function assertCurrentPickingAssignment(database: Transaction, orderId: number, expected?: string) {
  if (expected === undefined) return;
  const check = await database.execute(sql`SELECT wms.current_order_picking_assignment_revision(${orderId}) AS revision`);
  assertPickingAssignmentRevision(expected, check.rows[0]?.revision);
}

/** The caller already holds the order lock. The admission token travels in
 * separately stored server metadata, never in the rollback-compatible receipt. */
export async function assertCanonicalPickingAssignment(
  client: CanonicalClaimTransactionClient, orderId: number, key: string,
) {
  if (!keySchema.safeParse(key).success) return;
  const { rows } = await client.query(
    "SELECT COALESCE(to_jsonb(c)->>'assignment_revision', request_payload->>'pickingAssignmentRevision') AS expected FROM wms.picking_commands c WHERE command_key=$1 AND order_id=$2",
    [key, orderId],
  );
  const expected = rows[0]?.expected;
  if (typeof expected !== "string") return;
  const current = await client.query("SELECT wms.current_order_picking_assignment_revision($1) AS revision", [orderId]);
  assertPickingAssignmentRevision(expected, current.rows[0]?.revision);
}

type PrePickIdentity = { commandKey: string; orderId: number; orderItemId: number };
type PrePickAction = "replenishment" | "found_stock";

async function requirePrePickCommand(tx: Transaction, input: PrePickIdentity, action: PrePickAction): Promise<PickingCommandRecord> {
  const command = await readPickingCommand(tx, input.commandKey);
  if (!command || command.request_payload.action !== "pick" || command.order_id !== input.orderId
      || command.order_item_id !== input.orderItemId || command.physical_receipt) {
    throw new IntegrityError("The original pick cannot authorize this inventory movement. Refresh the queue and verify the stock.", {reason:`picker_${action}_admission_invalid`});
  }
  await requirePreparedPickingAssignment(tx, command);
  return command;
}

/** The pre-pick replenishment leg is separately committed by Inventory.
 * Derive admission only from the durable server command, never ambient actor/UI. */
export async function requirePickerReplenishmentCommand(tx: Transaction, input: PrePickIdentity): Promise<PickingCommandRecord> {
  return requirePrePickCommand(tx, input, "replenishment");
}

/** Both standalone pre-pick inventory writers take the same WMS locks. */
async function lockAndAssertPrePickAdmission(tx: Transaction, input: PrePickIdentity, action: PrePickAction) {
  const order = (await tx.execute(sql`SELECT id, warehouse_id, order_number, warehouse_status, on_hold, order_edit_operation_id
    FROM wms.orders WHERE id=${input.orderId} FOR UPDATE`)).rows[0];
  if (!order) throw new IntegrityError("The order no longer exists", {reason:`picker_${action}_admission_invalid`});
  const command = await requirePrePickCommand(tx,input,action);
  if (order.warehouse_status === "cancelled" || order.warehouse_status === "shipped" || Number(order.on_hold) === 1 || order.order_edit_operation_id != null) {
    throw new IntegrityError("The order is no longer available for picking. Refresh the queue before moving inventory.", {reason:"order_on_hold"});
  }
  const line = (await tx.execute(sql`SELECT order_id, status, quantity, picked_quantity, fulfilled_quantity, sku, product_id,
    catalog_product_id, location, inventory_tracking, COALESCE(on_hold,false) AS on_hold
    FROM wms.order_items WHERE id=${input.orderItemId} FOR UPDATE`)).rows[0];
  const before = command.before_item;
  if (!line || Number(line.order_id) !== input.orderId || Boolean(line.on_hold)
      || line.status !== before.status || Number(line.quantity) !== before.quantity
      || Number(line.picked_quantity ?? 0) !== Number(before.pickedQuantity ?? 0)
      || Number(line.fulfilled_quantity ?? 0) !== Number(before.fulfilledQuantity ?? 0)) {
    throw new IntegrityError("The pick line changed before inventory movement. Refresh the order and verify the physical count.", {reason:`picker_${action}_line_changed`});
  }
  return {order,line,command};
}

type CurrentShortPickIdentity = { commandKey: string; orderId: number; orderItemId: number };

/** A queued Short Pick belongs to the last committed short of the exact line,
 * not its picker assignment or a timestamp guess. The sparse WMS marker is
 * invalidated by the line writer even if a reopened line becomes short again.
 * Historical receipts/old writers without the marker cannot authorize new
 * work; already recorded task-trigger receipts remain read-only replayable. */
export async function lockAndAssertCurrentShortPickReceipt(tx: Transaction, input: CurrentShortPickIdentity) {
  const stale = () => new IntegrityError(
    "The short pick is no longer current. Refresh the order before creating replenishment work.",
    { reason: "short_pick_receipt_stale" },
  );
  const order = (await tx.execute(sql`SELECT warehouse_id, warehouse_status, on_hold, order_edit_operation_id
    FROM wms.orders WHERE id=${input.orderId} FOR UPDATE`)).rows[0];
  if (!order || order.warehouse_id == null || ["cancelled", "shipped"].includes(String(order.warehouse_status))
      || Number(order.on_hold) === 1 || order.order_edit_operation_id != null) throw stale();
  const line = (await tx.execute(sql`SELECT order_id, sku, product_id, catalog_product_id, inventory_tracking,
    location, status, requires_shipping, on_hold FROM wms.order_items WHERE id=${input.orderItemId} FOR UPDATE`)).rows[0];
  if (!line || Number(line.order_id) !== input.orderId || line.status !== "short" || Boolean(line.on_hold)
      || line.inventory_tracking === false || Number(line.requires_shipping) !== 1) throw stale();
  const schema = (await tx.execute(sql`SELECT to_regclass('wms.current_short_pick_receipts') AS relation`)).rows[0];
  if (!schema?.relation) throw stale();
  const marker = (await tx.execute(sql`SELECT command_key FROM wms.current_short_pick_receipts
    WHERE order_item_id=${input.orderItemId}`)).rows[0];
  if (marker?.command_key !== input.commandKey) throw stale();
  const command = await readPickingCommand(tx, input.commandKey);
  if (!command?.physical_receipt || command.order_id !== input.orderId || command.order_item_id !== input.orderItemId
      || command.request_payload.action !== "pick" || command.request_payload.params.status !== "short") throw stale();

  const canonical = command.physical_receipt.canonicalRequest;
  let requestedLocationId: unknown = command.request_payload.params.warehouseLocationId ?? null;
  if (canonical) {
    const request = canonicalAvailabilityClaimPickCommandSchema.safeParse(canonical);
    const result = canonicalAvailabilityClaimPickResultSchema.safeParse(command.physical_receipt.canonicalResult);
    if (!request.success || request.data.wmsProgress?.targetStatus !== "short" || !result.success
        || result.data.orderId !== input.orderId || result.data.orderItemId !== input.orderItemId
        || request.data.idempotencyKey !== input.commandKey) throw stale();
    requestedLocationId = request.data.warehouseLocationId;
  } else {
    const receipt = pickingReceiptItemSchema.safeParse(command.physical_receipt.item);
    if (!receipt.success || receipt.data.status !== "short" || receipt.data.id !== input.orderItemId
        || receipt.data.orderId !== input.orderId || receipt.data.location !== line.location
        || command.before_item.location !== line.location) throw stale();
  }
  const sku = String(line.sku ?? ""), locationCode = String(line.location ?? "");
  if (!sku || !locationCode || ["U", "UNASSIGNED"].includes(locationCode.toUpperCase()) || sku !== command.before_item.sku
      || (line.product_id ?? null) !== (command.before_item.productId ?? null)
      || (line.catalog_product_id ?? null) !== (command.before_item.catalogProductId ?? null)) throw stale();
  return {
    warehouseId: Number(order.warehouse_id), sku, locationCode,
    productVariantId: line.product_id == null ? null : Number(line.product_id),
    catalogProductId: line.catalog_product_id == null ? null : Number(line.catalog_product_id),
    requestedLocationId,
  };
}

/** Set only inside the same WMS transaction as a committed physical receipt.
 * The relation probe permits older/reduced schemas to record picking progress;
 * they cannot authorize a fresh keyed short replen task. */
async function markCurrentShortPickReceipt(tx: Transaction, itemId: number, key: string) {
  const schema = (await tx.execute(sql`SELECT to_regclass('wms.current_short_pick_receipts') AS relation`)).rows[0];
  if (!schema?.relation) return;
  await tx.execute(sql`INSERT INTO wms.current_short_pick_receipts(order_item_id,command_key) VALUES(${itemId},${key})
    ON CONFLICT(order_item_id) DO UPDATE SET command_key=EXCLUDED.command_key`);
}

/** Physical writer must call this again under the actual movement transaction. */
export async function lockAndAssertPickerReplenishmentAdmission(
  tx: Transaction,
  input: PrePickIdentity & { fromLocationId: number; toLocationId: number },
): Promise<void> {
  const {command}=await lockAndAssertPrePickAdmission(tx,input,"replenishment");
  const requested = command.request_payload.params;
  if ((requested.replenSourceLocationId != null && requested.replenSourceLocationId !== input.fromLocationId)
      || (requested.warehouseLocationId != null && requested.warehouseLocationId !== input.toLocationId)) {
    throw new IntegrityError("The replenishment bin no longer matches the original pick. Refresh the order.", {reason:"replen_source_changed"});
  }
}

/** Admit only the explicit manual stock observation preserved in the prepared
 * picker command. Inventory still owns and locks the actual SKU/bin balance. */
export async function lockAndAssertPickerFoundStockAdmission(
  tx: Transaction,
  input: PrePickIdentity & { productVariantId: number; warehouseLocationId: number; expectedOnHand: number; qtyDelta: number; actor?: string },
) {
  const {order,line,command}=await lockAndAssertPrePickAdmission(tx,input,"found_stock");
  const before=command.before_item, requested=command.request_payload.params;
  const targetPicked=requested.status==="completed" ? before.quantity : requested.pickedQuantity;
  const observation=foundOnShelfObservationSchema.safeParse(requested.foundOnShelfObservation);
  if (!observation.success || observation.data.orderId!==input.orderId || observation.data.orderItemId!==input.orderItemId
    || observation.data.sku!==before.sku || observation.data.productVariantId!==input.productVariantId
    || observation.data.warehouseLocationId!==input.warehouseLocationId || observation.data.systemQty!==input.expectedOnHand
    || observation.data.lineQuantity!==before.quantity || observation.data.previousFulfilledQuantity!==Number(before.fulfilledQuantity??0)
    || observation.data.previousPickedQuantity!==Number(before.pickedQuantity??0) || observation.data.targetPickedQuantity!==targetPicked
    || observation.data.assignmentRevision!==(preparedPickingAssignmentRevision(command)??null)) {
    throw new IntegrityError("The saved found-stock observation does not match this inventory adjustment. Refresh the order.",
      {reason:"picker_found_stock_admission_invalid"});
  }
  if (requested.confirmFoundOnShelf !== true || requested.pickMethod==="scan"
    || !["in_progress","short","completed"].includes(String(requested.status))
    || typeof targetPicked!=="number" || !Number.isSafeInteger(targetPicked)
    || targetPicked>before.quantity || !Number.isSafeInteger(input.expectedOnHand) || input.expectedOnHand<0
    || !Number.isSafeInteger(input.qtyDelta) || input.qtyDelta<=0
    || targetPicked-Number(before.pickedQuantity??0)-input.expectedOnHand!==input.qtyDelta
    || command.request_payload.actor!==input.actor
    || (requested.warehouseLocationId!=null && requested.warehouseLocationId!==input.warehouseLocationId)) {
    throw new IntegrityError("The found-stock adjustment does not match the saved picker confirmation. Refresh the order and verify the count.",{reason:"picker_found_stock_admission_invalid"});
  }
  if (line.sku!==before.sku || (line.product_id??null)!==(before.productId??null)
    || (line.catalog_product_id??null)!==(before.catalogProductId??null)
    || (line.location??null)!==(before.location??null)
    || (line.inventory_tracking??null)!==(before.inventoryTracking??null)
    || before.inventoryTracking===false
    || (before.catalogProductId!=null && before.productId!==input.productVariantId)) {
    throw new IntegrityError("The pick line inventory identity changed. Refresh the order before adjusting stock.",{reason:"picker_found_stock_line_changed"});
  }
  return {
    sku:before.sku,
    orderNumber:typeof order.order_number==="string" ? order.order_number : null,
    catalogProductId:before.catalogProductId??null,
    warehouseId:order.warehouse_id==null ? null : Number(order.warehouse_id),
    assignedLocationCode:requested.warehouseLocationId==null ? String(before.location??"") : null,
    observedLocationCode:observation.data.locationCode,
    deviceType:typeof requested.deviceType==="string" ? requested.deviceType : null,
    sessionId:typeof requested.sessionId==="string" ? requested.sessionId : null,
  };
}

/** The admitted physical observation is reviewable even if the later pick
 * fails. Called by Inventory under the same WMS/ledger transaction. */
export async function recordPickerFoundStockReview(tx: Transaction, input: PrePickIdentity & {
  admission: Awaited<ReturnType<typeof lockAndAssertPickerFoundStockAdmission>>;
  productVariantId:number; warehouseLocationId:number; locationCode:string; expectedOnHand:number;
  qtyDelta:number; adjustmentTransactionId:number; actor:string; reason:string; occurredAt:Date;
}): Promise<void> {
  const {insertWmsAllocationExceptionReturningInWms}=await import("./allocation-exceptions-mutations.repository");
  const [review]=await insertWmsAllocationExceptionReturningInWms(tx,{
    orderId:input.orderId,orderItemId:input.orderItemId,orderNumber:input.admission.orderNumber,
    sku:input.admission.sku,productVariantId:input.productVariantId,
    exceptionType:"inventory_auto_resolved",status:"needs_review",
    requestedQty:input.expectedOnHand+input.qtyDelta,selectedLocationId:input.warehouseLocationId,
    selectedLocationCode:input.locationCode,resolution:"picker_confirmed_count_correction",
    autoFixedSetup:false,reviewReason:input.reason,resolvedBy:input.actor,resolvedAt:input.occurredAt,
    metadata:{pickingCommandKey:input.commandKey,pickerNonBlocking:true,shipmentBlocking:false,
      observation:"picker_confirmed_physical_stock",adjustment:input.qtyDelta,
      systemQtyBefore:input.expectedOnHand,pickedQty:input.expectedOnHand+input.qtyDelta,
      adjustmentTransactionId:input.adjustmentTransactionId,
      deviceType:input.admission.deviceType,sessionId:input.admission.sessionId},
  },{onConflictDoNothing:true});
  if (!review) throw new IntegrityError("The found-stock review could not be recorded with its inventory adjustment.",{reason:"picker_found_stock_review_conflict"});
}

export const MAX_PICKING_FOLLOWUP_ATTEMPTS = 10;
const PICKING_RETRY_NEXT_RE = /^\[retry next=([^\]]+)\]\s*/;

function timestamp(clock: () => Date): Date {
  const now = clock();
  if (!(now instanceof Date) || Number.isNaN(now.getTime()))
    throw new ValidationError("Invalid picking command clock");
  return now;
}
export function pickingCommandKey(
  action: "pick" | "unpick",
  commandId: string,
): string {
  return keySchema.parse(
    `wms-${action}:${z.string().uuid().parse(commandId).toLowerCase()}`,
  );
}

export async function readPickingCommand(
  database: Transaction,
  key: string,
): Promise<PickingCommandRecord | null> {
  keySchema.parse(key);
  const result = await database.execute(
    sql`SELECT * FROM wms.picking_commands WHERE command_key=${key}`,
  );
  return result.rows.length === 0 ? null : recordSchema.parse(result.rows[0]);
}

/** Freeze the original server snapshot before execution; retries never recompute an intent from changed progress. */
export async function preparePickingCommand(
  database: Database,
  key: string,
  request: Omit<z.input<typeof requestSchema>, "pickingAssignmentRevision">,
  clock: () => Date,
  assignmentActor?: string,
): Promise<PickingCommandRecord> {
  keySchema.parse(key);
  const { pickingAssignmentRevision: _legacyAdmission, ...payload } = requestSchema.parse(request);
  if (!key.startsWith(`wms-${payload.action}:`))
    throw new ValidationError(
      "Picking command action differs from its identity",
    );
  const {
    deviceType: _device,
    sessionId: _session,
    ...intent
  } = payload.params;
  const requestHash = createHash("sha256")
    .update(canonicalJson({ ...payload, params: intent }))
    .digest("hex");
  return database.transaction(async (tx) => {
    const existing = await readPickingCommand(tx, key);
    if (existing) {
      if (existing.request_hash !== requestHash)
        throw new IntegrityError(
          "Picking command identity was reused with different input",
          { reason: "picking_command_conflict", commandKey: key },
        );
      return existing;
    }
    const [item] = await tx
      .select()
      .from(orderItems)
      .where(eq(orderItems.id, payload.itemId))
      .limit(1);
    if (!item)
      throw new IntegrityError("Picking command item does not exist", {
        orderItemId: payload.itemId,
      });
    let assignmentRevision: string | undefined;
    if (assignmentActor !== undefined) {
      const result = await tx.execute(sql`SELECT assigned_picker_id, wms.current_order_picking_assignment_revision(id) AS revision
        FROM wms.orders WHERE id=${item.orderId}`);
      const assignment = result.rows[0];
      if (typeof assignment?.revision !== "string" ||
          (assignment.assigned_picker_id != null && assignment.assigned_picker_id !== assignmentActor)) {
        throw new IntegrityError("The picking assignment changed. Refresh the queue before recording work.", {
          reason: "picking_assignment_changed",
        });
      }
      assignmentRevision = assignment.revision;
    }
    const values = sql`${key},${item.orderId},${item.id},${requestHash},${JSON.stringify(payload)}::jsonb,${JSON.stringify(item)}::jsonb,${timestamp(clock)}`;
    if (assignmentRevision === undefined) {
      await tx.execute(sql`INSERT INTO wms.picking_commands(command_key,order_id,order_item_id,request_hash,request_payload,before_item,created_at)
        VALUES (${values}) ON CONFLICT(command_key) DO NOTHING`);
    } else {
      await tx.execute(sql`INSERT INTO wms.picking_commands(command_key,order_id,order_item_id,request_hash,request_payload,before_item,created_at,assignment_revision)
        VALUES (${values},${assignmentRevision}) ON CONFLICT(command_key) DO NOTHING`);
    }
    const stored = await readPickingCommand(tx, key);
    if (!stored || stored.request_hash !== requestHash)
      throw new IntegrityError("Concurrent picking command input conflict", {
        commandKey: key,
      });
    return stored;
  });
}

export async function freezeCanonicalPickingRequest(
  database: Database,
  key: string,
  rawRequest: Record<string, unknown>,
  claimRefresh?: { fromClaimId: string; toClaimId: string; occurredAt: Date },
): Promise<Record<string, unknown>> {
  keySchema.parse(key);
  return database.transaction(async (tx) => {
    const locked = await tx.execute(
      sql`SELECT request_payload FROM wms.picking_commands WHERE command_key=${key} FOR UPDATE`,
    );
    if (!locked.rows[0]) throw new IntegrityError("Picking command was not prepared", { commandKey: key });
    requestSchema.parse(locked.rows[0].request_payload);
    const { pickingAssignmentRevision: _ignored, ...intent } = rawRequest;
    const request = (
      key.startsWith("wms-pick:")
        ? canonicalAvailabilityClaimPickCommandSchema
        : canonicalAvailabilityClaimUnpickCommandSchema
    ).parse(intent);
    await tx.execute(sql`UPDATE wms.picking_commands SET canonical_request=${JSON.stringify(request)}::jsonb
      WHERE command_key=${key} AND canonical_request IS NULL AND physical_receipt IS NULL`);
    const command = await readPickingCommand(tx, key);
    if (!command?.canonical_request)
      throw new IntegrityError("Canonical picking request was not recorded", {
        commandKey: key,
      });
    if (
      request.idempotencyKey !== key ||
      request.orderItemId !== command.order_item_id ||
      request.actor !== command.request_payload.actor
    )
      throw new IntegrityError(
        "Canonical picking request differs from its prepared identity",
        { commandKey: key },
      );
    const { pickingAssignmentRevision: _oldRevision, ...frozen } = command.canonical_request;
    if (command.physical_receipt || key.startsWith("wms-unpick:"))
      return frozen;
    if (claimRefresh) {
      z.date().parse(claimRefresh.occurredAt);
      const { claimId: originalClaim, ...originalIntent } = frozen;
      const { claimId: nextClaim, ...nextIntent } = request;
      if (
        originalClaim !== claimRefresh.fromClaimId ||
        nextClaim !== claimRefresh.toClaimId ||
        frozen.locationStrategy !== "strict" ||
        canonicalJson(originalIntent) !== canonicalJson(nextIntent)
      ) {
        throw new IntegrityError(
          "The refreshed claim changed the frozen physical pick intent",
          { commandKey: key },
        );
      }
      // Only the existing server refresh path can advance a claim after its
      // strict pick rolled back. No source, quantity, actor or WMS work changes.
      await tx.execute(
        sql`UPDATE wms.picking_commands SET canonical_request=${JSON.stringify(request)}::jsonb WHERE command_key=${key} AND physical_receipt IS NULL`,
      );
      await persistAuditEvent(
        tx,
        {
          actor: request.actor,
          action: "wms.picking_command_claim_refreshed",
          target: key,
          changes: {
            before: { claimId: originalClaim },
            after: { claimId: nextClaim },
          },
        },
        { timestamp: claimRefresh.occurredAt },
      );
      return request;
    }
    // The same source, claim and WMS before/after intent survive strategy retries.
    // Only the server's existing authorized reconciliation sequence may advance.
    const strategies = [
      "strict",
      "reconcile_recorded_stock",
      "reconcile_picker_observation",
    ];
    const nextStrategy = strategies.indexOf(
      String(
        "locationStrategy" in request ? request.locationStrategy : undefined,
      ),
    );
    const previousStrategy = strategies.indexOf(
      String(frozen.locationStrategy),
    );
    if (previousStrategy < 0 || nextStrategy < 0)
      throw new IntegrityError("Invalid canonical picker strategy", {
        commandKey: key,
      });
    if (nextStrategy <= previousStrategy) return frozen;
    const {
      locationStrategy: _strategy,
      observation: _observation,
      ...originalIntent
    } = frozen;
    const nextPick: Record<string, unknown> = request;
    const {
      locationStrategy: _next,
      observation: _nextObservation,
      ...nextIntent
    } = nextPick;
    if (canonicalJson(originalIntent) !== canonicalJson(nextIntent))
      throw new IntegrityError(
        "Canonical picker intent changed during reconciliation",
        { commandKey: key },
      );
    const advanced = {
      ...frozen,
      locationStrategy: nextPick.locationStrategy,
      ...(nextPick.observation ? { observation: nextPick.observation } : {}),
    };
    await tx.execute(sql`UPDATE wms.picking_commands SET canonical_request=${JSON.stringify(advanced)}::jsonb
      WHERE command_key=${key} AND physical_receipt IS NULL`);
    return advanced;
  });
}

/** Existing physical owners serialize movement and receipt writes. Do not hold
 * an extra pool connection while asking those owners to start a transaction. */
export async function executePickingCommand<T>(
  database: Database,
  key: string,
  work: (command: PickingCommandRecord) => Promise<T>,
): Promise<T> {
  const command = await readPickingCommand(database, key);
  if (!command)
    throw new IntegrityError("Picking command intent disappeared", {
      commandKey: key,
    });
  return work(command);
}

export async function commitPickingReceipt(
  tx: Transaction,
  key: string,
  receipt: Record<string, unknown>,
  occurredAt: Date,
): Promise<void> {
  keySchema.parse(key);
  z.date().parse(occurredAt);
  const item = pickingReceiptItemSchema.parse(receipt.item);
  const result =
    await tx.execute(sql`UPDATE wms.picking_commands SET physical_receipt=${JSON.stringify(receipt)}::jsonb, committed_at=${occurredAt}
    WHERE command_key=${key} AND order_id=${item.orderId} AND order_item_id=${item.id} AND physical_receipt IS NULL RETURNING command_key`);
  if (result.rows.length !== 1)
    throw new IntegrityError(
      "Picking command receipt already exists or intent is missing",
      { commandKey: key },
    );
  if(item.status==="short" && key.startsWith("wms-pick:")) await markCurrentShortPickReceipt(tx,item.id,key);
}

/** Called only by the canonical transaction owner, alongside its movement and command receipt. */
export async function commitCanonicalPickingReceipt(
  client: CanonicalClaimTransactionClient,
  key: string,
  receipt: Record<string, unknown>,
  occurredAt: Date,
): Promise<void> {
  if (!key.startsWith("wms-pick:") && !key.startsWith("wms-unpick:")) return;
  keySchema.parse(key);
  z.date().parse(occurredAt);
  const request = (
    key.startsWith("wms-pick:")
      ? canonicalAvailabilityClaimPickCommandSchema
      : canonicalAvailabilityClaimUnpickCommandSchema
  ).parse(receipt.canonicalRequest);
  const pickResult = canonicalAvailabilityClaimPickResultSchema.parse(
    receipt.canonicalResult,
  );
  if (
    request.orderItemId !== pickResult.orderItemId ||
    request.idempotencyKey !== key
  )
    throw new IntegrityError(
      "Canonical receipt identity differs from its command",
      { commandKey: key },
    );
  const result = await client.query(
    `UPDATE wms.picking_commands SET physical_receipt=$2::jsonb, committed_at=$3
    WHERE command_key=$1 AND order_id=$4 AND order_item_id=$5 AND request_payload->>'actor'=$6 AND physical_receipt IS NULL RETURNING command_key`,
    [
      key,
      JSON.stringify(receipt),
      occurredAt,
      pickResult.orderId,
      pickResult.orderItemId,
      request.actor,
    ],
  );
  if (result.rows.length !== 1)
    throw new IntegrityError(
      "Canonical picking intent is missing, mismatched or already committed",
      { commandKey: key },
    );
  if(key.startsWith("wms-pick:") && request.wmsProgress?.targetStatus==="short") {
    const schema=await client.query("SELECT to_regclass('wms.current_short_pick_receipts') AS relation");
    if(schema.rows[0]?.relation) await client.query(`INSERT INTO wms.current_short_pick_receipts(order_item_id,command_key) VALUES($1,$2)
      ON CONFLICT(order_item_id) DO UPDATE SET command_key=EXCLUDED.command_key`,[pickResult.orderItemId,key]);
  }
}

/** Replay stable effects outside a transaction, then serialize result and WMS projection together. */
export async function deliverPickingFollowup<
  TSchema extends z.ZodType<Record<string, unknown>>,
>(
  database: Database,
  key: string,
  handler: (command: PickingCommandRecord) => Promise<unknown>,
  resultSchema: TSchema,
  clock: () => Date,
  onDelivered?: (
    tx: Transaction,
    command: PickingCommandRecord,
  ) => Promise<void>,
): Promise<z.output<TSchema> | null> {
  try {
    const snapshot = await readPickingCommand(database, key);
    if (!snapshot?.physical_receipt) return null;
    if (snapshot.completed_at)
      return resultSchema.parse(snapshot.followup_result);
    const result = resultSchema.parse(await handler(snapshot));
    return await database.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT command_key FROM wms.picking_commands WHERE command_key=${key} FOR UPDATE`,
      );
      const command = await readPickingCommand(tx, key);
      if (!command?.physical_receipt)
        throw new IntegrityError("Committed picking evidence disappeared", {
          commandKey: key,
        });
      if (command.completed_at)
        return resultSchema.parse(command.followup_result);
      await tx.execute(sql`UPDATE wms.picking_commands SET followup_result=${JSON.stringify(result)}::jsonb,
        completed_at=${timestamp(clock)},last_error=NULL,attempt_count=attempt_count+1 WHERE command_key=${key}`);
      if (onDelivered) await onDelivered(tx, command);
      return result;
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const now = timestamp(clock);
    const updated = await database.execute(sql`UPDATE wms.picking_commands
      SET attempt_count = attempt_count + 1
      WHERE command_key = ${key} AND completed_at IS NULL
      RETURNING attempt_count`);
    const attempts = Math.max(1, Number(updated.rows?.[0]?.attempt_count ?? 1));
    const deadLettered = attempts >= MAX_PICKING_FOLLOWUP_ATTEMPTS;
    const backoffMs = Math.min(300_000, 5_000 * Math.pow(2, attempts - 1));
    const nextRetryIso = attempts === 1 ? null : new Date(now.getTime() + backoffMs).toISOString();
    const formattedError = deadLettered
      ? `[DEAD_LETTER attempts=${attempts}] ${message}`.slice(0, 2000)
      : attempts === 1
        ? message.slice(0, 2000)
        : `[retry next=${nextRetryIso}] ${message}`.slice(0, 2000);
    await database.execute(sql`UPDATE wms.picking_commands SET last_error=${formattedError}
      WHERE command_key=${key} AND completed_at IS NULL`);
    if (deadLettered) {
      logger.error("picking_followup_dead_letter", {
        event: "picking_followup_dead_letter",
        commandKey: key,
        attempts,
        message,
      });
    } else {
      logger.error("picking_followup_pending", {
        event: "picking_followup_pending",
        commandKey: key,
        attempts,
        nextRetryAt: nextRetryIso,
        message,
      });
    }
    return null;
  }
}

export async function pendingPickingCommandKeys(
  database: Transaction,
  limit = 20,
  now: Date = new Date(),
): Promise<string[]> {
  z.number().int().positive().max(100).parse(limit);
  const fetchLimit = Math.min(100, limit * 3);
  const result =
    await database.execute(sql`SELECT command_key, last_error FROM wms.picking_commands
    WHERE physical_receipt IS NOT NULL
      AND completed_at IS NULL
      AND attempt_count < ${MAX_PICKING_FOLLOWUP_ATTEMPTS}
      AND (last_error IS NULL OR last_error NOT LIKE '[DEAD_LETTER%')
    ORDER BY attempt_count ASC, committed_at ASC, command_key ASC LIMIT ${fetchLimit}`);
  const ready: string[] = [];
  for (const row of result.rows) {
    if (ready.length >= limit) break;
    const lastError = typeof row.last_error === "string" ? row.last_error : "";
    if (lastError.startsWith("[DEAD_LETTER")) continue;
    const match = PICKING_RETRY_NEXT_RE.exec(lastError);
    if (match) {
      const nextTs = new Date(match[1]);
      if (!Number.isNaN(nextTs.getTime()) && now.getTime() < nextTs.getTime()) {
        continue;
      }
    }
    ready.push(keySchema.parse(row.command_key));
  }
  return ready;
}

export function pickingCommandBeforeItem(
  command: PickingCommandRecord,
): OrderItem {
  return beforeSchema.parse(command.before_item) as OrderItem;
}

export type PickingCommandReconciliationResult = {
  status: "missing" | "uncommitted" | "committed" | "mismatch";
  canRelease: boolean;
  completed: boolean;
};
