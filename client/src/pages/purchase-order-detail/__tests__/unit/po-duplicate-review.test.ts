import { describe, expect, it } from "vitest";
import { duplicateCommand, reviewPoDuplicate } from "../../po-duplicate-review";

const source = {
  id: 17, poNumber: "PO-17", updatedAt: "2026-12-12T08:00:00.000Z",
  lines: [{ status: "cancelled" }, { status: "open" }, { status: "received" }],
};
const review = reviewPoDuplicate(source, 17, "authorized-operator")!;

describe("purchase order duplicate review", () => {
  it("reviews active lines and sends only the source identity and reviewed revision to Purchasing", () => {
    expect(review.lineCount).toBe(2);
    expect(duplicateCommand(review, reviewPoDuplicate(source, 17, "authorized-operator"))).toEqual({
      action: "duplicate", targetId: 17, payload: { expected_updated_at: source.updatedAt },
    });
  });

  it("requires the current operator, source ID and a validated source snapshot", () => {
    expect(reviewPoDuplicate(source, 17, null)).toBeNull();
    expect(reviewPoDuplicate(source, 18, "actor")).toBeNull();
    for (const change of [
      { id: 0 }, { id: 2_147_483_648 }, { poNumber: " " }, { updatedAt: "invalid" },
      { lines: [] }, { lines: [{}] }, { lines: [{ status: "cancelled" }] },
    ]) expect(reviewPoDuplicate({ ...source, ...change }, change.id ?? 17, "actor")).toBeNull();
  });

  it("refuses to submit after a source or operator change", () => {
    for (const change of [
      { actor: "other" }, { purchaseOrderId: 18 }, { poNumber: "PO-18" }, { lineCount: 3 },
      { updatedAt: "2026-12-12T08:00:01.000Z" },
    ]) expect(() => duplicateCommand(review, { ...review, ...change })).toThrow("Review the latest purchase order");
    expect(() => duplicateCommand(review, null)).toThrow("Review the latest purchase order");
  });
});
