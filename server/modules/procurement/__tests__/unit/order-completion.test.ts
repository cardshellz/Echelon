import { describe, expect, it } from "vitest";
import { orderCompletionSchema, workspaceSnapshotSchema } from "@shared/procurement/workspace";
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
