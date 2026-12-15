import { ManualInventoryTransferService } from "../../../inventory/transfer-stock.api";
import { installWarehouseOperationMigration } from "../../../orders/__tests__/fixtures/install-warehouse-operation-migration";
import express, { type Request } from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { creditTransferToReplenishment } from "../../../inventory/infrastructure/replenishment-transfer-credit.repository";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vitest";
import * as schema from "@shared/schema";
import type { QuantityLedgerTestContext } from "../../../inventory/__tests__/fixtures/quantity-ledger-database";
import { InventoryUseCases } from "../../../inventory/application/inventory.use-cases";
import { createInventoryMethods } from "../../../inventory/infrastructure/inventory.repository";
import { InventoryLotService } from "../../../inventory/application/lots.service";
import { PutawayService } from "../../application/putaway.service";
import type { ReceivingService } from "../../application/receiving.service";
import { fixtureTable } from "./shipment-line-fixture";

export function registerPutawayCases(harness: {
  context(): QuantityLedgerTestContext;
  service(): ReceivingService;
  executeReversal(name: string, body: unknown): Promise<unknown>;
  actorId: string;
  now: Date;
}) {
  const pool = () => harness.context().pool;
  const userId = harness.actorId;

  async function prepare() {
    const db = drizzle(pool(), { schema });
    const methods = createInventoryMethods(db);
    const inventory = new InventoryUseCases(db as unknown as ConstructorParameters<typeof InventoryUseCases>[0],
      methods, new InventoryLotService(db));
    const publish = vi.fn(async (_variantId: number, _reason: string) => undefined);
    inventory.onInventoryChange(publish);
    const deliverManual = vi.fn(async () => undefined);
    const notifications = new ManualInventoryTransferService(db, inventory, { deliver: deliverManual }, () => harness.now);
    const owner = new PutawayService(db, inventory, notifications, () => harness.now);
    await installWarehouseOperationMigration(pool());
    const migration = readFileSync(resolve(process.cwd(), "migrations/900000080000022130001_putaway_movement_allocations.sql"), "utf8");
    await pool().query(migration);
    for (const table of [schema.productLocations, schema.replenRules]) {
      await pool().query(fixtureTable(table).replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "));
    }
    await pool().query("UPDATE procurement.receiving_lines SET received_qty = 4, expected_qty = 4, putaway_location_id = 106 WHERE id = 51");
    await harness.service().close(50, userId);
    const [task] = await owner.listPendingPutawayQueue();
    expect(task).toMatchObject({ blockedReason: null, remainingQty: 4, availableOnDockQty: 4, receivingLineId: 51 });
    const command = {
      receivingLineId: 51, fromLocationId: 106, toLocationId: 108, qty: 2,
      method: "scan" as const, commandKey: "putaway:test:one", userId, taskVersion: task.taskVersion,
    };
    return { owner, inventory, methods, publish, deliverManual, notifications, command };
  }

  async function evidence() {
    return (await pool().query(`SELECT
      (SELECT count(*)::int FROM inventory.inventory_transactions WHERE transaction_type = 'transfer') AS transfers,
      (SELECT count(*)::int FROM public.audit_events WHERE action = 'procurement.receiving.putaway_moved') AS audits,
      (SELECT coalesce(sum(variant_quantity),0)::int FROM procurement.putaway_movement_allocations) AS allocated,
      (SELECT variant_qty FROM inventory.inventory_levels WHERE warehouse_location_id = 106 AND product_variant_id = 101) AS dock,
      (SELECT sum(qty_on_hand)::int FROM inventory.inventory_lots WHERE warehouse_location_id = 106 AND product_variant_id = 101) AS lots,
      putaway_complete AS complete, putaway_location_id AS location
      FROM procurement.receiving_lines WHERE id = 51`)).rows[0];
  }
  const partial = { transfers: 1, audits: 1, allocated: 2, dock: 2, lots: 2, complete: 0, location: 106 };
  const untouched = { transfers: 0, audits: 0, allocated: 0, dock: 4, lots: 4, complete: 0, location: 106 };

  describe("directed putaway", () => {
    it("closes the task when a correction reverses the remaining dock units after a partial move", async () => {
      const { owner, command } = await prepare();
      const moved = await owner.executeLinePutaway(command);
      const reverse = () => harness.executeReversal("remaining-dock", { qty: 2, reason: "Duplicate cases at receiving" });
      expect(await reverse()).toMatchObject({ httpStatus: 200, replayed: false });
      expect(await reverse()).toMatchObject({ httpStatus: 200, replayed: true });
      expect(await owner.executeLinePutaway(command)).toEqual(moved);
      expect((await pool().query(`SELECT actor, changes->'after'->>'remainingQty' AS remaining
        FROM public.audit_events WHERE action='procurement.receiving.putaway_resolved_by_reversal'`)).rows)
        .toEqual([{ actor: userId, remaining: "0" }]);
      const resolved = "procurement.receiving.putaway_resolved_by_reversal";
      await expect(pool().query("UPDATE public.audit_events SET action='rewritten' WHERE action=$1", [resolved]))
        .rejects.toMatchObject({ code: "23514", message: "Putaway audit records are immutable" });
      await expect(pool().query("DELETE FROM public.audit_events WHERE action=$1", [resolved]))
        .rejects.toMatchObject({ code: "23514", message: "Putaway audit records are immutable" });
      expect(await evidence()).toMatchObject({ transfers: 1, audits: 1, allocated: 2, dock: 0, lots: 0, complete: 1 });
      expect(await owner.listPendingPutawayQueue()).toEqual([]);
    });

    it("leaves one pending dock unit after a partial correction and requires a fresh task version", async () => {
      const { owner, command } = await prepare();
      await owner.executeLinePutaway(command);
      const [before] = await owner.listPendingPutawayQueue();
      const result = await harness.executeReversal("one-at-dock", { qty: 1, reason: "Duplicate case at receiving" });
      expect(result).toMatchObject({ httpStatus: 200 });
      const [current] = await owner.listPendingPutawayQueue();
      expect(current).toMatchObject({ remainingQty: 1, availableOnDockQty: 1, blockedReason: null });
      expect(current.taskVersion).not.toBe(before.taskVersion);
      expect(await owner.executeLinePutaway({ ...command, qty: 1, taskVersion: current.taskVersion, commandKey: "putaway:test:after-correction" }))
        .toMatchObject({ remainingQty: 0, putawayComplete: 1 });
      expect(await evidence()).toMatchObject({ transfers: 2, allocated: 3, dock: 0, lots: 0, complete: 1 });
    });

    it("recovers the original partial result without crediting the transfer twice, even after final putaway", async () => {
      const { owner, command, publish, deliverManual } = await prepare();
      const first = await owner.executeLinePutaway(command);
      expect(await owner.executeLinePutaway(command)).toEqual(first);
      expect(await evidence()).toEqual(partial);
      const journal = await pool().query(`
        SELECT e.warehouse_location_id, e.on_hand_delta, e.reserved_delta, t.units_per_variant_snapshot,
          t.inventory_lot_id = e.inventory_lot_id AS source_lot
        FROM procurement.putaway_movement_allocations a
        JOIN inventory.inventory_transactions t ON t.id = a.transfer_id
        JOIN inventory.quantity_commands q ON q.reference_type = 'inventory_transaction'
          AND q.reference_id = t.id::text AND q.kind = 'transfer'
        JOIN inventory.quantity_entries e ON e.command_id = q.id
        WHERE a.transfer_id = $1 ORDER BY e.warehouse_location_id`, [first.transferReceiptId]);
      expect(journal.rows).toEqual([
        { warehouse_location_id: 106, on_hand_delta: -2, reserved_delta: 0, units_per_variant_snapshot: 5, source_lot: true },
        { warehouse_location_id: 108, on_hand_delta: 2, reserved_delta: 0, units_per_variant_snapshot: 5, source_lot: false },
      ]);
      const [task] = await owner.listPendingPutawayQueue();
      expect(task).toMatchObject({ alreadyPutAwayQty: 2, remainingQty: 2, availableOnDockQty: 2 });
      const last = { ...command, commandKey: "putaway:test:two", taskVersion: task.taskVersion, toLocationId: 107 };
      expect(await owner.executeLinePutaway(last)).toMatchObject({ putawayComplete: 1, remainingQty: 0 });
      expect(await owner.listPendingPutawayQueue()).toEqual([]);
      expect(await owner.executeLinePutaway(command)).toEqual(first);
      expect(await evidence()).toEqual({ transfers: 2, audits: 2, allocated: 4, dock: 0, lots: 0, complete: 1, location: 107 });
      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish).toHaveBeenCalledWith(101, "putaway");
      expect(deliverManual).not.toHaveBeenCalled();
    });

    it("serializes identical scanner retries and rejects stale tasks, changed inputs and revoked operators", async () => {
      const { owner, command, publish } = await prepare();
      const [first, replay] = await Promise.all([owner.executeLinePutaway(command), owner.executeLinePutaway(command)]);
      expect(replay).toEqual(first);
      expect(publish).toHaveBeenCalledOnce();
      for (const change of [{ qty: 1 }, { userId: "another-receiver" }, { toLocationId: 107 }]) {
        await expect(owner.executeLinePutaway({ ...command, ...change })).rejects.toMatchObject({
          statusCode: 409, details: { code: "PUTAWAY_KEY_CONFLICT" },
        });
      }
      await pool().query("DELETE FROM identity.auth_role_permissions WHERE role_id = 1");
      await expect(owner.executeLinePutaway(command)).rejects.toMatchObject({ statusCode: 403 });
      expect(await evidence()).toEqual(partial);
    });

    it("allows one winner when two operators request the same task version with different keys", async () => {
      const { owner, command } = await prepare();
      const attempts = await Promise.allSettled([
        owner.executeLinePutaway(command),
        owner.executeLinePutaway({ ...command, commandKey: "putaway:test:race", userId: "another-receiver" }),
      ]);
      expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(attempts.find(result => result.status === "rejected")).toMatchObject({
        reason: { statusCode: 409, details: { code: "PUTAWAY_VERSION_CONFLICT" } },
      });
      expect(await evidence()).toEqual(partial);
    });

    it.each([
      ["movement", "INSERT ON inventory.inventory_transactions", "NEW.transaction_type = 'transfer'"],
      ["audit", "INSERT ON public.audit_events", "NEW.action = 'procurement.receiving.putaway_moved'"],
      ["allocation", "INSERT ON procurement.putaway_movement_allocations", "NEW.receiving_line_id = 51"],
      ["outbox", "INSERT ON inventory.transfer_followups", "NEW.transfer_id > 0"],
      ["completion", "UPDATE ON procurement.receiving_lines", "NEW.putaway_complete = 1"],
    ])("rolls back everything when the %s insert/update fails and safely retries", async (name, operation, condition) => {
      const { owner, command, publish, deliverManual } = await prepare();
      const complete = { ...command, qty: name === "audit" ? 2 : 4 };
      const before = (await pool().query("SELECT count(*) FROM inventory.quantity_entries")).rows;
      await pool().query(`CREATE FUNCTION public.reject_putaway() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected putaway failure'; END $$;
        CREATE TRIGGER reject_putaway BEFORE ${operation} FOR EACH ROW
        WHEN (${condition}) EXECUTE FUNCTION public.reject_putaway()`);
      await expect(owner.executeLinePutaway(complete)).rejects.toThrow(/injected putaway failure/);
      expect(await evidence()).toEqual(untouched);
      expect((await pool().query("SELECT count(*) FROM inventory.quantity_entries")).rows).toEqual(before);
      expect(publish).not.toHaveBeenCalled();
      expect(deliverManual).not.toHaveBeenCalled();
      expect((await pool().query("SELECT transfer_id FROM inventory.transfer_followups")).rows).toEqual([]);
      await pool().query("DROP FUNCTION public.reject_putaway() CASCADE");
      await owner.executeLinePutaway(complete);
      expect(await evidence()).toMatchObject({ transfers: 1, audits: 1, allocated: complete.qty });
    });

    it("fails closed on an unavailable dock or unallocated historical movement and rejects a fabricated reconciliation", async () => {
      const { owner, command } = await prepare();
      await expect(owner.executeLinePutaway({ ...command, toLocationId: 106 })).rejects.toMatchObject({ statusCode: 409 });
      await expect(owner.executeLinePutaway({ ...command, qty: 5 })).rejects.toMatchObject({ statusCode: 409 });
      const reconcile = { ...command, reconcileAlreadyMoved: true };
      await expect(owner.executeLinePutaway(reconcile)).rejects.toMatchObject({ statusCode: 400 });
      await pool().query(`INSERT INTO public.audit_events(actor, action, target, changes)
        VALUES('legacy', 'procurement.receiving.putaway_moved', 'receiving-line:51', '{"movedQty":2}')`);
      expect((await owner.listPendingPutawayQueue())[0]).toMatchObject({ blockedReason: expect.any(String), alreadyPutAwayQty: 0 });
      await expect(owner.executeLinePutaway(command)).rejects.toMatchObject({ details: { code: "PUTAWAY_BLOCKED" } });
      expect(await evidence()).toEqual({ ...untouched, audits: 1 });
    });

    it("does not let another receipt of the same SKU supply this task or replace missing stock", async () => {
      const { owner, inventory, command } = await prepare();
      await pool().query(`INSERT INTO procurement.receiving_orders(id,receipt_number,source_type,status,warehouse_id)
        VALUES(52,'SECOND-DOCK','blind','open',1);
        INSERT INTO procurement.receiving_lines(id,receiving_order_id,product_id,product_variant_id,sku,expected_qty,received_qty,damaged_qty,
          units_per_variant_snapshot,putaway_location_id,unit_cost,unit_cost_mills,status)
        VALUES(53,52,20,101,'P5',2,2,0,5,106,2,200,'complete')`);
      await harness.service().close(52, userId);
      const second = (await owner.listPendingPutawayQueue()).find(task => task.receivingLineId === 53);
      expect(second?.availableOnDockQty).toBe(2);
      await owner.executeLinePutaway({ ...command, receivingLineId: 53, taskVersion: second!.taskVersion });
      expect((await pool().query(`SELECT receiving_order_id, qty_on_hand FROM inventory.inventory_lots
        WHERE product_variant_id = 101 AND warehouse_location_id = 106 ORDER BY receiving_order_id`)).rows)
        .toEqual([{ receiving_order_id: 50, qty_on_hand: 4 }, { receiving_order_id: 52, qty_on_hand: 0 }]);
      await inventory.transfer({ productVariantId: 101, fromLocationId: 106, toLocationId: 107,
        qty: 4, userId, commandKey: "putaway:test:unrelated" });
      await expect(owner.executeLinePutaway({ ...command, commandKey: "putaway:test:empty" }))
        .rejects.toMatchObject({ details: { code: "PUTAWAY_BLOCKED" } });
      expect(await evidence()).toMatchObject({ complete: 0, location: 106, dock: 0, transfers: 2, allocated: 2 });
    });

    it("protects evidence and disallows generic undo or replenishment credit of an allocated transfer", async () => {
      const { owner, inventory, methods, command } = await prepare();
      const { transferReceiptId } = await owner.executeLinePutaway(command);
      await expect(methods.undoTransfer(transferReceiptId, userId)).rejects.toThrow(/Directed putaway/);
      const db = drizzle(pool(), { schema });
      await expect(db.transaction(tx => creditTransferToReplenishment(tx, transferReceiptId, userId, harness.now)))
        .rejects.toThrow(/Task credit requires/);
      // Even a worker from before this release must not reuse a directed transfer.
      await expect(pool().query(`INSERT INTO inventory.replen_transfer_credits
        (transfer_id, task_id, base_quantity, variant_quantity, actor, occurred_at)
        VALUES ($1, 1, 10, 2, $2, $3)`, [transferReceiptId, userId, harness.now]))
        .rejects.toThrow(/cannot also earn manual replenishment credit/);
      const manual = await inventory.transfer({ productVariantId: 101, fromLocationId: 108, toLocationId: 107,
        qty: 1, userId, commandKey: "putaway:test:later-transfer" });
      const history = await methods.getTransferHistory();
      expect(history.find(row => row.id === transferReceiptId)?.canUndo).toBe(false);
      expect(history.find(row => row.id === manual.transferReceiptId)?.canUndo).toBe(true);
      await expect(pool().query("UPDATE procurement.putaway_movement_allocations SET variant_quantity = 3")).rejects.toThrow(/immutable/);
      await expect(pool().query("DELETE FROM public.audit_events WHERE action = 'procurement.receiving.putaway_moved'"))
        .rejects.toThrow(/immutable/);
    });


    it("recovers one durable notification without manual task credit after a publication outage", async () => {
      const { owner, command, publish, deliverManual, notifications } = await prepare();
      publish.mockRejectedValueOnce(new Error("publication offline"));
      const first = await owner.executeLinePutaway(command);
      const pending = await pool().query("SELECT last_error,completed_at FROM inventory.transfer_followups");
      expect(pending.rows).toEqual([{ last_error: "publication offline", completed_at: null }]);
      expect(await owner.executeLinePutaway(command)).toEqual(first);
      expect(publish).toHaveBeenCalledTimes(1);
      // Another worker owns the current lease. A crash leaves the request
      // recoverable when the lease expires, without holding an open SQL tx.
      await pool().query("UPDATE inventory.transfer_followups SET putaway_claimed_until = $1",
        [new Date(harness.now.getTime() + 1)]);
      await notifications.recoverPending();
      expect(publish).toHaveBeenCalledTimes(1);
      await pool().query("UPDATE inventory.transfer_followups SET putaway_claimed_until = $1", [harness.now]);
      await Promise.all([notifications.recoverPending(), notifications.recoverPending()]);
      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish).toHaveBeenLastCalledWith(101, "putaway");
      expect(deliverManual).not.toHaveBeenCalled();
      expect((await pool().query("SELECT last_error,completed_at,putaway_claimed_until FROM inventory.transfer_followups")).rows)
        .toEqual([{ last_error: null, completed_at: harness.now, putaway_claimed_until: null }]);
      expect(await evidence()).toEqual(partial);
    });

    it("recovers a committed move after HTTP response loss and rejects conflicting or unversioned payloads", async () => {
      const { owner, command } = await prepare();
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.session = { user: { id: userId, role: "admin" } } as Request["session"];
        next();
      });
      app.locals.services = { putaway: owner } as typeof app.locals.services;
      const { registerReceivingRoutes } = await import("../../interfaces/http/receiving.routes");
      registerReceivingRoutes(app);
      const server = createServer(app);
      await new Promise<void>((ready, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => { server.off("error", reject); ready(); });
      });
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/receiving`;
      const { fromLocationId, toLocationId, qty, method, taskVersion, commandKey } = command;
      const body = { fromLocationId, toLocationId, qty, method, taskVersion };
      const post = (data: unknown, key?: string, lineId = "51") => fetch(`${base}/v1/lines/${lineId}/putaway`, {
        method: "POST", headers: { "Content-Type": "application/json", ...(key && { "Idempotency-Key": key }) },
        body: JSON.stringify(data),
      });
      try {
        expect((await fetch(`${base}/putaway-queue?warehouseId=1x`)).status).toBe(400);
        const queue = await fetch(`${base}/putaway-queue?warehouseId=1`);
        expect(queue.status).toBe(200);
        expect(await queue.json()).toMatchObject([{ receivingLineId: 51, taskVersion, remainingQty: 4 }]);
        const retired = await fetch(`${base}/lines/51/putaway`, {
          method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": commandKey },
          body: JSON.stringify(body),
        });
        expect(retired.status).toBe(410);
        expect(await retired.json()).toMatchObject({ code: "PUTAWAY_CLIENT_OUTDATED" });
        expect(await evidence()).toEqual(untouched);
        expect((await post(body)).status).toBe(400);
        expect((await post(body, commandKey, "51x")).status).toBe(400);
        expect((await post({ ...body, qty: "2" }, commandKey)).status).toBe(400);
        expect((await post({ ...body, taskVersion: undefined }, commandKey)).status).toBe(400);
        expect((await post({ ...body, reconcileAlreadyMoved: true }, commandKey)).status).toBe(400);
        expect((await post({ ...body, commandKey: "putaway:test:other" }, commandKey)).status).toBe(400);
        expect(await evidence()).toEqual(untouched);
        const lost = await post(body, commandKey);
        expect(lost.status).toBe(200);
        await lost.body?.cancel();
        expect(await evidence()).toEqual(partial);
        const recovered = await post(body, commandKey);
        expect(recovered.status).toBe(200);
        expect(await recovered.json()).toMatchObject({ commandKey, taskVersion, movedQty: 2, remainingQty: 2 });
        const conflict = await post({ ...body, qty: 1 }, commandKey);
        expect(conflict.status).toBe(409);
        expect(await conflict.json()).toMatchObject({ code: "PUTAWAY_KEY_CONFLICT", commandKey, taskVersion });
        expect(await evidence()).toEqual(partial);
      } finally {
        await new Promise<void>((closed, reject) => server.close(error => error ? reject(error) : closed()));
      }
    });
  });
}
