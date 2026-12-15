import { describe, expect, it } from "vitest";
import { outstandingAfterReceipt, pendingShortCloseShipments, purchaseReceiptCapacity, reviewReceiptCounts,
  type PurchaseBalance, type ReceiptAssignment } from "../../domain/receipt-admission";
import { ReceivingCloseIntegrityError } from "../../domain/receiving-close-integrity.domain";

const po: PurchaseBalance = { id: 9, orderQty: 1000, receivedQty: 0, cancelledQty: 0 };
const a: ReceiptAssignment = {
  id: 11, inboundShipmentId: 1, purchaseOrderLineId: po.id, qtyShipped: 600, receivedPieces: 0, custodyPieces: 0,
};
const b: ReceiptAssignment = { ...a, id: 12, inboundShipmentId: 2, qtyShipped: 400 };
const count = {
  id: 20, sku: "BOX", purchaseOrderLineId: po.id, inboundShipmentLineId: a.id, receivedQty: 60, unitsPerVariantSnapshot: 10,
};
const base = {
  receivingOrderId: 30, inboundShipmentId: 1, balances: [po], assignments: [a, b],
  lines: [count], acceptanceLineIds: new Set<number>(),
};

describe("piece admission by resolved purchase source", () => {
  it("keeps shipment excess independent of unassigned purchases and supplier credits", () => {
    const line = { ...po, receivedQty: 500, cancelledQty: 100 };
    const sources = [{ ...b, receivedPieces: 500 }, { ...a, qtyShipped: 500, releasedPieces: 100 }];
    expect(purchaseReceiptCapacity(line, sources)).toMatchObject({
      directPieces: 100, outstandingAssignments: 400, conflictingCredits: false,
    });
    expect(outstandingAfterReceipt([line], sources, [{ ...count, receivedQty: 40 }]).get(po.id)).toBe(100);
    expect(purchaseReceiptCapacity({ ...po, receivedQty: 1050 }, [])).toMatchObject({
      directPieces: 0, outstandingAssignments: 0, conflictingCredits: false,
    });
  });

  it("blocks only positive in-flight quantities after released and received pieces", () => {
    expect(pendingShortCloseShipments([
      { ...a, shipmentStatus: "draft", releasedPieces: 100, receivedPieces: 500 },
      { ...b, shipmentStatus: "in_transit", receivedPieces: 399 },
      { ...b, inboundShipmentId: 3, shipmentStatus: "delivered" },
    ])).toEqual([2]);
  });

  it("keeps shipment A intact after excess on B without exposing direct capacity", () => {
    const assignments = [a, { ...b, receivedPieces: 500 }];
    const balance = { ...po, receivedQty: 500 };
    expect(purchaseReceiptCapacity(balance, assignments)).toMatchObject({
      directPieces: 0, outstandingAssignments: 600, conflictingCredits: false,
    });
    expect(reviewReceiptCounts({ ...base, assignments, balances: [balance] })).toEqual([]);
  });

  it("nets only direct credits and cancellations from unassigned units", () => {
    const balance = { ...po, receivedQty: 400, cancelledQty: 50 };
    const sources = [{ ...a, receivedPieces: 300 }, { ...b, purchaseOrderLineId: 99 }];
    expect(purchaseReceiptCapacity(balance, sources).directPieces).toBe(250);
    const direct = { ...base, assignments: sources, balances: [balance], inboundShipmentId: null };
    const row = { ...count, inboundShipmentLineId: null, receivedQty: 25 };
    expect(reviewReceiptCounts({ ...direct, lines: [row] })).toEqual([]);
    expect(() => reviewReceiptCounts({ ...direct, lines: [row, { ...row, id: 23 }] })).toThrow(ReceivingCloseIntegrityError);
  });

  it("reviews real excess on direct counts, including loose pieces", () => {
    const row = { ...count, receivedQty: 100, inboundShipmentLineId: null };
    expect(reviewReceiptCounts({ ...base, inboundShipmentId: null, assignments: [],
      lines: [row, { ...row, id: 22, unitsPerVariantSnapshot: 1, receivedQty: 1 }] }))
      .toMatchObject([{ expectedQty: 1000, receivedQty: 1001, inboundShipmentLineId: null }]);
  });

  it("counts custody and earlier receipts once and excludes separately authorized dispositions", () => {
    const assignments = [{ ...a, receivedPieces: 100, custodyPieces: 50 }];
    const balances = [{ ...po, receivedQty: 100 }];
    const lines = [{ ...count, receivedQty: 46 }, { ...count, id: 21, receivedQty: 5 }];
    expect(reviewReceiptCounts({ ...base, assignments, balances, lines, acceptanceLineIds: new Set([21]) }))
      .toMatchObject([{ expectedQty: 450, receivedQty: 460 }]);
    expect(reviewReceiptCounts({ ...base, lines: [{ ...count, receivedQty: 0 }] })).toEqual([]);
  });

  it.each([
    { inboundShipmentId: null },
    { inboundShipmentId: b.inboundShipmentId },
    { lines: [{ ...count, unitsPerVariantSnapshot: 0 }] },
    { assignments: [{ ...a, receivedPieces: 1 }] },
    { assignments: [{ ...a, custodyPieces: 600 }] },
    { balances: [{ ...po, receivedQty: 1 }] },
    { balances: [{ ...po, cancelledQty: 1001 }] },
    { balances: [] },
    { assignments: [] },
    { lines: [{ ...count, receivedQty: 214_748_365 }] },
  ])("requires review for inconsistent source evidence %#", patch => {
    expect(() => reviewReceiptCounts({ ...base, ...patch })).toThrow(ReceivingCloseIntegrityError);
  });

  it.each([-1, 2_147_483_648, 0.01, NaN, Infinity])("rejects an invalid assignment quantity %s", qtyShipped => {
    expect(() => purchaseReceiptCapacity(po, [{ ...a, qtyShipped }])).toThrow(RangeError);
  });

  it("accepts the storage limit and prevents overflow across multiple assigned rows", () => {
    const max = 2_147_483_647;
    const balances = [{ ...po, orderQty: max }];
    const first = { ...count, receivedQty: max - 1, unitsPerVariantSnapshot: 1 };
    const second = { ...first, id: 22, receivedQty: 1, inboundShipmentLineId: b.id };
    const assignments = [{ ...a, qtyShipped: max - 1 }, { ...b, qtyShipped: 1, inboundShipmentId: a.inboundShipmentId }];
    expect(reviewReceiptCounts({ ...base, balances, assignments, lines: [first, second] })).toEqual([]);
    expect(() => reviewReceiptCounts({ ...base, balances, assignments, lines: [first, { ...second, receivedQty: 2 }] }))
      .toThrow(ReceivingCloseIntegrityError);
  });
});
