import type { PoolClient } from "pg";
import { z } from "zod";
import { orderEditStatusSchema } from "@shared/order-edits/order-edit.contract";
import type { OrderEditDiagnosticEvidence } from "@shared/types/order-edit-diagnostic";

// Do not expose messages, arbitrary provider error strings or raw document JSON.
const recognizedErrorCodes = [
  "ORDER_EDIT_SHIPMENT_NOT_EDITABLE", "ORDER_EDIT_SHIPMENT_REVIEW_UNPROVEN", "ORDER_EDIT_CONTENTS_NOT_RECONCILED",
  "ORDER_EDIT_COMMIT_UNCERTAIN", "ORDER_EDIT_HOLD_MISSING", "ORDER_EDIT_HOLD_OWNER_INVALID", "ORDER_EDIT_HOLD_RELEASE_PENDING",
  "ORDER_EDIT_RELEASE_CHANGED", "ORDER_EDIT_RELEASE_OWNER_CHANGED", "ORDER_EDIT_RELEASE_PROOF_REQUIRED",
  "ORDER_EDIT_OMS_LINES_PENDING", "ORDER_EDIT_OMS_PENDING", "ORDER_EDIT_INVENTORY_PENDING", "ORDER_EDIT_ALLOCATION_PROOF_REQUIRED",
  "ORDER_EDIT_PAYMENT_PENDING", "ORDER_EDIT_PAYMENT_UNCERTAIN", "ORDER_EDIT_PAYMENT_UNVERIFIED", "ORDER_EDIT_LATE_PAYMENT",
  "ORDER_EDIT_PARTIAL_PAYMENT", "ORDER_EDIT_REFUND_PENDING", "ORDER_EDIT_REFUND_UNVERIFIED", "ORDER_EDIT_REFUND_REVIEW_READBACK_PENDING",
  "ORDER_EDIT_RECOVERY_UNCERTAIN", "ORDER_EDIT_PROVIDER_IDENTITY_UNVERIFIED", "ORDER_EDIT_NEWER_SOURCE_CONFLICT",
  "ORDER_EDIT_ORDER_CHANGED", "ORDER_EDIT_PICKING_CUTOFF", "ORDER_EDIT_DEFERRED_SHIPMENT_UNPROVEN",
  "ORDER_EDIT_SOURCE_CHANGED", "ORDER_EDIT_WAREHOUSE_INSPECTION_UNAVAILABLE", "ORDER_EDIT_SHIPPING_UNAVAILABLE",
  "ORDER_EDIT_RELEASE_NOT_UNCHANGED", "ORDER_EDIT_RELEASE_STATE_INVALID", "ORDER_EDIT_RETIRED_PROVIDER_UNPROVEN",
];
const operationSchema=z.object({operationId:z.string().uuid(),omsOrderId:z.string().regex(/^[1-9][0-9]{0,18}$/),
  status:orderEditStatusSchema,version:z.number().int().nonnegative(),createdAt:z.date(),updatedAt:z.date(),
  documentStatusMatches:z.boolean(),commitIntentRecorded:z.boolean(),refundIntentRecorded:z.boolean(),providerSnapshotRecorded:z.boolean(),
  errorCode:z.string().refine(code=>code==="unclassified"||recognizedErrorCodes.includes(code)).nullable(),paidProjection:z.enum(["same_operation","other_operation","not_recorded"])}).strict();
const holdSchema=z.object({shipmentId:z.number().int().positive(),wasHeldBeforeEdit:z.boolean(),releasedAt:z.date().nullable()}).strict();
const MAX_HOLDS=50;

/** Read exact indexed operation/hold keys. No event-table or webhook-history scan. */
export async function readOrderEditOperationEvidence(client:PoolClient,operationId:string) {
  const id=z.string().uuid().parse(operationId);
  const op=await client.query(`SELECT op.id AS "operationId",op.oms_order_id::text AS "omsOrderId",op.status,op.version,
    op.created_at AS "createdAt",op.updated_at AS "updatedAt",
    COALESCE(op.document->>'status'=op.status,false) AS "documentStatusMatches",
    COALESCE(jsonb_typeof(op.document->'commitStartedAt')='string',false) AS "commitIntentRecorded",
    COALESCE(jsonb_typeof(op.document->'refundIntent')='object',false) AS "refundIntentRecorded",
    COALESCE(jsonb_typeof(op.document->'lastSnapshot')='object',false) AS "providerSnapshotRecorded",
    CASE WHEN NOT COALESCE(jsonb_typeof(op.document->'error')<>'null',false) THEN NULL
      WHEN op.document#>>'{error,code}' = ANY($2::text[]) THEN op.document#>>'{error,code}'
      ELSE 'unclassified' END AS "errorCode",
    CASE WHEN p.operation_id=op.id THEN 'same_operation' WHEN p.operation_id IS NOT NULL THEN 'other_operation' ELSE 'not_recorded' END AS "paidProjection"
    FROM oms.order_edit_operations op LEFT JOIN oms.order_edit_paid_projections p ON p.oms_order_id=op.oms_order_id
    WHERE op.id=$1::uuid`,[id,recognizedErrorCodes]);
  if(!op.rows.length)return null;
  const row=operationSchema.parse(op.rows[0]);
  const {createdAt,updatedAt,...rest}=row;
  const operation:OrderEditDiagnosticEvidence["operation"]={...rest,createdAt:createdAt.toISOString(),updatedAt:updatedAt.toISOString()};
  const holds=await client.query(`SELECT shipment_id AS "shipmentId",was_held AS "wasHeldBeforeEdit",released_at AS "releasedAt"
    FROM oms.order_edit_provider_holds WHERE operation_id=$1::uuid ORDER BY shipment_id LIMIT ${MAX_HOLDS+1}`,[id]);
  const providerHoldReceipts=holds.rows.slice(0,MAX_HOLDS).map(raw=>{const hold=holdSchema.parse(raw);return {...hold,releasedAt:hold.releasedAt?.toISOString()??null};});
  return {operation,providerHoldReceipts,holdsTruncated:holds.rows.length>MAX_HOLDS};
}
