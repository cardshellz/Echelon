import { describe, expect, it } from "vitest";
import { dockReview, dockReceipt } from "@shared/procurement/dock-posting";
import { remainingHolds, assertDockConfirmation } from "../../domain/dock-posting";
import { incrementalLossCents, planQuarantineClosure, type QuarantineClosure } from "../../domain/purchase-quarantine";

const hold = { id: 1, version: 2, observedQty: 10, receivedQty: 3, returnedQty: 2, awaitingReceiptQty: 4,
  unitsPerVariant: 5, acceptedHere: 2, unitLabel: "cases" };
const review = { receivingOrderId: 6, reviewVersion: "f".repeat(64), defaultDock: { id: 5, code: "RCV-DOCK" },
  acceptedPieces: 500, heldPieces: 0, unconvertedHolds: [],
  lines: [{ lineId: 7, purchaseOrderId: 9, purchaseOrderLineId: 10, inboundShipmentLineId: 11, sku: "S",
    expectedPieces: 400, acceptedPieces: 500, destinationId: 5, destinationCode: "RCV-DOCK", staged: true }],
  overLines: [{ lineId: 7, sku: "S", purchaseOrderLineId: 10, inboundShipmentLineId: 11, expectedQty: 400, receivedQty: 500 }] };

describe("receiving review and confirmation", () => {
  it("subtracts only the holds released on this receipt and preserves unidentified units", () => {
    expect(remainingHolds([hold, { ...hold, id: 2, unitsPerVariant: null, acceptedHere: 0 }])).toEqual({
      heldPieces: 15, unconvertedHolds: [{ observationId: 2, quantity: 5, unitLabel: "cases" }],
    });
    expect(() => remainingHolds([{ ...hold, acceptedHere: 5 }])).toThrow(/allocation/);
    expect(() => remainingHolds([{ ...hold, observedQty: 2_147_483_647, unitsPerVariant: 2_147_483_647 }])).toThrow(/precision/);
  });

  it("rejects stale versions and confirmations with no corresponding excess", () => {
    const data = dockReview.parse(review);
    expect(() => assertDockConfirmation(data, data.reviewVersion, true)).not.toThrow();
    expect(() => assertDockConfirmation(data, "1".repeat(64), true)).toThrow(/changed/);
    expect(() => assertDockConfirmation(data, data.reviewVersion, false)).toThrow(/Confirm/);
    expect(() => assertDockConfirmation({ ...data, overLines: [] }, data.reviewVersion, true)).toThrow(/Confirm/);
  });

  it("rejects malformed totals, unassigned destinations, unknown excess lines and empty postings", () => {
    expect(dockReview.safeParse({ ...review, acceptedPieces: 400 }).success).toBe(false);
    expect(dockReview.safeParse({ ...review, lines: [{ ...review.lines[0], destinationId: null }] }).success).toBe(false);
    expect(dockReview.safeParse({ ...review, overLines: [{ ...review.overLines[0], lineId: 8 }] }).success).toBe(false);
    expect(dockReceipt.safeParse({ outcome: "succeeded", commandKey: "empty-receipt", receivingOrderId: 9, status: "closed",
      acceptedPieces: 0, heldPieces: 0, unconvertedHolds: [], linesProcessed: 0, dockStagedCount: 0 }).success).toBe(false);
  });
});

describe("purchasing quarantine decisions", () => {
  const input: QuarantineClosure = { dispositionId: 8, observationId: 1, purchaseOrderLineId: 4, inboundShipmentLineId: 10,
    pieces: 20, kind: "scrap_loss", reason: "Damaged", actorId: "reviewer", at: new Date("2026-01-01T12:00:00Z") };
  const product = { id: 4, orderQty: 1000, receivedQty: 980, cancelledQty: 0, status: "partially_received",
    unitCostCents: 1, unitCostMills: 50 };
  const shipment = { id: 10, purchaseOrderLineId: 4, inboundShipmentId: 11, qtyShipped: 1000, receivedPieces: 980, custodyPieces: 20 };
  it("closes just the outstanding assigned pieces without changing the order or receipt", () => {
    const result = planQuarantineClosure(input, [product], [shipment]);
    expect(result).toEqual({ before: product, cancelledQty: 20, complete: true, closeOrder: true, unitCostMills: 50 });
    expect(product).toMatchObject({ orderQty: 1000, receivedQty: 980, cancelledQty: 0 });
    for (const change of [{ pieces: 21 }, { inboundShipmentLineId: 12 }, { inboundShipmentLineId: null }]) {
      expect(planQuarantineClosure({ ...input, ...change }, [product], [shipment])).toBeNull();
    }
    expect(planQuarantineClosure({ ...input, pieces: 10 }, [product], [shipment])).toMatchObject({ complete: false, closeOrder: false });
  });

  it("retains the full 600 due on A when B receives 500 against 400", () => {
    const a = { ...shipment, qtyShipped: 600, receivedPieces: 0, custodyPieces: 600 };
    const b = { ...shipment, id: 12, inboundShipmentId: 13, qtyShipped: 400, receivedPieces: 500, custodyPieces: 0 };
    const lines = [{ ...product, receivedQty: 500 }];
    expect(planQuarantineClosure({ ...input, pieces: 500 }, lines, [a, b])).toMatchObject({ complete: false });
    expect(planQuarantineClosure({ ...input, pieces: 600 }, lines, [a, b])).toMatchObject({ complete: true, cancelledQty: 600 });
    expect(planQuarantineClosure({ ...input, pieces: 1, inboundShipmentLineId: 12 }, lines, [a, b])).toBeNull();
  });

  it("preserves half cents across repeated partial losses and rejects inconsistent historical evidence", () => {
    expect(incrementalLossCents({ exactMills: "0", recordedCents: "0" }, 0, 1)).toBe(0);
    expect(incrementalLossCents({ exactMills: "0", recordedCents: "0" }, 50, 1)).toBe(1);
    expect(incrementalLossCents({ exactMills: "50", recordedCents: "1" }, 50, 1)).toBe(0);
    expect(() => incrementalLossCents({ exactMills: "50", recordedCents: "0" }, 50, 1)).toThrow(/history/);
    expect(() => incrementalLossCents({ exactMills: "0", recordedCents: "0" }, Number.MAX_SAFE_INTEGER, 2_147_483_647)).toThrow();
  });
});
