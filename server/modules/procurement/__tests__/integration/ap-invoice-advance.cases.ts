import type pg from "pg";
import { describe, expect, it } from "vitest";
import { createDrizzleFinancialCommandRepository } from "../../../../platform/commands/command-results.repository";
import { hashHttpFinancialCommand } from "../../../../platform/commands/http-command";
import { createApInvoiceCommands } from "../../application/ap-invoice-commands";
import { createInvoiceTransitionPreview } from "../../application/ap-invoice-transition.service";
import type { AmendmentDatabase } from "../../infrastructure/po-quantity-amendment.repository";

export function registerInvoiceAdvanceCases(fixture: {
  pool: () => pg.Pool; database: () => AmendmentDatabase; actorId: string; at: Date;
  receive: () => Promise<unknown>;
}) {
  const query = (text: string) => fixture.pool().query(text);
  const reason = "Checked the supplier invoice against the receipt";
  async function prepare() {
    await query(`
      UPDATE procurement.purchase_orders SET subtotal_cents=200000,total_cents=200000 WHERE id=10;
      UPDATE procurement.purchase_order_lines SET order_qty=100,unit_cost_cents=2000,unit_cost_mills=200000,
        total_product_cost_cents=200000,packaging_cost_cents=0,line_total_cents=200000 WHERE id=21;
      UPDATE procurement.vendor_invoices SET invoiced_amount_cents=200000,balance_cents=200000 WHERE id=71;
      UPDATE procurement.vendor_invoice_lines SET qty_invoiced=100,unit_cost_cents=2000,unit_cost_mills=200000,
        line_total_cents=200000,cost_component_evidence='{"contractVersion":1,"packagingTreatment":"separate","productMills":20000000,"packagingMills":0,"adjustmentMills":0,"source":"operator_review"}'::jsonb WHERE id=72;
      INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id) VALUES(71,10);
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,reference_number,total_amount_cents)
        VALUES(61,'ADV-61',5,'2026-10-01','wire','WIRE-61',60000);
      INSERT INTO procurement.po_deposits(purchase_order_id,ap_payment_id,deposit_percent) VALUES(10,61,30)`);
    await fixture.receive();
  }
  const preview = (id = 71, advanceChoice?: "apply" | "skip") =>
    createInvoiceTransitionPreview(fixture.database(), () => fixture.at)(id, "approve", { reason, advanceChoice }, fixture.actorId);
  function save(version: string, key: string, advanceChoice?: "apply" | "skip", id = 71) {
    const body = { reason, previewVersion: version, advanceChoice };
    const scope = { method: "POST", routeTemplate: "/api/vendor-invoices/:id/approve", resourceKey: "vendor_invoice:" + id };
    const commands = createApInvoiceCommands(createDrizzleFinancialCommandRepository(fixture.database()), () => fixture.at);
    return commands.approveInvoice(id, { userId: fixture.actorId, transitionReview: body }, {
      ...scope, actorId: fixture.actorId, actorType: "user", idempotencyKey: key, contractVersion: 1,
      commandName: "ap.invoice.approve", requestHash: hashHttpFinancialCommand({ ...scope, body }),
    });
  }
  async function counts() {
    return (await query(`SELECT
      (SELECT count(*)::int FROM procurement.ap_payments) AS payments,
      (SELECT count(*)::int FROM procurement.ap_invoice_transition_reviews) AS reviews,
      (SELECT count(*)::int FROM procurement.ap_payment_allocations) AS allocations,
      (SELECT COALESCE(sum(applied_amount_cents),0)::int FROM procurement.ap_payment_allocations) AS applied,
      (SELECT count(*)::int FROM procurement.vendor_invoices WHERE status <> 'received') AS approved`)).rows[0];
  }
  const unchanged = { payments: 1, reviews: 0, allocations: 0, applied: 0, approved: 0 };
  const once = { payments: 1, reviews: 1, allocations: 1, applied: 60000, approved: 1 };

  describe("invoice advance approval", () => {
    it("previews and confirms $600 against $2,000 once, with no new cash", async () => {
      await prepare();
      const reviewed = await preview();
      expect(reviewed.advancePlan).toMatchObject({ appliedCents: 60000, remainingCents: 140000, invoiceBalanceCents: 140000,
        choices: [{ paymentId: 61, purchaseOrderId: 10, appliedCents: 60000 }] });
      expect(reviewed.after).toMatchObject({ paidCents: 60000, balanceCents: 140000, status: "partially_paid" });
      expect(await counts()).toEqual(unchanged);
      expect(await save(reviewed.previewVersion, "advance-missing-confirmation"))
        .toMatchObject({ httpStatus: 409, body: { details: { code: "AP_ADVANCE_CONFIRMATION_REQUIRED" } } });
      expect(await counts()).toEqual(unchanged);
      const confirmed = await save(reviewed.previewVersion, "advance-confirmation", "apply");
      expect(confirmed).toMatchObject({ httpStatus: 200, body: { balanceCents: 140000, paidAmountCents: 60000,
        apLedgerOutcome: { affectedPaymentIds: [61] }, transitionReview: { preview: { advancePlan: reviewed.advancePlan } } } });
      const retry = await save(reviewed.previewVersion, "advance-confirmation", "apply");
      expect(retry.replayed).toBe(true);
      expect(retry.body).toEqual(JSON.parse(JSON.stringify(confirmed.body)));
      expect(await counts()).toEqual(once);
    });

    it("requires a fresh preview when declining and leaves cash untouched on approval", async () => {
      await prepare();
      const proposed = await preview();
      expect((await save(proposed.previewVersion, "advance-changed-choice", "skip")).httpStatus).toBe(409);
      expect(await counts()).toEqual(unchanged);
      const skipped = await preview(71, "skip");
      expect(skipped.advancePlan).toMatchObject({ appliedCents: 0, remainingCents: 200000 });
      expect((await save(skipped.previewVersion, "advance-skip", "skip")).httpStatus).toBe(200);
      expect(await counts()).toEqual({ ...unchanged, reviews: 1, approved: 1 });
    });

    it("rolls back approval when allocation persistence fails", async () => {
      await prepare();
      const reviewed = await preview();
      await query("ALTER TABLE procurement.ap_payment_allocations ADD CONSTRAINT reject_advance_test CHECK (ap_payment_id <> 61)");
      try {
        expect((await save(reviewed.previewVersion, "advance-rejected", "apply")).httpStatus).toBe(422);
        expect(await counts()).toEqual(unchanged);
      } finally {
        await query("ALTER TABLE procurement.ap_payment_allocations DROP CONSTRAINT reject_advance_test");
      }
    });

    it("serializes two invoices competing for one advance and rejects the stale approval", async () => {
      await prepare();
      await query(`
        UPDATE procurement.vendor_invoices SET invoiced_amount_cents=100000,balance_cents=100000 WHERE id=71;
        UPDATE procurement.vendor_invoice_lines SET qty_invoiced=50,line_total_cents=100000,
          cost_component_evidence=jsonb_set(cost_component_evidence,'{productMills}','10000000') WHERE id=72;
        INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,invoiced_amount_cents,balance_cents)
          VALUES(73,'SECOND-INVOICE',5,'received',100000,100000);
        INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id) VALUES(73,10);
        INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,purchase_order_line_id,qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents,cost_component_evidence)
          SELECT 74,73,1,21,50,2000,200000,100000,cost_component_evidence FROM procurement.vendor_invoice_lines WHERE id=72`);
      const ids = [71, 73];
      const previews = await Promise.all(ids.map(id => preview(id)));
      expect(previews.map(row => row.advancePlan?.appliedCents)).toEqual([60000, 60000]);
      const results = await Promise.all(ids.map((id, i) => save(previews[i].previewVersion, "advance-race-" + id, "apply", id)));
      expect(results.map(row => row.httpStatus).sort()).toEqual([200, 409]);
      expect(await counts()).toEqual(once);
    });
  });
}
