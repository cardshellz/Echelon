import { describe, expect, it } from "vitest";
import {
  filterReceiptsForPurchaseOrder,
  summarizePoLineReceiving,
} from "../../po-linear-workspace-helpers";

describe("PO Stage 4 receiving filtering & line breakdown helpers", () => {
  it("excludes sibling-PO receipts from a shared multi-PO container (PO-20260602-001 regression)", () => {
    const filtered = filterReceiptsForPurchaseOrder({
      purchaseOrderId: 125,
      poLineIds: [202, 203, 204, 205, 206, 207],
      snapshot: {
        receipts: [
          { id: 239, number: "RCV-20261028-001", status: "closed", purchaseId: 119, shipmentId: 98 },
          { id: 240, number: "RCV-20261028-002", status: "closed", purchaseId: 125, shipmentId: 98 },
        ],
        purchaseLines: [
          { id: 179, purchaseId: 119 },
          { id: 180, purchaseId: 119 },
          { id: 202, purchaseId: 125 },
        ],
        receiptLines: [
          { receiptId: 239, purchaseLineId: 179 },
          { receiptId: 239, purchaseLineId: 180 },
          { receiptId: 240, purchaseLineId: 202 },
        ],
      },
    });

    expect(filtered.map((r) => r.number)).toEqual(["RCV-20261028-002"]);
  });

  it("summarizes completed line counts and calls out remaining open high-volume lines", () => {
    const lines = [
      { id: 202, sku: "SHLZ-BNDR-TOP-BLK", orderQty: 1200, receivedQty: 1200, status: "received" },
      { id: 203, sku: "SHLZ-BNDR-TOP-9PCK-BLK", orderQty: 1080, receivedQty: 1080, status: "received" },
      { id: 204, sku: "SHLZ-BNDR-PSA-BLK", orderQty: 300, receivedQty: 300, status: "received" },
      { id: 205, sku: "SHLZ-BNDR-SGC-BLK", orderQty: 150, receivedQty: 150, status: "received" },
      { id: 206, sku: "SHLZ-BNDR-PAGE-PSA", orderQty: 2500, receivedQty: 2500, status: "received" },
      { id: 207, sku: "SHLZ-TOP-35PT-ESS", orderQty: 525000, receivedQty: 0, status: "open" },
    ];

    const summary = summarizePoLineReceiving(lines, new Map());
    expect(summary.totalActiveLines).toBe(6);
    expect(summary.completedLines).toBe(5);
    expect(summary.openLines).toEqual([
      {
        id: 207,
        label: "SHLZ-TOP-35PT-ESS",
        orderedPieces: 525000,
        receivedPieces: 0,
        remainingPieces: 525000,
        shippedPieces: 0,
      },
    ]);
  });
});
