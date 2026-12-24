import { isDeepStrictEqual } from "node:util";
import { expect, it, vi } from "vitest";
import { createShipStationPushHandlers } from "../../../server/modules/oms/shipstation/shipstation-push-shipment";
import { pushShipmentThroughEngine } from "../../../server/modules/orders/application/shipment-push-payload";
import { createShipStationEngine } from "../../../server/modules/shipping/adapters/shipstation.adapter";
import { createShipStationApiRequester } from "../../../server/modules/shipping/shipstation-http-client.api";
import { SyncRecoveryService } from "../../../server/modules/sync/application/sync-recovery.service";
import { registerOmsRoutes } from "../../../server/routes/oms.routes";
import { trackedSink } from "./scripted-sink.mjs";
import "./shipping-labels.mjs";

// Keep WMS assembly, OMS push, routing, serialization and the HTTP requester.
// Substitute DB rows and mutations, the advisory lock and provider lookups.
const { db, readSnapshot, queued, resolved, rollup, completed } = vi.hoisted(() => ({
  db: { execute: vi.fn(), transaction: vi.fn() }, readSnapshot: { execute: vi.fn() },
  queued: vi.fn(), resolved: vi.fn(), rollup: vi.fn(), completed: vi.fn(),
}));
vi.mock("../../../server/db", () => ({ db }));
vi.mock("../../../server/modules/wms/outbound-shipment-mutations.api", () => ({
  markOutboundShipmentQueuedAfterShipStationPushInWms: queued,
}));
vi.mock("../../../server/modules/shipping/shipstation-provider-reconciliation.api", () =>
  import("../../../server/modules/shipping/domain/shipstation-provider-contents.domain"));
vi.mock("../../../server/modules/oms/application/shipstation-order-adoption", async importOriginal => ({
  ...await importOriginal(),
  resolveShipStationHandoffCommands: resolved,
}));
vi.mock("../../../server/modules/cartonization/pack-plan.api", () => ({ maybeGetPackInstruction: async () => null }));
vi.mock("../../../server/modules/orders/shipment-rollup-and-context.api", async () => ({
  ...await import("../../../server/modules/orders/application/shipment-push-payload"),
  recomputeOrderStatusFromShipments: rollup,
}));
vi.mock("../../../server/modules/order-edits/oms-coordination.api", () =>
  import("../../../server/modules/order-edits/domain/order-edit-error"));
vi.mock("../../../server/modules/oms/application/channel-merchandise-dispatch.service", () => ({}));
vi.mock("../../../server/modules/shipping/engine-and-reconcile.api", async () => ({
  ...await import("../../../server/modules/shipping/adapters/shipstation.adapter"),
  ...await import("../../../server/modules/shipping/adapters/shipstation/shipstation-push-serializer"),
}));

// Do not load unrelated route services, production auth or Shopify workers.
vi.mock("../../../server/routes/middleware", () => ({ requireAuth: vi.fn(), requirePermission: () => vi.fn() }));
vi.mock("../../../server/modules/identity", () => ({}));
vi.mock("../../../server/modules/oms/shipstation-execution.api", () => ({}));
vi.mock("../../../server/modules/oms/operations-observability.api", () => ({}));
vi.mock("../../../server/modules/oms/webhook-retry.api", () => ({}));
vi.mock("../../../server/modules/oms/channel-fulfillment-authority.api", () => ({}));
vi.mock("../../../server/modules/orders/reconciliation-and-repair.api", () => ({ runReconciliationNow: async () => ({ reconciled: 0 }) }));
vi.mock("../../../server/modules/sync/infrastructure/shopify-bridge-wrapper", () => ({
  backfillShopifyOrders: async () => ({ attempted: 0, bridged: 0, failed: 0 }),
}));
vi.mock("../../../server/infrastructure/scheduler-run-registry", () => ({
  runBootCatchUpIfBehind: async () => {}, recordRunCompleted: completed,
}));

const orderOrigin = "https://ssapi.shipstation.com";
const orderKey = "echelon-wms-shp-42";
const orderRequest = {
  url: orderOrigin + "/orders/createorder", method: "POST",
  headers: { authorization: "Basic " + Buffer.from("stage0:fixture").toString("base64") },
  async accept(request) {
    const body = await request.json();
    return body.orderStatus === "on_hold" && body.advancedOptions?.storeId === 700
      && body.advancedOptions.warehouseId === 600 && body.customerEmail === "buyer@stage0.invalid"
      && isDeepStrictEqual(body.shipTo, {
        name: "Synthetic", company: "", street1: "1 Example Road", street2: "", city: "Albany",
        state: "NY", postalCode: "12207", country: "US", phone: "",
      });
  },
  async reply(request) {
    const body = await request.json();
    expectNoHandoff();
    expect(body).toMatchObject({
      orderKey, orderNumber: "STAGE0-1", items: [{ sku: "STAGE0", quantity: 1, lineItemKey: "wms-item-3" }],
      advancedOptions: { customField2: "wms_order_id:1|shipment_id:42" },
    });
    expect(body).not.toHaveProperty("orderId");
    return Response.json({ orderId: 901 });
  },
};

function fixture(sink, {
  scheduled = false, origin = orderOrigin, blocked = false, storeId = 700, warehouseId = 600,
  onHold = 1, held = false, requiresReview = false, existingOrder = null,
  address = "1 Example Road", email = "buyer@stage0.invalid",
} = {}) {
  queued.mockReset().mockResolvedValue(true);
  resolved.mockReset();
  rollup.mockReset();
  completed.mockReset();
  db.transaction.mockReset().mockImplementation(async (work, config) => {
    if (config !== undefined) {
      // Current publication must read within one read-only transaction. The
      // actual assembler runs against distinct fixture reads, not a mocked payload.
      expect(config).toEqual({ isolationLevel: "repeatable read", accessMode: "read only" });
      return work(readSnapshot);
    }
    return work({});
  });
  db.execute.mockReset().mockRejectedValue(new Error("STAGE0_UNEXPECTED_WMS_QUERY"));
  readSnapshot.execute.mockReset().mockRejectedValue(new Error("STAGE0_UNEXPECTED_SNAPSHOT_QUERY"));
  if (scheduled) db.execute.mockResolvedValueOnce({ rows: [{ id: 42 }] });
  const installSource = executor => executor
    .mockResolvedValueOnce({ rows: [{
      shipment_id: 42, shipment_status: "planned", held, requires_review: requiresReview,
      wms_order_id: 1, order_number: "STAGE0-1", order_placed_at: "2026-10-01T00:00:00Z",
      channel_id: 7, warehouse_id: 6, oms_fulfillment_order_id: "stage0-order", on_hold: onHold,
      customer_name: "Synthetic", customer_email: email,
      shipping_name: "Synthetic", shipping_address: address, shipping_city: "Albany",
      shipping_state: "NY", shipping_postal_code: "12207", shipping_country: "US",
      amount_paid_cents: 100, total_cents: 100, currency: "USD",
    }] })
    .mockResolvedValueOnce({ rows: [{
      order_item_id: 2, shipment_item_id: 3, sku: "STAGE0", name: "Fixture", qty: 1, unit_price_cents: 100,
    }] })
    .mockResolvedValueOnce({ rows: [{ cnt: 1, order_shippable_qty: 1, non_shipping_total_cents: 0 }] });
  installSource(db.execute);
  installSource(readSnapshot.execute);
  db.execute.mockResolvedValueOnce({ rows: [] }) // No existing shipment link.
    .mockResolvedValueOnce({ rows: [{ shipping_config: { shipstation: { storeId } } }] })
    .mockResolvedValueOnce({ rows: [{ shipping_config: { shipstation: { warehouseId } } }] });
  const apiRequest = createShipStationApiRequester({
    buildUrl: path => origin + path, getAuthHeader: () => orderRequest.headers.authorization,
    fetch: sink.fetch, requestTimeoutMs: 5000,
  });
  const handlers = createShipStationPushHandlers({
    db, apiRequest, withShipmentPushLock: async (_id, work) => work(), getOrderByKey: async () => existingOrder,
  }, async () => ({ blocked, reason: blocked ? "oms_cancelled" : null }));
  return createShipStationEngine({ ...handlers, isConfigured: () => true });
}

function expectNoHandoff() {
  expect(db.transaction.mock.calls.filter(([,config]) => config === undefined)).toHaveLength(0);
  expect(queued).not.toHaveBeenCalled();
  expect(resolved).not.toHaveBeenCalled();
  expect(rollup).not.toHaveBeenCalled();
}

function expectOneHandoff() {
  expect(db.transaction.mock.calls.filter(([,config]) => config === undefined)).toHaveLength(1);
  expect(db.transaction.mock.calls.filter(([,config]) => config?.accessMode === "read only")).toHaveLength(1);
  expect(readSnapshot.execute).toHaveBeenCalledTimes(3);
  expect(queued).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({
    shipmentId: 42, shipstationOrderId: 901, orderKey,
  }));
  expect(resolved).toHaveBeenCalledExactlyOnceWith({}, 42, "provider handoff persisted");
  expect(rollup).toHaveBeenCalledExactlyOnceWith(db, 1);
}

const engineRef = { engine: "shipstation", engineOrderRef: "901", engineShipmentRef: orderKey };

it("queues a synthetic order on hold only after one captured order handoff", async () => {
  const sink = trackedSink("warehouse", orderRequest);
  await expect(pushShipmentThroughEngine(db, fixture(sink), 42)).resolves.toEqual({ engineRef, alreadyExisted: false });
  sink.verify("captured");
  expectOneHandoff();
});

it("refuses an unexpected dispatch origin without marking the shipment queued", async () => {
  const sink = trackedSink("warehouse", orderRequest);
  const engine = fixture(sink, { origin: orderOrigin + ".invalid" });
  await expect(pushShipmentThroughEngine(db, engine, 42)).rejects.toThrow("STAGE0_WRONG_TARGET");
  sink.verify("wrong_target");
  expectNoHandoff();
});

it.each([
  ["cancelled", { blocked: true }, { field: "oms.status" }],
  ["held", { held: true }, { guardCode: "SHIPMENT_HELD" }],
  ["review", { requiresReview: true }, { guardCode: "SHIPMENT_REQUIRES_REVIEW" }],
])("stops a shipment before handoff (%s)", async (reason, options, context) => {
  const sink = trackedSink("warehouse-" + reason);
  await expect(pushShipmentThroughEngine(db, fixture(sink, options), 42)).rejects.toMatchObject({ context });
  sink.verify();
  expectNoHandoff();
});

it("refuses replay when the order key matches but the provider metadata names another shipment", async () => {
  const sink = trackedSink("warehouse-replay");
  const engine = fixture(sink, { existingOrder: {
    orderId: 901, orderKey, orderNumber: "STAGE0-1", orderStatus: "on_hold",
    advancedOptions: { customField2: "wms_order_id:1|shipment_id:43" },
    items: [{ lineItemKey: "wms-item-3", quantity: 1 }],
  } });
  await expect(pushShipmentThroughEngine(db, engine, 42)).rejects.toMatchObject({
    context: { field: "provider_order_identity", value: "wms_metadata_mismatch" },
  });
  sink.verify();
  expectNoHandoff();
});

it("does not replay a rate-limited create or record a completed handoff", async () => {
  const sink = trackedSink("warehouse-retry", { ...orderRequest, reply: () => new Response(null, { status: 429 }) });
  await expect(pushShipmentThroughEngine(db, fixture(sink), 42)).rejects.toMatchObject({
    context: { code: "SS_RATE_LIMITED", attempt: 0, replaySafe: false },
  });
  sink.verify("captured");
  expectNoHandoff();
});

// Exercise the registered handler after authentication. No server or socket is opened.
async function staffPush(engine, accepted) {
  const app = { post: vi.fn(), get: vi.fn(), locals: { services: { shippingEngine: engine } } };
  registerOmsRoutes(app);
  const routes = app.post.mock.calls.filter(([path]) => path === "/api/oms/shipments/:id/push");
  expect(routes).toHaveLength(1);
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  await routes[0].at(-1)({ app, params: { id: "42" } }, response);
  if (accepted) {
    expect(response.status).not.toHaveBeenCalled();
    expect(response.json).toHaveBeenCalledExactlyOnceWith({ success: true, engineRef, shipstationOrderId: 901, orderKey });
  } else {
    expect(response.status).toHaveBeenCalledExactlyOnceWith(500);
    expect(response.json).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: "STAGE0_WRONG_TARGET" }));
  }
}

async function scheduledPush(engine, accepted) {
  const service = new SyncRecoveryService(db, {
    shippingEngine: engine, oms: {}, wmsSync: { backfillUnsynced: async () => 0 },
  });
  const run = vi.spyOn(service, "runAll");
  vi.useFakeTimers({ now: new Date("2026-10-01T00:00:00Z") });
  const bootDelayMs = 100;
  const intervalMinutes = 1;
  const handle = service.startScheduled(intervalMinutes, bootDelayMs);
  try {
    await vi.advanceTimersByTimeAsync(bootDelayMs + intervalMinutes * 60_000);
    expect(run).toHaveBeenCalledTimes(1);
    // Complete the single shipment's backfill delay before checking the scheduler stamp.
    await vi.advanceTimersByTimeAsync(1000);
    await expect(run.mock.results[0].value).resolves.toMatchObject({
      allOk: accepted,
      stages: expect.arrayContaining([expect.objectContaining({
        name: "wms_to_shipstation", ok: accepted,
        data: { checked: 1, pushed: accepted ? 1 : 0, failed: accepted ? 0 : 1 },
      })]),
    });
    if (accepted) expect(completed).toHaveBeenCalledExactlyOnceWith(db, "sync_recovery");
    else expect(completed).not.toHaveBeenCalled();
  } finally {
    handle.stop();
    run.mockRestore();
    vi.useRealTimers();
  }
}

for (const [source, push] of [["staff", staffPush], ["scheduled", scheduledPush]]) {
  it.each([
    ["accepts only the fixture order on hold", {}, true],
    ["blocks a different warehouse", { warehouseId: 601 }, false],
    ["blocks a missing warehouse mapping that falls back to defaults", { warehouseId: null }, false],
    ["blocks a different store", { storeId: 701 }, false],
    ["blocks a different delivery address", { address: "2 Example Road" }, false],
    ["blocks a different buyer email", { email: "other@stage0.invalid" }, false],
    ["blocks an order awaiting shipment", { onHold: 0 }, false],
  ])(source + " handoff sink %s", async (_case, options, accepted) => {
    const sink = trackedSink(source + "-warehouse", orderRequest);
    await push(fixture(sink, { ...options, scheduled: source === "scheduled" }), accepted);
    sink.verify(accepted ? "captured" : "wrong_target");
    if (accepted) expectOneHandoff();
    else expectNoHandoff();
  });
}
