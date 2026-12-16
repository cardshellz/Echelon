import { readFileSync } from "node:fs";
import { poRevisions } from "@shared/schema";
import { fixtureTable } from "./shipment-line-fixture";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installFlowLifecycleWrites } from "./procurement-lifecycle-write.fixture";
import { createFlowCostHarness, seedFlowMasterData, FLOW_ACTOR, type FlowCostHarness } from "./procurement-flow-cost.fixture";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const integration = url && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;

integration.sequential("PO advances through HTTP, transactional AP and PostgreSQL", () => {
  let harness: FlowCostHarness;
  let ownsLegacyTable = false;
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    harness = await createFlowCostHarness(url!);
    await seedFlowMasterData(harness);
    await installFlowLifecycleWrites(harness);
    // The legacy-key guard on draft replacement needs this otherwise empty table.
    const legacy = await harness.pool.query("SELECT to_regclass('public.idempotency_keys') AS existing");
    if (legacy.rows[0].existing) throw new Error("The advance fixture requires a fresh legacy key table.");
    await harness.pool.query(readFileSync("migrations/0085_idempotency_keys.sql", "utf8"));
    ownsLegacyTable = true;
    await harness.pool.query(fixtureTable(poRevisions));
    await harness.pool.query(`
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,physical_status,subtotal_cents,total_cents)
        SELECT i,'ADV-'||i,5,'sent','sent',10000,10000 FROM generate_series(101,126) i;
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,product_variant_id,sku,
        order_qty,unit_cost_cents,unit_cost_mills,total_product_cost_cents,packaging_cost_cents,line_total_cents,status)
        SELECT i,i,1,100,201,'PROC-UAT-FLOW-A-EACH',100,100,10000,10000,0,10000,'open' FROM generate_series(101,126) i;
      UPDATE procurement.purchase_order_lines SET received_qty=order_qty
        WHERE purchase_order_id IN (107,108,112,113,116,117,118,119,120,121);
      UPDATE procurement.purchase_orders SET status='draft',physical_status='draft',subtotal_cents=400,total_cents=400
        WHERE id IN (103,104);
      UPDATE procurement.purchase_order_lines SET order_qty=4,total_product_cost_cents=400,line_total_cents=400
        WHERE purchase_order_id IN (103,104)`);
    const { registerPurchaseOrderRoutes } = await import("../../interfaces/http/purchase-order.routes");
    const { registerApLedgerRoutes } = await import("../../interfaces/http/ap-ledger.routes");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.session = { user: { id: FLOW_ACTOR, role: "admin" } } as Request["session"];
      next();
    });
    app.locals.services = { purchasing: harness.purchasing, shipmentTracking: harness.shipment } as typeof app.locals.services;
    registerPurchaseOrderRoutes(app);
    registerApLedgerRoutes(app);
    server = createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    try {
      if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      try {
        if (ownsLegacyTable) await harness.pool.query("DROP TABLE public.idempotency_keys");
      } finally {
        await harness?.dispose();
      }
    }
  });

  function advance(id: number, settleAgainstPo = true, amountCents = 10000) {
    return { expectedVendorId: 5, amountCents, paymentDate: "2026-09-10", paymentMethod: "wire", referenceNumber: "WIRE-" + id, settleAgainstPo };
  }

  async function post(id: number, key: string, body: unknown, suffix = "") {
    return send("/api/purchase-orders/" + id + "/deposits" + suffix, key, body);
  }

  async function send(path: string, key: string, body: unknown, method = "POST") {
    const response = await fetch(origin + path, {
      method,
      headers: { "Content-Type": "application/json", "Idempotency-Key": "advance:" + key },
      body: JSON.stringify(body),
    });
    return { status: response.status, replayed: response.headers.get("Idempotency-Replayed"), body: await response.json() };
  }

  async function effects(id: number) {
    // Look for the wire independently of the PO link, so orphaned AP payments are visible.
    const { rows } = await harness.pool.query(`SELECT
      (SELECT count(*)::int FROM procurement.ap_payments WHERE reference_number = $1) AS payments,
      (SELECT count(*)::int FROM procurement.po_deposits WHERE purchase_order_id = $2) AS links,
      (SELECT count(*)::int FROM procurement.vendor_invoice_po_links WHERE purchase_order_id = $2) AS bills,
      (SELECT coalesce(sum(a.applied_amount_cents),0)::int FROM procurement.ap_payment_allocations a
        JOIN procurement.ap_payments p ON p.id = a.ap_payment_id WHERE p.reference_number = $1) AS applied`,
    ["WIRE-" + id, id]);
    return rows[0];
  }

  const empty = { payments: 0, links: 0, bills: 0, applied: 0 };
  const oneAdvance = { ...empty, payments: 1, links: 1 };

  it("rolls back AP with its link when the link insert fails", async () => {
    await harness.pool.query("ALTER TABLE procurement.po_deposits ADD CONSTRAINT fail_link CHECK (purchase_order_id <> 101)");
    try {
      const result = await post(101, "link", advance(101));
      expect(await effects(101)).toEqual(empty);
      expect(result.status).toBe(422);
    } finally {
      await harness.pool.query("ALTER TABLE procurement.po_deposits DROP CONSTRAINT fail_link");
    }
    expect(await post(101, "link", advance(101))).toMatchObject({ status: 422, replayed: "true" });
    expect(await effects(101)).toEqual(empty);
  });

  it("returns the original receipt after a lost reply and later bill approval without applying cash", async () => {
    const bill = await harness.ap.createInvoice({
      invoiceNumber: "INV-102", vendorId: 5, poIds: [102], currency: "USD", createdBy: FLOW_ACTOR,
    });
    const first = await fetch(origin + "/api/purchase-orders/102/deposits", {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "advance:lost" },
      body: JSON.stringify(advance(102)),
    });
    expect(first.status).toBe(201);
    await first.body?.cancel();
    const saved = (await harness.pool.query(
      "SELECT response_body FROM public.financial_command_results WHERE idempotency_key='advance:lost'",
    )).rows[0].response_body;
    expect(saved.depositSummary.unappliedDepositCents).toBe(10000);
    await harness.ap.approveInvoice(bill.id, FLOW_ACTOR);
    const retry = await post(102, "lost", advance(102));
    expect(retry.replayed).toBe("true");
    expect(await effects(102)).toEqual({ ...oneAdvance, bills: 1 });
    expect(retry.body).toEqual(saved);
  });

  it.each([[103, true], [104, false]] as const)("rejects draft %i before posting any cash or bills", async (id, settle) => {
    const result = await post(id, "draft-" + id, advance(id, settle, 200));
    expect(await effects(id)).toEqual(empty);
    expect(result.status).toBe(409);
  });

  it("treats the legacy settlement flag as an advance only and requires a specific bill to apply it", async () => {
    const result = await post(105, "legacy", advance(105));
    expect(result.status).toBe(201);
    expect(await effects(105)).toEqual(oneAdvance);
    const old = await post(105, "implicit", {}, "/" + result.body.id + "/settle-po");
    expect(old.status).toBe(409);
    expect(await effects(105)).toEqual(oneAdvance);
  });

  it("serializes competing keys for one wire", async () => {
    const replies = await Promise.all(["left", "right"].map(key => post(106, key, advance(106, false, 200))));
    expect(await effects(106)).toEqual(oneAdvance);
    expect(replies.map(r => r.status).sort()).toEqual([201, 409]);
    const next = await post(106, "second-installment", { ...advance(106, false, 200), referenceNumber: "WIRE-106-B" });
    expect(next.status).toBe(201);
    expect(next.body.depositSummary.totalDepositCents).toBe(400);
  });

  it("requires supplier and source identity even through the legacy adapter", async () => {
    expect(await post(122, "no-supplier", { ...advance(122), expectedVendorId: undefined }))
      .toMatchObject({ status: 400, body: { details: { code: "PO_DEPOSIT_VENDOR_REQUIRED" } } });
    expect(await post(122, "no-source", { ...advance(122), referenceNumber: "  " }))
      .toMatchObject({ status: 400, body: { details: { code: "PO_DEPOSIT_REFERENCE_REQUIRED" } } });
    expect(await effects(122)).toEqual(empty);
  });

  it("records 30% of $2,000 through AP and rejects a changed amount under a new key on the other route", async () => {
    await harness.pool.query(`UPDATE procurement.purchase_orders SET subtotal_cents=200000,total_cents=200000 WHERE id=123;
      UPDATE procurement.purchase_order_lines SET order_qty=2000,total_product_cost_cents=200000,line_total_cents=200000 WHERE id=123`);
    const input = { ...advance(123, false, 60000), settleAgainstPo: undefined, purchaseOrderId: 123, depositPercent: 30 };
    const first = await send("/api/ap/advances", "ap-advance", input);
    expect(first).toMatchObject({ status: 201, body: { vendorId: 5, depositSummary: { unappliedDepositCents: 60000 } } });
    expect(await send("/api/ap/advances", "ap-advance", input)).toEqual({ ...first, replayed: "true" });
    expect(await post(123, "fresh-key", { ...advance(123, false, 60001), referenceNumber: " wire-123 " }))
      .toMatchObject({ status: 409, body: { details: { code: "AP_PAYMENT_DUPLICATE_REFERENCE_ON_PO" } } });
    expect(await effects(123)).toEqual(oneAdvance);
  });

  it("waits for a simultaneous supplier edit and rechecks its committed identity before posting cash", async () => {
    const edit = await harness.pool.connect();
    try {
      await edit.query("BEGIN");
      const changed = await edit.query("UPDATE procurement.purchase_orders SET vendor_id=6 WHERE id=124 RETURNING pg_backend_pid() AS pid");
      const attempt = post(124, "supplier-edit", advance(124));
      let blocked = false;
      for (let i = 0; i < 1000 && !blocked; i++) {
        const locks = await harness.pool.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%purchase_orders%'`,
        [changed.rows[0].pid]);
        blocked = locks.rows.length > 0;
      }
      await edit.query("COMMIT");
      expect(await attempt).toMatchObject({ status: 409, body: { details: { code: "PO_DEPOSIT_VENDOR_CHANGED" } } });
      expect(blocked).toBe(true);
      expect(await effects(124)).toEqual(empty);
    } finally {
      await edit.query("ROLLBACK");
      edit.release();
    }
  });

  it("only applies an approved, linked bill with exact balance evidence on both endpoints", async () => {
    const result = await post(107, "manual", advance(107, false));
    const payment = result.body.depositSummary.deposits[0];
    const bill = await harness.ap.createInvoice({
      invoiceNumber: "INV-107", vendorId: 5, poIds: [107], currency: "USD", createdBy: FLOW_ACTOR,
    });
    const other = await harness.ap.createInvoice({
      invoiceNumber: "INV-108", vendorId: 5, poIds: [108], currency: "USD", createdBy: FLOW_ACTOR,
    });
    await harness.ap.approveInvoice(other.id, FLOW_ACTOR);
    const path = "/" + payment.apPaymentId + "/apply";
    const generic = "/api/ap-payments/" + payment.apPaymentId + "/applications";
    const application = {
      expectedVersion: payment.balanceVersion,
      allocations: [{ vendorInvoiceId: bill.id, appliedAmountCents: 6000 }],
      reason: "Apply the reviewed wire to this approved bill",
    };
    const wrong = { ...application, allocations: [{ vendorInvoiceId: other.id, appliedAmountCents: 6000 }] };
    expect((await post(107, "unapproved", application, path)).status).toBe(409);
    expect((await post(107, "wrong-bill", wrong, path)).status).toBe(409);
    expect((await post(108, "wrong-po", wrong, path)).status).toBe(404);
    expect((await send(generic, "wrong-ap-bill", wrong)).status).toBe(409);
    expect(await effects(107)).toEqual({ ...oneAdvance, bills: 1 });
    await harness.ap.approveInvoice(bill.id, FLOW_ACTOR);
    const first = await post(107, "explicit", application, path);
    expect(first.status).toBe(200);
    expect(first.body.depositSummary.unappliedDepositCents).toBe(4000);
    expect((await send(generic, "stale", application)).status).toBe(409);
    const last = await send(generic, "remainder", { ...application,
      expectedVersion: first.body.paymentBalance.version,
      allocations: [{ vendorInvoiceId: bill.id, appliedAmountCents: 4000 }],
    });
    expect(last.status).toBe(200);
    expect(await post(107, "explicit", application, path)).toEqual({ ...first, replayed: "true" });
    expect(await post(107, "manual", advance(107, false))).toEqual({ ...result, replayed: "true" });
    expect(await effects(107)).toEqual({ ...oneAdvance, bills: 1, applied: 10000 });
  });

  it("blocks a supplier swap and deletion on a legacy draft with an existing advance", async () => {
    expect((await post(109, "legacy-draft", advance(109, false))).status).toBe(201);
    const { rows } = await harness.pool.query(`UPDATE procurement.purchase_orders SET status='draft',physical_status='draft'
      WHERE id=109 RETURNING updated_at`);
    const payload = { vendor_id: 6, expected_updated_at: rows[0].updated_at.toISOString(), lines: [{
      client_id: "draft-line", line_id: 109, product_id: 100, expected_receive_variant_id: 201,
      expected_receive_units_per_variant: 1, quantity_ordered: 100, pricing_source: "manual",
      pricing: { basis: "per_piece", quantityPieces: 100, unitCostMills: 10000 },
    }] };
    const draft = await send("/api/purchase-orders/109/draft", "change-supplier", payload, "PUT");
    expect(draft.status, JSON.stringify(draft.body)).toBe(409);
    expect(draft.body.code).toBe("PO_DRAFT_HAS_FINANCIAL_ACTIVITY");
    await expect(harness.purchasing.deletePO(109)).rejects.toMatchObject({
      statusCode: 409, details: { code: "PO_DRAFT_HAS_FINANCIAL_ACTIVITY" },
    });
    expect(await effects(109)).toEqual(oneAdvance);
  });

  it("shows a historical supplier mismatch without attributing its cash to the new supplier", async () => {
    const recorded = await post(114, "legacy-mismatch", advance(114, false));
    expect(recorded.status).toBe(201);
    await harness.pool.query("UPDATE procurement.purchase_orders SET vendor_id=6 WHERE id=114");
    const response = await fetch(origin + "/api/purchase-orders/114/deposits");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      totalDepositCents: 0, unappliedDepositCents: 0,
      deposits: [{ vendorId: 5, balanceState: "review_required", unappliedAmountCents: null }],
    });
    expect(await post(114, "legacy-mismatch", advance(114, false))).toEqual({ ...recorded, replayed: "true" });
  });

  it("rejects PO claims sent to the ordinary AP payment route", async () => {
    const direct = await send("/api/ap-payments", "no-bypass", {
      purchaseOrderId: 103, vendorId: 5, paymentDate: "2026-09-10", paymentMethod: "wire",
      totalAmountCents: 200, referenceNumber: "WIRE-103", allocations: [],
    });
    expect(direct.status).toBe(400);
    expect(await effects(103)).toEqual(empty);
  });

  it("recovers one payment across racing identical requests and rejects changing the original economics", async () => {
    const request = { ...advance(110, false), expectedVendorId: 5 };
    const replies = await Promise.all([post(110, "race", request), post(110, "race", request)]);
    expect(replies.some(result => result.status === 201 && result.replayed === "false")).toBe(true);
    const retry = await post(110, "race", request);
    expect(retry.replayed).toBe("true");
    expect(await post(110, "race", { ...request, amountCents: 5000 })).toMatchObject({
      status: 422, body: { code: "FINANCIAL_COMMAND_IDEMPOTENCY_KEY_REUSED" },
    });
    expect(await effects(110)).toEqual(oneAdvance);
  });

  it("rejects changed vendor, invalid date and unsafe amount without cash", async () => {
    expect((await post(111, "vendor", { ...advance(111), expectedVendorId: 6 })).status).toBe(409);
    expect((await post(111, "date", { ...advance(111), paymentDate: "2026-02-29" })).status).toBe(400);
    expect((await post(111, "overflow", advance(111, false, Number.MAX_SAFE_INTEGER + 1))).status).toBe(400);
    expect(await effects(111)).toEqual(empty);
  });

  it("does not let an allocated payment duplicate an advance by changing routes or case", async () => {
    const bill = await harness.ap.createInvoice({
      invoiceNumber: "INV-112", vendorId: 5, poIds: [112], currency: "USD", createdBy: FLOW_ACTOR,
    });
    await harness.ap.approveInvoice(bill.id, FLOW_ACTOR);
    expect((await post(112, "advance-first", advance(112, false, 2000))).status).toBe(201);
    const payment = { vendorId: 5, paymentDate: "2026-09-10", paymentMethod: "wire",
      totalAmountCents: 2000, referenceNumber: " wire-112 ",
      allocations: [{ vendorInvoiceId: bill.id, appliedAmountCents: 2000 }] };
    expect(await send("/api/ap-payments", "duplicate-invoice-payment", payment)).toMatchObject({
      status: 409, body: { details: { code: "AP_PAYMENT_DUPLICATE_REFERENCE_ON_PO" } },
    });
    const independent = { ...payment, referenceNumber: "WIRE-112-B" };
    expect((await send("/api/ap-payments", "invoice-first", independent)).status).toBe(201);
    expect(await post(112, "duplicate-advance", { ...advance(112, false, 2000), referenceNumber: independent.referenceNumber }))
      .toMatchObject({ status: 409, body: { details: { code: "AP_PAYMENT_DUPLICATE_REFERENCE_ON_PO" } } });
  });

  it("rejects a stale advance percentage and permits an independently reviewed manual amount", async () => {
    const wire = advance(115, false, 2000);
    expect(await post(115, "stale-percent", { ...wire, depositPercent: 30 })).toMatchObject({
      status: 409, body: { details: { code: "PO_DEPOSIT_AMOUNT_CHANGED" } },
    });
    expect(await effects(115)).toEqual(empty);
    expect((await post(115, "manual-amount", { ...wire, depositPercent: null })).status).toBe(201);
    expect(await effects(115)).toEqual(oneAdvance);
  });

  async function approvedBill(poId: number) {
    const bill = await harness.ap.createInvoice({
      invoiceNumber: "INV-" + poId, vendorId: 5, poIds: [poId], currency: "USD", createdBy: FLOW_ACTOR,
    });
    await harness.ap.approveInvoice(bill.id, FLOW_ACTOR);
    return bill;
  }

  it("detects a matching wire when unallocated cash first acquires a PO, preserving unrelated splits and repeat applications", async () => {
    const bill = await approvedBill(116);
    const unrelated = await approvedBill(117);
    expect((await post(116, "existing-advance", advance(116, false, 2000))).status).toBe(201);
    const recorded = await send("/api/ap-payments", "unallocated", {
      vendorId: 5, paymentDate: "2026-09-10", paymentMethod: "wire",
      totalAmountCents: 2000, referenceNumber: " wire-116 ", allocations: [],
    });
    expect(recorded.status).toBe(201);
    const path = "/api/ap-payments/" + recorded.body.paymentId + "/applications";
    const apply = (vendorInvoiceId: number, expectedVersion: string) => ({
      expectedVersion, reason: "Apply one half of the reviewed transfer",
      allocations: [{ vendorInvoiceId, appliedAmountCents: 1000 }],
    });
    const original = recorded.body.paymentBalance.version;
    const conflict = await send(path, "overlap", apply(bill.id, original));
    expect(conflict).toMatchObject({
      status: 409, body: { details: { code: "AP_PAYMENT_DUPLICATE_REFERENCE_ON_PO" } },
    });
    expect(await send(path, "overlap", apply(bill.id, original))).toEqual({ ...conflict, replayed: "true" });
    const first = await send(path, "other-po", apply(unrelated.id, original));
    expect(first.status).toBe(200);
    const second = await send(path, "other-po-remainder", apply(unrelated.id, first.body.paymentBalance.version));
    expect(second.body.paymentBalance).toMatchObject({ state: "fully_applied", appliedAmountCents: 2000 });
  });

  it.each([118, 119])("matches a retained line-only source in either payment direction for PO %i", async id => {
    const bill = await approvedBill(id);
    const line = await harness.pool.query(
      "SELECT purchase_order_line_id FROM procurement.vendor_invoice_lines WHERE vendor_invoice_id = $1", [bill.id],
    );
    expect(line.rows).toEqual([{ purchase_order_line_id: id }]);
    const pay = () => send("/api/ap-payments", "line-payment-" + id, {
      vendorId: 5, paymentDate: "2026-09-10", paymentMethod: "wire", totalAmountCents: 2000,
      referenceNumber: "WIRE-" + id, allocations: [{ vendorInvoiceId: bill.id, appliedAmountCents: 2000 }],
    });
    const deposit = () => post(id, "line-advance-" + id, advance(id, false, 2000));
    const advanceFirst = id === 118;
    expect((await (advanceFirst ? deposit() : pay())).status).toBe(201);
    await harness.pool.query("DELETE FROM procurement.vendor_invoice_po_links WHERE vendor_invoice_id = $1", [bill.id]);
    expect(await (advanceFirst ? pay() : deposit())).toMatchObject({
      status: 409, body: { details: { code: "AP_PAYMENT_DUPLICATE_REFERENCE_ON_PO" } },
    });
    expect(await effects(id)).toEqual(advanceFirst ? oneAdvance : { ...empty, payments: 1, applied: 2000 });
  });

  it("admits exactly one racing application of the same wire to the same order", async () => {
    const bill = await approvedBill(120);
    const transfers = await Promise.all(["WIRE-120", "WIRE-120-B"].map((referenceNumber, index) =>
      send("/api/ap-payments", "unassigned-" + index, {
        vendorId: 5, paymentDate: "2026-09-10", paymentMethod: "wire",
        totalAmountCents: 2000, referenceNumber, allocations: [],
      }),
    ));
    expect(transfers.map(result => result.status)).toEqual([201, 201]);
    const duplicate = await send("/api/ap-payments", "unassigned-duplicate", {
      vendorId: 5, paymentDate: "2026-09-10", paymentMethod: "wire",
      totalAmountCents: 2300, referenceNumber: " wire-120 ", allocations: [],
    });
    expect(duplicate.status).toBe(409);
    // Two historical unassigned copies can predate the recording guard.
    await harness.pool.query("UPDATE procurement.ap_payments SET reference_number=' wire-120 ' WHERE id=$1",
      [transfers[1].body.paymentId]);
    const applications = await Promise.all(transfers.map(({ body }, index) =>
      send("/api/ap-payments/" + body.paymentId + "/applications", "race-apply-" + index, {
        expectedVersion: body.paymentBalance.version,
        reason: "Apply one half of the transfer",
        allocations: [{ vendorInvoiceId: bill.id, appliedAmountCents: 1000 }],
      }),
    ));
    expect(applications.map(result => result.status).sort()).toEqual([200, 409]);
    expect(applications.find(result => result.status === 409)?.body.details.code)
      .toBe("AP_PAYMENT_DUPLICATE_REFERENCE_ON_PO");
    const applied = await harness.pool.query(
      "SELECT applied_amount_cents::int AS cents FROM procurement.ap_payment_allocations WHERE vendor_invoice_id=$1",
      [bill.id],
    );
    expect(applied.rows).toEqual([{ cents: 1000 }]);
  });

  it("allows explicit settlement of a cancelled order's approved bill without reopening advances", async () => {
    const recorded = await post(121, "before-cancellation", advance(121, false));
    expect(recorded.status).toBe(201);
    const payment = recorded.body.depositSummary.deposits[0];
    const bill = await approvedBill(121);
    // Historical cancellations can retain AP work. Reproduce that state without
    // using cancellation as an approval or changing the bill or original wire.
    await harness.pool.query("UPDATE procurement.purchase_orders SET status='cancelled',physical_status='cancelled' WHERE id=121");
    const blocked = await post(121, "after-cancellation", { ...advance(121, false), referenceNumber: "SECOND-121" });
    expect(blocked).toMatchObject({ status: 409, body: { details: { code: "PO_DEPOSIT_PO_NOT_APPROVED" } } });
    expect(await effects(121)).toEqual({ ...oneAdvance, bills: 1 });
    const application = {
      expectedVersion: payment.balanceVersion,
      allocations: [{ vendorInvoiceId: bill.id, appliedAmountCents: 10000 }],
      reason: "Apply the existing wire to the approved liability",
    };
    const path = "/" + payment.apPaymentId + "/apply";
    const applied = await post(121, "settle-approved", application, path);
    expect(applied.status).toBe(200);
    expect(await post(121, "settle-approved", application, path)).toEqual({ ...applied, replayed: "true" });
    expect(await effects(121)).toEqual({ ...oneAdvance, bills: 1, applied: 10000 });
    const { rows } = await harness.pool.query("SELECT status,physical_status FROM procurement.purchase_orders WHERE id=121");
    expect(rows).toEqual([{ status: "cancelled", physical_status: "cancelled" }]);
  });

  it("prevents payment against an approved bill for an unapproved order", async () => {
    await harness.pool.query("UPDATE procurement.purchase_orders SET status='draft',physical_status='draft' WHERE id=113");
    const bill = await harness.ap.createInvoice({
      invoiceNumber: "INV-113", vendorId: 5, poIds: [113], currency: "USD", createdBy: FLOW_ACTOR,
    });
    await harness.ap.approveInvoice(bill.id, FLOW_ACTOR);
    const payment = { vendorId: 5, paymentDate: "2026-09-10", paymentMethod: "wire",
      totalAmountCents: 2000, referenceNumber: "WIRE-113",
      allocations: [{ vendorInvoiceId: bill.id, appliedAmountCents: 2000 }] };
    const result = await send("/api/ap-payments", "draft-linked", payment);
    expect(await effects(113)).toEqual({ ...empty, bills: 1 });
    expect(result.status).toBe(409);
  });
});
