import type {
  ReceiptReconciliationResult,
  ReceivingReconciliationLine,
} from "./purchase-order-receipt-reconciliation.service";
import type { ReceivingIntegrityTransaction } from "../infrastructure/receiving-close-integrity.repository";
import { logger } from "../../../platform/observability/logger";

export type ReceivingOrchestrationPurchasing = {
  onReceivingOrderClosed(
    receivingOrderId: number,
    receivingLines: ReceivingReconciliationLine[],
    userId?: string | null,
  ): Promise<ReceiptReconciliationResult | void>;
  onReceivingOrderClosedInTransaction?(
    receivingOrderId: number,
    receivingLines: ReceivingReconciliationLine[],
    userId: string | null | undefined,
    executor: ReceivingIntegrityTransaction,
    recordedAt: Date,
  ): Promise<ReceiptReconciliationResult>;
  afterReceivingOrderClosed?(result: ReceiptReconciliationResult): Promise<void>;
};

export type ReceivingCloseReconciliationResult = ReceiptReconciliationResult & {
  required: true;
  expectedReceiptLines: number;
  purchaseOrders?: ReceivingCloseReconciliationResult[];
};

export type ReceivingCloseReconciliationSkipped = {
  required: false;
  reason: "not_po_linked" | "no_received_lines";
};

export type ReceivingCloseReconciliation =
  | ReceivingCloseReconciliationResult
  | ReceivingCloseReconciliationSkipped;

/** Aggregate only after each owner has reconciled its own exact sources. */
export function summarizePurchaseReconciliation(results: ReceivingCloseReconciliation[]): ReceivingCloseReconciliation {
  if (results.length === 1) return results[0];
  const purchaseOrders = results.filter((result): result is ReceivingCloseReconciliationResult => result.required);
  if (!purchaseOrders.length) return { required: false, reason: "no_received_lines" };
  return {
    required: true, purchaseOrderId: null, purchaseOrders, issues: [],
    expectedReceiptLines: purchaseOrders.reduce((sum, row) => sum + row.expectedReceiptLines, 0),
    appliedLines: purchaseOrders.reduce((sum, row) => sum + row.appliedLines, 0),
    existingReceiptLines: purchaseOrders.reduce((sum, row) => sum + row.existingReceiptLines, 0),
    skippedLines: 0,
    autoMatchedLines: purchaseOrders.reduce((sum, row) => sum + row.autoMatchedLines, 0),
  };
}

export type ReceivingReconciliationFailureInput = {
  purchaseOrderId: number;
  receivingOrderId: number;
  userId?: string | null;
  message: string;
  details?: Record<string, unknown>;
};

export type ReceivingReconciliationFailureReporter = (
  input: ReceivingReconciliationFailureInput,
) => Promise<unknown>;

export class ReceivingOrchestrationError extends Error {
  statusCode = 409;

  constructor(message: string, public details?: Record<string, unknown>) {
    super(message);
    this.name = "ReceivingOrchestrationError";
  }
}

export function buildPoReconciliationLines(lines: any[]): ReceivingReconciliationLine[] {
  return lines.map((line: any) => ({
    receivingLineId: line.id,
    ...(line.openObligationPieces == null ? {} : { openObligationPieces: line.openObligationPieces }),
    purchaseOrderLineId: line.purchaseOrderLineId || undefined,
    receivedQty: line.receivedQty || 0,
    damagedQty: line.damagedQty || 0,
    unitCost: line.unitCost ?? undefined,
    unitCostMills: line.unitCostMills ?? undefined,
  }));
}

export async function reconcileLinkedPurchaseOrder(params: {
  receivingOrderId: number;
  receivingOrder: Record<string, any>;
  receivingLines: any[];
  purchasing: ReceivingOrchestrationPurchasing | null;
  userId?: string | null;
  recordReconciliationFailure?: ReceivingReconciliationFailureReporter | null;
  transaction?: { executor: ReceivingIntegrityTransaction; recordedAt: Date };
}): Promise<ReceivingCloseReconciliation> {
  const {
    receivingOrderId,
    receivingOrder,
    receivingLines,
    purchasing,
    userId,
    recordReconciliationFailure,
  } = params;
  if (!receivingOrder.purchaseOrderId) {
    return { required: false, reason: "not_po_linked" };
  }
  if (!purchasing) {
    return await failReconciliation({
      receivingOrderId,
      purchaseOrderId: receivingOrder.purchaseOrderId,
      message: "PO reconciliation service is unavailable for this receiving close.",
      userId,
      details: { reason: "purchasing_unavailable" },
      recordReconciliationFailure: params.transaction ? null : recordReconciliationFailure,
    });
  }

  const reconciliationLines = buildPoReconciliationLines(receivingLines).filter(
    (line) => (line.receivedQty || 0) > 0 || (line.damagedQty || 0) > 0,
  );
  if (reconciliationLines.length === 0) {
    return { required: false, reason: "no_received_lines" };
  }

  let result: ReceiptReconciliationResult | void;
  try {
    if (params.transaction) {
      if (!purchasing.onReceivingOrderClosedInTransaction) {
        throw new Error("Transactional PO receipt reconciliation is unavailable.");
      }
      result = await purchasing.onReceivingOrderClosedInTransaction(receivingOrderId, reconciliationLines,
        userId, params.transaction.executor, params.transaction.recordedAt);
    } else {
      result = await purchasing.onReceivingOrderClosed(receivingOrderId, reconciliationLines, userId);
    }
  } catch (error: any) {
    return await failReconciliation({
      receivingOrderId,
      purchaseOrderId: receivingOrder.purchaseOrderId,
      message: error?.message || "PO reconciliation failed for this receiving close.",
      userId,
      details: {
        expectedReceiptLines: reconciliationLines.length,
        errorName: error?.name,
        cause: error?.message,
      },
      recordReconciliationFailure: params.transaction ? null : recordReconciliationFailure,
    });
  }

  if (!result) {
    return await failReconciliation({
      receivingOrderId,
      purchaseOrderId: receivingOrder.purchaseOrderId,
      message: "PO reconciliation did not return a result for this receiving close.",
      userId,
      details: { expectedReceiptLines: reconciliationLines.length },
      recordReconciliationFailure: params.transaction ? null : recordReconciliationFailure,
    });
  }

  const reconciledLines = result.appliedLines + result.existingReceiptLines;
  if (result.skippedLines > 0 || result.issues.length > 0 || reconciledLines < reconciliationLines.length) {
    return await failReconciliation({
      receivingOrderId,
      purchaseOrderId: receivingOrder.purchaseOrderId,
      message: "PO reconciliation is incomplete for this receiving close.",
      userId,
      details: {
        expectedReceiptLines: reconciliationLines.length,
        reconciledLines,
        reconciliation: result,
      },
      recordReconciliationFailure: params.transaction ? null : recordReconciliationFailure,
    });
  }

  return {
    ...result,
    required: true,
    expectedReceiptLines: reconciliationLines.length,
  };
}

async function failReconciliation(params: {
  receivingOrderId: number;
  purchaseOrderId: number;
  message: string;
  userId?: string | null;
  details?: Record<string, unknown>;
  recordReconciliationFailure?: ReceivingReconciliationFailureReporter | null;
}): Promise<never> {
  const details = {
    receivingOrderId: params.receivingOrderId,
    purchaseOrderId: params.purchaseOrderId,
    ...(params.details ?? {}),
  };

  if (params.recordReconciliationFailure) {
    try {
      await params.recordReconciliationFailure({
        purchaseOrderId: params.purchaseOrderId,
        receivingOrderId: params.receivingOrderId,
        userId: params.userId,
        message: params.message,
        details,
      });
    } catch (error) {
      logger.warn("procurement.receiving_orchestration_service", { message: `[Receiving] Failed to record PO reconciliation exception for receiving order ${params.receivingOrderId}:`, error: error });
    }
  }

  throw new ReceivingOrchestrationError(params.message, details);
}
