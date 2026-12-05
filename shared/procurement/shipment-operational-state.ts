import { z } from "zod";

const positiveId = z.number().int().positive().max(2_147_483_647);
const nonNegativeInt = z.number().int().nonnegative().safe();

export const SHIPMENT_TRANSIT_STAGES = [
  "draft",
  "booked",
  "in_transit",
  "at_port",
  "customs_clearance",
  "arrived",
  "cancelled",
] as const;
export type ShipmentTransitStage = (typeof SHIPMENT_TRANSIT_STAGES)[number];

export const SHIPMENT_RECEIVING_STATES = [
  "not_started",
  "in_progress",
  "partially_received",
  "received",
  "custody_hold",
] as const;
export type ShipmentReceivingState = (typeof SHIPMENT_RECEIVING_STATES)[number];

export const SHIPMENT_COSTING_STATES = [
  "not_started",
  "no_charges",
  "blocked",
  "unapplied",
  "provisional_live",
  "finalized_closed",
] as const;
export type ShipmentCostingState = (typeof SHIPMENT_COSTING_STATES)[number];

export const shipmentLinkedReceiptSchema = z
  .object({
    id: positiveId,
    receiptNumber: z.string().min(1),
    purchaseOrderId: positiveId.nullable(),
    poNumber: z.string().nullable(),
    status: z.string().min(1),
    expectedBaseUnits: nonNegativeInt,
    receivedBaseUnits: nonNegativeInt,
    lineCount: nonNegativeInt,
    putawayComplete: z.boolean(),
    closedDate: z.string().nullable(),
    createdAt: z.string().nullable(),
  })
  .strict();
export type ShipmentLinkedReceipt = z.infer<typeof shipmentLinkedReceiptSchema>;

export const shipmentListReceivingSummarySchema = z
  .object({
    state: z.enum(SHIPMENT_RECEIVING_STATES),
    expectedBaseUnits: nonNegativeInt,
    receivedBaseUnits: nonNegativeInt,
    remainingBaseUnits: nonNegativeInt,
    receiptCount: nonNegativeInt,
    closedReceiptCount: nonNegativeInt,
    primaryReceiptId: positiveId.nullable(),
    primaryReceiptNumber: z.string().nullable(),
    activeReceiptId: positiveId.nullable(),
    activeReceiptNumber: z.string().nullable(),
    putawayComplete: z.boolean(),
  })
  .strict();
export type ShipmentListReceivingSummary = z.infer<typeof shipmentListReceivingSummarySchema>;

export const shipmentOperationalStateSchema = z
  .object({
    transitStage: z.enum(SHIPMENT_TRANSIT_STAGES),
    receiving: z
      .object({
        state: z.enum(SHIPMENT_RECEIVING_STATES),
        expectedBaseUnits: nonNegativeInt,
        receivedBaseUnits: nonNegativeInt,
        remainingBaseUnits: nonNegativeInt,
        putawayComplete: z.boolean(),
        receipts: z.array(shipmentLinkedReceiptSchema),
        activeReceiptId: positiveId.nullable(),
        activeReceiptNumber: z.string().nullable(),
        canCreateReceipt: z.boolean(),
        blockedReason: z.string().nullable(),
      })
      .strict(),
    costing: z
      .object({
        state: z.enum(SHIPMENT_COSTING_STATES),
        effectiveCostCents: z.number().int().safe(),
        blockerCount: nonNegativeInt,
        provisionalLotsCount: nonNegativeInt,
      })
      .strict(),
    capabilities: z
      .object({
        canAdvanceTransit: z.boolean(),
        canCreateReceipt: z.boolean(),
        canOpenActiveReceipt: z.boolean(),
        canEditLinesDirectly: z.boolean(),
        canApplyProvisionalCosts: z.boolean(),
        canCloseShipment: z.boolean(),
        canReopenCosting: z.boolean(),
        canCancel: z.boolean(),
        cancelBlockedReasons: z.array(z.string()),
      })
      .strict(),
  })
  .strict();
export type ShipmentOperationalState = z.infer<typeof shipmentOperationalStateSchema>;
