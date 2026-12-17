import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  invoiceRevisionContextSchema, invoiceRevisionPreviewSchema, invoiceRevisionResultSchema, type InvoiceRevisionInput,
} from "@shared/procurement/invoice-revision";
import { shipmentRevisionChargeSchema } from "@shared/procurement/shipment-charge-revision";
import { requestLocalHttp } from "../../../../__tests__/helpers/local-http";
import { registerInvoiceRevisionRoutes } from "../../interfaces/http/invoice-revision.routes";
import { createInvoiceRevisionService } from "../../application/invoice-revision.service";
import { createFlowCostHarness, FLOW_ACTOR, FLOW_AT, seedFlowMasterData, type FlowCostHarness } from "./procurement-flow-cost.fixture";
import { seedRevisionCase } from "./invoice-revision.fixture";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const run = url && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;
const key = "uat-revision-invoice-approval";

run.sequential("invoice #8 — one revised shipment bill and three captures", () => {
  let fixture: FlowCostHarness, server: Server, endpoint: string, actor: string;
  const query = (sql: string) => fixture.pool.query(sql);
  beforeEach(async () => {
    fixture = await createFlowCostHarness(url!);
    await seedFlowMasterData(fixture);
    await seedRevisionCase(fixture);
    actor = FLOW_ACTOR;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { session: { user: { id: actor, role: "admin" } } });
      next();
    });
    registerInvoiceRevisionRoutes(app, createInvoiceRevisionService(fixture.database, fixture.shipment, () => FLOW_AT));
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    endpoint = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/vendor-invoices/8/revisions";
  });
  afterEach(async () => {
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await fixture?.dispose();
  });

  async function request(action: "" | "/preview" | "/approve" = "", body?: unknown, commandKey?: string) {
    const response = await requestLocalHttp(endpoint + action, action ? {
      method: "POST", headers: { "Content-Type": "application/json", ...(commandKey ? { "Idempotency-Key": commandKey } : {}) },
      body: JSON.stringify(body),
    } : {});
    return { status: response.status, body: await response.json(), replay: response.headers.get("Idempotency-Replayed") };
  }

  async function context() {
    const result = await request();
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return invoiceRevisionContextSchema.parse(result.body);
  }
  async function plan(): Promise<InvoiceRevisionInput> {
    const source = await context();
    expect(source, source.chargeReason ?? "").toMatchObject({ canReviseCharges: true, canCorrectPayments: true });
    const charges = source.charges.map(({ vendorId, vendorName, linked, ...row }) => shipmentRevisionChargeSchema.parse({
      ...row, invoiceLineId: linked ? row.chargeId + 31 : null,
      amountCents: row.chargeId === 11 ? 7615 : row.amountCents, costType: row.chargeId === 9 ? "freight" : row.costType,
    }));
    charges.push({ chargeId: null, invoiceLineId: null, costType: "dimensions_adjustment", amountCents: -15351,
      description: "Corrected dimensions", performedByName: "Carrier", invoiceDate: "2026-04-10", allocationMethod: null });
    return { sourceVersion: source.sourceVersion, evidenceReference: "UAT-STATEMENT-APR", reason: "Reconcile the revised carrier statement",
      charges, paymentPlan: { replacePaymentId: 5, payments: [
        { paymentDate: "2026-01-21", paymentMethod: "wire", referenceNumber: "UAT-RETAINED-REFERENCE", totalAmountCents: 492245 },
        { paymentDate: "2026-04-15", paymentMethod: "credit_card", referenceNumber: "UAT-CARD", totalAmountCents: 22985 },
      ] } };
  }
  async function reviewed(input: InvoiceRevisionInput) {
    const result = await request("/preview", input);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const preview = invoiceRevisionPreviewSchema.parse(result.body);
    return { preview, approval: { ...input, previewVersion: preview.previewVersion, approvalConfirmed: true } };
  }

  it("rehearses without writes, reconciles every cent, retains duty and replays the same approval", async () => {
    const input = await plan();
    const { preview, approval } = await reviewed(input);
    expect(preview).toMatchObject({
      before: { amountCents: 530811, paidCents: 1261268, overpaidCents: 730457, balanceCents: 0, status: "paid" },
      after: { amountCents: 1277253, paidCents: 1277253, overpaidCents: 0, balanceCents: 0, status: "paid" },
      impact: { totalCents: 1277253, allocatedCents: 1277253, previousTotalCents: 1292834, state: "shipment_only", lineCount: 23 },
    });
    expect(await context()).toMatchObject({ sourceVersion: input.sourceVersion, history: [] });
    const posted = await request("/approve", approval, key);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    const receipt = invoiceRevisionResultSchema.parse(posted.body);
    expect(receipt.preview).toEqual(preview);
    expect(receipt.recordedPaymentIds).toHaveLength(2);
    expect(await request("/approve", approval, key)).toEqual({ ...posted, replay: "true" });
    const updated = await context();
    expect(updated).toMatchObject({ invoiceId: 8, amountCents: 1277253, paidCents: 1277253, balanceCents: 0, status: "paid",
      history: [{ ...receipt, actorId: FLOW_ACTOR, retiredPaymentId: 5, evidenceReference: input.evidenceReference }] });
    expect(updated.lines).toHaveLength(8);
    expect(updated.payments.map(p => [p.paymentDate,p.paymentMethod,p.appliedAmountCents]).sort()).toEqual([
      ["2026-01-21","wire",492245],["2026-03-27","wire",762023],["2026-04-15","credit_card",22985],
    ]);
    expect(updated.charges.every(charge => charge.linked && charge.vendorId === updated.vendorId && charge.invoiceLineId !== null)).toBe(true);
    expect(updated.charges.filter(charge => charge.costType === "duty")).toMatchObject([{ chargeId: 67, amountCents: 762023, performedByName: "Broker" }]);
    expect(updated.payments.find(row => row.paymentId === 101)?.appliedAmountCents).toBe(762023);
    expect((await query(`SELECT status,total_amount_cents::int AS original,voided_by FROM procurement.ap_payments WHERE id=5`)).rows)
      .toEqual([{ status: "voided", original: 499245, voided_by: FLOW_ACTOR }]);
    expect((await query(`SELECT count(*)::int AS n FROM procurement.ap_payment_allocations`)).rows).toEqual([{ n: 4 }]);
    expect((await query(`SELECT c.id FROM procurement.inbound_freight_costs c
      LEFT JOIN procurement.inbound_freight_allocations a ON a.shipment_cost_id=c.id GROUP BY c.id
      HAVING count(*)<>23 OR sum(a.allocated_cents)<>c.actual_cents`)).rows).toEqual([]);
    expect((await query("SELECT id FROM inventory.inventory_lots")).rows).toEqual([]);
  });
  it("rejects partial, duplicate or reassigned source lines and excess cash before changing evidence", async () => {
    const input = await plan();
    const charges = input.charges!;
    const misassigned = charges.map((row, i) => i === 0 ? { ...row, invoiceLineId: 38 }
      : i === 1 ? { ...row, invoiceLineId: 37 } : row);
    expect((await request("/preview", { ...input, charges: charges.slice(1) })).status).toBe(409);
    expect((await request("/preview", { ...input, charges: misassigned })).status).toBe(409);
    expect((await request("/preview", { ...input, charges: [...charges, charges[0]] })).status).toBe(400);
    expect((await request("/preview", { ...input, charges: null })).status).toBe(409);
    expect((await request("/preview", { ...input, paidCents: 0 })).status).toBe(400);
    expect((await request("/preview", { ...input, evidenceReference: " " })).status).toBe(400);
    expect((await context()).sourceVersion).toBe(input.sourceVersion);
  });

  it("rejects changed review details, stale charge evidence and unauthorized replay", async () => {
    const { approval } = await reviewed(await plan());
    expect((await request("/approve", approval)).status).toBe(400);
    expect((await request("/approve", { ...approval, approvalConfirmed: false }, key)).status).toBe(400);
    const altered = { ...approval, reason: "Changed without review" };
    expect(await request("/approve", altered, key)).toMatchObject({ status: 409, body: { code: "REVISION_STALE" } });
    expect(await request("/approve", altered, key)).toMatchObject({ status: 409, replay: "true" });
    expect((await request("/approve", approval, key)).status).toBe(422);
    await query("UPDATE procurement.inbound_freight_costs SET performed_by_name='Another broker' WHERE id=67");
    expect(await request("/approve", approval, key + "-2")).toMatchObject({ status: 409, body: { code: "REVISION_STALE" } });
    expect((await context()).history).toEqual([]);
    actor = "agent:ap";
    expect((await request()).status).toBe(403);
    expect((await request("/approve", approval, key + "-3")).status).toBe(403);
    actor = FLOW_ACTOR;
    await query("DELETE FROM identity.auth_role_permissions WHERE permission_id=82");
    expect((await request("/approve", altered, key)).status).toBe(403);
  });

  it("checks persisted freight approval on preview, commit and replay even for an AP approver", async () => {
    const input = await plan();
    const { approval } = await reviewed(input);
    const revoke = "UPDATE identity.auth_roles SET is_system=0 WHERE id=1";
    await query(revoke);
    expect(await context()).toMatchObject({ canCorrectPayments: true, canReviseCharges: false, charges: [] });
    for (const result of [await request("/preview", input), await request("/approve", approval, key)]) {
      expect(result).toMatchObject({ status: 403, body: { code: "REVISION_CHARGE_AUTHORITY" } });
    }
    expect((await context()).history).toEqual([]);
    await query("UPDATE identity.auth_roles SET is_system=1 WHERE id=1");
    expect((await request("/approve", approval, key)).status).toBe(200);
    await query(revoke);
    expect((await request("/approve", approval, key)).status).toBe(403);
    const current = await context();
    const card = current.payments.find(payment => payment.paymentMethod === "credit_card")!;
    const replacement = await reviewed(paymentOnlyInput(current.sourceVersion, card.paymentId));
    expect((await request("/approve", replacement.approval, key + "-payment")).status).toBe(200);
  });

  it("serializes two distinct approvals, preserves the chain and allows a later payment-only correction", async () => {
    const { approval } = await reviewed(await plan());
    const results = await Promise.all([request("/approve", approval, key), request("/approve", approval, key + "-other")]);
    expect(results.map(row => row.status).sort()).toEqual([200,409]);
    const first = await context();
    expect(first.history).toHaveLength(1);
    const card = first.payments.find(row => row.paymentMethod === "credit_card")!;
    const second = await reviewed(paymentOnlyInput(first.sourceVersion, card.paymentId));
    expect(second.preview.impact).toBeNull();
    expect((await request("/approve", second.approval, key + "-card")).status).toBe(200);
    const next = await context();
    expect(next.history).toHaveLength(2);
    expect(next.history[1]).toEqual(first.history[0]);
    expect(next.charges).toEqual(first.charges);
    expect(next.lines).toEqual(first.lines);
    expect((await query("SELECT id::text,previous_id::text FROM procurement.ap_invoice_revisions ORDER BY id DESC")).rows)
      .toEqual([{ id: next.history[0].revisionId, previous_id: first.history[0].revisionId },
        { id: first.history[0].revisionId, previous_id: null }]);
    await expect(query("UPDATE procurement.ap_invoice_revisions SET reason='edited'")).rejects.toMatchObject({ code: "23514" });
    await expect(query("DELETE FROM procurement.ap_invoice_revisions")).rejects.toMatchObject({ code: "23514" });
    await expect(query("TRUNCATE procurement.ap_invoice_revisions")).rejects.toMatchObject({ code: "23514" });
    await query("UPDATE procurement.vendor_invoices SET status='disputed' WHERE id=8");
    expect(await context()).toMatchObject({ canCorrectPayments: false, canReviseCharges: false, history: next.history });
  });

  function paymentOnlyInput(sourceVersion: string, replacePaymentId: number): InvoiceRevisionInput {
    return { charges: null, sourceVersion, evidenceReference: "UAT-CARD-UPDATED", reason: "Correct the card reference",
      paymentPlan: { replacePaymentId, payments: [
        { paymentMethod: "credit_card", paymentDate: "2026-04-15", totalAmountCents: 22985, referenceNumber: "UAT-CARD-CORRECTED" },
      ] } };
  }

  it("rolls back AP, applications and allocations together after a late journal failure", async () => {
    const input = await plan();
    const { approval } = await reviewed(input);
    await query(`CREATE FUNCTION procurement.reject_test_revision() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Injected journal failure'; END; $$;
      CREATE TRIGGER reject_test_revision BEFORE INSERT ON procurement.ap_invoice_revisions
      FOR EACH ROW EXECUTE FUNCTION procurement.reject_test_revision()`);
    expect((await request("/approve", approval, key)).status).toBe(503);
    expect(await context()).toMatchObject({ sourceVersion: input.sourceVersion, history: [], paidCents: 1261268 });
    expect((await query("SELECT id FROM procurement.ap_payments ORDER BY id")).rows).toEqual([{ id: 5 },{ id: 101 }]);
    await query("DROP TRIGGER reject_test_revision ON procurement.ap_invoice_revisions");
    await query("SELECT pg_sleep(GREATEST(0,EXTRACT(EPOCH FROM next_attempt_at-clock_timestamp()))+0.02) FROM public.financial_command_results WHERE status='retryable'");
    expect((await request("/approve", approval, key)).status).toBe(200);
  }, 30000);

  it("retains the ordinary cost guard and requires the signed reduction to belong to this transaction", async () => {
    await expect(query(`UPDATE procurement.vendor_invoice_lines SET unit_cost_mills=-950000 WHERE id=41`))
      .rejects.toMatchObject({ code: "23514" });
    await expect(query(`UPDATE procurement.vendor_invoice_lines SET unit_cost_mills=1 WHERE id=37`))
      .rejects.toMatchObject({ code: "23514" });
    const { approval } = await reviewed(await plan());
    expect((await request("/approve", approval, key)).status).toBe(200);
    await expect(query(`UPDATE procurement.vendor_invoice_lines SET unit_cost_mills=-950000 WHERE id=41`))
      .rejects.toMatchObject({ code: "23514", message: "Signed shipment line requires an approved invoice revision" });
    const original = (await context()).history[0];
    const bill = await context();
    const revised = await reviewed({ sourceVersion: bill.sourceVersion, paymentPlan: { payments: [] },
      evidenceReference: "UAT-NEW-FEE", reason: "Additional statement fee",
      charges: bill.charges.map(({ vendorName, vendorId, linked, ...row }) =>
        row.costType === "platform_fee" ? { ...row, amountCents: 7715 } : row) });
    expect(revised.preview.after).toMatchObject({ balanceCents: 100, status: "partially_paid" });
    expect((await request("/approve", revised.approval, key + "-fee")).status).toBe(200);
    expect((await context()).history[1]).toEqual(original);
  });
});
