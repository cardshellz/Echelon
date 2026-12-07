import { describe, expect, it } from "vitest";
import { deriveShipmentOperationalState } from "../../domain/shipment-operational-state.domain";

describe("deriveShipmentOperationalState (Single-Writer Capability Architecture)", () => {
  it("disables Create Receipt, direct line edits, and Cancel on a 100% received shipment in costing (#S260808000749)", () => {
    const state = deriveShipmentOperationalState({
      shipmentStatus: "costing",
      receivingInput: {
        shipmentStatus: "costing",
        expectedBaseUnits: 525_000,
        positiveLineCount: 1,
        distinctPoCount: 1,
        receipts: [
          {
            id: 235,
            receiptNumber: "RCV-20261004-001",
            purchaseOrderId: 149,
            poNumber: "PO-20261001-001",
            status: "closed",
            expectedBaseUnits: 525_000,
            receivedBaseUnits: 525_000,
            lineCount: 1,
            putawayComplete: true,
            closedDate: "2026-10-05T02:56:05.962Z",
            createdAt: "2026-10-04T18:56:17.052Z",
          },
        ],
      },
      effectiveCostCents: 562_178,
      blockerCount: 0,
      provisionalLotsCount: 117,
      appliedCostCount: 117,
      cancellationEvidence: {
        receivingHistory: true,
        inventoryHistory: true,
        finalizedCostHistory: true,
        invoiceHistory: true,
      },
    });

    expect(state.transitStage).toBe("arrived");
    expect(state.receiving.state).toBe("received");
    expect(state.receiving.canCreateReceipt).toBe(false);
    expect(state.receiving.blockedReason).toContain("RCV-20261004-001");
    expect(state.costing.state).toBe("provisional_live");
    expect(state.capabilities).toEqual({
      canAdvanceTransit: false,
      canCreateReceipt: false,
      canOpenActiveReceipt: false,
      canEditLinesDirectly: false,
      canApplyProvisionalCosts: false,
      canCloseShipment: true,
      canReopenCosting: false,
      canCancel: false,
      cancelBlockedReasons: [
        "receivingHistory",
        "inventoryHistory",
        "finalizedCostHistory",
        "invoiceHistory",
      ],
    });
  });

  it("blocks duplicate receipt creation and blocks shipment closure while an active receipt is open on the dock", () => {
    const state = deriveShipmentOperationalState({
      shipmentStatus: "delivered",
      receivingInput: {
        shipmentStatus: "delivered",
        expectedBaseUnits: 525_000,
        positiveLineCount: 1,
        distinctPoCount: 1,
        receipts: [
          {
            id: 235,
            receiptNumber: "RCV-20261004-001",
            purchaseOrderId: 149,
            poNumber: "PO-20261001-001",
            status: "receiving",
            expectedBaseUnits: 525_000,
            receivedBaseUnits: 300_000,
            lineCount: 1,
            putawayComplete: false,
            closedDate: null,
            createdAt: "2026-10-04T18:56:17.052Z",
          },
        ],
      },
      effectiveCostCents: 562_178,
      blockerCount: 0,
      provisionalLotsCount: 0,
      appliedCostCount: 0,
      cancellationEvidence: {
        receivingHistory: true,
        inventoryHistory: false,
        finalizedCostHistory: false,
        invoiceHistory: false,
      },
    });

    expect(state.receiving.state).toBe("in_progress");
    expect(state.capabilities.canOpenActiveReceipt).toBe(true);
    expect(state.capabilities.canCreateReceipt).toBe(false);
    expect(state.capabilities.canCloseShipment).toBe(false);
    expect(state.capabilities.canCancel).toBe(false);
  });

  it("blocks closing an unreceived shipment even if status was advanced to costing early", () => {
    const state = deriveShipmentOperationalState({
      shipmentStatus: "costing",
      receivingInput: {
        shipmentStatus: "costing",
        expectedBaseUnits: 100_000,
        positiveLineCount: 1,
        distinctPoCount: 1,
        receipts: [],
      },
      effectiveCostCents: 25_000,
      blockerCount: 0,
      provisionalLotsCount: 0,
      appliedCostCount: 0,
      cancellationEvidence: {
        receivingHistory: false,
        inventoryHistory: false,
        finalizedCostHistory: true,
        invoiceHistory: false,
      },
    });

    expect(state.receiving.state).toBe("not_started");
    expect(state.capabilities.canCreateReceipt).toBe(true);
    expect(state.capabilities.canCloseShipment).toBe(false);
  });

  it("allows transit advance, receipt creation, direct line edits, and cancellation on an unreceived customs_clearance shipment with zero history", () => {
    const state = deriveShipmentOperationalState({
      shipmentStatus: "customs_clearance",
      receivingInput: {
        shipmentStatus: "customs_clearance",
        expectedBaseUnits: 2_500,
        positiveLineCount: 1,
        distinctPoCount: 1,
        receipts: [],
      },
      effectiveCostCents: 0,
      blockerCount: 0,
      provisionalLotsCount: 0,
      appliedCostCount: 0,
      cancellationEvidence: {
        receivingHistory: false,
        inventoryHistory: false,
        finalizedCostHistory: false,
        invoiceHistory: false,
      },
    });

    expect(state.transitStage).toBe("customs_clearance");
    expect(state.capabilities.canAdvanceTransit).toBe(true);
    expect(state.capabilities.canCreateReceipt).toBe(true);
    expect(state.capabilities.canEditLinesDirectly).toBe(true);
    expect(state.capabilities.canCancel).toBe(true);
  });

  it("locks direct line edits on a received delivered shipment (#S260929002035) so dimension fixes route to audited measurement correction", () => {
    const state = deriveShipmentOperationalState({
      shipmentStatus: "delivered",
      receivingInput: {
        shipmentStatus: "delivered",
        expectedBaseUnits: 200_000,
        positiveLineCount: 1,
        distinctPoCount: 1,
        receipts: [
          {
            id: 301,
            receiptNumber: "RCV-20261019-001",
            purchaseOrderId: 120,
            poNumber: "PO-20260903-001",
            status: "closed",
            expectedBaseUnits: 200_000,
            receivedBaseUnits: 200_000,
            lineCount: 1,
            putawayComplete: true,
            closedDate: "2026-10-19T18:00:00.000Z",
            createdAt: "2026-10-19T14:00:00.000Z",
          },
        ],
      },
      effectiveCostCents: 132_366,
      blockerCount: 1,
      provisionalLotsCount: 0,
      appliedCostCount: 0,
      cancellationEvidence: {
        receivingHistory: true,
        inventoryHistory: true,
        finalizedCostHistory: false,
        invoiceHistory: false,
      },
      hasProtectedLineHistory: true,
    });

    expect(state.receiving.state).toBe("received");
    expect(state.costing.state).toBe("blocked");
    expect(state.capabilities.canEditLinesDirectly).toBe(false);
    expect(state.capabilities.canCloseShipment).toBe(true);
  });
});
