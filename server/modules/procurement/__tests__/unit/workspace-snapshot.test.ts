import { describe, expect, it } from "vitest";
import { projectObligations } from "../../infrastructure/workspace/purchasing";
import type { ReceiptEvidence } from "../../infrastructure/workspace/receiving";
import { projectReceipts } from "../../infrastructure/workspace/receiving-balances";
import { readWorkspaceSnapshot } from "../../application/workspace/snapshot";
import type { Transaction } from "../../application/purchase-workspace-read";

const product = {
  id: 10, productId: 21, sku: "P", productName: "Part", status: "partially_received" as const,
  orderQty: 1000, cancelledQty: 0, receivedQty: 500, closeShortReason: null,
};
const assignments = [
  { id: 1, inboundShipmentId: 100, purchaseOrderLineId: 10, qtyShipped: 600 },
  { id: 2, inboundShipmentId: 200, purchaseOrderLineId: 10, qtyShipped: 400 },
];

function evidence(): ReceiptEvidence {
  return {
    receipts: [{ id: 20, purchaseOrderId: 1, inboundShipmentId: 200, number: "R", status: "closed", revision: "1" }],
    lines: [{
      id: 30, receivingOrderId: 20, purchaseOrderLineId: 10, inboundShipmentLineId: 2, productId: 21,
      productVariantId: 111, receivedQty: 51, reversedQty: 1, replacementPieces: 0, unitsPerVariantSnapshot: 10, revision: "1",
      putawayComplete: 0, putawayLocationId: 1, moved: 10, unmatchedAudit: false, custodyAcceptance: false, acceptanceValid: false,
    }],
    postings: [{ id: 40, receivingOrderId: 20, receivingLineId: 30, purchaseOrderId: 1, purchaseOrderLineId: 10, qtyReceived: 510 }],
    reversals: [{ id: 50, receivingOrderId: 20, receivingLineId: 30, qty: 1, baseUnitsReversed: 10 }],
    observations: [],
  };
}

describe("order workspace quantities", () => {
  it("keeps the other shipment intact after accepted excess and compensating reversal", () => {
    const input = evidence();
    const before = structuredClone(input);
    const receipts = projectReceipts(1, [product], assignments, input);
    expect(projectObligations([product], receipts.credits, receipts.assignments).balances).toEqual({
      orderedPieces: 1000, receivedPieces: 500, cancelledPieces: 0, openPieces: 600,
      assignedPieces: 600, unassignedPieces: 0,
    });
    expect(input).toEqual(before);
  });

  it("reopens the exact assignment only for the returned replacement pieces", () => {
    const input = evidence();
    input.lines[0].replacementPieces = 150;
    const adjusted = { ...product, receivedQty: 350 };
    const receipts = projectReceipts(1, [adjusted], assignments, input);
    expect(receipts.credits?.get(10)).toBe(350);
    expect(projectObligations([adjusted], receipts.credits, receipts.assignments).balances).toMatchObject({
      receivedPieces: 350, openPieces: 650, assignedPieces: 650, unassignedPieces: 0,
    });
  });

  it("resolves an exact historic posting only for a single possible assignment", () => {
    const input = evidence();
    input.lines[0].unitsPerVariantSnapshot = null;
    input.lines[0].inboundShipmentLineId = null;
    expect(projectReceipts(1, [product], assignments, input).credits?.get(10)).toBe(500);
    const sameShipment = [...assignments, { ...assignments[1], id: 9 }];
    expect(projectReceipts(1, [product], sameShipment, input).credits).toBeNull();
  });

  it("tracks quarantined custody separately and rejects disposition counters without matching acceptances", () => {
    const input = evidence();
    const held = { id: 804, receivingOrderId: 20, purchaseOrderLineId: 10, inboundShipmentLineId: 2,
      observedQty: 4, releasedQty: 0, replacementQty: 0, awaitingReceiptQty: 1, returnedQty: 1, receivedQty: 0, version: 2, units: 5,
      receivedEvidence: 0, awaitingEvidence: 1 };
    input.observations.push(held);
    const view = projectReceipts(1, [product], assignments, input);
    expect(view.credits?.get(10)).toBe(500);
    expect(view.assignments?.find(row => row.id === 2)?.custodyPieces).toBe(20);
    held.replacementQty = 1;
    expect(projectReceipts(1, [product], assignments, input).assignments?.find(row => row.id === 2))
      .toMatchObject({ custodyPieces: 15, releasedPieces: 0 });
    held.replacementQty = 0;
    held.releasedQty = 1;
    expect(projectReceipts(1, [product], assignments, input).assignments?.find(row => row.id === 2))
      .toMatchObject({ custodyPieces: 15, releasedPieces: 5 });
    expect(view.exceptions.map(row => row.code)).toEqual(["CUSTODY_REVIEW"]);
    held.awaitingEvidence = 0;
    expect(projectReceipts(1, [product], assignments, input).credits).toBeNull();
    held.awaitingEvidence = 1;
    held.returnedQty = 4;
    expect(projectReceipts(1, [product], assignments, input).credits).toBeNull();
  });

  it("keeps verified PO credit while withholding a completed task with an unmatched audit", () => {
    const input = evidence();
    Object.assign(input.lines[0], { putawayComplete: 1, moved: 50, unmatchedAudit: true });
    const view = projectReceipts(1, [product], assignments, input);
    expect(view.credits?.get(10)).toBe(500);
    expect(view.dock).toBeNull();
  });

  it.each<[string, (data: ReceiptEvidence) => void]>([
    ["wrong shipment", data => { data.lines[0].inboundShipmentLineId = 1; }],
    ["wrong product", data => { data.lines[0].productId = 321; }],
    ["open receipt with posted credits", data => { data.receipts[0].status = "open"; }],
    ["wrong units", data => { data.postings[0].qtyReceived = 51; }],
    ["missing posting", data => { data.postings = []; }],
    ["invalid custody acceptance", data => { data.lines[0].custodyAcceptance = true; }],
    ["duplicate posting", data => { data.postings.push({ ...data.postings[0], id: 41 }); }],
    ["posting with no receipt line", data => { data.lines = []; }],
    ["wrong reversal", data => { data.reversals[0].baseUnitsReversed = 5; }],
    ["missing reversal", data => { data.reversals = []; }],
    ["invalid reversal count", data => { data.lines[0].reversedQty = 52; }],
    ["outside int4", data => { data.lines[0].receivedQty = 2_147_483_647; }],
  ])("withholds dependent totals for %s", (_, change) => {
    const data = evidence();
    change(data);
    const result = projectReceipts(1, [product], assignments, data);
    expect(result).toMatchObject({ credits: null, dock: null, assignments: null });
    expect(result.exceptions[0].code).toBe("RECEIPT_EVIDENCE_REVIEW");
  });

  it("never uses missing tally evidence or a contradictory cached count as zero", () => {
    for (const receivedQty of [null, 99]) {
      const result = projectObligations([{ ...product, receivedQty }], new Map(), []);
      expect(result.balances.receivedPieces).toBeNull();
      expect(result.balances.openPieces).toBeNull();
      expect(result.exceptions).toHaveLength(1);
    }
  });

  it("closes short without relabeling the unfilled quantity as cancelled", () => {
    const line = { ...product, status: "closed" as const, closeShortReason: "Supplier discontinued the part" };
    expect(projectObligations([line], new Map([[10, 500]]), []).balances).toMatchObject({
      openPieces: 0, unassignedPieces: 0, receivedPieces: 500, cancelledPieces: 0,
    });
  });

  it.each([0, -1, 1.5, 2_147_483_648])("rejects invalid IDs without running queries (%s)", async id => {
    const reader = new Proxy({} as Transaction, { get() { throw new Error("unexpected query"); } });
    await expect(readWorkspaceSnapshot(reader, id)).rejects.toMatchObject({ name: "ZodError" });
  });
});
