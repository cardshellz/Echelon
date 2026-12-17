import { sql } from "drizzle-orm";
import { costInteger, type CostEvidenceTransaction } from "../../inventory/cost-evidence.repository.api";

/** The graph, PO and invoice have been locked by the settlement command.
 * Use a guarded set update and verify cardinality before any revision. */
export async function attachDirectChargeInvoice(
  tx: CostEvidenceTransaction, orderId: number, chargeIds: readonly number[],
  invoiceId: number, vendorId: number, at: Date,
): Promise<number[]> {
  const result = await tx.execute(sql`
    UPDATE procurement.po_landed_costs
    SET vendor_invoice_id=${invoiceId},vendor_id=${vendorId},updated_at=${at}
    WHERE purchase_order_id=${orderId} AND id=ANY(${sql.param(chargeIds)}::int[])
      AND vendor_invoice_id IS NULL AND (vendor_id IS NULL OR vendor_id=${vendorId})
    RETURNING id
  `);
  return result.rows.map(row => costInteger(row.id, "linked charge ID", 1)).sort((a, b) => a - b);
}

export async function readOrdersWithDirectInvoice(tx: CostEvidenceTransaction, invoiceId: number) {
  const result = await tx.execute(sql`
    SELECT DISTINCT purchase_order_id FROM procurement.po_landed_costs
    WHERE vendor_invoice_id=${invoiceId} ORDER BY purchase_order_id
  `);
  return result.rows.map(row => costInteger(row.purchase_order_id, "linked PO", 1));
}
