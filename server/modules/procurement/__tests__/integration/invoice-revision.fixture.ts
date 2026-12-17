import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Pool } from "pg";
import type { FlowCostHarness } from "./procurement-flow-cost.fixture";

const migration = (name: string) => readFileSync(resolve(process.cwd(), "migrations", name), "utf8");

/** Historical shape and exact amounts of invoice #8, with fictitious parties,
 * references and distribution across 23 unlinked lines. Establish old data
 * before applying the subsequent AP application and unit-price protections. */
export async function seedRevisionCase(fixture: FlowCostHarness) {
  const { pool } = fixture;
  await pool.query(`
    UPDATE identity.auth_roles SET name='Administrator', is_system=1 WHERE id=1;
    INSERT INTO identity.auth_permissions(id,resource,action,category) VALUES
      (82,'purchasing','approve','purchasing'),(83,'purchasing','view','purchasing');
    INSERT INTO identity.auth_role_permissions(role_id,permission_id) VALUES(1,82),(1,83);
    INSERT INTO identity.users(id,username,password,role,active) VALUES('agent:ap','agent:ap','fixture-only','picker',1);
    INSERT INTO identity.auth_user_roles(user_id,role_id) VALUES('agent:ap',1);
    CREATE UNIQUE INDEX ap_payments_payment_number_active_uidx ON procurement.ap_payments(payment_number) WHERE voided_at IS NULL`);
  await insertLegacyShipmentBill(pool);
  for (const name of ["900000016000018570001_ap_payment_balance_completion.sql",
    "900000017000018610001_supplier_credit_completion.sql"]) {
    await pool.query(migration(name));
  }
  await installRevisionProtections(pool);
}

export async function insertLegacyShipmentBill(pool: Pool) {
  await pool.query(`
    INSERT INTO procurement.vendors(id,code,name) VALUES(7,'UAT-BROKER','Broker'),(8,'UAT-INSURER','Insurer');
    INSERT INTO procurement.inbound_shipments(id,shipment_number,status,allocation_method_default,actual_total_cost_cents)
      VALUES(7,'UAT-SHIPPING','delivered','by_volume',1292834);
    INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,product_variant_id,qty_shipped,carton_count,length_cm,width_cm,height_cm)
      SELECT n,7,(SELECT min(id) FROM catalog.product_variants),100*n,n,30,25,18 FROM generate_series(1,23) AS n;
    INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,inbound_shipment_id,invoiced_amount_cents,
      paid_amount_cents,balance_cents,approved_at)
      VALUES(8,'UAT-SHIPPING',6,'paid',7,530811,1261268,0,'2026-03-04');
    INSERT INTO procurement.inbound_freight_costs(id,inbound_shipment_id,vendor_id,performed_by_name,cost_type,allocation_method,
      vendor_invoice_id,estimated_cents,actual_cents,description,invoice_date)
      VALUES(6,7,5,'Carrier','freight',NULL,8,465858,465858,'Freight','2026-01-20'),
        (7,7,8,'Insurer','insurance','by_value',8,11112,11112,'Insurance','2026-01-20'),
        (8,7,7,'Broker','brokerage','by_line_count',8,17500,17500,'Brokerage','2026-01-20'),
        (9,7,5,'Carrier','dimensions_adjustment',NULL,8,37996,37996,'Rate increase','2026-02-03'),
        (10,7,5,'Carrier','freight',NULL,8,-9500,-9500,'Seller promotion','2026-01-20'),
        (11,7,6,'Controlled freight supplier','platform_fee',NULL,8,7845,7845,'Platform fee','2026-01-20'),
        (67,7,7,'Broker','duty','by_value',NULL,762023,762023,'Duty','2026-03-27');
    INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,product_name,qty_invoiced,unit_cost_cents,
      line_total_cents,match_status)
      SELECT id+31,8,id-5,replace(cost_type,'_',' '),1,actual_cents,actual_cents,'matched'
      FROM procurement.inbound_freight_costs WHERE vendor_invoice_id=8;
    INSERT INTO procurement.inbound_freight_allocations(shipment_cost_id,inbound_shipment_line_id,allocated_cents)
      SELECT c.id,l.id,c.actual_cents / 23 + CASE WHEN l.id=1 THEN c.actual_cents % 23 ELSE 0 END
      FROM procurement.inbound_freight_costs c CROSS JOIN procurement.inbound_shipment_lines l
      WHERE c.inbound_shipment_id=7 AND l.inbound_shipment_id=7;
    UPDATE procurement.inbound_shipment_lines l SET allocated_cost_cents=(
      SELECT SUM(allocated_cents) FROM procurement.inbound_freight_allocations a WHERE a.inbound_shipment_line_id=l.id) WHERE l.inbound_shipment_id=7;
    INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents,reference_number)
      VALUES(5,'UAT-WIRE-1',6,'2026-03-04','wire',499245,'UAT-RETAINED-REFERENCE'),(101,'UAT-WIRE-2',6,'2026-03-27','wire',762023,NULL);
    INSERT INTO procurement.ap_payment_allocations(id,ap_payment_id,vendor_invoice_id,applied_amount_cents)
      VALUES(5,5,8,499245),(101,101,8,762023);
    -- Explicit historical IDs do not advance the identity sequences.
    SELECT setval(pg_get_serial_sequence('procurement.ap_payments','id'),max(id)) FROM procurement.ap_payments;
    SELECT setval(pg_get_serial_sequence('procurement.ap_payment_allocations','id'),max(id)) FROM procurement.ap_payment_allocations;
    SELECT setval(pg_get_serial_sequence('procurement.vendor_invoice_lines','id'),max(id)) FROM procurement.vendor_invoice_lines;
    SELECT setval(pg_get_serial_sequence('procurement.inbound_freight_costs','id'),max(id)) FROM procurement.inbound_freight_costs`);
}

export async function installRevisionProtections(pool: Pool) {
  for (const name of ["0620_vendor_invoice_unit_cost_mills_repair.sql",
    "900000013000018460001_shipment_invoice_ownership_guard.sql", "900000089000022260001_ap_invoice_revisions.sql"]) {
    try { await pool.query(migration(name)); }
    catch (cause) { throw new Error("Failed to install " + name, { cause }); }
  }
}
