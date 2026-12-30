import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { missingPickQuantity, normalizeScanCode, pickCorrectionSchema, type PickCorrection } from "@shared/pick-corrections";
import { canonicalJson } from "@shared/utils/canonical-json";

export interface CorrectionExecutor {
  execute(statement: SQL): Promise<{ rows: any[] }>;
}
export class PickCorrectionError extends Error {
  readonly isOperational = true;
  readonly statusCode = 409;
  constructor(public readonly code: string, message: string) { super(message); }
}
export const correctionHash = (value: unknown): string =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");

const correctionView = sql`
  SELECT c.id, oi.order_id AS "orderId", oi.id AS "orderItemId", o.order_number AS "orderNumber",
    oi.sku, oi.name, oi.barcode, oi.location, c.declared_quantity AS "declaredQuantity",
    oi.picked_quantity AS "pickedQuantity", c.revision, c.state, c.answer,
    c.assigned_picker_id AS "assignedPickerId", c.review_reason AS "reviewReason",
    c.updated_at AS "updatedAt"
  FROM wms.pick_corrections c JOIN wms.order_items oi ON oi.id = c.order_item_id
  JOIN wms.orders o ON o.id = oi.order_id`;

/**
 * Picker work only: a correction still needing an answer, or a "No" awaiting
 * its corrective scan. A saved Yes is done from the picker's side; its
 * inventory record is retried by the system and listed in Control Tower
 * (PICK_CORRECTION_INVENTORY_BLOCKED), not left on the gun.
 */
export async function readPickCorrections(db: CorrectionExecutor): Promise<PickCorrection[]> {
  const result = await db.execute(sql`${correctionView}
    WHERE c.state <> 'resolved' AND o.warehouse_status <> 'cancelled'
      AND NOT (c.state = 'picking_required' AND c.answer = 'yes')
    ORDER BY c.id LIMIT 200`);
  return result.rows.map(row => pickCorrectionSchema.parse(row));
}
export async function readPickCorrection(db: CorrectionExecutor, id: number): Promise<PickCorrection> {
  const result = await db.execute(sql`${correctionView} WHERE c.id = ${id}`);
  if (result.rows.length !== 1) throw new PickCorrectionError("CORRECTION_NOT_FOUND", "Pick correction was not found.");
  return pickCorrectionSchema.parse(result.rows[0]);
}

/**
 * Every code a correct scan of this line may produce: the line's SKU and stored
 * barcode, and its catalog variant's current barcode and SKU. The line copy of
 * the barcode is often blank (2026-10-09: scans of the real product barcode on
 * #63936/#63938 were refused as the wrong item).
 */
export async function readCorrectionScanCodes(db: CorrectionExecutor, orderItemId: number): Promise<string[]> {
  const result = await db.execute(sql`SELECT oi.sku, oi.barcode, variant.barcode AS catalog_barcode, variant.sku AS catalog_sku
    FROM wms.order_items oi LEFT JOIN catalog.product_variants variant ON variant.id = oi.product_id
    WHERE oi.id = ${orderItemId}`);
  const row = result.rows[0] ?? {};
  return [row.sku, row.barcode, row.catalog_barcode, row.catalog_sku]
    .map((value: unknown) => normalizeScanCode(typeof value === "string" ? value : null))
    .filter((value): value is string => value !== null);
}

/** A repeated command may recover a failure, but never authorize a later declaration. */
export async function hasNewerPickDeclaration(db: CorrectionExecutor, id: number, revision: number): Promise<boolean> {
  const result = await db.execute(sql`SELECT id FROM wms.pick_correction_events
    WHERE correction_id=${id} AND action='missing_pick_detected'
      AND (after_state->>'revision')::integer > ${revision} LIMIT 1`);
  return result.rows.length > 0;
}

export async function recordCorrectionEvent(db: CorrectionExecutor, input: {
  correctionId: number; commandId: string; requestHash: string; actor: string; action: string;
  before: unknown; after: unknown; occurredAt: Date;
}): Promise<void> {
  await db.execute(sql`INSERT INTO wms.pick_correction_events
    (correction_id,command_id,request_hash,actor,action,before_state,after_state,created_at)
    VALUES (${input.correctionId},${input.commandId},${input.requestHash},${input.actor},${input.action},
      ${JSON.stringify(input.before)}::jsonb,${JSON.stringify(input.after)}::jsonb,${input.occurredAt})`);
}

/** Caller holds the order lock. The declaration is already exact provider-owned package evidence. */
export async function observeMissingPick(db: CorrectionExecutor, input: {
  orderItemId: number; physicalShipmentId: number; declaredQuantity: number; pickedQuantity: number;
  occurredAt: Date;
}): Promise<void> {
  const missing = missingPickQuantity(input.declaredQuantity, input.pickedQuantity);
  const existing = await db.execute(sql`SELECT * FROM wms.pick_corrections
    WHERE order_item_id = ${input.orderItemId} FOR UPDATE`);
  const before = existing.rows[0] ?? null;
  if (missing === 0) {
    // Only an authoritative contents reduction can withdraw unresolved work. An
    // unchanged old label is never allowed to override a person's answer.
    if (before && before.state !== "resolved" && input.declaredQuantity < Number(before.declared_quantity)) {
      const saved = await db.execute(sql`UPDATE wms.pick_corrections SET state='resolved',revision=revision+1,
        review_reason=NULL,updated_at=${input.occurredAt} WHERE id=${before.id} RETURNING *`);
      const after = saved.rows[0];
      await recordCorrectionEvent(db, { correctionId: before.id,
        commandId: `withdrawn:${before.id}:${after.revision}`, requestHash: correctionHash(input),
        actor: "system:shipment_projection", action: "shipment_declaration_reduced", before, after, occurredAt: input.occurredAt });
    }
    return;
  }
  // Replaying the same old label can never erase a person's No or change ownership.
  if (before && before.state !== "resolved" && Number(before.declared_quantity) === input.declaredQuantity) return;
  const saved = await db.execute(sql`INSERT INTO wms.pick_corrections
    (order_item_id,physical_shipment_id,declared_quantity,state,created_at,updated_at)
    VALUES (${input.orderItemId},${input.physicalShipmentId},${input.declaredQuantity},
      'confirmation_required',${input.occurredAt},${input.occurredAt})
    ON CONFLICT (order_item_id) DO UPDATE SET
      declared_quantity = EXCLUDED.declared_quantity, physical_shipment_id = EXCLUDED.physical_shipment_id,
      state = 'confirmation_required', answer = NULL, revision = wms.pick_corrections.revision + 1,
      review_reason = NULL, updated_at = EXCLUDED.updated_at
    RETURNING *`);
  const after = saved.rows[0];
  await recordCorrectionEvent(db, { correctionId: after.id,
    commandId: `declaration:${input.physicalShipmentId}:${input.orderItemId}:${after.revision}`,
    requestHash: correctionHash(input), actor: "system:shipment_projection", action: "missing_pick_detected",
    before, after, occurredAt: input.occurredAt });
}

/** Never resurrect a terminal customer order. Authorization applies only to this exact pick gap. */
export async function requireCorrectivePick(db: CorrectionExecutor, input: {
  correctionId: number; orderItemId: number; targetPickedQuantity: number; actor?: string;
  expectedRevision?: number;
}): Promise<PickCorrection> {
  const correction = await readPickCorrection(db, input.correctionId);
  if (correction.orderItemId !== input.orderItemId || correction.state !== "picking_required"
    || input.targetPickedQuantity > correction.declaredQuantity
    || correction.assignedPickerId !== input.actor || correction.revision !== input.expectedRevision) {
    throw new PickCorrectionError("CORRECTION_CHANGED", "Refresh the correction before picking these units.");
  }
  return correction;
}

export async function resolveCorrectivePick(db: CorrectionExecutor, correctionId: number, actor: string, occurredAt: Date): Promise<void> {
  const before = await readPickCorrection(db, correctionId);
  if (before.state === "resolved") return;
  if (before.pickedQuantity < before.declaredQuantity) {
    // Only reached after a pick posted: an earlier failure no longer describes
    // this correction (#64254 kept showing a fixed error after 7 units posted).
    if (before.reviewReason !== null) await db.execute(sql`UPDATE wms.pick_corrections SET review_reason=NULL,
      updated_at=${occurredAt} WHERE id=${correctionId} AND state='picking_required'`);
    return;
  }
  await db.execute(sql`UPDATE wms.pick_corrections SET state='resolved',review_reason=NULL,
    revision=revision+1,updated_at=${occurredAt} WHERE id=${correctionId} AND state='picking_required'`);
  const after = await readPickCorrection(db, correctionId);
  if (after.state !== "resolved") return;
  await recordCorrectionEvent(db, { correctionId, commandId: `resolved:${correctionId}:${after.revision}`,
    requestHash: correctionHash(after), actor, action: "pick_reconciled", before, after, occurredAt });
}

export async function assertNoOpenPickCorrection(db: CorrectionExecutor, orderItemId: number): Promise<void> {
  const result = await db.execute(sql`SELECT id FROM wms.pick_corrections
    WHERE order_item_id=${orderItemId} AND state <> 'resolved'`);
  if (result.rows.length > 0) throw new PickCorrectionError("PICK_CORRECTION_REQUIRED",
    "Shipment inventory is waiting for the picker to resolve its missing pick record.");
}

/** The provider's immutable package adjustment writer locks these same items.
 * A void/repartition is not permission to recreate a missing historical pick. */
async function assertCorrectionPhysicalEvidenceNotAdjusted(client: {
  query(statement: string, parameters?: any[]): Promise<{ rows?: any[] }>;
}, physicalShipmentId: string, orderItemId: number): Promise<void> {
  const items = await client.query(`SELECT id::text FROM wms.physical_shipment_items
    WHERE physical_shipment_id=$1::bigint AND wms_order_item_id=$2 ORDER BY id FOR UPDATE`,
    [physicalShipmentId,orderItemId]);
  if (!items.rows?.length) return; // Older declaration-only records remain subject to the exact debit/lot guard.
  const adjustments = await client.query(`SELECT physical_shipment_item_id
    FROM wms.physical_shipment_item_quantity_adjustments
    WHERE physical_shipment_item_id=ANY($1::bigint[]) LIMIT 1`, [items.rows.map(row=>row.id)]);
  if (adjustments.rows?.length) throw new PickCorrectionError("CORRECTION_SOURCE_REVIEW_REQUIRED",
    "The original physical shipment quantity was adjusted. Reconcile its exact source and effective shipment before recording historical inventory.");
}

export async function lockClaimPickCorrection(client: {
  query(statement: string, parameters?: any[]): Promise<{ rows?: any[] }>;
}, correctionId: number, orderItemId: number, targetQuantity: number, actor: string, expectedRevision?: number): Promise<void> {
  const result = await client.query(`SELECT c.id,c.physical_shipment_id::text FROM wms.pick_corrections c JOIN wms.physical_shipments shipment ON shipment.id=c.physical_shipment_id
    WHERE c.id=$1 AND c.order_item_id=$2 AND c.state='picking_required' AND c.declared_quantity >= $3
      AND c.assigned_picker_id=$4 AND c.revision=$5 AND shipment.status='shipped' FOR UPDATE OF c,shipment`,
    [correctionId, orderItemId, targetQuantity, actor, expectedRevision ?? null]);
  if (result.rows?.length !== 1) throw new PickCorrectionError("CORRECTION_CHANGED", "Corrective pick authorization changed.");
  await assertCorrectionPhysicalEvidenceNotAdjusted(client,String(result.rows[0].physical_shipment_id),orderItemId);
}

/**
 * Historical claim creation/replanning can reserve stock before the pick
 * movement posts. Fence that reservation under the same WMS order lock to
 * the exact saved Yes, not merely the caller's assertion that it shipped.
 */
export async function lockConfirmedShipmentCorrectionForClaim(client: {
  query(statement: string, parameters?: any[]): Promise<{ rows?: any[] }>;
}, orderItemId: number, actor: string, evidence: {
  correctionId: number; correctionRevision: number; targetPickedQuantity: number;
}): Promise<void> {
  const result = await client.query(`SELECT c.id,c.physical_shipment_id::text FROM wms.pick_corrections c JOIN wms.order_items oi ON oi.id=c.order_item_id
    JOIN wms.physical_shipments shipment ON shipment.id=c.physical_shipment_id
    WHERE c.id=$1 AND c.order_item_id=$2 AND c.state='picking_required' AND c.answer='yes'
      AND c.assigned_picker_id=$3 AND c.revision=$4 AND c.declared_quantity=$5
      AND c.declared_quantity<=oi.quantity AND c.declared_quantity<=oi.fulfilled_quantity
      AND c.declared_quantity>oi.picked_quantity AND shipment.status='shipped' FOR UPDATE OF c,shipment`,
    [evidence.correctionId, orderItemId, actor, evidence.correctionRevision, evidence.targetPickedQuantity]);
  if (result.rows?.length !== 1) {
    throw new PickCorrectionError("CORRECTION_CHANGED", "The original confirmed shipment correction changed. Refresh it before reserving inventory.");
  }
  await assertCorrectionPhysicalEvidenceNotAdjusted(client,String(result.rows[0].physical_shipment_id),orderItemId);
}

export async function savePickCorrectionAnswer(db: CorrectionExecutor, id: number,
  answer: "yes" | "no", actor: string, occurredAt: Date): Promise<void> {
  await db.execute(sql`UPDATE wms.pick_corrections SET state='picking_required',answer=${answer},
    assigned_picker_id=${actor},review_reason=NULL,revision=revision+1,updated_at=${occurredAt} WHERE id=${id}`);
}

export async function reassignPickCorrection(db: CorrectionExecutor, id: number,
  actor: string, occurredAt: Date): Promise<void> {
  await db.execute(sql`UPDATE wms.pick_corrections SET assigned_picker_id=${actor},
    revision=revision+1,updated_at=${occurredAt} WHERE id=${id}`);
}

/**
 * Saved Yes answers whose inventory record has not posted, oldest attempt first.
 * The picker's part is done; these wait only on the books.
 */
export async function readConfirmedCorrectionsDueForRetry(db: CorrectionExecutor, input: {
  lastAttemptBefore: Date; limit: number;
}): Promise<number[]> {
  const result = await db.execute(sql`SELECT c.id FROM wms.pick_corrections c
    JOIN wms.order_items oi ON oi.id = c.order_item_id JOIN wms.orders o ON o.id = oi.order_id
    WHERE c.state = 'picking_required' AND c.answer = 'yes' AND c.assigned_picker_id IS NOT NULL
      AND o.warehouse_status <> 'cancelled' AND c.updated_at < ${input.lastAttemptBefore}
    ORDER BY c.updated_at, c.id LIMIT ${input.limit}`);
  return result.rows.map(row => Number(row.id));
}

/** Marks an unchanged failed retry without a new revision or audit event. */
export async function touchPickCorrectionRetry(db: CorrectionExecutor, id: number, occurredAt: Date): Promise<void> {
  await db.execute(sql`UPDATE wms.pick_corrections SET updated_at=${occurredAt} WHERE id=${id}`);
}

export async function savePickCorrectionReview(db: CorrectionExecutor, id: number,
  message: string, occurredAt: Date): Promise<void> {
  await db.execute(sql`UPDATE wms.pick_corrections SET review_reason=${message.slice(0,1000)},
    revision=revision+1,updated_at=${occurredAt} WHERE id=${id}`);
}

export async function saveCorrectivePickIntent(db: CorrectionExecutor, id: number, occurredAt: Date): Promise<void> {
  // Fence other commands from the same stale screen before releasing the decision
  // transaction. The movement owner independently fences cumulative pick progress.
  await db.execute(sql`UPDATE wms.pick_corrections SET revision=revision+1,updated_at=${occurredAt} WHERE id=${id}`);
}

/** The caller must first lock the WMS order, shared with declaration and pick writers. */
export async function assertNoOpenPickCorrectionPg(client: {
  query(statement: string, parameters?: any[]): Promise<{ rows?: any[] }>;
}, orderItemId: number): Promise<void> {
  const result = await client.query("SELECT id FROM wms.pick_corrections WHERE order_item_id=$1 AND state <> 'resolved'", [orderItemId]);
  if (result.rows?.length) throw new PickCorrectionError("PICK_CORRECTION_REQUIRED",
    "Shipment inventory is waiting for the picker to resolve its missing pick record.");
}
