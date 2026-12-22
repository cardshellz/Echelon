import { describe, expect, it } from "vitest";
import {
  buildInvoiceSchedulePresetNote,
  computePoLinearStageStates,
  computeShipmentDeliverySteps,
  filterReceiptsForPurchaseOrder,
  summarizePoLineReceiving,
} from "../po-linear-workspace-helpers";

describe("UI-2 Linear PO Workspace & 1-Click Shipment Helpers", () => {
  describe("computeShipmentDeliverySteps", () => {
    it("returns exact server-valid transition paths to fast-forward a shipment to delivered", () => {
      expect(computeShipmentDeliverySteps("draft")).toEqual(["book", "in-transit", "delivered"]);
      expect(computeShipmentDeliverySteps("booked")).toEqual(["in-transit", "delivered"]);
      expect(computeShipmentDeliverySteps("in_transit")).toEqual(["delivered"]);
      expect(computeShipmentDeliverySteps("at_port")).toEqual(["customs-clearance", "delivered"]);
      expect(computeShipmentDeliverySteps("customs_clearance")).toEqual(["delivered"]);
      expect(computeShipmentDeliverySteps("delivered")).toEqual([]);
      expect(computeShipmentDeliverySteps("closed")).toEqual([]);
      expect(computeShipmentDeliverySteps("cancelled")).toEqual([]);
    });
  });

  describe("computePoLinearStageStates", () => {
    it("marks Stage 1 as current for a draft PO with lines and later stages as upcoming", () => {
      const stages = computePoLinearStageStates({
        poStatus: "draft",
        physicalStatus: "draft",
        linesCount: 2,
        totalOrderedPieces: 5000,
        totalReceivedPieces: 0,
        linkedShipmentsCount: 0,
        allShipmentsDeliveredOrLater: false,
        financialCompletionSupported: false,
        financialReviewRequired: false,
        linkedInvoicesCount: 0,
        inventoryCostingStatus: "no_costs",
        costReviewLinesCount: 0,
        unallocatedChargeCount: 0,
      });

      expect(stages.map((s) => [s.id, s.state])).toEqual([
        ["order", "current"],
        ["bills", "upcoming"],
        ["shipping", "upcoming"],
        ["receiving", "upcoming"],
        ["cogs", "upcoming"],
      ]);
    });

    it.each(["sent", "placed"])("advances order to done and bills + shipping to current once PO is %s", (status) => {
      const stages = computePoLinearStageStates({
        poStatus: status,
        physicalStatus: status,
        linesCount: 3,
        totalOrderedPieces: 10000,
        totalReceivedPieces: 0,
        linkedShipmentsCount: 1,
        allShipmentsDeliveredOrLater: false,
        financialCompletionSupported: false,
        financialReviewRequired: false,
        linkedInvoicesCount: 0,
        inventoryCostingStatus: "no_costs",
        costReviewLinesCount: 0,
        unallocatedChargeCount: 0,
      });

      expect(stages.map((s) => [s.id, s.state])).toEqual([
        ["order", "done"],
        ["bills", "current"],
        ["shipping", "current"],
        ["receiving", "upcoming"],
        ["cogs", "current"],
      ]);
    });

    it("marks shipping done and receiving current when container is delivered at dock", () => {
      const stages = computePoLinearStageStates({
        poStatus: "acknowledged",
        physicalStatus: "in_transit",
        linesCount: 2,
        totalOrderedPieces: 2000,
        totalReceivedPieces: 0,
        linkedShipmentsCount: 1,
        allShipmentsDeliveredOrLater: true,
        financialCompletionSupported: false,
        financialReviewRequired: true,
        linkedInvoicesCount: 1,
        inventoryCostingStatus: "review_required",
        costReviewLinesCount: 1,
        unallocatedChargeCount: 0,
      });

      expect(stages.map((s) => [s.id, s.state])).toEqual([
        ["order", "done"],
        ["bills", "attention"],
        ["shipping", "done"],
        ["receiving", "current"],
        ["cogs", "attention"],
      ]);
    });

    it("marks all 5 stages done when fully received, settled, and landed costs applied", () => {
      const stages = computePoLinearStageStates({
        poStatus: "received",
        physicalStatus: "received",
        linesCount: 2,
        totalOrderedPieces: 2000,
        totalReceivedPieces: 2000,
        linkedShipmentsCount: 1,
        allShipmentsDeliveredOrLater: true,
        financialCompletionSupported: true,
        financialReviewRequired: false,
        linkedInvoicesCount: 1,
        inventoryCostingStatus: "applied",
        costReviewLinesCount: 0,
        unallocatedChargeCount: 0,
      });

      expect(stages.every((s) => s.state === "done")).toBe(true);
    });
  });

  describe("buildInvoiceSchedulePresetNote", () => {
    it("computes exact 30% / 50% / 70% / 100% USD schedule notes without cent drift", () => {
      const p30 = buildInvoiceSchedulePresetNote("deposit_30", "PO-2026-101", 100000);
      const p70 = buildInvoiceSchedulePresetNote("balance_70", "PO-2026-101", 100000);
      expect(p30.targetCents + p70.targetCents).toBe(100000);
      expect(p30.note).toContain("$300.00 of $1,000.00");
      expect(p70.note).toContain("$700.00 remaining of $1,000.00");

      const p50 = buildInvoiceSchedulePresetNote("deposit_50", "PO-2026-101", 33333);
      expect(p50.targetCents).toBe(16667);
      expect(buildInvoiceSchedulePresetNote("full", "PO-2026-101", 33333).note).toBe("");
    });
  });

  describe("filterReceiptsForPurchaseOrder (PO-20260602-001 shared container regression)", () => {
    it("excludes sibling-PO receipts from a shared multi-PO container while keeping receipts with lines for this PO", () => {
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

    it("keeps a draft receipt directly linked to this PO before receipt lines are populated", () => {
      const filtered = filterReceiptsForPurchaseOrder({
        purchaseOrderId: 125,
        poLineIds: [202],
        snapshot: {
          receipts: [
            { id: 300, number: "RCV-DRAFT-125", status: "draft", purchaseId: 125, shipmentId: null },
            { id: 301, number: "RCV-DRAFT-119", status: "draft", purchaseId: 119, shipmentId: null },
          ],
          purchaseLines: [],
          receiptLines: [],
        },
      });

      expect(filtered.map((r) => r.number)).toEqual(["RCV-DRAFT-125"]);
    });
  });

  describe("summarizePoLineReceiving (PO-20260602-001 1% line breakdown regression)", () => {
    it("reports 5 of 6 lines complete and surfaces the exact remaining unreceived high-volume line", () => {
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
});
