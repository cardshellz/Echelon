import { describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import type { QuantityLedgerTestContext } from "../../../inventory/__tests__/fixtures/quantity-ledger-database";
import type { ReceivingService } from "../../application/receiving.service";

export function registerReceiptAdmissionCases(fixture: {
  context(): QuantityLedgerTestContext;
  service(): ReceivingService;
  actorId: string;
  linkReceiptToMatchingPO(): Promise<void>;
  executeReversal(name: string, body: unknown): Promise<unknown>;
}) {
  const pool = () => fixture.context().pool;
  const service = fixture.service;
  const actor = fixture.actorId;

  async function mixed() {
    await fixture.linkReceiptToMatchingPO();
    await pool().query(`
      INSERT INTO procurement.vendors(id,code,name) VALUES(6,'SECOND','Second supplier');
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status) VALUES(11,'SECOND-PO',6,'sent');
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,product_variant_id,sku,order_qty,status)
        VALUES(22,11,1,20,101,'P5',5,'open');
      INSERT INTO procurement.inbound_shipments(id,shipment_number,status) VALUES(30,'MIXED','delivered');
      INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,qty_shipped)
        VALUES(31,30,10,21,100),(32,30,11,22,5);
      UPDATE procurement.receiving_orders SET source_type='shipment',purchase_order_id=NULL,inbound_shipment_id=30 WHERE id=50;
      UPDATE procurement.receiving_lines SET purchase_order_line_id=21,inbound_shipment_line_id=31 WHERE id=51;
      INSERT INTO procurement.receiving_lines(id,receiving_order_id,product_id,product_variant_id,sku,expected_qty,received_qty,damaged_qty,
        units_per_variant_snapshot,putaway_location_id,unit_cost,unit_cost_mills,status,purchase_order_line_id,inbound_shipment_line_id)
        VALUES(52,50,20,101,'P5',1,1,0,5,100,2,200,'complete',22,32)`);
  }

  describe("Phase 2 receipt admission", () => {
    it("rejects empty blind receipts and preserves a saved counted zero", async () => {
      await pool().query("UPDATE procurement.receiving_lines SET received_qty=0,status='counted_zero' WHERE id=51");
      await expect(service().close(50, actor)).rejects.toMatchObject({ statusCode: 409 });
      expect((await pool().query("SELECT status FROM procurement.receiving_lines WHERE id=51")).rows).toEqual([{ status: "counted_zero" }]);
    });

    it("rejects a draft PO before any movement or purchase credit", async () => {
      await fixture.linkReceiptToMatchingPO();
      await pool().query("UPDATE procurement.purchase_orders SET status='draft' WHERE id=10");
      await expect(service().close(50, actor)).rejects.toMatchObject({ statusCode: 409 });
      expect((await pool().query("SELECT received_qty FROM procurement.purchase_order_lines WHERE id=21")).rows).toEqual([{ received_qty: 0 }]);
    });

    it("credits exactly the two selected PO lines for a mixed-supplier shipment sharing one SKU", async () => {
      await mixed();
      await service().close(50, actor);
      await service().close(50, actor);
      expect((await pool().query(`SELECT l.purchase_order_id,l.received_qty,l.status,r.qty_received,r.receiving_line_id
        FROM procurement.purchase_order_lines l JOIN procurement.po_receipts r ON r.purchase_order_line_id=l.id
        ORDER BY l.id`)).rows).toEqual([
        { purchase_order_id: 10, received_qty: 10, status: "partially_received", qty_received: 10, receiving_line_id: 51 },
        { purchase_order_id: 11, received_qty: 5, status: "received", qty_received: 5, receiving_line_id: 52 },
      ]);
    });

    it("reviews in a read-only transaction and rejects stale quantities, actor and destination before posting", async () => {
      await mixed();
      const db = drizzle(pool());
      const read = () => db.transaction(tx => service().reviewClose(tx, 50, actor),
        { accessMode: "read only", isolationLevel: "repeatable read" });
      const preview = await read();
      expect(preview).toEqual(await read());
      expect(preview.lines).toMatchObject([
        { lineId: 51, purchaseOrderId: 10, expectedPieces: 10, acceptedPieces: 10 },
        { lineId: 52, purchaseOrderId: 11, expectedPieces: 5, acceptedPieces: 5 },
      ]);
      const post = (actorId: string) => db.transaction(tx => service().closeInTransaction(tx, 50, actorId,
        { expectedReviewVersion: preview.reviewVersion }));
      const stale = { details: { code: "RECEIVING_CLOSE_SNAPSHOT_CHANGED" } };
      await expect(post("another-receiver")).rejects.toMatchObject(stale);
      await pool().query("UPDATE procurement.receiving_lines SET putaway_location_id=105 WHERE id=51");
      await expect(post(actor)).rejects.toMatchObject(stale);
      await pool().query("UPDATE procurement.receiving_lines SET putaway_location_id=100,received_qty=1 WHERE id=51");
      await expect(post(actor)).rejects.toMatchObject(stale);
      expect((await pool().query("SELECT count(*)::int AS n FROM procurement.po_receipts")).rows).toEqual([{ n: 0 }]);
      const current = await read();
      const commit = await db.transaction(tx => service().closeInTransaction(tx, 50, actor,
        { expectedReviewVersion: current.reviewVersion }));
      expect(commit.review).toEqual(current);
      expect(commit.result.linesProcessed).toBe(2);
      await commit.afterCommit();
    });

    it("reopens an assignment after reversal despite another shipment's confirmed overage", async () => {
      await mixed();
      await pool().query(`
        UPDATE procurement.purchase_order_lines SET order_qty=15,unit_cost_mills=200,unit_cost_cents=2 WHERE id=21;
        UPDATE procurement.inbound_shipment_lines SET qty_shipped=10 WHERE id=31;
        INSERT INTO procurement.inbound_shipments(id,shipment_number,status) VALUES(40,'EXTRA','delivered');
        INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,qty_shipped)
          VALUES(41,40,10,21,5);
        INSERT INTO procurement.receiving_orders(id,receipt_number,source_type,purchase_order_id,inbound_shipment_id,status,warehouse_id)
          VALUES(60,'EXCESS','shipment',10,40,'open',1);
        INSERT INTO procurement.receiving_lines(id,receiving_order_id,product_id,product_variant_id,sku,expected_qty,received_qty,
          units_per_variant_snapshot,putaway_location_id,unit_cost,unit_cost_mills,status,purchase_order_line_id,inbound_shipment_line_id)
          VALUES(61,60,20,101,'P5',1,2,5,100,2,200,'overage',21,41)`);
      await service().close(50, actor);
      const review = await service().reviewClose(drizzle(pool()), 60, actor);
      expect(review.overLines).toMatchObject([{ expectedQty: 5, receivedQty: 10 }]);
      await service().close(60, actor, { allowOverReceipt: true, reviewVersion: review.reviewVersion });
      const status = async () => (await pool().query(`
        SELECT po.status, po.physical_status, l.status AS line_status, l.received_qty
        FROM procurement.purchase_orders po JOIN procurement.purchase_order_lines l ON l.purchase_order_id=po.id
        WHERE po.id=10`)).rows[0];
      expect(await status()).toMatchObject({ status: "received", received_qty: 20 });
      const body = { qty: 1, reason: "Original receipt overstated" };
      expect(await fixture.executeReversal("mixed-reversal", body)).toMatchObject({ httpStatus: 200 });
      expect(await fixture.executeReversal("mixed-reversal", body)).toMatchObject({ replayed: true });
      expect(await status()).toEqual({ status: "partially_received", physical_status: "receiving",
        line_status: "partially_received", received_qty: 15 });
    });

    it("rolls back the first supplier's stock and PO credit when the second supplier rejects history", async () => {
      await mixed();
      await pool().query(`CREATE FUNCTION procurement.fail_second_supplier() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'second supplier rejected'; END $$;
        CREATE TRIGGER fail_second_supplier BEFORE INSERT ON procurement.po_status_history
        FOR EACH ROW WHEN (NEW.purchase_order_id=11) EXECUTE FUNCTION procurement.fail_second_supplier()`);
      await expect(service().close(50, actor)).rejects.toThrow(/second supplier rejected/);
      expect((await pool().query(`SELECT status,
        (SELECT sum(received_qty)::int FROM procurement.purchase_order_lines) AS credited,
        (SELECT count(*)::int FROM procurement.po_receipts) AS receipts,
        (SELECT count(*)::int FROM inventory.inventory_transactions WHERE receiving_line_id IN (51,52)) AS movements
        FROM procurement.receiving_orders WHERE id=50`)).rows).toEqual([{ status: "open", credited: 0, receipts: 0, movements: 0 }]);
    });
  });
}
