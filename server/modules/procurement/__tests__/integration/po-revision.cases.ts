import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { beforeEach, describe, expect, it } from "vitest";
import { requestLocalHttp } from "../../../../__tests__/helpers/local-http";
import { poSupplierChangePreviewSchema } from "@shared/procurement/po-supplier-change";
import { poReopenPreview } from "@shared/procurement/po-reopen";

export function purchaseRevisionCases(fixture: () => { pool: Pool; url: string }) {
  describe("reviewed PO revisions", () => {
    const expectedUpdatedAt = "2026-10-01T00:00:00.000Z";
    const change = { expectedUpdatedAt, vendorId: 3, reason: "Original supplier withdrew their quote" };
    let pool: Pool;
    beforeEach(async () => {
      pool = fixture().pool;
      await pool.query(`
        INSERT INTO identity.auth_permissions(id,resource,action,category) VALUES(3,'purchasing','edit','purchasing');
        INSERT INTO identity.auth_role_permissions(role_id,permission_id,constraints) VALUES(1,3,NULL);
        INSERT INTO procurement.vendors(id,code,name,payment_terms_days) VALUES (3,'NEXT','Alternate vendor',45);
        INSERT INTO procurement.vendor_products(id,vendor_id,product_id,vendor_sku,pricing_basis,quoted_unit_cost_mills,unit_cost_mills,unit_cost_cents,quoted_at)
          VALUES(7,3,1,'NEW-ABC','per_piece',20101,20101,201,'2026-09-15');
        INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,physical_status,financial_status,subtotal_cents,total_cents,
          line_count,shipping_cost_cents,approved_by,approved_at,updated_at)
          VALUES(2,'TEST-REVIEW',2,'approved','draft','unbilled',1000,1100,1,100,'admin-user','2026-09-30','2026-10-01');
        INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,product_name,order_qty,
          vendor_sku,notes,unit_cost_cents,unit_cost_mills,total_product_cost_cents,line_total_cents,pricing_basis,pricing_source,quoted_unit_cost_mills,updated_at)
          VALUES(12,2,1,1,'Test product',10,'OLD-ABC','Do not lose this',100,10000,1000,1000,'per_piece','manual',10000,'2026-10-01');
      `);
    });
    async function send(path: string, body: unknown, key = randomUUID(), id = 2) {
      const response = await requestLocalHttp(`${fixture().url}/api/purchase-orders/${id}${path}`, {
        method: path.startsWith("/supplier") || path.startsWith("/reopen") ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json(), replayed: response.headers.get("Idempotency-Replayed") };
    }
    const reopen = { expectedUpdatedAt, reason: "Update the destination before placing" };
    async function reviewReturn() {
      const response = await send("/reopen/preview", reopen);
      expect(response).toMatchObject({ status: 200, body: { purchaseOrderId: 2, lineCount: 1, totalCents: 1100 } });
      return { ...reopen, previewVersion: poReopenPreview.parse(response.body).previewVersion };
    }
    it("returns an untouched PO to draft once, preserves the approved snapshot and rechecks authority on replay", async () => {
      const body = await reviewReturn();
      const key = randomUUID();
      const result = await send("/reopen/apply", body, key);
      expect(result).toMatchObject({ status: 200, body: { status: "draft", revisionNumber: 1, previewVersion: body.previewVersion } });
      expect(await send("/reopen/apply", body, key)).toMatchObject({ ...result, replayed: "true" });
      expect((await pool.query("SELECT * FROM procurement.po_events WHERE po_id=2")).rows).toMatchObject([{
        event_type: "returned_to_draft", actor_id: "admin-user", payload_json: { reason: reopen.reason,
          before: { header: { approvedBy: "admin-user", status: "approved" }, lines: [{ id: 12 }] },
          after: { header: { approvedBy: null, approvedAt: null, status: "draft", totalCents: 1100 }, lines: [{ id: 12 }] } },
      }]);
      await pool.query("DELETE FROM identity.auth_role_permissions WHERE permission_id=1");
      expect((await send("/reopen/apply", body, key)).status).toBe(403);
    });
    it("binds the review to the original reason and lines and rejects concurrent returns", async () => {
      const body = await reviewReturn();
      expect((await send("/reopen/apply", { ...body, reason: "Different terms requested" })).status).toBe(409);
      await pool.query("UPDATE procurement.purchase_order_lines SET notes='changed' WHERE id=12");
      expect((await send("/reopen/apply", body)).status).toBe(409);
      const updated = await reviewReturn();
      const results = await Promise.all([send("/reopen/apply", updated), send("/reopen/apply", updated)]);
      expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    });
    it.each([
      `INSERT INTO procurement.po_email_outbox(purchase_order_id,idempotency_key,request_hash,to_email,subject,
         html_body,message_id,created_by,document_contract_version,document_hash,document_source_revision,document_purpose)
       VALUES(2,'test-held',repeat('a',64),'test@example.test','test','terms','held@example.test','admin-user',
         1,encode(sha256(convert_to('terms','UTF8')),'hex'),repeat('b',64),'current_copy');
       INSERT INTO procurement.po_dispatch_documents(purchase_order_id,actor_id,source_revision,document_json,html_body,html_hash)
         VALUES(2,'admin-user',repeat('b',64),jsonb_build_object('sourceRevision',repeat('b',64),
           'purpose','current_copy','purchaseOrderId',2),'terms',encode(sha256(convert_to('terms','UTF8')),'hex'));
       INSERT INTO procurement.po_dispatch_actions(purchase_order_id,actor_id,command_key,request_hash,kind,intent,document_id,email_id)
         SELECT 2,'admin-user','test-held',repeat('a',64),'email','initial',d.id,e.id
         FROM procurement.po_dispatch_documents d JOIN procurement.po_email_outbox e USING(purchase_order_id)
         WHERE d.purchase_order_id=2;
       UPDATE procurement.po_email_outbox SET document_hold_reason='LEGACY_DOCUMENT_UNVERIFIED',document_held_at=now()
         WHERE purchase_order_id=2`,
      "INSERT INTO procurement.po_landed_costs(purchase_order_id,cost_type,amount_cents) VALUES (2,'freight',500)",
      "INSERT INTO procurement.po_events(po_id,event_type,actor_type) VALUES(2,'supplier_send_skipped','user')",
      "UPDATE procurement.purchase_order_lines SET received_qty=1 WHERE id=12",
      "UPDATE procurement.purchase_order_lines SET cancelled_qty=1 WHERE id=12",
      "UPDATE procurement.purchase_orders SET metadata='{\"source\":\"automatic_recommendation_handoff\"}' WHERE id=2",
    ])("rejects new commitments after preview (%s)", async sql => {
      const body = await reviewReturn();
      await pool.query(sql);
      expect(await send("/reopen/apply", body)).toMatchObject({ status: 409, body: { details: { code: "PO_REOPEN_COMMITTED" } } });
      expect((await pool.query("SELECT status FROM procurement.purchase_orders WHERE id=2")).rows).toEqual([{ status: "approved" }]);
    });
    it("rolls back draft status, history and approval on an audit failure, then permits same-key retry", async () => {
      const body = await reviewReturn();
      const key = randomUUID();
      await pool.query(`CREATE OR REPLACE FUNCTION procurement.reopen_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'Injected audit failure'; END; $$;
        CREATE TRIGGER amendment_test_failure BEFORE INSERT ON procurement.po_events
          FOR EACH ROW EXECUTE FUNCTION procurement.reopen_test_fail()`);
      try {
        expect((await send("/reopen/apply", body, key)).status).toBeGreaterThanOrEqual(500);
      } finally {
        await pool.query("DROP TRIGGER amendment_test_failure ON procurement.po_events; DROP FUNCTION procurement.reopen_test_fail()");
      }
      expect((await pool.query("SELECT status,approved_by FROM procurement.purchase_orders WHERE id=2")).rows)
        .toEqual([{ status: "approved", approved_by: "admin-user" }]);
      expect((await pool.query("SELECT * FROM procurement.po_status_history WHERE purchase_order_id=2")).rows).toHaveLength(0);
      // Respect the command owner's backoff instead of modifying a retry timestamp.
      await expect.poll(async () => {
        const result = await pool.query("SELECT next_attempt_at <= clock_timestamp() AS eligible FROM public.financial_command_results WHERE idempotency_key=$1", [key]);
        return result.rows[0]?.eligible;
      }, { timeout: 10000 }).toBe(true);
      expect((await send("/reopen/apply", body, key)).status).toBe(200);
    });
    it("rejects unsafe or inconsistent money without modifying the approved header", async () => {
      await pool.query("UPDATE procurement.purchase_orders SET total_cents=1001 WHERE id=2");
      expect(await send("/reopen/preview", reopen)).toMatchObject({ status: 409, body: { details: { code: "PO_REOPEN_TOTALS_CHANGED" } } });
      await pool.query("UPDATE procurement.purchase_orders SET total_cents=9007199254740993 WHERE id=2");
      expect(await send("/reopen/preview", reopen)).toMatchObject({ status: 409, body: { details: { code: "PO_REOPEN_UNSAFE_AMOUNT" } } });
      expect((await pool.query("SELECT status,total_cents FROM procurement.purchase_orders WHERE id=2")).rows)
        .toEqual([{ status: "approved", total_cents: "9007199254740993" }]);
    });
    it("retains a prior draft deletion in audit without counting it as editable", async () => {
      await pool.query(`INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,product_name,
        order_qty,unit_cost_cents,status,cancelled_qty,updated_at) VALUES (13,2,2,1,'Old line',10,100,'cancelled',10,'2026-10-01')`);
      const body = await reviewReturn();
      expect((await send("/reopen/apply", body)).status).toBe(200);
      expect((await pool.query("SELECT payload_json FROM procurement.po_events WHERE po_id=2")).rows[0].payload_json.before.lines)
        .toMatchObject([{ id: 12 }, { id: 13, status: "cancelled" }]);
    });
    const preview = "/supplier-change/preview";
    const apply = "/supplier-change/apply";
    async function review() {
      const result = await send(preview, change);
      expect(result).toMatchObject({ status: 200, body: { requiresReapproval: true, beforeTotalCents: 1100,
        afterTotalCents: 2110, lines: [{ vendorSku: "NEW-ABC", newTotalCents: 2010 }] } });
      return { ...change, previewVersion: poSupplierChangePreviewSchema.parse(result.body).previewVersion };
    }
    it("rechecks exact prices, preserves both revisions, removes approval and replays once", async () => {
      const request = await review();
      const key = randomUUID();
      const response = await send(apply, request, key);
      expect(response).toMatchObject({ status: 200, body: { vendorId: 3, status: "draft", revisionNumber: 1 } });
      expect(await send(apply, request, key)).toMatchObject({ ...response, replayed: "true" });
      expect((await pool.query("SELECT * FROM procurement.purchase_orders WHERE id=2")).rows[0]).toMatchObject({
        approved_by: null, approved_at: null, payment_terms_days: 45, shipping_cost_cents: "100", total_cents: "2110",
      });
      expect((await pool.query("SELECT * FROM procurement.purchase_order_lines WHERE id=12")).rows[0]).toMatchObject({
        vendor_product_id: 7, vendor_sku: "NEW-ABC", unit_cost_mills: "20101", notes: "Do not lose this",
      });
      const events = await pool.query("SELECT * FROM procurement.po_events WHERE po_id=2");
      expect(events.rows).toMatchObject([{ actor_id: "admin-user", payload_json: {
        before: { header: { vendorId: 2, approvedBy: "admin-user" }, lines: [{ vendorSku: "OLD-ABC" }] },
        after: { header: { vendorId: 3, approvedBy: null }, lines: [{ vendorSku: "NEW-ABC" }] },
      } }]);
      await pool.query("DELETE FROM identity.auth_role_permissions WHERE permission_id=3");
      expect((await send(apply, request, key)).status).toBe(403);
    });
    it("shows and retains signed adjustments and never revives retired draft lines", async () => {
      await pool.query(`UPDATE procurement.purchase_orders SET subtotal_cents=975,total_cents=1075,line_count=2 WHERE id=2;
        INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,line_type,description,order_qty,status,
          unit_cost_cents,unit_cost_mills,line_total_cents,pricing_basis) VALUES
          (13,2,2,'discount','Volume allowance',1,'open',-25,-2500,-25,'not_applicable'),
          (14,2,3,'fee','Removed tooling',1,'cancelled',100,10000,100,'not_applicable')`);
      const response = await send(preview, change);
      expect(response).toMatchObject({ status: 200, body: { afterTotalCents: 2085,
        adjustments: [{ lineId: 13, amountCents: -25, description: "Volume allowance" }] } });
      const { previewVersion } = poSupplierChangePreviewSchema.parse(response.body);
      expect(await send(apply, { ...change, previewVersion })).toMatchObject({ status: 200 });
      expect((await pool.query("SELECT id,status,line_total_cents FROM procurement.purchase_order_lines WHERE id IN (13,14) ORDER BY id")).rows)
        .toEqual([{ id: 13, status: "open", line_total_cents: "-25" }, { id: 14, status: "cancelled", line_total_cents: "100" }]);
    });

    it("invalidates a preview on a changed quote or user reason and rejects competing applications", async () => {
      const request = await review();
      expect((await send(apply, { ...request, reason: "A different change reason" })).status).toBe(409);
      await pool.query("UPDATE procurement.vendor_products SET quote_reference='revised' WHERE id=7");
      expect(await send(apply, request)).toMatchObject({ status: 409, body: { details: { code: "PO_SUPPLIER_STALE" } } });
      const revised = await review();
      const results = await Promise.all([send(apply, revised), send(apply, revised)]);
      expect(results.map(row => row.status).sort()).toEqual([200, 409]);
    });
    it("requires a current active mapping and independent live approval authority", async () => {
      await pool.query("UPDATE procurement.vendor_products SET quote_valid_until='2026-10-03'");
      expect(await send(preview, change)).toMatchObject({ status: 409, body: { details: { code: "PO_SUPPLIER_QUOTE_INVALID" } } });
      await pool.query("UPDATE procurement.vendor_products SET is_active=0");
      expect(await send(preview, change)).toMatchObject({ status: 409, body: { details: { code: "PO_SUPPLIER_MAPPING_INVALID" } } });
      await pool.query("DELETE FROM identity.auth_role_permissions WHERE permission_id=1");
      expect((await send(preview, change)).status).toBe(403);
    });
    it.each([
      "INSERT INTO procurement.inbound_shipments(id,shipment_number,status) VALUES(1,'S','cancelled'); INSERT INTO procurement.inbound_shipment_lines(inbound_shipment_id,purchase_order_line_id,qty_shipped) VALUES(1,12,10)",
      "INSERT INTO procurement.receiving_orders(receipt_number,purchase_order_id,status) VALUES ('R',2,'cancelled')",
      "INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id,allocated_amount_cents) VALUES(71,2,0)",
      "INSERT INTO procurement.po_deposits(purchase_order_id,ap_payment_id) VALUES(2,91)",
    ])("blocks substitution with retained history %#", async sql => {
      const request = await review();
      await pool.query(sql);
      expect(await send(apply, request)).toMatchObject({ status: 409, body: { details: { code: "PO_SUPPLIER_HISTORY_EXISTS" } } });
    });
    it("protects charge and header edits from stale forms and replays the winning command", async () => {
      await pool.query("UPDATE procurement.purchase_orders SET status='draft',approved_by=NULL,approved_at=NULL WHERE id=2");
      const path = "/incoterms-charges";
      const key = randomUUID();
      const patch = { shippingCostCents: 250, expectedUpdatedAt };
      const result = await send(path, patch, key);
      expect(result).toMatchObject({ status: 200, body: { shippingCostCents: 250, totalCents: 1250 } });
      expect(await send(path, patch, key)).toMatchObject({ ...result, replayed: "true" });
      expect(await send("", { expectedUpdatedAt, internalNotes: "Stale" })).toMatchObject({
        status: 409, body: { details: { code: "PO_DRAFT_EDIT_STALE" } },
      });
      expect((await send(path, { shippingCostCents: 0 })).status).toBe(400);
    });
  });
}
