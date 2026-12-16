import { sql, type SQL } from "drizzle-orm";

/** AP owns match evidence. Pending is ignored by the AP variance queue,
 * so retain stronger existing exceptions and flag all other live lines for
 * a fresh quantity review, including payable and already paid invoices. */
export async function flagInvoicesForReceiptChange(tx: { execute(query: SQL): Promise<{ rows: unknown[] }> },
  purchaseLineId: number, acceptedPieces: number, at: Date) {
  const rows = await tx.execute(sql`
    UPDATE procurement.vendor_invoice_lines line
    SET qty_received=${acceptedPieces}, updated_at=${at},
        match_status=CASE WHEN line.match_status IN ('matched','pending') THEN 'qty_discrepancy' ELSE line.match_status END
    FROM procurement.vendor_invoices invoice
    WHERE line.purchase_order_line_id=${purchaseLineId} AND invoice.id=line.vendor_invoice_id
      AND invoice.status NOT IN ('void','voided','cancelled')
    RETURNING line.id`);
  return rows.rows.length > 0;
}
