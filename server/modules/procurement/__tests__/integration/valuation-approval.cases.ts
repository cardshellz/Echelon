import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { readValuationCompletion } from "../../application/valuation-completion";
import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { requestLocalHttp } from "../../../../__tests__/helpers/local-http";
import { registerValuationApprovalRoutes } from "../../interfaces/http/valuation-approval.routes";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import type { ValuationPreview } from "@shared/procurement/valuation-approval";
import { hashHttpFinancialCommand } from "../../../../platform/commands/http-command";
import { createValuationApprovalService, valuationCommandScope } from "../../application/valuation-approval.service";
import { readApprovedValuationLines } from "../../application/cost-source-evidence-public";
import { holdShipmentValuation } from "../../application/shipment-cost-application.service";
import { createDrizzleFinancialCommandRepository } from "../../../../platform/commands/command-results.repository";
import { createShipmentCostCommands, SHIPMENT_COST_COMMAND_PRINCIPAL, shipmentCostCommandScope } from "../../application/shipment-cost-commands";
import { shipmentCostVersion } from "../../application/shipment-cost-version";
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
  async function chargeChange(fields: Record<string, unknown>) {
    const cost = await fixture.shipment().getCost(31);
    if (!cost) throw new Error("Missing fixture charge");
    return { operation: "update" as const, resourceId: cost.id,
      body: { expectedVersion: shipmentCostVersion(cost), reason: "Reviewed carrier statement", ...fields } };
  }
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
    const completion = (...ids: number[]) => fixture.database().transaction(async tx => {
      await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
      return readValuationCompletion(tx, ids);
    });
    it("proves costing completion is not applicable only for an explicitly closed shortage with no receipts or charges", async () => {
      await query(`
        INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,physical_status,warehouse_id)
          VALUES(12,'AUDIT-SHORT',5,'closed','short_closed',1);
        INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,product_variant_id,sku,
          order_qty,unit_cost_cents,unit_cost_mills,total_product_cost_cents,packaging_cost_cents,line_total_cents,status,close_short_reason)
          VALUES(22,12,1,100,200,'AUDIT-SHORT',200,100,10000,20000,2000,22000,'closed','Supplier cancelled all units')`);
      const page = await completion(10, 12);
      expect(page.get(10)).toMatchObject({ complete: false, notApplicable: false });
      expect(page.get(12)).toMatchObject({ complete: true, notApplicable: true, approvalId: null, sourceVersion: null });
      await query(`INSERT INTO procurement.receiving_orders(receipt_number,purchase_order_id,status)
        VALUES('LATE-RECEIPT',12,'draft')`);
      expect((await completion(12)).get(12)).toMatchObject({ complete: false, notApplicable: false, reason: "VALUATION_RECEIPT_PENDING" });
      await query(`UPDATE procurement.receiving_orders SET status='cancelled' WHERE receipt_number='LATE-RECEIPT';
        INSERT INTO procurement.po_landed_costs(purchase_order_id,cost_type,amount_cents) VALUES(12,'freight',1)`);
      expect((await completion(12)).get(12)).toMatchObject({ complete: false, notApplicable: false, reason: "VALUATION_APPROVAL_REQUIRED" });
    });
    it("proves costing completion from the current approval and revokes it on a late shipment revision", async () => {
      await prepare();
      await query("UPDATE procurement.purchase_orders SET status='received' WHERE id=10");
      expect((await completion(10)).get(10)).toMatchObject({ complete: false, reason: "VALUATION_APPROVAL_REQUIRED" });
      const review = await action().preview();
      expect(await action().approve(review)).toMatchObject({ httpStatus: 200 });
      const read = await completion(10, 10, 999);
      expect(read.size).toBe(2);
      expect(read.get(999)).toMatchObject({ complete: false, reason: "VALUATION_SOURCE_MISSING" });
      expect(read.get(10)).toMatchObject({ complete: true, notApplicable: false, reason: null, sourceVersion: review.sourceVersion });
      await query("UPDATE procurement.purchase_orders SET status='closed',updated_at=updated_at + interval '1 day' WHERE id=10");
      expect((await completion(10)).get(10)).toEqual(read.get(10));
      expect(await action().preview()).toMatchObject({ state: "finalized", sourceVersion: review.sourceVersion });
      const before = await amounts();
      const change = await chargeChange({ actualCents: 6000 });
      await fixture.database().transaction(tx => fixture.shipment().executeCostCommandInTransaction(tx, change, approver, fixture.at));
      expect((await completion(10)).get(10)).toMatchObject({ complete: false, approvalId: read.get(10)?.approvalId });
      expect((await amounts())[0].landed).toEqual(before[0].landed);
      expect(await action().approve(await action().preview())).toMatchObject({ httpStatus: 200 });
      const after = (await completion(10)).get(10);
      expect(after?.complete).toBe(true);
      expect(after?.approvalId).not.toEqual(read.get(10)?.approvalId);
    });
    it("rejects stale costing completion when an invoice, source amount, or receipt changes without a posting", async () => {
      await prepare();
      expect(await action().approve(await action().preview())).toMatchObject({ httpStatus: 200 });
      expect((await completion(10)).get(10)?.complete).toBe(true);
      await query("UPDATE procurement.vendor_invoices SET status='disputed' WHERE id=71");
      expect((await completion(10)).get(10)?.complete).toBe(false);
      await query("UPDATE procurement.vendor_invoices SET status='approved' WHERE id=71");
      await query("UPDATE procurement.inbound_freight_costs SET actual_cents=5001 WHERE id=31");
      expect((await completion(10)).get(10)?.complete).toBe(false);
      await query("UPDATE procurement.inbound_freight_costs SET actual_cents=5000 WHERE id=31");
      expect((await completion(10)).get(10)?.complete).toBe(true);
      await query("UPDATE inventory.inventory_lots SET cost_provisional=1 WHERE po_line_id=21");
      expect((await completion(10)).get(10)).toMatchObject({ complete: false, reason: "VALUATION_PROVISIONAL" });
    });
    it("requires a signed-in approver, strict scoped input and a durable command key through the public API", async () => {
      await prepare();
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        const id = req.get("X-Test-Actor");
        (req as unknown as { session: unknown }).session = { user: id ? { id } : undefined };
        next();
      });
      registerValuationApprovalRoutes(app, createValuationApprovalService(fixture.database(), () => fixture.at));
      const server = createServer(app);
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      try {
        const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
        const post = (path: string, body: unknown, actorId?: string, key?: string) => requestLocalHttp(endpoint + path, {
          method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json",
            ...(actorId ? { "X-Test-Actor": actorId } : {}), ...(key ? { "Idempotency-Key": key } : {}) },
        });
        const preview = "/purchase-orders/10/cost-revisions/preview";
        expect((await post(preview, {})).status).toBe(401);
        expect((await post(preview, {}, "lead-user")).status).toBe(403);
        expect((await post(preview, { approve: true }, approver)).status).toBe(400);
        const response = await post(preview, {}, approver);
        expect(response.status).toBe(200);
        const reviewed = await response.json() as ValuationPreview;
        const route = `/cost-revisions/${reviewed.sourceVersion}/finalizations`;
        const input = { purchaseOrderId: 10, previewVersion: reviewed.previewVersion, chargeConfirmation: "all_confirmed" };
        expect((await post(route, input, approver)).status).toBe(400);
        expect((await post(route, { ...input, chargeConfirmation: "no_charges" }, approver, randomUUID())).status).toBe(409);
        expect((await post(route, { ...input, purchaseOrderId: 0 }, approver, randomUUID())).status).toBe(400);
        const key = randomUUID();
        expect((await post(route, input, approver, key)).status).toBe(200);
        expect((await post(route, input, approver, key)).headers.get("Idempotency-Replayed")).toBe("true");
      } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    });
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
      // The rolled-back supplier application has not initialized exact totals.
      expect((await amounts())[0]).toMatchObject({ qty_on_hand: 2, landed: null, cost_provisional: 1 });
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
      await expect(query("TRUNCATE procurement.valuation_approval_impacts")).rejects.toMatchObject({ code: "55000" });
      await expect(query("TRUNCATE procurement.valuation_approval_sources")).rejects.toMatchObject({ code: "55000" });
      await expect(query("TRUNCATE procurement.valuation_approvals CASCADE")).rejects.toMatchObject({ code: "55000" });
      expect((await action().preview()).state).toBe("finalized");
    });
    it("blocks unapproved reverse-linked freight even if the charge has no invoice pointer", async () => {
      await prepare();
      await query(`INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,inbound_shipment_id,invoiced_amount_cents,balance_cents)
        VALUES (75,'AUDIT-FREIGHT',5,'received',1,5000,5000);
        INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,freight_cost_id,line_number,qty_invoiced,unit_cost_cents,line_total_cents)
        VALUES (76,75,31,1,1,5000,5000)`);
      await expect(action().preview()).rejects.toMatchObject({ code: "VALUATION_CHARGE_INVOICE_PENDING" });
      expect((await query("SELECT 1 FROM procurement.valuation_approvals")).rowCount).toBe(0);
    });
    it("checks live AP status on retries and requires review if a receipt is held without a price change", async () => {
      await prepare();
      const initial = await action().preview();
      expect(await action().approve(initial)).toMatchObject({ httpStatus: 200 });
      const approvedLines = () => fixture.database().transaction(tx => readApprovedValuationLines(tx, [21]));
      expect(await approvedLines()).toEqual([21]);
      await query("UPDATE procurement.vendor_invoices SET status='disputed' WHERE id=71");
      expect(await approvedLines()).toEqual([]);
      await query("UPDATE procurement.vendor_invoices SET status='approved' WHERE id=71");
      await fixture.database().transaction(tx => holdShipmentValuation(tx, 1, approver, fixture.at));
      expect((await amounts())[0].cost_provisional).toBe(1);
      const review = await action().preview();
      expect(review).toMatchObject({ state: "ready", sourceVersion: initial.sourceVersion,
        deltaMills: { stock: 0, costOfGoodsSold: 0 } });
      expect(await action().approve(review)).toMatchObject({ httpStatus: 200 });
      expect((await amounts())[0].cost_provisional).toBe(0);
      expect((await query("SELECT 1 FROM procurement.valuation_approvals")).rowCount).toBe(2);
    });
    it("measures late freight on sold and remaining goods and rejects a stale review without partial valuation", async () => {
      await prepare();
      expect(await action().approve(await action().preview())).toMatchObject({ httpStatus: 200 });
      const command = await chargeChange({ actualCents: 6000 });
      const scope = shipmentCostCommandScope(command);
      const descriptor = { ...scope, actorType: "service" as const, actorId: SHIPMENT_COST_COMMAND_PRINCIPAL,
        idempotencyKey: randomUUID(), contractVersion: 1 as const, requestHash: hashHttpFinancialCommand({ ...scope, body: command.body }) };
      const commands = createShipmentCostCommands(fixture.shipment(), createDrizzleFinancialCommandRepository(fixture.database()), () => fixture.at);
      expect(await commands.execute(command, approver, descriptor)).toMatchObject({ httpStatus: 200, replayed: false });
      const postingHistory = (await query("SELECT * FROM inventory.cost_applications ORDER BY id")).rows;
      expect(await commands.execute(command, approver, descriptor)).toMatchObject({ httpStatus: 200, replayed: true });
      expect((await query("SELECT * FROM inventory.cost_applications ORDER BY id")).rows).toEqual(postingHistory);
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
    it("rolls back the charge and its allocation when shipment posting fails", async () => {
      await prepare();
      const before = await amounts();
      const change = await chargeChange({ actualCents: 6500 });
      await query(`CREATE FUNCTION procurement.reject_revaluation() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected revaluation posting failure'; END; $$;
        CREATE TRIGGER reject_revaluation BEFORE INSERT ON inventory.cost_applications
        FOR EACH ROW EXECUTE FUNCTION procurement.reject_revaluation()`);
      try {
        await expect(fixture.database().transaction(tx => fixture.shipment().executeCostCommandInTransaction(
          tx, change, approver, fixture.at))).rejects.toThrow();
      } finally {
        await query("DROP TRIGGER reject_revaluation ON inventory.cost_applications; DROP FUNCTION procurement.reject_revaluation()");
      }
      expect((await fixture.shipment().getCost(31))?.actualCents).toBe(5000);
      expect((await query("SELECT allocated_cents::text AS amount FROM procurement.inbound_freight_allocations")).rows)
        .toEqual([{ amount: "5000" }]);
      expect(await amounts()).toEqual(before);
    });
    it("keeps a charge with missing measurements provisional and preserves approved amounts", async () => {
      await prepare();
      expect(await action().approve(await action().preview())).toMatchObject({ httpStatus: 200 });
      const change = await chargeChange({ actualCents: 6500, allocationMethod: "by_volume" });
      await fixture.database().transaction(tx => fixture.shipment().executeCostCommandInTransaction(tx, change, approver, fixture.at));
      expect((await fixture.shipment().getCost(31))?.actualCents).toBe(6500);
      expect((await amounts())[0]).toMatchObject({ landed: "500000", cost_provisional: 1 });
      await expect(action().preview()).rejects.toMatchObject({ code: "LANDED_ALLOCATION_STALE" });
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
      expect((await completion(10)).get(10)).toMatchObject({ complete: true, notApplicable: false });
      await fixture.consume();
      expect((await completion(10)).get(10)?.complete).toBe(true);
      await query("INSERT INTO procurement.po_landed_costs(purchase_order_id,cost_type,amount_cents) VALUES(10,'duty',1)");
      expect((await completion(10)).get(10)?.complete).toBe(false);
      expect(await action().approve(await action().preview())).toMatchObject({ httpStatus: 200 });
      expect((await completion(10)).get(10)?.complete).toBe(true);
    });
  });
}
