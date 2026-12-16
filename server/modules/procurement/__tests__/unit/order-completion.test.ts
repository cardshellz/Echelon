import { describe, expect, it } from "vitest";
import { orderCompletionSchema, workspaceSnapshotSchema } from "@shared/procurement/workspace";
import { projectObligations } from "../../infrastructure/workspace/purchasing";
import { deriveOrderCompletion, type CompletionEvidence } from "../../domain/order-completion";

const quantities = { orderedPieces: 600, receivedPieces: 600, cancelledPieces: 0, openPieces: 0, assignedPieces: 0 };
function order(): CompletionEvidence {
  const snapshot = workspaceSnapshotSchema.parse({
    version: "a".repeat(64), approvalReview: null,
    order: { id: "7", poNumber: "PO-7", vendorId: "2", vendorName: "Supplier", createdBy: null, recommendationOwned: false,
      currency: "USD", totalCents: 60000, status: "received", physicalStatus: "received", financialStatus: "paid",
      lines: [{ id: "1", sku: "PART", productName: null, ...quantities }] },
    balances: { ...quantities, unassignedPieces: 0, pendingPutawayPieces: 600, billedCents: 60000, paidCents: 60000,
      creditedCents: 0, outstandingCents: 0, advanceCents: 0, unappliedAdvanceCents: 0 },
    sources: { shipments: [], receipts: [], invoices: [], payments: [] },
    costing: { status: "attempted", pendingCount: 0 }, exceptions: [],
  });
  return { snapshot, ap: { state: "complete", issues: [] },
    valuation: { complete: true, notApplicable: false, approvalId: 21, sourceVersion: "a".repeat(64), reason: null } };
}
describe("overall completion", () => {
  it("keeps PO exception ownership separate from the affected stage", () => {
    const input = order();
    input.snapshot.exceptions = [{ code: "PO_OPEN_MATCH_MISMATCH", owner: "purchasing", message: "Review AP.", sourceId: "7" }];
    expect(deriveOrderCompletion(input)).toMatchObject({ state: "review_required", physical: { state: "complete" },
      financial: { state: "review_required" }, costing: { state: "complete" } });
    input.snapshot.exceptions[0].code = "PO_ACKNOWLEDGED_RECEIVE_COST_VARIANCE_HARD";
    expect(deriveOrderCompletion(input)).toMatchObject({ physical: { state: "complete" }, costing: { state: "review_required" } });
  });
  it("never erases another shipment’s open commitment on a closed line", () => {
    const result = projectObligations([{ id: 1, orderQty: 1000, cancelledQty: 0, productId: 2, receivedQty: 1000,
      sku: "PART", productName: null, status: "closed", closeShortReason: null }], new Map([[1, 1000]]), [
      { id: 2, purchaseOrderLineId: 1, inboundShipmentId: 2, qtyShipped: 600, receivedPieces: 500, custodyPieces: 0 },
      { id: 3, purchaseOrderLineId: 1, inboundShipmentId: 3, qtyShipped: 400, receivedPieces: 500, custodyPieces: 0 },
    ]);
    expect(result.exceptions).toMatchObject([{ code: "COMMITMENT_REVIEW" }]);
    expect(result.balances.assignedPieces).toBeNull();
  });
  it("counts goods at the dock, leaves putaway separate, and never mutates its input", () => {
    const input = order();
    expect(deriveOrderCompletion(input)).toMatchObject({ state: "closed", physical: { state: "complete" } });
    expect(input).toEqual(order());
  });
  it.each(["draft", "pending_approval", "cancelled"])("does not close %s", status => {
    const input = order();
    input.snapshot.order.status = status;
    expect(deriveOrderCompletion(input).state).toBe(status === "cancelled" ? "cancelled" : "open");
  });
  it.each(["openPieces", "assignedPieces", "outstandingCents", "unappliedAdvanceCents"] as const)(
    "requires known zero %s even on a historically closed order", field => {
      for (const value of [null, 1, Number.MAX_SAFE_INTEGER]) {
        const input = order();
        input.snapshot.order.status = "closed";
        input.snapshot.balances[field] = value;
        expect(deriveOrderCompletion(input).state).not.toBe("closed");
      }
    });
  it("never treats missing or stale AP and valuation evidence as settlement", () => {
    const input = order();
    for (const patch of [{ ap: undefined }, { valuation: undefined }, { mismatch: true },
      { valuation: { ...input.valuation!, approvalId: 0 } }, { valuation: { ...input.valuation!, sourceVersion: null } },
      { valuation: { ...input.valuation!, reason: "STALE" } }]) {
      expect(deriveOrderCompletion({ ...input, ...patch }).state).toBe("review_required");
    }
    const closed = deriveOrderCompletion(input);
    expect(orderCompletionSchema.safeParse({ ...closed, costing: { ...closed.costing, state: "open" } }).success).toBe(false);
  });
  it("requires a known active receipt balance and no pending cost work", () => {
    const input = order();
    input.snapshot.costing = { status: "pending", pendingCount: 1 };
    expect(deriveOrderCompletion(input)).toMatchObject({ state: "open", costing: { state: "open" } });
    input.snapshot.balances.receivedPieces = null;
    expect(deriveOrderCompletion(input).physical.state).toBe("review_required");
  });
});
