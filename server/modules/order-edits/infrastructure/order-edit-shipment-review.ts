import type { PoolClient } from "pg";
import { z } from "zod";
import { drizzle } from "drizzle-orm/node-postgres";
import { canonicalJson } from "@shared/utils/canonical-json";
import { clearOutboundShipmentReviewFlagByReasonInWms } from "../../wms/outbound-shipment-mutations.api";
import { OrderEditError } from "../domain/order-edit-error";
import { readCustomerOrderEditActor } from "../domain/order-edit-actor";
import { assertSettledShipmentReview, isSubmittedShipmentReview } from "../application/order-edit-shipment-review";
import type { OrderEditRecord, OrderEditShipmentReviewProof } from "../application/order-edit-store";
import { matchingRefund, proveRefund } from "./shopify-order-edit-refund-evidence";
import { appendOrderEditAudit } from "./order-edit-audit.writer";

// This legacy queue stored only the message, never the typed error code.
// Require the exact historical value, with the exhausted worker's exact count.
const EDIT_PUSH_ERROR = "This order is held for an edit; ordinary shipment pushes cannot resume it.";
const EXHAUSTED_ATTEMPTS = 5;
const RETRY_REVIEW = "shipstation_push_retry_exhausted";
const id = z.number().int().positive().safe();
const receiptSchema = z.object({
  shipmentId: id, providerOrderId: id, providerOrderKey: z.string().min(1), retryId: id, wasHeld: z.boolean(),
  retryAt: z.date(), holdEventId: z.string().regex(/^[1-9]\d*$/),
});

function unproven(): never {
  throw new OrderEditError("ORDER_EDIT_SHIPMENT_REVIEW_UNPROVEN",
    "This shipment review could not be traced to the active edit. Keep the order held and review its shipping history.");
}

/** The worker recorded the dead retry and shipment flag in the same
 * transaction. It used a JS timestamp (ms) for the retry and database NOW()
 * (microseconds) for the shipment. Never match by order number or reason alone. */
export async function readShipmentReviewReceipts(
  client: PoolClient,
  record: OrderEditRecord,
  shipmentIds: number[],
) {
  if (!isSubmittedShipmentReview(record) || !shipmentIds.length) unproven();
  const receipts = await client.query(
    `SELECT os.id AS "shipmentId",os.shipstation_order_id AS "providerOrderId",os.shipstation_order_key AS "providerOrderKey",
        q.id AS "retryId",q.updated_at AS "retryAt",h.was_held AS "wasHeld",ev.id::text AS "holdEventId"
      FROM oms.order_edit_operations op
      JOIN oms.oms_orders source ON source.id=op.oms_order_id
      JOIN wms.orders wo ON wo.order_edit_operation_id=op.id
      JOIN wms.outbound_shipments os ON os.order_id=wo.id
      JOIN oms.order_edit_provider_holds h ON h.operation_id=op.id AND h.shipment_id=os.id
      JOIN oms.order_edit_events ev ON ev.operation_id=op.id AND ev.action='provider_hold_baseline_observed'
        AND ev.after_state->>'shipmentId'=os.id::text AND ev.after_state->'editHoldRequested'='true'::jsonb
        AND ev.before_state->>'providerOrderId'=h.provider_order_id::text
        AND ev.before_state->>'status'=CASE WHEN h.was_held THEN 'on_hold' ELSE 'awaiting_shipment' END
      JOIN oms.webhook_retry_queue q ON q.provider='internal' AND q.topic='shipstation_shipment_push'
        AND q.payload=jsonb_build_object('shipmentId',os.id)
      WHERE op.id=$1 AND op.oms_order_id=$2 AND op.connection_id=$3 AND op.version=$4
        AND op.status='review_required' AND op.document->'error'->>'code'='ORDER_EDIT_SHIPMENT_NOT_EDITABLE'
        AND source.status NOT IN ('closed','cancelled','refunded','shipped') AND source.cancelled_at IS NULL
        AND source.channel_id=$5 AND split_part(source.external_order_id,'/',-1)=$6
        AND split_part(wo.external_order_id,'/',-1)=$6 AND wo.order_number=$7
        AND os.id=ANY($8::int[]) AND os.status IN ('queued','on_hold')
        AND os.requires_review AND os.review_reason=$9 AND os.shipping_engine='shipstation'
        AND os.shipstation_order_id=h.provider_order_id AND h.released_at IS NULL
        AND os.engine_order_ref=h.provider_order_id::text
        AND os.shipstation_order_key=os.engine_shipment_ref
        AND os.tracking_number IS NULL AND os.shipped_at IS NULL
        AND q.status='dead' AND q.attempts=$10 AND q.last_error=$11
        AND q.created_at >= $12::timestamptz AND q.created_at >= ev.occurred_at
        AND q.updated_at BETWEEN q.created_at AND op.updated_at
        AND date_trunc('milliseconds',os.updated_at::timestamptz)=q.updated_at
        AND NOT EXISTS (SELECT 1 FROM oms.webhook_retry_queue other
          WHERE other.provider=q.provider AND other.topic=q.topic AND other.id<>q.id
            AND other.payload->>'shipmentId'=os.id::text
            AND (other.status='pending' OR other.updated_at>=ev.occurred_at))
      ORDER BY os.id FOR UPDATE OF op,h,q`,
    [record.id, record.omsOrderId, record.connectionId, record.version, record.baseline.channelId,
      record.baseline.orderId.split("/").at(-1), record.baseline.name, shipmentIds, RETRY_REVIEW,
      EXHAUSTED_ATTEMPTS, EDIT_PUSH_ERROR, record.commitStartedAt],
  );
  const parsed = z.array(receiptSchema).safeParse(receipts.rows);
  if (!parsed.success || parsed.data.length !== shipmentIds.length ||
      parsed.data.some((row, index) => row.shipmentId !== shipmentIds[index]) ||
      new Set(parsed.data.map(row => row.providerOrderId)).size !== shipmentIds.length) unproven();
  return parsed.data;
}

/** Called only in the transaction transitioning the same version to
 * synchronizing. The edit owns the warehouse until normal release succeeds. */
export async function clearProvenShipmentReview(
  client: PoolClient,
  before: OrderEditRecord,
  next: OrderEditRecord,
  actorId: string | null,
  verified: OrderEditShipmentReviewProof,
  current: OrderEditShipmentReviewProof | undefined,
) {
  if (!current || current.fingerprint !== verified.fingerprint ||
      next.status !== "synchronizing" || !next.lastSnapshot || next.error !== null ||
      (actorId !== null && readCustomerOrderEditActor(actorId)) ||
      canonicalJson(next) !== canonicalJson({
        ...before, lastSnapshot: next.lastSnapshot, status: "synchronizing", error: null,
        version: before.version + 1, updatedAt: next.updatedAt,
      })) unproven();
  const refund = before.refundIntent && matchingRefund(next.lastSnapshot.refunds, before.refundIntent);
  if (before.refundIntent && (!refund || proveRefund(refund, before.refundIntent).status !== "succeeded"))
    unproven();
  assertSettledShipmentReview(before, next.lastSnapshot, refund?.id);
  for (const receipt of current.reviewedShipments) {
    await clearOutboundShipmentReviewFlagByReasonInWms(drizzle(client), {
      shipmentId: receipt.shipmentId, expectedReason: RETRY_REVIEW, updatedAt: new Date(next.updatedAt),
    });
  }
  await appendOrderEditAudit(client, {
    operationId: next.id, connectionId: next.connectionId, actorId, occurredAt: next.updatedAt,
    action: "edit_owned_push_review_cleared",
    before: { ...current, requiresReview: true, reviewReason: RETRY_REVIEW },
    after: { requiresReview: false, editHoldRetained: true, source: actorId === null ? "system" : "staff",
      refundId: refund?.id ?? null, sourceFingerprint: next.lastSnapshot.fingerprint },
  });
}
