import type pg from "pg";
import { inboundFreightCosts } from "@shared/schema";
import { eq } from "drizzle-orm";
import { shipmentCostVersion } from "../../application/shipment-cost-version";
import express, { type Request } from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { requestLocalHttp } from "../../../../__tests__/helpers/local-http";
import type { drizzle } from "drizzle-orm/node-postgres";
import type * as schema from "@shared/schema";
import { lockInventoryCostGraph } from "../../../inventory/cost-application-public.api";
import { createPoLandedCostService, recordPoLandedCostRevisionForLine } from "../../application/po-landed-cost.service";
import type { createShipmentTrackingService } from "../../application/shipment-tracking.service";

export function registerChargeControlCases(fixture: {
  pool: () => pg.Pool; database: () => ReturnType<typeof drizzle<typeof schema>>;
  shipment: () => ReturnType<typeof createShipmentTrackingService>; actorId: string; at: Date;
  receive: () => Promise<unknown>; receivePacks: (packs: number) => Promise<number>;
}) {
  const query = (text: string, values?: unknown[]) => fixture.pool().query(text, values);
  const service = () => createPoLandedCostService(fixture.database(), () => fixture.at);
  const bill = { costType: "freight", allocationMethod: "by_quantity", vendorId: 5, amountCents: 750 };
  const startDirect = () => query(`
    DELETE FROM procurement.inbound_shipment_lines WHERE id=11;
    UPDATE procurement.purchase_order_lines SET order_qty=100,total_product_cost_cents=10000,
      packaging_cost_cents=1000,line_total_cents=11000 WHERE id=21`);
  const linkShipment = () => query(`INSERT INTO procurement.inbound_shipment_lines(
      id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,product_variant_id,sku,qty_shipped,carton_count,allocated_cost_cents)
    VALUES(11,1,10,21,200,'AUDIT-PRODUCT',100,2,0)`);
  const revisions = () => fixture.database().transaction(async tx => {
    await lockInventoryCostGraph(tx);
    return recordPoLandedCostRevisionForLine(tx, 10, 21, fixture.actorId, fixture.at);
  });
  const landed = async () => (await query(`SELECT qty_received,landed_cost_mills::text AS unit_mills,
      (qty_received * landed_cost_mills)::text AS amount_mills FROM inventory.inventory_lots ORDER BY id`)).rows;

  describe("purchase charge controls", () => {
    describe("HTTP charge commands", () => {
      let server: Server;
      let endpoint: string;
      beforeAll(async () => {
        const { registerPoLandedCostRoutes } = await import("../../interfaces/http/po-landed-cost.routes");
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
          req.session = { user: { id: req.get("X-Fixture-Actor") || fixture.actorId } } as Request["session"];
          next();
        });
        registerPoLandedCostRoutes(app);
        server = createServer(app);
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        endpoint = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/purchase-orders/10/landed-costs";
      });
      beforeEach(async () => {
        await startDirect();
        await query(`INSERT INTO identity.auth_permissions(id,resource,action,category) VALUES(3,'purchasing','edit','purchasing');
          INSERT INTO identity.auth_role_permissions(role_id,permission_id) VALUES(1,3)`);
      });
      afterAll(async () => {
        if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      });
      async function send(key: string, body: unknown, options: { version?: string; actor?: string; deleteId?: number } = {}) {
        const response = await requestLocalHttp(endpoint + (options.deleteId ? "/" + options.deleteId : ""), {
          method: options.deleteId ? "DELETE" : "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": key,
            ...(options.version ? { "X-Allocation-Version": options.version } : {}),
            ...(options.actor ? { "X-Fixture-Actor": options.actor } : {}) },
          body: JSON.stringify(body),
        });
        return { status: response.status, replay: response.headers.get("Idempotency-Replayed"), body: await response.json() };
      }

      it("binds the exact amount, actor and allocation preview to one receipt, and rejects fresh duplicate keys", async () => {
        const preview = await service().previewPoLandedCost(10, bill);
        const options = { version: preview.version };
        const first = await send("charge-create", bill, options);
        expect(first).toMatchObject({ status: 201, replay: "false", body: { charges: [{ amountCents: 750 }] } });
        expect(await send("charge-create", bill, options)).toEqual({ ...first, replay: "true" });
        expect((await send("charge-create", { ...bill, amountCents: 751 }, options)).status).toBe(422);
        expect((await send("charge-create", bill, { version: "f".repeat(64) })).status).toBe(422);
        expect((await send("charge-create", bill, { ...options, actor: "admin-user" })).status).toBe(422);
        expect(await send("charge-copy", bill, options)).toMatchObject({ status: 409, body: { code: "PO_CHARGE_DUPLICATE" } });
        expect((await service().getPoLandedCosts(10)).charges).toHaveLength(1);
      });

      it("rolls back on an audit failure and recovers once under the original key", async () => {
        await query("ALTER TABLE public.audit_events ADD CONSTRAINT reject_direct_audit CHECK (action <> 'procurement.po_charge.created') NOT VALID");
        try {
          expect((await send("charge-rollback", bill)).status).toBeGreaterThanOrEqual(500);
          expect((await service().getPoLandedCosts(10)).charges).toHaveLength(0);
        } finally {
          await query("ALTER TABLE public.audit_events DROP CONSTRAINT reject_direct_audit");
        }
        // Retry only when the real command lease permits the next attempt.
        const retry = await query(`SELECT status, pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM next_attempt_at-clock_timestamp())) + 0.01)
          FROM public.financial_command_results WHERE idempotency_key='charge-rollback'`);
        expect(retry.rows[0].status).toBe("retryable");
        expect(await send("charge-rollback", bill)).toMatchObject({ status: 201, body: { totalCents: 750 } });
        expect((await service().getPoLandedCosts(10)).charges).toHaveLength(1);
      });

      it("requires the reviewed charge version, rejects stale removal, and recovers one delete", async () => {
        const created = await service().addPoLandedCost(10, bill, fixture.actorId);
        const charge = created.charges[0];
        const options = { deleteId: charge.id };
        expect(await send("charge-invalid", { expectedUpdatedAt: "today" }, options))
          .toMatchObject({ status: 400, body: { code: "PO_CHARGE_VERSION_REQUIRED" } });
        await query("UPDATE procurement.po_landed_costs SET amount_cents=751,updated_at=updated_at+interval '1 second'");
        expect(await send("charge-stale", { expectedUpdatedAt: charge.updatedAt }, options))
          .toMatchObject({ status: 409, body: { code: "PO_CHARGE_CHANGED" } });
        const changed = (await service().getPoLandedCosts(10)).charges[0];
        expect(changed.amountCents).toBe(751);
        const reviewed = { expectedUpdatedAt: changed.updatedAt };
        const removed = await send("charge-delete", reviewed, options);
        expect(removed).toMatchObject({ status: 200, body: { charges: [] } });
        expect(await send("charge-delete", reviewed, options)).toEqual({ ...removed, replay: "true" });
      });
    });

    it("admits one concurrent copy of a $7.50 bill and records one audit", async () => {
      await startDirect();
      const results = await Promise.allSettled([service(), service()].map(owner =>
        owner.addPoLandedCost(10, bill, fixture.actorId)));
      expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
      expect(results.find(row => row.status === "rejected")).toMatchObject({
        reason: { code: "PO_CHARGE_DUPLICATE", statusCode: 409 },
      });
      expect(await service().getPoLandedCosts(10)).toMatchObject({ totalCents: 750, charges: [{ amountCents: 750 }] });
      expect((await query("SELECT actor FROM public.audit_events WHERE action='procurement.po_charge.created' AND actor=$1",
        [fixture.actorId])).rows).toEqual([{ actor: fixture.actorId }]);
    });

    it("accepts equal bills with distinct carrier references and rejects a normalized repeat", async () => {
      await startDirect();
      for (const invoiceNumber of ["BILL-A", "BILL-B"]) {
        const input = { ...bill, invoiceNumber };
        const preview = await service().previewPoLandedCost(10, input);
        expect(preview).toMatchObject({ pending: false, lines: [{ lineId: 21, cents: 750 }] });
        await service().addPoLandedCost(10, input, fixture.actorId, preview.version);
      }
      await expect(service().addPoLandedCost(10, { ...bill, invoiceNumber: " bill-a " }, fixture.actorId))
        .rejects.toMatchObject({ code: "PO_CHARGE_DUPLICATE" });
      expect(await service().getPoLandedCosts(10)).toMatchObject({ totalCents: 1500 });
    });

    it("holds an unmeasured volume allocation instead of silently switching to quantity", async () => {
      await startDirect();
      const input = { ...bill, allocationMethod: "by_volume" };
      const preview = await service().previewPoLandedCost(10, input);
      expect(preview).toMatchObject({ pending: true, lines: [{ lineId: 21, cents: 0 }] });
      const recorded = await service().addPoLandedCost(10, input, fixture.actorId, preview.version);
      expect(recorded.pendingChargeIds).toEqual([recorded.charges[0].id]);
      expect((await revisions())?.contract).toMatchObject({ totalMills: null, evidence: "review_required",
        issue: { code: "DIRECT_FREIGHT_BASIS_MISSING" } });
    });

    it("reviews a direct method change under lock and rejects changed evidence after linking a shipment", async () => {
      await startDirect();
      await service().addPoLandedCost(10, { ...bill, allocationMethod: "by_volume" }, fixture.actorId);
      const { charges: [charge] } = await service().getPoLandedCosts(10);
      const change = { allocationMethod: "by_quantity" };
      const stale = await service().previewPoLandedChange(10, charge.id, change);
      await linkShipment();
      await expect(service().updatePoLandedCost(10, charge.id, change, fixture.actorId, stale.version))
        .rejects.toMatchObject({ code: "CHARGE_PREVIEW_STALE" });
      const preview = await service().previewPoLandedChange(10, charge.id, change);
      expect(preview.lines).toMatchObject([{ lineId: 21, cents: 750 }]);
      const updated = await service().updatePoLandedCost(10, charge.id, change, fixture.actorId, preview.version);
      expect(updated).toMatchObject({ hasActiveInboundShipment: true, pendingChargeIds: [], totalCents: 750,
        charges: [{ id: charge.id, allocationMethod: "by_quantity" }] });
      const source = await query("SELECT contract FROM procurement.cost_source_revisions WHERE inbound_shipment_line_id=11 ORDER BY id DESC LIMIT 1");
      expect(source.rows[0].contract.directLanded).toMatchObject({ totalMills: 75000, basePieces: 100 });
    });

    it("returns the saved allocation on a lost response and applies the method once", async () => {
      const { allocationSwitchScope, executeAllocationSwitch } = await import("../../application/allocation-switch.command");
      const { hashHttpFinancialCommand } = await import("../../../../platform/commands/http-command");
      await query("UPDATE procurement.inbound_shipments SET allocation_method_default='by_volume' WHERE id=1");
      await query("UPDATE procurement.inbound_freight_costs SET allocation_method='by_volume' WHERE id=31");
      const shipment = fixture.shipment();
      const scope = allocationSwitchScope(1);
      const preview = await shipment.previewAllocationMethod(1, "by_quantity");
      const body = { method: "by_quantity", expectedVersion: preview.version };
      const descriptor = { ...scope, actorType: "user" as const, actorId: fixture.actorId,
        idempotencyKey: "charge-switch-retry", requestHash: hashHttpFinancialCommand({ ...scope, body }), contractVersion: 1 };
      const apply = () => executeAllocationSwitch(shipment, 1, body, fixture.actorId, descriptor);
      const first = await apply();
      expect(first).toMatchObject({ httpStatus: 200, replayed: false, body: { clearedChargeIds: [31] } });
      expect(await apply()).toMatchObject({ httpStatus: 200, replayed: true, body: first.body });
      expect((await query("SELECT actor FROM public.audit_events WHERE action='procurement.shipment.allocation_method_switched'")).rows)
        .toEqual([{ actor: fixture.actorId }]);
    });

    it("rejects stale allocation previews before changing charges and prevents implicit AP changes via transport mode", async () => {
      await query("UPDATE procurement.inbound_shipments SET allocation_method_default='by_volume',mode='sea_fcl' WHERE id=1");
      await query("UPDATE procurement.inbound_freight_costs SET allocation_method=NULL WHERE id=31");
      const shipment = fixture.shipment();
      const preview = await shipment.previewAllocationMethod(1, "by_quantity");
      await query("UPDATE procurement.inbound_freight_costs SET actual_cents=755 WHERE id=31");
      await expect(shipment.switchAllocationMethod(1, "by_quantity", fixture.actorId, preview.version))
        .rejects.toMatchObject({ details: { code: "CHARGE_PREVIEW_STALE" } });
      await query("UPDATE procurement.vendor_invoice_lines SET freight_cost_id=31 WHERE id=72");
      await expect(shipment.updateShipment(1, { mode: "air" })).rejects.toMatchObject({ details: { code: "SHIPMENT_COST_AP_OWNED" } });
      expect((await query("SELECT mode FROM procurement.inbound_shipments WHERE id=1")).rows[0].mode).toBe("sea_fcl");
    });

    it.each([
      { scope: "shipment", code: "SHIPMENT_CHARGE_DUPLICATE" },
      { scope: "linked PO", code: "PO_CHARGE_DUPLICATE" },
    ])("rejects an edit that would duplicate a $7.50 bill on the $scope", async ({ scope, code }) => {
      if (scope === "linked PO") {
        await startDirect();
        await service().addPoLandedCost(10, bill, fixture.actorId);
        await linkShipment();
      } else {
        await query(`INSERT INTO procurement.inbound_freight_costs
          (id,inbound_shipment_id,cost_type,actual_cents,allocation_method,cost_status,currency,exchange_rate)
          VALUES(32,1,'freight',750,'by_line_count','finalized','USD',1)`);
      }
      await query("UPDATE procurement.inbound_freight_costs SET actual_cents=800,estimated_cents=750 WHERE id=31");
      const database = fixture.database();
      const [charge] = await database.select().from(inboundFreightCosts).where(eq(inboundFreightCosts.id, 31));
      const change = (actualCents: number | null) => database.transaction(tx =>
        fixture.shipment().executeCostCommandInTransaction(tx, {
          operation: "update", resourceId: 31, body: { actualCents, expectedVersion: shipmentCostVersion(charge) },
        }, fixture.actorId, fixture.at));
      await expect(change(750)).rejects.toMatchObject({ details: { code } });
      // Removing the actual amount reactivates the conflicting estimate.
      await expect(change(null)).rejects.toMatchObject({ details: { code } });
      expect((await query("SELECT actual_cents::text FROM procurement.inbound_freight_costs WHERE id=31")).rows[0].actual_cents).toBe("800");
      expect((await query("SELECT id FROM public.audit_events WHERE action='procurement.shipment_cost.amended'")).rows).toHaveLength(0);
    });

    it("keeps direct freight evidence when a draft shipment is added", async () => {
      await startDirect();
      await service().addPoLandedCost(10, { ...bill, amountCents: 5000 }, fixture.actorId);
      const prior = await revisions();
      await query("UPDATE procurement.inbound_shipments SET status='draft' WHERE id=1");
      await linkShipment();
      const current = await revisions();
      expect(current?.contract).toMatchObject({ scope: { kind: "purchase_order_line", purchaseOrderLineId: 21 },
        totalMills: 500000, basePieces: 100 });
      expect(current?.id).toBe(prior?.id);
    });

    it.each([
      { extraCents: 0, unit: "250000", total: "500000" },
      { extraCents: 2500, unit: "375000", total: "750000" },
    ])("counts the $50 direct bill once with $extraCents cents of additional shipment freight", async ({ extraCents, unit, total }) => {
      await startDirect();
      await service().addPoLandedCost(10, { ...bill, invoiceNumber: "DIRECT-A", amountCents: 5000 }, fixture.actorId);
      await linkShipment();
      if (extraCents === 0) await query("DELETE FROM procurement.inbound_freight_costs WHERE id=31");
      else {
        await query("UPDATE procurement.inbound_freight_costs SET actual_cents=$1,source_reference='SHIPMENT-B' WHERE id=31", [extraCents]);
        await fixture.shipment().finalizeAllocations(1, fixture.actorId);
      }
      await fixture.receive();
      const source = await query(`SELECT contract FROM procurement.cost_source_revisions
        WHERE component='landed' AND inbound_shipment_line_id=11 ORDER BY id DESC LIMIT 1`);
      expect(source.rows[0].contract.directLanded).toMatchObject({ totalMills: 500000, basePieces: 100 });
      expect(await landed()).toEqual([{ qty_received: 2, unit_mills: unit, amount_mills: total }]);
      if (extraCents) {
        await fixture.shipment().pushLandedCostsToLots(1, fixture.actorId);
        expect(await landed()).toEqual([{ qty_received: 2, unit_mills: unit, amount_mills: total }]);
      }
    });

    it.each([null, "by_volume"])("protects the AP-linked %s charge when switching allocation methods", async method => {
      await query("UPDATE procurement.inbound_shipments SET allocation_method_default='by_volume' WHERE id=1");
      await query("UPDATE procurement.inbound_freight_costs SET allocation_method=$1 WHERE id=31", [method]);
      if (method) await query("UPDATE procurement.vendor_invoice_lines SET freight_cost_id=31 WHERE id=72");
      else await query("UPDATE procurement.inbound_freight_costs SET vendor_invoice_id=71 WHERE id=31");
      await expect(fixture.shipment().switchAllocationMethod(1, "by_quantity", fixture.actorId))
        .rejects.toMatchObject({ statusCode: 409, details: { code: "SHIPMENT_COST_AP_OWNED" } });
      expect((await query(`SELECT s.allocation_method_default,c.allocation_method FROM procurement.inbound_shipments s
        JOIN procurement.inbound_freight_costs c ON c.inbound_shipment_id=s.id WHERE c.id=31`)).rows)
        .toEqual([{ allocation_method_default: "by_volume", allocation_method: method }]);
    });

    it("allocates one $500 shipment bill across two receipts of six and four packs", async () => {
      await query(`
        UPDATE procurement.purchase_order_lines SET order_qty=500,total_product_cost_cents=50000,
          packaging_cost_cents=5000,line_total_cents=55000 WHERE id=21;
        UPDATE procurement.inbound_shipment_lines SET qty_shipped=500,carton_count=10 WHERE id=11;
        UPDATE procurement.inbound_freight_costs SET actual_cents=50000,source_reference='TEN-PACKS' WHERE id=31`);
      await fixture.shipment().finalizeAllocations(1, fixture.actorId);
      expect(await fixture.receivePacks(6)).toBe(10);
      expect((await query("SELECT order_qty-received_qty AS due FROM procurement.purchase_order_lines WHERE id=21")).rows)
        .toEqual([{ due: 200 }]);
      expect(await fixture.receivePacks(4)).toBe(4);
      const expected = [
        { qty_received: 6, unit_mills: "500000", amount_mills: "3000000" },
        { qty_received: 4, unit_mills: "500000", amount_mills: "2000000" },
      ];
      expect(await landed()).toEqual(expected);
      await fixture.shipment().pushLandedCostsToLots(1, fixture.actorId);
      expect(await landed()).toEqual(expected);
      expect((await query("SELECT count(*)::int AS n FROM procurement.inbound_freight_costs")).rows).toEqual([{ n: 1 }]);
    });

    it.each([
      { operation: "add-from-po", deferred: false },
      { operation: "import", deferred: false },
      { operation: "add-from-po", deferred: true },
      { operation: "import", deferred: true },
    ] as const)("checks both existing bills before linking via $operation (deferred=$deferred)", async ({ operation, deferred }) => {
      await startDirect();
      await query("UPDATE procurement.inbound_shipments SET status='draft' WHERE id=1");
      await query(`UPDATE procurement.inbound_freight_costs SET vendor_id=5,actual_cents=750,
        source_reference=' carrier-7 ' WHERE id=31`);
      await service().addPoLandedCost(10, { ...bill, invoiceNumber: "CARRIER-7" }, fixture.actorId);
      const command = { operation, resourceId: 1, body: operation === "add-from-po"
        ? { purchaseOrderId: 10, lineSelections: [{ poLineId: 21, qty: 100,
          unitSelection: { productVariantId: 200, unitsPerVariant: 50, quantity: 2 } }] }
        : { rows: [{ purchaseOrderLineId: 21, qtyShipped: 100, cartonCount: 2 }] } };
      const link = () => fixture.database().transaction(tx => deferred
        ? fixture.shipment().executeLineBatchInTransaction(tx, 1, [command], fixture.actorId, fixture.at)
        : fixture.shipment().executeLineCommandInTransaction(tx, command, fixture.actorId, fixture.at));
      const evidence = async () => (await query(`SELECT
        (SELECT count(*)::int FROM procurement.inbound_shipment_lines WHERE inbound_shipment_id=1) AS links,
        (SELECT sum(amount_cents)::int FROM procurement.po_landed_costs WHERE purchase_order_id=10) AS direct,
        (SELECT sum(actual_cents)::int FROM procurement.inbound_freight_costs WHERE inbound_shipment_id=1) AS shipment,
        (SELECT count(*)::int FROM procurement.inbound_freight_allocations WHERE shipment_cost_id=31) AS allocations`)).rows[0];
      await expect(link()).rejects.toMatchObject({ statusCode: 409, details: { code: "PO_CHARGE_DUPLICATE" } });
      expect(await evidence()).toEqual({ links: 0, direct: 750, shipment: 750, allocations: 0 });
      // Two independently identified bills can have the exact same amount.
      await query("UPDATE procurement.inbound_freight_costs SET source_reference='CARRIER-8' WHERE id=31");
      await link();
      expect(await evidence()).toEqual({ links: 1, direct: 750, shipment: 750, allocations: 1 });
    });
  });
}
