import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyShipmentChargeRevision, readShipmentChargeRevisionSource, refreshShipmentChargeRevision } from "../../application/shipment-charge-revision.service";
import type { AmendmentTransaction } from "../../infrastructure/po-quantity-amendment.repository";
import type { ShipmentRevisionCharge } from "@shared/procurement/shipment-charge-revision";
import { createFlowCostHarness, FLOW_ACTOR, FLOW_AT, seedFlowMasterData, type FlowCostHarness } from "./procurement-flow-cost.fixture";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const run = url && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;
const shipmentId = 7;
const invoiceId = 8;
const vendorId = 6;
const base: ShipmentRevisionCharge = {
  chargeId: 21, invoiceLineId: 31, costType: "freight", amountCents: 5000, allocationMethod: "by_volume",
  performedByName: "Controlled product supplier", description: "Carrier fee", invoiceDate: "2026-03-01",
};
const reduction: ShipmentRevisionCharge = {
  ...base, chargeId: null, invoiceLineId: null, amountCents: -101, costType: "dimensions_adjustment", description: "Volume corrected",
};

run.sequential("reviewed shipment charges in a shared AP transaction", () => {
  let fixture: FlowCostHarness;
  const query = (text: string) => fixture.pool.query(text);
  beforeEach(async () => {
    fixture = await createFlowCostHarness(url!);
    await seedFlowMasterData(fixture);
    await query(`
      INSERT INTO procurement.inbound_shipments(id,shipment_number,status,allocation_method_default,actual_total_cost_cents)
        VALUES(7,'S-TEST','delivered','by_volume',5000);
      INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,product_variant_id,qty_shipped,carton_count,length_cm,width_cm,height_cm)
        VALUES(11,7,200,10,1,20,30,20),(12,7,202,15,1,20,30,20);
      INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,inbound_shipment_id,invoiced_amount_cents,
        balance_cents,approved_by,approved_at) VALUES(8,'CARRIER-TEST',6,'approved',7,5000,5000,'controlled-procurement-flow','2026-03-01');
      INSERT INTO procurement.inbound_freight_costs(id,inbound_shipment_id,vendor_id,performed_by_name,cost_type,allocation_method,
        vendor_invoice_id,estimated_cents,actual_cents) VALUES(21,7,5,'Controlled product supplier','freight','by_volume',8,5000,5000);
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,freight_cost_id,qty_invoiced,unit_cost_cents,
        unit_cost_mills,line_total_cents,match_status) VALUES(31,8,1,21,1,5000,500000,5000,'matched');
      INSERT INTO procurement.inbound_freight_allocations(shipment_cost_id,inbound_shipment_line_id,allocated_cents)
        VALUES(21,11,2800),(21,12,2200)`);
  });
  afterEach(async () => { await fixture?.dispose(); });

  async function linkPurchaseLines() {
    await query(`
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,physical_status,warehouse_id,currency,total_cents,subtotal_cents)
        VALUES(10,'PO-10',5,'sent','sent',1,'USD',8000,8000);
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,product_variant_id,order_qty,
        unit_cost_cents,unit_cost_mills,total_product_cost_cents,packaging_cost_cents,line_total_cents)
        VALUES(41,10,1,100,200,10,200,20000,2000,0,2000),(42,10,2,101,202,15,400,40000,6000,0,6000);
      UPDATE procurement.inbound_shipment_lines SET purchase_order_id=10,purchase_order_line_id=id+30`);
  }

  function revise(signedAmount = -101, original: ShipmentRevisionCharge = base) {
    return fixture.database.transaction(async (tx: AmendmentTransaction) => {
      const source = await readShipmentChargeRevisionSource(tx, shipmentId, invoiceId);
      const applied = await applyShipmentChargeRevision(tx, source, {
        invoiceId, vendorId, actorId: FLOW_ACTOR, at: FLOW_AT, reason: "Correct measured volume",
        charges: [original, reduction],
      });
      // Stand in for the AP owner of the other side of the same transaction.
      await tx.execute(sql`INSERT INTO procurement.vendor_invoice_lines(vendor_invoice_id,line_number,freight_cost_id,
        qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents,match_status)
        VALUES(8,2,${applied.chargeIds[1]},1,${signedAmount},${(BigInt(signedAmount) * BigInt(100)).toString()},${signedAmount},'matched')`);
      await tx.execute(sql`UPDATE procurement.vendor_invoices SET invoiced_amount_cents=${5000 + signedAmount},balance_cents=${5000 + signedAmount} WHERE id=8`);
      return refreshShipmentChargeRevision(tx, source, applied, fixture.shipment);
    }, { isolationLevel: "serializable" });
  }
  const amounts = async () => (await query(`SELECT a.inbound_shipment_line_id AS id,a.allocated_cents::int AS amount
    FROM procurement.inbound_freight_allocations a ORDER BY a.shipment_cost_id DESC,a.inbound_shipment_line_id`)).rows;

  it("retains unchanged unlinked splits and changes the payee without losing the performer", async () => {
    expect(await revise()).toMatchObject({ state: "shipment_only", retainedChargeIds: [21],
      previousTotalCents: 5000, totalCents: 4899, allocatedCents: 4899, lineCount: 2 });
    expect(await amounts()).toEqual([{ id: 11, amount: 2800 }, { id: 12, amount: 2200 },
      { id: 11, amount: -51 }, { id: 12, amount: -50 }]);
    expect((await query("SELECT vendor_id,performed_by_vendor_id,performed_by_name,estimated_cents::int AS old FROM procurement.inbound_freight_costs WHERE id=21")).rows)
      .toEqual([{ vendor_id: 6, performed_by_vendor_id: 5, performed_by_name: "Controlled product supplier", old: 5000 }]);
    expect((await query("SELECT qty_shipped,allocated_cost_cents::int AS allocated FROM procurement.inbound_shipment_lines ORDER BY id")).rows)
      .toEqual([{ qty_shipped: 10, allocated: 2749 }, { qty_shipped: 15, allocated: 2150 }]);
  });

  it("does not erase a billed historical value split when a later allocation has no PO denominator", async () => {
    await query("UPDATE procurement.inbound_freight_costs SET allocation_method='by_value' WHERE id=21");
    const before = await amounts();
    await expect(fixture.shipment.runAllocation(shipmentId, FLOW_ACTOR)).rejects.toMatchObject({
      details: { code: "SHIPMENT_BILLED_SPLIT_PROTECTED" },
    });
    expect(await amounts()).toEqual(before);
  });

  it("uses the same exact writer on linked shipments and leaves unposted stock alone", async () => {
    await linkPurchaseLines();
    expect(await revise()).toMatchObject({ state: "pending_finalization", retainedChargeIds: [], allocatedCents: 4899 });
    expect(await amounts()).toEqual([{ id: 11, amount: 2500 }, { id: 12, amount: 2500 },
      { id: 11, amount: -51 }, { id: 12, amount: -50 }]);
    expect((await query("SELECT id FROM inventory.inventory_lots")).rows).toEqual([]);
  });

  it("keeps prior snapshots until separate finalization, then reconciles exact signed shares", async () => {
    await linkPurchaseLines();
    await query("UPDATE procurement.inbound_shipments SET status='costing' WHERE id=7");
    await fixture.shipment.finalizeAllocations(shipmentId, FLOW_ACTOR);
    const snapshots = async () => (await query("SELECT freight_allocated_cents::int AS freight FROM procurement.landed_cost_snapshots ORDER BY inbound_shipment_line_id")).rows;
    expect(await snapshots()).toEqual([{ freight: 2500 }, { freight: 2500 }]);
    expect(await revise()).toMatchObject({ state: "review_required", allocatedCents: 4899, issues: [
      expect.stringContaining("Inventory and historical costs remain unchanged"), expect.stringContaining("Finalize the updated"),
    ] });
    expect(await snapshots()).toEqual([{ freight: 2500 }, { freight: 2500 }]);
    // Finalization owns revision 1. Holding provisional costs appends revision 2 without rewriting it.
    expect((await query("SELECT revision,count(*)::int AS n FROM procurement.cost_source_revisions WHERE component='landed' GROUP BY revision ORDER BY revision")).rows)
      .toEqual([{ revision: 1, n: 2 }, { revision: 2, n: 2 }]);
    await fixture.shipment.finalizeAllocations(shipmentId, FLOW_ACTOR);
    expect(await snapshots()).toEqual([{ freight: 2449 }, { freight: 2450 }]);
    const { prepareShipmentCostRevisions } = await import("../../application/shipment-cost-revisions");
    const evidence = await fixture.database.transaction(tx => prepareShipmentCostRevisions(tx, shipmentId));
    expect(evidence.issues).toEqual([]);
    expect(evidence.proposals.map(row => row.input.evidence)).toEqual(["confirmed", "confirmed"]);
  });

  it("cannot use a shipment-only split once stock or receiving history exists", async () => {
    await query("INSERT INTO procurement.receiving_orders(receipt_number,inbound_shipment_id,status) VALUES ('R',7,'open')");
    await expect(revise()).rejects.toMatchObject({ code: "SHIPMENT_REVISION_SOURCE" });
  });

  it("rolls back all changes when the bill reduction differs from the signed charge", async () => {
    const before = await amounts();
    await expect(revise(-102)).rejects.toMatchObject({ details: { code: "SIGNED_LANDED_CREDIT_REVIEW" } });
    expect(await amounts()).toEqual(before);
    expect((await query("SELECT id,vendor_id FROM procurement.inbound_freight_costs")).rows).toEqual([{ id: 21, vendor_id: 5 }]);
  });

  it("rejects an unsigned credit and a credit in a different cost component", async () => {
    await query("UPDATE procurement.vendor_invoices SET approved_by=NULL WHERE id=8");
    await expect(revise()).rejects.toMatchObject({ details: { code: "SIGNED_LANDED_CREDIT_REVIEW" } });
    await linkPurchaseLines();
    await query("UPDATE procurement.vendor_invoices SET approved_by='controlled-procurement-flow' WHERE id=8");
    await query("UPDATE procurement.inbound_freight_costs SET cost_type='insurance' WHERE id=21");
    await expect(revise(-101, { ...base, costType: "insurance" })).rejects.toMatchObject({ details: { code: "SHIPMENT_REVISION_NEGATIVE" } });
  });

  it("rolls back a silently skipped allocation before approving the bill", async () => {
    const before = await amounts();
    await query(`CREATE FUNCTION procurement.skip_share() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RETURN NULL; END; $$;
      CREATE TRIGGER skip_share BEFORE INSERT ON procurement.inbound_freight_allocations
        FOR EACH ROW EXECUTE FUNCTION procurement.skip_share()`);
    await expect(revise()).rejects.toMatchObject({ code: "SHIPMENT_REVISION_SPLIT" });
    expect(await amounts()).toEqual(before);
    expect((await query("SELECT id,vendor_id FROM procurement.inbound_freight_costs")).rows).toEqual([{ id: 21, vendor_id: 5 }]);
  });

  it("rejects ambiguous historical shares, missing measurements and partial PO links", async () => {
    await query("DELETE FROM procurement.inbound_freight_allocations WHERE inbound_shipment_line_id=11");
    await expect(revise()).rejects.toMatchObject({ code: "SHIPMENT_REVISION_SPLIT" });
    await linkPurchaseLines();
    await query("UPDATE procurement.inbound_shipment_lines SET width_cm=NULL WHERE id=11");
    await expect(revise()).rejects.toMatchObject({ code: "SHIPMENT_REVISION_BASIS" });
    await query("UPDATE procurement.inbound_shipment_lines SET purchase_order_line_id=NULL WHERE id=11");
    await expect(revise()).rejects.toMatchObject({ code: "SHIPMENT_REVISION_SOURCE" });
  });
});
