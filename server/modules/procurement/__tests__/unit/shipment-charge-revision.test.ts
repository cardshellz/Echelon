import { describe, expect, it } from "vitest";
import type { InboundFreightCost } from "@shared/schema";
import { shipmentRevisionChargeSchema, type ShipmentRevisionCharge } from "@shared/procurement/shipment-charge-revision";
import {
  planShipmentChargeRevision, shipmentChargeTotal, shipmentRevisionOptions, shipmentValuationNotices, validateRetainedShares,
} from "../../domain/shipment-charge-revision";
import { allocateSignedShipmentCents, buildShipmentAllocationBasis } from "../../domain/shipment-allocation-basis";

const at = new Date("2026-04-10T01:28:42.000Z");
const carrier: InboundFreightCost = {
  id: 6, inboundShipmentId: 7, vendorInvoiceId: 8, vendorId: 4, costType: "freight", actualCents: 465858,
  estimatedCents: 465858, invoiceDate: at, costStatus: "estimated", taxTypeId: null, invoiceNumber: "BILL-8",
  performedByName: "Carrier", performedByVendorId: null, description: "Shipment", allocationMethod: null, notes: null,
  currency: "USD", exchangeRate: "1.0000", sourceReference: null, dueDate: null, paidDate: null, createdAt: at, updatedAt: at,
};
const duty: InboundFreightCost = {
  ...carrier, id: 67, vendorInvoiceId: null, vendorId: 6, actualCents: 762023, costType: "duty",
  performedByName: "Customs", description: "Duty", allocationMethod: "by_value",
};
const input: ShipmentRevisionCharge = {
  chargeId: carrier.id, invoiceLineId: 90, costType: "freight", amountCents: 465858, allocationMethod: null,
  performedByName: "Carrier", description: "Shipment", invoiceDate: "2026-04-10",
};
const dutyInput: ShipmentRevisionCharge = { ...input, chargeId: duty.id, invoiceLineId: null, costType: "duty",
  amountCents: 762023, performedByName: "Customs", description: "Duty", allocationMethod: "by_value" };
const providers = new Map([[4, "Carrier"], [6, "Customs"]]);
const costs = [carrier, duty];
const link = { id: input.invoiceLineId!, invoiceId: 8, chargeId: carrier.id };
const options = shipmentRevisionOptions(8, costs, [link], providers);
const plan = (charges: ShipmentRevisionCharge[], changes: Partial<Parameters<typeof planShipmentChargeRevision>[0]> = {}) =>
  planShipmentChargeRevision({ options, costs, charges, vendorId: 3, defaultMethod: "by_volume",
    shipmentOnly: true, direct: [], ...changes });

describe("reviewed shipment charge authority", () => {
  it.each([0, 0.01, Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects a zero, fractional or unsafe amount %s", amountCents => {
      expect(shipmentRevisionChargeSchema.safeParse({ ...input, amountCents }).success).toBe(false);
    });
  it.each([{ vendorId: 9 }, { performedByName: " " }, { description: "bad\u0000value" }, { invoiceDate: "2026-02-29" },
    { chargeId: 2147483648 }, { allocationMethod: "manual" }])("rejects untrusted fields %o", patch => {
      expect(shipmentRevisionChargeSchema.safeParse({ ...input, ...patch }).success).toBe(false);
    });
  it("does not infer legacy invoice lines or assign competing reverse links", () => {
    expect(shipmentRevisionOptions(8, costs, [], providers)).toMatchObject([
      { linked: true, invoiceLineId: null }, { linked: false, invoiceLineId: null },
    ]);
    expect(shipmentRevisionOptions(8, costs, [{ ...link, chargeId: duty.id, invoiceId: 30 }], providers)).toHaveLength(1);
    expect(() => shipmentRevisionOptions(8, costs, [link, { ...link, id: 99 }], providers)).toThrow(/competing/);
    expect(() => shipmentRevisionOptions(8, costs, [{ ...link, chargeId: duty.id }], providers)).toThrow(/conflicting/);
    expect(() => shipmentRevisionOptions(8, [{ ...carrier, currency: "CAD" }], [], providers)).toThrow(/USD/);
    expect(() => shipmentRevisionOptions(8, costs, [], new Map())).toThrow(/provider/);
  });
  it("retains known carrier and broker identities without treating the payee as the provider", () => {
    expect(plan([input, dutyInput])).toMatchObject([
      { performedByVendorId: 4, retain: true }, { performedByVendorId: 6, retain: true },
    ]);
    expect(plan([{ ...input, performedByName: "Other carrier" }])[0].performedByVendorId).toBeNull();
    expect(plan([input], { shipmentOnly: false })[0].retain).toBe(false);
    expect(plan([{ ...input, amountCents: 465859 }])[0].retain).toBe(false);
    expect(plan([{ ...input, allocationMethod: "by_weight" }])[0].retain).toBe(false);
  });
  it("allows a signed promotion and a charge on the same bill without reusing its reference as a line ID", () => {
    const promo = { ...carrier, id: 10, actualCents: -9500 };
    const all = [carrier, promo];
    const result = plan([input, { ...input, chargeId: 10, invoiceLineId: 91, amountCents: -9500 }],
      { costs: all, options: shipmentRevisionOptions(8, all, [], providers) });
    expect(result.map(entry => entry.retain)).toEqual([true, true]);
  });
  it("rejects missing or repeated charges, line swaps, and inaccessible charges", () => {
    expect(() => plan([dutyInput])).toThrow(/exactly once/);
    expect(() => plan([input, input])).toThrow(/exactly once/);
    expect(() => plan([{ ...input, invoiceLineId: 22 }])).toThrow(/own bill line/);
    expect(() => plan([input, { ...dutyInput, chargeId: 700 }])).toThrow(/own bill line/);
    expect(() => plan([input, { ...dutyInput, invoiceLineId: 22 }])).toThrow(/own bill line/);
  });
  it("rejects adding an unclaimed duty twice, even if an imported charge still names a different payee", () => {
    expect(() => plan([input, { ...dutyInput, chargeId: null }])).toThrow(/original charge/);
    expect(() => plan([input], { direct: [{ vendorId: 3, costType: "freight", amountCents: 465858 }] })).toThrow(/original charge/);
    expect(() => plan([input, { ...input, chargeId: null, invoiceLineId: null }])).toThrow(/original charge/);
  });
  it("does not change tax authority or allocate duty by an arbitrary method", () => {
    expect(() => plan([{ ...input, costType: "tax" }])).toThrow(/tax review/);
    expect(() => plan([input, { ...dutyInput, amountCents: -10 }])).toThrow(/tax review/);
    expect(() => plan([input, { ...dutyInput, allocationMethod: "by_volume" }])).toThrow(/allocation method/);
    const tax = { ...carrier, costType: "tax" };
    expect(() => plan([input], { costs: [tax] })).toThrow(/tax review/);
  });
  it("shows stable, unique notices without transient approval IDs", () => {
    const notices = shipmentValuationNotices(["LANDED_ALLOCATION_MISSING", "LANDED_ALLOCATION_STALE",
      "CREDIT_LANDED_ALLOCATION_REVIEW", "LANDED_INVOICE_AMOUNT_REVIEW", "LANDED_SOURCE_MISSING"].map(code => ({ code })));
    expect(notices).toEqual([expect.stringContaining("Finalize"), expect.stringContaining("Reconcile"),
      expect.stringContaining("shipment cost sources"), expect.stringContaining("supporting bill")]);
  });
  it("sums exact signed cents and rejects unsupported totals or missing amounts", () => {
    expect(() => shipmentChargeTotal([carrier, { ...duty, exchangeRate: "1.01" }])).toThrow(/USD/);
    const max = { ...carrier, actualCents: Number.MAX_SAFE_INTEGER };
    expect(shipmentChargeTotal([max, { ...carrier, actualCents: 1 }, { ...carrier, actualCents: -1 }])).toEqual(Number.MAX_SAFE_INTEGER);
    expect(() => shipmentChargeTotal([max, duty])).toThrow(/unsupported total/);
    expect(() => shipmentChargeTotal([{ ...carrier, actualCents: -1 }])).toThrow(/unsupported total/);
    expect(() => shipmentChargeTotal([{ ...carrier, actualCents: null, estimatedCents: null }])).toThrow(/recorded amount/);
  });
});

describe("signed shipment splits", () => {
  const saved = [1, 2].map(inboundShipmentLineId => ({ shipmentCostId: 10, inboundShipmentLineId, allocatedCents: -4750 }));
  it("retains only complete, unique, sign-consistent splits for the selected charge", () => {
    expect(() => validateRetainedShares(10, -9500, [1, 2], saved)).not.toThrow();
    expect(() => validateRetainedShares(11, -9500, [1, 2], saved)).toThrow(/inconsistent/);
    expect(() => validateRetainedShares(10, -9500, [1, 2], [saved[1], saved[1]])).toThrow(/duplicated/);
    expect(() => validateRetainedShares(10, -9500, [1, 2, 3], saved)).toThrow(/incomplete/);
    expect(() => validateRetainedShares(10, -9501, [1, 2], saved)).toThrow(/incomplete/);
    expect(() => validateRetainedShares(10, 9500, [1, 2], saved)).toThrow(/inconsistent/);
  });
  it.each([0, 1, -1, -15351, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER])("conserves %s cents across each exact split", cents => {
    const basis = buildShipmentAllocationBasis([3, 1, 2].map(lineId => ({ lineId, qtyShipped: 1,
      totalVolumeCbm: null, totalWeightKg: null, chargeableWeightKg: null })), "by_line_count");
    const shares = allocateSignedShipmentCents(cents, basis);
    expect(shares.reduce((sum, share) => sum + BigInt(share.allocatedCents), BigInt(0))).toBe(BigInt(cents));
    expect(shares.every(share => share.allocatedCents === 0 || Math.sign(share.allocatedCents) === Math.sign(cents))).toBe(true);
    expect(shares.some(share => Object.is(share.allocatedCents, -0))).toBe(false);
  });
});
