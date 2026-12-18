import type pg from "pg";
import { invoiceComparisonLines } from "@shared/procurement/__tests__/invoice-line-comparison.fixture";
import { millsToCents } from "@shared/utils/money";

/** Share the exact purchase, invoice and wire across invoice details and the editor's HTTP read. */
export async function seedInvoiceLineComparison(pool: pg.Pool, scenario: "original" | "stale_product_rate" = "original") {
  const fixture = await pool.connect();
  try {
    await fixture.query("BEGIN");
    await fixture.query(`
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,physical_status,total_cents,subtotal_cents,line_count,received_line_count)
        VALUES(30,'CLOSED-PO',5,'closed','received',6600725,6600725,11,11);
      INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,invoiced_amount_cents,paid_amount_cents,balance_cents)
        VALUES(90,'PARTIAL-BILL',5,'partially_paid',6689475,6020100,669375);
      INSERT INTO procurement.vendor_invoice_po_links(id,vendor_invoice_id,purchase_order_id) VALUES(91,90,30);
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents)
        VALUES(92,'ORIGINAL-WIRE',5,'2026-05-01','wire',6020100);
      INSERT INTO procurement.ap_payment_allocations(id,ap_payment_id,vendor_invoice_id,applied_amount_cents) VALUES(93,92,90,6020100)
    `);
    for (const item of invoiceComparisonLines) {
      const id = 100 + item.lineNumber;
      await fixture.query(`INSERT INTO procurement.purchase_order_lines(
        id,purchase_order_id,line_number,sku,product_name,order_qty,received_qty,unit_cost_mills,unit_cost_cents,
        total_product_cost_cents,packaging_cost_cents,line_total_cents,status)
        VALUES($1,30,$2,$3,$4,$5,$5,$6,$7,$8,$9,$10,'received')`,
      [id, item.lineNumber, item.sku, item.productName, item.qty, item.rateMills, millsToCents(item.rateMills),
        item.productCents, item.packagingCents, item.totalCents]);
      await fixture.query(`INSERT INTO procurement.vendor_invoice_lines(
        id,vendor_invoice_id,purchase_order_line_id,line_number,product_name,qty_invoiced,unit_cost_mills,unit_cost_cents,line_total_cents)
        VALUES($1,90,$2,$3,$4,$5,$6,$7,$8)`,
      [200 + item.lineNumber, id, item.lineNumber, item.productName, item.qty, item.billedRateMills, millsToCents(item.billedRateMills), item.billedCents]);
    }
    if (scenario === "stale_product_rate") {
      // Reproduce a legacy operator edit: goods and invoice totals now agree
      // with the PO, but line 8 still carries the old four-place rate.
      await fixture.query(`
        UPDATE procurement.vendor_invoice_lines
           SET line_total_cents=1250000, match_status='price_discrepancy',
               cost_component_evidence='{"contractVersion":1,"source":"operator_review","packagingTreatment":"included_in_product","productMills":125000000,"packagingMills":0,"adjustmentMills":0}'::jsonb
         WHERE id=208 AND vendor_invoice_id=90 AND line_number=8;
        UPDATE procurement.vendor_invoices
           SET invoiced_amount_cents=6600725, balance_cents=6600725-paid_amount_cents,
               approved_at='2026-05-01 10:00:00'
         WHERE id=90
      `);
    }
    await fixture.query("COMMIT");
  } catch (error) {
    await fixture.query("ROLLBACK");
    throw error;
  } finally { fixture.release(); }
  return { invoiceId: 90, matchedLineId: 202, varianceLineId: 208 };
}
