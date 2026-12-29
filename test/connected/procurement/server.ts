/** Dedicated connected-acceptance entry point. Never imported by server/index. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { timingSafeEqual } from "node:crypto";
import express, { type ErrorRequestHandler } from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import { z } from "zod";

function checkedConfiguration() {
  if (process.env.NODE_ENV !== "test" || process.env.ECHELON_TEST_DATABASE_DISPOSABLE !== "true") {
    throw new Error("Connected acceptance requires NODE_ENV=test and an explicitly disposable database");
  }
  if (process.env.DATABASE_URL || process.env.EXTERNAL_DATABASE_URL) {
    throw new Error("Strip application database URLs before starting connected acceptance");
  }
  const connectionString = process.env.ECHELON_TEST_DATABASE_URL;
  if (!connectionString) throw new Error("A disposable loopback PostgreSQL URL is required");
  const url = new URL(connectionString);
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") throw new Error("Invalid connected database protocol");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Connected acceptance refuses a non-loopback database");
  if (url.search) throw new Error("Connected acceptance does not allow database URL query overrides");
  const controlToken = process.env.ECHELON_CONNECTED_CONTROL_TOKEN;
  if (!controlToken || controlToken.length < 32) throw new Error("A private parent-process control token of at least 32 characters is required");
  const inheritedProviderKeys = Object.keys(process.env).filter(key => /^(AWS_|SHOPIFY_|EBAY_|STRIPE_|SENDGRID_|MAILGUN_|SHIPSTATION_|WALMART_)/.test(key));
  if (inheritedProviderKeys.length) throw new Error("Strip provider configuration before starting connected acceptance");
  const publicPath = resolve(process.cwd(), "dist/public");
  if (!existsSync(resolve(publicPath, "index.html"))) throw new Error("Build the local frontend before connected acceptance");
  return { connectionString, controlToken, publicPath };
}

async function main(): Promise<void> {
  const configuration = checkedConfiguration();
  // Allocate with the low-level helper before importing any owner/fixture that
  // transitively imports server/db. No application pool sees the admin URL.
  const { createInventoryCutoverTestDatabase } = await import("../../../server/modules/inventory/__tests__/fixtures/inventory-cutover-database");
  const allocatedDatabase = await createInventoryCutoverTestDatabase(configuration.connectionString, true, "");
  const dedicatedUrl = new URL(allocatedDatabase.connectionString);
  if (!/^\/inventory_cutover_[a-f0-9]{32}$/.test(dedicatedUrl.pathname)) {
    await allocatedDatabase.close();
    throw new Error("Unexpected connected fixture database identity");
  }
  console.log(JSON.stringify({ event: "procurement_connected_database", databaseName: dedicatedUrl.pathname.slice(1) }));
  process.env.DATABASE_URL = allocatedDatabase.connectionString;
  process.env.DISABLE_SCHEDULERS = "true";
  let applicationPool: { end(): Promise<void> } | undefined;
  async function endApplicationPool(): Promise<void> {
    const closing = applicationPool;
    applicationPool = undefined;
    await closing?.end();
  }
  // Existing fixture setup cleans up on failure. Close the application pool
  // first in that path as well, so DROP DATABASE cannot leak a fixture database.
  const ownedDatabase = { ...allocatedDatabase, async close() {
    await endApplicationPool();
    await allocatedDatabase.close();
  } };
  let store: InstanceType<ReturnType<typeof connectPgSimple>> | undefined;
  const app = express();
  const server = createServer(app);
  let stopping = false;
  async function stop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    console.log(JSON.stringify({ event: "procurement_connected_stopping", stage: "http" }));
    if (server.listening) {
      await new Promise<void>((done, reject) => {
        server.close(error => error ? reject(error) : done());
        server.closeIdleConnections();
      });
    }
    console.log(JSON.stringify({ event: "procurement_connected_stopping", stage: "database" }));
    store?.close();
    await ownedDatabase.close();
    console.log(JSON.stringify({ event: "procurement_connected_stopped" }));
  }
  try {
    const { db, pool } = await import("../../../server/db");
    applicationPool = pool;
    const fixture = await import("./server-fixture");
    const context = await fixture.createConnectedReceivingDatabase(ownedDatabase);
    const identity = await pool.query("SELECT current_database() AS name");
    if (identity.rows[0]?.name !== dedicatedUrl.pathname.slice(1)) throw new Error("Application connection escaped its owned fixture database");
    const { ReceivingService } = await import("../../../server/modules/procurement/application/receiving.service");
    const { createPurchasingService } = await import("../../../server/modules/procurement/application/purchasing.service");
    const { createShipmentTrackingService } = await import("../../../server/modules/procurement/application/shipment-tracking.service");
    const navigation = await import("./navigation-fixture");
    const workflow = await import("./workflow-fixture");
    const { procurementStorage } = await import("../../../server/modules/procurement");
    const { catalogStorage } = await import("../../../server/modules/catalog");
    const { warehouseStorage } = await import("../../../server/modules/warehouse");
    const { InventoryUseCases } = await import("../../../server/modules/inventory/application/inventory.use-cases");
    const { createInventoryMethods } = await import("../../../server/modules/inventory/infrastructure/inventory.repository");
    const { InventoryLotService } = await import("../../../server/modules/inventory/application/lots.service");
    const { ManualInventoryTransferService } = await import("../../../server/modules/inventory/transfer-stock.api");
    const { PutawayService } = await import("../../../server/modules/procurement/application/putaway.service");
    const { ReceiptReversalService } = await import("../../../server/modules/procurement/application/receipt-reversal.service");
    const { ReceiveValidationService } = await import("../../../server/modules/procurement/application/receive-validation.service");
    const { reconcileApprovedInvoiceVarianceForPurchaseOrderLineInTransaction } = await import("../../../server/modules/procurement/application/ap-ledger.service");
    const storage = { ...procurementStorage, ...catalogStorage, ...warehouseStorage };
    const inventory = new InventoryUseCases(db as unknown as ConstructorParameters<typeof InventoryUseCases>[0],
      createInventoryMethods(db), new InventoryLotService(db));
    const purchasing = createPurchasingService(db, storage as unknown as Parameters<typeof createPurchasingService>[1],
      { now: () => new Date(fixture.CONNECTED_TIME) });
    const receiveValidation = new ReceiveValidationService(db);
    const channelRequests: number[] = [];
    // Provider dispatch is an explicit inert external boundary. All receiving,
    // quantity, cost-origin, permission and command owners below remain real.
    const receiving = new ReceivingService(db, inventory, {
      queueSyncAfterInventoryChange: async variantId => { channelRequests.push(variantId); },
    }, storage as unknown as ConstructorParameters<typeof ReceivingService>[3], purchasing,
    null, null, { reconcilePurchaseOrderLine: (lineId, tx, actorId) =>
      reconcileApprovedInvoiceVarianceForPurchaseOrderLineInTransaction(lineId, tx, actorId) },
    receiveValidation, null, () => new Date(fixture.CONNECTED_TIME));
    const shipmentTracking = createShipmentTrackingService(db, storage as unknown as Parameters<typeof createShipmentTrackingService>[1],
      undefined, () => new Date(fixture.CONNECTED_TIME));
    const clock = () => new Date(fixture.CONNECTED_TIME);
    inventory.onInventoryChange(async variantId => { channelRequests.push(variantId); });
    const inventoryTransfers = new ManualInventoryTransferService(db, inventory, {
      // Directed putaway uses its own publication path. Manual replenishment
      // effects are outside this connected fixture and must never be invoked.
      deliver: async () => { throw new Error("Unexpected manual transfer follow-up during directed putaway"); },
    }, clock);
    const putaway = new PutawayService(db, inventory, inventoryTransfers, clock);
    const services = { receiving, purchasing, shipmentTracking, receiveValidation, putaway, inventoryTransfers, receiptReversal: new ReceiptReversalService(db, inventory) };
    app.locals.services = services as typeof app.locals.services;
    app.use(express.json());
    const PgSession = connectPgSimple(session);
    store = new PgSession({ pool, schemaName: "identity", tableName: "session", createTableIfMissing: true, pruneSessionInterval: false });
    // Force the real store's table initialization before readiness/readback.
    await new Promise<void>((done, reject) => store!.get("connected-fixture-initialization", error => error ? reject(error) : done()));
    app.use(session({ store, secret: configuration.controlToken, resave: false, saveUninitialized: false,
      cookie: { secure: false, httpOnly: true, sameSite: "lax", maxAge: 7 * 24 * 60 * 60 * 1000 } }));
    app.use("/__test", (req, res, next) => {
      const supplied = Buffer.from(req.header("X-Connected-Test-Token") ?? "");
      const expected = Buffer.from(configuration.controlToken);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.status(403).json({ error: "Invalid connected-test control token" });
      next();
    });
    app.get("/__test/state", async (_req, res, next) => {
      try { res.json({ ...await fixture.readConnectedReceivingState(context.pool), channelRequests }); }
      catch (error) { next(error); }
    });
    app.get("/__test/pending-putaway", async (_req, res, next) => {
      try { res.json(await putaway.listPendingPutawayQueue(1)); }
      catch (error) { next(error); }
    });
    app.post("/__test/catalog-variant-failure", async (req, res, next) => {
      const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Specify a boolean enabled" });
      try {
        // A real PostgreSQL failure at the second catalog write proves rollback.
        // This fixture-only fault is restricted to one synthetic SKU.
        await context.pool.query(`CREATE OR REPLACE FUNCTION catalog.connected_reject_variant() RETURNS trigger AS $$
          BEGIN
            IF NEW.sku = 'ROLLBACK-C7' THEN
              RAISE EXCEPTION 'Synthetic connected variant insertion failure' USING ERRCODE = '23514';
            END IF;
            RETURN NEW;
          END;
        $$ LANGUAGE plpgsql;
        DROP TRIGGER IF EXISTS connected_reject_variant ON catalog.product_variants;`
          + (parsed.data.enabled ? `CREATE TRIGGER connected_reject_variant BEFORE INSERT ON catalog.product_variants
            FOR EACH ROW EXECUTE FUNCTION catalog.connected_reject_variant();` : ""));
        res.json({ enabled: parsed.data.enabled, sku: "ROLLBACK-C7" });
      } catch (error) { next(error); }
    });
    app.get("/__test/navigation-state", async (_req, res, next) => {
      try { res.json(await navigation.readConnectedNavigationState(context.pool)); }
      catch (error) { next(error); }
    });
    app.post("/__test/supplier-header-workflow", async (_req, res, next) => {
      try { await workflow.seedSupplierHeaderWorkflow(context.pool); res.json({ ready: true }); }
      catch (error) { next(error); }
    });
    app.post("/__test/unallocated-invoice-charges", async (req, res, next) => {
      const parsed = z.object({ scenario: z.enum(["packaging", "tax"]) }).strict().safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Unknown invoice charge scenario" });
      try {
        await workflow.seedUnallocatedInvoiceCharges(context.pool, parsed.data.scenario);
        res.json({ ready: true });
      } catch (error) { next(error); }
    });
    app.post("/__test/receipt-invoice-workflow", async (_req, res, next) => {
      try { await workflow.seedReceiptInvoiceWorkflow(context.pool); res.json({ ready: true }); }
      catch (error) { next(error); }
    });
    app.post("/__test/freight-invoice-workflow", async (_req, res, next) => {
      try { await workflow.seedFreightInvoiceWorkflow(context.pool); res.json({ ready: true }); }
      catch (error) { next(error); }
    });
    app.get("/__test/workflow-state", async (_req, res, next) => {
      try { res.json(await workflow.readConnectedWorkflowState(context.pool)); }
      catch (error) { next(error); }
    });
    app.post("/__test/seed-ap-transition-workflow", async (_req, res, next) => {
      try { await workflow.seedApTransitionWorkflow(context.pool); res.json({ ready: true }); }
      catch (error) { next(error); }
    });
    app.post("/__test/jin-ou-order", async (req, res, next) => {
      if (!z.object({}).strict().optional().safeParse(req.body).success) {
        return res.status(400).json({ error: "JIN OU order setup takes no parameters" });
      }
      try {
        const { seedJinOuOrder } = await import("../../../server/modules/procurement/__tests__/integration/jin-ou-order-fixture");
        res.json(await seedJinOuOrder(context.pool));
      } catch (error) { next(error); }
    });
    app.post("/__test/seed-invoice-line-comparison", async (req, res, next) => {
      const parsed = z.object({ scenario: z.enum(["original", "stale_product_rate"]).optional() }).strict().safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Unknown invoice comparison scenario" });
      try {
        const { seedInvoiceLineComparison } = await import("../../../server/modules/procurement/__tests__/integration/invoice-line-comparison-fixture");
        res.json(await seedInvoiceLineComparison(context.pool, parsed.data.scenario));
      } catch (error) { next(error); }
    });
    app.post("/__test/expire-sessions", async (_req, res, next) => {
      try { await pool.query("DELETE FROM identity.session"); res.json({ expired: true }); }
      catch (error) { next(error); }
    });
    app.post("/__test/receiving-grant", async (req, res, next) => {
      const parsed = z.object({ actorId: z.string(), allowed: z.boolean() }).strict().safeParse(req.body);
      const actor = parsed.success ? fixture.CONNECTED_ACTORS.find(candidate => candidate.id === parsed.data.actorId) : undefined;
      if (!parsed.success || !actor || actor.id === "connected-admin") {
        return res.status(400).json({ error: "Specify a seeded non-admin actor and boolean allowed" });
      }
      try {
        // Every seeded actor owns a separate role; this test-only grant change
        // cannot accidentally change another actor's authority or permissions.
        if (parsed.data.allowed) {
          await pool.query(`INSERT INTO identity.auth_role_permissions(role_id,permission_id)
            SELECT $1,1 WHERE NOT EXISTS(SELECT 1 FROM identity.auth_role_permissions WHERE role_id=$1 AND permission_id=1)`, [actor.roleId]);
        } else {
          await pool.query("DELETE FROM identity.auth_role_permissions WHERE role_id=$1 AND permission_id=1", [actor.roleId]);
        }
        res.json({ actorId: actor.id, permission: "inventory:adjust", allowed: parsed.data.allowed });
      } catch (error) { next(error); }
    });
    app.post("/__test/financial-grant", async (req, res, next) => {
      const parsed = z.object({ allowed: z.boolean() }).strict().safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Specify the seeded financial operator's approval grant" });
      try {
        if (parsed.data.allowed) await pool.query(`INSERT INTO identity.auth_role_permissions(role_id,permission_id)
          SELECT 9,10 WHERE NOT EXISTS(SELECT 1 FROM identity.auth_role_permissions WHERE role_id=9 AND permission_id=10)`);
        else await pool.query("DELETE FROM identity.auth_role_permissions WHERE role_id=9 AND permission_id=10");
        res.json({ actorId: "connected-financial", permission: "purchasing:approve", allowed: parsed.data.allowed });
      } catch (error) { next(error); }
    });
    app.post("/__test/shutdown", (_req, res) => {
      res.json({ stopping: true });
      res.once("finish", () => { void stop().then(() => process.exit(0), error => { console.error(error); process.exit(1); }); });
    });
    if (process.env.ECHELON_CONNECTED_PROFILE === "warehouse") {
      const { createServices } = await import("../../../server/services/index");
      const pickerServices = createServices(db, pool);
      const pickerHarness = await import("./warehouse-picker-fixture");
      const { registerPickingRoutes } = await import("../../../server/modules/orders/interfaces/http/picking.routes");
      Object.assign(app.locals.services, { picking: pickerServices.picking, pickCorrections: pickerServices.pickCorrections,
        orderCombining: pickerServices.orderCombining });
      let shortPicker = false;
      app.post("/__test/seed-picker", async (req, res, next) => {
        try { shortPicker = req.body?.short === true; await pickerHarness.seedConnectedPicker(context.pool, shortPicker); res.json({ ready:true }); } catch (error) { next(error); }
      });
      app.get("/__test/picker-state", async (_req, res, next) => {
        try { res.json(await pickerHarness.readConnectedPicker(context.pool, shortPicker)); } catch (error) { next(error); }
      });

      type Race = import("./warehouse-picker-fixture").PickerClaimRace;
      let armedRace: Race | "abort-before-pick" | "pause-before-pick" | null = null;
      let replayGuard: { scenario: Race; previous: string; successor: string } | null = null;
      const attempts: Array<{ claim: string; key: string }> = [];
      let resumePausedPick: (() => void) | undefined;
      let pauseNextUnpick = false;
      const pauseAssignment = () => new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          resumePausedPick = undefined;
          reject(new Error("Synthetic assignment barrier timed out"));
        }, 15_000);
        resumePausedPick = () => { clearTimeout(timer); resumePausedPick = undefined; resolve(); };
      });
      app.post("/__test/arm-picker-assignment-unpick", (_req, res) => {
        pauseNextUnpick = true;
        res.json({ armed: true });
      });
      app.get("/__test/picker-assignment-pause", (_req, res) => res.json({ paused: !!resumePausedPick }));
      app.post("/__test/resume-picker-assignment", (_req, res) => {
        resumePausedPick?.();
        res.json({ resumed: true });
      });
      const claimService = pickerServices.inventoryAvailabilityClaims;
      let pauseNextRefresh = false;
      app.post("/__test/arm-picker-short-refresh", (_req, res) => {
        pauseNextRefresh = true;
        res.json({ armed: true });
      });
      const replace = claimService.replaceOrderClaim.bind(claimService);
      claimService.replaceOrderClaim = async rawInput => {
        const command = rawInput as { orderId: number; refreshSupply?: boolean };
        if (command.orderId === 2 && command.refreshSupply && pauseNextRefresh) {
          pauseNextRefresh = false;
          await pauseAssignment();
        }
        return replace(rawInput);
      };
      const unpick = claimService.unpickClaimLine.bind(claimService);
      claimService.unpickClaimLine = async (rawInput: unknown) => {
        const command = rawInput as { orderItemId: number; claimId: string; idempotencyKey: string };
        if (command.orderItemId === 11 && pauseNextUnpick) {
          pauseNextUnpick = false;
          const frozen = (await context.pool.query(
            "SELECT canonical_request, physical_receipt FROM wms.picking_commands WHERE command_key=$1",
            [command.idempotencyKey],
          )).rows[0];
          if (frozen?.canonical_request?.claimId !== command.claimId || frozen.physical_receipt) {
            throw new Error("The unpick must be frozen before the synthetic handoff");
          }
          await pauseAssignment();
        }
        return unpick(rawInput);
      };
      const pick = claimService.pickClaimLine.bind(claimService);
      claimService.pickClaimLine = async (rawInput: unknown) => {
        const command = rawInput as { orderItemId: number; claimId: string; idempotencyKey: string };
        if (command.orderItemId !== 11) return pick(rawInput);
        if (armedRace) {
          const scenario = armedRace;
          armedRace = null;
          const frozen = await pickerHarness.readConnectedPickerCommand(context.pool);
          if (frozen?.canonical_request?.claimId !== command.claimId || frozen.physical_receipt) {
            throw new Error("The test race must begin after intent freeze and before physical commit");
          }
          if (scenario === "pause-before-pick") {
            await pauseAssignment();
            return pick(rawInput);
          }
          if (scenario === "abort-before-pick") throw new Error("Synthetic interruption before physical pick");
          const successor = await pickerHarness.replaceConnectedPickerClaim(context.pool, command.claimId, scenario);
          replayGuard = { scenario, previous: command.claimId, successor };
        } else if (replayGuard?.scenario === "changed-after-rebind" && replayGuard.successor === command.claimId) {
          // Simulate an order edit after the API's checks but before the locked
          // WMS progress write, with target quantity still below the new total.
          await context.pool.query("UPDATE wms.order_items SET quantity=quantity+1 WHERE id=11");
        }
        if (replayGuard) attempts.push({ claim: command.claimId, key: command.idempotencyKey });
        return pick(rawInput);
      };
      app.post("/__test/arm-picker-claim-race", (req, res) => {
        const parsed = z.object({ scenario: z.enum(["same-work", "changed-demand", "changed-after-rebind", "released-then-reclaimed", "abort-before-pick", "pause-before-pick"]) }).strict().safeParse(req.body);
        if (!parsed.success || armedRace || replayGuard) return res.status(400).json({ error: "Expected one synthetic scenario" });
        armedRace = parsed.data.scenario;
        res.json({ armed: true });
      });
      app.get("/__test/picker-claim-race", async (_req, res, next) => {
        try {
          const commands = (await context.pool.query("SELECT command_key, physical_receipt IS NOT NULL AS committed, last_error FROM wms.picking_commands WHERE order_item_id=11 ORDER BY created_at")).rows;
          res.json({ replacement: replayGuard, attempts, commands, command: await pickerHarness.readConnectedPickerCommand(context.pool) });
        }
        catch (error) { next(error); }
      });
      registerPickingRoutes(app);
    }
    const { registerAuthRoutes } = await import("../../../server/modules/identity/routes.api");
    const { registerPurchasingRoutes } = await import("../../../server/modules/procurement/interfaces/http/procurement.routes");
    const { registerWarehouseRoutes } = await import("../../../server/modules/warehouse/warehouse-settings-routes.api");
    const { registerSettingsRoutes } = await import("../../../server/modules/warehouse/warehouse-settings-routes.api");
    const { registerProductRoutes } = await import("../../../server/modules/catalog/interfaces/http/catalog.routes");
    const { registerInventoryRoutes } = await import("../../../server/modules/inventory/interfaces/http/inventory.routes");
    const { registerNotificationRoutes } = await import("../../../server/modules/notifications/routes.api");
    registerAuthRoutes(app);
    registerPurchasingRoutes(app);
    registerWarehouseRoutes(app);
    registerSettingsRoutes(app);
    await registerProductRoutes(app);
    registerInventoryRoutes(app);
    registerNotificationRoutes(app);
    app.use("/api", (req, res) => { res.status(404).json({ error: "API is outside this connected fixture", path: req.path }); });
    app.use(express.static(configuration.publicPath));
    app.get("*", (_req, res) => res.sendFile(resolve(configuration.publicPath, "index.html")));
    const onError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
      console.error("Connected fixture request failed", error);
      res.status(500).json({ error: "Connected fixture request failed" });
    };
    app.use(onError);
    await new Promise<void>((done, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); done(); });
    });
    const address = server.address() as AddressInfo;
    console.log(JSON.stringify({ event: "procurement_connected_ready", url: `http://127.0.0.1:${address.port}`,
      receivingOrderId: 50, databaseName: dedicatedUrl.pathname.slice(1),
      navigation: navigation.CONNECTED_NAVIGATION,
      credentials: { username: "connected-receiver", password: fixture.CONNECTED_PASSWORD },
      actors: fixture.CONNECTED_ACTORS.map(actor => ({ ...actor, password: fixture.CONNECTED_PASSWORD })) }));
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
      void stop().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
    });
  } catch (error) {
    await stop();
    throw error;
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
