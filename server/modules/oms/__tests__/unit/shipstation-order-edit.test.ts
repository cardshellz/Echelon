import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { createShipStationService } from "../../application/shipstation.service";

const OPERATION = "00000000-0000-4000-8000-000000000001";
const dialect = new PgDialect();
const originalFetch = globalThis.fetch;
function setup() {
  let live: Record<string, unknown> = {
    orderId: 55,
    orderKey: "echelon-wms-shp-9",
    orderNumber: "#100",
    orderStatus: "awaiting_shipment",
    carrierCode: "ups",
    serviceCode: "ups_ground",
    advancedOptions: { storeId: 4 },
    items: [
      {
        lineItemKey: "wms-item-31",
        sku: "SKU",
        quantity: 1,
        imageUrl: "https://example.test/item.png",
        weight: { value: 1, units: "pounds" },
      },
    ],
  };
  let baseline: { provider_order_id: string; was_held: boolean } | undefined;
  let timeoutAfterHold = false;
  let submitted = false;
  let wrongSkuAfterWrite = false;
  let wrongKeyAfterWrite = false;
  const projections: { paid: string; tax: string; shipping: string | null }[] = [];
  const orderItems = [{ id: 41, order_id: 10, quantity: 2, sku: "SKU", name: "Product",
    unit_price_cents: "150", status: "pending", on_hold: false, requires_shipping: 1 }];
  const memberships = [{ id: 31, shipment_id: 9, order_item_id: 41, qty: 2,
    commercial_requested_qty: null as number | null, provider_membership_state: "authoritative" }];
  let incorrectReadback = false;
  let labels: unknown[] = [];
  let split = false;
  let splitStatus = "awaiting_shipment";
  const knownProviderIds = new Set([55]);
  const header = {
    id: 9,
    order_id: 10,
    provider_order_id: 55 as number | null,
    order_edit_operation_id: OPERATION,
    status: "queued",
    source: "echelon_sync", order_number: "#100",
    warehouse_status: "ready",
    on_hold: 0,
    held: false,
    requires_review: false,
    review_reason: null as string | null,
    shipstation_order_key: "echelon-wms-shp-9",
  };
  const calls: Array<{ path: string; body: Record<string, unknown> | null }> =
    [];
  const db: Record<string, unknown> = {};
  db.execute = vi.fn(async (statement: SQL) => {
    const query = dialect.sqlToQuery(statement);
    if (query.sql.includes("SELECT oo.id FROM oms.oms_orders"))
      return { rows: [{ id: 20 }] };
    if (query.sql.includes("SELECT id FROM oms.order_edit_operations"))
      return { rows: submitted ? [] : [{ id: OPERATION }] };
    if (query.sql.includes("SELECT COALESCE(os.shipstation_order_id"))
      return { rows: [...knownProviderIds].map(provider_order_id => ({ provider_order_id })) };
    if (query.sql.includes("SELECT wo.id FROM wms.orders"))
      return { rows: [{ id: 10 }] };
    if (query.sql.includes("SELECT os.id,os.order_id"))
      return { rows: [header] };
    if (query.sql.includes("INSERT INTO oms.order_edit_provider_holds")) {
      baseline ??= {
        provider_order_id: "55",
        was_held: live.orderStatus === "on_hold",
      };
      return { rows: [] };
    }
    if (query.sql.includes("SELECT provider_order_id,was_held"))
      return { rows: baseline ? [baseline] : [] };
    if (query.sql.includes("SELECT osi.id,osi.qty,osi.shipment_id")) return { rows: [] };
    if (query.sql.includes("AS linked_work")) return { rows: [{ linked_work: false }] };
    if (query.sql.includes("SELECT paid.snapshot")) return { rows: projections };
    if (query.sql.includes("SELECT os.id, os.order_id, os.status")) return { rows: [header] };
    if (query.sql.includes("SELECT oi.id,oi.order_id,oi.sku")) return { rows: orderItems };
    if (query.sql.includes("SELECT osi.id,osi.shipment_id,osi.order_item_id")) return { rows: memberships };
    if (query.sql.includes("SELECT wo.id,wo.order_edit_operation_id"))
      return {
        rows: [
          { id: 10, order_edit_operation_id: header.order_edit_operation_id },
        ],
      };
    throw new Error(`Unexpected test query: ${query.sql}`);
  });
  db.transaction = async (
    callback: (transaction: unknown) => Promise<unknown>,
  ) => callback(db);
  globalThis.fetch = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : null;
      calls.push({ path, body });
      let result: unknown;
      if (path === "/orders/55")
        result = {
          ...live,
          ...(incorrectReadback
            ? { items: [{ lineItemKey: "wms-item-31", quantity: 99 }] }
            : {}),
        };
      else if (path === "/shipments") result = { shipments: labels, pages: 1 };
      else if (path === "/orders")
        result = {
          orders: [
            { ...live, ...(incorrectReadback ? { items: [{lineItemKey:"wms-item-31",quantity:99}] } : {}) },
            ...(split
              ? [
                  {
                    orderId: 99,
                    orderNumber: "#100",
                    orderStatus: splitStatus,
                  },
                ]
              : []),
          ],
          pages: 1,
        };
      else if (path === "/orders/holduntil") {
        expect(baseline).toBeDefined();
        live = { ...live, orderStatus: "on_hold" };
        if (timeoutAfterHold) {
          timeoutAfterHold = false;
          throw new Error("simulated response lost after hold success");
        }
        result = { success: true };
      } else if (path === "/orders/createorder") {
        live = { ...body };
        if (wrongKeyAfterWrite) live.orderKey = "unexpected";
        if (wrongSkuAfterWrite) live.items = [{lineItemKey:"wms-item-31",quantity:2,sku:"OTHER"}];
        result = live;
      } else if (path === "/orders/restorefromhold") {
        live = { ...live, orderStatus: "awaiting_shipment" };
        result = { success: true };
      } else throw new Error(`Unexpected test request: ${path}`);
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  ) as typeof fetch;
  const service = createShipStationService(db, undefined, {
    sessionLock: async (_lock, callback) => callback(),
  });
  const run = (
    mode:
      | "hold"
      | "verify"
      | "verify_edit_retry"
      | "synchronize"
      | "release"
      | "verify_shipped"
      | "verify_cancelled"
      | "verify_retired"
      | "release_unsubmitted",
  ) =>
    service.synchronizeOrderEditShipment({
      shipmentId: 9,
      operationId: OPERATION,
      mode,
    });
  return {
    run,
    service,
    calls,
    header,
    orderItems,
    memberships,
    projections,
    corruptSkuAfterWrite: () => { wrongSkuAfterWrite = true; },
    corruptKeyAfterWrite: () => { wrongKeyAfterWrite = true; },
    submit: () => {
      submitted = true;
    },
    get live() {
      return live;
    },
    get baseline() {
      return baseline;
    },
    loseHoldResponse: () => {
      timeoutAfterHold = true;
    },
    wrongReadback: () => {
      incorrectReadback = true;
    },
    alreadyHeld: () => {
      live.orderStatus = "on_hold";
    },
    setLabels: (value: unknown[]) => {
      labels = value;
    },
    split: (status = "awaiting_shipment") => {
      split = true;
      splitStatus = status;
    },
    knowReplacement: () => { knownProviderIds.add(99); },
    ship: () => {
      live.orderStatus = "shipped";
      header.warehouse_status = "shipped";
    },
  };
}
beforeEach(() => {
  vi.stubEnv("SHIPSTATION_API_KEY", "test-key");
  vi.stubEnv("SHIPSTATION_API_SECRET", "test-secret");
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("ShipStation order-edit ownership and readback", () => {
  it("reads the exact flagged provider hold without permitting an ordinary verify, synchronize or release", async () => {
    const f = setup();
    await f.run("hold");
    const before = f.calls.length;
    await expect(f.run("verify_edit_retry")).rejects.toMatchObject({ code: "ORDER_EDIT_SHIPMENT_CHANGED" });
    f.header.requires_review = true;
    f.header.review_reason = "shipstation_push_retry_exhausted";
    await f.run("verify_edit_retry");
    expect(f.calls.slice(before).map(call => call.path)).toEqual(["/orders", "/shipments"]);
    for (const mode of ["verify", "synchronize", "release"] as const)
      await expect(f.run(mode)).rejects.toMatchObject({ code: "ORDER_EDIT_SHIPMENT_CHANGED" });
    f.header.review_reason = "address";
    await expect(f.run("verify_edit_retry")).rejects.toMatchObject({ code: "ORDER_EDIT_SHIPMENT_CHANGED" });
    expect(f.calls.slice(before).every(call => call.body === null)).toBe(true);
    expect(f.live.orderStatus).toBe("on_hold");
  });
  it.each(["orderKey", "localKey", "hold", "label", "split"])("blocks an edit retry when the %s evidence changes", async cause => {
    const f = setup();
    await f.run("hold");
    const before = f.calls.length;
    f.header.requires_review = true;
    f.header.review_reason = "shipstation_push_retry_exhausted";
    if (cause === "orderKey") f.live.orderKey = "other";
    if (cause === "localKey") f.header.shipstation_order_key = "other";
    if (cause === "hold") f.live.orderStatus = "awaiting_shipment";
    if (cause === "label") f.setLabels([{ orderId: 55, orderNumber: "#100", voided: false }]);
    if (cause === "split") f.split();
    await expect(f.run("verify_edit_retry")).rejects.toThrow();
    expect(f.calls.slice(before).every(call => call.body === null)).toBe(true);
  });
  it("verifies an unchanged pre-existing provider hold once without redundant per-ID lookups or writes", async () => {
    const f=setup();f.alreadyHeld();
    await f.run("hold");
    expect(f.calls.map(call=>call.path)).toEqual(["/orders","/shipments"]);
    expect(f.calls.every(call=>call.body===null)).toBe(true);
    expect(f.baseline?.was_held).toBe(true);
  });
  it("verifies a retired provider job after the owned warehouse header resumes without writing to ShipStation", async () => {
    const f = setup();
    await f.run("hold");
    f.header.status = "cancelled";
    f.live.orderStatus = "cancelled";
    const before = f.calls.length;
    await f.run("verify_retired");
    await f.run("verify_retired");
    expect(f.calls.slice(before).every(call => call.body === null)).toBe(true);
    expect(f.header.warehouse_status).toBe("ready");
    expect(f.live.orderStatus).toBe("cancelled");
    // Whole-order cancellation still requires the warehouse to be cancelled.
    await expect(f.run("verify_cancelled")).rejects.toThrow();
  });
  it.each(["active_remote", "unknown_sibling", "active_label", "missing_receipt", "active_local"])(
    "refuses retired-provider verification with %s", async failure => {
      const f = setup();
      if (failure !== "missing_receipt") await f.run("hold");
      f.header.status = failure === "active_local" ? "queued" : "cancelled";
      f.live.orderStatus = failure === "active_remote" ? "on_hold" : "cancelled";
      if (failure === "unknown_sibling") f.split();
      if (failure === "active_label") f.setLabels([{ orderId: 55, orderNumber: "#100", voided: false }]);
      const before = f.calls.length;
      await expect(f.run("verify_retired")).rejects.toThrow();
      expect(f.calls.slice(before).every(call => call.body === null)).toBe(true);
    },
  );
  it("allows the current edit's known replacement while still verifying the old provider job as cancelled", async () => {
    const f = setup(); await f.run("hold");
    f.header.status = "cancelled"; f.live.orderStatus = "cancelled";
    f.split("on_hold"); f.knowReplacement();
    const before = f.calls.length;
    await f.run("verify_retired");
    expect(f.calls.slice(before).every(call => call.body === null)).toBe(true);
    // Cancelling the entire order still refuses an active replacement.
    f.header.warehouse_status = "cancelled";
    await expect(f.run("verify_cancelled")).rejects.toThrow();
  });
  it("verifies a cancelled provider shipment without restoring a hold or sending any write", async () => {
    const f = setup(); await f.run("hold");
    f.header.warehouse_status = "cancelled"; f.header.status = "cancelled"; f.live.orderStatus = "cancelled";
    const before = f.calls.length;
    await f.run("verify_cancelled"); await f.run("verify_cancelled");
    expect(f.calls.slice(before).every(call => call.body === null)).toBe(true);
    expect(f.live.orderStatus).toBe("cancelled");
  });
  it("verifies a cancelled shipment without inventing a missing historical hold", async () => {
    const f = setup();
    f.header.warehouse_status = "cancelled"; f.header.status = "cancelled"; f.live.orderStatus = "cancelled";
    await f.run("verify_cancelled");
    expect(f.baseline).toBeUndefined();
    expect(f.calls.every(call => call.body === null)).toBe(true);
    expect(f.calls.map(call => call.path)).toEqual(["/orders", "/shipments"]);
  });
  it("does not treat a missing provider identity as proof of cancellation", async () => {
    const f = setup();
    f.header.warehouse_status = "cancelled"; f.header.status = "cancelled"; f.header.provider_order_id = null;
    await expect(f.run("verify_cancelled")).rejects.toMatchObject({code:"ORDER_EDIT_PROVIDER_IDENTITY_UNVERIFIED"});
    expect(f.calls).toEqual([]);
  });
  it.each(["active_sibling", "active_label", "uncancelled_provider"])("still blocks missing-hold cancellation verification for %s", async failure => {
    const f = setup();
    f.header.warehouse_status = "cancelled"; f.header.status = "cancelled"; f.live.orderStatus = "cancelled";
    if (failure === "active_sibling") f.split("awaiting_shipment");
    if (failure === "active_label") f.setLabels([{ orderId: 55, orderNumber: "#100", voided: false }]);
    if (failure === "uncancelled_provider") f.live.orderStatus = "on_hold";
    await expect(f.run("verify_cancelled")).rejects.toThrow();
    expect(f.baseline).toBeUndefined();
    expect(f.calls.every(call => call.body === null)).toBe(true);
  });
  it.each(["active_sibling", "active_label", "uncancelled_provider"])("keeps cancellation ownership for %s", async failure => {
    const f = setup(); await f.run("hold"); f.header.warehouse_status = "cancelled"; f.header.status = "cancelled"; f.live.orderStatus = "cancelled";
    if (failure === "active_sibling") f.split("awaiting_shipment");
    if (failure === "active_label") f.setLabels([{ shipmentId: 12, orderId: 55, voided: false }]);
    if (failure === "uncancelled_provider") f.live.orderStatus = "on_hold";
    const before = f.calls.length;
    await expect(f.run("verify_cancelled")).rejects.toThrow();
    expect(f.calls.slice(before).every(call => call.body === null)).toBe(true);
  });
  it("releases a timed-out pre-submit hold without changing quantities, linking splits, or placing another hold", async () => {
    const f = setup();
    f.loseHoldResponse();
    await expect(f.run("hold")).rejects.toThrow();
    expect(f.live.orderStatus).toBe("on_hold");
    f.split();
    f.wrongReadback();
    const prior = f.calls.length;
    await f.run("release_unsubmitted");
    expect(f.live.orderStatus).toBe("awaiting_shipment");
    expect(
      f.calls
        .slice(prior)
        .filter((call) => call.body !== null)
        .map((call) => call.path),
    ).toEqual(["/orders/restorefromhold"]);
    await f.run("release_unsubmitted");
    expect(
      f.calls.filter((call) => call.path === "/orders/restorefromhold"),
    ).toHaveLength(1);
  });
  it.each(["provider", "order", "shipment", "review"])(
    "preserves an unrelated %s hold when submission never happens",
    async (kind) => {
      const f = setup();
      if (kind === "provider") f.alreadyHeld();
      await f.run("hold");
      if (kind === "order") f.header.on_hold = 1;
      if (kind === "shipment") f.header.held = true;
      if (kind === "review") f.header.requires_review = true;
      await f.run("release_unsubmitted");
      expect(f.live.orderStatus).toBe("on_hold");
      expect(
        f.calls.some((call) => call.path === "/orders/restorefromhold"),
      ).toBe(false);
    },
  );
  it("cleans up an unsubmitted shipped order with no provider write", async () => {
    const f = setup();
    await f.run("hold");
    f.ship();
    f.header.status = "shipped";
    const prior = f.calls.length;
    await f.run("release_unsubmitted");
    expect(f.calls.slice(prior).every((call) => call.body === null)).toBe(true);
  });
  it("rejects unsubmitted cleanup once a Shopify command may have been sent", async () => {
    const f = setup();
    await f.run("hold");
    f.submit();
    const prior = f.calls.length;
    await expect(f.run("release_unsubmitted")).rejects.toMatchObject({
      code: "ORDER_EDIT_ALREADY_SUBMITTED",
    });
    expect(f.calls).toHaveLength(prior);
  });
  it("verifies completed provider splits with GET only instead of restoring shipped orders from hold", async () => {
    const f = setup();
    await f.run("hold");
    f.ship();
    f.split("shipped");
    f.setLabels([
      { orderId: 55, orderNumber: "#100", voided: false },
      { orderId: 99, orderNumber: "#100", voided: false },
    ]);
    const prior = f.calls.length;
    await f.run("verify_shipped");
    expect(f.calls.slice(prior).map((call) => call.path)).toEqual([
      "/orders",
      "/shipments",
    ]);
    expect(f.calls.slice(prior).every((call) => call.body === null)).toBe(true);
    expect(f.live.orderStatus).toBe("shipped");
  });
  it("refuses completed-order cleanup when an unknown split remains active", async () => {
    const f = setup();
    await f.run("hold");
    f.ship();
    f.split();
    const prior = f.calls.length;
    await expect(f.run("verify_shipped")).rejects.toMatchObject({
      code: "ORDER_EDIT_PROVIDER_FULFILLMENT_PENDING",
    });
    expect(f.calls.slice(prior).every((call) => call.body === null)).toBe(true);
  });
  it("requires both a shipped warehouse partition and a shipped provider order", async () => {
    const f = setup();
    await f.run("hold");
    await expect(f.run("verify_shipped")).rejects.toMatchObject({
      code: "ORDER_EDIT_SHIPMENT_CHANGED",
    });
    f.header.warehouse_status = "shipped";
    await expect(f.run("verify_shipped")).rejects.toMatchObject({
      code: "ORDER_EDIT_PROVIDER_NOT_EDITABLE",
    });
  });
  it("persists hold ownership before an ambiguous provider response and releases its own hold on retry", async () => {
    const f = setup();
    f.loseHoldResponse();
    await expect(f.run("hold")).rejects.toThrow("simulated response lost");
    expect(f.baseline?.was_held).toBe(false);
    await f.run("hold");
    await f.run("synchronize");
    await f.run("release");
    expect(f.live.orderStatus).toBe("awaiting_shipment");
  });
  it("preserves a provider hold that predates the edit", async () => {
    const f = setup();
    f.alreadyHeld();
    await f.run("hold");
    await f.run("synchronize");
    await f.run("release");
    expect(f.live.orderStatus).toBe("on_hold");
    expect(
      f.calls.some((call) => call.path === "/orders/restorefromhold"),
    ).toBe(false);
  });
  it.each(["on_hold", "held"] as const)(
    "preserves a new manual %s hold",
    async (field) => {
      const f = setup();
      await f.run("hold");
      await f.run("synchronize");
      if (field === "on_hold") f.header.on_hold = 1;
      else f.header.held = true;
      await f.run("release");
      expect(f.live.orderStatus).toBe("on_hold");
    },
  );
  it("preserves provider package settings while updating exact line quantities under hold", async () => {
    const f = setup();
    await f.run("hold");
    await f.run("synchronize");
    expect(f.live).toMatchObject({
      orderStatus: "on_hold",
      carrierCode: "ups",
      serviceCode: "ups_ground",
      advancedOptions: { storeId: 4 },
      items: [
        {
          lineItemKey: "wms-item-31",
          quantity: 2,
          unitPrice: 1.5,
          imageUrl: "https://example.test/item.png",
          weight: { value: 1, units: "pounds" },
        },
      ],
    });
  });
  it.each(["synchronize", "release"] as const)("stops %s when the provider order key changed", async mode => {
    const f = setup();
    await f.run("hold");
    if (mode === "release") await f.run("synchronize");
    const before = f.calls.length;
    f.live.orderKey = "foreign";
    await expect(f.run(mode)).rejects.toMatchObject({ code: "ORDER_EDIT_PROVIDER_IDENTITY_CHANGED" });
    expect(f.calls.slice(before).every(call => call.body === null)).toBe(true);
    expect(f.live.orderStatus).toBe("on_hold");
  });
  it("declines a held response that changed the order key during an update", async () => {
    const f = setup();
    await f.run("hold");
    f.corruptKeyAfterWrite();
    await expect(f.run("synchronize")).rejects.toMatchObject({ code: "ORDER_EDIT_PROVIDER_IDENTITY_CHANGED" });
    expect(f.live.orderStatus).toBe("on_hold");
  });
  it("preserves the adopted job key recorded on the shipment", async () => {
    const f = setup();
    f.header.shipstation_order_key = "adopted";
    f.live.orderKey = "adopted";
    await f.run("hold");
    await f.run("synchronize");
    await f.run("release");
    expect(f.live).toMatchObject({ orderKey: "adopted", orderStatus: "awaiting_shipment" });
  });
  it.each([null, "", "0.00", "9007199254740992"])("rejects invalid paid shipping cents %s before any upsert", async shipping => {
    const f = setup();
    await f.run("hold");
    f.projections.push({ paid: "300", tax: "0", shipping });
    await expect(f.run("synchronize")).rejects.toThrow();
    expect(f.calls.some(call => call.path === "/orders/createorder")).toBe(false);
    expect(f.live.orderStatus).toBe("on_hold");
  });
  it("rejects a held readback with the right key and quantity but the wrong SKU", async () => {
    const f = setup();
    await f.run("hold");
    f.memberships[0].qty = 1;
    f.corruptSkuAfterWrite();
    await expect(f.run("synchronize")).rejects.toMatchObject({ code: "ORDER_EDIT_PROVIDER_QUANTITY_MISMATCH" });
    expect(f.live.orderStatus).toBe("on_hold");
    expect(f.calls.some(call => call.path === "/orders/restorefromhold")).toBe(false);
  });
  it("does not send a second upsert after a successful held readback", async () => {
    const f = setup();
    await f.run("hold");
    await f.run("synchronize");
    await f.run("synchronize");
    expect(f.calls.filter(call => call.path === "/orders/createorder")).toHaveLength(1);
  });
  it("refuses to overwrite unrecognized ShipStation lines", async () => {
    const f = setup();
    await f.run("hold");
    f.live.items = [{lineItemKey:"foreign",sku:"OTHER",quantity:1}];
    await expect(f.run("synchronize")).rejects.toMatchObject({ code: "ORDER_EDIT_PROVIDER_ITEM_UNKNOWN" });
    expect(f.calls.some(call => call.path === "/orders/createorder")).toBe(false);
  });
  it("prevents two stale copies from authorizing a release after demand changes", async () => {
    const f = setup();
    await f.run("hold");
    await f.run("synchronize");
    f.orderItems[0].quantity = 3;
    await expect(f.run("release")).rejects.toMatchObject({ code: "ORDER_EDIT_SHIPMENT_PENDING" });
    expect(f.live.orderStatus).toBe("on_hold");
  });
  it("reconciles payment metadata from the settled edit for a single job and checks it again before release", async () => {
    const f = setup();
    await f.run("hold");
    f.projections.push({ paid:"13418", tax:"0", shipping:"0" });
    f.live.shippingAmount = 9.99;
    f.live.amountPaid = 134.55;
    await f.run("synchronize");
    expect(f.live).toMatchObject({ amountPaid:134.18, taxAmount:0, shippingAmount:0 });
    f.live.shippingAmount = 9.99;
    await expect(f.run("release")).rejects.toMatchObject({ code:"ORDER_EDIT_PROVIDER_TOTAL_MISMATCH" });
    expect(f.live.orderStatus).toBe("on_hold");
  });
  it("does not release on wrong quantity readback", async () => {
    const f = setup();
    await f.run("hold");
    await f.run("synchronize");
    f.wrongReadback();
    await expect(f.run("release")).rejects.toMatchObject({
      code: "ORDER_EDIT_PROVIDER_QUANTITY_MISMATCH",
    });
    expect(
      f.calls.some((call) => call.path === "/orders/restorefromhold"),
    ).toBe(false);
  });
  it("blocks a label on a provider split child with a different order ID", async () => {
    const f = setup();
    f.setLabels([{ orderId: 99, orderNumber: "#100", voided: false }]);
    await expect(f.run("hold")).rejects.toMatchObject({
      code: "ORDER_EDIT_PROVIDER_LABEL_EXISTS",
    });
    expect(f.calls.some((call) => call.path === "/orders/holduntil")).toBe(
      false,
    );
  });
  it("rejects a stale generic release before contacting the provider", async () => {
    const f = setup();
    await expect(f.service.releaseOrderFromHold(55)).rejects.toMatchObject({
      code: "ORDER_EDIT_PROVIDER_HELD",
    });
    expect(f.calls).toHaveLength(0);
  });
  it("rejects a stale operation owner", async () => {
    const f = setup();
    f.header.order_edit_operation_id = "00000000-0000-4000-8000-000000000002";
    await expect(f.run("hold")).rejects.toMatchObject({
      code: "ORDER_EDIT_SHIPMENT_CHANGED",
    });
    expect(f.calls).toHaveLength(0);
  });
  it("blocks an unlabeled provider split outside the operation", async () => {
    const f = setup();
    f.split();
    await expect(f.run("hold")).rejects.toMatchObject({
      code: "ORDER_EDIT_PROVIDER_SPLIT_UNVERIFIED",
    });
    expect(f.calls.some((call) => call.path === "/orders/holduntil")).toBe(
      false,
    );
  });
  it("cannot assume a missing provider identity means a timed-out push created nothing", async () => {
    const f = setup();
    (f.header as { provider_order_id: number | null }).provider_order_id = null;
    await expect(f.run("hold")).rejects.toMatchObject({
      code: "ORDER_EDIT_PROVIDER_IDENTITY_UNVERIFIED",
    });
    expect(f.calls).toHaveLength(0);
  });
});
