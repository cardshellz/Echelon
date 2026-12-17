import { sql } from "drizzle-orm";
import { isApprovedCostInvoiceStatus } from "@shared/procurement/purchase-cost-authority";
import { costInteger, type CostEvidenceTransaction } from "../../inventory/cost-evidence.repository.api";

/** The approval set is published atomically with its applications and audit.
 * Any subsequent source (including the first late charge) needs a fresh review. */
export async function readRevisionValuationStatus(tx: CostEvidenceTransaction, purchaseOrderId: number, revisionId: number) {
  const result = await tx.execute(sql`
    SELECT EXISTS(SELECT 1 FROM procurement.valuation_approval_sources source
      WHERE source.approval_id=approval.id AND source.source_revision_id=${costInteger(revisionId, "revisionId", 1)}) AS approved
    FROM procurement.valuation_approvals approval
    WHERE approval.purchase_order_id=${costInteger(purchaseOrderId, "purchaseOrderId", 1)}
    ORDER BY approval.id DESC LIMIT 1`);
  if (!result.rows.length) return "provisional";
  return result.rows[0].approved === true ? "approved" : "pending";
}

/** Confirm every current revision of each line belongs to the same, latest
 * explicit approval. A new direct charge or new shipment invalidates the set. */
export async function readApprovedValuationLines(tx: CostEvidenceTransaction, lineIds: readonly number[]) {
  const ids = [...new Set(lineIds.map(id => costInteger(id, "purchase order line", 1)))];
  if (!ids.length) return [];
  const result = await tx.execute(sql`
    WITH current_sources AS (
      SELECT DISTINCT ON (purchase_order_line_id, inbound_shipment_line_id, component)
        purchase_order_line_id, component, id, contract
      FROM procurement.cost_source_revisions
      WHERE purchase_order_line_id=ANY(${sql.param(ids)}::int[])
      ORDER BY purchase_order_line_id, inbound_shipment_line_id, component, revision DESC
    )
    SELECT current_sources.purchase_order_line_id AS approved_line, array_agg(current_sources.id) AS source_ids
    FROM current_sources
    JOIN procurement.purchase_order_lines l ON l.id=current_sources.purchase_order_line_id
    JOIN LATERAL (
      SELECT id FROM procurement.valuation_approvals WHERE purchase_order_id=l.purchase_order_id
      ORDER BY id DESC LIMIT 1
    ) approval ON true
    LEFT JOIN procurement.valuation_approval_sources member
      ON member.approval_id=approval.id AND member.source_revision_id=current_sources.id
    GROUP BY current_sources.purchase_order_line_id
    HAVING bool_and(member.source_revision_id IS NOT NULL AND contract->>'evidence'='confirmed'
      AND contract->>'currency'='USD' AND contract->>'issue' IS NULL)
      AND count(*) FILTER (WHERE component IN ('product','packaging'))=2`);
  if (!result.rows.length) return [];
  // Revision membership is historical evidence. A disputed, voided or missing
  // AP document cannot support a current approval, even during a queued retry.
  const sourceIds = result.rows.flatMap(row => {
    if (!Array.isArray(row.source_ids)) throw new Error("Missing valuation source identities.");
    return row.source_ids.map((id: unknown) => costInteger(id, "source ID", 1));
  });
  const documents = await tx.execute(sql`
    SELECT DISTINCT revision.purchase_order_line_id,invoice.status
    FROM procurement.cost_source_revisions revision
    CROSS JOIN LATERAL jsonb_array_elements(revision.contract->'sources') reference
    LEFT JOIN procurement.vendor_invoice_lines line ON line.id=(reference->>'lineId')::int
      AND line.vendor_invoice_id=(reference->>'documentId')::int
    LEFT JOIN procurement.vendor_invoices invoice ON invoice.id=line.vendor_invoice_id
    WHERE revision.id=ANY(${sql.param(sourceIds)}::bigint[]) AND reference->>'kind'='vendor_invoice_line'
    UNION
    SELECT revision.purchase_order_line_id, invoice.status
    FROM procurement.cost_source_revisions revision
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN revision.source_evidence->>'kind'='po_landed_costs'
      THEN revision.source_evidence->'charges' ELSE '[]'::jsonb END) charge
    LEFT JOIN procurement.vendor_invoices invoice ON invoice.id=(charge->>'vendorInvoiceId')::int
      AND invoice.vendor_id=(charge->>'vendorId')::int
    WHERE revision.id=ANY(${sql.param(sourceIds)}::bigint[]) AND charge->>'vendorInvoiceId' IS NOT NULL`);
  const blocked = new Set(documents.rows.filter(row => !isApprovedCostInvoiceStatus(row.status))
    .map(row => costInteger(row.purchase_order_line_id, "unapproved invoice line", 1)));
  return result.rows.map(row => costInteger(row.approved_line, "approved line", 1)).filter(id => !blocked.has(id));
}

export interface ReceivingLineCostProvenance {
  receivingLineId: number;
  cost_source_kind: string | null;
  cost_source_evidence: Record<string, any> | null;
  has_reversal: boolean;
}

export interface LatestLandedCostRevisionRow {
  sourceRevisionId: number;
  inbound_shipment_line_id: number;
  contract: unknown;
}

export interface LatestSupplierCostRevisionRow {
  sourceRevisionId: number;
  component: string;
  fingerprint: string;
}

/**
 * Public transaction-aware procurement reader for receiving line cost provenance
 * (`procurement.receiving_lines` and `procurement.receipt_reversals`).
 * Keeps concrete procurement schema queries inside the procurement module.
 */
export async function readReceivingLineCostProvenance(
  tx: CostEvidenceTransaction,
  receivingLineIds: readonly number[],
): Promise<Map<number, ReceivingLineCostProvenance>> {
  const uniqueIds = [...new Set(receivingLineIds.map((id) => costInteger(id, "receivingLineId", 1)))].sort((a, b) => a - b);
  if (uniqueIds.length === 0) return new Map();

  const rows = (
    await tx.execute(sql`
      SELECT
        line.id AS receiving_line_id,
        line.cost_source_kind,
        line.cost_source_evidence,
        EXISTS(
          SELECT 1
          FROM procurement.receipt_reversals reversal
          WHERE reversal.receiving_line_id = line.id
        ) AS has_reversal
      FROM procurement.receiving_lines line
      WHERE line.id IN (
        SELECT value::integer
        FROM jsonb_array_elements_text(${JSON.stringify(uniqueIds)}::jsonb)
      )
      ORDER BY line.id
    `)
  ).rows;

  const map = new Map<number, ReceivingLineCostProvenance>();
  for (const row of rows) {
    const receivingLineId = costInteger(row.receiving_line_id, "receivingLineId", 1);
    map.set(receivingLineId, {
      receivingLineId,
      cost_source_kind: row.cost_source_kind == null ? null : String(row.cost_source_kind),
      cost_source_evidence: (row.cost_source_evidence as Record<string, any> | null) ?? null,
      has_reversal: Boolean(row.has_reversal),
    });
  }
  return map;
}

/**
 * Public transaction-aware procurement reader for the latest landed cost source
 * revisions (`procurement.cost_source_revisions`) for inbound shipment lines.
 */
export async function readLatestLandedCostRevisions(
  tx: CostEvidenceTransaction,
  inboundShipmentLineIds: readonly number[],
): Promise<LatestLandedCostRevisionRow[]> {
  const uniqueIds = [...new Set(inboundShipmentLineIds.map((id) => costInteger(id, "shipment line", 1)))];
  if (uniqueIds.length === 0) return [];

  const rows = (
    await tx.execute(sql`
      SELECT
        revision.id AS source_revision_id,
        revision.inbound_shipment_line_id,
        revision.contract
      FROM procurement.cost_source_revisions revision
      WHERE revision.component = 'landed'
        AND revision.inbound_shipment_line_id = ANY(${sql.param(uniqueIds)}::int[])
        AND NOT EXISTS(
          SELECT 1
          FROM procurement.cost_source_revisions newer
          WHERE newer.inbound_shipment_line_id = revision.inbound_shipment_line_id
            AND newer.component = 'landed'
            AND newer.revision > revision.revision
        )
    `)
  ).rows;

  return rows.map((row) => ({
    sourceRevisionId: costInteger(row.source_revision_id, "sourceRevisionId", 1),
    inbound_shipment_line_id: costInteger(row.inbound_shipment_line_id, "inboundShipmentLineId", 1),
    contract: row.contract,
  }));
}

/**
 * Public transaction-aware procurement reader for the latest supplier (`product` /
 * `packaging`) cost source revisions for a purchase order line.
 */
export async function readLatestSupplierCostRevisions(
  tx: CostEvidenceTransaction,
  purchaseOrderLineId: number,
): Promise<LatestSupplierCostRevisionRow[]> {
  const lineId = costInteger(purchaseOrderLineId, "purchaseOrderLineId", 1);
  const rows = (
    await tx.execute(sql`
      SELECT
        revision.id AS source_revision_id,
        revision.component,
        revision.fingerprint
      FROM procurement.cost_source_revisions revision
      WHERE revision.purchase_order_line_id = ${lineId}
        AND revision.inbound_shipment_line_id IS NULL
        AND revision.component IN ('product', 'packaging')
        AND NOT EXISTS(
          SELECT 1
          FROM procurement.cost_source_revisions newer
          WHERE newer.purchase_order_line_id = revision.purchase_order_line_id
            AND newer.inbound_shipment_line_id IS NULL
            AND newer.component = revision.component
            AND newer.revision > revision.revision
        )
    `)
  ).rows;

  return rows.map((row) => ({
    sourceRevisionId: costInteger(row.source_revision_id, "sourceRevisionId", 1),
    component: String(row.component),
    fingerprint: String(row.fingerprint),
  }));
}
