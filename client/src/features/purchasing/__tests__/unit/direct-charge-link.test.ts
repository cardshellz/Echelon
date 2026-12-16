import { describe, expect, it } from "vitest";
import { createDirectChargeLinkStore, matchesReviewedCharges, type DirectChargeIntent } from "../../direct-charge-link";
import type { PoLandedCostRecord } from "@shared/procurement/po-landed-cost";

const charge: PoLandedCostRecord = {
  purchaseOrderId: 17, id: 42, costType: "freight", vendorId: null, vendorName: null,
  vendorInvoiceId: null, amountCents: 7050, currency: "USD", invoiceNumber: "F-1",
  allocationMethod: "by_quantity", description: null, notes: null, costDate: null,
  createdBy: "buyer", createdAt: "2026-09-03T12:00:00.000Z", updatedAt: "2026-09-03T12:00:00.000Z",
};
const previewVersion = "a".repeat(64);
const body: DirectChargeIntent["body"] = {
  request: { purchaseOrderId: 17, chargeIds: [42], previewVersion, reason: "Verified statement", approvalConfirmed: true },
  preview: { purchaseOrderId: 17, poNumber: "PO-17", invoiceId: 71, invoiceNumber: "F-1", invoiceStatus: "approved",
    vendorId: 9, vendorName: "Freight", currency: "USD", amountCents: 7050, paidCents: 0, creditedCents: 0,
    balanceCents: 7050, previewVersion, charges: [{ id: 42, costType: "freight", vendorId: null, amountCents: 7050, invoiceNumber: "F-1" }] },
};
const key = () => "147a3d32-b9b8-4490-af39-63cad72551e3";

function fixture() {
  let saved: string | null = null;
  const storage = {
    getItem: () => saved,
    setItem: (_key: string, value: string) => { saved = value; },
    removeItem: () => { saved = null; },
  };
  const store = (user = "buyer", order = 17) => createDirectChargeLinkStore(user, order, () => storage);
  return { storage, store };
}

describe("direct charge link recovery", () => {
  it("resumes exactly the saved approval and keeps it until the same key finishes", () => {
    const { store } = fixture();
    const intent = store().acquire(body, key);
    expect(store().acquire(body, () => { throw new Error("Unexpected key rotation"); })).toEqual(intent);
    expect(() => store().acquire({ ...body, request: { ...body.request, reason: "Another bill" } }, key)).toThrow(/previous approval/);
    store().complete("another-key");
    expect(store().read()).toEqual(intent);
    store().complete(intent.key);
    expect(store().read()).toBeNull();
  });

  it("rejects recovery when the operator, order or approved charges do not match", () => {
    const { store, storage } = fixture();
    const intent = store().acquire(body, key);
    expect(() => store("another").read()).toThrow(/verified/);
    expect(() => store("buyer", 20).read()).toThrow(/verified/);
    for (const patch of [{ chargeIds: [41] }, { chargeIds: [41, 42] }, { approvalConfirmed: false }, { previewVersion: "b".repeat(64) }]) {
      storage.setItem("", JSON.stringify({ ...intent, body: { ...body, request: { ...body.request, ...patch } } }));
      expect(() => store().read()).toThrow(/verified/);
    }
  });

  it("fails closed when the browser cannot persist an approval", () => {
    const { store, storage } = fixture();
    storage.setItem = () => { throw new Error("Quota exceeded"); };
    expect(() => store().acquire(body, key)).toThrow(/No approval was sent/);
    expect(store().read()).toBeNull();
  });

  it("rejects mismatched charges even if the server's preview balances", () => {
    expect(matchesReviewedCharges(body.preview, [charge])).toBe(true);
    for (const change of [{ vendorId: 9 }, { amountCents: 7049 }, { invoiceNumber: "F-2" }, { vendorInvoiceId: 71 },
      { purchaseOrderId: 18 }, { id: 43 }, { costType: "duty" as const }]) {
      expect(matchesReviewedCharges(body.preview, [{ ...charge, ...change }])).toBe(false);
    }
  });
});
