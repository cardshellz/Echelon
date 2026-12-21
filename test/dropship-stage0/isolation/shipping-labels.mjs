import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import { createShipStationReturnLabelAdapter } from "../../../server/modules/shipping-engine/infrastructure/shipstation-return-label.adapter";
import { trackedSink } from "./scripted-sink.mjs";

const address = { name: "Synthetic", city: "Albany", state: "NY", postalCode: "12207", countryCode: "US", phone: "5550101000" };
const labelInput = {
  externalShipmentId: "stage0-box-1", orderNumber: "STAGE0-1", rmaNumber: "RMA-1",
  carrierId: "se-101", serviceCode: "ups_ground",
  shipFrom: { ...address, addressLine1: "1 Example Road" },
  shipTo: { ...address, addressLine1: "2 Example Road" },
  parcel: { weightGrams: 500, dimensionsInches: { length: 12, width: 8, height: 4 } },
};

const labelApi = "https://api.shipstation.com/v2";
const labelHeaders = { "api-key": "stage0-label-fixture" };
const wireAddress = {
  name: "Synthetic", city_locality: "Albany", state_province: "NY", postal_code: "12207",
  country_code: "US", phone: "5550101000", address_residential_indicator: "unknown",
};
const parcel = {
  package_code: "package", weight: { value: 1.1, unit: "pound" },
  dimensions: { unit: "inch", length: 12, width: 8, height: 4 },
};
const shipment = {
  shipment_number: "STAGE0-1", external_shipment_id: "stage0-box-1",
  carrier_id: "se-101", service_code: "ups_ground",
  ship_from: { ...wireAddress, address_line1: "1 Example Road" },
  ship_to: { ...wireAddress, address_line1: "2 Example Road" },
  packages: [parcel],
};
const label = {
  label_id: "se-201", shipment_id: "se-301", external_shipment_id: "stage0-box-1",
  status: "completed", is_return_label: true, is_international: false, rma_number: "RMA-1",
  carrier_id: "se-101", service_code: "ups_ground", tracking_number: "STAGE0-TRACK", trackable: true,
  voided: false, label_format: "pdf", label_layout: "4x6", charge_event: "carrier_default",
  created_at: "2026-10-01T00:00:00Z", shipment_cost: { currency: "usd", amount: "4.25" },
  insurance_cost: { currency: "usd", amount: "0.10" },
  label_download: { href: labelApi + "/downloads/stage0/fixture/label.pdf" },
  packages: [{ ...parcel, tracking_number: "STAGE0-TRACK" }],
};
const labelStep = {
  method: "POST", url: labelApi + "/labels", headers: labelHeaders,
  async accept(request) {
    const body = await request.json();
    return request.redirect === "error" && body.is_return_label === true && body.rma_number === "RMA-1"
      && isDeepStrictEqual(body.shipment, { ...shipment, validate_address: "no_validation" });
  },
  reply: () => Response.json(label),
};
function shipmentRead(overrides = {}) {
  return {
    url: labelApi + "/shipments/se-301", method: "GET", headers: labelHeaders,
    reply: () => Response.json({
      ...shipment, shipment_id: "se-301",
      packages: [{ ...parcel, weight: { value: "1.10", unit: "pound" } }],
      ...overrides,
    }),
  };
}

function adapter(sink, apiKey = "stage0-label-fixture") {
  return createShipStationReturnLabelAdapter({ apiKey, fetchFn: sink.fetch });
}
const expectedRecord = { shipmentId: "se-301", labelId: "se-201", amountCents: 435, currency: "USD" };

it("verifies a synthetic return label with a separate shipment read and no PDF download", async () => {
  const sink = trackedSink("label", labelStep, shipmentRead());
  await expect(adapter(sink).purchase(labelInput)).resolves.toMatchObject(expectedRecord);
  sink.verify("captured", "captured");
});

it("refuses a wrong label identity without replaying an ambiguous purchase", async () => {
  const sink = trackedSink("label", labelStep);
  await expect(adapter(sink, "wrong-fixture").purchase(labelInput)).rejects.toMatchObject({
    code: "RETURN_LABEL_TRANSPORT_FAILED", outcome: "unknown",
  });
  sink.verify("wrong_identity");
});

it("refuses a different return destination at the label sink before issuing a label", async () => {
  const sink = trackedSink("label-recovery", labelStep);
  await expect(adapter(sink).purchase({
    ...labelInput, shipTo: { ...labelInput.shipTo, addressLine1: "3 Example Road" },
  })).rejects.toMatchObject({ code: "RETURN_LABEL_TRANSPORT_FAILED", outcome: "unknown" });
  sink.verify("wrong_target");
});

it.each([
  ["shipment", { external_shipment_id: "stage0-box-2" }],
  ["destination", { ship_to: { ...shipment.ship_to, address_line1: "3 Example Road" } }],
])("rejects a mismatched %s on readback without repurchasing", async (_case, overrides) => {
  const sink = trackedSink("label-recovery", labelStep, shipmentRead(overrides));
  await expect(adapter(sink).purchase(labelInput)).rejects.toMatchObject({
    code: "RETURN_LABEL_IDENTITY_MISMATCH", outcome: "unknown",
  });
  sink.verify("captured", "captured");
});

it("recovers an ambiguous return label by reading the exact shipment without a second purchase", async () => {
  const sink = trackedSink("label-recovery",
    { ...labelStep, reply: () => new Response(null, { status: 503 }) },
    {
      method: "GET", headers: labelHeaders,
      url: labelApi + "/labels?external_shipment_id=stage0-box-1&page=1&page_size=50&sort_by=created_at&sort_dir=asc",
      reply: () => Response.json({
        page: 1, pages: 1, total: 1, labels: [{ label_id: "se-201", external_shipment_id: "stage0-box-1" }],
      }),
    },
    { method: "GET", headers: labelHeaders, url: labelApi + "/labels/se-201", reply: () => Response.json(label) },
    shipmentRead(),
  );
  const provider = adapter(sink);
  await expect(provider.purchase(labelInput)).rejects.toMatchObject({
    code: "RETURN_LABEL_HTTP_ERROR", outcome: "unknown",
  });
  await expect(provider.recover(labelInput)).resolves.toMatchObject(expectedRecord);
  sink.verify("captured", "captured", "captured", "captured");
});
