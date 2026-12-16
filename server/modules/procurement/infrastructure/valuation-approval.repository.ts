import { sql } from "drizzle-orm";
import { canonicalJson } from "@shared/utils/canonical-json";
import { isApprovedCostInvoiceStatus } from "@shared/procurement/purchase-cost-authority";
import type { ValuationApprovalInput, ValuationPreview } from "@shared/procurement/valuation-approval";
import { insertAuditEventSql } from "../../../infrastructure/transactional-audit";
import { costInteger, CostEvidenceError } from "../../inventory/cost-evidence-values.api";
import type { AmendmentTransaction } from "./po-quantity-amendment.repository";
import { readPoAmendmentDependencies } from "./po-amendment-dependencies.repository";

export async function readValuationDependencies(tx: AmendmentTransaction, lineIds: number[]) {
  const all = await readPoAmendmentDependencies(tx, lineIds);
  // Shared shipment allocations need all products. Their neighboring POs must
  // never be revalued or represented as part of this PO's approval.
  const members = new Set(lineIds);
  const shipmentLines = new Set(all.shipmentLines.filter(row => members.has(Number(row.purchase_order_line_id)))
    .map(row => costInteger(row.id, "shipment line", 1)));
  return { ...all, evidence: all.evidence.filter(row => members.has(row.id)),
    postings: all.postings.filter(row => members.has(Number(row.purchase_order_line_id))
      || shipmentLines.has(Number(row.inbound_shipment_line_id))) };
}

export async function readValuationHead(tx: AmendmentTransaction, purchaseOrderId: number) {
  const previous = (await tx.execute(sql`
    SELECT id,source_version,approver_id,approved_at FROM procurement.valuation_approvals
    WHERE purchase_order_id=${purchaseOrderId} ORDER BY id DESC LIMIT 1`)).rows[0];
  if (!previous) return null;
  if (!(previous.approved_at instanceof Date) && typeof previous.approved_at !== "string")
    throw new CostEvidenceError("VALUATION_DATE_INVALID", "Verify the saved approval time.");
  return { sourceVersion: String(previous.source_version), evidence: {
    id: costInteger(previous.id, "approval ID", 1),
    approvedAt: new Date(previous.approved_at).toISOString(),
    approverId: String(previous.approver_id),
  } };
}

export async function readPriorDirectLineIds(tx: AmendmentTransaction, lineIds: number[]) {
  const result = await tx.execute(sql`
    SELECT DISTINCT purchase_order_line_id FROM procurement.cost_source_revisions
    WHERE purchase_order_line_id=ANY(${sql.param(lineIds)}::int[])
      AND inbound_shipment_line_id IS NULL AND component='landed'`);
  return new Set(result.rows.map(row => costInteger(row.purchase_order_line_id, "direct line", 1)));
}

export async function requireApprovedChargeInvoices(tx: AmendmentTransaction, ids: number[], freightIds: number[]) {
  if (!ids.length && !freightIds.length) return;
  // A live line can point at a charge before its header pointer is populated.
  // Voided predecessors remain in the ledger. The shipment evidence resolver
  // separately verifies the entire replacement chain before approval.
  const result = await tx.execute(sql`SELECT invoice.id,invoice.status FROM procurement.vendor_invoices invoice
    WHERE invoice.id=ANY(${sql.param(ids)}::int[]) OR EXISTS (
      SELECT 1 FROM procurement.vendor_invoice_lines line
      JOIN procurement.inbound_freight_costs charge ON charge.id=line.freight_cost_id
      WHERE line.vendor_invoice_id=invoice.id AND line.freight_cost_id=ANY(${sql.param(freightIds)}::int[])
        AND (invoice.status IS DISTINCT FROM 'voided' OR charge.vendor_invoice_id IS NULL))
    ORDER BY invoice.id FOR UPDATE`);
  const present = new Set(result.rows.map(row => costInteger(row.id, "invoice ID", 1)));
  if (ids.some(id => !present.has(id)) || result.rows.some(row => !isApprovedCostInvoiceStatus(row.status))) {
    throw new CostEvidenceError("VALUATION_CHARGE_INVOICE_PENDING", "Approve or reconcile the linked charge invoices before finalizing costs.");
  }
}

export async function insertValuationApproval(tx: AmendmentTransaction, input: {
  orderId: number; previousId: number | null; sourceVersion: string; previewVersion: string;
  confirmation: ValuationApprovalInput["chargeConfirmation"]; actorId: string; at: Date;
  commandKey: string; revisionIds: number[];
}) {
  const inserted = await tx.execute(sql`INSERT INTO procurement.valuation_approvals
    (purchase_order_id,previous_approval_id,source_version,preview_version,charge_confirmation,approver_id,approved_at,command_key)
    VALUES (${input.orderId},${input.previousId},${input.sourceVersion},${input.previewVersion},
      ${input.confirmation},${input.actorId},${input.at},${input.commandKey}) RETURNING id`);
  const approvalId = costInteger(inserted.rows[0]?.id, "approvalId", 1);
  await tx.execute(sql`INSERT INTO procurement.valuation_approval_sources (approval_id,source_revision_id)
    SELECT ${approvalId},id FROM unnest(${sql.param(input.revisionIds)}::bigint[]) AS approved(id)`);
  return approvalId;
}

export async function recordValuationImpact(tx: AmendmentTransaction, approvalId: number, preview: ValuationPreview,
  actorId: string, at: Date, applicationIds: number[]) {
  const changesJson = canonicalJson({ preview, applicationIds });
  await tx.execute(sql`INSERT INTO procurement.valuation_approval_impacts(approval_id,evidence)
    VALUES (${approvalId},${changesJson}::jsonb)`);
  await insertAuditEventSql(tx, {
    timestamp: at, actor: actorId, action: "procurement.valuation.approved",
    target: `purchase_order:${preview.purchaseOrderId}`,
    changesJson, contextJson: canonicalJson({ approvalId, previousApprovalId: preview.previous?.id ?? null }),
  });
}
