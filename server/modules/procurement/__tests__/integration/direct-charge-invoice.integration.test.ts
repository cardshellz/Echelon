import { randomUUID } from "node:crypto";
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { directChargeInvoicePreviewSchema } from "@shared/procurement/direct-charge-invoice";
import { requestLocalHttp } from "../../../../__tests__/helpers/local-http";
import { registerDirectChargeInvoiceRoutes } from "../../interfaces/http/direct-charge-invoice.routes";
import { createDirectChargeInvoiceService } from "../../application/direct-charge-invoice.service";
import { createFlowCostHarness, FLOW_ACTOR, FLOW_AT, seedFlowMasterData, type FlowCostHarness } from "./procurement-flow-cost.fixture";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const run = url && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;
const input = { purchaseOrderId: 10, chargeIds: [31, 32] };

run.sequential("AP reviews direct charges against an existing invoice", () => {
  let fixture: FlowCostHarness, server: Server, endpoint: string, invoiceId: number;
  let actor: string;
  const query = (text: string) => fixture.pool.query(text);
  const records = async () => (await query(`SELECT id,vendor_invoice_id,vendor_id,amount_cents::text
    FROM procurement.po_landed_costs ORDER BY id`)).rows;

  beforeEach(async () => {
    fixture = await createFlowCostHarness(url!);
    await seedFlowMasterData(fixture);
    await query(`
      INSERT INTO identity.auth_permissions(id,resource,action,category)
        VALUES(82,'purchasing','approve','purchasing'),(83,'purchasing','view','purchasing');
      INSERT INTO identity.auth_role_permissions(role_id,permission_id) VALUES(1,82),(1,83);
      INSERT INTO identity.users(id,username,password,role,active) VALUES('agent:ap','agent:ap','fixture-only','picker',1);
      INSERT INTO identity.auth_user_roles(user_id,role_id) VALUES('agent:ap',1);
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,physical_status,warehouse_id,currency,total_cents,subtotal_cents)
        VALUES(10,'PO-LINK-10',5,'sent','sent',1,'USD',20000,20000),(20,'PO-LINK-20',5,'sent','sent',1,'USD',20000,20000);
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,product_variant_id,order_qty,
        unit_cost_cents,unit_cost_mills,total_product_cost_cents,packaging_cost_cents,line_total_cents)
        VALUES(21,10,1,100,200,100,200,20000,20000,0,20000),(22,20,1,100,200,100,200,20000,20000,0,20000);
      INSERT INTO procurement.po_landed_costs(id,purchase_order_id,cost_type,vendor_id,amount_cents,currency,allocation_method)
        OVERRIDING SYSTEM VALUE VALUES(31,10,'freight',6,4000,'USD','by_value'),(32,10,'duty',NULL,1000,'USD','by_value'),
        (33,20,'freight',6,5000,'USD','by_value')`);
    const invoice = await fixture.ap.createInvoice({ invoiceNumber: "Carrier-42", vendorId: 6, invoicedAmountCents: 5000,
      invoiceDate: FLOW_AT, currency: "USD", createdBy: FLOW_ACTOR });
    invoiceId = invoice.id;
    await fixture.ap.approveInvoice(invoiceId, FLOW_ACTOR);
    actor = FLOW_ACTOR;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { session: { user: { id: actor, role: "admin" } } });
      next();
    });
    registerDirectChargeInvoiceRoutes(app, fixture.database);
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    endpoint = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await fixture?.dispose();
  });

  async function post(action: "preview" | "approve", body: unknown, key?: string) {
    const response = await requestLocalHttp(endpoint + "/api/vendor-invoices/" + invoiceId + "/direct-charges/" + action, {
      method: "POST", headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), replay: response.headers.get("Idempotency-Replayed") };
  }
  async function options(suffix = "") {
    const response = await requestLocalHttp(endpoint + "/api/purchase-orders/10/direct-charge-invoices" + suffix);
    return { status: response.status, body: await response.json() };
  }
  async function reviewed(selection = input) {
    const response = await post("preview", selection);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const preview = directChargeInvoicePreviewSchema.parse(response.body);
    return { preview, body: { ...selection, previewVersion: preview.previewVersion,
      approvalConfirmed: true, reason: "Matched the bill and confirmed the payee" } };
  }
  async function pay(amount: number, referenceNumber: string) {
    return fixture.ap.recordPayment({ vendorId: 6, paymentDate: FLOW_AT, paymentMethod: "wire", currency: "USD",
      referenceNumber, totalAmountCents: amount, createdBy: FLOW_ACTOR,
      allocations: [{ vendorInvoiceId: invoiceId, appliedAmountCents: amount }] }, { now: FLOW_AT });
  }

  it("finds paid and partial bills, catches a payment between review and commit, and replays without posting cash", async () => {
    const before = await records();
    expect(await options("?vendorId=6&search=freight")).toMatchObject({ status: 200, body: {
      invoices: [{ invoiceId, invoiceNumber: "Carrier-42", vendorId: 6, status: "approved", amountCents: 5000 }], hasMore: false,
    } });
    expect(await options("?search=not-a-carrier")).toMatchObject({ body: { invoices: [] } });
    await pay(1000, "PARTIAL");
    const initial = await reviewed();
    expect(initial.preview).toMatchObject({ invoiceStatus: "partially_paid", paidCents: 1000, balanceCents: 4000,
      charges: [{ vendorId: 6 }, { vendorId: null }] });
    expect(await records()).toEqual(before);
    await pay(4000, "FINAL");
    expect(await post("approve", initial.body, randomUUID())).toMatchObject({ status: 409, body: { code: "DIRECT_CHARGE_STALE" } });
    expect(await records()).toEqual(before);
    const { preview, body } = await reviewed();
    const key = randomUUID();
    expect(await post("approve", body)).toMatchObject({ status: 400 });
    expect(await post("approve", body, key)).toEqual({ status: 200, body: { linked: true, preview }, replay: "false" });
    expect(await post("approve", body, key)).toEqual({ status: 200, body: { linked: true, preview }, replay: "true" });
    expect(await post("approve", { ...body, reason: "Changed" }, key)).toMatchObject({
      status: 422, body: { code: "FINANCIAL_COMMAND_IDEMPOTENCY_KEY_REUSED" },
    });
    expect((await records()).slice(0, 2)).toEqual([
      { id: 31, vendor_id: 6, vendor_invoice_id: invoiceId, amount_cents: "4000" },
      { id: 32, vendor_id: 6, vendor_invoice_id: invoiceId, amount_cents: "1000" },
    ]);
    expect((await options("?search=Carrier-42")).body).toEqual({ invoices: [], hasMore: false });
    expect((await query("SELECT id FROM procurement.ap_payments")).rowCount).toBe(2);
    expect((await query("SELECT id FROM procurement.vendor_invoice_po_links")).rowCount).toBe(0);
    expect((await query("SELECT actor,context->>'reason' AS reason FROM public.audit_events WHERE action='procurement.direct_charge_invoice.linked'")).rows)
      .toEqual([{ actor: FLOW_ACTOR, reason: body.reason }]);
    await query("DELETE FROM identity.auth_role_permissions WHERE permission_id=82");
    expect((await post("approve", body, key)).status).toBe(403);
  });

  it("rejects a grant-bearing agent, wrong invoice, order, payee, duplicate selection, missing approval and partial claim", async () => {
    const before = await records();
    const service = createDirectChargeInvoiceService(fixture.database, () => FLOW_AT);
    actor = "agent:ap";
    expect((await options()).status).toBe(403);
    await expect(service.preview(invoiceId, input, actor)).rejects.toMatchObject({ statusCode: 403 });
    actor = FLOW_ACTOR;
    expect((await post("preview", { ...input, chargeIds: [31, 31] })).status).toBe(400);
    expect((await post("preview", { ...input, chargeIds: [31] })).status).toBe(409);
    expect((await post("preview", { ...input, chargeIds: [33] })).status).toBe(409);
    const { body } = await reviewed();
    expect((await post("approve", { ...body, approvalConfirmed: false }, randomUUID())).status).toBe(400);
    expect((await post("approve", { ...body, reason: " " }, randomUUID())).status).toBe(400);
    await query("UPDATE procurement.po_landed_costs SET invoice_number='another reference' WHERE id=31");
    expect((await post("preview", input)).status).toBe(409);
    await query("UPDATE procurement.po_landed_costs SET vendor_id=5,invoice_number=NULL WHERE id=31");
    expect((await post("preview", input)).status).toBe(409);
    await query("UPDATE procurement.po_landed_costs SET vendor_id=6 WHERE id=31");
    await query("UPDATE procurement.vendor_invoices SET approved_by=NULL");
    expect((await options()).body).toEqual({ invoices: [], hasMore: false });
    expect((await post("preview", input)).status).toBe(409);
    expect(await records()).toEqual(before);
  });

  it("excludes malformed receipt, payment and freight evidence, including reverse-only ownership", async () => {
    const { body } = await reviewed();
    await query("UPDATE procurement.vendor_invoices SET status='paid',paid_amount_cents=5000,balance_cents=0");
    expect((await options()).body).toEqual({ invoices: [], hasMore: false });
    expect((await post("approve", body, randomUUID())).status).toBe(409);
    await query(`UPDATE procurement.vendor_invoices SET status='approved',paid_amount_cents=0,balance_cents=5000;
      INSERT INTO procurement.inbound_shipments(id,shipment_number,status) VALUES(1,'SHIP-GUARD','closed');
      INSERT INTO procurement.inbound_freight_costs(id,inbound_shipment_id,vendor_id,cost_type,actual_cents,currency,vendor_invoice_id)
        SELECT 2,1,6,'freight',5000,'USD',id FROM procurement.vendor_invoices`);
    expect((await options()).body).toEqual({ invoices: [], hasMore: false });
    expect((await post("preview", input)).status).toBe(409);
    await query(`DELETE FROM procurement.inbound_freight_costs;
      INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id)
        SELECT id,20 FROM procurement.vendor_invoices`);
    expect((await post("preview", input)).status).toBe(409);
  });

  it("serializes competing approval across two POs and rejects void of the resulting linked liability", async () => {
    const left = await reviewed(), right = await reviewed({ purchaseOrderId: 20, chargeIds: [33] });
    const results = await Promise.all([post("approve", left.body, randomUUID()), post("approve", right.body, randomUUID())]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    expect((await query("SELECT DISTINCT purchase_order_id FROM procurement.po_landed_costs WHERE vendor_invoice_id IS NOT NULL")).rowCount).toBe(1);
    await expect(fixture.ap.voidInvoice(invoiceId, "Operator correction", FLOW_ACTOR))
      .rejects.toMatchObject({ details: { code: "AP_DIRECT_CHARGE_CLAIM" } });
    expect((await query("SELECT status FROM procurement.vendor_invoices")).rows).toEqual([{ status: "approved" }]);
  });

  it("invalidates a changed charge and rolls back the full link on an audit failure", async () => {
    const initial = await reviewed();
    await query("UPDATE procurement.po_landed_costs SET notes='new evidence',updated_at=updated_at+interval '1 minute' WHERE id=31");
    expect(await post("approve", initial.body, randomUUID())).toMatchObject({ status: 409, body: { code: "DIRECT_CHARGE_STALE" } });
    const { body } = await reviewed();
    const key = randomUUID(), before = await records();
    await query(`CREATE FUNCTION public.reject_direct_charge_link_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action='procurement.direct_charge_invoice.linked' THEN RAISE EXCEPTION 'test rollback'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_direct_charge_link_audit BEFORE INSERT ON public.audit_events
        FOR EACH ROW EXECUTE FUNCTION public.reject_direct_charge_link_audit()`);
    try {
      expect((await post("approve", body, key)).status).toBe(503);
      expect(await records()).toEqual(before);
      expect((await query("SELECT id FROM public.audit_events WHERE action='procurement.po_charge.invoice_linked'")).rowCount).toBe(0);
    } finally {
      await query("DROP TRIGGER reject_direct_charge_link_audit ON public.audit_events; DROP FUNCTION public.reject_direct_charge_link_audit()");
    }
    await query("SELECT pg_sleep(GREATEST(0,EXTRACT(EPOCH FROM next_attempt_at-clock_timestamp()))+0.02) FROM public.financial_command_results WHERE status='retryable'");
    expect((await post("approve", body, key)).status).toBe(200);
  });
});
