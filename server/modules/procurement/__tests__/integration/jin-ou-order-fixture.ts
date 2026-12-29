import type pg from "pg";
import { makeLines } from "../../../../../test/fixtures/jin-ou-order-status";

/** Synthetic goods, product and packaging splits shared with browser acceptance.
 * The captured amount is applied to the bill. No receipt, advance, dispatch,
 * or three-way match exception is pre-recorded. */
export async function seedJinOuOrder(pool: pg.Pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      INSERT INTO procurement.vendors(id,code,name,currency) VALUES (901,'JIN-OU','JIN OU HP CO LTD','USD');
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,warehouse_id,status,physical_status,financial_status,
        subtotal_cents,total_cents,line_count,invoiced_total_cents,paid_total_cents,outstanding_cents,
        created_by,approved_by,approved_at,updated_at)
        VALUES (1108,'PO-20261108-001',901,1,'approved','draft','partially_paid',
          3567580,3567580,12,3567580,1070274,2497306,
          'connected-receiver','connected-admin','2026-11-08 13:00:00','2026-11-08 14:00:00');
      INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,invoiced_amount_cents,
        paid_amount_cents,credited_amount_cents,balance_cents,invoice_date,received_date,due_date,approved_at,approved_by,created_by)
        VALUES (1108,'INV-20261108-001',901,'partially_paid',3567580,1070274,0,2497306,
          '2026-11-08','2026-11-08','2026-12-08','2026-11-08 13:30:00','connected-admin','connected-receiver');
      INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id,allocated_amount_cents)
        VALUES (1108,1108,3567580);
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents,status)
        VALUES (1108,'PAY-1108',901,'2026-11-08','wire',1070274,'completed');
      INSERT INTO procurement.ap_payment_allocations(ap_payment_id,vendor_invoice_id,applied_amount_cents)
        VALUES (1108,1108,1070274);
    `);
    for (const line of makeLines("before")) {
      const identity = [line.productId, line.sku, line.productName ?? line.sku];
      await client.query(`INSERT INTO catalog.products(id,sku,name) OVERRIDING SYSTEM VALUE VALUES ($1,$2,$3)`, identity);
      await client.query(`INSERT INTO catalog.product_variants(id,product_id,sku,name,uom_type,units_per_variant,is_base_unit)
        OVERRIDING SYSTEM VALUE VALUES ($1,$1,$2,$3,'piece',1,true)`, identity);
      await client.query(`
        INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,sku,order_qty,
          unit_cost_cents,unit_cost_mills,line_total_cents,total_product_cost_cents,packaging_cost_cents,product_name,
          product_variant_id,expected_receive_variant_id,expected_receive_units_per_variant,pricing_basis,pricing_source,quoted_unit_cost_mills)
        VALUES ($1,1108,$2,$3,$4,$5,($6::bigint+50)/100,$6,$7,$8,$9,$10,$3,$3,1,'per_piece','manual',$6)
      `, [110800 + line.id, line.lineNumber, line.productId, line.sku, line.orderQty, line.unitCostMills,
        line.lineTotalCents, line.totalProductCostCents, line.packagingCostCents, line.productName]);
    }
    await client.query(`
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,purchase_order_line_id,line_number,
        qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents,sku,product_name,qty_ordered,qty_received,
        product_variant_id,match_status,cost_component_evidence)
        SELECT id,1108,id,line_number,order_qty,unit_cost_cents,unit_cost_mills,line_total_cents,sku,product_name,
          order_qty,0,product_variant_id,'pending',jsonb_build_object(
            'contractVersion',1,'packagingTreatment','separate','source','purchase_order_import',
            'productMills',total_product_cost_cents*100,'packagingMills',packaging_cost_cents*100,'adjustmentMills',0)
        FROM procurement.purchase_order_lines WHERE purchase_order_id=1108
    `);
    await client.query("COMMIT");
    return { orderId: 1108, invoiceId: 1108 };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
