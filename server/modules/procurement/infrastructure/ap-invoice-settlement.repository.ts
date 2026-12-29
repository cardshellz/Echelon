import { sql } from "drizzle-orm";
import { costInteger } from "../../inventory/cost-evidence-values.api";
import { invoiceHeaderReviewTargets, matchInvoiceSettlements, type MatchSource, type SettlementInvoice } from "../domain/ap-invoice-settlement";
import { readSupplierHeaderSources } from "./supplier-header-cost-source.repository";
import type { ApLedgerDbClient } from "../application/ap-ledger.service";

/** Return only the invoice-specific decision. Before/after snapshots and
 * audit context can contain other documents and stay in the audit store. */
export async function readDisputeOverrideEvents(tx: ApLedgerDbClient, invoiceId: number, paymentIds: number[]) {
  const targets = paymentIds.map(id => `payment:${costInteger(id, "payment ID", 1)}`);
  const result = await tx.execute(sql`SELECT actor,timestamp,target,context->'paymentId' AS payment_id,
    context->'approvedOverrideCents' AS amount_cents,context->>'reason' AS reason
    FROM public.audit_events WHERE action='ap_ledger.disputed_payment_override'
      AND target=ANY(${sql.param(targets)}::text[]) AND context->>'invoiceId'=${String(invoiceId)}
    ORDER BY id DESC`);
  return result.rows;
}

const signed = (value: unknown, field: string) => costInteger(value, field, -Number.MAX_SAFE_INTEGER);
function unitMills(mills: unknown, cents: unknown): number {
  return mills == null ? signed((BigInt(signed(cents, "unit price")) * BigInt(100)).toString(), "unit price mills")
    : signed(mills, "unit price mills");
}

/** One batch, including sibling invoices, for either a read-only snapshot or a
 * command holding the graph and invoice locks. Take PO line locks before reading
 * receipt facts so acceptance and reversals cannot race a settlement. */
export async function readInvoiceSettlements(tx: Pick<ApLedgerDbClient, "execute">,
  invoices: readonly SettlementInvoice[], lock = false) {
  return (await readInvoiceSettlementEvidence(tx, invoices, lock)).settlements;
}

/** Invoice detail needs the same sibling quantities as the matcher. Keep these
 * sources internal to AP and out of settlement versions and payment commands. */
export async function readInvoiceSettlementEvidence(tx: Pick<ApLedgerDbClient, "execute">,
  invoices: readonly SettlementInvoice[], lock = false) {
  if (!invoices.length) return { settlements: matchInvoiceSettlements([], []), sources: [] as MatchSource[] };
  const ids = sql.join(invoices.map(invoice => sql`${costInteger(invoice.id, "invoice id", 1)}`), sql`,`);
  const relevant = sql`SELECT DISTINCT purchase_order_line_id FROM procurement.vendor_invoice_lines
    WHERE vendor_invoice_id IN (${ids}) AND purchase_order_line_id IS NOT NULL`;
  if (lock) await tx.execute(sql`SELECT id FROM procurement.purchase_order_lines WHERE id IN (${relevant}) ORDER BY id FOR SHARE`);
  const { rows } = await tx.execute(sql`
    WITH requested AS (
      SELECT id FROM procurement.vendor_invoice_lines WHERE vendor_invoice_id IN (${ids})
      UNION
      SELECT id FROM procurement.vendor_invoice_lines WHERE purchase_order_line_id IN (${relevant})
    )
    SELECT line.id, line.vendor_invoice_id, line.line_number, line.purchase_order_line_id,
      line.qty_invoiced, line.line_total_cents, line.unit_cost_cents, line.unit_cost_mills, line.freight_cost_id,
      source.purchase_order_id, source.order_qty, source.received_qty, source.line_type,
      source.unit_cost_cents AS po_cents, source.unit_cost_mills AS po_mills,
      invoice.status, to_char(invoice.approved_at, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS approval_order,
      EXISTS (SELECT 1 FROM procurement.vendor_invoice_po_links link WHERE link.vendor_invoice_id = invoice.id) AS has_orders,
      EXISTS (SELECT 1 FROM procurement.vendor_invoice_po_links link WHERE link.vendor_invoice_id = invoice.id
        AND link.purchase_order_id = source.purchase_order_id) AS linked
    FROM procurement.vendor_invoice_lines line
    JOIN requested ON requested.id = line.id
    JOIN procurement.vendor_invoices invoice ON invoice.id = line.vendor_invoice_id
    LEFT JOIN procurement.purchase_order_lines source ON source.id = line.purchase_order_line_id`);
  const sources: MatchSource[] = rows.map(row => ({
    invoiceId: costInteger(row.vendor_invoice_id, "invoice id", 1), invoiceLineId: costInteger(row.id, "invoice line id", 1),
    lineNumber: costInteger(row.line_number, "line number", 1), invoicedQty: costInteger(row.qty_invoiced, "invoice quantity"),
    lineCents: signed(row.line_total_cents, "invoice amount"), invoiceUnitMills: unitMills(row.unit_cost_mills, row.unit_cost_cents),
    purchaseOrderLineId: row.purchase_order_line_id == null ? null : costInteger(row.purchase_order_line_id, "purchase line id", 1),
    purchaseOrderId: row.purchase_order_id == null ? null : costInteger(row.purchase_order_id, "purchase id", 1),
    orderUnitMills: row.po_cents == null && row.po_mills == null ? null : unitMills(row.po_mills, row.po_cents),
    acceptedQty: row.purchase_order_id == null ? null : costInteger(row.received_qty ?? 0, "accepted pieces"),
    orderedQty: row.purchase_order_id == null ? null : costInteger(row.order_qty, "ordered pieces"),
    lineType: row.line_type as MatchSource["lineType"], linked: row.linked === true, hasOrders: row.has_orders === true,
    freight: row.freight_cost_id != null,
    approved: row.approval_order != null || ["approved", "partially_paid", "paid"].includes(String(row.status)),
    approvalOrder: row.approval_order == null ? null : String(row.approval_order),
    voided: row.status === "voided",
  }));
  // A header can outlive its last invoice line. Preserve the order link even
  // when no row in the line query can carry has_orders back to the matcher.
  const withLines = new Set(sources.map(row => row.invoiceId));
  const missing = invoices.filter(row => !withLines.has(row.id)).map(row => row.id);
  const remainingLinks = missing.length ? (await tx.execute(sql`
    SELECT DISTINCT vendor_invoice_id FROM procurement.vendor_invoice_po_links
    WHERE vendor_invoice_id = ANY(${sql.param(missing)}::int[])`)).rows : [];
  const headers = await readSupplierHeaderSources(tx, invoiceHeaderReviewTargets(invoices, sources));
  const settlements = matchInvoiceSettlements(invoices, sources, {
    linkedWithoutLines: new Set(remainingLinks.map(row => costInteger(row.vendor_invoice_id, "linked invoice", 1))),
    reviewedShares: [...headers.values()].flatMap(header => header.current && !header.issue ? header.shares : []),
  });
  return { settlements, sources };
}
