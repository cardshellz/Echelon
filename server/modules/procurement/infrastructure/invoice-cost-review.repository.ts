import { and, eq, sql } from "drizzle-orm";
import { purchaseOrderLines, purchaseOrders, vendorInvoices, vendorInvoiceLines, vendorInvoicePoLinks } from "@shared/schema/procurement.schema";
import { canonicalJson } from "@shared/utils/canonical-json";
import type { InvoiceCostComponentEvidence } from "@shared/procurement/invoice-cost-evidence";
import type { AmendmentTransaction } from "./po-quantity-amendment.repository";
import { insertAuditEventSql } from "../../../infrastructure/transactional-audit";

export async function readInvoiceCostReviewLine(tx: AmendmentTransaction, lineId: number) {
  return (await tx.execute(sql`
    SELECT line.*,invoice.status AS invoice_status,invoice.currency,source.line_type AS po_line_type,source.pricing_basis AS po_pricing_basis
    FROM procurement.vendor_invoice_lines line JOIN procurement.vendor_invoices invoice ON invoice.id=line.vendor_invoice_id
    LEFT JOIN procurement.purchase_order_lines source ON source.id=line.purchase_order_line_id
    WHERE line.id=${lineId} FOR UPDATE OF invoice,line
  `)).rows[0];
}

/** A historical invoice line ID alone cannot establish ownership of a current PO quote. */
export async function readInvoiceCostReviewQuoteSource(tx: AmendmentTransaction, lineId: number) {
  const [source] = await tx.select({
    invoice: vendorInvoices, invoiceLine: vendorInvoiceLines, order: purchaseOrders, orderLine: purchaseOrderLines,
  }).from(vendorInvoiceLines)
    .innerJoin(vendorInvoices, eq(vendorInvoices.id, vendorInvoiceLines.vendorInvoiceId))
    .innerJoin(purchaseOrderLines, eq(purchaseOrderLines.id, vendorInvoiceLines.purchaseOrderLineId))
    .innerJoin(purchaseOrders, eq(purchaseOrders.id, purchaseOrderLines.purchaseOrderId))
    .innerJoin(vendorInvoicePoLinks, and(eq(vendorInvoicePoLinks.vendorInvoiceId, vendorInvoices.id),
      eq(vendorInvoicePoLinks.purchaseOrderId, purchaseOrders.id)))
    .where(eq(vendorInvoiceLines.id, lineId)).for("share");
  return source;
}

export async function persistInvoiceCostComponents(tx: AmendmentTransaction, lineId: number, evidence: InvoiceCostComponentEvidence, at: Date) {
  const saved = await tx.execute(sql`UPDATE procurement.vendor_invoice_lines
    SET cost_component_evidence=${canonicalJson(evidence)}::jsonb,updated_at=${at} WHERE id=${lineId} RETURNING id`);
  if (saved.rows.length !== 1) throw new Error("Invoice cost review lost its locked line");
}

export async function recordInvoiceCostReview(tx: AmendmentTransaction, input: {
  lineId: number; purchaseOrderLineId: number | null; actorId: string; at: Date;
  before: unknown; after: InvoiceCostComponentEvidence; context: Record<string, unknown>; retainApproval: boolean;
}) {
  await insertAuditEventSql(tx, {
    timestamp: input.at,
    actor: input.actorId,
    action: "procurement.invoice.cost_components",
    target: `invoice-line:${input.lineId}`,
    changesJson: canonicalJson({ before: input.before, after: input.after }),
    contextJson: canonicalJson(input.context),
  });
  if (input.retainApproval && input.purchaseOrderLineId !== null) {
    // Migration 227 protects PO events. The general audit row is an operational
    // copy; its removal must not erase a linked purchase's reviewed approval.
    const events = await tx.execute(sql`INSERT INTO procurement.po_events(po_id,event_type,actor_type,actor_id,payload_json,created_at)
      SELECT purchase_order_id,'invoice_cost_components_approved','user',${input.actorId},
        ${canonicalJson({ ...input.context, approvedAt: input.at.toISOString() })}::jsonb,${input.at}
      FROM procurement.purchase_order_lines WHERE id=${input.purchaseOrderLineId} RETURNING id`);
    if (events.rows.length !== 1) throw new Error("Supplier cost approval lost its purchase order relationship");
  }
}
