import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import type { Server } from "node:http";
import express, { type RequestHandler } from "express";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it, vi } from "vitest";
import * as schema from "@shared/schema";
import { pickingCommandSchema } from "@shared/types/picking-command";
import { createInventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import { operationOwnerTableFixture } from "../fixtures/operation-owner-database";
import { PickingUseCases } from "../../application/picking.use-cases";
import { registerPickingRoutes } from "../../interfaces/http/picking.routes";

vi.mock("../../../../db", () => ({ db: {}, pool: {} }));
vi.mock("../../../../routes/middleware", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../routes/middleware")>();
  // Synthetic authenticated scanner context. The listener is ephemeral and loopback-only.
  const allowFixture: RequestHandler = (req, _res, next) => {
    Object.assign(req, { session: { user: { id: "test:pilot-picker" } }, sessionID: "synthetic-pilot" });
    next();
  };
  return { ...actual, requireAuth: allowFixture, requirePermission: () => allowFixture, requireAnyPermission: () => allowFixture };
});
vi.mock("../../../notifications/in-app-notifications.api", () => ({
  notify: vi.fn(async () => undefined),
}));

function summary(durations: number[]) {
  const sorted = durations.toSorted((a, b) => a - b);
  const percentile = (p: number) => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(2);
  return { samples: sorted.length, p50Ms: percentile(.5), p95Ms: percentile(.95), maxMs: percentile(1) };
}

const enabled = process.env.ECHELON_WAREHOUSE_PILOT_BENCHMARK === "true";

it.skipIf(!enabled)("baselines scanner short-pick and lost-reply replay on disposable PostgreSQL", async () => {
  const url = process.env.ECHELON_TEST_DATABASE_URL;
  if (!url || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)
      || process.env.ECHELON_TEST_DATABASE_DISPOSABLE !== "true") {
    throw new Error("Pilot benchmark needs an explicitly disposable loopback PostgreSQL server");
  }
  const ddl = `CREATE SCHEMA wms; CREATE SCHEMA inventory; CREATE SCHEMA catalog; CREATE SCHEMA warehouse;
    ${[
      schema.orders, schema.orderItems, schema.pickingLogs, schema.auditEvents,
      schema.replenTasks, schema.inventoryTransactions, schema.productVariants,
      schema.warehouseLocations, schema.inventoryLevels, schema.cycleCounts,
      schema.cycleCountItems, schema.allocationExceptions,
    ].map(t => operationOwnerTableFixture(t, [
      "operation_key", "operation_request_hash", "revision", "units_per_variant_snapshot", "execution_moved_base_units",
    ])).join("\n")}
    ${readFileSync("migrations/136_financial_command_results.sql", "utf8")}
    ${readFileSync("migrations/140_financial_command_operations.sql", "utf8")}
    ${readFileSync("migrations/0719_warehouse_operation_owners.sql", "utf8")}`;
  const context = await createInventoryCutoverTestDatabase(url, true, ddl);
  let server: Server | undefined;
  try {
    const orm = drizzle(context.pool, { schema });
    const storage = {
      getOrderById: async (id: number) => (await orm.select().from(schema.orders).where(eq(schema.orders.id, id)))[0],
      getOrderItemById: async (id: number) => (await orm.select().from(schema.orderItems).where(eq(schema.orderItems.id, id)))[0],
      getOrderItems: async (id: number) => orm.select().from(schema.orderItems).where(eq(schema.orderItems.orderId, id)),
      getAllWarehouseSettings: async () => [],
      getUser: async () => undefined,
    };
    // No stock mutation peripherals: this is the WMS command/receipt/projection control workload.
    const picker = () => new PickingUseCases(orm, {} as never, {} as never, storage as never,
      undefined, undefined, false);
    const input = () => pickingCommandSchema.parse({
      commandId: randomUUID(), status: "short", pickedQuantity: 2,
      shortReason: "Synthetic count at scanner", pickMethod: "scan",
    });
    const app = express();
    app.use(express.json());
    let lostReplies = 0;
    app.use((req, res, next) => {
      if (req.path === "/api/picking/items/73" && req.get("x-pilot-discard-reply") === "true") {
        const json = res.json.bind(res);
        res.json = (body: unknown) => {
          if (res.statusCode === 200 && (body as { success?: boolean })?.success === true) {
            lostReplies++;
            res.destroy(); // Application returned success after its durable commit; the scanner sees no reply.
            return res;
          }
          return json(body);
        };
      }
      next();
    });
    // Fresh service per call makes the replay depend on persisted Postgres state.
    Object.defineProperty(app.locals, "services", { get: () => ({ picking: picker() }) });
    registerPickingRoutes(app);
    const listener = await new Promise<Server>((resolve, reject) => {
      const bound = app.listen(0, "127.0.0.1", () => resolve(bound));
      bound.once("error", reject);
    });
    server = listener;
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Missing local scanner endpoint");
    const submit = async (line: number, command: ReturnType<typeof input>, discardReply = false) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/picking/items/${line}`, {
        method: "PATCH", headers: {
          "content-type": "application/json", "x-device-type": "scanner",
          ...(discardReply ? { "x-pilot-discard-reply": "true" } : {}),
        },
        body: JSON.stringify(command),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(`Scanner fixture returned ${response.status}: ${JSON.stringify(result)}`);
      return result as { success: boolean; item: { pickedQuantity: number; status: string } };
    };

    const n = 32;
    await context.pool.query(`INSERT INTO wms.orders(id,order_number,customer_name,warehouse_status,warehouse_id)
      SELECT i,'SYNTH-'||i,'Synthetic','in_progress',1 FROM generate_series(1, 73) i;
      INSERT INTO wms.order_items(id,order_id,sku,name,quantity,picked_quantity,status,location,inventory_tracking)
      SELECT i,i,'NONSTOCK-'||i,'Synthetic',4,2,'in_progress','UNASSIGNED',false FROM generate_series(1, 73) i;`);

    // Exclude setup and initial connection warm-up. Each new command uses a separate order.
    for (let i = 1; i <= 8; i++) expect((await submit(i, input())).success).toBe(true);
    const measure = async (line: number, command: ReturnType<typeof input>) => {
      const start = performance.now();
      const result = await submit(line, command);
      const duration = performance.now() - start;
      expect(result.success).toBe(true);
      if (!result.success) throw new Error("Pilot command failed");
      expect(result.item).toMatchObject({ pickedQuantity: 2, status: "short" });
      return duration;
    };
    const serial: number[] = [], parallel: number[] = [];
    for (let i = 9; i < 9 + n; i++) serial.push(await measure(i, input()));
    for (let start = 41; start < 41 + n; start += 4) {
      parallel.push(...await Promise.all(Array.from({ length: 4 }, (_, i) => measure(start + i, input()))));
    }

    // Drop the HTTP reply after the command has committed, then replay the original command from fresh service instances.
    const replayKey = input();
    await expect(submit(73, replayKey, true)).rejects.toThrow("fetch failed");
    expect(lostReplies).toBe(1);
    const replay: number[] = [];
    for (let start = 0; start < n; start += 4) {
      replay.push(...await Promise.all(Array.from({ length: 4 }, () => measure(73, replayKey))));
    }

    const exactReceiptRead: number[] = [];
    for (let start = 0; start < n; start += 4) {
      exactReceiptRead.push(...await Promise.all(Array.from({ length: 4 }, async () => {
        const beforeCheck = performance.now();
        const check = await fetch(`http://127.0.0.1:${address.port}/api/picking/commands/reconcile`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "pick", itemId: 73, commandId: replayKey.commandId, checkOnly: true }),
        });
        const result = await check.json();
        const elapsed = performance.now() - beforeCheck;
        expect(check.status).toBe(200);
        expect(result).toMatchObject({ status: "committed", canRelease: false });
        return elapsed;
      })));
    }
    const result = await context.pool.query(`SELECT picked_quantity, status,
      (SELECT count(*)::int FROM wms.picking_commands WHERE order_item_id=73 AND physical_receipt IS NOT NULL) AS receipts,
      (SELECT count(*)::int FROM wms.picking_logs WHERE order_item_id=73 AND action_type='item_shorted') AS short_logs
      FROM wms.order_items WHERE id=73`);
    expect(result.rows).toEqual([{ picked_quantity: 2, status: "short", receipts: 1, short_logs: 1 }]);
    process.stdout.write("WAREHOUSE_PILOT_BENCHMARK " + JSON.stringify({
      boundary: "loopback scanner HTTP route + PickingUseCases + PostgreSQL (non-stock, fixture auth)",
      freshSerial: summary(serial), freshFourAtATime: summary(parallel), replayFourAtATime: summary(replay),
      exactReceiptReadFourAtATime: summary(exactReceiptRead),
    }) + "\n");
  } finally {
    server?.closeAllConnections();
    if (server) {
      const active = server;
      await new Promise<void>((resolve) => active.close(() => resolve()));
    }
    await context.close();
  }
}, 90_000);
