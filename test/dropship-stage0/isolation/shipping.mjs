import { expect, it, vi } from "vitest";
import { createShipStationPushHandlers } from "../../../server/modules/oms/shipstation/shipstation-push-shipment";
import { createShipStationApiRequester } from "../../../server/modules/shipping/shipstation-http-client.api";
import { createShipStationReturnLabelAdapter } from "../../../server/modules/shipping-engine/infrastructure/shipstation-return-label.adapter";
import { scriptedSink } from "./scripted-sink.mjs";

// Keep the OMS handler, routing resolver, wire serializer and HTTP requester.
// Replace locks, lookup results and local writes. Never bootstrap a WMS runtime.
const { queued, resolved } = vi.hoisted(() => ({ queued: vi.fn(), resolved: vi.fn() }));
vi.mock("../../../server/modules/wms/outbound-shipment-mutations.api", () => ({
  markOutboundShipmentQueuedAfterShipStationPushInWms: queued,
}));
vi.mock("../../../server/modules/oms/application/shipstation-order-adoption", () => ({
  resolveShipStationHandoffCommands: resolved,
}));
vi.mock("../../../server/modules/cartonization/pack-plan.api", () => ({ maybeGetPackInstruction: async () => null }));
vi.mock("../../../server/modules/orders/shipment-rollup-and-context.api", () => ({
  recomputeOrderStatusFromShipments: vi.fn(),
}));
vi.mock("../../../server/modules/order-edits/oms-coordination.api", () => ({}));
vi.mock("../../../server/modules/oms/application/channel-merchandise-dispatch.service", () => ({}));
vi.mock("../../../server/modules/shipping/engine-and-reconcile.api", () =>
  import("../../../server/modules/shipping/adapters/shipstation/shipstation-push-serializer"));

const shipment = {
  shipmentId: 42, orderId: 1, orderNumber: "STAGE0-1", orderPlacedAt: "2026-10-01T00:00:00Z",
  channelId: 7, warehouseId: 6, fulfillmentOrderId: "stage0-order", onHold: true, isPartialShipment: false,
  customer: { name: "Synthetic", email: "buyer@stage0.invalid" },
  externalOrderId: null, sortRank: null,
  shippingAddress: { name: "Synthetic", company: null, street2: null, street1: "1 Example Road", city: "Albany", state: "NY", postalCode: "12207", country: "US" },
  items: [{ itemId: 2, shipmentItemId: 3, sku: "STAGE0", name: "Fixture", quantity: 1, unitPriceCents: 100 }],
  financials: { currency: "USD", amountPaidCents: 100, taxCents: 0, shippingCents: 0, discountCents: 0, totalCents: 100, nonShippingTotalCents: 100 },
};
const orderOrigin = "https://ssapi.shipstation.com";
const orderRequest = {
  url: orderOrigin + "/orders/createorder", method: "POST",
  headers: { authorization: "Basic " + Buffer.from("stage0:fixture").toString("base64") },
  async reply(request) {
    const body = await request.json();
    expect(queued).not.toHaveBeenCalled();
    expect(resolved).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      orderKey: "echelon-wms-shp-42", orderNumber: "STAGE0-1", orderStatus: "on_hold",
      customerEmail: "buyer@stage0.invalid", items: [{ sku: "STAGE0", quantity: 1, lineItemKey: "wms-item-3" }],
      advancedOptions: { storeId: 700, warehouseId: 600 },
    });
    expect(body).not.toHaveProperty("orderId");
    return Response.json({ orderId: 901 });
  },
};

function dispatch(sink, { origin = orderOrigin, blocked = false } = {}) {
  queued.mockReset().mockResolvedValue(true);
  resolved.mockReset();
  const db = {
    execute: vi.fn().mockResolvedValueOnce({ rows: [] }) // No existing shipment link.
      .mockResolvedValueOnce({ rows: [{ shipping_config: { shipstation: { storeId: 700 } } }] })
      .mockResolvedValueOnce({ rows: [{ shipping_config: { shipstation: { warehouseId: 600 } } }] }),
    transaction: async work => work({}),
  };
  const apiRequest = createShipStationApiRequester({
    buildUrl: path => origin + path, getAuthHeader: () => orderRequest.headers.authorization,
    fetch: sink.fetch, requestTimeoutMs: 5000,
  });
  const handlers = createShipStationPushHandlers({
    db, apiRequest, withShipmentPushLock: async (_id, work) => work(), getOrderByKey: async () => null,
  }, async () => ({ blocked, reason: blocked ? "oms_cancelled" : null }));
  return handlers.upsertShipmentFromPayload(shipment);
}

it("queues a synthetic held shipment only after one captured order handoff", async () => {
  const sink = scriptedSink(orderRequest);
  await expect(dispatch(sink)).resolves.toEqual({
    shipstationOrderId: 901, orderKey: "echelon-wms-shp-42", alreadyExisted: false,
  });
  sink.verify("captured");
  expect(queued).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({
    shipmentId: 42, shipstationOrderId: 901, orderKey: "echelon-wms-shp-42",
  }));
  expect(resolved).toHaveBeenCalledExactlyOnceWith({}, 42, "provider handoff persisted");
});

it("refuses an unexpected dispatch origin without marking the shipment queued", async () => {
  const sink = scriptedSink(orderRequest);
  await expect(dispatch(sink, { origin: orderOrigin + ".invalid" })).rejects.toThrow("STAGE0_WRONG_TARGET");
  sink.verify("wrong_target");
  expect(queued).not.toHaveBeenCalled();
  expect(resolved).not.toHaveBeenCalled();
});

it("stops cancelled OMS work before any handoff", async () => {
  const sink = scriptedSink();
  await expect(dispatch(sink, { blocked: true })).rejects.toMatchObject({ context: { field: "oms.status" } });
  sink.verify();
  expect(queued).not.toHaveBeenCalled();
  expect(resolved).not.toHaveBeenCalled();
});

const address = { name: "Synthetic", city: "Albany", state: "NY", postalCode: "12207", countryCode: "US", phone: "5550101000" };
const labelInput = {
  externalShipmentId: "stage0-box-1", orderNumber: "STAGE0-1", rmaNumber: "RMA-1",
  carrierId: "se-101", serviceCode: "ups_ground",
  shipFrom: { ...address, addressLine1: "1 Example Road" },
  shipTo: { ...address, addressLine1: "2 Example Road" },
  parcel: { weightGrams: 500, dimensionsInches: { length: 12, width: 8, height: 4 } },
};
const labelHeaders = { "api-key": "stage0-label-fixture" };
const labelStep = {
  method: "POST", url: "https://api.shipstation.com/v2/labels", headers: labelHeaders,
  async reply(request) {
    const body = await request.json();
    expect(body).toMatchObject({
      is_return_label: true, rma_number: "RMA-1",
      shipment: {
        external_shipment_id: "stage0-box-1", shipment_number: "STAGE0-1",
        ship_from: { address_line1: "1 Example Road" }, ship_to: { address_line1: "2 Example Road" },
        packages: [{ weight: { value: 1.1, unit: "pound" } }],
      },
    });
    return Response.json({
      label_id: "se-201", shipment_id: "se-301", external_shipment_id: "stage0-box-1",
      status: "completed", is_return_label: true, is_international: false, rma_number: "RMA-1",
      carrier_id: "se-101", service_code: "ups_ground", tracking_number: "STAGE0-TRACK", trackable: true,
      voided: false, label_format: "pdf", label_layout: "4x6", charge_event: "carrier_default",
      created_at: "2026-10-01T00:00:00Z", shipment_cost: { currency: "usd", amount: "4.25" },
      insurance_cost: { currency: "usd", amount: "0.10" },
      label_download: { href: "https://api.shipstation.com/v2/downloads/stage0/fixture/label.pdf" },
      packages: [{ ...body.shipment.packages[0], tracking_number: "STAGE0-TRACK" }],
    });
  },
};

it("verifies a synthetic return label with a separate shipment read and no PDF download", async () => {
  const wireAddress = {
    name: "Synthetic", city_locality: "Albany", state_province: "NY", postal_code: "12207",
    country_code: "US", phone: "5550101000",
  };
  const sink = scriptedSink(labelStep, {
    url: "https://api.shipstation.com/v2/shipments/se-301", method: "GET", headers: labelHeaders,
    reply: () => Response.json({
      shipment_id: "se-301", shipment_number: "STAGE0-1", external_shipment_id: "stage0-box-1",
      carrier_id: "se-101", service_code: "ups_ground",
      ship_from: { ...wireAddress, address_line1: "1 Example Road" },
      ship_to: { ...wireAddress, address_line1: "2 Example Road" },
      packages: [{ package_code: "package", weight: { value: "1.10", unit: "pound" },
        dimensions: { unit: "inch", length: 12, width: 8, height: 4 } }],
    }),
  });
  const provider = createShipStationReturnLabelAdapter({ apiKey: "stage0-label-fixture", fetchFn: sink.fetch });
  await expect(provider.purchase(labelInput)).resolves.toMatchObject({
    shipmentId: "se-301", labelId: "se-201", amountCents: 435, currency: "USD",
  });
  sink.verify("captured", "captured");
});

it("refuses a wrong label identity without replaying an ambiguous purchase", async () => {
  const sink = scriptedSink(labelStep);
  const provider = createShipStationReturnLabelAdapter({ apiKey: "wrong-fixture", fetchFn: sink.fetch });
  await expect(provider.purchase(labelInput)).rejects.toMatchObject({
    code: "RETURN_LABEL_TRANSPORT_FAILED", outcome: "unknown",
  });
  sink.verify("wrong_identity");
});
