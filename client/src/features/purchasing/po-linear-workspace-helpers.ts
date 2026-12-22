import { readIntegerCents } from "@shared/money-read";
import { formatIntegerCents } from "@shared/utils/format-integer-cents";

export type ShipmentTransitionEndpoint =
  | "book"
  | "in-transit"
  | "at-port"
  | "customs-clearance"
  | "delivered";

/**
 * Returns the ordered sequence of POST endpoints on `/api/inbound-shipments/:id/<step>`
 * needed to fast-forward a shipment from its current status straight to `delivered`.
 * Uses the direct `in_transit -> delivered` transition allowed by the server state machine.
 */
export function computeShipmentDeliverySteps(
  currentStatus: string | null | undefined,
): ShipmentTransitionEndpoint[] {
  switch (currentStatus) {
    case "draft":
      return ["book", "in-transit", "delivered"];
    case "booked":
      return ["in-transit", "delivered"];
    case "in_transit":
      return ["delivered"];
    case "at_port":
      return ["customs-clearance", "delivered"];
    case "customs_clearance":
      return ["delivered"];
    default:
      return [];
  }
}

export type PoLinearStageState = "done" | "current" | "attention" | "upcoming";

export interface PoLinearStageSummary {
  id: "order" | "bills" | "shipping" | "receiving" | "cogs";
  stepNumber: 1 | 2 | 3 | 4 | 5;
  title: string;
  state: PoLinearStageState;
  badgeLabel: string;
}

export interface ComputePoLinearStagesInput {
  poStatus: string | null | undefined;
  physicalStatus: string | null | undefined;
  linesCount: number;
  totalOrderedPieces: number;
  totalReceivedPieces: number;
  linkedShipmentsCount: number;
  allShipmentsDeliveredOrLater: boolean;
  financialCompletionSupported: boolean;
  financialReviewRequired: boolean;
  linkedInvoicesCount: number;
  inventoryCostingStatus: string | null | undefined;
  costReviewLinesCount: number;
  unallocatedChargeCount: number;
}

function badgeForState(state: PoLinearStageState): string {
  switch (state) {
    case "done":
      return "Complete";
    case "current":
      return "Next Step";
    case "attention":
      return "Needs Review";
    case "upcoming":
      return "Upcoming";
  }
}

export function computePoLinearStageStates(
  input: ComputePoLinearStagesInput,
): PoLinearStageSummary[] {
  const status = input.poStatus ?? "draft";
  const phys = input.physicalStatus ?? "draft";
  const orderPlaced =
    ["placed", "sent", "acknowledged", "shipped", "in_transit", "arrived", "receiving", "received", "short_closed"].includes(phys) ||
    ["placed", "sent", "acknowledged", "partially_received", "received", "closed"].includes(status);

  // 1. Order & Quote
  const orderState: PoLinearStageState =
    input.linesCount === 0 && !orderPlaced
      ? "attention"
      : orderPlaced
        ? "done"
        : "current";

  // 2. Bills & Payments
  const billsState: PoLinearStageState = input.financialReviewRequired
    ? "attention"
    : input.financialCompletionSupported
      ? "done"
      : orderPlaced || input.linkedInvoicesCount > 0
        ? "current"
        : "upcoming";

  // 3. Shipping & Customs
  const goodsAtOrPastDock = ["arrived", "receiving", "received", "short_closed"].includes(phys) ||
    ["partially_received", "received", "closed"].includes(status) ||
    (input.linkedShipmentsCount > 0 && input.allShipmentsDeliveredOrLater);
  const shippingState: PoLinearStageState = goodsAtOrPastDock
    ? "done"
    : orderPlaced
      ? "current"
      : "upcoming";

  // 4. Dock Receiving
  const fullyReceived =
    phys === "received" ||
    phys === "short_closed" ||
    status === "received" ||
    status === "closed" ||
    (input.totalOrderedPieces > 0 && input.totalReceivedPieces >= input.totalOrderedPieces && orderPlaced);
  const receivingState: PoLinearStageState = fullyReceived
    ? "done"
    : goodsAtOrPastDock || input.totalReceivedPieces > 0
      ? "current"
      : "upcoming";

  // 5. Landed COGS
  const cogsNeedsAttention =
    input.costReviewLinesCount > 0 ||
    input.unallocatedChargeCount > 0 ||
    input.inventoryCostingStatus === "review_required";
  const cogsApplied =
    input.inventoryCostingStatus === "applied" ||
    (fullyReceived && input.inventoryCostingStatus === "no_costs" && !cogsNeedsAttention);
  const cogsState: PoLinearStageState = cogsNeedsAttention
    ? "attention"
    : cogsApplied
      ? "done"
      : input.totalReceivedPieces > 0 || input.linkedShipmentsCount > 0
        ? "current"
        : "upcoming";

  const stages: Array<Omit<PoLinearStageSummary, "badgeLabel">> = [
    { id: "order", stepNumber: 1, title: "Order & Quote", state: orderState },
    { id: "bills", stepNumber: 2, title: "Bills & Payments", state: billsState },
    { id: "shipping", stepNumber: 3, title: "Shipping & Customs", state: shippingState },
    { id: "receiving", stepNumber: 4, title: "Dock Receiving", state: receivingState },
    { id: "cogs", stepNumber: 5, title: "Landed COGS", state: cogsState },
  ];

  return stages.map((s) => ({ ...s, badgeLabel: badgeForState(s.state) }));
}

export type InvoiceSchedulePreset = "full" | "deposit_30" | "deposit_50" | "balance_70";

export function buildInvoiceSchedulePresetNote(
  preset: InvoiceSchedulePreset,
  poNumber: string,
  poTotalCents: number | null | undefined,
  currency = "USD",
): { label: string; targetCents: number; note: string } {
  const safeTotal = readIntegerCents(poTotalCents, "purchase order total");
  // Round a half-cent up once. The balance is the exact complement of the deposit.
  const deposit = (percent: number) => Number((BigInt(safeTotal) * BigInt(percent) + BigInt(50)) / BigInt(100));
  switch (preset) {
    case "deposit_30": {
      const targetCents = deposit(30);
      return {
        label: "30% Deposit",
        targetCents,
        note: `30% deposit schedule (${formatIntegerCents(targetCents, currency)} of ${formatIntegerCents(safeTotal, currency)}) for ${poNumber}`,
      };
    }
    case "deposit_50": {
      const targetCents = deposit(50);
      return {
        label: "50% Deposit",
        targetCents,
        note: `50% deposit schedule (${formatIntegerCents(targetCents, currency)} of ${formatIntegerCents(safeTotal, currency)}) for ${poNumber}`,
      };
    }
    case "balance_70": {
      const deposit30 = deposit(30);
      const targetCents = Math.max(0, safeTotal - deposit30);
      return {
        label: "70% Balance",
        targetCents,
        note: `70% balance schedule (${formatIntegerCents(targetCents, currency)} remaining of ${formatIntegerCents(safeTotal, currency)}) for ${poNumber}`,
      };
    }
    case "full":
    default:
      return {
        label: "100% Full PO",
        targetCents: safeTotal,
        note: "",
      };
  }
}

export interface SnapshotReceiptSummary {
  id: number;
  number: string;
  status: string;
  purchaseId?: number | null;
  shipmentId?: number | null;
}

/**
 * Filters a `RelationshipSnapshot.receipts` list down to ONLY receipts that actually
 * belong to `purchaseOrderId` (or contain receiving lines for one of its PO lines).
 * Prevents sibling-PO receipts on a shared multi-PO container from leaking onto this PO's
 * Stage 4 Dock Receiving card.
 */
export function filterReceiptsForPurchaseOrder<T extends SnapshotReceiptSummary>(params: {
  purchaseOrderId: number;
  poLineIds: readonly number[];
  snapshot:
    | {
        receipts: readonly T[];
        purchaseLines?: ReadonlyArray<{ id: number; purchaseId: number }>;
        receiptLines?: ReadonlyArray<{ receiptId: number; purchaseLineId: number | null }>;
      }
    | null
    | undefined;
}): T[] {
  const { purchaseOrderId, poLineIds, snapshot } = params;
  if (!snapshot) return [];

  const ownedLineIds = new Set<number>(poLineIds);
  for (const pl of snapshot.purchaseLines ?? []) {
    if (pl.purchaseId === purchaseOrderId) {
      ownedLineIds.add(pl.id);
    }
  }

  const linesByReceipt = new Map<number, Array<{ purchaseLineId: number | null }>>();
  for (const rl of snapshot.receiptLines ?? []) {
    const bucket = linesByReceipt.get(rl.receiptId);
    if (bucket) {
      bucket.push(rl);
    } else {
      linesByReceipt.set(rl.receiptId, [rl]);
    }
  }

  return snapshot.receipts.filter((receipt) => {
    const rLines = linesByReceipt.get(receipt.id);
    if (rLines && rLines.length > 0) {
      return rLines.some(
        (rl) =>
          (rl.purchaseLineId !== null && ownedLineIds.has(rl.purchaseLineId)) ||
          (rl.purchaseLineId === null && receipt.purchaseId === purchaseOrderId),
      );
    }
    return receipt.purchaseId === purchaseOrderId;
  });
}

export interface PoLineReceivingStatusItem {
  id: number;
  label: string;
  orderedPieces: number;
  receivedPieces: number;
  remainingPieces: number;
  shippedPieces: number;
}

export interface PoLineReceivingBreakdown {
  totalActiveLines: number;
  completedLines: number;
  openLines: PoLineReceivingStatusItem[];
}

export function summarizePoLineReceiving(
  lines: ReadonlyArray<{
    id: number;
    sku?: string | null;
    productName?: string | null;
    description?: string | null;
    orderQty?: number | null;
    receivedQty?: number | null;
    cancelledQty?: number | null;
    status?: string | null;
  }>,
  shippingByLine: ReadonlyMap<
    number,
    {
      line: {
        orderedPieces?: number | null;
        receivedPieces?: number | null;
        cancelledPieces?: number | null;
      };
      shippedPieces?: number | null;
    }
  >,
): PoLineReceivingBreakdown {
  let totalActiveLines = 0;
  let completedLines = 0;
  const openLines: PoLineReceivingStatusItem[] = [];

  for (const line of lines) {
    if (line.status === "cancelled") continue;
    const shipInfo = shippingByLine.get(line.id);
    const ordered = Math.max(0, Math.trunc(Number(shipInfo?.line.orderedPieces ?? line.orderQty) || 0));
    const cancelled = Math.max(0, Math.trunc(Number(shipInfo?.line.cancelledPieces ?? line.cancelledQty) || 0));
    const effectiveOrdered = Math.max(0, ordered - cancelled);
    if (effectiveOrdered <= 0) continue;

    totalActiveLines += 1;
    const received = Math.max(0, Math.trunc(Number(shipInfo?.line.receivedPieces ?? line.receivedQty) || 0));
    const shipped = Math.max(0, Math.trunc(Number(shipInfo?.shippedPieces ?? 0) || 0));
    if (received >= effectiveOrdered) {
      completedLines += 1;
    } else {
      openLines.push({
        id: line.id,
        label: (line.sku && line.sku.trim()) || (line.productName && line.productName.trim()) || (line.description && line.description.trim()) || `Line #${line.id}`,
        orderedPieces: effectiveOrdered,
        receivedPieces: received,
        remainingPieces: effectiveOrdered - received,
        shippedPieces: shipped,
      });
    }
  }

  return { totalActiveLines, completedLines, openLines };
}
