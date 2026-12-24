import type { ReceivingLine, ReceivingOrder } from "@shared/schema";
import { readIntegerCents } from "@shared/money-read";
import { captureDocumentNumberTime } from "../../../platform/document-numbering/document-number";
import { readCommandAuthorityActor } from "../../identity";
import { recordReceivingEntryAudit, type ReceivingEntryTransaction } from "../infrastructure/receiving-entry.repository";
import { assertReceivingEntryAuthority } from "../domain/receiving-entry";
import type { ReceivingEntryCommand } from "@shared/procurement/receiving-entry-command";
import { receivingEntryLineFields } from "@shared/procurement/receiving-entry-command";
import { createHash } from "node:crypto";
import { readPurchaseAssignments } from "../infrastructure/purchase-receipt-assignments.repository";
import { outstandingAfterReceipt, reviewReceiptCounts } from "../domain/receipt-admission";
import { confirmedVariance, procurementVariancePolicy } from "../domain/procurement-variance-policy";
import { enqueueReceiptCostRequests, processReceiptCostRequests, readReceiptCostOutcome, type ReceiptCostReconciler } from "./receipt-cost-queue.service";
import { RECEIPT_COST_RECOVERY_ACTOR } from "../domain/receipt-cost-recovery.domain";
import { lockInventoryCostGraph } from "../../inventory/cost-evidence.repository.api";
import {
  readDefaultWarehouseReceivingDock,
  readReceivingLocationTypes,
  readReceivingSourceResolution,
  readReceivingCloseSources,
  readReceiptLineOwners,
  readCloseCustodyEvidence,
  validateReceivingLocations,
  type ReceivingIntegrityTransaction,
} from "../infrastructure/receiving-close-integrity.repository";
import {
  assertNoReceivingCustodyHistory, assertReceivingQuarantineLineEditable,
  readReceiptCustodyPresence, completeReceivingQuarantineAcceptances, lockPendingAcceptanceOrigin,
} from "../infrastructure/receiving-quarantine.repository";
import { lockReceivingCustodyFence } from "./receiving-custody-public";
import { assertShipmentReceiptCustodyAdmission } from "../infrastructure/shipment-receipt-custody.repository";
import { assertPoDirectReceiptCustodyAdmission, readPoDirectHeldPieces } from "../infrastructure/po-direct-receipt-custody.repository";
import { PoDirectCustodySourceError } from "../domain/po-direct-receipt-custody";
import { ShipmentReceiptCoverageError } from "./receiving-shipment-coverage";
import { insertAuditEventSql } from "../../../infrastructure/transactional-audit";
import { receivingQuarantineSourceVersion } from "./receiving-quarantine-receiving.port";
import { RECEIVING_DAMAGE_FILL_REVIEW_MESSAGE, ReceivingQuarantineError } from "../domain/receiving-quarantine";
import type {
  ReviewQuarantineIntakeInput, ReviewedQuarantineIntake, PrepareReceivingQuarantineAcceptanceInput,
  PreparedReceivingQuarantineAcceptance,
} from "./receiving-quarantine-receiving.port";
/**
 * Receiving service for Echelon WMS.
 *
 * Handles PO close (atomic inventory receipt via inventoryCore + channelSync),
 * bulk CSV import with fuzzy location matching, SKU hierarchy variant creation,
 * and receiving order state transitions.
 */

// ── Minimal dependency interfaces ───────────────────────────────────

type DrizzleDb = {
  execute: (query: any) => Promise<{ rows: any[] }>;
  transaction: <T>(fn: (tx: any) => Promise<T>) => Promise<T>;
};

// Import sql tagged template for raw queries
import { sql } from "drizzle-orm";
import { receivingLineStatus } from "../domain/receiving-line-status";
import { receivingImportRowSchema } from "@shared/procurement/receiving-import";
import { planReceivingImportIdentities } from "../domain/receiving-import-identity";
import { canonicalJson } from "@shared/utils/canonical-json";
import { convertReceiptCounts, receiptInteger, receivingUnitVersion, withReceivingUnitVersion } from "./receiving-unit-contract";
import { toBasePieces, UnitQuantityError } from "@shared/procurement/unit-quantity";
import { Decimal } from "decimal.js";
import { resolveReceiptCostEvidence } from "./receipt-cost-evidence.service";
import { recordShipmentCostRevisions } from "./shipment-cost-application.service";
import {
  millsToCents,
  centsToMills,
  dollarsToMills,
  perUnitMills,
} from "@shared/utils/money";
import {
  type ReceivingCloseReconciliation,
  type ReceivingReconciliationFailureReporter,
  type ReceivingOrchestrationPurchasing,
  reconcileLinkedPurchaseOrder,
  summarizePurchaseReconciliation,
} from "./receiving-orchestration.service";
import { logger } from "../../../platform/observability/logger";
import { emitWorkflowEvent, newWorkflowAttemptId } from "../../../platform/observability/workflow-events";
import type { ReceiptCostQueueResult } from "./receipt-cost-queue.service";

interface InventoryCore {
  receiveInventory(params: {
    productVariantId: number;
    warehouseLocationId: number;
    qty: number;
    referenceId: string;
    notes?: string;
    userId?: string;
    unitCostCents?: number;
    productCostCents?: number;
    packagingCostCents?: number;
    unitCostMills?: number;
    packagingCostMills?: number;
    landedCostMills?: number;
    unitsPerVariantSnapshot?: number;
    inboundShipmentLineId?: number;
    costRecordedAt?: Date;
    receivingOrderId?: number;
    receivingLineId?: number;
    purchaseOrderId?: number;
    purchaseOrderLineId?: number;
    inboundShipmentId?: number;
    costProvisional?: number;
    deferUntilCommit?: (effect: () => Promise<void>) => void;
  }, tx?: any): Promise<void>;
  adjustInventory(params: {
    productVariantId: number;
    warehouseLocationId: number;
    qtyDelta: number;
    reason: string;
    userId?: string;
  }): Promise<{ orphanedQty: number }>;
  withTx(tx: any): InventoryCore;
}

interface ChannelSync {
  queueSyncAfterInventoryChange(variantId: number): Promise<void>;
}

interface Purchasing extends ReceivingOrchestrationPurchasing {}

interface ShipmentTracking {
  getLandedCostForPoLine(purchaseOrderLineId: number): Promise<number | null>;
  getLandedCostMillsForPoLine?(purchaseOrderLineId: number): Promise<number | null>;
  syncReceivedShipmentLandedCosts?(shipmentId: number, actorId?: string): Promise<{
    synced: boolean;
    hasClosedReceipts: boolean;
    status: string;
    effectiveCostCents: number;
    blockerCount: number;
    lotsUpdated: number;
    issues: Array<{ severity: "blocker" | "warning"; code: string; message: string }>;
  }>;
}

// Spec D, Part 2: receive-time validation warnings. Evaluated after a
// successful close; the reporter persists them (PO exceptions pattern).
// Evaluation failures must never fail the close — warnings are advisory.
export interface ReceiveWarningEvaluator {
  evaluateOrder(receivingOrderId: number): Promise<Array<{
    kind: string;
    severity: "warn" | "error";
    receivingLineId: number;
    purchaseOrderLineId?: number;
    title: string;
    detail: string;
    payload: Record<string, unknown>;
  }>>;
}

export type ReceiveWarningReporter = (input: {
  receivingOrderId: number;
  purchaseOrderId: number | null;
  warnings: Array<{
    kind: string;
    severity: "warn" | "error";
    receivingLineId: number;
    purchaseOrderLineId?: number;
    title: string;
    detail: string;
    payload: Record<string, unknown>;
  }>;
  userId?: string | null;
}) => Promise<unknown>;

interface Storage {
  // Receiving orders
  getReceivingOrderById(id: number, tx?: any): Promise<any>;
  getReceivingLines(orderId: number, tx?: any): Promise<any[]>;
  generateReceiptNumber(tx: any, recordedAt?: Date): Promise<string>;
  createReceivingOrder(data: any, tx?: any): Promise<any>;
  getReceivingLineById(lineId: number, tx?: any): Promise<any>;
  createReceivingLine(data: any, tx?: any): Promise<any>;
  deleteReceivingLine(lineId: number, tx?: any): Promise<boolean>;
  deleteReceivingOrder(orderId: number, tx?: any): Promise<boolean>;
  updateReceivingOrder(id: number, updates: any, tx?: any): Promise<any>;
  updateReceivingLine(lineId: number, updates: any, tx?: any): Promise<any>;
  bulkCreateReceivingLines(lines: any[], tx?: any): Promise<any[]>;
  // PO line lookup — used to pull the 4-decimal unit_cost_mills when
  // stamping per-unit cost on lots/receipts, so receive-time precision
  // matches the PO line (spec 2026-04-22).
  getPurchaseOrderLineById?(id: number, tx?: any): Promise<any>;
  getVendorById(id: number): Promise<any>;
  // Inventory lookups
  getProductVariantBySku(sku: string): Promise<any>;
  getProductVariantById(id: number, tx?: any): Promise<any>;
  getProductVariantsByProductId(productId: number): Promise<any[]>;
  getAllProductVariants(): Promise<any[]>;
  getProductBySku(sku: string, tx?: any): Promise<any>;
  createProduct(data: any, tx?: any): Promise<any>;
  createProductVariant(data: any, tx?: any): Promise<any>;
  // Location lookups
  getAllWarehouseLocations(): Promise<any[]>;
  getAllProductLocations(): Promise<any[]>;
  // Products
  getAllProducts(): Promise<any[]>;
  // Settings
  getSetting(key: string): Promise<string | null>;
}

import { ReceivingError } from "../domain/receiving-error";
import { createDockPostingService } from "./dock-posting.service";
export { ReceivingError };

type CloseOptions = {
  allowOverReceipt?: boolean;
  reviewVersion?: string;
  expectedReviewVersion?: string;
  verifyLockedReview?: (review: Awaited<ReturnType<ReceivingService["reviewClose"]>>) => Promise<string>;
};

export class ReceivingReconciliationError extends ReceivingError {
  constructor(message: string, details?: any) {
    super(message, 409, details);
    this.name = "ReceivingReconciliationError";
  }
}

const RECEIVING_ORDER_EDITABLE_FIELDS = new Set([
  "warehouseId",
  "receivingLocationId",
  "expectedDate",
  "notes",
]);

const RECEIVING_ORDER_CREATE_FIELDS = new Set([
  "sourceType",
  "vendorId",
  "warehouseId",
  "poNumber",
  "asnNumber",
  "expectedDate",
  "notes",
]);

const RECEIVING_SOURCE_TYPES = new Set(["po", "asn", "blind", "initial_load"]);

const RECEIVING_LINE_EDITABLE_FIELDS = new Set([
  "sku",
  "productName",
  "expectedQty",
  "receivedQty",
  "damagedQty",
  "productVariantId",
  "productId",
  "barcode",
  "unitCost",
  "unitCostMills",
  "putawayLocationId",
  "notes",
]);

function assertOnlyAllowedFields(
  input: Record<string, unknown>,
  allowed: Set<string>,
  subject: string,
): void {
  const rejected = Object.keys(input).filter((key) => !allowed.has(key));
  if (rejected.length > 0) {
    throw new ReceivingError(
      `${subject} contains fields that cannot be changed: ${rejected.join(", ")}`,
      400,
      { code: "INVALID_RECEIVING_MUTATION_FIELDS", rejectedFields: rejected },
    );
  }
}

/** Include every persisted field: equal timestamps do not prove equal state. */
function receivingLinesSnapshot(lines: readonly { id: number }[]): string {
  return canonicalJson([...lines].sort((left, right) => left.id - right.id));
}

function requireNonNegativeInteger(value: unknown, field: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ReceivingError(`${field} must be a non-negative integer`, 400, {
      code: "INVALID_RECEIVING_QUANTITY",
      field,
      value,
    });
  }
  return parsed;
}

function normalizeOptionalPositiveId(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ReceivingError(`${field} must be a positive integer or null`, 400, {
      code: "INVALID_RECEIVING_REFERENCE",
      field,
      value,
    });
  }
  return parsed;
}

function normalizeOptionalString(value: unknown, field: string, maxLength?: number): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") {
    throw new ReceivingError(`${field} must be a string or null`, 400, {
      code: "INVALID_RECEIVING_TEXT",
      field,
      value,
    });
  }
  const normalized = value.trim();
  if (!normalized) return null;
  if (maxLength !== undefined && normalized.length > maxLength) {
    throw new ReceivingError(`${field} cannot exceed ${maxLength} characters`, 400, {
      code: "INVALID_RECEIVING_TEXT",
      field,
      maxLength,
    });
  }
  return normalized;
}

// ── Helper: resolve receiving-line unit cost (mills authoritative) ──

/**
 * Resolve a receiving line's per-unit cost to a (cents, mills) pair.
 *
 * Invariants (coding-standards.md Rule #3 — integer math only, no floats):
 *   * Mills is authoritative when present. Cents mirror is derived via
 *     `millsToCents` (half-up at the sub-cent boundary).
 *   * Never fabricates a value. Returns `{ cents: undefined, mills: undefined }`
 *     when no source is available, so the caller can decide whether to
 *     proceed (e.g. inventoryCore accepts undefined unitCostCents).
 *
 * Source priority:
 *   1. `line.unitCostMills` set on the receiving line → authoritative.
 *   2. `line.unitCost` (cents) set on the receiving line → derive mills
 *      exactly via `centsToMills` (1 cent = 100 mills, no rounding).
 *   3. Linked PO line (`purchase_order_lines`) — prefer `unitCostMills`,
 *      fall back to `unitCostCents`. Same derivation rules.
 *
 * Any thrown error from the storage lookup is swallowed and the pair
 * returns undefined/undefined so the caller can apply its own fallback
 * (landed cost, inventoryCore default). This matches the prior behavior.
 */
async function resolveReceivingLineCost(
  line: { unitCost?: number | null; unitCostMills?: number | null; purchaseOrderLineId?: number | null },
  storage: { getPurchaseOrderLineById?(id: number): Promise<any> },
): Promise<{ cents: number | undefined; mills: number | undefined; productCostCents?: number; packagingCostCents?: number }> {
  // 1. Explicit mills on the receiving line.
  if (
    typeof line.unitCostMills === "number" &&
    Number.isInteger(line.unitCostMills) &&
    line.unitCostMills >= 0
  ) {
    return { cents: millsToCents(line.unitCostMills), mills: line.unitCostMills };
  }

  // 2. Explicit cents on the receiving line — derive mills exactly.
  if (
    typeof line.unitCost === "number" &&
    Number.isInteger(line.unitCost) &&
    line.unitCost >= 0
  ) {
    return { cents: line.unitCost, mills: centsToMills(line.unitCost) };
  }

  // 3. Linked PO line — pull the 4-decimal mills (authoritative) or cents.
  //    Also extract per-unit product and packaging cost components so the
  //    lot can store them separately for full cost breakdown visibility.
  //    Defensive: only resolve against PRODUCT PO lines. Non-product lines
  //    (discount/fee/tax/rebate/adjustment, migration 0563) cannot be
  //    physically received; if a receipt line accidentally references one
  //    we'd rather return undefined and fall through to the caller's
  //    fallback than stamp bogus cost onto inventory.
  if (line.purchaseOrderLineId && typeof storage.getPurchaseOrderLineById === "function") {
    try {
      const poLine = await storage.getPurchaseOrderLineById(line.purchaseOrderLineId);
      if (poLine && ((poLine.lineType ?? "product") === "product")) {
        const qty = Number(poLine.orderQty) || 1;
        const productCostCents = qty > 0
          ? Math.round(readIntegerCents(poLine.totalProductCostCents ?? 0, "product cost", true) / qty)
          : 0;
        const packagingCostCents = qty > 0
          ? Math.round(readIntegerCents(poLine.packagingCostCents ?? 0, "packaging cost", true) / qty)
          : 0;

        if (
          typeof poLine.unitCostMills === "number" &&
          Number.isInteger(poLine.unitCostMills) &&
          poLine.unitCostMills >= 0
        ) {
          return {
            cents: millsToCents(poLine.unitCostMills),
            mills: poLine.unitCostMills,
            productCostCents,
            packagingCostCents,
          };
        }
        if (
          typeof poLine.unitCostCents === "number" &&
          Number.isInteger(poLine.unitCostCents) &&
          poLine.unitCostCents >= 0
        ) {
          return {
            cents: poLine.unitCostCents,
            mills: centsToMills(poLine.unitCostCents),
            productCostCents,
            packagingCostCents,
          };
        }
      }
    } catch {
      // Non-fatal — fall through so the caller can use its own fallback.
    }
  }

  return { cents: undefined, mills: undefined };
}

// Exported for unit tests.
export const __testing__ = { resolveReceivingLineCost };

// ── Helper: fuzzy location code matching ────────────────────────────

function normalizeLocationCode(input: string): string[] {
  const clean = input.trim().toUpperCase();
  const candidates = new Set<string>();
  candidates.add(clean);

  // Strip all hyphens
  candidates.add(clean.replace(/-/g, ""));

  // Zero-pad single-digit numeric segments
  const segments = clean.split("-");
  const padded = segments.map((seg) => {
    const num = parseInt(seg, 10);
    if (!isNaN(num) && seg === num.toString()) return num.toString().padStart(2, "0");
    return seg;
  });
  candidates.add(padded.join("-"));
  candidates.add(padded.join(""));

  // If no hyphens, insert at letter↔digit transitions: H6 → H-6, J1A → J-1-A
  if (!clean.includes("-")) {
    const withHyphens = clean
      .replace(/([A-Z])(\d)/g, "$1-$2")
      .replace(/(\d)([A-Z])/g, "$1-$2");
    candidates.add(withHyphens);
    // Also pad the hyphenated version
    const hSegments = withHyphens.split("-");
    const hPadded = hSegments.map((seg) => {
      const num = parseInt(seg, 10);
      if (!isNaN(num) && seg === num.toString()) return num.toString().padStart(2, "0");
      return seg;
    });
    candidates.add(hPadded.join("-"));
    candidates.add(hPadded.join(""));
  }

  return Array.from(candidates);
}

// ── Service class ───────────────────────────────────────────────────

export class ReceivingService {
  get dockPosting() { return createDockPostingService(this.db, this); }

  constructor(
    private db: DrizzleDb,
    private inventoryCore: InventoryCore,
    private channelSync: ChannelSync,
    private storage: Storage,
    private purchasing: Purchasing | null = null,
    private shipmentTracking: ShipmentTracking | null = null,
    private reconciliationFailureReporter: ReceivingReconciliationFailureReporter | null = null,
    private receiptCostReconciler: ReceiptCostReconciler | null = null,
    private receiveWarningEvaluator: ReceiveWarningEvaluator | null = null,
    private receiveWarningReporter: ReceiveWarningReporter | null = null,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private async lockReceivingOrder(tx: any, orderId: number): Promise<any> {
    const lockResult = await tx.execute(sql`
      SELECT id
      FROM procurement.receiving_orders
      WHERE id = ${orderId}
      FOR UPDATE
    `);
    if (!lockResult.rows?.[0]) {
      throw new ReceivingError("Receiving order not found", 404);
    }

    const order = await this.storage.getReceivingOrderById(orderId, tx);
    if (!order) {
      throw new ReceivingError("Receiving order not found", 404);
    }
    return order;
  }

  private assertReceivingOrderMutable(order: any): void {
    if (order.status === "closed" || order.status === "cancelled") {
      throw new ReceivingError(
        `Receiving order in '${order.status}' status is immutable`,
        409,
        { code: "RECEIVING_ORDER_IMMUTABLE", receivingOrderId: order.id, status: order.status },
      );
    }
  }

  private async lockReceivingLineAndOrder(tx: any, lineId: number): Promise<{ line: any; order: any }> {
    const identityResult = await tx.execute(sql`
      SELECT receiving_order_id
      FROM procurement.receiving_lines
      WHERE id = ${lineId}
    `);
    const receivingOrderId = Number(identityResult.rows?.[0]?.receiving_order_id);
    if (!Number.isInteger(receivingOrderId) || receivingOrderId <= 0) {
      throw new ReceivingError("Receiving line not found", 404);
    }

    const order = await this.lockReceivingOrder(tx, receivingOrderId);
    this.assertReceivingOrderMutable(order);
    if (order.purchaseOrderId) {
      await tx.execute(sql`SELECT id FROM procurement.purchase_orders WHERE id = ${order.purchaseOrderId} FOR UPDATE`);
      await tx.execute(sql`SELECT id FROM procurement.purchase_order_lines WHERE purchase_order_id = ${order.purchaseOrderId} ORDER BY id FOR UPDATE`);
    }
    const lineLockResult = await tx.execute(sql`
      SELECT id
      FROM procurement.receiving_lines
      WHERE id = ${lineId}
        AND receiving_order_id = ${receivingOrderId}
      FOR UPDATE
    `);
    if (!lineLockResult.rows?.[0]) {
      throw new ReceivingError("Receiving line not found", 404);
    }
    const line = await this.storage.getReceivingLineById(lineId, tx);
    if (!line) {
      throw new ReceivingError("Receiving line not found", 404);
    }
    return { line, order };
  }

  private async updateReceivingOrderTotals(orderId: number, tx: any): Promise<any[]> {
    const lines = await this.storage.getReceivingLines(orderId, tx);
    await this.storage.updateReceivingOrder(orderId, {
      expectedLineCount: lines.length,
      receivedLineCount: lines.filter((line: any) => (Number(line.receivedQty) || 0) > 0).length,
      expectedTotalUnits: lines.reduce(
        (sum: number, line: any) => sum + (Number(line.expectedQty) || 0),
        0,
      ),
      receivedTotalUnits: lines.reduce(
        (sum: number, line: any) => sum + (Number(line.receivedQty) || 0),
        0,
      ),
    }, tx);
    return lines;
  }

  private async reconcileLinkedPurchaseOrder(orderId: number, order: any, lines: any[], userId?: string | null,
    transaction?: { executor: ReceivingIntegrityTransaction; recordedAt: Date }) {
    return await reconcileLinkedPurchaseOrder({
      receivingOrderId: orderId,
      receivingOrder: order,
      receivingLines: lines,
      purchasing: this.purchasing,
      userId,
      recordReconciliationFailure: this.reconciliationFailureReporter,
      transaction,
    });
  }

  private async validateLocations(
    tx: ReceivingIntegrityTransaction,
    order: { id: number; warehouseId?: number | null; receivingLocationId?: number | null },
    lines: readonly { id?: number; putawayLocationId?: number | null }[],
    options?: { allowQuarantine?: boolean; includeOrderReceivingLocation?: boolean; lock?: boolean },
  ): Promise<void> {
    const references = lines.filter((line) => line.putawayLocationId != null)
      .map((line) => ({ receivingLineId: line.id, locationId: line.putawayLocationId! }));
    const includeOrderLoc = options?.includeOrderReceivingLocation !== false;
    await validateReceivingLocations(tx, {
      receivingOrderId: order.id,
      warehouseId: order.warehouseId ?? null,
      references: [
        ...references,
        ...(includeOrderLoc && order.receivingLocationId ? [{ locationId: order.receivingLocationId }] : []),
      ],
      allowQuarantine: options?.allowQuarantine,
    }, options?.lock);
  }

  private buildCloseResult(
    order: any,
    lines: any[],
    putawayLocationIds?: number[],
    poReconciliation?: ReceivingCloseReconciliation,
    extra?: {
      dockStagedCount?: number;
      expressPutawayVariantIds?: number[];
      expressPutawayProductIds?: number[];
    },
  ) {
    const receivedLines = lines.filter((line: any) => (line.receivedQty || 0) > 0);
    const locationIds = putawayLocationIds ?? Array.from(new Set(
      receivedLines
        .map((line: any) => line.putawayLocationId)
        .filter((id: any) => typeof id === "number"),
    ));
    const dockStagedCount =
      extra?.dockStagedCount ??
      receivedLines.filter((line: any) => (Number(line.putawayComplete) || 0) === 0).length;

    return {
      success: true,
      order,
      linesProcessed: order.receivedLineCount ?? receivedLines.length,
      unitsReceived: order.receivedTotalUnits ?? receivedLines.reduce(
        (sum: number, line: any) => sum + (line.receivedQty || 0),
        0,
      ),
      putawayLocationIds: locationIds,
      dockStagedCount,
      expressPutawayVariantIds: extra?.expressPutawayVariantIds ?? [],
      expressPutawayProductIds: extra?.expressPutawayProductIds ?? [],
      poReconciliation,
    };
  }

  private getClosedReceivingLineStatus(line: any): "complete" | "overage" | "short" | "counted_zero" {
    const expectedQty = Number(line.expectedQty) || 0;
    const receivedQty = Number(line.receivedQty) || 0;
    if (receivedQty === 0 && line.status === "counted_zero") return "counted_zero";

    if (expectedQty > 0 && receivedQty < expectedQty) return "short";
    if (expectedQty > 0 && receivedQty > expectedQty) return "overage";
    return "complete";
  }

  private async getZeroPostSummary(receivingOrderId: number, executor: { execute: (query: any) => Promise<{ rows: any[] }> }) {
    const result = await executor.execute(sql`
      SELECT
        (SELECT COUNT(*)::int FROM procurement.receiving_lines WHERE receiving_order_id = ${receivingOrderId}) AS line_count,
        (SELECT COALESCE(SUM(expected_qty), 0)::int FROM procurement.receiving_lines WHERE receiving_order_id = ${receivingOrderId}) AS expected_qty,
        (SELECT COALESCE(SUM(received_qty), 0)::int FROM procurement.receiving_lines WHERE receiving_order_id = ${receivingOrderId}) AS received_qty,
        (SELECT COUNT(*)::int FROM procurement.po_receipts WHERE receiving_order_id = ${receivingOrderId}) AS po_receipt_count,
        (SELECT COUNT(*)::int FROM inventory.inventory_lots WHERE receiving_order_id = ${receivingOrderId}) AS inventory_lot_count,
        (
          SELECT COUNT(*)::int
          FROM inventory.inventory_transactions
          WHERE receiving_order_id = ${receivingOrderId}
            AND voided_at IS NULL
        ) AS inventory_transaction_count
    `);
    const row = result.rows?.[0] ?? {};
    return {
      lineCount: Number(row.line_count ?? 0),
      expectedQty: Number(row.expected_qty ?? 0),
      receivedQty: Number(row.received_qty ?? 0),
      poReceiptCount: Number(row.po_receipt_count ?? 0),
      inventoryLotCount: Number(row.inventory_lot_count ?? 0),
      inventoryTransactionCount: Number(row.inventory_transaction_count ?? 0),
    };
  }

  // ─── Discard Draft ──────────────────────────────────────────

  /**
   * Permanently discard a draft receiving order before any receive activity.
   *
   * Business rules (Rule #7 — single transaction):
   *   1. Order must be in 'draft' status — 409 otherwise.
   *   2. No counts, putaway activity, or custody history — 409 otherwise.
   *   3. Delete lines + order atomically.
   *   4. If linked to a PO, append an audit row to po_status_history
   *      (Rule #8 — who/what/when, fromStatus = toStatus = current physical
   *      status so the track does not change, only the notes document the
   *      discard event).
   */
  async discardDraftReceivingOrder(
    receivingOrderId: number,
    userId?: string,
  ): Promise<void> {
    if (!Number.isSafeInteger(receivingOrderId) || receivingOrderId <= 0) {
      throw new ReceivingError("A positive receiving order ID is required", 400, {
        code: "RECEIVING_ORDER_ID_INVALID",
      });
    }
    // Both deletion endpoints use this owner. The header lock is also taken by
    // open/count/close commands, so validation and deletion cannot race them.
    await this.db.transaction(async (tx) => {
      const order = await this.lockReceivingOrder(tx, receivingOrderId);
      this.assertReceivingOrderMutable(order);
      if (order.status !== "draft") {
        throw new ReceivingError("Cannot discard a started receipt", 409, {
          code: "RECEIVING_DISCARD_STARTED", receivingOrderId, status: order.status,
        });
      }
      await assertNoReceivingCustodyHistory(tx, { receivingOrderId });

      const lines = await this.storage.getReceivingLines(receivingOrderId, tx);
      // Null is the pre-count value on legacy rows. Any nonzero or malformed
      // count must remain reviewable rather than disappearing with the draft.
      const hasCount = (value: unknown): boolean => value != null && value !== 0;
      if (lines.some((line: { receivedQty: unknown; damagedQty: unknown; putawayComplete: unknown }) =>
        hasCount(line.receivedQty) || hasCount(line.damagedQty) || hasCount(line.putawayComplete))) {
        throw new ReceivingError(
          "Receipt has received or damaged quantities or putaway activity; cannot discard",
          409,
          { code: "RECEIVING_DISCARD_ACTIVITY_EXISTS", receivingOrderId },
        );
      }
      const discardedAt = this.clock();
      await insertAuditEventSql(tx, {
        timestamp: discardedAt,
        actor: userId ?? null,
        action: "procurement.receiving.discard",
        target: `receiving-order:${receivingOrderId}`,
        changesJson: JSON.stringify({ before: { order, lines }, after: null }),
        contextJson: JSON.stringify({ receivingOrderId, purchaseOrderId: order.purchaseOrderId ?? null }),
      });

      // Explicit line deletion before order (defense-in-depth; the DB
      // schema also has ON DELETE CASCADE but we make the intent clear).
      await tx.execute(sql`
        DELETE FROM procurement.receiving_lines
        WHERE receiving_order_id = ${receivingOrderId}
      `);

      await tx.execute(sql`
        DELETE FROM procurement.receiving_orders
        WHERE id = ${receivingOrderId}
      `);

      // Audit: write a po_status_history row so PO history shows the
      // receipt was created and discarded (Rule #8).
      if ((order as any).purchaseOrderId) {
        const poId: number = (order as any).purchaseOrderId;
        const poRows = await tx.execute(sql`
          SELECT physical_status, status
          FROM procurement.purchase_orders
          WHERE id = ${poId}
        `);
        const po = poRows.rows[0];
        if (po) {
          const physicalStatus: string =
            (po as any).physical_status ?? (po as any).status ?? "draft";
          const receiptNumber: string =
            (order as any).receiptNumber ?? `RCV-${receivingOrderId}`;
          // Match Drizzle's UTC timestamp-without-zone mapping; binding a raw
          // Date through pg would otherwise use the host's local wall clock.
          await tx.execute(sql`
            INSERT INTO procurement.po_status_history
              (purchase_order_id, from_status, to_status, changed_by, changed_at, notes)
            VALUES (
              ${poId},
              ${physicalStatus},
              ${physicalStatus},
              ${userId ?? null},
              ${discardedAt.toISOString()}::timestamp,
              ${`Unused draft receipt ${receiptNumber} discarded`}
            )
          `);
        }
      }
    });
  }

  /**
   * Void a closed receipt only when it has no operational or financial posting.
   *
   * This is deliberately narrower than reopening any closed receipt: once
   * inventory lots, inventory transactions, or PO receipt ledger rows exist,
   * corrections must happen through explicit adjustment documents.
   */
  async voidZeroPostClosedReceivingOrder(
    receivingOrderId: number,
    userId?: string,
  ): Promise<{
    success: true;
    receivingOrderId: number;
    receiptNumber: string | null;
    previousStatus: string;
    status: "cancelled";
    lineCount: number;
    expectedQty: number;
  }> {
    if (!Number.isInteger(receivingOrderId) || receivingOrderId <= 0) {
      throw new ReceivingError("Invalid receiving order id", 400, {
        code: "INVALID_RECEIVING_ORDER_ID",
        receivingOrderId,
      });
    }

    return await this.db.transaction(async (tx) => {
      const orderRows = await tx.execute(sql`
        SELECT id, receipt_number, status, purchase_order_id
        FROM procurement.receiving_orders
        WHERE id = ${receivingOrderId}
        FOR UPDATE
      `);
      const order = orderRows.rows?.[0];
      if (!order) throw new ReceivingError("Receiving order not found", 404);
      if (order.status !== "closed") {
        throw new ReceivingError("Only closed zero-post receipts can be voided by this recovery action", 409, {
          code: "RECEIPT_NOT_CLOSED",
          receivingOrderId,
          status: order.status,
        });
      }

      await assertNoReceivingCustodyHistory(tx, { receivingOrderId });

      const summary = await this.getZeroPostSummary(receivingOrderId, tx);
      const hasPostedEffects =
        summary.receivedQty > 0 ||
        summary.poReceiptCount > 0 ||
        summary.inventoryLotCount > 0 ||
        summary.inventoryTransactionCount > 0;
      if (summary.lineCount === 0 || hasPostedEffects) {
        throw new ReceivingError("Receipt has posted receiving activity and cannot be voided by zero-post recovery", 409, {
          code: "RECEIPT_HAS_POSTED_EFFECTS",
          receivingOrderId,
          summary,
        });
      }

      await tx.execute(sql`
        UPDATE procurement.receiving_lines
        SET status = 'cancelled',
            updated_at = NOW()
        WHERE receiving_order_id = ${receivingOrderId}
      `);

      const note = `Zero-post closed receipt voided${userId ? ` by ${userId}` : ""}; no inventory lots, inventory transactions, or PO receipts existed.`;
      const updatedRows = await tx.execute(sql`
        UPDATE procurement.receiving_orders
        SET status = 'cancelled',
            notes = CASE
              WHEN notes IS NULL OR notes = '' THEN ${note}
              ELSE notes || E'\n' || ${note}
            END,
            updated_at = NOW()
        WHERE id = ${receivingOrderId}
        RETURNING id, receipt_number, status
      `);

      const poId = Number(order.purchase_order_id);
      if (Number.isInteger(poId) && poId > 0) {
        const poRows = await tx.execute(sql`
          SELECT physical_status, status
          FROM procurement.purchase_orders
          WHERE id = ${poId}
        `);
        const po = poRows.rows?.[0];
        const physicalStatus = String(po?.physical_status ?? po?.status ?? "draft");
        await tx.execute(sql`
          INSERT INTO procurement.po_status_history
            (purchase_order_id, from_status, to_status, changed_by, notes)
          VALUES (
            ${poId},
            ${physicalStatus},
            ${physicalStatus},
            ${userId ?? null},
            ${`Receipt ${order.receipt_number ?? receivingOrderId} voided as zero-post closed recovery`}
          )
        `);
      }

      const updated = updatedRows.rows?.[0] ?? {};
      return {
        success: true,
        receivingOrderId,
        receiptNumber: updated.receipt_number ?? order.receipt_number ?? null,
        previousStatus: "closed",
        status: "cancelled",
        lineCount: summary.lineCount,
        expectedQty: summary.expectedQty,
      };
    });
  }

  // ─── Create and edit ──────────────────────────────────────────

  /** Internal composition boundary: the custody owner already owns the cost
   * graph and commits the observation together with this explicit recount. */
  async reviewQuarantineIntakeInTransaction(tx: ReceivingIntegrityTransaction, input: ReviewQuarantineIntakeInput,
    actorId: string, recordedAt: Date): Promise<ReviewedQuarantineIntake> {
    this.assertQuarantineAuditContext(actorId, recordedAt);
    receiptInteger(input.receivingOrderId, "Receiving order ID", true);
    receiptInteger(input.receivingLineId, "Receiving line ID", true);
    receiptInteger(input.acceptedQty, "Accepted quantity");
    receiptInteger(input.heldQty, "Held quantity", true);
    const { line, order } = await this.lockReceivingLineAndOrder(tx, input.receivingLineId);
    if (order.id !== input.receivingOrderId) throw new ReceivingQuarantineError("RECEIVING_CUSTODY_SOURCE_MISMATCH",
      "The receiving line does not belong to this receipt.");
    await assertReceivingQuarantineLineEditable(tx, line.id, ["receivedQty", "damagedQty"]);
    if (receivingUnitVersion(line) !== input.expectedUnitVersion) throw new ReceivingQuarantineError("RECEIVING_CUSTODY_STALE",
      "Receipt counts or units changed. Refresh and review accepted and held quantities again.");
    if (!line.productVariantId || line.unitsPerVariantSnapshot == null) throw new ReceivingQuarantineError("RECEIVING_CUSTODY_UNIT_REQUIRED",
      "Confirm the recorded receive unit before separating accepted and held goods.");
    // Resolve legacy source links before making the observation immutable.
    // Held goods are physical evidence even when acceptedQty is zero.
    const ownerId = await this.lockCustodyLineOwner(tx, order, line);
    const variant = await this.loadReceiveVariant(tx, line.productVariantId, line.productId);
    if (variant.unitsPerVariant !== line.unitsPerVariantSnapshot) throw new ReceivingQuarantineError("RECEIVING_CUSTODY_UNIT_CHANGED",
      "The catalog pack changed. Review the receive unit before recording quarantine.");
    this.validateReceiptBaseCounts({ ...line, receivedQty: input.acceptedQty, damagedQty: input.heldQty }, variant.unitsPerVariant);
    await this.validateLocations(
      tx,
      order,
      [{ putawayLocationId: input.holdingLocationId }],
      { allowQuarantine: true, includeOrderReceivingLocation: false },
    );
    await this.assertReceiptSourceProduct(tx, line, order, variant.productId);
    const sources = await readReceivingSourceResolution(tx, { receivingOrderId: order.id,
      purchaseOrderId: ownerId, inboundShipmentId: order.inboundShipmentId ?? null,
      lines: [{ id: line.id, productId: variant.productId, purchaseOrderLineId: line.purchaseOrderLineId ?? null,
        inboundShipmentLineId: line.inboundShipmentLineId ?? null, receivedQty: input.acceptedQty, damagedQty: input.heldQty }] });
    const resolved = sources.find(source => source.receivingLineId === line.id);
    const updated = await this.storage.updateReceivingLine(line.id, {
      productId: variant.productId, receivedQty: input.acceptedQty, damagedQty: 0, updatedAt: recordedAt,
      purchaseOrderLineId: resolved?.purchaseOrderLineId ?? line.purchaseOrderLineId ?? null,
      inboundShipmentLineId: resolved?.inboundShipmentLineId ?? line.inboundShipmentLineId ?? null,
      status: this.receivingLineStatus(input.acceptedQty, line.expectedQty),
    }, tx);
    await this.updateReceivingOrderTotals(order.id, tx);
    await insertAuditEventSql(tx, {
      timestamp: recordedAt,
      actor: actorId,
      action: "procurement.receiving.quarantine_recount",
      target: `receiving-line:${line.id}`,
      changesJson: JSON.stringify({ before: line, after: updated }),
      contextJson: JSON.stringify({ receivingOrderId: order.id, reviewedAcceptedQty: input.acceptedQty, reviewedHeldQty: input.heldQty }),
    });
    return { order, lineBefore: line, lineAfter: updated, productId: variant.productId,
      productVariantId: variant.id, unitsPerVariantSnapshot: variant.unitsPerVariant };
  }

  /** Prepare a dedicated, protected normal receipt line. No quantity, lot,
   * valuation, PO receipt, supplier credit or publication is posted here. */
  async prepareQuarantineAcceptanceInTransaction(tx: ReceivingIntegrityTransaction, input: PrepareReceivingQuarantineAcceptanceInput,
    actorId: string, recordedAt: Date): Promise<PreparedReceivingQuarantineAcceptance> {
    this.assertQuarantineAuditContext(actorId, recordedAt);
    receiptInteger(input.sourceReceivingOrderId, "Source receiving order ID", true);
    receiptInteger(input.acceptedVariantQty, "Accepted receive quantity", true);
    receiptInteger(input.expectedUnitsPerVariant, "Reviewed receive pack size", true);
    receiptInteger(input.observationId, "Quarantine observation ID", true);
    const orderIds = [...new Set([input.sourceReceivingOrderId, input.targetReceivingOrderId].filter((id): id is number => id !== null))].sort((a, b) => a-b);
    const orders = new Map<number, any>();
    for (const id of orderIds) {
      receiptInteger(id, "Receiving order ID", true);
      orders.set(id, await this.lockReceivingOrder(tx, id));
    }
    const source = orders.get(input.sourceReceivingOrderId)!;
    if (source.status === "cancelled") throw new ReceivingQuarantineError("RECEIVING_CUSTODY_SOURCE_CANCELLED",
      "The quarantine source receipt is cancelled. Review its history before accepting goods.");
    let target = input.targetReceivingOrderId === null ? source : orders.get(input.targetReceivingOrderId)!;
    if (input.targetReceivingOrderId !== null) this.assertReceivingOrderMutable(target);
    const createsReceipt = input.targetReceivingOrderId === null && source.status === "closed";
    if (!createsReceipt) this.assertReceivingOrderMutable(target);
    receiptInteger(input.targetSourceReceivingLineId, "Reviewed source receiving line ID", true);
    await tx.execute(sql`SELECT id FROM procurement.receiving_lines WHERE id=${input.targetSourceReceivingLineId}
      AND receiving_order_id=${target.id} FOR UPDATE`);
    const templateLine = await this.storage.getReceivingLineById(input.targetSourceReceivingLineId, tx);
    if (!templateLine || templateLine.receivingOrderId !== target.id ||
      receivingQuarantineSourceVersion(templateLine) !== input.expectedTargetUnitVersion) {
      throw new ReceivingQuarantineError("RECEIVING_CUSTODY_TARGET_CHANGED",
        "The selected receiving source changed. Refresh and review its exact line and units before accepting quarantine.");
    }
    const priorAcceptance = await tx.execute(sql`SELECT id FROM procurement.receiving_quarantine_acceptances
      WHERE receiving_line_id=${templateLine.id} LIMIT 1`);
    if (priorAcceptance.rows.length > 0) throw new ReceivingQuarantineError("RECEIVING_CUSTODY_TARGET_PROTECTED",
      "This line already records a quarantine acceptance. Select an original reviewed receiving source instead.");
    if (templateLine.productVariantId !== input.productVariantId ||
      templateLine.unitsPerVariantSnapshot !== input.expectedUnitsPerVariant ||
      (templateLine.purchaseOrderLineId ?? null) !== input.purchaseOrderLineId ||
      (templateLine.inboundShipmentLineId ?? null) !== input.inboundShipmentLineId) {
      throw new ReceivingQuarantineError("RECEIVING_CUSTODY_TARGET_CHANGED",
        "The reviewed receive unit and purchase/shipment source must match the selected receiving line.");
    }
    if (!source.warehouseId || target.warehouseId !== source.warehouseId) throw new ReceivingQuarantineError("RECEIVING_CUSTODY_WAREHOUSE_MISMATCH",
      "Accept quarantined goods into a receipt in their recorded warehouse. A warehouse transfer is a separate action.");
    if (target.purchaseOrderId && input.purchaseOrderLineId === null) throw new ReceivingQuarantineError("RECEIVING_CUSTODY_PURCHASE_SOURCE_REQUIRED",
      "Select the exact purchase line before accepting quarantined goods into this receipt.");
    if ((!target.purchaseOrderId && !target.inboundShipmentId && input.purchaseOrderLineId !== null) ||
      (!target.inboundShipmentId && input.inboundShipmentLineId !== null) ||
      (target.inboundShipmentId && input.inboundShipmentLineId === null)) {
      throw new ReceivingQuarantineError("RECEIVING_CUSTODY_SOURCE_MISMATCH",
        "Select a receipt and exact purchase/shipment lines that belong to the same source.");
    }
    const ownerId = await this.lockCustodyLineOwner(tx, target, templateLine);
    const variant = await this.loadReceiveVariant(tx, input.productVariantId);
    if (variant.unitsPerVariant !== input.expectedUnitsPerVariant) throw new ReceivingQuarantineError("RECEIVING_CUSTODY_UNIT_CHANGED",
      "The selected catalog pack changed. Review the acceptance conversion again.");
    const counts = { expectedQty: input.acceptedVariantQty, receivedQty: input.acceptedVariantQty, damagedQty: 0 };
    this.validateReceiptBaseCounts(counts, variant.unitsPerVariant);
    await this.validateLocations(tx, target, [{ putawayLocationId: input.putawayLocationId }]);
    this.assertQuarantineDestination((await readReceivingLocationTypes(tx, [input.putawayLocationId])).get(input.putawayLocationId));
    const sourceLine = { id: 0, productId: variant.productId, purchaseOrderLineId: input.purchaseOrderLineId,
      inboundShipmentLineId: input.inboundShipmentLineId, ...counts };
    await this.assertReceiptSourceProduct(tx, sourceLine, target, variant.productId);
    await readReceivingSourceResolution(tx, { receivingOrderId: target.id, purchaseOrderId: ownerId,
      inboundShipmentId: target.inboundShipmentId ?? null, lines: [sourceLine] });
    if (createsReceipt) {
      if (target.inboundShipmentId && ownerId) {
        const active = await tx.execute(sql`SELECT id FROM procurement.receiving_orders ro
          WHERE inbound_shipment_id=${target.inboundShipmentId} AND (purchase_order_id=${ownerId}
            OR (purchase_order_id IS NULL AND EXISTS (
              SELECT 1 FROM procurement.receiving_lines l JOIN procurement.purchase_order_lines pol ON pol.id=l.purchase_order_line_id
              WHERE l.receiving_order_id=ro.id AND pol.purchase_order_id=${ownerId})))
            AND status IN ('draft','open','receiving','verified') ORDER BY id`);
        if (active.rows.length > 0) throw new ReceivingQuarantineError("RECEIVING_CUSTODY_TARGET_REQUIRED",
          "An active receipt already exists for this shipment. Select that receipt before preparing acceptance.", 409,
          { receivingOrderIds: active.rows.map((row) => (row as { id: number }).id) });
      }
      // A release from a closed consolidated receipt belongs to one locked PO.
      // Re-read its exact header under the locks before creating the new draft.
      const consolidated = source.inboundShipmentId != null && source.purchaseOrderId == null;
      const purchaseLineId = input.purchaseOrderLineId;
      const owner = consolidated && purchaseLineId != null
        ? (await readReceiptLineOwners(tx, [purchaseLineId])).get(purchaseLineId) : undefined;
      if (consolidated && (!owner || owner.purchaseOrderId !== ownerId)) {
        throw new ReceivingQuarantineError("RECEIVING_CUSTODY_TARGET_CHANGED",
          "The purchase source changed. Refresh and review the selected line.");
      }
      target = await this.storage.createReceivingOrder({
        receiptNumber: await this.storage.generateReceiptNumber(tx, recordedAt), sourceType: source.sourceType,
        vendorId: owner?.vendorId ?? source.vendorId ?? null, warehouseId: source.warehouseId,
        poNumber: owner?.poNumber ?? source.poNumber ?? null, purchaseOrderId: ownerId,
        inboundShipmentId: source.inboundShipmentId ?? null, asnNumber: source.asnNumber ?? null,
        status: "draft", createdBy: actorId, createdAt: recordedAt, updatedAt: recordedAt,
        notes: `Acceptance from quarantine observation ${input.observationId}. ${input.reason}`,
      }, tx);
    }
    const catalogVariant = await this.storage.getProductVariantById(variant.id, tx);
    const unitCostMills = templateLine.unitCostMills == null ? null : requireNonNegativeInteger(templateLine.unitCostMills, "Reviewed unit cost mills");
    const unitCost = templateLine.unitCost == null ? null : requireNonNegativeInteger(templateLine.unitCost, "Reviewed unit cost cents");
    if (unitCostMills !== null && unitCost !== null && millsToCents(unitCostMills) !== unitCost) {
      throw new ReceivingQuarantineError("RECEIVING_CUSTODY_COST_REVIEW_REQUIRED",
        "The selected receipt line's cost amounts disagree. Correct its source cost before preparing acceptance.");
    }
    const line = await this.storage.createReceivingLine({
      receivingOrderId: target.id, productId: variant.productId, productVariantId: variant.id,
      sku: catalogVariant?.sku ?? null, productName: catalogVariant?.name ?? null,
      unitsPerVariantSnapshot: variant.unitsPerVariant, ...counts,
      purchaseOrderLineId: input.purchaseOrderLineId, inboundShipmentLineId: input.inboundShipmentLineId,
      putawayLocationId: input.putawayLocationId, putawayComplete: 0, status: "complete",
      // Copy reviewed per-piece evidence exactly. The ordinary close owner
      // resolves confirmed PO sources; manual/legacy evidence stays provisional.
      unitCost, unitCostMills, costSourceKind: templateLine.costSourceKind ?? null,
      costSourceEvidence: templateLine.costSourceEvidence ?? null,
      notes: `Prepared from quarantine observation ${input.observationId}. ${input.reason}`,
      createdAt: recordedAt, updatedAt: recordedAt,
    }, tx);
    await this.updateReceivingOrderTotals(target.id, tx);
    await insertAuditEventSql(tx, {
      timestamp: recordedAt,
      actor: actorId,
      action: "procurement.receiving.quarantine_acceptance_prepared",
      target: `receiving-line:${line.id}`,
      changesJson: JSON.stringify({ before: null, after: line }),
      contextJson: JSON.stringify({ observationId: input.observationId, sourceReceivingOrderId: source.id, receivingOrderId: target.id }),
    });
    return { receivingOrderId: target.id, receivingLineId: line.id, productId: variant.productId,
      productVariantId: variant.id, unitsPerVariantSnapshot: variant.unitsPerVariant, acceptedVariantQty: input.acceptedVariantQty };
  }

  /** Only the custody owner may cancel its locked, unposted acceptance. Keep
   * the source line and FK history; a zero count cannot become available stock. */
  async cancelQuarantineAcceptanceInTransaction(tx: ReceivingIntegrityTransaction,
    input: { receivingOrderId: number; receivingLineId: number; acceptanceId: number }, actorId: string, recordedAt: Date): Promise<void> {
    this.assertQuarantineAuditContext(actorId, recordedAt);
    const { line, order } = await this.lockReceivingLineAndOrder(tx, input.receivingLineId);
    if (order.id !== input.receivingOrderId || line.putawayComplete === 1) throw new ReceivingQuarantineError("RECEIVING_CUSTODY_ACCEPTANCE_POSTED",
      "This acceptance has already been posted or changed source. Use the recorded receipt correction workflow.");
    const origin = await lockPendingAcceptanceOrigin(tx, input);
    const updated = await this.storage.updateReceivingLine(line.id, {
      receivedQty: 0, expectedQty: 0, damagedQty: 0, status: "pending", updatedAt: recordedAt,
    }, tx);
    const lines = await this.updateReceivingOrderTotals(order.id, tx);
    // A null requested target and a different source prove this receipt was
    // generated for the acceptance. Keep the zero line and all its evidence,
    // but release the shipment slot if there is no other receiving work.
    if (origin.sourceReceiptId !== order.id && origin.evidence.targetReceivingOrderId === null
      && lines.length === 1 && lines[0].id === line.id && lines[0].receivedQty === 0
      && lines[0].expectedQty === 0 && lines[0].damagedQty === 0 && lines[0].putawayComplete === 0) {
      const custody = await readCloseCustodyEvidence(tx, order.id);
      if (!custody.observations.length && custody.acceptances.length === 1 && custody.acceptances[0].id === input.acceptanceId) {
        const cancelled = await this.storage.updateReceivingOrder(order.id, { status: "cancelled" }, tx);
        if (cancelled?.status !== "cancelled") throw new ReceivingQuarantineError("RECEIVING_CUSTODY_ACCEPTANCE_CHANGED",
          "The acceptance receipt changed. Refresh quarantine before cancelling it.");
        await insertAuditEventSql(tx, {
          timestamp: recordedAt, actor: actorId, action: "procurement.receiving.quarantine_receipt_cancelled",
          target: `receiving-order:${order.id}`,
          changesJson: JSON.stringify({ before: order, after: cancelled }),
          contextJson: JSON.stringify({ acceptanceId: input.acceptanceId, receivingLineId: line.id }),
        });
      }
    }
    await insertAuditEventSql(tx, {
      timestamp: recordedAt,
      actor: actorId,
      action: "procurement.receiving.quarantine_acceptance_cancelled",
      target: `receiving-line:${line.id}`,
      changesJson: JSON.stringify({ before: line, after: updated }),
      contextJson: JSON.stringify({ acceptanceId: input.acceptanceId, receivingOrderId: order.id }),
    });
  }

  private assertQuarantineAuditContext(actorId: string, recordedAt: Date): void {
    if (!actorId?.trim() || actorId !== actorId.trim() || actorId.length > 100 ||
      !(recordedAt instanceof Date) || !Number.isFinite(recordedAt.getTime())) {
      throw new ReceivingQuarantineError("RECEIVING_CUSTODY_AUDIT_REQUIRED", "A verified actor and valid time are required for custody changes.", 400);
    }
  }

  /** Trusted in-process callers retain their existing contract. HTTP entry uses
   * executeEntryInTransaction so intent, actor, mutation and audit commit together. */
  async createOrder(input: Record<string, unknown>, userId?: string | null) {
    const normalized = this.normalizeOrderCreate(input, userId);
    const recordedAt = captureDocumentNumberTime(this.clock());
    return this.db.transaction(tx => this.insertOrderInTransaction(tx, normalized, recordedAt));
  }

  private async createOrderInTransaction(tx: ReceivingEntryTransaction, input: Record<string, unknown>, recordedAt: Date, userId?: string | null) {
    return this.insertOrderInTransaction(tx, this.normalizeOrderCreate(input, userId), recordedAt);
  }

  private normalizeOrderCreate(input: Record<string, unknown>, userId?: string | null) {
    assertOnlyAllowedFields(input, RECEIVING_ORDER_CREATE_FIELDS, "Receiving order create");

    const sourceType = normalizeOptionalString(input.sourceType, "sourceType", 20) ?? "blind";
    if (!RECEIVING_SOURCE_TYPES.has(sourceType)) {
      throw new ReceivingError(`Unsupported receiving source type: ${sourceType}`, 400, {
        code: "INVALID_RECEIVING_SOURCE_TYPE",
        sourceType,
      });
    }

    const expectedDate = input.expectedDate === null || input.expectedDate === undefined || input.expectedDate === ""
      ? null
      : new Date(input.expectedDate as any);
    if (expectedDate && Number.isNaN(expectedDate.getTime())) {
      throw new ReceivingError("expectedDate must be a valid date", 400);
    }

    const normalized = {
      sourceType,
      vendorId: normalizeOptionalPositiveId(input.vendorId, "vendorId"),
      warehouseId: normalizeOptionalPositiveId(input.warehouseId, "warehouseId"),
      poNumber: normalizeOptionalString(input.poNumber, "poNumber", 100),
      asnNumber: normalizeOptionalString(input.asnNumber, "asnNumber", 100),
      expectedDate,
      notes: normalizeOptionalString(input.notes, "notes"),
      status: "draft",
      createdBy: userId ?? null,
    };

    return normalized;
  }

  private async insertOrderInTransaction(tx: ReceivingEntryTransaction, normalized: ReturnType<ReceivingService["normalizeOrderCreate"]>, recordedAt: Date) {
    let receiptNumber: string | null = null;
    try {
      receiptNumber = await this.storage.generateReceiptNumber(tx, recordedAt);
      return await this.storage.createReceivingOrder({ receiptNumber, ...normalized, createdAt: recordedAt, updatedAt: recordedAt }, tx);
    } catch (error: any) {
      if (error?.code === "23505" || error?.cause?.code === "23505") {
        throw new ReceivingError("Receiving order creation conflicted with an existing active receipt", 409, {
          code: "RECEIVING_ORDER_CREATE_CONFLICT", receiptNumber,
        });
      }
      throw error;
    }
  }

  /** Recovery still requires current authority, including when the saved result
   * is already terminal. The mutation repeats this check under its own locks. */
  async assertEntryAuthority(actorId: string): Promise<void> {
    await this.db.transaction(async tx => assertReceivingEntryAuthority(await readCommandAuthorityActor(tx, actorId)));
  }

  async executeEntryInTransaction(tx: ReceivingEntryTransaction, command: ReceivingEntryCommand, actorId: string, commandKey: string) {
    assertReceivingEntryAuthority(await readCommandAuthorityActor(tx, actorId));
    const recordedAt = captureDocumentNumberTime(this.clock());
    if (command.action === "create") {
      const order = await this.createOrderInTransaction(tx, command.payload, recordedAt, actorId);
      await recordReceivingEntryAudit(tx, { action: command.action, actorId, commandKey, recordedAt,
        receivingOrderId: order.id, before: null, after: order });
      return { order, receivingLineId: null };
    }
    const result = await this.addLineInTransaction(tx, command.targetId, receivingEntryLineFields(command.payload));
    await recordReceivingEntryAudit(tx, { action: command.action, actorId, commandKey, recordedAt,
      receivingOrderId: result.order.id, before: result.before, after: { order: result.order, line: result.line } });
    return { order: { ...result.order, lines: result.lines.map(withReceivingUnitVersion) }, receivingLineId: result.line.id };
  }

  async updateOrderDetails(orderId: number, input: Record<string, unknown>, actorId?: string | null) {
    const { applyDefaultToUnassigned, ...fields } = input;
    if (applyDefaultToUnassigned !== undefined && typeof applyDefaultToUnassigned !== "boolean") {
      throw new ReceivingError("applyDefaultToUnassigned must be a boolean", 400);
    }
    assertOnlyAllowedFields(fields, RECEIVING_ORDER_EDITABLE_FIELDS, "Receiving order update");
    if (Object.keys(fields).length === 0) {
      throw new ReceivingError("Receiving order update requires at least one field", 400);
    }

    const updates: Record<string, unknown> = { ...fields };
    if ("warehouseId" in updates) {
      updates.warehouseId = normalizeOptionalPositiveId(updates.warehouseId, "warehouseId");
    }
    if ("receivingLocationId" in updates) {
      updates.receivingLocationId = normalizeOptionalPositiveId(
        updates.receivingLocationId,
        "receivingLocationId",
      );
    }
    if (applyDefaultToUnassigned === true && !updates.receivingLocationId) {
      throw new ReceivingError("Applying a default requires an explicit receiving location", 400);
    }
    if (applyDefaultToUnassigned === true && !actorId?.trim()) {
      throw new ReceivingError("An authenticated actor is required to apply receipt locations", 401);
    }
    if (typeof updates.expectedDate === "string") {
      const expectedDate = new Date(updates.expectedDate);
      if (Number.isNaN(expectedDate.getTime())) {
        throw new ReceivingError("expectedDate must be a valid date", 400);
      }
      updates.expectedDate = expectedDate;
    }

    return await this.db.transaction(async (tx) => {
      const order = await this.lockReceivingOrder(tx, orderId);
      this.assertReceivingOrderMutable(order);
      if ("warehouseId" in updates && updates.warehouseId !== order.warehouseId) {
        await assertNoReceivingCustodyHistory(tx, { receivingOrderId: orderId });
      }
      const changesDestination = "warehouseId" in updates || "receivingLocationId" in updates;
      if (changesDestination) {
        await tx.execute(sql`SELECT id FROM procurement.receiving_lines WHERE receiving_order_id=${orderId} ORDER BY id FOR UPDATE`);
      }
      const lines = changesDestination ? await this.storage.getReceivingLines(orderId, tx) : [];
      if (changesDestination) {
        const next = { ...order, ...updates };
        if (next.warehouseId || next.receivingLocationId || lines.some((line: any) => line.putawayLocationId)) {
          await this.validateLocations(tx, next, lines);
        }
      }
      const assigned: Array<{ receivingLineId: number; before: null; after: number }> = [];
      if (applyDefaultToUnassigned === true) {
        for (const line of lines) {
          if (line.putawayLocationId != null) continue;
          await this.storage.updateReceivingLine(line.id, { putawayLocationId: updates.receivingLocationId }, tx);
          assigned.push({ receivingLineId: line.id, before: null, after: Number(updates.receivingLocationId) });
        }
      }
      const previousFields = Object.fromEntries(Object.keys(updates).map((key) => [key, order[key]]));
      if (applyDefaultToUnassigned === true && assigned.length === 0 && canonicalJson(previousFields) === canonicalJson(updates)) {
        return order;
      }
      const updated = await this.storage.updateReceivingOrder(orderId, updates, tx);
      if (applyDefaultToUnassigned === true) {
        await insertAuditEventSql(tx, {
          timestamp: this.clock(),
          actor: actorId,
          action: "procurement.receiving.default_location_applied",
          target: `receiving-order:${orderId}`,
          changesJson: JSON.stringify({ before: previousFields, after: Object.fromEntries(Object.keys(updates).map((key) => [key, updated[key]])), lines: assigned }),
          contextJson: JSON.stringify({ receivingOrderId: orderId }),
        });
      }
      return updated;
    });
  }

  async addLine(orderId: number, input: Record<string, unknown>) {
    const result = await this.db.transaction(tx => this.addLineInTransaction(tx, orderId, input));
    const vendor = result.order?.vendorId ? await this.storage.getVendorById(result.order.vendorId) : null;
    return { ...result.order, lines: result.lines.map(withReceivingUnitVersion), vendor };
  }

  private assertUnassignedLineAllowed(order: Pick<ReceivingOrder, "purchaseOrderId" | "inboundShipmentId" | "sourceType">) {
    if (order.purchaseOrderId != null || order.inboundShipmentId != null || order.sourceType === "shipment") {
      throw new ReceivingError("Count against an existing delivery line or record unexpected goods in quarantine.", 409,
        { code: "RECEIVING_UNASSIGNED_GOODS_REQUIRE_HOLD" });
    }
  }

  private async addLineInTransaction(tx: ReceivingEntryTransaction, orderId: number, input: Record<string, unknown>) {
    const { expectedUnitsPerVariant, ...fields } = input;
    assertOnlyAllowedFields(fields, RECEIVING_LINE_EDITABLE_FIELDS, "Receiving line create");
    const lineData = this.normalizeLineMutation(fields, null);
    const expectedFactor = lineData.productVariantId
      ? receiptInteger(expectedUnitsPerVariant, "Reviewed receive pack size", true)
      : null;
    if (!lineData.productVariantId && expectedUnitsPerVariant !== undefined) {
      throw new ReceivingError("A reviewed pack size requires a selected receive variant.", 400);
    }

    const order = await this.lockReceivingOrder(tx, orderId);
    this.assertReceivingOrderMutable(order);
    this.assertUnassignedLineAllowed(order);
    const productVariantId = lineData.productVariantId;
    const unitData = productVariantId
      ? await this.loadReceiveVariant(tx, Number(productVariantId), lineData.productId)
      : null;
    if (unitData && unitData.unitsPerVariant !== expectedFactor) {
      throw new ReceivingError("The selected catalog pack changed. Select the receive unit again and review its counts before adding the line.", 409, {
        code: "RECEIVING_UNIT_CHANGED", productVariantId,
      });
    }
    const unitsPerVariantSnapshot = unitData?.unitsPerVariant ?? null;
    if (lineData.putawayLocationId) await this.validateLocations(tx, order, [{ putawayLocationId: Number(lineData.putawayLocationId) }]);
    const counts = { expectedQty: 0, receivedQty: 0, damagedQty: 0, ...lineData };
    for (const field of ["expectedQty", "receivedQty", "damagedQty"] as const) receiptInteger(counts[field], field);
    if (unitsPerVariantSnapshot !== null) this.validateReceiptBaseCounts(counts, unitsPerVariantSnapshot);
    const line = await this.storage.createReceivingLine({
      ...lineData,
      productId: unitData?.productId ?? lineData.productId,
      unitsPerVariantSnapshot,
      receivingOrderId: orderId,
      status: this.receivingLineStatus(
        Number(lineData.receivedQty) || 0,
        Number(lineData.expectedQty) || 0,
      ),
    }, tx);
    const lines = await this.updateReceivingOrderTotals(orderId, tx);
    const updatedOrder = await this.storage.getReceivingOrderById(orderId, tx);
    return { order: updatedOrder, lines, line, before: order };
  }

  private async loadReceiveVariant(tx: any, variantId: number, expectedProductId?: unknown, lock = true): Promise<{ id: number; productId: number; unitsPerVariant: number; sku: string | null }> {
    receiptInteger(variantId, "Receive variant ID", true);
    const rows = await tx.execute(sql`
      SELECT id, product_id, units_per_variant, is_active, sku
      FROM catalog.product_variants WHERE id = ${variantId} ${lock ? sql`FOR SHARE` : sql``}
    `);
    const variant = rows.rows?.[0];
    if (!variant || variant.is_active === false) {
      throw new ReceivingError("Select an active receive variant before saving quantities.", 409, { code: "RECEIVING_VARIANT_REVIEW_REQUIRED", productVariantId: variantId });
    }
    const productId = receiptInteger(variant.product_id, "Receive product ID", true);
    const unitsPerVariant = receiptInteger(variant.units_per_variant, "Receive pack size", true);
    if (expectedProductId != null && Number(expectedProductId) !== productId) {
      throw new ReceivingError("The receive variant belongs to a different product than this receipt line.", 409, { code: "RECEIVING_VARIANT_PRODUCT_MISMATCH", productVariantId: variantId });
    }
    return { id: variantId, productId, unitsPerVariant, sku: typeof variant.sku === "string" ? variant.sku : null };
  }

  private validateReceiptBaseCounts(line: Record<string, unknown>, factor: number): void {
    receiptInteger(factor, "Recorded receive pack size", true);
    for (const field of ["expectedQty", "receivedQty", "damagedQty"] as const) {
      const count = receiptInteger(line[field], field);
      receiptInteger(count * factor, `${field} in pieces`);
    }
  }

  private async assertReceiptSourceProduct(tx: any, line: any, order: any, productId: number): Promise<void> {
    if (line.inboundShipmentLineId != null && (!line.purchaseOrderLineId || !order.inboundShipmentId ||
        (!order.purchaseOrderId && order.sourceType !== "shipment"))) {
      throw new ReceivingError("An exact shipment-line receipt needs its purchase line, purchase order and shipment header. Review the original source before posting.", 409, {
        code: "RECEIVING_SHIPMENT_SOURCE_MISMATCH", receivingLineId: line.id,
      });
    }
    if (!line.purchaseOrderLineId) return;
    if (!this.storage.getPurchaseOrderLineById) throw new ReceivingError("Purchase source lookup is unavailable.", 503);
    const source = await this.storage.getPurchaseOrderLineById(line.purchaseOrderLineId, tx);
    if (!source || (source.lineType ?? "product") !== "product" || source.productId !== productId || (order.purchaseOrderId != null && source.purchaseOrderId !== order.purchaseOrderId)) {
      throw new ReceivingError("The receiving product does not match its purchase source. Review the linked PO line before saving or posting.", 409, { code: "RECEIVING_SOURCE_PRODUCT_MISMATCH", receivingLineId: line.id, purchaseOrderLineId: line.purchaseOrderLineId });
    }
    if (line.inboundShipmentLineId) {
      const result = await tx.execute(sql`SELECT inbound_shipment_id, purchase_order_id, purchase_order_line_id, qty_shipped FROM procurement.inbound_shipment_lines WHERE id = ${line.inboundShipmentLineId}`);
      const shipmentSource = result.rows?.[0];
      if (!shipmentSource || shipmentSource.inbound_shipment_id !== order.inboundShipmentId || shipmentSource.purchase_order_line_id !== line.purchaseOrderLineId || shipmentSource.purchase_order_id !== source.purchaseOrderId) {
        throw new ReceivingError("The receiving shipment-line link is inconsistent. Review the original shipment source before posting.", 409, { code: "RECEIVING_SHIPMENT_SOURCE_MISMATCH", receivingLineId: line.id });
      }
      receiptInteger(shipmentSource.qty_shipped, "Shipment source pieces", true);
    }
  }

  async updateLine(lineId: number, input: Record<string, unknown>, actorId?: string | null) {
    const { expectedUnitVersion, expectedUnitsPerVariant, confirmLegacyUnit, ...fields } = input;
    assertOnlyAllowedFields(fields, RECEIVING_LINE_EDITABLE_FIELDS, "Receiving line update");
    if (Object.keys(fields).length === 0) throw new ReceivingError("Receiving line update requires at least one field", 400);
    if (confirmLegacyUnit !== undefined && confirmLegacyUnit !== true) throw new ReceivingError("confirmLegacyUnit must be true when supplied", 400);
    const expectedFactor = confirmLegacyUnit === true
      ? receiptInteger(expectedUnitsPerVariant, "Reviewed receive pack size", true)
      : null;
    if (confirmLegacyUnit !== true && expectedUnitsPerVariant !== undefined) {
      throw new ReceivingError("A reviewed pack size is only accepted with explicit legacy unit confirmation.", 400);
    }
    const changesUnits = ["productVariantId", "expectedQty", "receivedQty", "damagedQty", "productId"].some((field) => field in fields);
    if (changesUnits && (typeof expectedUnitVersion !== "string" || !/^[a-f0-9]{64}$/.test(expectedUnitVersion))) {
      throw new ReceivingError("Refresh and review the current receipt units before saving.", 409, { code: "RECEIVING_UNIT_VERSION_REQUIRED" });
    }
    if (changesUnits && !actorId) throw new ReceivingError("An authenticated actor is required to change receipt units.", 401);

    return await this.db.transaction(async (tx) => {
      // Count/unit changes participate in the same inventory proof snapshot as
      // supplier credits. Acquire the graph before receipt and PO row locks.
      if (changesUnits) await lockInventoryCostGraph(tx);
      const { line, order } = await this.lockReceivingLineAndOrder(tx, lineId);
      await assertReceivingQuarantineLineEditable(tx, lineId, Object.keys(fields));
      if (changesUnits && receivingUnitVersion(line) !== expectedUnitVersion) {
        throw new ReceivingError("Receipt counts or units changed. Refresh, review the current line, and save again.", 409, { code: "RECEIVING_UNIT_VERSION_CONFLICT", receivingLineId: lineId });
      }
      const updates = this.normalizeLineMutation(fields, line);
      if ("productVariantId" in updates) {
        if (!updates.productVariantId) throw new ReceivingError("A recorded receive unit cannot be cleared; select a valid variant.", 409);
        if (["expectedQty", "receivedQty", "damagedQty"].some((field) => field in updates)) {
          throw new ReceivingError("Change the receive unit separately from its counts so each quantity is converted exactly.", 400);
        }
        const variant = await this.loadReceiveVariant(tx, Number(updates.productVariantId), line.productId);
        await this.assertReceiptSourceProduct(tx, line, order, variant.productId);
        if (line.unitsPerVariantSnapshot == null) {
          if (confirmLegacyUnit !== true || (line.productVariantId != null && variant.id !== line.productVariantId)) {
            throw new ReceivingError("Confirm the current line's count unit before converting a legacy receipt.", 409, { code: "RECEIVING_UNIT_CONFIRMATION_REQUIRED", receivingLineId: lineId });
          }
          if (variant.unitsPerVariant !== expectedFactor) {
            throw new ReceivingError("The selected catalog pack changed. Refresh and review the count unit before confirming it.", 409, {
              code: "RECEIVING_UNIT_CHANGED", receivingLineId: lineId, productVariantId: variant.id,
            });
          }
          // Explicit operator attestation of an unposted legacy count unit.
          // Posted history is immutable and cannot reach this method.
        } else {
          if (confirmLegacyUnit) throw new ReceivingError("A recorded unit must be converted, not reinterpreted.", 409);
          Object.assign(updates, convertReceiptCounts(line, line.unitsPerVariantSnapshot, variant.unitsPerVariant));
        }
        updates.productId = variant.productId;
        updates.unitsPerVariantSnapshot = variant.unitsPerVariant;
        // The receipt's scan/display identity must follow its saved count
        // configuration too. The unit audit retains the original source label.
        if (variant.sku !== null) updates.sku = variant.sku;
      } else if (confirmLegacyUnit) {
        throw new ReceivingError("Unit confirmation requires an explicit receive variant.", 400);
      }
      if ("productId" in updates && !("productVariantId" in updates) && updates.productId !== line.productId) {
        throw new ReceivingError("Select the receive variant to change an unresolved product; a linked product cannot be patched independently.", 409);
      }
      if (line.inboundShipmentLineId && "expectedQty" in fields && fields.expectedQty !== line.expectedQty) {
        throw new ReceivingError("Expected pieces come from the shipment source. Record the actual count without rewriting the source expectation.", 409, { code: "RECEIVING_EXPECTED_SOURCE_IMMUTABLE" });
      }
      const next = { ...line, ...updates };
      if ("putawayLocationId" in updates && next.putawayLocationId) await this.validateLocations(tx, order, [next]);
      if (changesUnits && next.unitsPerVariantSnapshot != null) this.validateReceiptBaseCounts(next, next.unitsPerVariantSnapshot);
      if ("receivedQty" in updates || "expectedQty" in updates) {
        // The database defaults untouched counts to zero. Preserve the operator's
        // explicit zero across bulk completion and unit-only changes.
        const savedZero = next.receivedQty === 0 && ("receivedQty" in fields || line.status === "counted_zero");
        updates.status = savedZero ? "counted_zero" : this.receivingLineStatus(Number(next.receivedQty), Number(next.expectedQty));
      }
      const now = this.clock();
      const changesCost = ["unitCost", "unitCostMills"].some((field) => field in updates && updates[field] !== line[field]);
      if (changesCost) {
        if (!actorId) throw new ReceivingError("An authenticated actor is required to change receipt costs.", 401);
        updates.costSourceKind = "manual_override";
        updates.costSourceEvidence = { actorId, recordedAt: now.toISOString(), before: { unitCost: line.unitCost, unitCostMills: line.unitCostMills }, after: { unitCost: updates.unitCost ?? line.unitCost, unitCostMills: updates.unitCostMills ?? line.unitCostMills }, state: "review_required" };
      }
      if (changesUnits || changesCost) updates.updatedAt = now;
      const updated = await this.storage.updateReceivingLine(lineId, updates, tx);
      await this.updateReceivingOrderTotals(line.receivingOrderId, tx);
      if (changesUnits || changesCost) {
        await insertAuditEventSql(tx, {
          timestamp: now,
          actor: actorId,
          action: changesCost ? "procurement.receiving.cost_override" : "procurement.receiving.units",
          target: `receiving-line:${lineId}`,
          changesJson: JSON.stringify({ before: line, after: updated }),
          contextJson: JSON.stringify({ receivingOrderId: line.receivingOrderId, receivingLineId: lineId, legacyUnitConfirmed: confirmLegacyUnit === true }),
        });
      }
      return withReceivingUnitVersion(updated);
    });
  }

  async deleteLine(lineId: number): Promise<boolean> {
    receiptInteger(lineId, "Receiving line ID", true);
    return await this.db.transaction(async (tx) => {
      const { line, order } = await this.lockReceivingLineAndOrder(tx, lineId);
      await assertNoReceivingCustodyHistory(tx, { receivingLineId: lineId });
      // An ordinary add cannot recreate a PO or shipment assignment. Deleting
      // it can strand an open receipt or erase one of its consolidated owners.
      if (order.purchaseOrderId != null || order.inboundShipmentId != null || order.sourceType === "shipment"
        || line.purchaseOrderLineId != null || line.inboundShipmentLineId != null) {
        throw new ReceivingError("Keep the delivery line. Record zero if nothing arrived.", 409,
          { code: "RECEIVING_SOURCE_LINE_REQUIRED", receivingOrderId: order.id, receivingLineId: line.id });
      }
      const deleted = await this.storage.deleteReceivingLine(lineId, tx);
      if (deleted) {
        await this.updateReceivingOrderTotals(line.receivingOrderId, tx);
      }
      return deleted;
    });
  }

  async deleteOrder(orderId: number, userId?: string): Promise<boolean> {
    // Compatibility entry point: list deletion has the same draft-only rules
    // and durable audit as the detail screen's discard command.
    await this.discardDraftReceivingOrder(orderId, userId);
    return true;
  }

  private normalizeLineMutation(
    input: Record<string, unknown>,
    existing: Record<string, unknown> | null,
  ): Record<string, unknown> {
    const normalized: Record<string, unknown> = { ...input };
    for (const field of ["expectedQty", "receivedQty", "damagedQty"] as const) {
      if (field in normalized) {
        normalized[field] = receiptInteger(normalized[field], field);
      }
    }
    for (const field of ["productVariantId", "productId", "putawayLocationId"] as const) {
      if (field in normalized) {
        normalized[field] = normalizeOptionalPositiveId(normalized[field], field);
      }
    }
    for (const field of ["unitCost", "unitCostMills"] as const) {
      if (field in normalized && normalized[field] !== null) {
        normalized[field] = requireNonNegativeInteger(normalized[field], field);
      }
    }
    if (existing && "productVariantId" in normalized && existing.putawayComplete === 1) {
      throw new ReceivingError("A put-away receiving line cannot change its product variant", 409, {
        code: "PUTAWAY_RECEIVING_LINE_IMMUTABLE",
        receivingLineId: existing.id,
      });
    }
    return normalized;
  }

  private receivingLineStatus(receivedQty: number, expectedQty: number): string {
    return receivingLineStatus(receivedQty, expectedQty);
  }

  async open(orderId: number, userId: string | null) {
    const { order, updated } = await this.db.transaction(async (tx) => {
      const lockedOrder = await this.lockReceivingOrder(tx, orderId);
      if (lockedOrder.status !== "draft") {
        throw new ReceivingError("Can only open orders in draft status");
      }
      const opened = await this.storage.updateReceivingOrder(orderId, {
        status: "open",
        receivedBy: userId,
        receivedDate: this.clock(),
      }, tx);
      return { order: lockedOrder, updated: opened };
    });

    const lines = await this.storage.getReceivingLines(orderId);
    const vendor = order.vendorId ? await this.storage.getVendorById(order.vendorId) : null;
    return { ...updated, lines: lines.map(withReceivingUnitVersion), vendor };
  }

  // ─── Split Uneven Case + Loose Remainder Line ─────────────────

  async splitLine(
    lineId: number,
    input: {
      packVariantId: number;
      packCount: number;
      remainderVariantId: number;
      remainderReceivedQty?: number;
      packPutawayLocationId?: number | null;
      remainderPutawayLocationId?: number | null;
      expectedUnitVersion: string;
    },
    actorId: string | null,
  ) {
    if (!actorId?.trim()) {
      throw new ReceivingError("An authenticated actor is required to split a receipt line.", 401);
    }
    const packVariantId = receiptInteger(input?.packVariantId, "Pack variant ID", true);
    const packCount = receiptInteger(input?.packCount, "Pack count", true);
    const remainderVariantId = receiptInteger(input?.remainderVariantId, "Remainder variant ID", true);
    if (packVariantId === remainderVariantId) {
      throw new ReceivingError("Select two different pack sizes when splitting Cases + Loose Remainder.", 400, {
        code: "INVALID_RECEIVING_SPLIT_VARIANTS",
      });
    }
    const expectedUnitVersion = input?.expectedUnitVersion;
    if (typeof expectedUnitVersion !== "string" || !/^[a-f0-9]{64}$/.test(expectedUnitVersion)) {
      throw new ReceivingError("Refresh and review the current receipt units before splitting.", 409, {
        code: "RECEIVING_UNIT_VERSION_REQUIRED",
      });
    }

    const result = await this.db.transaction(async (tx) => {
      await lockInventoryCostGraph(tx);
      const { line, order } = await this.lockReceivingLineAndOrder(tx, lineId);
      this.assertReceivingOrderMutable(order);
      await assertNoReceivingCustodyHistory(tx, { receivingLineId: lineId });
      if (line.putawayComplete === 1) {
        throw new ReceivingError("A put-away receiving line cannot be split.", 409, {
          code: "PUTAWAY_RECEIVING_LINE_IMMUTABLE",
          receivingLineId: lineId,
        });
      }
      if (receivingUnitVersion(line) !== expectedUnitVersion) {
        throw new ReceivingError(
          "Receipt counts or units changed. Refresh, review the current line, and split again.",
          409,
          { code: "RECEIVING_UNIT_VERSION_CONFLICT", receivingLineId: lineId },
        );
      }
      if (Number(line.damagedQty) > 0) {
        throw new ReceivingError(
          "Resolve or clear damaged counts before splitting this receipt line.",
          409,
          { code: "RECEIVING_SPLIT_DAMAGED_CONFLICT", receivingLineId: lineId },
        );
      }
      if (line.unitsPerVariantSnapshot == null) {
        throw new ReceivingError(
          "Confirm the receive unit on this legacy line before splitting.",
          409,
          { code: "RECEIVING_UNIT_CONFIRMATION_REQUIRED", receivingLineId: lineId },
        );
      }

      const packVariant = await this.loadReceiveVariant(tx, packVariantId, line.productId);
      const remainderVariant = await this.loadReceiveVariant(tx, remainderVariantId, packVariant.productId);
      await this.assertReceiptSourceProduct(tx, line, order, packVariant.productId);

      if (packVariant.unitsPerVariant <= remainderVariant.unitsPerVariant) {
        throw new ReceivingError(
          "The case/pack configuration must hold more pieces than the loose remainder configuration.",
          400,
          {
            code: "INVALID_RECEIVING_SPLIT_HIERARCHY",
            packUnits: packVariant.unitsPerVariant,
            remainderUnits: remainderVariant.unitsPerVariant,
          },
        );
      }

      const currentFactor = receiptInteger(line.unitsPerVariantSnapshot, "Current receive pack size", true);
      const totalExpectedBase = receiptInteger(Number(line.expectedQty || 0) * currentFactor, "Expected pieces");
      const totalCurrentReceivedBase = receiptInteger(Number(line.receivedQty || 0) * currentFactor, "Received pieces");
      const packPieces = receiptInteger(packCount * packVariant.unitsPerVariant, "Case pieces", true);

      let packExpectedQty = 0;
      let remainderExpectedQty = 0;
      if (totalExpectedBase > 0) {
        if (packPieces > totalExpectedBase) {
          throw new ReceivingError(
            `Splitting ${packCount} × ${packVariant.unitsPerVariant} (${packPieces} pieces) exceeds the line's expected ${totalExpectedBase} pieces.`,
            400,
            {
              code: "RECEIVING_SPLIT_EXCEEDS_EXPECTED",
              packPieces,
              totalExpectedBase,
            },
          );
        }
        const remainderExpectedBase = totalExpectedBase - packPieces;
        if (remainderExpectedBase % remainderVariant.unitsPerVariant !== 0) {
          throw new ReceivingError(
            `Remaining ${remainderExpectedBase} expected pieces cannot be represented in packs of ${remainderVariant.unitsPerVariant}.`,
            409,
            {
              code: "RECEIVING_UNIT_CONVERSION_INEXACT",
              remainderExpectedBase,
              remainderUnits: remainderVariant.unitsPerVariant,
            },
          );
        }
        packExpectedQty = packCount;
        remainderExpectedQty = remainderExpectedBase / remainderVariant.unitsPerVariant;
      }

      let remainderReceivedQty: number;
      if (input.remainderReceivedQty !== undefined) {
        remainderReceivedQty = receiptInteger(input.remainderReceivedQty, "Remainder received count");
      } else if (totalCurrentReceivedBase > packPieces) {
        const leftoverReceivedBase = totalCurrentReceivedBase - packPieces;
        if (leftoverReceivedBase % remainderVariant.unitsPerVariant !== 0) {
          throw new ReceivingError(
            "Provide an explicit remainder received count for the loose configuration.",
            400,
            { code: "RECEIVING_SPLIT_REMAINDER_REQUIRED" },
          );
        }
        remainderReceivedQty = leftoverReceivedBase / remainderVariant.unitsPerVariant;
      } else {
        remainderReceivedQty = remainderExpectedQty;
      }

      this.validateReceiptBaseCounts(
        { expectedQty: packExpectedQty, receivedQty: packCount, damagedQty: 0 },
        packVariant.unitsPerVariant,
      );
      this.validateReceiptBaseCounts(
        { expectedQty: remainderExpectedQty, receivedQty: remainderReceivedQty, damagedQty: 0 },
        remainderVariant.unitsPerVariant,
      );

      const resolvedPackLocationId =
        input.packPutawayLocationId !== undefined
          ? normalizeOptionalPositiveId(input.packPutawayLocationId, "packPutawayLocationId")
          : (line.putawayLocationId ?? order.receivingLocationId ?? null);
      const resolvedRemainderLocationId =
        input.remainderPutawayLocationId !== undefined
          ? normalizeOptionalPositiveId(input.remainderPutawayLocationId, "remainderPutawayLocationId")
          : (line.putawayLocationId ?? order.receivingLocationId ?? null);

      const locationsToValidate = [resolvedPackLocationId, resolvedRemainderLocationId]
        .filter((locId): locId is number => typeof locId === "number" && locId > 0)
        .map((locationId) => ({ putawayLocationId: locationId }));
      if (locationsToValidate.length > 0) {
        await this.validateLocations(tx, order, locationsToValidate);
      }

      const packCatalogVariant = await this.storage.getProductVariantById?.(packVariant.id, tx);
      const remainderCatalogVariant = await this.storage.getProductVariantById?.(remainderVariant.id, tx);
      const now = this.clock();

      const updatedPackLine = await this.storage.updateReceivingLine(
        lineId,
        {
          productId: packVariant.productId,
          productVariantId: packVariant.id,
          sku: packVariant.sku ?? packCatalogVariant?.sku ?? line.sku,
          productName: packCatalogVariant?.name ? `${line.productName || packCatalogVariant.name}` : line.productName,
          barcode: packCatalogVariant?.barcode ?? line.barcode ?? null,
          unitsPerVariantSnapshot: packVariant.unitsPerVariant,
          expectedQty: packExpectedQty,
          receivedQty: packCount,
          damagedQty: 0,
          putawayLocationId: resolvedPackLocationId,
          status: this.receivingLineStatus(packCount, packExpectedQty),
          updatedAt: now,
        },
        tx,
      );

      const createdRemainderLine = await this.storage.createReceivingLine(
        {
          receivingOrderId: order.id,
          productId: remainderVariant.productId,
          productVariantId: remainderVariant.id,
          sku: remainderVariant.sku ?? remainderCatalogVariant?.sku ?? line.sku,
          productName: line.productName ?? remainderCatalogVariant?.name ?? null,
          barcode: remainderCatalogVariant?.barcode ?? null,
          unitsPerVariantSnapshot: remainderVariant.unitsPerVariant,
          expectedQty: remainderExpectedQty,
          receivedQty: remainderReceivedQty,
          damagedQty: 0,
          purchaseOrderLineId: line.purchaseOrderLineId ?? null,
          inboundShipmentLineId: line.inboundShipmentLineId ?? null,
          unitCost: line.unitCost ?? null,
          unitCostMills: line.unitCostMills ?? null,
          costSourceKind: line.costSourceKind ?? null,
          costSourceEvidence: line.costSourceEvidence ?? null,
          putawayLocationId: resolvedRemainderLocationId,
          putawayComplete: 0,
          status: input.remainderReceivedQty === 0 ? "counted_zero" : this.receivingLineStatus(remainderReceivedQty, remainderExpectedQty),
          notes: line.notes
            ? `${line.notes} (Split remainder from line #${lineId})`
            : `Split remainder from line #${lineId}`,
          createdAt: now,
          updatedAt: now,
        },
        tx,
      );

      const allLines = await this.updateReceivingOrderTotals(order.id, tx);
      const updatedOrder = await this.storage.getReceivingOrderById(order.id, tx);
      await insertAuditEventSql(tx, {
        timestamp: now,
        actor: actorId,
        action: "procurement.receiving.line_split",
        target: `receiving-line:${lineId}`,
        changesJson: JSON.stringify({
          before: line,
          after: { packLine: updatedPackLine, remainderLine: createdRemainderLine },
        }),
        contextJson: JSON.stringify({
          receivingOrderId: order.id,
          sourceReceivingLineId: lineId,
          remainderReceivingLineId: createdRemainderLine.id,
        }),
      });

      return {
        order: updatedOrder,
        lines: allLines,
        packLine: updatedPackLine,
        remainderLine: createdRemainderLine,
      };
    });

    const vendor = result.order?.vendorId ? await this.storage.getVendorById(result.order.vendorId) : null;
    return {
      order: { ...result.order, lines: result.lines.map(withReceivingUnitVersion), vendor },
      packLine: withReceivingUnitVersion(result.packLine),
      remainderLine: withReceivingUnitVersion(result.remainderLine),
    };
  }

  // ─── Close ────────────────────────────────────────────────────

  private async replayClosedReceipt(order: { id: number }) {
    const lines = await this.storage.getReceivingLines(order.id);
    const costReconciliation = await readReceiptCostOutcome(this.db, order.id);
    emitWorkflowEvent({ version: 1, workflow: "procurement.receiving", owner: "procurement",
      event: "procurement.receiving.close_receipt_replayed", outcome: "replayed",
      receivingOrderId: order.id, operationId: `receiving-close:${order.id}`, attemptId: newWorkflowAttemptId() });
    return { ...this.buildCloseResult(order, lines), replayed: true, costReconciliation };
  }

  private assertQuarantineDestination(type: string | null | undefined) {
    if (type !== "pick" && type !== "reserve") throw new ReceivingQuarantineError("RECEIVING_CUSTODY_SOURCE_MISMATCH",
      "Choose an active pick or reserve bin for accepted quarantine goods.");
  }

  private assertCloseHasGoods(order: ReceivingOrder, lines: readonly ReceivingLine[], hasObservation: boolean) {
    if (lines.some(line => line.damagedQty > 0)) {
      throw new ReceivingQuarantineError("RECEIVING_DAMAGE_CUSTODY_REQUIRED",
        "Review accepted and held quantities in quarantine before closing a receipt with damaged goods.");
    }
    for (const line of lines) receiptInteger(line.receivedQty, "Received quantity");
    if (hasObservation || lines.some(line => line.receivedQty > 0)) return;
    throw new ReceivingError("Enter received quantities or record goods in quarantine before closing this receipt.", 409, {
      code: order.sourceType === "shipment" ? "ZERO_SHIPMENT_RECEIPT_NOT_CLOSABLE" : "EMPTY_RECEIPT_NOT_CLOSABLE",
      receivingOrderId: order.id, expectedLineCount: lines.length,
      expectedTotalUnits: lines.reduce((sum, line) => sum + (line.expectedQty ?? 0), 0),
    });
  }

  receiptLineOwners(lines: readonly Pick<ReceivingLine, "purchaseOrderLineId">[]) {
    return readReceiptLineOwners(this.db, lines.flatMap(line => line.purchaseOrderLineId ? [line.purchaseOrderLineId] : []));
  }

  private async lockCustodyLineOwner(
    tx: ReceivingIntegrityTransaction, order: ReceivingOrder, line: ReceivingLine,
  ): Promise<number | null> {
    // The order is locked. Only the complete set of lines proves why a
    // consolidated shipment has no PO header. A single SKU cannot prove it.
    const consolidated = order.inboundShipmentId != null && order.purchaseOrderId == null;
    const lines = consolidated ? await this.storage.getReceivingLines(order.id, tx) : [line];
    const { owners } = await this.resolveReceiptOwners(tx, order, lines, true);
    const ownerId = owners.get(line.id);
    if (consolidated && !ownerId) {
      throw new ReceivingQuarantineError("RECEIVING_CUSTODY_TARGET_CHANGED",
        "The selected receiving line is no longer part of this shipment.");
    }
    return ownerId ?? null;
  }

  private async resolveReceiptOwners(
    tx: ReceivingIntegrityTransaction, order: ReceivingOrder, lines: readonly ReceivingLine[], lock: boolean,
  ) {
    const owners = new Map<number, number>();
    if (order.purchaseOrderId) {
      for (const line of lines) owners.set(line.id, order.purchaseOrderId);
    } else if (order.inboundShipmentId) {
      const links = await readReceiptLineOwners(tx, lines.flatMap(line => line.purchaseOrderLineId ? [line.purchaseOrderLineId] : []));
      for (const line of lines) {
        const owner = line.purchaseOrderLineId && links.get(line.purchaseOrderLineId);
        if (order.sourceType !== "shipment" || !owner || !line.inboundShipmentLineId) {
          throw new ReceivingError("Choose the exact shipment and purchase line for each item in this consolidated delivery.", 409,
            { code: "RECEIVING_SHIPMENT_SOURCE_MISMATCH", receivingLineId: line.id });
        }
        owners.set(line.id, owner.purchaseOrderId);
      }
    }
    const ids = [...new Set(order.purchaseOrderId ? [order.purchaseOrderId] : owners.values())].sort((a, b) => a - b);
    // Only the consolidated start command omits the header PO. A single
    // source with a missing header is damaged evidence, even for a unique SKU.
    if (order.inboundShipmentId && !order.purchaseOrderId && ids.length < 2) {
      throw new ReceivingError("This shipment is missing the order that owns its receipt.", 409,
        { code: "RECEIVING_SHIPMENT_SOURCE_MISMATCH", receivingOrderId: order.id });
    }
    if (lock) {
      for (const id of ids) {
        await tx.execute(sql`SELECT id FROM procurement.purchase_orders WHERE id = ${id} FOR UPDATE`);
        await tx.execute(sql`SELECT id FROM procurement.purchase_order_lines WHERE purchase_order_id = ${id} ORDER BY id FOR UPDATE`);
      }
    }
    return { ids, owners };
  }

  /** Read-only preview and locked post share the same admission decisions.
   * No resolved source or destination is persisted until review is verified. */
  private async prepareReceiptClose(
    tx: ReceivingIntegrityTransaction, order: ReceivingOrder, saved: readonly ReceivingLine[], actor: string | null, lock: boolean,
  ) {
    const orderId = order.id;
    const custody = await readCloseCustodyEvidence(tx, orderId);
    this.assertCloseHasGoods(order, saved, custody.observations.length > 0);
    const quarantineAcceptanceLineIds = new Set(custody.acceptances.map(row => row.receiving_line_id));
    const { ids, owners } = await this.resolveReceiptOwners(tx, order, saved, lock);
    const counted = saved.filter(line => line.receivedQty > 0);
    const dock = counted.some(line => !line.putawayLocationId)
      ? order.receivingLocationId ?? await readDefaultWarehouseReceivingDock(tx, order.warehouseId, lock)
      : null;
    const missing = counted.filter(line => !line.productVariantId || (!line.putawayLocationId && !dock));
    if (missing.length) {
      throw new ReceivingError(`${missing.length} received line(s) cannot be processed`, 400, {
        issues: missing.map(line => ({ lineId: line.id, sku: line.sku || "(no SKU)",
          missingVariant: !line.productVariantId, missingLocation: !line.putawayLocationId && !dock })),
        hint: "Link SKUs to product variants and assign putaway locations (or configure a warehouse receiving dock) before closing.",
      });
    }
    const variants = new Map<number, Awaited<ReturnType<ReceivingService["loadReceiveVariant"]>>>();
    for (const id of [...new Set(counted.map(line => line.productVariantId!))].sort((a, b) => a - b)) {
      variants.set(id, await this.loadReceiveVariant(tx, id, undefined, lock));
    }
    for (const line of counted) {
      const variant = variants.get(line.productVariantId!)!;
      if (line.unitsPerVariantSnapshot == null) {
        throw new ReceivingError("Confirm the receive unit on each legacy line before closing this receipt.", 409,
          { code: "RECEIVING_UNIT_CONFIRMATION_REQUIRED", receivingLineId: line.id });
      }
      if (line.unitsPerVariantSnapshot !== variant.unitsPerVariant || (line.productId != null && line.productId !== variant.productId)) {
        throw new ReceivingError("The selected catalog pack differs from the recorded receipt unit. Review and convert the receive unit before closing.", 409,
          { code: "RECEIVING_UNIT_SOURCE_CHANGED", receivingLineId: line.id });
      }
      this.validateReceiptBaseCounts(line, line.unitsPerVariantSnapshot);
      await this.assertReceiptSourceProduct(tx, line, order, variant.productId);
    }
    const lines = [...saved].sort((a, b) => a.id - b.id).map(line => ({
      ...line, putawayLocationId: line.receivedQty > 0 ? line.putawayLocationId ?? dock : line.putawayLocationId,
    }));
    await this.validateLocations(tx, order, lines, { lock });
    const locationTypes = await readReceivingLocationTypes(tx, lines.flatMap(line =>
      line.receivedQty > 0 && line.putawayLocationId ? [line.putawayLocationId] : []));
    for (const line of lines) {
      if (quarantineAcceptanceLineIds.has(line.id) && line.putawayLocationId) {
        this.assertQuarantineDestination(locationTypes.get(line.putawayLocationId));
      }
    }
    const groups = [];
    for (const purchaseOrderId of ids.length ? ids : [null]) {
      const subset = lines.filter(line => (owners.get(line.id) ?? null) === purchaseOrderId);
      const input = { receivingOrderId: orderId, purchaseOrderId, inboundShipmentId: order.inboundShipmentId ?? null };
      const evidence = await readReceivingCloseSources(tx, {
        ...input, lines: subset.map(line => ({ id: line.id,
          productId: variants.get(line.productVariantId!)?.productId ?? line.productId ?? null,
          purchaseOrderLineId: line.purchaseOrderLineId ?? null, inboundShipmentLineId: line.inboundShipmentLineId ?? null,
          receivedQty: line.receivedQty, damagedQty: line.damagedQty })),
      }, lock);
      const sources = new Map(evidence.sources.map(source => [source.receivingLineId, source]));
      const resolved = subset.map(line => {
        const source = sources.get(line.id);
        return source ? { ...line, purchaseOrderLineId: source.purchaseOrderLineId, inboundShipmentLineId: source.inboundShipmentLineId } : line;
      });
      const assignments = purchaseOrderId ? await readPurchaseAssignments(tx, purchaseOrderId, lock) : [];
      const heldByPurchaseLine = purchaseOrderId && !order.inboundShipmentId
        ? await readPoDirectHeldPieces(tx, purchaseOrderId) : new Map<number, number>();
      try {
        await assertShipmentReceiptCustodyAdmission(tx, { ...input, lines: resolved });
        if (purchaseOrderId && !order.inboundShipmentId) {
          await assertPoDirectReceiptCustodyAdmission(tx, { receivingOrderId: orderId, purchaseOrderId,
            lines: resolved, assignments, heldByPurchaseLine });
        }
      } catch (error) {
        if (error instanceof ShipmentReceiptCoverageError || error instanceof PoDirectCustodySourceError) {
          logger.warn("procurement.receiving.custody_admission_rejected", {
            event: "procurement.receiving.custody_admission_rejected", command: lock ? "close_receipt" : "review_receipt",
            actorId: actor, ...input, code: error.details.code });
        }
        throw error;
      }
      const overLines = purchaseOrderId ? reviewReceiptCounts({ ...input, lines: resolved, balances: evidence.purchaseLines,
        assignments, acceptanceLineIds: quarantineAcceptanceLineIds, heldByPurchaseLine }) : [];
      groups.push({ purchaseOrderId, lines: resolved, overLines, ...evidence,
        held: [...heldByPurchaseLine.entries()].sort(([a], [b]) => a - b), assignments });
    }
    const overLines = groups.flatMap(group => group.overLines);
    const reviewLines = groups.flatMap(group => group.lines.map(line => ({
      lineId: line.id, purchaseOrderId: group.purchaseOrderId,
      purchaseOrderLineId: line.purchaseOrderLineId ?? null, inboundShipmentLineId: line.inboundShipmentLineId ?? null,
      sku: line.sku ?? null, productName: line.productName ?? null, destinationId: line.putawayLocationId ?? null,
      receivedQty: line.receivedQty, unitsPerVariant: line.unitsPerVariantSnapshot ?? null,
      acceptedPieces: line.receivedQty ? line.receivedQty * line.unitsPerVariantSnapshot! : 0,
      expectedPieces: line.unitsPerVariantSnapshot ? receiptInteger(line.expectedQty * line.unitsPerVariantSnapshot, "Expected pieces") : null,
    }))).sort((a, b) => a.lineId - b.lineId);
    const reviewVersion = createHash("sha256").update(canonicalJson({
      actor, order, saved: receivingLinesSnapshot(saved), groups, custody, lines: reviewLines,
      variancePolicy: procurementVariancePolicy,
      variants: [...variants.values()], locations: [...locationTypes.entries()].sort(([a], [b]) => a - b),
    })).digest("hex");
    return { review: { status: order.status, reviewVersion, overLines, lines: reviewLines }, groups, owners, locationTypes, receiveVariants: variants };
  }

  async reviewClose(tx: ReceivingIntegrityTransaction, orderId: number, userId: string | null) {
    const order = await this.storage.getReceivingOrderById(orderId, tx);
    if (!order) throw new ReceivingError("Receiving order not found", 404);
    this.assertReceivingOrderMutable(order);
    const lines = await this.storage.getReceivingLines(orderId, tx);
    return (await this.prepareReceiptClose(tx, order, lines, userId, false)).review;
  }

  async close(orderId: number, userId: string | null, options: { allowOverReceipt?: boolean; reviewVersion?: string } = {}) {
    const order = await this.storage.getReceivingOrderById(orderId);
    if (!order) throw new ReceivingError("Receiving order not found", 404);
    if (order.status === "cancelled") throw new ReceivingError("Order already cancelled");
    if (order.status === "closed") return this.replayClosedReceipt(order);
    const lines: ReceivingLine[] = await this.storage.getReceivingLines(orderId);
    this.assertCloseHasGoods(order, lines, !lines.some(line => line.receivedQty > 0) && await readReceiptCustodyPresence(this.db, orderId));
    const snapshot = { order: canonicalJson(order), lines: receivingLinesSnapshot(lines) };
    const commit = await this.db.transaction(async tx => {
      await lockInventoryCostGraph(tx);
      await lockReceivingCustodyFence(tx, "write");
      const current = await this.lockReceivingOrder(tx, orderId);
      if (current.status === "closed") return { afterCommit: () => this.replayClosedReceipt(current) };
      return this.postLockedReceipt(tx, current, userId, options, snapshot);
    });
    return commit.afterCommit();
  }

  async closeInTransaction(
    tx: ReceivingIntegrityTransaction, orderId: number, userId: string | null,
    options: CloseOptions = {},
  ) {
    await lockInventoryCostGraph(tx);
    await lockReceivingCustodyFence(tx, "write");
    return this.postLockedReceipt(tx, await this.lockReceivingOrder(tx, orderId), userId, options);
  }

  private async postLockedReceipt(
    tx: ReceivingIntegrityTransaction, order: ReceivingOrder, userId: string | null,
    options: CloseOptions,
    snapshot?: { order: string; lines: string },
  ) {
    this.assertReceivingOrderMutable(order);
    const orderId = order.id;
    const changed = () => new ReceivingError("This delivery changed after review. Reload and check the saved counts before closing.", 409,
      { code: "RECEIVING_CLOSE_SNAPSHOT_CHANGED", receivingOrderId: orderId });
    await tx.execute(sql`SELECT id FROM procurement.receiving_lines WHERE receiving_order_id=${orderId} ORDER BY id FOR UPDATE`);
    const saved: ReceivingLine[] = await this.storage.getReceivingLines(orderId, tx);
    if (snapshot && (snapshot.order !== canonicalJson(order) || snapshot.lines !== receivingLinesSnapshot(saved))) throw changed();
    const { review, groups, owners, locationTypes, receiveVariants } = await this.prepareReceiptClose(tx, order, saved, userId, true);
    const { reviewVersion, overLines } = review;
    // Validate the public ETag against the locked admission decision before
    // any inventory, purchase, audit or durable cost writes.
    const confirmedVersion = options.verifyLockedReview ? await options.verifyLockedReview(review) : options.reviewVersion;
    if (options.expectedReviewVersion !== undefined && options.expectedReviewVersion !== reviewVersion) throw changed();
    if (!overLines.length && options.reviewVersion !== undefined && options.reviewVersion !== reviewVersion) throw changed();
    const closeAt = this.clock();
    if (overLines.length) {
      if (!userId?.trim() || !confirmedVariance("excessReceipt", options.allowOverReceipt) || confirmedVersion !== reviewVersion) {
        throw new ReceivingError("Review the extra pieces on this delivery before closing.", 409, {
          code: "SHIPMENT_OVER_RECEIPT_CONFIRMATION_REQUIRED", receivingOrderId: orderId, reviewVersion, overLines,
        });
      }
      await insertAuditEventSql(tx, {
        timestamp: closeAt, actor: userId, action: "procurement.receiving.excess_confirmed", target: `receiving:${orderId}`,
        changesJson: JSON.stringify({ before: { confirmed: false }, after: { confirmed: true, overLines } }),
        contextJson: JSON.stringify({ reviewVersion, purchaseOrderId: order.purchaseOrderId, inboundShipmentId: order.inboundShipmentId }),
      });
    }
    const original = new Map(saved.map(line => [line.id, line]));
    for (const line of review.lines) {
      const savedLine = original.get(line.lineId)!;
      if (line.destinationId && !savedLine.putawayLocationId) {
        await this.storage.updateReceivingLine(line.lineId, { putawayLocationId: line.destinationId }, tx);
      }
      const before = { purchaseOrderLineId: savedLine.purchaseOrderLineId ?? null, inboundShipmentLineId: savedLine.inboundShipmentLineId ?? null };
      const after = { purchaseOrderLineId: line.purchaseOrderLineId, inboundShipmentLineId: line.inboundShipmentLineId };
      if (before.purchaseOrderLineId === after.purchaseOrderLineId && before.inboundShipmentLineId === after.inboundShipmentLineId) continue;
      await this.storage.updateReceivingLine(line.lineId, after, tx);
      await insertAuditEventSql(tx, {
        timestamp: closeAt, actor: userId || "system:receiving", action: "procurement.receiving.source_resolved",
        target: `receiving-line:${line.lineId}`, changesJson: JSON.stringify({ before, after }),
        contextJson: JSON.stringify({ receivingOrderId: orderId }),
      });
    }
    const lines = await this.storage.getReceivingLines(orderId, tx);
    const verified = new Map(review.lines.map(line => [line.lineId, line]));
    for (const line of lines) {
      const selected = verified.get(line.id);
      if (!selected || selected.purchaseOrderLineId !== (line.purchaseOrderLineId ?? null)
          || selected.inboundShipmentLineId !== (line.inboundShipmentLineId ?? null)
          || selected.destinationId !== (line.putawayLocationId ?? null)) throw changed();
      if (line.receivedQty > 0) await this.assertReceiptSourceProduct(tx, line, order, receiveVariants.get(line.productVariantId)!.productId);
    }
    const batchId = `RCV-${orderId}-${closeAt.getTime()}`;
    let totalReceived = 0;
    let linesReceived = 0;
    let dockStagedCount = 0;
    const receivedVariantIds = new Set<number>();
    const expressPutawayVariantIds = new Set<number>();
    const expressPutawayProductIds = new Set<number>();
    const putawayLocationIds = new Set<number>();
    const postCommitInventoryEffects: Array<() => Promise<void>> = [];
    const receivedPurchaseOrderLineIds = new Set<number>();

    for (const line of lines) {
      if (line.receivedQty > 0 && line.productVariantId && line.putawayLocationId) {
        const qtyToAdd = line.receivedQty;
        const purchaseOrderId = owners.get(line.id);

        const inboundShipmentId = order.inboundShipmentId == null ? undefined : Number(order.inboundShipmentId);
        const unitsPerVariant = line.unitsPerVariantSnapshot;
        let lotUnitCostMills: number | undefined;
        let lotPackagingCostMills = 0;
        let lotLandedCostMills = 0;
        let unitCostMills: number | undefined;
        let unitCostCents: number | undefined;
        let costProvisional = 1;
        if (line.purchaseOrderLineId && purchaseOrderId && line.costSourceKind === "purchase_order_line") {
          const evidence = await resolveReceiptCostEvidence(tx, {
            receivingLineId: line.id, purchaseOrderLineId: line.purchaseOrderLineId,
            purchaseOrderId, inboundShipmentId: inboundShipmentId ?? null,
            inboundShipmentLineId: line.inboundShipmentLineId ?? null,
            unitsPerVariantSnapshot: unitsPerVariant, costSourceKind: line.costSourceKind,
          }, userId || "system:receiving", this.clock());
          lotUnitCostMills = evidence.unitCostMills;
          lotPackagingCostMills = evidence.packagingCostMills;
          lotLandedCostMills = evidence.landedCostMills;
          unitCostMills = evidence.productUnitCostMills;
          unitCostCents = millsToCents(unitCostMills);
          costProvisional = evidence.costProvisional;
          await this.storage.updateReceivingLine(line.id, {
            costSourceEvidence: { contractVersion: 1, revisionIds: evidence.revisions.map((revision) => revision.id) },
          }, tx);
        } else {
          const resolved = await resolveReceivingLineCost(line, this.storage as any);
          unitCostMills = resolved.mills;
          unitCostCents = resolved.cents;
          if (unitCostMills !== undefined) {
            const scaled = BigInt(unitCostMills) * BigInt(unitsPerVariant);
            if (scaled > BigInt(Number.MAX_SAFE_INTEGER)) throw new ReceivingError("Receipt cost exceeds the supported mills range", 409, { code: "RECEIPT_COST_OVERFLOW" });
            lotUnitCostMills = Number(scaled);
          }
          if (
            line.costSourceKind === "manual_override" &&
            inboundShipmentId !== undefined &&
            line.inboundShipmentLineId != null &&
            line.purchaseOrderLineId != null
          ) {
            const shipmentSources = await recordShipmentCostRevisions(
              tx as any,
              inboundShipmentId,
              userId || "system:receiving",
              this.clock(),
              { inboundShipmentLineId: line.inboundShipmentLineId },
            );
            const shipmentSource = shipmentSources.revisions.find(
              (rev) => rev.contract.scope.kind === "shipment_line"
                && rev.contract.scope.inboundShipmentLineId === line.inboundShipmentLineId,
            );
            if (shipmentSource && shipmentSource.contract.scope.purchaseOrderLineId === line.purchaseOrderLineId) {
              const src = shipmentSource.contract;
              if (
                ["estimated", "confirmed"].includes(src.evidence) &&
                src.currency === "USD" &&
                src.totalMills !== null &&
                src.totalMills >= 0 &&
                src.basePieces !== null &&
                src.basePieces > 0
              ) {
                const num = BigInt(src.totalMills) * BigInt(unitsPerVariant);
                const den = BigInt(src.basePieces);
                const scaledFreight = (num * BigInt(2) + den) / (den * BigInt(2));
                if (scaledFreight > BigInt(Number.MAX_SAFE_INTEGER)) {
                  throw new ReceivingError("Shipment freight exceeds the supported mills range", 409, { code: "RECEIPT_COST_OVERFLOW" });
                }
                lotLandedCostMills = Number(scaledFreight);
                if (lotLandedCostMills > 0) {
                  const combined = BigInt(lotUnitCostMills ?? 0) + BigInt(lotLandedCostMills);
                  if (combined > BigInt(Number.MAX_SAFE_INTEGER)) {
                    throw new ReceivingError("Combined receipt cost exceeds the supported mills range", 409, { code: "RECEIPT_COST_OVERFLOW" });
                  }
                  lotUnitCostMills = Number(combined);
                }
              }
              await this.storage.updateReceivingLine(line.id, {
                costSourceEvidence: { contractVersion: 1, revisionIds: [shipmentSource.id] },
              }, tx);
            }
          }
          // An old copied number or a manual price is not provenance. Keep its
          // physical receipt possible and its financial state visibly provisional.
        }
        const lotUnitCostCents = lotUnitCostMills === undefined ? undefined : millsToCents(lotUnitCostMills);

        await this.inventoryCore.receiveInventory({
          productVariantId: line.productVariantId,
          warehouseLocationId: line.putawayLocationId,
          qty: qtyToAdd,
          referenceId: batchId,
          notes: `Received from ${order.sourceType === "po" ? `PO ${order.poNumber}` : order.receiptNumber}`,
          userId: userId || undefined,
          unitCostCents: lotUnitCostCents,
          unitCostMills: lotUnitCostMills,
          packagingCostMills: lotPackagingCostMills,
          landedCostMills: lotLandedCostMills,
          unitsPerVariantSnapshot: unitsPerVariant,
          costRecordedAt: closeAt,
          inboundShipmentLineId: line.inboundShipmentLineId ?? undefined,
          receivingOrderId: orderId,
          receivingLineId: line.id,
          purchaseOrderId: purchaseOrderId || undefined,
          purchaseOrderLineId: line.purchaseOrderLineId || undefined,
          inboundShipmentId,
          costProvisional,
          deferUntilCommit: (effect) => postCommitInventoryEffects.push(effect),
        }, tx);
        if (line.purchaseOrderLineId) {
          receivedPurchaseOrderLineIds.add(Number(line.purchaseOrderLineId));
        }

        // Mark line as put away only when posted directly to a non-receiving bin
        // (1-step express shortcut). Quarantine requires such a bin.
        // Lines posted to a `receiving` dock bin (`RCV-DOCK`) stay `putawayComplete = 0`
        // so they populate the Directed Putaway Queue until physically transferred.
        const isDockStaging = locationTypes.get(Number(line.putawayLocationId)) === "receiving";
        const lineUpdates: Record<string, unknown> = {
          putawayComplete: isDockStaging ? 0 : 1,
          status: this.getClosedReceivingLineStatus(line),
        };
        if (typeof unitCostCents === "number") {
          lineUpdates.unitCost = unitCostCents;
        }
        if (typeof unitCostMills === "number") {
          lineUpdates.unitCostMills = unitCostMills;
        }
        await this.storage.updateReceivingLine(line.id, lineUpdates, tx);

        totalReceived += qtyToAdd;
        linesReceived++;
        receivedVariantIds.add(line.productVariantId);
        putawayLocationIds.add(line.putawayLocationId);
        if (isDockStaging) {
          dockStagedCount++;
        } else {
          expressPutawayVariantIds.add(Number(line.productVariantId));
          const resolvedProductId = receiveVariants.get(Number(line.productVariantId))?.productId ?? line.productId;
          if (resolvedProductId != null && Number.isInteger(Number(resolvedProductId))) {
            expressPutawayProductIds.add(Number(resolvedProductId));
          }
        }
      }
    }

    for (const line of lines) {
      if ((Number(line.receivedQty) || 0) > 0) continue;
      const status = this.getClosedReceivingLineStatus(line);
      if (line.status !== status) {
        await this.storage.updateReceivingLine(line.id, { status }, tx);
      }
    }

    // NOTE: cases are intentionally NOT auto-broken into base units on receipt.
    // ATP already pools every variant of a product into one fungible base-unit
    // quantity at query time (atp.service.ts getTotalBaseUnits:
    // SUM(variant_qty * units_per_variant)), then derives each variant's
    // sellable qty as floor(atpBase / unitsPerVariant). So receiving 10 cases
    // makes both 10 cases AND 100 eaches sellable from the same pool without
    // any physical break. Auto-breaking would zero the case level (destroying
    // case-level granularity we actually use), churn extra ledger rows, and
    // smear case cost to per-each at receive time. Real breaks are deliberate
    // physical events driven through break-assembly.use-cases.ts, not a side
    // effect of receiving.

    await enqueueReceiptCostRequests(tx, orderId, [...receivedPurchaseOrderLineIds], userId || "system:receiving", closeAt);

    // Update order totals and close
    const updated = await this.storage.updateReceivingOrder(orderId, {
      status: "closed",
      closedDate: closeAt,
      closedBy: userId,
      receivedLineCount: linesReceived,
      receivedTotalUnits: totalReceived,
    }, tx);
    const reconciledLines = await this.storage.getReceivingLines(orderId, tx);
    const reconciliations: ReceivingCloseReconciliation[] = [];
    for (const group of groups) {
      const open = outstandingAfterReceipt(group.purchaseLines, group.assignments, group.lines);
      const groupLines = reconciledLines
        .filter((line: ReceivingLine) => (owners.get(line.id) ?? null) === group.purchaseOrderId)
        .map((line: ReceivingLine) => ({ ...line, openObligationPieces: open.get(line.purchaseOrderLineId!) }));
      reconciliations.push(await this.reconcileLinkedPurchaseOrder(
        orderId, { ...updated, purchaseOrderId: group.purchaseOrderId }, groupLines, userId, { executor: tx, recordedAt: closeAt },
      ));
    }
    await completeReceivingQuarantineAcceptances(tx, {
      receivingOrderId: orderId, actorId: userId || "system:receiving", recordedAt: closeAt,
    });
    const result = this.buildCloseResult(updated, reconciledLines, Array.from(putawayLocationIds),
      summarizePurchaseReconciliation(reconciliations), {
        dockStagedCount,
        expressPutawayVariantIds: Array.from(expressPutawayVariantIds),
        expressPutawayProductIds: Array.from(expressPutawayProductIds),
      });
    const afterCommit = async () => {
      // The physical receipt and inventory/PO evidence have already committed.
      // Downstream effects and cost reconciliation can still be pending.
      const eventContext = {version:1 as const,workflow:"procurement.receiving" as const,owner:"procurement" as const,
        receivingOrderId:orderId,operationId:`receiving-close:${orderId}`,attemptId:newWorkflowAttemptId()};
      emitWorkflowEvent({...eventContext,event:"procurement.receiving.close_receipt_observed",outcome:"committed"});
      try {
        for (const effect of postCommitInventoryEffects) {
          await effect();
        }

        // Queue channel publication only after the inventory/receiving transaction
        // commits. The durable inventory ledger remains authoritative if a channel
        // enqueue fails and the operator-visible sync monitor can retry it.
        for (const variantId of Array.from(receivedVariantIds)) {
          this.channelSync.queueSyncAfterInventoryChange(variantId).catch((err: any) =>
            logger.warn("procurement.receiving_service", { message: `[ChannelSync] Post-receive sync failed for variant ${variantId}:`, error: err }),
          );
        }

        for (const entry of reconciliations) {
          if (entry.required) await this.purchasing?.afterReceivingOrderClosed?.(entry);
        }
        // Spec D, Part 2: receive-time validation warnings. Advisory only —
        // evaluation or persistence failures must never fail the close.
        if (this.receiveWarningEvaluator && this.receiveWarningReporter) {
          try {
            const warnings = await this.receiveWarningEvaluator.evaluateOrder(orderId);
            if (warnings.length > 0) {
              await this.receiveWarningReporter({
                receivingOrderId: orderId,
                purchaseOrderId: updated.purchaseOrderId ?? null,
                warnings,
                userId,
              });
            }
          } catch (warningError) {
            logger.warn("procurement.receiving_service", { message: `[Receiving] Validation warning evaluation failed for receiving order ${orderId}:`, detail: warningError });
          }
        }
        return { replayed: false, ...result, costReconciliation: await this.retryCosts(orderId, userId) };
      } catch (error) {
        emitWorkflowEvent({...eventContext,event:"procurement.receiving.followup_unconfirmed",outcome:"pending"});
        throw error;
      }
    };
    return { review, result, afterCommit };
  }

  private async observeReceiptCostQueue(orderId: number, work: () => Promise<ReceiptCostQueueResult>) {
    const context = {version:1 as const,workflow:"procurement.receiving" as const,owner:"procurement" as const,
      receivingOrderId:orderId,operationId:`receiving-cost:${orderId}`,attemptId:newWorkflowAttemptId()};
    try {
      const result = await work();
      // The queue owner returns retry_required with no requests on read failure;
      // this is not an observed empty queue or an observed request outcome.
      if (result.state==="retry_required" && result.requests.length===0) {
        emitWorkflowEvent({...context,event:"procurement.receiving.cost_queue_unconfirmed",outcome:"pending"});
      } else {
        emitWorkflowEvent({...context,event:"procurement.receiving.cost_queue_observed",outcome:"observed",
          state:result.state,requestCount:result.requests.length,
          requestsWithRecordedAttempt:result.requests.filter(request=>request.attemptRecorded).length});
      }
      return result;
    } catch (error) {
      emitWorkflowEvent({...context,event:"procurement.receiving.cost_queue_unconfirmed",outcome:"pending"});
      throw error;
    }
  }

  async retryCosts(orderId: number, userId: string | null) {
    if (!Number.isSafeInteger(orderId) || orderId <= 0) throw new ReceivingError("Receiving order ID is invalid", 400);
    const receipt = await this.storage.getReceivingOrderById(orderId);
    if (!receipt) throw new ReceivingError("Receiving order not found", 404);
    if (receipt.status !== "closed") throw new ReceivingError("Cost retry requires a completed physical receipt", 409);
    return this.observeReceiptCostQueue(orderId, () => processReceiptCostRequests(this.db, orderId, this.receiptCostReconciler, userId || "system:receiving", this.clock));
  }

  /** Scheduler-only entry point: one durable request, no stock/source override.
   * Review outcomes are never retried automatically. */
  async retryCostsAutomatically(orderId: number, requestId: number) {
    if (!Number.isSafeInteger(orderId) || orderId <= 0 || !Number.isSafeInteger(requestId) || requestId <= 0) {
      throw new ReceivingError("Automatic receipt cost identifiers are invalid", 400);
    }
    return this.observeReceiptCostQueue(orderId, () => processReceiptCostRequests(this.db, orderId, this.receiptCostReconciler, RECEIPT_COST_RECOVERY_ACTOR, this.clock, requestId));
  }

  async completeAllLines(orderId: number, input: unknown, actorId?: string | null) {
    const result = await this.db.transaction(async (tx) => {
      await lockInventoryCostGraph(tx);
      const order = await this.lockReceivingOrder(tx, orderId);
      this.assertReceivingOrderMutable(order);
      await assertNoReceivingCustodyHistory(tx, { receivingOrderId: orderId });
      const lines = await this.storage.getReceivingLines(orderId, tx);
      if (!lines.length) throw new ReceivingError("No lines found for this order", 404);
      // A raw damage count is physical evidence, even before a quarantine
      // observation exists. Filling accepted counts from expectations would
      // manufacture good goods for a receipt whose counts require review.
      if (lines.some(line => line.damagedQty > 0)) {
        throw new ReceivingQuarantineError("RECEIVING_DAMAGE_CUSTODY_REQUIRED", RECEIVING_DAMAGE_FILL_REVIEW_MESSAGE);
      }
      const supplied = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
      if (Object.keys(supplied).some((key) => key !== "expectedUnitVersions") || !Array.isArray(supplied.expectedUnitVersions) || supplied.expectedUnitVersions.length !== lines.length) {
        throw new ReceivingError("Refresh and review all current receipt lines before completing their counts.", 409, { code: "RECEIVING_UNIT_VERSION_REQUIRED" });
      }
      const versions = new Map<number, string>();
      for (const item of supplied.expectedUnitVersions) {
        if (!item || typeof item !== "object" || Object.keys(item).some((key) => !["lineId", "unitVersion"].includes(key)) || typeof item.unitVersion !== "string" || !/^[a-f0-9]{64}$/.test(item.unitVersion) || versions.has(item.lineId)) {
          throw new ReceivingError("Receipt line versions are invalid.", 400);
        }
        versions.set(receiptInteger(item.lineId, "Receiving line ID", true), item.unitVersion);
      }
      if (!actorId) throw new ReceivingError("An authenticated actor is required to complete receipt counts.", 401);
      for (const line of lines) {
        if (versions.get(line.id) !== receivingUnitVersion(line)) throw new ReceivingError("Receipt counts or units changed. Refresh and review all current lines.", 409, { code: "RECEIVING_UNIT_VERSION_CONFLICT", receivingLineId: line.id });
        if (line.unitsPerVariantSnapshot == null || !line.productVariantId) throw new ReceivingError("Confirm each receive unit before completing all counts.", 409, { code: "RECEIVING_UNIT_CONFIRMATION_REQUIRED", receivingLineId: line.id });
        this.validateReceiptBaseCounts(line, line.unitsPerVariantSnapshot);
      }
      if (order.purchaseOrderId) {
        await tx.execute(sql`SELECT id FROM procurement.purchase_orders WHERE id = ${order.purchaseOrderId} FOR UPDATE`);
        await tx.execute(sql`SELECT id FROM procurement.purchase_order_lines WHERE purchase_order_id = ${order.purchaseOrderId} ORDER BY id FOR UPDATE`);
      }
      const variants = new Map<number, { id: number; productId: number; unitsPerVariant: number }>();
      for (const id of [...new Set<number>(lines.map((line: any) => Number(line.productVariantId)))].sort((a, b) => a - b)) variants.set(id, await this.loadReceiveVariant(tx, id));
      const now = this.clock();
      let updated = 0;
      for (const line of lines) {
        const variant = variants.get(line.productVariantId)!;
        if (variant.unitsPerVariant !== line.unitsPerVariantSnapshot || (line.productId != null && variant.productId !== line.productId)) throw new ReceivingError("A catalog pack changed. Review its recorded receive unit before completing counts.", 409, { code: "RECEIVING_UNIT_SOURCE_CHANGED", receivingLineId: line.id });
        await this.assertReceiptSourceProduct(tx, line, order, variant.productId);
        if (line.receivedQty === 0 && line.status === "counted_zero") continue;
        const receivedQty = line.receivedQty > 0 ? line.receivedQty : line.expectedQty;
        const status = this.receivingLineStatus(receivedQty, line.expectedQty);
        if (line.receivedQty !== receivedQty || line.status !== status) {
          await this.storage.updateReceivingLine(line.id, { receivedQty, status, updatedAt: now }, tx);
          updated++;
        }
      }
      const updatedLines = await this.updateReceivingOrderTotals(orderId, tx);
      const updatedOrder = await this.storage.getReceivingOrderById(orderId, tx);
      await insertAuditEventSql(tx, {
        timestamp: now,
        actor: actorId,
        action: "procurement.receiving.complete_counts",
        target: `receiving:${orderId}`,
        changesJson: JSON.stringify({ before: lines, after: updatedLines }),
        contextJson: JSON.stringify({ receivingOrderId: orderId }),
      });
      return { updated, order: updatedOrder, updatedLines };
    });
    const vendor = result.order?.vendorId ? await this.storage.getVendorById(result.order.vendorId) : null;
    return { message: `Completed ${result.updated} lines`, updated: result.updated, order: { ...result.order, lines: result.updatedLines.map(withReceivingUnitVersion), vendor } };
  }

  async createVariantFromLine(lineId: number) {
    return this.db.transaction(async (tx) => {
      const { line } = await this.lockReceivingLineAndOrder(tx, lineId);
      if (!line) throw new ReceivingError("Receiving line not found", 404);
      if (!line.sku) throw new ReceivingError("Line has no SKU");
      if (line.productVariantId) throw new ReceivingError("Line already has a linked product variant");

      const variantPattern = /^(.+)-(P|B|C)(\d+)$/i;
      const match = line.sku.match(variantPattern);

      let baseSku: string;
      let variantType: string;
      let unitsPerVariant: number;
      let hierarchyLevel: number;
      let variantName: string;

      if (match) {
        baseSku = match[1].toUpperCase();
        variantType = match[2].toUpperCase();
        unitsPerVariant = parseInt(match[3], 10);
        hierarchyLevel = variantType === "P" ? 1 : variantType === "B" ? 2 : 3;
        const typeName = variantType === "P" ? "Pack" : variantType === "B" ? "Box" : "Case";
        variantName = `${typeName} of ${unitsPerVariant}`;
      } else {
        // Standalone SKU — single unit
        baseSku = line.sku.toUpperCase();
        variantType = "EA";
        unitsPerVariant = 1;
        hierarchyLevel = 1;
        variantName = "Each";
      }

      // Reuse the quantity owner before creating either catalog record. A zero
      // or oversized SKU suffix must not create an unusable pack or orphan parent.
      try { toBasePieces(1, unitsPerVariant); }
      catch (error) {
        if (error instanceof UnitQuantityError) throw new ReceivingError(error.message, 400, { code: error.code });
        throw error;
      }

      // Keep the parent and variant under the receipt lock and one transaction:
      // a failed variant insert must roll back a newly created parent as well.
      let product = await this.storage.getProductBySku(baseSku, tx);
      if (!product) {
        product = await this.storage.createProduct({
          sku: baseSku,
          name: baseSku,
          baseUnit: "EA",
        }, tx);
      }

      let variant;
      try {
        variant = await this.storage.createProductVariant({
          productId: product.id,
          sku: line.sku.toUpperCase(),
          name: variantName,
          unitsPerVariant,
          hierarchyLevel,
        }, tx);
      } catch (error: any) {
        if (error.code === "23505" || error.message?.includes("unique")) {
          throw new ReceivingError("A variant with this SKU already exists. Use the search to link it instead.", 409);
        }
        throw error;
      }

      // Catalog creation does not establish the count unit of a legacy line.
      // The caller explicitly confirms/converts units with its content version.
      return {
        line: withReceivingUnitVersion(line),
        requiresUnitConfirmation: true,
        product: { id: product.id, sku: product.sku, name: product.name },
        variant: { id: variant.id, sku: variant.sku, name: variant.name, unitsPerVariant: variant.unitsPerVariant },
      };
    });
  }

  // ─── Bulk Import Lines (CSV) ──────────────────────────────────

  async bulkImportLines(
    orderId: number,
    lines: unknown,
    userId: string | null,
  ) {
    if (!Array.isArray(lines) || lines.length === 0) {
      throw new ReceivingError("Lines array is required");
    }

    // Check setting for multiple SKUs per bin
    const allowMultipleSkusSetting = await this.storage.getSetting("allow_multiple_skus_per_bin");
    const allowMultipleSkus = allowMultipleSkusSetting !== "false"; // Default to true

    // Pre-fetch product locations if we need to validate bin occupancy
    let existingProductLocations: any[] = [];
    if (!allowMultipleSkus) {
      existingProductLocations = await this.storage.getAllProductLocations();
    }

    // Fetch existing lines for this order to enable idempotent imports (update vs create)
    const existingLines = await this.storage.getReceivingLines(orderId);
    const existingLineSnapshot = receivingLinesSnapshot(existingLines);
    const preparedRows: Array<{ row: number; sku: string; putawayLocationId: number | null; values: Record<string, unknown> }> = [];
    const linesToCreate: any[] = [];
    const linesToUpdate: { id: number; updates: any }[] = [];
    const errors: string[] = [];
    const warnings: string[] = [];

    // Get the receipt's warehouseId to filter locations
    const receipt = await this.storage.getReceivingOrderById(orderId);
    if (!receipt) {
      throw new ReceivingError("Receiving order not found", 404);
    }
    this.assertReceivingOrderMutable(receipt);
    const receiptSnapshot = canonicalJson(receipt);
    const receiptWarehouseId = receipt?.warehouseId ?? null;

    // Pre-fetch warehouse locations — filter by receipt's warehouse when set
    const allWarehouseLocations = await this.storage.getAllWarehouseLocations();
    const filteredLocations = receiptWarehouseId
      ? allWarehouseLocations.filter((l: any) => l.warehouseId === receiptWarehouseId)
      : allWarehouseLocations;
    const locationByCode = new Map(filteredLocations.map((l: any) => [l.code.toUpperCase().trim(), l]));
    const locationByName = new Map(
      filteredLocations
        .filter((l: any) => l.name)
        .map((l: any) => [l.name!.toUpperCase().trim(), l]),
    );
    // Normalized index: stripped hyphens → location (for fuzzy matching)
    const locationByNormalized = new Map<string, any>();
    for (const loc of filteredLocations) {
      const stripped = (loc as any).code.toUpperCase().replace(/-/g, "");
      if (!locationByNormalized.has(stripped)) {
        locationByNormalized.set(stripped, loc);
      }
    }

    // Pre-fetch products for efficient lookup
    const allProducts = await this.storage.getAllProducts();
    const productBySku = new Map(
      allProducts
        .filter((p: any) => p.sku)
        .map((p: any) => [p.sku!.toUpperCase(), p]),
    );

    // Pre-fetch product_variants for efficient lookup (source of truth)
    const allProductVariants = await this.storage.getAllProductVariants();
    const productVariantBySku = new Map(
      allProductVariants
        .filter((v: any) => v.sku)
        .map((v: any) => [v.sku!.toUpperCase(), v]),
    );

    const importedAt = this.clock();
    for (const [index, rawLine] of lines.entries()) {
      const row = index + 1;
      const parsed = receivingImportRowSchema.safeParse(rawLine);
      if (!parsed.success) {
        const sku = rawLine && typeof rawLine === "object" && typeof rawLine.sku === "string" ? rawLine.sku : "(missing)";
        errors.push(`Data row ${row}, SKU ${sku}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`);
        continue;
      }
      const { sku, qty: parsedQty, location, damaged_qty: parsedDamagedQty, unit_cost, unit_cost_basis, barcode, notes } = parsed.data;

      // Source of truth: product_variants (sellable SKUs with product linkage)
      const lookupKey = sku.toUpperCase();
      const productVariant = productVariantBySku.get(lookupKey);
      const product = productBySku.get(lookupKey);

      let productVariantId: number | null = null;
      let productId: number | null = null;
      let productName = sku;
      let productBarcode = barcode || null;

      if (productVariant) {
        productVariantId = productVariant.id;
        productName = productVariant.name;
        if (!productBarcode && productVariant.barcode) {
          productBarcode = productVariant.barcode;
        }
        if (product) productId = product.id;
      } else if (product) {
        productId = product.id;
        productName = product.name;
        warnings.push(`SKU ${sku} found in products but not in product_variants - please set up variant hierarchy`);
      } else {
        warnings.push(`SKU ${sku} not found in products - inventory will not be updated on close`);
      }

      // Look up location: exact code → exact name → normalized/fuzzy
      let putawayLocationId = null;
      let csvLocationRaw: string | null = null;
      if (location) {
        const cleanLocation = location.trim().toUpperCase();
        csvLocationRaw = location.trim();
        let loc = locationByCode.get(cleanLocation);
        let matchMethod = "exact";

        if (!loc) {
          loc = locationByName.get(cleanLocation);
          if (loc) matchMethod = "name";
        }

        // Fuzzy matching: try normalized candidate codes
        if (!loc) {
          const candidates = normalizeLocationCode(cleanLocation);
          for (const candidate of candidates) {
            loc = locationByCode.get(candidate);
            if (loc) {
              matchMethod = "normalized";
              break;
            }
            const stripped = candidate.replace(/-/g, "");
            loc = locationByNormalized.get(stripped);
            if (loc) {
              matchMethod = "fuzzy";
              break;
            }
          }
        }

        if (loc) {
          putawayLocationId = loc.id;
          if (matchMethod !== "exact") {
            warnings.push(`Location "${location}" auto-matched to "${loc.code}" (${matchMethod})`);
          }

          // Check if bin is already occupied by a different SKU
          if (!allowMultipleSkus) {
            const existingInBin = existingProductLocations.find(
              (pl: any) =>
                pl.location?.trim().toUpperCase() === loc!.code.toUpperCase() &&
                pl.sku?.toUpperCase() !== sku.toUpperCase(),
            );
            if (existingInBin) {
              errors.push(`Bin ${loc.code} already contains SKU ${existingInBin.sku} - cannot add ${sku} (multiple SKUs per bin is disabled)`);
              continue;
            }
          }
        } else {
          warnings.push(`Location "${location}" not found for SKU ${sku} - needs manual resolution`);
        }
      }

      // Parse numeric values.
      //
      // Unit cost is parsed at 4-decimal (mills) precision and then mirrored
      // to cents via millsToCents (half-up). Integer math throughout (Rule
      // #3: no floating point on the money path). `dollarsToMills` rejects
      // negatives and non-numeric input — we fall back to null on parse
      // error rather than failing the whole CSV row, and surface it as a
      // warning; the Decimal path is kept as a defensive fallback for cents
      // so we preserve prior behavior if mills parsing somehow rejects a
      // value that Decimal accepts.
      let parsedUnitCostMills: number | null = null;
      let parsedUnitCost: number | null = null;
      if (unit_cost !== undefined && unit_cost !== null && String(unit_cost).trim() !== "") {
        try {
          const rawMills = dollarsToMills(String(unit_cost));
          const upv = Number(productVariant?.unitsPerVariant) || 1;
          parsedUnitCostMills =
            unit_cost_basis === "per_variant" && upv > 1
              ? perUnitMills(rawMills, upv)
              : rawMills;
          parsedUnitCost = millsToCents(parsedUnitCostMills);
        } catch (err: any) {
          warnings.push(`SKU ${sku}: invalid unit_cost "${unit_cost}" — ignored (${err?.message || "parse error"})`);
          parsedUnitCostMills = null;
          // Defensive: try the cents-only Decimal path as a last resort so
          // we don't regress CSVs that worked pre-mills. Still no floats:
          // Decimal.times(100).round() returns an integer.
          try {
            parsedUnitCost = new Decimal(String(unit_cost)).times(100).round().toNumber();
            if (!Number.isInteger(parsedUnitCost) || parsedUnitCost < 0) parsedUnitCost = null;
          } catch {
            parsedUnitCost = null;
          }
        }
      }

      // Build notes: append CSV location if unmatched for resolution UI
      let lineNotes = notes || null;
      if (csvLocationRaw && !putawayLocationId) {
        lineNotes = lineNotes ? `${lineNotes} | CSV location: ${csvLocationRaw}` : `CSV location: ${csvLocationRaw}`;
      }

      preparedRows.push({ row, sku: sku.toUpperCase(), putawayLocationId, values: {
        sku: sku.toUpperCase(), productName, barcode: productBarcode,
        expectedQty: parsedQty, receivedQty: parsedQty, damagedQty: parsedDamagedQty,
        unitCost: parsedUnitCost, unitCostMills: parsedUnitCostMills, productVariantId, productId,
        putawayLocationId, notes: lineNotes, status: putawayLocationId ? "complete" : "pending",
        receivedBy: userId, receivedAt: importedAt,
      } });
    }

    const identityPlan = planReceivingImportIdentities(existingLines, preparedRows);
    if (identityPlan.issues.length) {
      throw new ReceivingError("No lines were imported. Resolve the ambiguous CSV rows and retry.", 409, {
        code: "RECEIVING_IMPORT_IDENTITY_REVIEW_REQUIRED", rowErrors: identityPlan.issues,
      });
    }
    for (const row of preparedRows) {
      const existingId = identityPlan.targets.get(row.row);
      if (existingId == null) linesToCreate.push({ receivingOrderId: orderId, ...row.values });
      else linesToUpdate.push({ id: existingId, updates: row.values });
    }

    const created = await this.db.transaction(async (tx) => {
      await lockInventoryCostGraph(tx);
      const lockedOrder = await this.lockReceivingOrder(tx, orderId);
      this.assertReceivingOrderMutable(lockedOrder);
      if (canonicalJson(lockedOrder) !== receiptSnapshot) {
        throw new ReceivingError(
          "Receiving order changed while the import was being prepared. Review the current receipt and retry.",
          409,
          { code: "RECEIVING_IMPORT_SNAPSHOT_CHANGED", receivingOrderId: orderId },
        );
      }

      if (linesToCreate.length) this.assertUnassignedLineAllowed(lockedOrder);
      if (lockedOrder.purchaseOrderId) {
        await tx.execute(sql`SELECT id FROM procurement.purchase_orders WHERE id = ${lockedOrder.purchaseOrderId} FOR UPDATE`);
        await tx.execute(sql`SELECT id FROM procurement.purchase_order_lines WHERE purchase_order_id = ${lockedOrder.purchaseOrderId} ORDER BY id FOR UPDATE`);
      }
      const currentLines = await this.storage.getReceivingLines(orderId, tx);
      if (receivingLinesSnapshot(currentLines) !== existingLineSnapshot) {
        throw new ReceivingError(
          "Receiving lines changed while the import was being prepared. Review the current receipt and retry.",
          409,
          { code: "RECEIVING_IMPORT_SNAPSHOT_CHANGED", receivingOrderId: orderId },
        );
      }
      const currentById = new Map(currentLines.map((line: any) => [line.id, line]));
      const importLocations = [
        ...currentLines.filter((line: any) => !linesToUpdate.some((item) => item.id === line.id)),
        ...linesToUpdate.map((item) => ({ id: item.id, putawayLocationId: item.updates.putawayLocationId as number | null })),
        ...linesToCreate.map((line: any) => ({ putawayLocationId: line.putawayLocationId })),
      ];
      // Unassigned drafts may be imported before a destination is chosen. Once
      // a location is present, warehouse ownership is mandatory and locked.
      if (lockedOrder.warehouseId || lockedOrder.receivingLocationId || importLocations.some((line) => line.putawayLocationId)) {
        await this.validateLocations(tx, lockedOrder, importLocations);
      }
      const importedVariants = new Map<number, { id: number; productId: number; unitsPerVariant: number }>();
      const importedRows = [...linesToCreate, ...linesToUpdate.map((item) => item.updates)];
      for (const id of [...new Set<number>(importedRows.filter((row: any) => row.productVariantId).map((row: any) => Number(row.productVariantId)))].sort((a, b) => a - b)) importedVariants.set(id, await this.loadReceiveVariant(tx, id));
      for (const row of linesToCreate) {
        const variant = row.productVariantId ? importedVariants.get(row.productVariantId) : null;
        row.unitsPerVariantSnapshot = variant?.unitsPerVariant ?? null;
        if (variant) {
          row.productId = variant.productId;
          this.validateReceiptBaseCounts(row, variant.unitsPerVariant);
        }
      }
      for (const item of linesToUpdate) {
        const current: any = currentById.get(item.id);
        if (!current) throw new ReceivingError("The imported receipt line was removed. Refresh and review the import.", 409);
        if (current.inboundShipmentLineId) throw new ReceivingError("Use the shipment receipt count controls for linked lines; an import cannot rewrite their source expectations.", 409, { code: "RECEIVING_EXPECTED_SOURCE_IMMUTABLE" });
        const variant = item.updates.productVariantId ? importedVariants.get(item.updates.productVariantId) : null;
        if (current.unitsPerVariantSnapshot != null && (!variant || variant.id !== current.productVariantId || variant.unitsPerVariant !== current.unitsPerVariantSnapshot)) throw new ReceivingError("An imported receive unit differs from the recorded line. Review and convert that line first.", 409, { code: "RECEIVING_UNIT_SOURCE_CHANGED", receivingLineId: item.id });
        if (variant) {
          if (current.productId != null && current.productId !== variant.productId) throw new ReceivingError("The imported variant belongs to another product.", 409, { code: "RECEIVING_VARIANT_PRODUCT_MISMATCH" });
          await this.assertReceiptSourceProduct(tx, current, lockedOrder, variant.productId);
          item.updates.productId = variant.productId;
          this.validateReceiptBaseCounts(item.updates, variant.unitsPerVariant);
        } else if (current.productId != null || current.productVariantId != null) {
          throw new ReceivingError("An import cannot clear a recorded receive product or unit.", 409, { code: "RECEIVING_VARIANT_REVIEW_REQUIRED" });
        }
        await this.storage.updateReceivingLine(item.id, item.updates, tx);
      }
      const inserted = await this.storage.bulkCreateReceivingLines(linesToCreate, tx);
      await this.updateReceivingOrderTotals(orderId, tx);
      return inserted;
    });

    return {
      success: true,
      created: created.length,
      updated: linesToUpdate.length,
      errors: errors.length > 0 ? errors : undefined,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }
}

// ── Factory function ────────────────────────────────────────────────

export function createReceivingService(
  db: DrizzleDb,
  inventoryCore: InventoryCore,
  channelSync: ChannelSync,
  storage: Storage,
  purchasing?: Purchasing | null,
  shipmentTracking?: ShipmentTracking | null,
  reconciliationFailureReporter?: ReceivingReconciliationFailureReporter | null,
  receiptCostReconciler?: ReceiptCostReconciler | null,
  receiveWarningEvaluator?: ReceiveWarningEvaluator | null,
  receiveWarningReporter?: ReceiveWarningReporter | null,
) {
  return new ReceivingService(
    db,
    inventoryCore,
    channelSync,
    storage,
    purchasing ?? null,
    shipmentTracking ?? null,
    reconciliationFailureReporter ?? null,
    receiptCostReconciler ?? null,
    receiveWarningEvaluator ?? null,
    receiveWarningReporter ?? null,
  );
}
