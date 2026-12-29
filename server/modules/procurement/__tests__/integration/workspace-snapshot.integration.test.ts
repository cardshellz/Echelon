import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import * as schema from "@shared/schema";
import { makeLines } from "../../../../../test/fixtures/jin-ou-order-status";
import { createInventoryCutoverTestDatabase, type InventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import { purchaseApprovalLinesFingerprint } from "../../application/purchase-approval-review";
import { readWorkspaceSettlement, readWorkspaceSnapshot } from "../../application/workspace/snapshot";
import { inspectPurchaseOrderInvoiceMatches } from "../../infrastructure/purchase-order-invoice-match.repository";
import { orderActions } from "../../application/workspace/actions";
import type { WorkspaceAuthority } from "../../application/workspace/authority";
import { installWorkspaceTables } from "./workspace-snapshot.fixture";
import { seedJinOuOrder } from "./jin-ou-order-fixture";
import { fixtureTable } from "./shipment-line-fixture";

const run = process.env.ECHELON_TEST_DATABASE_URL && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;
const snapshotRead = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

run.sequential("Procurement owner reads in a single PostgreSQL snapshot", () => {
  let context: InventoryCutoverTestDatabase;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  const statements: string[] = [];
  const snapshot = (id: number) => db.transaction(tx => readWorkspaceSnapshot(tx, id), snapshotRead);
  beforeAll(async () => {
    context = await createInventoryCutoverTestDatabase(process.env.ECHELON_TEST_DATABASE_URL, true, "SELECT 1");
    await installWorkspaceTables(context.pool);
    await context.pool.query("CREATE SCHEMA IF NOT EXISTS catalog");
    await context.pool.query(fixtureTable(schema.products));
    await context.pool.query(fixtureTable(schema.productVariants));
    db = drizzle(context.pool, { schema, logger: { logQuery(query) { statements.push(query); } } });
    await context.pool.query(`
      INSERT INTO procurement.vendors(id,code,name) VALUES (1,'V1','Test supplier');
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,total_cents,created_by,updated_at)
        SELECT n,'PO-' || n,1,CASE WHEN n=1 THEN 'draft' ELSE 'sent' END,10000,'creator','2026-10-15 14:00:00'
        FROM generate_series(1,10) n;
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,sku,order_qty,unit_cost_cents,line_total_cents)
        SELECT n*10,n,1,100,'COMMON-SKU',100,100,10000 FROM generate_series(1,10) n;
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,order_qty,line_type)
        VALUES (11,1,2,1,'fee');
    `);
  });
  afterAll(async () => { await context?.close(); });

  it("does not query dependent owners for an unavailable order", async () => {
    statements.length = 0;
    expect(await snapshot(1000)).toBeNull();
    expect(statements.filter(text => /^select/i.test(text))).toHaveLength(1);
  });

  it("loads post-approval price evidence in the same read-only snapshot without changing the approval version", async () => {
    statements.length = 0;
    await db.transaction(async tx => {
      const draft = await readWorkspaceSettlement(tx, 1, true);
      expect(draft?.lineCosts).toBeUndefined();
      const basic = await readWorkspaceSettlement(tx, 2);
      const comparison = await readWorkspaceSettlement(tx, 2, true);
      expect(comparison?.snapshot).toEqual(basic?.snapshot);
      expect(basic?.lineCosts).toBeUndefined();
      expect(comparison?.lineCosts?.lines).toMatchObject([
        { lineId: "20", orderCents: 10000, unitMills: 10000, billing: null },
      ]);
    }, snapshotRead);
    expect(statements.some(text => /\b(?:update|insert|delete|truncate|for share|pg_advisory)\b/i.test(text))).toBe(false);
  });

  it("shows JIN OU billed before delivery as waiting while preserving all AP holds and the existing cost split", async () => {
    const lines = makeLines("before");
    expect(await seedJinOuOrder(context.pool)).toEqual({ orderId: 1108, invoiceId: 1108 });
    statements.length = 0;
    await db.transaction(async tx => {
      const before = await readWorkspaceSettlement(tx, 1108, "components");
      const view = await readWorkspaceSettlement(tx, 1108, "progress");
      expect(view?.snapshot).toEqual(before?.snapshot);
      expect(view?.ap).toEqual(before?.ap);
      expect(view?.ap?.issues.map(issue => issue.code)).toContain("AP_UNMATCHED_INVOICE");
      expect(view?.snapshot.balances).toMatchObject({
        orderedPieces: 632900, openPieces: 632900, receivedPieces: 0,
        billedCents: 3567580, paidCents: 1070274, outstandingCents: 2497306,
      });
      expect(view?.lineCosts).toMatchObject({ awaitingReceipts: true, billingReview: null });
      expect(view?.lineCosts?.lines).toHaveLength(12);
      for (const [i, line] of lines.entries()) {
        expect(view?.lineCosts?.lines[i].components).toEqual(before?.lineCosts?.lines[i].components);
        expect(view?.lineCosts?.lines[i].components).toMatchObject({
          productCents: line.totalProductCostCents, packagingCents: line.packagingCostCents,
          status: "shipping_pending", inboundCents: null, landedCents: null,
        });
        expect(view?.lineCosts?.lines[i].billing).toMatchObject({
          receiptState: "waiting", billedPieces: line.orderQty, unmatchedPieces: line.orderQty, priceVariance: false,
        });
      }
    }, snapshotRead);
    // Mirror the single typed warning Run Match would persist for this bill.
    const match = await db.transaction(tx => inspectPurchaseOrderInvoiceMatches(1108, tx), snapshotRead);
    expect(match.results).toHaveLength(12);
    expect(match.results.every(row => row.matchStatus === "over_billed")).toBe(true);
    const payload = {
      invoiceId: 1108, invoiceNumber: "INV-20261108-001", mismatchedLineCount: match.results.length,
      mismatchedLineIds: match.results.map(row => row.id), matchStatuses: ["over_billed"],
      sourceVersion: 1, sourceFingerprint: match.sourceFingerprint,
    };
    await context.pool.query(`
      INSERT INTO procurement.po_exceptions(id,po_id,kind,severity,status,payload,payload_hash,title,detected_by)
      VALUES (1108,1108,'match_mismatch','warn','open',$1,repeat('a',64),'3-way match discrepancy','system')
    `, [payload]);
    await db.transaction(async tx => {
      const view = await readWorkspaceSettlement(tx, 1108, "progress");
      const original = await readWorkspaceSettlement(tx, 1108, "components");
      expect(view?.snapshot).toEqual(original?.snapshot);
      expect(view?.snapshot.exceptions).toMatchObject([{ code: "PO_OPEN_MATCH_MISMATCH" }]);
      expect(view?.lineCosts).toMatchObject({
        awaitingReceipts: true, billingReview: null,
        awaitingExceptions: [{ id: "1108", index: 0, sourceFingerprint: match.sourceFingerprint }],
      });
      // A separate concurrent change must only affect a fresh snapshot.
      await context.pool.query(`UPDATE procurement.purchase_order_lines
        SET status='closed', close_short_reason='Supplier confirmed no further delivery' WHERE id=110812`);
      expect(await readWorkspaceSettlement(tx, 1108, "progress")).toEqual(view);
    }, snapshotRead);
    const after = await db.transaction(tx => readWorkspaceSettlement(tx, 1108, "progress"), snapshotRead);
    expect(after?.lineCosts).toMatchObject({ awaitingReceipts: false, billingReview: { code: "PO_OPEN_MATCH_MISMATCH" } });
    expect(after?.lineCosts).not.toHaveProperty("awaitingExceptions");
    expect(after?.lineCosts?.lines.filter(line => line.billing?.receiptState === "review").map(line => line.lineId))
      .toEqual(["110812"]);
    expect(statements.some(text => /\b(?:update|insert|delete|truncate|for share|pg_advisory)\b/i.test(text))).toBe(false);
  });

  it("preserves the recorded split, withholds missing shipping, then counts an allocated charge once", async () => {
    await context.pool.query(`
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,total_cents,created_by,updated_at)
        VALUES (92,'PO-92',1,'sent',261900,'creator','2026-10-15 14:00:00');
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,sku,order_qty,
        unit_cost_cents,line_total_cents,total_product_cost_cents,packaging_cost_cents)
        VALUES (920,92,1,100,'GLV-TOP-35PT',250000,1,261900,247500,14400);
    `);
    statements.length = 0;
    const supplier = { source: "order", pieces: 250000, productCents: 247500, packagingCents: 14400, adjustmentCents: 0 };
    await db.transaction(async tx => {
      const legacy = await readWorkspaceSettlement(tx, 92, true);
      const awaiting = await readWorkspaceSettlement(tx, 92, "components");
      expect(legacy?.lineCosts?.lines[0]).not.toHaveProperty("components");
      expect(legacy?.lineCosts?.lines[0].landed).toEqual({ totalCents: 261900, pieces: 250000 });
      expect(awaiting?.lineCosts?.lines[0].landed).toBeNull();
      expect(awaiting?.snapshot).toEqual(legacy?.snapshot);
      expect(awaiting?.lineCosts?.lines[0].components).toEqual({
        ...supplier, status: "shipping_pending", inboundCents: null, landedCents: null,
      });
      await context.pool.query(`
        INSERT INTO procurement.po_landed_costs(id,purchase_order_id,cost_type,amount_cents,allocation_method,currency)
          VALUES (921,92,'freight',25000,'by_quantity','USD')
      `);
      expect(await readWorkspaceSettlement(tx, 92, "components")).toEqual(awaiting);
    }, snapshotRead);
    const updated = await db.transaction(tx => readWorkspaceSettlement(tx, 92, "components"), snapshotRead);
    expect(updated?.lineCosts?.lines[0].landed).toEqual({ totalCents: 286900, pieces: 250000 });
    expect(updated?.lineCosts?.lines[0].components).toEqual({
      ...supplier, status: "estimate", inboundCents: 25000, landedCents: 286900,
    });
    expect(statements.some(text => /\b(?:update|insert|delete|truncate|for share|pg_advisory)\b/i.test(text))).toBe(false);
  });

  it("takes just this order's shares across multiple shipments and waits for every allocation", async () => {
    await context.pool.query(fixtureTable(schema.inboundFreightAllocations));
    await context.pool.query(`
      CREATE TABLE procurement.cost_source_revisions (
        id bigint, inbound_shipment_line_id int, component text, revision int, contract jsonb);
      CREATE TABLE inventory.cost_applications (
        id bigint, source_revision_id bigint, recorded_at timestamptz, evidence jsonb, status text);
      CREATE TABLE procurement.shipment_cost_exception_decisions (
        id bigint, action text, exception_fingerprint text, reason text, actor_id text, actor_name text,
        recorded_at timestamptz, inbound_shipment_line_id int);
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,total_cents,created_by,updated_at)
        VALUES (93,'PO-93',1,'sent',261900,'creator','2026-10-15 14:00:00'),
               (94,'PO-94',1,'sent',62500,'creator','2026-10-15 14:00:00');
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,sku,order_qty,
        unit_cost_cents,line_total_cents,total_product_cost_cents,packaging_cost_cents)
        VALUES (930,93,1,100,'GLV-TOP-35PT',250000,1,261900,247500,14400),
               (940,94,1,100,'GLV-TOP-35PT',62500,1,62500,62500,0);
      INSERT INTO procurement.inbound_shipments(id,shipment_number,status)
        VALUES (931,'S-931','in_transit'),(932,'S-932','in_transit');
      INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,qty_shipped)
        VALUES (933,931,93,930,125000),(934,931,94,940,62500),(935,932,93,930,125000);
      INSERT INTO procurement.inbound_freight_costs(id,inbound_shipment_id,cost_type,estimated_cents,allocation_method)
        VALUES (936,931,'freight',30000,'by_quantity'),(937,932,'freight',5000,'by_quantity');
      INSERT INTO procurement.inbound_freight_allocations(shipment_cost_id,inbound_shipment_line_id,allocated_cents)
        VALUES (936,933,20000),(936,934,10000);
    `);
    const read = () => db.transaction(tx => readWorkspaceSettlement(tx, 93, "components"), snapshotRead);
    expect((await read())?.lineCosts?.lines[0].components).toMatchObject({
      status: "review_required", inboundCents: null, landedCents: null,
    });
    await context.pool.query(`
      INSERT INTO procurement.inbound_freight_allocations(shipment_cost_id,inbound_shipment_line_id,allocated_cents)
        VALUES (937,935,5000)
    `);
    expect((await read())?.lineCosts?.lines[0].components).toEqual({
      source: "order", pieces: 250000, productCents: 247500, packagingCents: 14400, adjustmentCents: 0,
      status: "estimate", inboundCents: 25000, landedCents: 286900,
    });
    const other = await db.transaction(tx => readWorkspaceSettlement(tx, 94, "components"), snapshotRead);
    expect(other?.lineCosts?.lines[0].components).toMatchObject({
      pieces: 62500, status: "estimate", inboundCents: 10000, landedCents: 72500,
    });
    // An AP invoice line alone does not prove the shipment charge's ownership.
    // Even when both match, a direct charge cannot add that bill a second time.
    await context.pool.query(`
      UPDATE procurement.inbound_freight_costs SET vendor_id=1,actual_cents=5000 WHERE id=937;
      INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,inbound_shipment_id,status,invoiced_amount_cents,balance_cents)
        VALUES (938,'FREIGHT-938',1,932,'approved',5000,5000);
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,freight_cost_id,line_number,
        qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents)
        VALUES (939,938,937,1,1,5000,500000,5000);
    `);
    expect((await read())?.lineCosts?.landedIssue).toMatch(/linked invoices/);
    await context.pool.query(`
      UPDATE procurement.inbound_freight_costs SET vendor_invoice_id=938,cost_status='invoiced' WHERE id=937
    `);
    expect((await read())?.lineCosts?.lines[0].components?.landedCents).toBe(286900);
    await context.pool.query(`
      INSERT INTO procurement.po_landed_costs(id,purchase_order_id,cost_type,amount_cents,allocation_method,currency,vendor_invoice_id)
        VALUES (941,93,'freight',5000,'by_quantity','USD',938)
    `);
    const blocked = await read();
    expect(blocked?.lineCosts?.landedIssue).toMatch(/both direct and shipment charges/);
    expect(blocked?.lineCosts?.lines[0].components?.landedCents).toBeNull();
  });

  it("keeps recommendation drafts reviewable but omits edit for either a handoff or a legacy marker", async () => {
    const viewer: WorkspaceAuthority = {
      actorType: "user", actorId: "buyer", principalId: "buyer", delegationId: null, organizationId: "org",
      policyVersion: "v1", permissions: ["purchasing:view", "purchasing:edit"], canApprove: false,
      approvedLimitCents: null, independentApprovalFromCents: null, effectiveAt: "2026-10-15T14:00:00.000Z",
    };
    const read = async () => {
      const draft = await snapshot(91);
      if (!draft) throw new Error("Expected draft");
      return { version: draft.version, actions: orderActions(draft, viewer, false).actions.map(item => item.id) };
    };
    await context.pool.query(`
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,total_cents,created_by,updated_at)
        VALUES (91,'PO-91',1,'draft',10000,'creator','2026-10-15 14:00:00');
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,sku,order_qty,unit_cost_cents,line_total_cents)
        VALUES (910,91,1,100,'COMMON-SKU',100,100,10000)`);
    const ordinary = await read();
    expect(ordinary.actions).toContain("edit");
    for (const source of ["accepted_recommendation_handoff", "automatic_recommendation_handoff"]) {
      await context.pool.query("UPDATE procurement.purchase_orders SET metadata=$1 WHERE id=91", [{ source }]);
      const marked = await read();
      expect(marked.version).not.toEqual(ordinary.version);
      expect(marked.actions).not.toContain("edit");
      expect(marked.actions).toContain("review");
    }
    await context.pool.query(`
      UPDATE procurement.purchase_orders SET metadata=NULL WHERE id=91;
      INSERT INTO procurement.purchasing_recommendation_po_handoffs
        (id,accepted_decision_id,handoff_decision_id,purchase_order_id,purchase_order_line_id,recommendation_id,kind)
        VALUES (901,501,502,91,910,'REC-91','manual')`);
    const owned = await read();
    expect(owned.version).not.toEqual(ordinary.version);
    expect(owned.actions).not.toContain("edit");
    expect(owned.actions).toContain("review");
  });

  it("binds approval to all persisted terms, including fees excluded from piece quantities", async () => {
    const lines = await db.select().from(schema.purchaseOrderLines).where(eq(schema.purchaseOrderLines.purchaseOrderId, 1));
    const first = await snapshot(1);
    expect(first?.approvalReview).toEqual({
      expectedTotalCents: 10000, expectedUpdatedAt: "2026-10-15T14:00:00.000Z",
      expectedLinesFingerprint: purchaseApprovalLinesFingerprint(lines),
    });
    expect(first?.order).toMatchObject({ createdBy: "creator", vendorName: "Test supplier", financialStatus: "unbilled" });
    expect(first?.order.lines).toHaveLength(1);
    expect(first?.balances).toMatchObject({ orderedPieces: 100, receivedPieces: 0, unassignedPieces: 100 });
    expect(first?.exceptions).toEqual([]);
    expect(await snapshot(1)).toEqual(first);
    await context.pool.query("UPDATE procurement.purchase_order_lines SET product_name='Changed freight terms' WHERE id=11");
    const changed = await snapshot(1);
    expect(changed?.version).not.toEqual(first?.version);
    expect(changed?.approvalReview?.expectedLinesFingerprint).not.toEqual(first?.approvalReview?.expectedLinesFingerprint);
    await context.pool.query("UPDATE procurement.purchase_order_lines SET received_qty=NULL WHERE id=10");
    const disputed = await snapshot(1);
    expect(disputed?.approvalReview).toBeNull();
    expect(disputed?.balances.receivedPieces).toBeNull();
  });

  it("observes committed changes only after leaving the read transaction and never runs a write or a lock", async () => {
    statements.length = 0;
    const version = await db.transaction(async tx => {
      const first = await readWorkspaceSnapshot(tx, 2);
      await context.pool.query(`INSERT INTO procurement.po_exceptions(po_id,kind,severity,status,title,payload_hash)
        VALUES (2,'match_mismatch','warning','open','Match failed','a'),
               (2,'overage','warning','acknowledged','Confirm overage','b'),
               (2,'overage','warning','dismissed','Ignore','c')`);
      expect(await readWorkspaceSnapshot(tx, 2)).toEqual(first);
      return first?.version;
    }, snapshotRead);
    const after = await snapshot(2);
    expect(after?.version).not.toBe(version);
    expect(after?.exceptions.map(row => row.message)).toEqual(["Match failed", "Confirm overage"]);
    expect(statements.some(text => /\b(?:update|insert|delete|truncate|for share|pg_advisory)\b/i.test(text))).toBe(false);
  });

  it("counts split packs once, subtracts reversals and verifies partial putaway against the exact receipt lot", async () => {
    await context.pool.query(`
      UPDATE procurement.purchase_order_lines SET received_qty=37 WHERE id=30;
      INSERT INTO procurement.inbound_shipments(id,shipment_number,status)
        VALUES (100,'S1','draft'),(101,'S2','delivered'),(102,'S3','cancelled');
      INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,qty_shipped)
        VALUES (201,100,3,30,30),(202,101,3,30,50),(203,102,3,30,50),(204,101,4,40,10);
      INSERT INTO procurement.receiving_orders(id,receipt_number,status,purchase_order_id,inbound_shipment_id)
        VALUES (301,'R1','closed',3,101),(302,'R2','receiving',3,100),(303,'R3','closed',4,101);
      INSERT INTO procurement.receiving_lines(id,receiving_order_id,purchase_order_line_id,inbound_shipment_line_id,product_id,
        product_variant_id,received_qty,reversed_qty,units_per_variant_snapshot,putaway_location_id,putaway_complete)
        VALUES (401,301,30,202,100,25,8,1,5,5,0),(402,301,30,202,100,21,2,0,1,6,1),
               (403,302,30,201,100,21,10,0,1,6,0),(404,303,40,204,100,21,10,0,1,6,1);
      INSERT INTO procurement.po_receipts(id,purchase_order_id,purchase_order_line_id,receiving_order_id,receiving_line_id,qty_received)
        VALUES (501,3,30,301,401,40),(502,3,30,301,402,2),(503,4,40,303,404,10);
      INSERT INTO procurement.receipt_reversals(receiving_order_id,receiving_line_id,qty,base_units_reversed,reason,idempotency_key)
        VALUES (301,401,1,5,'Counting correction','reverse-1');
      INSERT INTO inventory.inventory_transactions(id,receiving_line_id,receiving_order_id,transaction_type,
        inventory_lot_id,product_variant_id,to_location_id,variant_qty_delta)
        VALUES (1,401,301,'receipt',51,25,5,8);
      INSERT INTO inventory.inventory_lots VALUES (51,4,0,25,5),(52,20,0,25,5);
      INSERT INTO inventory.inventory_levels VALUES (25,5,24,0);
      INSERT INTO public.audit_events(id,actor,action,target) VALUES (11,'operator','procurement.receiving.putaway_moved','receiving-line:401');
      INSERT INTO procurement.putaway_movement_allocations(transfer_id,audit_id,receiving_line_id,command_key,task_version,request_hash,
        variant_quantity,actor,occurred_at,result) VALUES (123,11,401,'command-1',repeat('b',64),repeat('a',64),3,'operator',now(),'{}');
      INSERT INTO procurement.receipt_cost_requests(receiving_order_id,purchase_order_line_id,requested_by,requested_at)
        VALUES (301,30,'operator',now())`);
    const view = await snapshot(3);
    expect(view?.balances).toMatchObject({
      orderedPieces: 100, receivedPieces: 37, openPieces: 63, assignedPieces: 43, unassignedPieces: 20, pendingPutawayPieces: 20,
    });
    expect(view?.sources.receipts.map(row => row.number)).toEqual(["R1", "R2"]);
    expect(view?.sources.shipments.map(row => row.number)).toEqual(["S1", "S2", "S3"]);
    expect(view?.costing).toEqual({ status: "pending", pendingCount: 1 });
    expect(view?.exceptions).toEqual([]);
    await context.pool.query(`
      INSERT INTO procurement.receipt_cost_attempts(request_id,state,result,recorded_by,recorded_at)
      SELECT id,'applied',jsonb_build_object('summary',jsonb_build_object('requestId',id,'purchaseOrderLineId',30,
        'state','applied','issues','[]'::jsonb,'attemptRecorded',true)),'worker',now()
      FROM procurement.receipt_cost_requests WHERE receiving_order_id=301`);
    const attempted = await snapshot(3);
    expect(attempted?.costing).toEqual({ status: "attempted", pendingCount: 0 });
    expect(attempted?.version).not.toEqual(view?.version);
    await context.pool.query(`
      INSERT INTO procurement.receipt_cost_attempts(request_id,state,result,recorded_by,recorded_at)
      SELECT id,'retry_required','{}','worker',now() FROM procurement.receipt_cost_requests WHERE receiving_order_id=301`);
    expect((await snapshot(3))?.costing).toEqual({ status: "review_required", pendingCount: null });
    await context.pool.query(`UPDATE inventory.inventory_lots SET qty_on_hand=3 WHERE id=51`);
    const conflict = await snapshot(3);
    expect(conflict?.balances.pendingPutawayPieces).toBeNull();
    expect(conflict?.exceptions.map(row => row.code)).toContain("PUTAWAY_REVIEW");
    await context.pool.query(`UPDATE procurement.receipt_reversals SET base_units_reversed=1 WHERE receiving_line_id=401`);
    expect((await snapshot(3))?.balances).toMatchObject({ receivedPieces: null, assignedPieces: null, openPieces: null });
  });

  it("keeps billed, paid, credited, and unapplied advance cash distinct across repeated applications", async () => {
    await context.pool.query(`
      UPDATE procurement.purchase_orders SET invoiced_total_cents=800000, paid_total_cents=150000,
        outstanding_cents=650000, financial_status='paid' WHERE id=5;
      INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,invoiced_amount_cents,
        paid_amount_cents,credited_amount_cents,balance_cents)
        VALUES (101,'INV-101',1,'partially_paid',10000,3000,1000,6000),(102,'INV-102',1,'voided',2500,0,0,0);
      INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id) VALUES (101,5),(102,5);
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,purchase_order_line_id,line_number,
        qty_invoiced,unit_cost_cents,line_total_cents)
        VALUES (1,101,50,1,10,100,1000),(2,101,50,2,90,100,9000);
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents,status)
        VALUES (110,'PAY-110',1,'2026-10-01','wire',5000,'completed'),(111,'PAY-111',1,'2026-10-02','wire',800,'completed'),
               (112,'PAY-112',1,'2026-10-02','wire',300,'voided'),(113,'PAY-113',1,'2026-10-02','wire',7777,'completed');
      INSERT INTO procurement.ap_payment_allocations(ap_payment_id,vendor_invoice_id,applied_amount_cents)
        VALUES (110,101,1000),(110,101,2000),(112,101,300);
      INSERT INTO procurement.po_deposits(ap_payment_id,purchase_order_id) VALUES (110,5),(111,5),(112,5);
      INSERT INTO procurement.supplier_credits(id,source_invoice_id,vendor_id,source_snapshot,supplier_reference,
        credit_calendar_date,total_amount_cents,status,reason,created_by,created_at)
        VALUES (8,101,1,'{}','SUP-8','2026-10-02',1000,'approved','Damaged','operator',now());
      INSERT INTO procurement.supplier_credit_lines(supplier_credit_id,invoice_line_id,amount_cents,source_key,disposition,created_at)
        VALUES (8,1,1000,'price_reduction:product','{"kind":"price_reduction","component":"product"}',now());
      INSERT INTO procurement.supplier_credit_applications(supplier_credit_id,vendor_invoice_id,applied_amount_cents,actor_id,recorded_at,reason)
        VALUES (8,101,1000,'operator',now(),'Damaged')`);
    const paid = await snapshot(5);
    expect(paid?.balances).toMatchObject({
      billedCents: 10000, paidCents: 3000, creditedCents: 1000, outstandingCents: 6000, advanceCents: 5800, unappliedAdvanceCents: 2800,
    });
    expect(paid?.order.financialStatus).toBe("payment_due");
    expect(paid?.sources.payments.map(row => row.number)).toEqual(["PAY-110", "PAY-111", "PAY-112"]);
    expect(paid?.exceptions).toEqual([]);
    const compared = await db.transaction(tx => readWorkspaceSettlement(tx, 5, true), snapshotRead);
    expect(compared?.snapshot).toEqual(paid);
    expect(compared?.lineCosts?.lines).toMatchObject([{
      lineId: "50", orderCents: 10000, unitMills: 10000,
      billing: { invoiceIds: ["101"], billedPieces: 100, billedCents: 10000, differenceCents: 0, priceVariance: false },
    }]);

    await context.pool.query("UPDATE procurement.ap_payments SET total_amount_cents=2500 WHERE id=110");
    const invalid = await snapshot(5);
    expect(invalid?.balances).toMatchObject({ paidCents: null, outstandingCents: null, unappliedAdvanceCents: null });
    expect(invalid?.exceptions.map(row => row.code)).toContain("PAYMENT_EVIDENCE_REVIEW");
    await context.pool.query(`UPDATE procurement.ap_payments SET total_amount_cents=5000 WHERE id=110;
      INSERT INTO procurement.supplier_credit_application_reversals(application_id,actor_id,recorded_at,reason)
        SELECT id,'operator',now(),'Reverse' FROM procurement.supplier_credit_applications WHERE supplier_credit_id=8`);
    expect((await snapshot(5))?.balances.creditedCents).toBeNull();
  });

  it("attributes shared bills by line but refuses an unproven partial cash split", async () => {
    await context.pool.query(`
      INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,invoiced_amount_cents,
        paid_amount_cents,balance_cents) VALUES (201,'INV-201',1,'partially_paid',7500,1000,6500);
      INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id) VALUES (201,6),(201,7);
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,purchase_order_line_id,line_number,
        qty_invoiced,unit_cost_cents,line_total_cents) VALUES (21,201,60,1,25,100,2500),(22,201,70,2,50,100,5000);
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents)
        VALUES (210,'PAY-210',1,'2026-10-02','wire',1000);
      INSERT INTO procurement.ap_payment_allocations(ap_payment_id,vendor_invoice_id,applied_amount_cents)
        VALUES (210,201,1000)`);
    const split = await snapshot(6);
    expect(split?.balances).toMatchObject({ billedCents: 2500, paidCents: null, outstandingCents: null });
    expect(split?.exceptions.map(row => row.code)).toContain("PO_SHARED_INVOICE_PARTIAL_PAYMENT");
    expect((await snapshot(7))?.balances.billedCents).toBe(5000);
    await context.pool.query("DELETE FROM procurement.vendor_invoice_po_links WHERE vendor_invoice_id=201 AND purchase_order_id=6");
    const orphan = await snapshot(6);
    expect(orphan?.balances.billedCents).toBeNull();
    expect(orphan?.exceptions.map(row => row.code)).toContain("PO_INVOICE_OWNERSHIP_INVALID");
  });

  it("keeps query count independent of shipments, lines and invoice count", async () => {
    async function readCount(id: number, count: number) {
      const seed = [
        `INSERT INTO procurement.inbound_shipments(id,shipment_number,status)
          SELECT $1::int*1000+n,'S-'||$1::int||'-'||n,'draft' FROM generate_series(1,$2::int) n`,
        `INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,qty_shipped)
          SELECT $1::int*1000+n,$1::int*1000+n,$1::int,$1::int*10,1 FROM generate_series(1,$2::int) n`,
        `INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,invoiced_amount_cents,balance_cents)
          SELECT $1::int*1000+n,'INV-'||$1::int||'-'||n,1,'received',100,100 FROM generate_series(1,$2::int) n`,
        `INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id)
          SELECT $1::int*1000+n,$1::int FROM generate_series(1,$2::int) n`,
        `INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,purchase_order_line_id,line_number,
          qty_invoiced,unit_cost_cents,line_total_cents)
          SELECT $1::int*1000+n,$1::int*1000+n,$1::int*10,1,1,100,100 FROM generate_series(1,$2::int) n`,
      ];
      for (const statement of seed) await context.pool.query(statement, [id, count]);
      statements.length = 0;
      const result = await snapshot(id);
      expect(result?.order.financialStatus).toBe("awaiting_approval");
      expect(result?.balances.billedCents).toBe(count * 100);
      expect(result?.balances.assignedPieces).toBe(count);
      expect(result?.sources.shipments.length).toBe(count);
      return statements.length;
    }
    expect(await readCount(8, 1)).toBe(await readCount(9, 75));
  });

  it("rejects rounded high-value terms before creating any review fingerprint", async () => {
    await context.pool.query("UPDATE procurement.purchase_order_lines SET unit_cost_mills=9007199254740993 WHERE id=100");
    await expect(snapshot(10)).rejects.toThrow("Unrepresentable purchase terms");
  });

  it("keeps an unposted quarantined count out of the PO balance", async () => {
    await context.pool.query(`
      INSERT INTO procurement.receiving_orders(id,receipt_number,status,purchase_order_id) VALUES (308,'HELD','receiving',2);
      INSERT INTO procurement.receiving_quarantine_observations(id,receiving_order_id,purchase_order_line_id,
        observed_qty,received_qty,returned_qty,awaiting_receipt_qty,version,units_per_variant_snapshot)
        VALUES (1,308,20,10,0,1,0,1,5)`);
    const view = await snapshot(2);
    expect(view?.balances).toMatchObject({ openPieces: 100, receivedPieces: 0 });
    expect(view?.exceptions).toContainEqual(expect.objectContaining({ code: "CUSTODY_REVIEW", sourceId: "308" }));
    await context.pool.query("UPDATE procurement.receiving_quarantine_observations SET received_qty=9 WHERE id=1");
    const conflict = await snapshot(2);
    expect(conflict?.balances.receivedPieces).toBeNull();
    expect(conflict?.exceptions.map(item => item.code)).toContain("RECEIPT_EVIDENCE_REVIEW");
  });
});
