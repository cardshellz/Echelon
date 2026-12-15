import { describe, expect, it } from "vitest";
import { receiptNextStep } from "../../receiving-next-step";

const next = {
  shipmentId: 42, purchaseOrderId: 9, poNumber: "PO-9",
  action: "create_receipt", receivable: true, remainingBaseQty: 25,
  existingReceiptId: null, existingReceiptStatus: null, reason: null,
};
const open = {
  ...next, purchaseOrderId: 10, poNumber: "PO-10",
  action: "open_existing_receipt", existingReceiptId: 77, existingReceiptStatus: "open", remainingBaseQty: null,
};
const summary = { shipmentId: 42, shipmentNumber: "SHIP-42", unlinkedLineCount: 0, purchaseOrders: [next] };
const review = { kind: "review", message: expect.stringContaining("could not be verified") };

describe("receiving handoff after posting", () => {
  it.each(["draft", "open", "receiving", "verified"])("resumes a %s receipt before creating another", status => {
    const options = { ...summary, purchaseOrders: [next, { ...open, existingReceiptStatus: status }] };
    expect(receiptNextStep(42, 31, options)).toEqual({ kind: "resume", receiptId: 77, po: "PO-10" });
  });

  it("returns an offer for an explicitly receivable order only", () => {
    expect(receiptNextStep(42, 31, summary)).toEqual({ kind: "create", po: "PO-9", purchaseOrderId: 9, remaining: 25 });
  });

  it.each([
    null, {}, { ...summary, shipmentId: 43 }, { ...summary, purchaseOrders: [] },
    { ...summary, purchaseOrders: [{ ...next, shipmentId: 43 }] },
    { ...summary, purchaseOrders: [{ ...next, remainingBaseQty: 0 }] },
    { ...summary, purchaseOrders: [{ ...next, remainingBaseQty: null }] },
    { ...summary, purchaseOrders: [{ ...next, remainingBaseQty: 1.5 }] },
    { ...summary, purchaseOrders: [{ ...next, purchaseOrderId: Number.MAX_SAFE_INTEGER + 1 }] },
    { ...summary, purchaseOrders: [{ ...open, existingReceiptStatus: "closed" }] },
    { ...summary, purchaseOrders: [{ ...open, existingReceiptId: 31 }] },
    { ...summary, purchaseOrders: [{ ...open, existingReceiptId: null }, next] },
  ])("never assumes completion on missing or invalid options %j", value => {
    expect(receiptNextStep(42, 31, value)).toEqual(review);
  });

  it("preserves the shipment owner's blocker without implying complete receipt", () => {
    const blocked = { ...next, action: "blocked", receivable: false, reason: "Review the original receipt." };
    expect(receiptNextStep(42, 31, { ...summary, purchaseOrders: [blocked] }))
      .toEqual({ kind: "review", message: blocked.reason });
  });
});
