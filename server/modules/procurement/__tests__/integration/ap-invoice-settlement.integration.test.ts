import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { readSupplierHeaderSources } from "../../infrastructure/supplier-header-cost-source.repository";
import { allocateSupplierHeader, proposedSupplierHeaderEntries, supplierHeaderSourceFingerprint } from "../../domain/supplier-header-costs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { invoiceSettlementSchema, type DisputedPaymentOverride } from "@shared/procurement/ap-invoice-settlement";
import { PaymentAcceptanceFixture, PAYMENT_ACTORS, flowPayment } from "./payment-controlled-acceptance.fixture";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const run = url && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;
const migration = readFileSync("migrations/900000085000022220001_ap_invoice_settlement_controls.sql", "utf8");

run.sequential("Invoice matching and disputed payment authority over HTTP", () => {
  const fixture = new PaymentAcceptanceFixture();
  beforeAll(() => fixture.start(url!));
  afterAll(() => fixture.stop());
  beforeEach(async () => {
    await fixture.reset();
    await fixture.pool.query(`
      UPDATE identity.auth_roles SET name='Administrator',is_system=1 WHERE id=1;
      SELECT setval(pg_get_serial_sequence('identity.auth_permissions','id'), 3);
      UPDATE procurement.purchase_order_lines SET received_qty=980,packaging_cost_cents=0,line_total_cents=200000 WHERE id=51;
      UPDATE procurement.purchase_orders SET total_cents=200000,subtotal_cents=200000,invoiced_total_cents=200000,outstanding_cents=200000 WHERE id=11;
      UPDATE procurement.vendor_invoice_po_links SET allocated_amount_cents=200000 WHERE vendor_invoice_id=71;
      UPDATE procurement.vendor_invoice_lines SET unit_cost_cents=200,unit_cost_mills=20000,line_total_cents=200000,
        qty_received=1000,match_status='matched' WHERE vendor_invoice_id=71;
      UPDATE procurement.vendor_invoices SET invoiced_amount_cents=200000,balance_cents=200000 WHERE id=71`);
    await fixture.pool.query(migration);
  });

  async function match() {
    const result = await fixture.request("/api/vendor-invoices/71");
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return invoiceSettlementSchema.parse(result.body.match);
  }
  function pay(cents: number, disputeOverride?: DisputedPaymentOverride, key: string = randomUUID(), actor: string = PAYMENT_ACTORS.owner) {
    return fixture.request("/api/ap-payments", { key, actor, body: {
      ...flowPayment(cents), referenceNumber: "PAY-" + key,
      allocations: [{ vendorInvoiceId: 71, appliedAmountCents: cents, disputeOverride }],
    } });
  }

  it("records the full invoice, uses accepted pieces despite stale cache, and releases only newly accepted pieces", async () => {
    const start = await fixture.graph();
    expect(await match()).toMatchObject({ approvedCents: 196000, payableCents: 196000, heldCents: 4000,
      lines: [{ invoicedQty: 1000, matchedQty: 980, heldQty: 20 }] });
    const held = await pay(196001);
    expect(held).toMatchObject({ status: 409, body: { details: { code: "AP_PAYMENT_DISPUTED_AMOUNT" } } });
    expect((await fixture.graph()).payments).toHaveLength(0);
    const key = randomUUID();
    expect(await pay(196000, undefined, key)).toMatchObject({ status: 201, replayed: "false" });
    expect(await pay(196000, undefined, key)).toMatchObject({ status: 201, replayed: "true" });
    expect(await match()).toMatchObject({ payableCents: 0, heldCents: 4000 });
    expect(await fixture.inventoryEvidence()).toEqual(start.inventory);
    await fixture.pool.query("UPDATE procurement.purchase_order_lines SET received_qty=990 WHERE id=51");
    const afterReceipt = await fixture.inventoryEvidence();
    expect(await match()).toMatchObject({ payableCents: 2000, heldCents: 2000 });
    expect((await pay(2001)).status).toBe(409);
    expect((await pay(2000)).status).toBe(201);
    const after = await fixture.graph();
    expect(after.invoiceLines).toEqual(start.invoiceLines);
    expect(after.inventory).toEqual(afterReceipt);
    expect(after.payments).toHaveLength(2);
  });

  it("blocks all cash and overrides on a PO-linked invoice with no source lines", async () => {
    await fixture.pool.query(`DELETE FROM procurement.vendor_invoice_lines WHERE vendor_invoice_id=71;
      UPDATE procurement.purchase_order_lines SET received_qty=0 WHERE id=51`);
    const current = await match();
    const attempted = await pay(200000);
    expect(attempted).toMatchObject({ status: 409, body: { details: { code: "AP_PAYMENT_INVOICE_SOURCE_REQUIRED" } } });
    expect(current).toMatchObject({ sourceIssue: "missing_order_lines", payableCents: 0, approvedCents: 0, heldCents: 200000, lines: [] });
    expect((await pay(200000, { amountCents: 200000, settlementVersion: current.version,
      reason: "Supplier requested payment" })).status).toBe(409);
    expect((await fixture.graph()).payments).toHaveLength(0);
  });

  it("keeps a prior PO advance unapplied when the invoice has lost its lines", async () => {
    const prior = await fixture.request<{ id: number; paymentBalance: { version: string } }>("/api/ap-payments", {
      key: randomUUID(), body: { ...flowPayment(60000), allocations: [] },
    });
    expect(prior.status).toBe(201);
    await fixture.pool.query("INSERT INTO procurement.po_deposits(purchase_order_id,ap_payment_id,deposit_percent) VALUES(11,$1,30)",
      [prior.body.id]);
    await fixture.pool.query("DELETE FROM procurement.vendor_invoice_lines WHERE vendor_invoice_id=71");
    const attempted = await fixture.request("/api/ap-payments/" + prior.body.id + "/applications", {
      key: randomUUID(), body: { expectedVersion: prior.body.paymentBalance.version, reason: "Apply prior advance",
        allocations: [{ vendorInvoiceId: 71, appliedAmountCents: 60000 }] },
    });
    expect(attempted).toMatchObject({ status: 409, body: { details: { code: "PO_DEPOSIT_SHARE_EXCEEDED" } } });
    expect((await fixture.graph()).allocations).toHaveLength(0);
  });

  it("keeps a standalone supplier bill payable without purchase order lines", async () => {
    await fixture.pool.query(`DELETE FROM procurement.vendor_invoice_lines WHERE vendor_invoice_id=71;
      DELETE FROM procurement.vendor_invoice_po_links WHERE vendor_invoice_id=71`);
    expect(await match()).toMatchObject({ approvedCents: 200000, payableCents: 200000, heldCents: 0, lines: [] });
    expect((await pay(200000)).status).toBe(201);
  });

  it("holds unproved amounts and applies reviewed header shares only to accepted pieces", async () => {
    await fixture.pool.query("UPDATE procurement.vendor_invoices SET invoiced_amount_cents=210000,balance_cents=210000 WHERE id=71");
    const current = await match();
    expect(current).toMatchObject({ sourceIssue: "unverified_header", payableCents: 0, heldCents: 210000 });
    expect((await pay(1)).status).toBe(409);
    expect((await pay(210000, { amountCents: 210000, settlementVersion: current.version,
      reason: "Supplier requested payment" })).status).toBe(409);
    const header = await readSupplierHeaderSources(drizzle(fixture.pool), [{ kind: "invoice", id: 71 }]);
    const source = header.get("invoice:71")!.source;
    const entries = proposedSupplierHeaderEntries(source);
    const shares = allocateSupplierHeader(source, entries);
    const fingerprint = supplierHeaderSourceFingerprint(source);
    await fixture.pool.query(`INSERT INTO procurement.supplier_header_cost_reviews
      (vendor_invoice_id,source_fingerprint,source_version,entries_json,before_json,after_json,purchase_order_ids,
       actor_id,actor_name,reason,approved_at,command_key,preview_version)
      VALUES(71,$1,$1,$2,'[]',$3,ARRAY[11],$4,'Reviewer','Reviewed commercial amount',CURRENT_TIMESTAMP,'review-fixture',$1)`,
      [fingerprint, JSON.stringify(entries), JSON.stringify(shares), PAYMENT_ACTORS.owner]);
    const reviewed = await match();
    expect(reviewed.sourceIssue).toBeUndefined();
    expect(reviewed).toMatchObject({ payableCents: 205800, heldCents: 4200 });
    expect((await pay(205801)).status).toBe(409);
    await fixture.pool.query("UPDATE procurement.vendor_invoices SET invoiced_amount_cents=210001,balance_cents=210001 WHERE id=71");
    expect(await match()).toMatchObject({ sourceIssue: "unverified_header", payableCents: 0, heldCents: 210001 });
    expect((await fixture.graph()).payments).toHaveLength(0);
  });

  it("serializes simultaneous payments against the matched amount", async () => {
    const outcomes = await Promise.all([pay(100000), pay(100000)]);
    expect(outcomes.map(row => row.status).sort()).toEqual([201, 409]);
    expect(await match()).toMatchObject({ payableCents: 96000, heldCents: 4000 });
    expect((await fixture.graph()).allocations).toHaveLength(1);
  });

  it("cannot reuse accepted pieces billed on a paid invoice, even when the second bill spans two orders", async () => {
    await fixture.pool.query(`
      UPDATE procurement.vendor_invoice_lines SET qty_invoiced=600,line_total_cents=120000 WHERE vendor_invoice_id=71;
      UPDATE procurement.vendor_invoices SET invoiced_amount_cents=120000,balance_cents=120000 WHERE id=71;
      UPDATE procurement.vendor_invoice_po_links SET allocated_amount_cents=120000 WHERE vendor_invoice_id=71`);
    expect((await pay(120000)).status).toBe(201);
    await fixture.pool.query(`
      INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id,allocated_amount_cents) VALUES(72,11,80000);
      INSERT INTO procurement.vendor_invoice_lines(vendor_invoice_id,purchase_order_line_id,line_number,qty_invoiced,
        unit_cost_cents,unit_cost_mills,line_total_cents) VALUES(72,51,2,400,200,20000,80000);
      UPDATE procurement.vendor_invoices SET invoiced_amount_cents=290000,balance_cents=290000,
        approved_at=(SELECT approved_at + interval '1 minute' FROM procurement.vendor_invoices WHERE id=71) WHERE id=72`);
    const second = await fixture.request("/api/vendor-invoices/72");
    expect(second.body.match).toMatchObject({ payableCents: 286000, heldCents: 4000,
      lines: [{ purchaseOrderId: 12, matchedQty: 500 }, { purchaseOrderId: 11, matchedQty: 380, heldQty: 20 }] });
    const attempted = await fixture.request("/api/ap-payments", { key: randomUUID(), body: flowPayment(286001, 72) });
    expect(attempted).toMatchObject({ status: 409, body: { details: { code: "AP_PAYMENT_DISPUTED_AMOUNT" } } });
    expect((await fixture.graph()).payments).toHaveLength(1);
  });

  it("cannot use an override to pay a bill after the order supplier changes", async () => {
    const settlementVersion = (await match()).version;
    await fixture.pool.query("UPDATE procurement.purchase_orders SET vendor_id=6 WHERE id=11");
    expect(await pay(200000, { amountCents: 4000, reason: "Supplier accommodation", settlementVersion }))
      .toMatchObject({ status: 409, body: { details: { code: "AP_PAYMENT_SOURCE_PO_MISMATCH" } } });
    expect((await fixture.graph()).payments).toHaveLength(0);
  });

  it("enforces the same ceiling on previously recorded money", async () => {
    const payment = await fixture.request<{ id: number; paymentBalance: { version: string } }>("/api/ap-payments", {
      key: randomUUID(), body: { ...flowPayment(200000), allocations: [] },
    });
    expect(payment.status).toBe(201);
    const allocation = await fixture.request("/api/ap-payments/" + payment.body.id + "/applications", {
      key: randomUUID(), body: { expectedVersion: payment.body.paymentBalance.version, reason: "Apply recorded wire",
        allocations: [{ vendorInvoiceId: 71, appliedAmountCents: 200000 }] },
    });
    expect(allocation).toMatchObject({ status: 409, body: { details: { code: "AP_PAYMENT_DISPUTED_AMOUNT" } } });
    expect((await fixture.graph()).allocations).toHaveLength(0);
  });

  it("never restores revoked override grants when reinstalling the migration", async () => {
    await fixture.pool.query("DELETE FROM identity.auth_role_permissions WHERE permission_id IN (SELECT id FROM identity.auth_permissions WHERE action='override_disputed_payment')");
    await fixture.pool.query(migration);
    expect((await pay(200000, { amountCents: 4000, reason: "Supplier accommodation", settlementVersion: (await match()).version })).status).toBe(403);
  });

  it("rolls the entire payment back on an override audit failure", async () => {
    const settlementVersion = (await match()).version;
    await fixture.pool.query("ALTER TABLE public.audit_events ADD CONSTRAINT force_override_failure CHECK(action <> 'ap_ledger.disputed_payment_override')");
    try {
      const result = await pay(200000, { amountCents: 4000, reason: "Approved supplier request", settlementVersion });
      expect(result.status).toBeGreaterThanOrEqual(400);
      const after = await fixture.graph();
      expect(after.payments).toHaveLength(0);
      expect(after.allocations).toHaveLength(0);
      expect((await match()).version).toBe(settlementVersion);
    } finally { await fixture.pool.query("ALTER TABLE public.audit_events DROP CONSTRAINT force_override_failure"); }
  });

  it("requires an exact current amount, separate grant and reason, then retains one immutable override after a lost reply", async () => {
    const override = { amountCents: 4000, reason: "Supplier accommodation", settlementVersion: (await match()).version };
    expect((await pay(200000, override, randomUUID(), PAYMENT_ACTORS.delegate)).status).toBe(403);
    expect((await pay(200000, { ...override, reason: " " })).status).toBe(400);
    expect((await pay(200000, { ...override, amountCents: 3999 })).status).toBe(409);
    await fixture.pool.query("UPDATE procurement.purchase_order_lines SET received_qty=979 WHERE id=51");
    expect((await pay(199800, override)).status).toBe(409);
    expect((await fixture.graph()).payments).toHaveLength(0);
    const key = randomUUID(), current = { ...override, settlementVersion: (await match()).version };
    const saved = await pay(199800, current, key);
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(await pay(199800, current, key)).toMatchObject({ status: 201, replayed: "true", body: saved.body });
    const history = await fixture.request("/api/vendor-invoices/71");
    expect(history.status, JSON.stringify(history.body)).toBe(200);
    expect(history.body.overrideHistory).toEqual([{ amountCents: 4000, actorId: PAYMENT_ACTORS.owner,
      paymentId: saved.body.id, paymentNumber: saved.body.paymentNumber, reason: current.reason, recordedAt: expect.any(String) }]);
    for (const actor of [PAYMENT_ACTORS.delegate, PAYMENT_ACTORS.viewer]) {
      const restricted = await fixture.request("/api/vendor-invoices/71", { actor });
      expect(restricted.status).toBe(200);
      expect(restricted.body).not.toHaveProperty("overrideHistory");
      expect(JSON.stringify(restricted.body)).not.toContain(current.reason);
    }
    await fixture.pool.query("DELETE FROM identity.auth_role_permissions WHERE permission_id IN (SELECT id FROM identity.auth_permissions WHERE action='override_disputed_payment')");
    const revoked = await fixture.request("/api/vendor-invoices/71");
    expect(revoked.status).toBe(200);
    expect(revoked.body).not.toHaveProperty("overrideHistory");
    const events = (await fixture.pool.query("SELECT actor, context FROM public.audit_events WHERE action='ap_ledger.disputed_payment_override'")).rows;
    expect(events).toMatchObject([{ actor: PAYMENT_ACTORS.owner, context: { invoiceId: 71, approvedOverrideCents: 4000,
      paymentId: saved.body.id, reason: current.reason, before: { heldCents: 4200 }, after: { heldCents: 200, payableCents: 0 } } }]);
    for (const statement of ["DELETE FROM public.audit_events", "UPDATE public.audit_events SET context=NULL", "TRUNCATE public.audit_events"])
      await expect(fixture.pool.query(statement)).rejects.toMatchObject({ code: "23514" });
  });
});
