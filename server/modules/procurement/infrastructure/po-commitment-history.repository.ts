import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { poFinancialEvidenceIdSchema as id } from "@shared/procurement/po-financial-evidence";

const evidence = z.object({
  source: z.enum(["shipment", "receipt", "posting", "invoice", "payment"]),
  id,
  status: z.string().nullable(),
  quantity: z.number().int().nullable(),
}).strict();

export type PoCommitment = z.infer<typeof evidence>;

/** Read by document and line identity. A consolidated receipt/bill can have
 * no PO header link. Keep cancelled documents and dangling links visible.
 * Writers acquire the cost graph and PO header lock before this read. */
export async function readPoCommitments(tx: { execute(query: SQL): Promise<{ rows: unknown[] }> }, orderId: number) {
  const poId = id.parse(orderId);
  const rows = await tx.execute(sql`
    WITH lines AS (
      SELECT id FROM procurement.purchase_order_lines WHERE purchase_order_id=${poId}
    ), shipments AS (
      SELECT inbound_shipment_id AS id FROM procurement.inbound_shipment_lines
      WHERE purchase_order_id=${poId} OR purchase_order_line_id IN (SELECT id FROM lines)
    ), bills AS (
      SELECT vendor_invoice_id AS id FROM procurement.vendor_invoice_po_links WHERE purchase_order_id=${poId}
      UNION SELECT vendor_invoice_id FROM procurement.vendor_invoice_lines
        WHERE purchase_order_line_id IN (SELECT id FROM lines)
      UNION SELECT id FROM procurement.vendor_invoices WHERE inbound_shipment_id IN (SELECT id FROM shipments)
    ), payments AS (
      SELECT ap_payment_id AS id FROM procurement.po_deposits WHERE purchase_order_id=${poId}
      UNION SELECT ap_payment_id FROM procurement.ap_payment_allocations WHERE vendor_invoice_id IN (SELECT id FROM bills)
    )
    SELECT DISTINCT 'shipment' AS source, link.id, s.status, NULL::integer AS quantity
      FROM shipments link LEFT JOIN procurement.inbound_shipments s ON s.id=link.id
    UNION ALL SELECT 'receipt', ro.id, ro.status, NULL FROM procurement.receiving_orders ro
      WHERE ro.purchase_order_id=${poId} OR EXISTS (
        SELECT 1 FROM procurement.receiving_lines rl WHERE rl.receiving_order_id=ro.id
        AND rl.purchase_order_line_id IN (SELECT id FROM lines))
    UNION ALL SELECT 'posting', pr.id, NULL, pr.qty_received FROM procurement.po_receipts pr
      WHERE pr.purchase_order_id=${poId} OR pr.purchase_order_line_id IN (SELECT id FROM lines)
    UNION ALL SELECT 'invoice', b.id, i.status, NULL FROM bills b LEFT JOIN procurement.vendor_invoices i ON i.id=b.id
    UNION ALL SELECT 'payment', a.id, p.status, NULL FROM payments a LEFT JOIN procurement.ap_payments p ON p.id=a.id
    ORDER BY source,id`);
  return z.array(evidence).parse(rows.rows);
}
