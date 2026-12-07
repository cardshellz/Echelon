import {
  shipmentListReceivingSummarySchema,
  shipmentOperationalStateSchema,
  type ShipmentCostingState,
  type ShipmentLinkedReceipt,
  type ShipmentListReceivingSummary,
  type ShipmentOperationalState,
  type ShipmentReceivingState,
  type ShipmentTransitStage,
} from "@shared/procurement/shipment-operational-state";
import { RECEIVABLE_SHIPMENT_STATUSES } from "./receiving-close-integrity.domain";
import {
  shipmentCancellationBlockers,
  type ShipmentCancellationEvidence,
} from "./shipment-cancellation";

const ACTIVE_RECEIPT_STATUSES = new Set(["draft", "open", "receiving"]);
const ARRIVED_SHIPMENT_STATUSES = new Set(["delivered", "costing", "closed"]);
const ADVANCEABLE_TRANSIT_STATUSES = new Set([
  "draft",
  "booked",
  "in_transit",
  "at_port",
  "customs_clearance",
]);

export interface ShipmentReceivingEvidenceInput {
  shipmentStatus: string;
  expectedBaseUnits: number;
  positiveLineCount: number;
  distinctPoCount: number;
  receipts: readonly ShipmentLinkedReceipt[];
}

export function deriveShipmentTransitStage(
  shipmentStatus: string,
  hasClosedReceipts: boolean,
): ShipmentTransitStage {
  if (shipmentStatus === "cancelled") return "cancelled";
  if (
    shipmentStatus === "draft" ||
    shipmentStatus === "booked" ||
    shipmentStatus === "in_transit" ||
    shipmentStatus === "at_port" ||
    shipmentStatus === "customs_clearance"
  ) {
    return hasClosedReceipts ? "arrived" : shipmentStatus;
  }
  return "arrived";
}

export function deriveShipmentReceivingProjection(input: ShipmentReceivingEvidenceInput): {
  summary: ShipmentListReceivingSummary;
  detail: ShipmentOperationalState["receiving"];
} {
  const expectedBaseUnits = Math.max(0, Math.trunc(input.expectedBaseUnits));
  const activeReceipts = input.receipts.filter((r) => ACTIVE_RECEIPT_STATUSES.has(r.status));
  const closedReceipts = input.receipts.filter(
    (r) => r.status === "closed" && r.receivedBaseUnits > 0,
  );
  const receivedBaseUnits = closedReceipts.reduce(
    (sum, r) => sum + Math.max(0, Math.trunc(r.receivedBaseUnits)),
    0,
  );
  const remainingBaseUnits = Math.max(0, expectedBaseUnits - receivedBaseUnits);
  const putawayComplete =
    closedReceipts.length > 0 &&
    remainingBaseUnits === 0 &&
    closedReceipts.every((r) => r.putawayComplete);

  let state: ShipmentReceivingState = "not_started";
  if (activeReceipts.length > 0) {
    state = "in_progress";
  } else if (expectedBaseUnits > 0 && remainingBaseUnits === 0 && receivedBaseUnits > 0) {
    state = "received";
  } else if (receivedBaseUnits > 0 && remainingBaseUnits > 0) {
    state = "partially_received";
  }

  const activeReceipt = activeReceipts[0] ?? null;
  const primaryReceipt = activeReceipt ?? closedReceipts[0] ?? input.receipts[0] ?? null;
  const isReceivableStatus = RECEIVABLE_SHIPMENT_STATUSES.has(input.shipmentStatus);
  const singlePoBlockedByActive =
    activeReceipts.length > 0 && Math.max(1, input.distinctPoCount) <= activeReceipts.length;

  let canCreateReceipt = false;
  let blockedReason: string | null = null;

  if (input.shipmentStatus === "cancelled") {
    blockedReason = "Shipment is cancelled.";
  } else if (input.positiveLineCount <= 0 || expectedBaseUnits <= 0) {
    blockedReason = "Shipment has no positive-quantity lines to receive.";
  } else if (remainingBaseUnits === 0 && receivedBaseUnits > 0) {
    blockedReason = primaryReceipt
      ? `All ${expectedBaseUnits.toLocaleString("en-US")} shipped units have already been received on ${primaryReceipt.receiptNumber}.`
      : `All ${expectedBaseUnits.toLocaleString("en-US")} shipped units have already been received.`;
  } else if (singlePoBlockedByActive && activeReceipt) {
    blockedReason = `Receipt ${activeReceipt.receiptNumber} is already open at the dock.`;
  } else if (!isReceivableStatus) {
    blockedReason = `Advance shipment to At Port, Customs Clearance, or Delivered before creating a dock receipt.`;
  } else {
    canCreateReceipt = true;
  }

  const summary = shipmentListReceivingSummarySchema.parse({
    state,
    expectedBaseUnits,
    receivedBaseUnits,
    remainingBaseUnits,
    receiptCount: input.receipts.length,
    closedReceiptCount: closedReceipts.length,
    primaryReceiptId: primaryReceipt?.id ?? null,
    primaryReceiptNumber: primaryReceipt?.receiptNumber ?? null,
    activeReceiptId: activeReceipt?.id ?? null,
    activeReceiptNumber: activeReceipt?.receiptNumber ?? null,
    putawayComplete,
  });

  const detail: ShipmentOperationalState["receiving"] = {
    state,
    expectedBaseUnits,
    receivedBaseUnits,
    remainingBaseUnits,
    putawayComplete,
    receipts: [...input.receipts],
    activeReceiptId: activeReceipt?.id ?? null,
    activeReceiptNumber: activeReceipt?.receiptNumber ?? null,
    canCreateReceipt,
    blockedReason,
  };

  return { summary, detail };
}

export function deriveShipmentOperationalState(params: {
  shipmentStatus: string;
  receivingInput: ShipmentReceivingEvidenceInput;
  effectiveCostCents: number;
  blockerCount: number;
  provisionalLotsCount: number;
  appliedCostCount: number;
  cancellationEvidence: ShipmentCancellationEvidence;
  hasProtectedLineHistory?: boolean;
}): ShipmentOperationalState {
  const { detail: receiving } = deriveShipmentReceivingProjection(params.receivingInput);
  const hasClosedReceipts = receiving.receivedBaseUnits > 0;
  const transitStage = deriveShipmentTransitStage(params.shipmentStatus, hasClosedReceipts);

  let costingState: ShipmentCostingState = "not_started";
  if (params.shipmentStatus === "closed") {
    costingState = "finalized_closed";
  } else if (params.blockerCount > 0) {
    costingState = "blocked";
  } else if (params.effectiveCostCents === 0) {
    costingState = ARRIVED_SHIPMENT_STATUSES.has(params.shipmentStatus) || hasClosedReceipts
      ? "no_charges"
      : "not_started";
  } else if (params.appliedCostCount > 0 && hasClosedReceipts) {
    costingState = "provisional_live";
  } else {
    costingState = "unapplied";
  }

  const cancelBlockers =
    params.shipmentStatus === "closed" || params.shipmentStatus === "cancelled"
      ? ["terminalStatus"]
      : shipmentCancellationBlockers(params.cancellationEvidence);

  const hasAnyReceiptRecord = receiving.receipts.length > 0 || params.cancellationEvidence.receivingHistory;
  const hasProtectedLines =
    params.hasProtectedLineHistory ??
    (hasAnyReceiptRecord || params.cancellationEvidence.inventoryHistory);
  const canCloseShipment =
    params.shipmentStatus !== "closed" &&
    params.shipmentStatus !== "cancelled" &&
    (params.shipmentStatus === "costing" || params.shipmentStatus === "delivered") &&
    receiving.state !== "not_started" &&
    receiving.state !== "in_progress";

  return shipmentOperationalStateSchema.parse({
    transitStage,
    receiving,
    costing: {
      state: costingState,
      effectiveCostCents: params.effectiveCostCents,
      blockerCount: params.blockerCount,
      provisionalLotsCount: Math.max(0, Math.trunc(params.provisionalLotsCount)),
    },
    capabilities: {
      canAdvanceTransit:
        ADVANCEABLE_TRANSIT_STATUSES.has(params.shipmentStatus) && !hasClosedReceipts,
      canCreateReceipt: receiving.canCreateReceipt,
      canOpenActiveReceipt: receiving.activeReceiptId !== null,
      canEditLinesDirectly:
        !hasProtectedLines &&
        params.shipmentStatus !== "closed" &&
        params.shipmentStatus !== "cancelled",
      canApplyProvisionalCosts:
        params.shipmentStatus !== "closed" &&
        params.shipmentStatus !== "cancelled" &&
        hasClosedReceipts &&
        params.effectiveCostCents > 0 &&
        params.blockerCount === 0 &&
        costingState !== "provisional_live",
      canCloseShipment,
      canReopenCosting: params.shipmentStatus === "closed",
      canCancel: cancelBlockers.length === 0,
      cancelBlockedReasons: cancelBlockers,
    },
  });
}
