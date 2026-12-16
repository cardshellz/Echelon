import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { poRevisions, putawayMovementAllocations } from "@shared/schema";
import { createPoQuantityAmendmentService } from "../../application/po-quantity-amendment.service";
import { readOrderCompletion } from "../../application/order-completion";
import { readApCompletion } from "../../application/ap-completion";
import { createPoFinancialEvidenceService } from "../../application/po-financial-evidence.service";
import { createSupplierHeaderCostService, supplierHeaderCommandScope } from "../../application/supplier-header-cost-review.service";
import { readWorkspaceSnapshot } from "../../application/workspace/snapshot";
import { receivingUnitVersion } from "../../application/receiving-unit-contract";
import { createValuationApprovalService, valuationCommandScope } from "../../application/valuation-approval.service";
import { hashHttpFinancialCommand } from "../../../../platform/commands/http-command";
import { readPhaseFiveReport } from "../../../../../scripts/procurement/phase-five-report";
import { fixtureTable } from "./shipment-line-fixture";
import { createFlowCostHarness, FLOW_ACTOR, FLOW_AT, seedFlowMasterData, type FlowCostHarness } from "./procurement-flow-cost.fixture";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const run = url && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;
const snapshotRead = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

run.sequential("Overall closure through the current physical, AP and valuation owners", () => {
  let fixture: FlowCostHarness;
  const query = (text: string) => fixture.pool.query(text);
  const current = () => fixture.database.transaction(async tx => {
    const policy = await tx.execute(sql`SELECT current_setting('transaction_read_only') AS protected,
      current_setting('transaction_isolation') AS isolation`);
    expect(policy.rows).toMatchObject([{ protected: "on", isolation: "repeatable read" }]);
    const snapshot = await readWorkspaceSnapshot(tx, 10);
    if (!snapshot) throw new Error("Missing seeded order");
    const decision = await readOrderCompletion(tx, snapshot);
    return { snapshot, ...decision };
  }, snapshotRead);

  beforeEach(async () => {
    fixture = await createFlowCostHarness(url!);
    await seedFlowMasterData(fixture);
    await query(fixtureTable(putawayMovementAllocations));
    for (const file of [
      "900000073000021680001_po_landed_cost_charges.sql",
      "900000051000019910001_ap_invoice_transition_reviews.sql",
      "900000088000022240001_procurement_completion_history.sql",
    ]) {
      await query(readFileSync("migrations/" + file, "utf8"));
    }
    await query(`
      UPDATE identity.auth_roles SET name='Administrator',is_system=1 WHERE id=1;
      INSERT INTO identity.auth_permissions(id,resource,action,category)
        VALUES(82,'purchasing','approve','purchasing'),(83,'purchasing','view','purchasing');
      INSERT INTO identity.auth_role_permissions(role_id,permission_id) VALUES(1,82),(1,83);
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,physical_status,warehouse_id,currency,total_cents,subtotal_cents)
        VALUES(10,'ORDER-COMPLETE',5,'sent','sent',1,'USD',20000,20000);
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,product_variant_id,expected_receive_variant_id,
        expected_receive_units_per_variant,sku,order_qty,unit_cost_cents,unit_cost_mills,total_product_cost_cents,packaging_cost_cents,line_total_cents,vendor_product_id)
        VALUES(21,10,1,100,200,200,100,'PROC-UAT-FLOW-A',100,200,20000,20000,0,20000,11)`);
  });
  afterEach(async () => fixture?.dispose());

  async function receiveAndApprove() {
    const receipt = await fixture.purchasing.createReceiptFromPO(10, FLOW_ACTOR);
    await fixture.receiving.open(receipt.id, FLOW_ACTOR);
    await fixture.receiving.updateOrderDetails(receipt.id, { warehouseId: 1 }, FLOW_ACTOR);
    const [line] = await fixture.storage.getReceivingLines(receipt.id);
    await fixture.receiving.updateLine(line.id, { receivedQty: 1, putawayLocationId: 99,
      expectedUnitVersion: receivingUnitVersion(line) }, FLOW_ACTOR);
    await fixture.receiving.close(receipt.id, FLOW_ACTOR);
    const invoice = await fixture.ap.createInvoice({ invoiceNumber: "COMPLETE-BILL", vendorId: 5, poIds: [10],
      invoiceDate: FLOW_AT, currency: "USD", createdBy: FLOW_ACTOR });
    expect(invoice.invoicedAmountCents).toBe(20000);
    await fixture.ap.approveInvoice(invoice.id, FLOW_ACTOR);
    return invoice;
  }

  async function settle(invoiceId: number, amountCents: number) {
    return fixture.ap.recordPayment({ vendorId: 5, paymentDate: FLOW_AT, paymentMethod: "wire", currency: "USD",
      referenceNumber: "WIRE-1", totalAmountCents: amountCents,
      allocations: [{ vendorInvoiceId: invoiceId, appliedAmountCents: amountCents }], createdBy: FLOW_ACTOR }, { now: FLOW_AT });
  }

  async function finalize() {
    const service = createValuationApprovalService(fixture.database, () => FLOW_AT);
    const review = await service.preview(10, FLOW_ACTOR);
    const scope = valuationCommandScope(review.sourceVersion);
    const body = { purchaseOrderId: 10, previewVersion: review.previewVersion, chargeConfirmation: "no_charges" };
    const result = await service.approve(review.sourceVersion, body, FLOW_ACTOR, {
      ...scope, actorType: "user", actorId: FLOW_ACTOR, contractVersion: 1, idempotencyKey: randomUUID(),
      requestHash: hashHttpFinancialCommand({ ...scope, body }),
    });
    expect(result).toMatchObject({ httpStatus: 200 });
  }

  it("isolates malformed orders and reports exact approved versions without writing checkpoints or exposing documents", async () => {
    const invoice = await receiveAndApprove();
    await settle(invoice.id, 20000);
    await finalize();
    await query(`INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,physical_status,warehouse_id,currency,total_cents)
      VALUES(11,'MALFORMED-ROW',5,'sent','sent',1,'USD',-1)`);
    const before = await current();
    const report = await readPhaseFiveReport(["11", "90", "10"], url!);
    expect(report).toMatchObject({ requested: 3, projected: 1, isolated: 2, orders: [
      { purchaseOrderId: 11, error: "PO_EVIDENCE_INVALID" },
      { purchaseOrderId: 90, error: "PO_NOT_FOUND" },
      { purchaseOrderId: 10, state: "closed", version: before.version, ...before.evidence, balances: before.snapshot.balances },
    ] });
    expect(JSON.stringify(report)).not.toMatch(/MALFORMED-ROW|ORDER-COMPLETE|COMPLETE-BILL|WIRE-1|postgresql:|vendorName|poNumber|actorId/);
    expect((await query("SELECT count(*)::int AS n FROM procurement.po_completion_events")).rows).toEqual([{ n: 0 }]);
    expect(await current()).toEqual(before);
    for (const ids of [[], ["10", "10"], ["0"], ["2147483648"], ["--all"], Array.from({ length: 26 }, (_, i) => String(i + 1))]) {
      await expect(readPhaseFiveReport(ids, url!)).rejects.toMatchObject({ name: "ZodError" });
    }
  });

  it("protects a verified closure before the pilot and checkpoints both outcomes only on approved amendment", async () => {
    await query(fixtureTable(poRevisions));
    const invoice = await receiveAndApprove();
    await settle(invoice.id, 20000);
    await finalize();
    const before = await current();
    expect(before.snapshot.order.status).toBe("received");
    expect(before.completion.state).toBe("closed");
    const amendment = createPoQuantityAmendmentService(fixture.database, () => FLOW_AT, fixture.shipment);
    const context = await amendment.context(10, FLOW_ACTOR);
    expect(context).toMatchObject({ closedPurchaseOrder: true, canApprove: true });
    const edit = {
      sourceVersion: context.sourceVersion, reason: "Supplier confirms a revised commercial quote",
      changes: [{ lineId: 21, quantityPieces: 100, priceTreatment: "edit_line",
        pricing: { basis: "per_piece", quantityPieces: 100, unitCostMills: 21000 },
        packagingCostCents: 0, discountCents: 0, taxCents: 0 }],
    };
    const scope = { method: "POST", routeTemplate: "/api/purchase-orders/:id/quantity-amendment", resourceKey: "purchase_order:10" };
    function save(body: typeof edit, idempotencyKey: string) {
      return amendment.approve(10, body, FLOW_ACTOR, { ...scope, actorType: "user", actorId: FLOW_ACTOR,
        commandName: "purchase_order.quantity_amendment.approve", contractVersion: 1, idempotencyKey,
        requestHash: hashHttpFinancialCommand({ ...scope, body }) });
    }
    const checkpoints = async () => (await query(`SELECT id::text,previous_id::text,source_version,state,trigger_kind,actor_id
      FROM procurement.po_completion_events WHERE purchase_order_id=10 ORDER BY po_completion_events.id`)).rows;
    await expect(amendment.preview(10, edit, FLOW_ACTOR)).rejects.toMatchObject({ code: "PO_AMENDMENT_BLOCKED" });
    const unconfirmed = { ...edit, approvalConfirmed: true };
    expect(await save(unconfirmed, randomUUID())).toMatchObject({ httpStatus: 409, body: { code: "PO_AMENDMENT_BLOCKED" } });
    const confirmed = { ...edit, closedPurchaseOrderConfirmed: true };
    const preview = await amendment.preview(10, confirmed, FLOW_ACTOR);
    expect(preview).toMatchObject({ closedPurchaseOrder: true, afterTotalCents: 21000 });
    expect(await checkpoints()).toEqual([]);
    expect(await current()).toEqual(before);
    const approved = { ...confirmed, approvalConfirmed: true, previewVersion: preview.previewVersion };
    const key = randomUUID();
    expect(await save(approved, key)).toMatchObject({ httpStatus: 200 });
    const after = await current();
    expect(after.snapshot.order).toMatchObject({ status: "received", totalCents: 21000 });
    expect(after.completion.state).toBe("review_required");
    expect(after.version).not.toBe(before.version);
    const history = await checkpoints();
    expect(history).toMatchObject([
      { previous_id: null, source_version: before.version, state: "closed", trigger_kind: "amendment", actor_id: FLOW_ACTOR },
      { previous_id: history[0]?.id, source_version: after.version, state: after.completion.state, trigger_kind: "amendment", actor_id: FLOW_ACTOR },
    ]);
    expect(await save(approved, key)).toMatchObject({ httpStatus: 200 });
    expect(await checkpoints()).toEqual(history);
    expect(await current()).toEqual(after);
  });

  it("closes a documented full shortage only without charges, receipts or AP obligations", async () => {
    await query(`
      UPDATE procurement.purchase_orders SET status='closed', physical_status='short_closed' WHERE id=10;
      UPDATE procurement.purchase_order_lines SET status='closed',close_short_reason='Supplier discontinued all units' WHERE id=21`);
    const closed = await current();
    expect(closed.completion).toMatchObject({ state: "closed", physical: { state: "complete" },
      financial: { state: "complete" }, costing: { state: "not_applicable" } });
    expect(await current()).toEqual(closed);
    await query("INSERT INTO procurement.po_landed_costs(purchase_order_id,cost_type,amount_cents,vendor_id) VALUES(10,'freight',1,6)");
    expect((await current()).completion).toMatchObject({ state: "open", physical: { state: "complete" },
      financial: { state: "open" }, costing: { state: "open" } });
  });

  it("uses approved supplier header shares in both the order and AP balances", async () => {
    const invoice = await receiveAndApprove();
    const { createPurchaseOrderListRepository } = await import("../../infrastructure/purchase-order-list.repository");
    const { createPurchaseOrderListService } = await import("../../application/purchase-order-list.service");
    const { createPoFinancialExceptionService } = await import("../../application/po-financial-exceptions.service");
    const list = createPurchaseOrderListService(createPurchaseOrderListRepository(fixture.database));
    const detail = createPoFinancialEvidenceService(fixture.database);
    const alerts = createPoFinancialExceptionService(fixture.database);
    const pastDue = () => query("SELECT status, payload FROM procurement.po_exceptions WHERE po_id=10 AND kind='past_due'");
    await fixture.pool.query(`UPDATE procurement.vendor_invoices SET invoiced_amount_cents=20200,
      balance_cents=20200, due_date='2026-09-01' WHERE id=$1`, [invoice.id]);
    expect((await current()).completion.financial.state).toBe("review_required");
    expect((await detail.readWorkflow(10))?.state).toBe("review_required");
    expect((await list({ financialWorkflow: "payment_due" })).total).toBe(0);
    const service = createSupplierHeaderCostService(fixture.database, fixture.shipment, () => FLOW_AT);
    const target = { kind: "invoice", id: invoice.id } as const;
    const context = await service.context(target, FLOW_ACTOR);
    const request = { target, sourceVersion: context.sourceVersion, entries: context.proposed, reason: "Supplier confirmed the added fee" };
    const preview = await service.preview(request, FLOW_ACTOR);
    const scope = supplierHeaderCommandScope(target);
    const body = { ...request, previewVersion: preview.previewVersion, approvalConfirmed: true };
    const approved = await service.approve(body, FLOW_ACTOR, {
      ...scope, actorType: "user", actorId: FLOW_ACTOR, contractVersion: 1, idempotencyKey: randomUUID(),
      requestHash: hashHttpFinancialCommand({ ...scope, body }),
    });
    expect(approved).toMatchObject({ httpStatus: 200 });
    const due = await detail.readWorkflow(10);
    expect(due).toMatchObject({ state: "payment_due", evidence: { invoicedAmountCents: 20200, outstandingAmountCents: 20200 } });
    expect(await list({ financialWorkflow: "payment_due" })).toMatchObject({ total: 1, purchaseOrders: [{ id: 10, financialWorkflow: due }] });
    await alerts.synchronize(10, { asOf: FLOW_AT });
    expect((await pastDue()).rows).toMatchObject([{ status: "open", payload: { outstandingCents: 20200 } }]);
    await settle(invoice.id, 20200);
    const ap = await fixture.database.transaction(async tx => (await readApCompletion(tx, [10])).get(10), snapshotRead);
    expect(ap).toMatchObject({ state: "complete", workflow: {
      evidence: { invoicedAmountCents: 20200, paidAmountCents: 20200, outstandingAmountCents: 0 } } });
    const reviewed = await current();
    expect(reviewed.snapshot.exceptions.filter(issue => issue.owner === "ap")).toEqual([]);
    expect(reviewed.snapshot.balances).toMatchObject({ billedCents: 20200, paidCents: 20200, outstandingCents: 0 });
    expect(reviewed.completion.financial.state).toBe("complete");
    expect(await detail.readWorkflow(10)).toEqual(ap?.workflow);
    expect(await list({ financialWorkflow: "settled" })).toMatchObject({ total: 1, purchaseOrders: [{ id: 10, financialWorkflow: ap?.workflow }] });
    expect((await pastDue()).rows).toMatchObject([{ status: "resolved" }]);
    // A one-cent change to the original document invalidates the approval.
    await fixture.pool.query(`UPDATE procurement.vendor_invoices SET invoiced_amount_cents=20201,
      balance_cents=1, status='partially_paid' WHERE id=$1`, [invoice.id]);
    expect((await detail.readWorkflow(10))?.state).toBe("review_required");
    expect((await list({ financialWorkflow: "settled" })).total).toBe(0);
    expect((await current()).completion.financial.state).toBe("review_required");
  });

  it("observes completion read-only, closes once and retains approval after a late cash discrepancy", async () => {
    const invoice = await receiveAndApprove();
    const payment = await settle(invoice.id, 20000);
    const paid = await current();
    expect(paid.completion).toMatchObject({ state: "open", physical: { state: "complete" },
      financial: { state: "complete" }, costing: { state: "open" } });
    expect(paid.evidence.issueCodes).toContain("VALUATION_APPROVAL_REQUIRED");
    const reconcile = () => fixture.purchasing.reconcileCompletion(10, FLOW_ACTOR);
    const manual = () => fixture.purchasing.close(10, FLOW_ACTOR);
    const pending = await reconcile();
    expect(pending).toMatchObject({ state: "open", version: paid.version });
    await expect(manual()).rejects.toMatchObject({ statusCode: 409 });
    expect(await current()).toEqual(paid);
    await finalize();
    const closed = await current();
    expect(closed.completion).toMatchObject({ state: "closed", physical: { state: "complete" },
      financial: { state: "complete" }, costing: { state: "complete" } });
    expect(closed.evidence.approvalId).toBeGreaterThan(0);
    expect(closed.snapshot.order.status).toBe("received");
    expect(await current()).toEqual(closed);
    const completed = await reconcile();
    expect(completed).toMatchObject({ state: "closed" });
    expect(await manual()).toMatchObject({ status: "closed" });
    expect(await reconcile()).toEqual(completed);
    // Simulate an inconsistent imported payment without touching inventory,
    // invoice prices, approval history or the historical allocation.
    await fixture.pool.query("UPDATE procurement.ap_payments SET total_amount_cents=19999 WHERE id=$1", [payment.id]);
    const changed = await current();
    expect(changed.completion).toMatchObject({ state: "review_required", financial: { state: "review_required" },
      physical: { state: "complete" }, costing: { state: "complete" } });
    expect(changed.evidence.approvalId).toBe(closed.evidence.approvalId);
    expect(changed.evidence.settlementVersion).not.toBe(closed.evidence.settlementVersion);
    expect(changed.version).not.toBe(closed.version);
    expect(changed.snapshot.order.status).toBe("closed");
    await expect(manual()).rejects.toMatchObject({ statusCode: 409 });
    const reopened = await reconcile();
    expect(reopened).toMatchObject({ state: "review_required", version: changed.version });
    expect(await reconcile()).toEqual(reopened);
    const history = await query(`SELECT id::text, previous_id::text, state, financial, actor_id, trigger_kind
      FROM procurement.po_completion_events WHERE purchase_order_id=10 ORDER BY po_completion_events.id`);
    const automatic = { actor_id: FLOW_ACTOR, trigger_kind: "automatic" };
    expect(history.rows).toEqual([
      { id: pending?.checkpointId, previous_id: null, state: "open", financial: "complete", ...automatic },
      { id: completed?.checkpointId, previous_id: pending?.checkpointId, state: "closed", financial: "complete", ...automatic },
      { id: reopened?.checkpointId, previous_id: completed?.checkpointId, state: "review_required", financial: "review_required", ...automatic },
    ]);
    expect((await query("SELECT id FROM procurement.po_events WHERE po_id=10 AND event_type='closed'")).rowCount).toBe(1);
    expect((await query("SELECT id FROM procurement.po_status_history WHERE purchase_order_id=10 AND to_status='closed'")).rowCount).toBe(1);
  });
});
