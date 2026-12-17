import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readApCompletion } from "../../application/ap-completion";
import { createFlowCostHarness, seedFlowMasterData, FLOW_ACTOR, type FlowCostHarness } from "./procurement-flow-cost.fixture";

const database = process.env.ECHELON_TEST_DATABASE_URL;
const run = database && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;

run.sequential("AP completion from independent financial records", () => {
  let fixture: FlowCostHarness;
  const query = (text: string) => fixture.pool.query(text);
  const read = (ids = [10]) => fixture.database.transaction(tx => readApCompletion(tx, ids),
    { isolationLevel: "repeatable read", accessMode: "read only" });
  const order = async (id = 10) => (await read([id])).get(id)!;
  const codes = async (id = 10) => (await order(id)).issues.map(issue => issue.code);

  beforeEach(async () => {
    fixture = await createFlowCostHarness(database!);
    await seedFlowMasterData(fixture);
    for (const file of ["900000073000021680001_po_landed_cost_charges.sql", "900000051000019910001_ap_invoice_transition_reviews.sql"]) {
      await query(readFileSync("migrations/" + file, "utf8"));
    }
    await query(`
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,warehouse_id,currency)
        VALUES(10,'AP-CLOSE-1',5,'received',1,'USD'),(20,'AP-CLOSE-2',5,'received',1,'USD');
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,product_variant_id,order_qty,
        received_qty,unit_cost_cents,unit_cost_mills,total_product_cost_cents,line_total_cents,status)
        VALUES(21,10,1,100,200,100,100,200,20000,20000,20000,'received'),
              (22,20,1,101,202,50,50,200,20000,10000,10000,'received');
      INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,invoiced_amount_cents,paid_amount_cents,balance_cents,approved_at)
        VALUES(71,'BILL-A',5,'paid',20000,20000,0,'2026-12-01');
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,purchase_order_line_id,
        qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents,match_status,qty_received)
        VALUES(72,71,1,21,100,200,20000,20000,'matched',100);
      INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id,allocated_amount_cents) VALUES(71,10,20000);
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents)
        VALUES(91,'PAY-A',5,'2026-12-02','wire',20000);
      INSERT INTO procurement.ap_payment_allocations(ap_payment_id,vendor_invoice_id,applied_amount_cents) VALUES(91,71,20000)`);
  });
  afterEach(async () => fixture?.dispose());

  it("batches distinct orders without inheriting another order's evidence or trusting paid caches", async () => {
    await query("UPDATE procurement.purchase_orders SET financial_status='paid',paid_total_cents=20000");
    const batch = await read([20, 10, 20, 900]);
    expect([...batch.keys()]).toEqual([10, 20]);
    expect(batch.get(10)).toMatchObject({ state: "complete", issues: [], invoiceIds: [71], paymentIds: [91] });
    expect(batch.get(10)).toEqual(await order());
    expect(batch.get(20)).toMatchObject({ state: "open", issues: [{ code: "AP_UNBILLED_GOODS" }] });
    expect(batch.get(20)).toEqual(await order(20));
    expect((await read([])).size).toBe(0);
    await query("UPDATE procurement.ap_payments SET total_amount_cents=19999");
    expect(await codes()).toContain("AP_PAYMENT_OVERALLOCATED");
  });

  it("binds receipt corrections even after cash was paid, then rematches the corrected bill", async () => {
    const settled = await order();
    await query("UPDATE procurement.purchase_order_lines SET received_qty=90 WHERE id=21");
    expect(await codes()).toContain("AP_UNMATCHED_INVOICE");
    expect((await order()).version).not.toBe(settled.version);
    await query("UPDATE procurement.purchase_order_lines SET received_qty=101 WHERE id=21");
    expect(await codes()).toContain("AP_UNBILLED_GOODS");
    await query("UPDATE procurement.purchase_order_lines SET received_qty=100 WHERE id=21");
    expect(await order()).toEqual(settled);
    await query("UPDATE procurement.vendor_invoices SET status='disputed' WHERE id=71");
    expect(await codes()).toContain("AP_DISPUTED");
  });

  it("does not close on an unapplied advance, a supplier mismatch or an advance used by another order", async () => {
    await query(`
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents)
        VALUES(92,'ADVANCE-A',5,'2026-12-02','wire',6000);
      INSERT INTO procurement.po_deposits(purchase_order_id,ap_payment_id) VALUES(10,92)`);
    expect(await codes()).toContain("AP_ADVANCE_AVAILABLE");
    await query("UPDATE procurement.ap_payments SET vendor_id=6 WHERE id=92");
    expect(await codes()).toContain("AP_ADVANCE_SOURCE_INVALID");
    await query("UPDATE procurement.ap_payments SET status='voided' WHERE id=92");
    expect((await order()).state).toBe("complete");
    await query("INSERT INTO procurement.po_deposits(purchase_order_id,ap_payment_id) VALUES(20,91)");
    expect(await codes(20)).toContain("AP_ADVANCE_SOURCE_INVALID");
    expect(await codes()).toContain("PO_ADVANCE_OWNERSHIP_INVALID");
  });

  it("rejects ambiguous shared cash then attributes a fully paid bill by owned lines only", async () => {
    await query(`
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,purchase_order_line_id,qty_invoiced,
        unit_cost_cents,unit_cost_mills,line_total_cents) VALUES(73,71,2,22,50,200,20000,10000);
      INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id,allocated_amount_cents) VALUES(71,20,10000);
      UPDATE procurement.vendor_invoices SET invoiced_amount_cents=30000,balance_cents=10000,status='partially_paid'`);
    expect(await codes()).toContain("PO_SHARED_INVOICE_PARTIAL_PAYMENT");
    expect(await codes(20)).toContain("PO_SHARED_INVOICE_PARTIAL_PAYMENT");
    await query(`
      UPDATE procurement.ap_payments SET total_amount_cents=30000;
      UPDATE procurement.ap_payment_allocations SET applied_amount_cents=30000;
      UPDATE procurement.vendor_invoices SET paid_amount_cents=30000,balance_cents=0,status='paid'`);
    const batch = await read([10, 20]);
    expect(batch.get(10)).toMatchObject({ state: "complete", workflow: { evidence: { paidAmountCents: 20000 } } });
    expect(batch.get(20)).toMatchObject({ state: "complete", workflow: { evidence: { paidAmountCents: 10000 } } });
  });

  it("keeps draft, available and reversed supplier credits open and rejects overapplication", async () => {
    await query(`
      INSERT INTO procurement.supplier_credits(id,source_invoice_id,vendor_id,source_snapshot,supplier_reference,
        credit_calendar_date,total_amount_cents,status,version,reason,created_by,created_at)
        VALUES(81,71,5,'{}','SUP-CREDIT-A','2026-12-04',1000,'draft',1,'Supplier adjustment','${FLOW_ACTOR}','2026-12-04');
      INSERT INTO procurement.supplier_credit_lines(id,supplier_credit_id,invoice_line_id,amount_cents,source_key,disposition,created_at)
        VALUES(82,81,72,1000,'price_reduction:product','{"kind":"price_reduction","component":"product"}','2026-12-04')`);
    expect(await codes()).toContain("AP_CREDIT_DRAFT");
    await query("UPDATE procurement.supplier_credits SET status='approved'");
    expect(await codes()).toContain("AP_CREDIT_AVAILABLE");
    await query(`
      UPDATE procurement.ap_payments SET total_amount_cents=19000;
      UPDATE procurement.ap_payment_allocations SET applied_amount_cents=19000;
      UPDATE procurement.vendor_invoices SET paid_amount_cents=19000,credited_amount_cents=1000;
      INSERT INTO procurement.supplier_credit_applications(id,supplier_credit_id,vendor_invoice_id,applied_amount_cents,actor_id,recorded_at,reason)
        VALUES(83,81,71,1000,'${FLOW_ACTOR}','2026-12-05','Settle supplier bill')`);
    expect(await order()).toMatchObject({ state: "complete", creditIds: [81] });
    await query("UPDATE procurement.supplier_credit_applications SET applied_amount_cents=1100");
    expect(await codes()).toContain("SUPPLIER_CREDIT_OVERAPPLIED");
    await query(`
      UPDATE procurement.supplier_credit_applications SET applied_amount_cents=1000;
      INSERT INTO procurement.supplier_credit_application_reversals(application_id,actor_id,recorded_at,reason)
        VALUES(83,'${FLOW_ACTOR}','2026-12-06','Correct application')`);
    expect(await codes()).toEqual(expect.arrayContaining(["AP_CREDIT_AVAILABLE", "AP_SETTLEMENT_MISMATCH"]));
  });

  it("discovers freight without a PO header link, including lost pointers, partial cash and a direct charge", async () => {
    await query(`
      INSERT INTO procurement.inbound_shipments(id,shipment_number,status) VALUES(1,'SHIP-1','closed');
      INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,product_variant_id,qty_shipped)
        VALUES(11,1,10,21,200,100);
      INSERT INTO procurement.inbound_freight_costs(id,inbound_shipment_id,vendor_id,cost_type,actual_cents,currency)
        VALUES(31,1,6,'freight',5000,'USD')`);
    expect(await codes()).toContain("AP_CHARGE_UNBILLED");
    await query(`
      INSERT INTO procurement.vendor_invoices(id,invoice_number,inbound_shipment_id,vendor_id,status,invoiced_amount_cents,balance_cents)
        VALUES(74,'FREIGHT-A',1,6,'approved',5000,5000);
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,freight_cost_id,qty_invoiced,unit_cost_cents,line_total_cents)
        VALUES(75,74,1,31,1,5000,5000)`);
    expect((await order()).state).toBe("review_required");
    await query("UPDATE procurement.inbound_freight_costs SET vendor_invoice_id=74");
    expect(await codes()).toContain("AP_INVOICE_OPEN");
    await query(`
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents)
        VALUES(93,'CARRIER',6,'2026-12-06','wire',5000);
      INSERT INTO procurement.ap_payment_allocations(ap_payment_id,vendor_invoice_id,applied_amount_cents) VALUES(93,74,5000);
      UPDATE procurement.vendor_invoices SET paid_amount_cents=5000,balance_cents=0,status='paid' WHERE id=74`);
    expect(await order()).toMatchObject({ state: "complete", invoiceIds: [71, 74], workflow: { evidence: { paidAmountCents: 20000 } } });
    // Legacy cash can point to an unrelated PO's deposit even when this
    // shipment bill is otherwise paid exactly. There is no approved PO share.
    await query("INSERT INTO procurement.po_deposits(purchase_order_id,ap_payment_id) VALUES(20,93)");
    expect(await codes()).toContain("AP_ADVANCE_SOURCE_INVALID");
    await query("DELETE FROM procurement.po_deposits WHERE ap_payment_id=93");
    await query("UPDATE procurement.inbound_freight_costs SET actual_cents=4999");
    expect(await codes()).toContain("AP_CHARGE_DIFFERENCE");
    await query("INSERT INTO procurement.po_landed_costs(purchase_order_id,vendor_id,cost_type,amount_cents) VALUES(10,6,'freight',100)");
    expect(await codes()).toContain("AP_CHARGE_UNBILLED");
  });

  it("blocks every linked PO for a legacy carrier bill with only shipment and reverse charge links", async () => {
    await query(`
      INSERT INTO procurement.inbound_shipments(id,shipment_number,status) VALUES(1,'SHIP-MULTIPLE','closed');
      INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,product_variant_id,qty_shipped)
        VALUES(11,1,10,21,200,100),(12,1,20,22,202,50);
      INSERT INTO procurement.vendor_invoices(id,invoice_number,inbound_shipment_id,vendor_id,status,
        invoiced_amount_cents,balance_cents,paid_amount_cents) VALUES(74,'FREIGHT-LEGACY',1,6,'paid',6000,0,6000);
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,freight_cost_id,qty_invoiced,unit_cost_cents,line_total_cents)
        VALUES(75,74,1,NULL,1,6000,6000);
      INSERT INTO procurement.inbound_freight_costs(id,inbound_shipment_id,vendor_id,cost_type,actual_cents,currency,vendor_invoice_id)
        SELECT n,1,6,'freight',1000,'USD',74 FROM generate_series(31,36) AS n;
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents)
        VALUES(93,'LEGACY-CARRIER',6,'2026-12-06','wire',5999);
      INSERT INTO procurement.ap_payment_allocations(ap_payment_id,vendor_invoice_id,applied_amount_cents) VALUES(93,74,5999)`);
    const batch = await read([10, 20]);
    for (const id of [10, 20]) {
      const po = batch.get(id)!;
      expect(po).toEqual(await order(id));
      expect(po.state).toBe("review_required");
      expect(po.invoiceIds).toContain(74);
      expect(po.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ invoiceId: 74, code: "AP_SETTLEMENT_MISMATCH" }),
        expect.objectContaining({ invoiceId: 74, code: "AP_FREIGHT_INVOICE_UNASSIGNED" }),
      ]));
    }
    // Settlement repair alone cannot invent a charge-level allocation.
    await query(`
      UPDATE procurement.ap_payments SET total_amount_cents=6000 WHERE id=93;
      UPDATE procurement.ap_payment_allocations SET applied_amount_cents=6000 WHERE ap_payment_id=93`);
    expect(await codes()).not.toContain("AP_SETTLEMENT_MISMATCH");
    expect(await codes()).toContain("AP_FREIGHT_INVOICE_UNASSIGNED");
  });

  async function settleSecondOrder() {
    await query(`
      INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,invoiced_amount_cents,paid_amount_cents,balance_cents,approved_at)
        VALUES(81,'BILL-B',5,'paid',10000,10000,0,'2026-12-01');
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,purchase_order_line_id,
        qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents,match_status,qty_received)
        VALUES(82,81,1,22,50,200,20000,10000,'matched',50);
      INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id,allocated_amount_cents) VALUES(81,20,10000);
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents)
        VALUES(92,'PAY-B',5,'2026-12-02','wire',10000);
      INSERT INTO procurement.ap_payment_allocations(ap_payment_id,vendor_invoice_id,applied_amount_cents) VALUES(92,81,10000)`);
    expect((await order(20)).state).toBe("complete");
  }

  async function expectConflictOnBothOrders(invoiceId: number) {
    const batch = await read([20, 10]);
    for (const id of [10, 20]) {
      const single = await order(id);
      expect(single).toEqual(batch.get(id));
      expect(single.state).toBe("review_required");
      expect(single.issues).toContainEqual(expect.objectContaining({ code: "AP_INVOICE_CLAIM_CONFLICT", invoiceId }));
    }
  }

  it("permits several direct charges for one PO but rejects the same paid invoice claimed on a second PO", async () => {
    await settleSecondOrder();
    await query(`
      INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,invoiced_amount_cents,paid_amount_cents,balance_cents)
        VALUES(74,'DIRECT',6,'paid',5000,5000,0);
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents)
        VALUES(93,'PAY-DIRECT',6,'2026-12-06','wire',5000);
      INSERT INTO procurement.ap_payment_allocations(ap_payment_id,vendor_invoice_id,applied_amount_cents) VALUES(93,74,5000);
      INSERT INTO procurement.po_landed_costs(purchase_order_id,vendor_id,cost_type,amount_cents,vendor_invoice_id)
        VALUES(10,6,'duty',3000,74),(10,6,'freight',2000,74)`);
    const before = await order();
    expect(before.state).toBe("complete");
    await query(`INSERT INTO procurement.po_landed_costs(purchase_order_id,vendor_id,cost_type,amount_cents,vendor_invoice_id)
      VALUES(20,6,'freight',5000,74)`);
    await expectConflictOnBothOrders(74);
    expect((await order()).version).not.toBe(before.version);
  });

  it("rejects using one PO's paid merchandise invoice to settle another PO's direct charge", async () => {
    await settleSecondOrder();
    await query(`INSERT INTO procurement.po_landed_costs(purchase_order_id,vendor_id,cost_type,amount_cents,vendor_invoice_id)
      VALUES(20,5,'freight',20000,71)`);
    await expectConflictOnBothOrders(71);
    await query("DELETE FROM procurement.vendor_invoice_po_links WHERE vendor_invoice_id=71");
    await expectConflictOnBothOrders(71);
  });

  it("checks a shipment bill against out-of-scope claims without double-counting a shared shipment", async () => {
    await settleSecondOrder();
    await query(`
      INSERT INTO procurement.inbound_shipments(id,shipment_number,status) VALUES(1,'SHIP-1','closed');
      INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,product_variant_id,qty_shipped)
        VALUES(11,1,10,21,200,100);
      INSERT INTO procurement.vendor_invoices(id,invoice_number,inbound_shipment_id,vendor_id,status,invoiced_amount_cents,paid_amount_cents,balance_cents)
        VALUES(74,'FREIGHT-A',1,6,'paid',5000,5000,0);
      INSERT INTO procurement.inbound_freight_costs(id,inbound_shipment_id,vendor_id,cost_type,actual_cents,currency,vendor_invoice_id)
        VALUES(31,1,6,'freight',5000,'USD',74);
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,freight_cost_id,qty_invoiced,unit_cost_cents,line_total_cents)
        VALUES(75,74,1,31,1,5000,5000);
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents)
        VALUES(93,'PAY-FREIGHT',6,'2026-12-06','wire',5000);
      INSERT INTO procurement.ap_payment_allocations(ap_payment_id,vendor_invoice_id,applied_amount_cents) VALUES(93,74,5000)`);
    expect((await order()).state).toBe("complete");
    await query(`INSERT INTO procurement.po_landed_costs(purchase_order_id,vendor_id,cost_type,amount_cents,vendor_invoice_id)
      VALUES(20,6,'freight',5000,74)`);
    await expectConflictOnBothOrders(74);
    await query(`DELETE FROM procurement.po_landed_costs WHERE vendor_invoice_id=74;
      INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,product_variant_id,qty_shipped)
        VALUES(12,1,20,22,202,50)`);
    for (const id of [10, 20]) expect((await order(id)).state).toBe("complete");
    await query(`
      DELETE FROM procurement.inbound_shipment_lines WHERE id=12;
      INSERT INTO procurement.inbound_shipments(id,shipment_number,status) VALUES(2,'SHIP-2','closed');
      INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,product_variant_id,qty_shipped)
        VALUES(13,2,20,22,202,50);
      INSERT INTO procurement.inbound_freight_costs(id,inbound_shipment_id,vendor_id,cost_type,actual_cents,currency,vendor_invoice_id)
        VALUES(32,2,6,'freight',5000,'USD',74)`);
    await expectConflictOnBothOrders(74);
    await query("UPDATE procurement.inbound_freight_costs SET vendor_invoice_id=71,vendor_id=5,actual_cents=20000 WHERE id=32");
    await expectConflictOnBothOrders(71);
  });

  it("uses one repeatable snapshot during concurrent dispute, then revises the next result", async () => {
    const first = await fixture.database.transaction(async tx => {
      const before = (await readApCompletion(tx, [10])).get(10)!;
      await query("UPDATE procurement.vendor_invoices SET status='disputed' WHERE id=71");
      expect((await readApCompletion(tx, [10])).get(10)).toEqual(before);
      return before;
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    expect(first.state).toBe("complete");
    const next = await order();
    expect(next.state).toBe("review_required");
    expect(next.version).not.toBe(first.version);
  });
});
