import { sql } from "drizzle-orm";
import { z } from "zod";
import { supplierDispatchEntry, supplierDispatchReceipt, type SupplierDispatchCommand } from "@shared/procurement/po-dispatch";
import { transportFailure, transportState, uncertainProviderCodes, type DispatchAttempt } from "../domain/po-dispatch";
import type { PurchaseOrderEntryTransaction } from "./purchase-order-entry.repository";
import type { SupplierPoDocument } from "../application/supplier-po-document";

type Tx = Pick<PurchaseOrderEntryTransaction, "execute">;
// The raw Drizzle driver returns timestamptz as PostgreSQL text, while a
// native pg reader returns Date. Reject local timestamps without an offset.
const timestamp = z.union([z.date(), z.string().regex(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d(?::?\d\d)?)$/)
  .transform(value => new Date(value)).pipe(z.date())]);
const instant = timestamp.transform(value => value.toISOString());
const id = z.number().int().positive();
const approvalEvents = sql`('approved','quantity_amendment_approved','line_amendment_approved','delivery_amendment_approved')`;

export async function storeDispatchDocument(tx: Tx, document: SupplierPoDocument, html: string, actorId: string) {
  const result = await tx.execute(sql`INSERT INTO procurement.po_dispatch_documents
    (purchase_order_id,approval_event_id,actor_id,source_revision,document_json,html_body,html_hash)
    VALUES (${document.purchaseOrderId}, (SELECT id FROM procurement.po_events WHERE po_id=${document.purchaseOrderId}
      AND event_type IN ${approvalEvents} ORDER BY id DESC LIMIT 1),
      ${actorId},${document.sourceRevision},${JSON.stringify(document)}::jsonb,${html},encode(sha256(convert_to(${html},'UTF8')),'hex'))
    RETURNING id`);
  return id.parse(result.rows[0]?.id);
}

export async function readDispatchDocument(tx: Tx, poId: number) {
  const result = await tx.execute(sql`SELECT id, actor_id AS actor, document_json AS document, html_body AS html, html_hash AS hash
    FROM procurement.po_dispatch_documents WHERE purchase_order_id=${poId}
    AND approval_event_id IS NOT DISTINCT FROM (SELECT id FROM procurement.po_events
      WHERE po_id=${poId} AND event_type IN ${approvalEvents} ORDER BY id DESC LIMIT 1)
    ORDER BY id DESC LIMIT 1`);
  if (!result.rows.length) return null;
  return z.object({ id, actor: z.string(), document: z.unknown(), html: z.string(), hash: z.string() }).parse(result.rows[0]);
}

export async function readDispatchHeader(tx: Tx, poId: number, lock: boolean) {
  const result = await tx.execute(sql`SELECT po.status, po.physical_status AS "physicalStatus",
    po.vendor_ack_date IS NOT NULL AS "supplierAcknowledged",
    (po.sent_to_vendor_at IS NOT NULL OR EXISTS (
      SELECT 1 FROM procurement.po_events WHERE po_id=po.id AND event_type='sent_to_vendor'
    )) AS sent,
    EXISTS (SELECT 1 FROM procurement.po_dispatch_actions
      WHERE purchase_order_id=po.id AND kind='skip_sending') AS "sendingSkipped",
    po.updated_at AT TIME ZONE 'UTC' AS "updatedAt" FROM procurement.purchase_orders po
    WHERE po.id=${poId} ${lock ? sql`FOR UPDATE OF po` : sql``}`);
  if (!result.rows.length) return null;
  return z.object({
    status: z.string(), physicalStatus: z.string(), sent: z.boolean(), supplierAcknowledged: z.boolean(),
    sendingSkipped: z.boolean(), updatedAt: timestamp,
  }).parse(result.rows[0]);
}

// Catalog synchronization can update a line without touching the PO header.
// Take locks in the same order as the lifecycle writer before reading terms.
export async function lockPlacementLines(tx: Tx, poId: number): Promise<void> {
  await tx.execute(sql`SELECT id FROM procurement.purchase_order_lines
    WHERE purchase_order_id=${poId} ORDER BY id FOR UPDATE`);
}

export async function hasPendingDispatch(tx: Tx, poId: number, excludingEmailId?: number): Promise<boolean> {
  // Reading without a tuple lock avoids waiting on provider finalization that
  // already holds the outbox row. The PO lock serializes new requests/resolutions.
  const result = await tx.execute(sql`SELECT e.id FROM procurement.po_email_outbox e
    WHERE e.purchase_order_id=${poId}
      ${excludingEmailId ? sql`AND e.id<${excludingEmailId}` : sql``}
      AND (e.status IN ('processing','partially_sent') OR (e.status='queued' AND e.document_hold_reason IS NULL)
        OR (e.status='dead_letter' AND NULLIF(e.provider_message_id,'') IS NOT NULL)
        OR e.last_error_code=ANY(${sql.param([...uncertainProviderCodes])}::text[]))
      AND NOT EXISTS (SELECT 1 FROM procurement.po_dispatch_actions r WHERE r.email_id=e.id AND r.kind IN ('resolve_sent','resolve_failed'))
    LIMIT 1`);
  return result.rows.length > 0;
}

export async function readEmailDispatchBinding(tx: Tx, poId: number, emailId: number) {
  const result = await tx.execute(sql`SELECT document_id AS "documentId",actor_id AS actor
    FROM procurement.po_dispatch_actions WHERE purchase_order_id=${poId} AND email_id=${emailId} AND kind='email'`);
  return result.rows.length ? z.object({ documentId: id, actor: z.string() }).parse(result.rows[0]) : null;
}

const historyRow = z.object({
  id, channel: z.enum(["email","external"]), status: z.enum(["queued","processing","sent","partially_sent","dead_letter"]),
  intent: z.enum(["initial","resend","amended"]).nullable(), documentId: id.nullable(),
  sourceRevision: z.string().nullable(), actorId: z.string().nullable(), destination: z.string().nullable(),
  requestedAt: instant, sentAt: instant.nullable(), deliveredAt: instant.nullable(), reference: z.string().nullable(),
  providerId: z.string().nullable(), failure: z.string().nullable(), held: z.boolean(), resolution: z.enum(["resolve_sent","resolve_failed"]).nullable(),
});
export async function readDispatchHistory(tx: Tx, poId: number) {
  const rows = await tx.execute(sql`SELECT e.id,'email' AS channel,e.status,a.intent,a.document_id AS "documentId",
    e.document_source_revision AS "sourceRevision",e.created_by AS "actorId",e.to_email AS destination,
    COALESCE(a.recorded_at,e.created_at) AS "requestedAt",COALESCE(e.sent_at,CASE WHEN r.kind='resolve_sent' THEN r.recorded_at END) AS "sentAt",
    d.recorded_at AS "deliveredAt",COALESCE(d.evidence_reference,r.evidence_reference,e.provider_message_id) AS reference,
    e.provider_message_id AS "providerId",e.last_error_code AS failure,e.document_hold_reason IS NOT NULL AS held,r.kind AS resolution
    FROM procurement.po_email_outbox e
    LEFT JOIN procurement.po_dispatch_actions a ON a.email_id=e.id AND a.kind='email'
    LEFT JOIN procurement.po_dispatch_actions r ON r.email_id=e.id AND r.kind IN ('resolve_failed','resolve_sent')
    LEFT JOIN procurement.po_dispatch_actions d ON d.email_id=e.id AND d.kind='delivered'
    WHERE e.purchase_order_id=${poId}
    UNION ALL
    SELECT a.id,'external','sent',a.intent,a.document_id,p.source_revision,a.actor_id,NULL,a.recorded_at,a.recorded_at,
      d.recorded_at,COALESCE(d.evidence_reference,a.evidence_reference),NULL,NULL,false,NULL
    FROM procurement.po_dispatch_actions a JOIN procurement.po_dispatch_documents p ON p.id=a.document_id
    LEFT JOIN procurement.po_dispatch_actions d ON d.external_id=a.id AND d.kind='delivered'
    WHERE a.purchase_order_id=${poId} AND a.kind='external'
    ORDER BY "requestedAt" DESC, id DESC, channel`);
  const attempts = z.array(historyRow).parse(rows.rows).map((row): DispatchAttempt => {
    const { status, failure: code, providerId, held, resolution, ...entry } = row;
    const failure = transportFailure(status, code, providerId);
    const state = transportState({ status, failure, held, resolution, delivered: !!row.deliveredAt });
    return {
      entry: supplierDispatchEntry.parse({ ...entry, state, reason: resolution ?? failure ?? (held ? "DOCUMENT_HELD" : null) }),
      status, held, providerAccepted: !!providerId, resolvedFailed: resolution === "resolve_failed",
    };
  });
  return { attempts, entries: attempts.map(attempt => attempt.entry) };
}

export async function readDispatchedHtml(tx: Tx, poId: number, channel: "email" | "external", dispatchId: number) {
  const result = channel === "external"
    ? await tx.execute(sql`SELECT d.html_body AS html,d.html_hash AS hash,d.source_revision AS revision
      FROM procurement.po_dispatch_actions a JOIN procurement.po_dispatch_documents d ON d.id=a.document_id
      WHERE a.purchase_order_id=${poId} AND a.id=${dispatchId} AND a.kind='external'`)
    : await tx.execute(sql`SELECT html_body AS html,document_hash AS hash,document_source_revision AS revision
      FROM procurement.po_email_outbox WHERE purchase_order_id=${poId} AND id=${dispatchId}
      AND document_hash IS NOT NULL AND document_hold_reason IS NULL`);
  if (!result.rows.length) return null;
  return z.object({ html: z.string(), hash: z.string(), revision: z.string() }).parse(result.rows[0]);
}

const resultColumns = sql`id,purchase_order_id AS "purchaseOrderId",command_key AS "commandKey",kind,
  recorded_at AS "recordedAt",email_id AS "emailId",document_id AS "documentId"`;
// Normalize the driver timestamp before the shared strict receipt schema
// checks the command-specific fields on both first use and replay.
const actionRow = z.object({ recordedAt: instant }).passthrough();
export async function readDispatchAction(tx: Tx, poId: number, key: string) {
  const result = await tx.execute(sql`SELECT ${resultColumns},request_hash AS hash,actor_id AS actor
    FROM procurement.po_dispatch_actions WHERE purchase_order_id=${poId} AND command_key=${key}`);
  if (!result.rows.length) return null;
  const { hash, actor, ...receipt } = actionRow.extend({ hash: z.string(), actor: z.string() }).parse(result.rows[0]);
  return { hash, actor, receipt: supplierDispatchReceipt.parse(receipt) };
}

export async function appendDispatchAction(tx: Tx, input: {
  poId: number; actorId: string; key: string; hash: string; kind: SupplierDispatchCommand["kind"];
  intent?: "initial" | "resend" | "amended"; documentId?: number; emailId?: number; externalId?: number; reference?: string;
}) {
  const result = await tx.execute(sql`INSERT INTO procurement.po_dispatch_actions
    (purchase_order_id,actor_id,command_key,request_hash,kind,intent,document_id,email_id,external_id,evidence_reference)
    VALUES (${input.poId},${input.actorId},${input.key},${input.hash},${input.kind},${input.intent ?? null},
      ${input.documentId ?? null},${input.emailId ?? null},${input.externalId ?? null},${input.reference ?? null})
    RETURNING ${resultColumns}`);
  return supplierDispatchReceipt.parse(actionRow.parse(result.rows[0]));
}
