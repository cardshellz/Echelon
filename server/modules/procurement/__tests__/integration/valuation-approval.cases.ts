import { randomUUID } from "node:crypto";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import type { ValuationPreview } from "@shared/procurement/valuation-approval";
import { hashHttpFinancialCommand } from "../../../../platform/commands/http-command";
import { createValuationApprovalService, valuationCommandScope } from "../../application/valuation-approval.service";
import type { AmendmentDatabase } from "../../infrastructure/po-quantity-amendment.repository";
import type { ShipmentTrackingService } from "../../application/shipment-tracking.service";
import type { ReceivingService } from "../../application/receiving.service";

const approver = "admin-user";

export function valuationAction(database: AmendmentDatabase, at: Date) {
  const service = createValuationApprovalService(database, () => at);
  const preview = () => service.preview(10, approver);
  function approve(review: ValuationPreview, key: string = randomUUID(), actorId = approver) {
    const scope = valuationCommandScope(review.sourceVersion);
    const body = { purchaseOrderId: 10, previewVersion: review.previewVersion,
      chargeConfirmation: review.charges.length ? "all_confirmed" : "no_charges" };
    return service.approve(review.sourceVersion, body, actorId, { ...scope, actorType: "user",
      actorId, contractVersion: 1, idempotencyKey: key, requestHash: hashHttpFinancialCommand({ ...scope, body }) });
  }
  return { preview, approve };
}

export function registerValuationCases(fixture: {
  database: () => AmendmentDatabase; at: Date; pool: () => pg.Pool; actorId: string;
  shipment: () => ShipmentTrackingService; receive: () => Promise<unknown>;
  consume: () => Promise<unknown>; approveInvoice: () => Promise<unknown>;
  prepareReceipt: () => Promise<{ receiptId: number }>; receiving: () => ReceivingService;
}) {
  const action = () => valuationAction(fixture.database(), fixture.at);
  const query = (text: string) => fixture.pool().query(text);
  const amounts = async () => (await query(`SELECT lot.cost_provisional,lot.landed_total_cost_mills::text AS landed,
    lot.product_total_cost_mills::text AS product, lot.qty_on_hand, sale.total_cost_mills::text AS sale
    FROM inventory.inventory_lots lot LEFT JOIN oms.order_item_costs sale ON sale.inventory_lot_id=lot.id ORDER BY lot.id`)).rows;
  const update = async () => {
    await fixture.shipment().finalizeAllocations(1, fixture.actorId);
    return fixture.shipment().pushLandedCostsToLots(1, fixture.actorId);
  };
  async function prepare() {
    await fixture.receive();
    await fixture.approveInvoice();
    await update();
  }
  describe("explicit valuation approval", () => {
    it("receives before billing at the PO price plus estimated freight, then applies approved invoice prices once", async () => {
      await query("UPDATE procurement.inbound_freight_costs SET actual_cents=NULL,estimated_cents=5000,cost_status='estimated'");
      const { receiptId } = await fixture.prepareReceipt();
      const receiving = fixture.receiving();
      await receiving.close(receiptId, fixture.actorId);
      expect((await amounts())[0]).toMatchObject({ product: "1000000", landed: "500000", cost_provisional: 1, qty_on_hand: 2 });
      await fixture.consume();
      await fixture.approveInvoice();
      const approved = await amounts();
      expect(approved[0]).toMatchObject({ product: "1200000", landed: "500000", sale: "900000", qty_on_hand: 1, cost_provisional: 1 });
      const history = (await query("SELECT * FROM inventory.cost_applications ORDER BY id")).rows;
      await receiving.retryCosts(receiptId, fixture.actorId);
      expect(await amounts()).toEqual(approved);
      expect((await query("SELECT * FROM inventory.cost_applications ORDER BY id")).rows).toEqual(history);
    });
    it("keeps physical receipt intact when dimensions are absent and rejects finalization", async () => {
      await query("UPDATE procurement.inbound_freight_costs SET allocation_method='by_volume'");
      const { receiptId } = await fixture.prepareReceipt();
      expect(await fixture.receiving().close(receiptId, fixture.actorId)).toMatchObject({
        costReconciliation: { state: "review_required" },
      });
      expect((await amounts())[0]).toMatchObject({ product: "1000000", landed: "0", cost_provisional: 1, qty_on_hand: 2 });
      await fixture.approveInvoice();
      await expect(action().preview()).rejects.toMatchObject({ code: "LANDED_ALLOCATION_MISSING" });
    });
    it("retries a failed shipment cost application without receiving the goods again", async () => {
      const { receiptId } = await fixture.prepareReceipt();
      await query(`CREATE FUNCTION procurement.reject_valuation_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected shipment cost failure'; END; $$;
        CREATE TRIGGER reject_snapshot BEFORE INSERT ON procurement.landed_cost_snapshots
        FOR EACH ROW EXECUTE FUNCTION procurement.reject_valuation_snapshot()`);
      const receiving = fixture.receiving();
      try {
        expect(await receiving.close(receiptId, fixture.actorId)).toMatchObject({ costReconciliation: { state: "retry_required" } });
      } finally {
        await query("DROP TRIGGER reject_snapshot ON procurement.landed_cost_snapshots; DROP FUNCTION procurement.reject_valuation_snapshot()");
      }
      expect(await amounts()).toHaveLength(1);
      expect((await amounts())[0]).toMatchObject({ qty_on_hand: 2, landed: "0", cost_provisional: 1 });
      const requestId = Number((await query("SELECT id FROM procurement.receipt_cost_requests")).rows[0].id);
      expect(await receiving.retryCostsAutomatically(receiptId, requestId)).toMatchObject({ state: "applied" });
      expect((await amounts())[0]).toMatchObject({ qty_on_hand: 2, landed: "500000", cost_provisional: 1 });
      const saved = await amounts();
      await receiving.retryCostsAutomatically(receiptId, requestId);
      expect(await amounts()).toEqual(saved);
    });
    it("preserves approved costs when a supplier changes price and applies the reviewed change to stock and COGS together", async () => {
      await prepare();
      expect(await action().approve(await action().preview())).toMatchObject({ httpStatus: 200 });
      await fixture.consume();
      const prior = (await amounts())[0];
      await query(`UPDATE procurement.vendor_invoices SET invoiced_amount_cents=28000, balance_cents=28000 WHERE id=71;
        UPDATE procurement.vendor_invoice_lines SET unit_cost_mills=13000,unit_cost_cents=130,line_total_cents=28000,
        cost_component_evidence=jsonb_set(cost_component_evidence,'{productMills}','2600000') WHERE id=72`);
      await fixture.approveInvoice();
      expect((await amounts())[0]).toEqual({ ...prior, cost_provisional: 1 });
      const review = await action().preview();
      expect(review.deltaMills).toMatchObject({ stock: 50000, costOfGoodsSold: 50000 });
      expect(await action().approve(review)).toMatchObject({ httpStatus: 200 });
      expect((await amounts())[0]).toMatchObject({ product: "1300000", sale: "950000", qty_on_hand: 1, cost_provisional: 0 });
    });
    it("keeps actual costs provisional, previews without posting, serializes independent approvals and recovers a lost response", async () => {
      await prepare();
      const initial = await amounts();
      expect(initial[0].cost_provisional).toBe(1);
      const review = await action().preview();
      expect(review).toMatchObject({ state: "ready", previous: null, deltaMills: { stock: 0, costOfGoodsSold: 0 } });
      expect(await amounts()).toEqual(initial);
      expect((await query("SELECT 1 FROM procurement.valuation_approvals")).rowCount).toBe(0);
      const keys = [randomUUID(), randomUUID()];
      const results = await Promise.all(keys.map(key => action().approve(review, key)));
      expect(results.map(row => row.httpStatus).sort()).toEqual([200,409]);
      expect(await action().approve(review, keys[results.findIndex(row => row.httpStatus === 200)])).toMatchObject({ httpStatus: 200, replayed: true });
      expect((await amounts())[0].cost_provisional).toBe(0);
      expect((await action().preview()).state).toBe("finalized");
      expect((await query("SELECT 1 FROM procurement.valuation_approvals")).rowCount).toBe(1);
      await expect(query("DELETE FROM procurement.valuation_approval_impacts")).rejects.toMatchObject({ code: "55000" });
    });
    it("measures late freight on sold and remaining goods and rejects a stale review without partial valuation", async () => {
      await prepare();
      expect(await action().approve(await action().preview())).toMatchObject({ httpStatus: 200 });
      await query("UPDATE procurement.inbound_freight_costs SET actual_cents=6000 WHERE id=31");
      expect(await update()).toMatchObject({ status: "review_required" });
      const stale = await action().preview();
      expect(stale.deltaMills).toMatchObject({ stock: 100000, costOfGoodsSold: 0 });
      await fixture.consume();
      const before = await amounts();
      expect(before[0]).toMatchObject({ landed: "500000", cost_provisional: 1, qty_on_hand: 1 });
      expect(await action().approve(stale)).toMatchObject({ httpStatus: 409, body: { code: "VALUATION_PREVIEW_STALE" } });
      const current = await action().preview();
      expect(current.deltaMills).toMatchObject({ stock: 50000, costOfGoodsSold: 50000 });
      expect(await amounts()).toEqual(before);
      expect(await action().approve(current)).toMatchObject({ httpStatus: 200 });
      const after = await amounts();
      expect(after[0]).toMatchObject({ landed: "600000", cost_provisional: 0, qty_on_hand: 1 });
      expect(BigInt(after[0].sale) - BigInt(before[0].sale)).toBe(BigInt(50000));
      expect((await query("SELECT 1 FROM procurement.valuation_approval_impacts")).rowCount).toBe(2);
    });
    it("requires current authority and blocks estimated charges or unapproved goods", async () => {
      await fixture.receive();
      await expect(action().preview()).rejects.toMatchObject({ code: "VALUATION_SOURCE_UNCONFIRMED" });
      await fixture.approveInvoice();
      await query("UPDATE procurement.inbound_freight_costs SET actual_cents=NULL,estimated_cents=5000,cost_status='estimated'");
      await update();
      await expect(action().preview()).rejects.toMatchObject({ code: "VALUATION_SOURCE_UNCONFIRMED" });
      await query("UPDATE procurement.inbound_freight_costs SET actual_cents=5000,cost_status='finalized'");
      await update();
      const review = await action().preview();
      expect(await action().approve(review, randomUUID(), "lead-user")).toMatchObject({ httpStatus: 403 });
      await query("UPDATE identity.users SET active=0 WHERE id='admin-user'");
      expect(await action().approve(review)).toMatchObject({ httpStatus: 403 });
      expect((await amounts())[0].cost_provisional).toBe(1);
    });
    it("records an explicit no-charges approval without guessing an estimate", async () => {
      await query("DELETE FROM procurement.inbound_freight_costs");
      await fixture.receive();
      await fixture.approveInvoice();
      const review = await action().preview();
      expect(review.charges).toEqual([]);
      expect(await action().approve(review)).toMatchObject({ httpStatus: 200 });
      expect((await query("SELECT charge_confirmation FROM procurement.valuation_approvals")).rows)
        .toEqual([{ charge_confirmation: "no_charges" }]);
      expect((await amounts())[0]).toMatchObject({ cost_provisional: 0, landed: "0" });
    });
  });
}
