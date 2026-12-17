import { sql } from "drizzle-orm";
import { isApprovedCostInvoiceStatus } from "@shared/procurement/purchase-cost-authority";
import { costInteger, type CostEvidenceTransaction } from "../../inventory/cost-evidence.repository.api";
import type { ValuationHead } from "../domain/valuation-completion";
import type { StoredCostSource } from "../domain/cost-source-compatibility";

export interface ValuationLineFact {
  id: number;
  orderId: number;
  type: string;
  status: string;
  closeReason: string;
  received: number;
  returned: number;
}

export interface ValuationOrderFact {
  id: number;
  currency: string;
  physicalStatus: string;
  shipping: number;
  hasReceipts: boolean;
  pendingReceipt: boolean;
  hasShipmentCharges: boolean;
  hasPriorRevisions: boolean;
  head: ValuationHead | null;
}

/** Scope and current approval are read before expensive graph expansion.
 * A new request without an attempt is pending. A prior review can be
 * superseded by a later verified approval of the current sources. */
export async function readValuationOrders(tx: CostEvidenceTransaction, ids: readonly number[]): Promise<ValuationOrderFact[]> {
  const result = await tx.execute(sql`
    WITH lines AS (
      SELECT id,purchase_order_id FROM procurement.purchase_order_lines WHERE purchase_order_id=ANY(${sql.param(ids)}::int[])
    ), shipment_lines AS (
      SELECT l.purchase_order_id,s.inbound_shipment_id FROM lines l
      JOIN procurement.inbound_shipment_lines s ON s.purchase_order_line_id=l.id
      UNION SELECT purchase_order_id,inbound_shipment_id FROM procurement.inbound_shipment_lines
        WHERE purchase_order_id=ANY(${sql.param(ids)}::int[])
    ), receipts AS (
      SELECT purchase_order_id,status FROM procurement.receiving_orders WHERE purchase_order_id=ANY(${sql.param(ids)}::int[])
      UNION SELECT l.purchase_order_id,r.status FROM lines l JOIN procurement.receiving_lines rl ON rl.purchase_order_line_id=l.id
        JOIN procurement.receiving_orders r ON r.id=rl.receiving_order_id
      UNION SELECT s.purchase_order_id,r.status FROM shipment_lines s
        JOIN procurement.receiving_orders r ON r.inbound_shipment_id=s.inbound_shipment_id
        WHERE r.purchase_order_id IS NULL AND NOT EXISTS (SELECT 1 FROM procurement.receiving_lines rl
          WHERE rl.receiving_order_id=r.id AND rl.purchase_order_line_id IS NOT NULL)
    )
    SELECT po.id,po.currency,po.physical_status,po.shipping_cost_cents,
      EXISTS(SELECT 1 FROM receipts r WHERE r.purchase_order_id=po.id AND r.status<>'cancelled') AS has_receipts,
      EXISTS(SELECT 1 FROM receipts r WHERE r.purchase_order_id=po.id AND r.status NOT IN ('closed','cancelled')) AS pending_receipt,
      EXISTS(SELECT 1 FROM lines l JOIN procurement.receipt_cost_requests q ON q.purchase_order_line_id=l.id
        LEFT JOIN LATERAL (SELECT state FROM procurement.receipt_cost_attempts WHERE request_id=q.id ORDER BY id DESC LIMIT 1) attempt ON true
        WHERE l.purchase_order_id=po.id AND (attempt.state IS NULL OR attempt.state='retry_required')) AS pending_cost,
      EXISTS(SELECT 1 FROM shipment_lines s JOIN procurement.inbound_freight_costs cost ON cost.inbound_shipment_id=s.inbound_shipment_id
        WHERE s.purchase_order_id=po.id) AS has_shipment_charges,
      EXISTS(SELECT 1 FROM lines l JOIN procurement.cost_source_revisions rev ON rev.purchase_order_line_id=l.id
        WHERE l.purchase_order_id=po.id) AS has_revisions,
      approval.id AS approval_id,approval.approver_id,approval.preview_version,approval.source_version,
      approval.charge_confirmation,impact.evidence->'preview' AS preview,
      ARRAY(SELECT source_revision_id FROM procurement.valuation_approval_sources WHERE approval_id=approval.id) AS revision_ids
    FROM procurement.purchase_orders po
    LEFT JOIN LATERAL (SELECT * FROM procurement.valuation_approvals WHERE purchase_order_id=po.id ORDER BY id DESC LIMIT 1) approval ON true
    LEFT JOIN procurement.valuation_approval_impacts impact ON impact.approval_id=approval.id
    WHERE po.id=ANY(${sql.param(ids)}::int[]) ORDER BY po.id`);
  return result.rows.map(row => ({
    id: costInteger(row.id, "order", 1), currency: String(row.currency), physicalStatus: String(row.physical_status),
    shipping: costInteger(row.shipping_cost_cents ?? 0, "PO shipping"),
    hasReceipts: row.has_receipts === true, pendingReceipt: row.pending_receipt === true || row.pending_cost === true,
    hasShipmentCharges: row.has_shipment_charges === true, hasPriorRevisions: row.has_revisions === true,
    head: row.approval_id == null ? null : {
      id: costInteger(row.approval_id, "approval", 1), actorId: String(row.approver_id), preview: row.preview,
      sourceVersion: String(row.source_version), previewVersion: String(row.preview_version), confirmation: String(row.charge_confirmation),
      revisionIds: row.revision_ids.map((id: unknown) => costInteger(id, "approved revision", 1)),
    },
  }));
}

export async function readValuationLineFacts(tx: CostEvidenceTransaction, ids: readonly number[]): Promise<ValuationLineFact[]> {
  const rows = await tx.execute(sql`SELECT id,purchase_order_id,line_type,status,close_short_reason,received_qty,returned_qty
    FROM procurement.purchase_order_lines WHERE purchase_order_id=ANY(${sql.param(ids)}::int[]) ORDER BY id`);
  return rows.rows.map(row => ({
    id: costInteger(row.id, "line", 1), orderId: costInteger(row.purchase_order_id, "order", 1),
    type: String(row.line_type ?? "product"), status: String(row.status), closeReason: String(row.close_short_reason ?? "").trim(),
    received: costInteger(row.received_qty ?? 0, "received"), returned: costInteger(row.returned_qty ?? 0, "returned"),
  }));
}

export interface CurrentRevision extends StoredCostSource {
  id: number;
  revision: number;
  lineId: number;
  shipmentLineId: number | null;
  component: string;
}

export async function readCurrentValuationRevisions(tx: CostEvidenceTransaction, ids: readonly number[]): Promise<CurrentRevision[]> {
  const rows = await tx.execute(sql`
    SELECT DISTINCT ON (purchase_order_line_id,inbound_shipment_line_id,component)
      id,revision,purchase_order_line_id,inbound_shipment_line_id,component,contract,fingerprint,source_evidence
    FROM procurement.cost_source_revisions WHERE purchase_order_line_id=ANY(${sql.param(ids)}::int[])
    ORDER BY purchase_order_line_id,inbound_shipment_line_id,component,revision DESC`);
  return rows.rows.map(row => ({
    id: costInteger(row.id, "revision ID", 1), revision: costInteger(row.revision, "revision", 1),
    lineId: costInteger(row.purchase_order_line_id, "line", 1),
    shipmentLineId: row.inbound_shipment_line_id == null ? null : costInteger(row.inbound_shipment_line_id, "shipment line", 1),
    component: String(row.component), contract: row.contract, fingerprint: row.fingerprint, source_evidence: row.source_evidence,
  }));
}

export async function readValuationShipmentLines(tx: CostEvidenceTransaction, lineIds: readonly number[]) {
  const rows = await tx.execute(sql`
    SELECT l.id,l.purchase_order_line_id,l.inbound_shipment_id
    FROM procurement.inbound_shipment_lines l JOIN procurement.inbound_shipments s ON s.id=l.inbound_shipment_id
    WHERE l.purchase_order_line_id=ANY(${sql.param(lineIds)}::int[]) AND s.status<>'cancelled'
    ORDER BY l.inbound_shipment_id,l.id`);
  return rows.rows.map(row => ({ id: costInteger(row.id, "shipment line", 1),
    lineId: costInteger(row.purchase_order_line_id, "purchase line", 1),
    shipmentId: costInteger(row.inbound_shipment_id, "shipment", 1) }));
}

export async function readApprovedChargeDocuments(tx: CostEvidenceTransaction, ids: readonly number[]) {
  if (!ids.length) return new Set<number>();
  const rows = await tx.execute(sql`SELECT id,status FROM procurement.vendor_invoices WHERE id=ANY(${sql.param(ids)}::int[])`);
  return new Set(rows.rows.filter(row => isApprovedCostInvoiceStatus(row.status)).map(row => costInteger(row.id, "invoice", 1)));
}
