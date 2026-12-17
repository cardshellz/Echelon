import { readIntegerCents, readIntegerMills } from "@shared/money-read";
import { shipmentReviewRequired, shipmentValuationNotices, signedShipmentChargesApproved, validateRetainedShares } from "../domain/shipment-charge-revision";
import { readSavedShipmentAllocation, readSignedShipmentInvoiceRows } from "../infrastructure/shipment-charge-revision.repository";
import { insertAuditEventDrizzle } from "../../../infrastructure/transactional-audit";
import { readShipmentCostExclusions } from "../infrastructure/shipment-cost-exclusions.repository";
import { readTaxedShipmentSupplierCosts } from "../infrastructure/purchase-tax-costs.repository";
import { readShipmentUnitOptions } from "../infrastructure/shipment-unit-selection.repository";
import { readShipmentReceivingSetup, shipmentReceivingUnitSource } from "./shipment-receiving-setup.service";
import type { ShipmentReceivingSetup } from "@shared/procurement/shipment-receiving-setup";
import { executeCreateShipmentInTransaction as createShipmentInTransaction, assertShipmentCreateActor } from "./shipment-create.service";
import { shipmentDefaultAllocation } from "../domain/shipment-create";
import type { ShipmentCreateTransaction } from "../infrastructure/shipment-create.repository";
import { buildShipmentAllocationBasis, resolveShipmentAllocationMethod, shipmentAllocationBasisMatches, DIMENSIONAL_ALLOCATION_METHODS,
  allocateShipmentCents, allocateSignedShipmentCents, buildShipmentAllocationEvidence, shipmentAllocationEvidenceMatches, storedBasisMirror,
  allocateCentsFromNumericBasis, projectShipmentProductValue,
  type ShipmentAllocationBasis, type ShipmentAllocationBasisLine } from "../domain/shipment-allocation-basis";
import { lockInventoryCostGraph } from "../../inventory/cost-evidence.repository.api";
import { deriveShipmentCostAdjustment } from "../domain/shipment-cost-adjustment";
import { recordShipmentCostRevisions, applyShipmentCostRevisions, holdShipmentValuation } from "./shipment-cost-application.service";
import { COGSService } from "../../inventory/cogs.service.api";
import type { CostApplicationOptions } from "../../inventory/apply-cost-revision.api";
/**
 * Inbound Shipment Tracking + Landed Cost Allocation Service
 *
 * Manages the lifecycle of inbound shipments from vendors:
 *   draft → booked → in_transit → at_port → customs_clearance → delivered → costing → closed
 *
 * Tracks itemized costs (freight, duty, insurance, etc.) and allocates them
 * to PO lines using configurable methods (volume, weight, value, line count).
 * Pushes finalized landed costs to inventory lots.
 */

import { createShipmentLineMutationOwner, assertShipmentLineHistoryMutable } from "./shipment-line-mutations.service";
import { catalogDimensionsForShipmentLine } from "./shipment-line-catalog-dimensions";
import { versionShipmentLine } from "./shipment-line-version";
import { computeShipmentLinePhysicalTotals, summarizeShipmentPhysicalTotals } from "./shipment-line-physical-values";
import { readShipmentPhysicalLines } from "../infrastructure/shipment-physical-read.repository";
import { isUnresolvedPhysicalAllocation } from "@shared/procurement/shipment-allocation";
import type { ShipmentPurchaseOrderReference } from "@shared/procurement/shipment-purchase-orders";
import type {
  InboundShipment,
  InsertInboundShipment,
  InboundShipmentLine,
  InsertInboundShipmentLine,
  InboundFreightCost,
  InsertInboundFreightCost,
  InsertInboundFreightAllocation,
  InsertLandedCostSnapshot,
  InboundShipmentStatusHistory,
  InventoryLot,
} from "@shared/schema";
import { inboundShipmentLines, inboundFreightCosts, vendors, auditEvents } from "@shared/schema";
import { centsToMills, millsToCents, perUnitMills } from "@shared/utils/money";
import { createCOGSService } from "../../inventory";
import { Decimal } from "decimal.js";
import { shipmentCostCreateSchema, shipmentCostResourceIdSchema, shipmentCostPatchSchema, shipmentCostDeleteSchema, SHIPMENT_COST_EDITABLE_FIELDS, type ShipmentCostCreateCommand } from "@shared/procurement/shipment-cost-command";
import { shipmentHeaderPatchSchema } from "@shared/procurement/shipment-header-input";
import { chargeDefaults, fixedChargeMethods } from "@shared/procurement/charge-allocation-policy";
import { chargePreviewSchema } from "@shared/procurement/charge-preview";
import { chargeIdentityConflicts, type ChargeIdentity } from "../domain/charge-identity";
import { readPoLandedCostRecordsForOrders } from "../infrastructure/po-landed-cost.repository";
import { shipmentCostVersion, versionShipmentCost } from "./shipment-cost-version";
import type { ShipmentCostCommand } from "./shipment-cost-commands";
import { eq, sql as sqlTag } from "drizzle-orm";
import { canonicalJson } from "@shared/utils/canonical-json";
import { shipmentAllocationEvidenceSchema } from "@shared/procurement/shipment-allocation";
import { shipmentCostWorkflowIdSchema, shipmentCostUpdateInputSchema, shipmentCostUpdateResultSchema } from "@shared/procurement/shipment-cost-workflow";
import { isShipmentCostLinePosted, type ShipmentCostReview } from "@shared/procurement/shipment-cost-workflow";
import { shipmentWorkListQuerySchema, shipmentWorkListPageSchema, matchesShipmentCostFilter, SHIPMENT_SCAN_PAGE_SIZE, type ShipmentWorkListPage } from "@shared/procurement/shipment-work-list";
import type { ShipmentListFilters } from "../infrastructure/shipment-work-list.repository";
import { landedCostHealthSchema, type LandedCostHealth } from "@shared/procurement/landed-cost-health";
import { readShipmentCostReview, readShipmentCostReviewProjectionsInTransaction } from "../infrastructure/shipment-cost-review.repository";
import { createPurchaseCostStatusSnapshotReader } from "../infrastructure/purchase-cost-status-snapshot.repository";
import { purchaseLineNeedsCostReview, purchaseCostNextAction } from "@shared/procurement/purchase-cost-status";
import { buildCostReviewGroups } from "@shared/procurement/cost-review-tasks";
import { shipmentCostReviewLines } from "@shared/procurement/cost-review-adapters";
import { shipmentAllocationsEqual } from "../domain/shipment-allocation-equality";
import { shipmentCancellationBlockers, SHIPMENT_CANCELLATION_REASON_MAX_LENGTH } from "../domain/shipment-cancellation";
import { readShipmentCancellationEvidence } from "../infrastructure/shipment-cancellation.repository";
import {
  deriveShipmentOperationalState,
  deriveShipmentReceivingProjection,
} from "../domain/shipment-operational-state.domain";
import {
  readShipmentReceivingEvidenceBatch,
  readSingleShipmentOperationalCounts,
} from "../infrastructure/shipment-operational-state.repository";
import { readShipmentHealthEvidence, readShipmentProvisionalLotCounts, type ShipmentProvisionalLotCounts, type ShipmentAllocationReadEvidence, type ShipmentHealthReadEvidence } from "../infrastructure/shipment-health-evidence.repository";
import { CostEvidenceError, costFingerprint } from "../../inventory/cost-evidence-values.api";
import { applyShipmentMeasurementCorrection, type ShipmentCostUpdateApplicationResult } from "./shipment-measurement-correction.service";
import { hasProtectedShipmentLineHistory } from "../infrastructure/shipment-measurement-correction.repository";
import { logger } from "../../../platform/observability/logger";

type ShipmentHealthCostReview = Pick<ShipmentCostReview, "shipmentId" | "lines"> & {
  supplierReviewLineCount: number;
  supplierInvoiceReviewRequired: boolean;
  tracedLotIds: number[];
  supplierTasks: NonNullable<LandedCostHealth["items"][number]["tasks"]>;
  shipmentTasks: NonNullable<LandedCostHealth["items"][number]["tasks"]>;
};

/** Keep only evidence used by health; supplier decisions retain their existing owner. */
function projectShipmentHealthCostReview(review: ShipmentCostReview): ShipmentHealthCostReview {
  const supplierReview = review.supplierCosts?.lines.filter(purchaseLineNeedsCostReview) ?? [];
  const groups = buildCostReviewGroups(review.supplierCosts, shipmentCostReviewLines(review));
  const tasks = groups.flatMap(group => group.tasks.map(task => ({ id: task.id, sku: group.sku, title: task.title, explanation: task.explanation, shipment: !!task.shipment })));
  return { shipmentId: review.shipmentId, lines: review.lines,
    supplierReviewLineCount: supplierReview.length,
    supplierInvoiceReviewRequired: supplierReview.some(line => purchaseCostNextAction(line) === "invoice"),
    tracedLotIds: [...new Set(review.supplierCosts?.lines.flatMap(line => line.lots.map(lot => lot.id)) ?? [])],
    supplierTasks: tasks.filter(task => !task.shipment).map(({ shipment, ...task }) => task),
    shipmentTasks: tasks.filter(task => task.shipment).map(({ shipment, ...task }) => task),
  };
}

/**
 * Allocate a shipment line's NON-PRODUCT landed cost (freight+duty+insurance+other,
 * in cents over `qty` base units) onto ONE inventory lot's variant unit (e.g. a case),
 * in mills, and fold it into the lot's total:
 *   landed_per_case = round_half_up(nonProductCents × 100 × units_per_variant ÷ qty)
 *   total = product + packaging + landed   (all mills; cents is a derived mirror)
 * Pure + exported for unit tests.
 */
export function computeLotLandedMills(args: {
  landedNonProductCents: number;
  unitsPerVariant: number;
  qty: number;
  poUnitCostMills: number;
  packagingCostMills: number;
}): { landedCostMills: number; totalMills: number; totalCents: number } {
  const upv = Math.max(1, Math.trunc(args.unitsPerVariant) || 1);
  const qty = Math.max(1, Math.trunc(args.qty) || 1);
  const landedCostMills = perUnitMills(Math.max(0, Math.trunc(args.landedNonProductCents)) * 100 * upv, qty);
  const totalMills = (args.poUnitCostMills || 0) + (args.packagingCostMills || 0) + landedCostMills;
  return { landedCostMills, totalMills, totalCents: millsToCents(totalMills) };
}

export function allocateCentsByBasis(
  amountCents: number,
  basisValues: Array<{ lineId: number; basis: number }>,
): Array<{ lineId: number; basis: number; allocatedCents: number; sharePercent: string }> {
  try { return allocateCentsFromNumericBasis(amountCents, basisValues); }
  catch (error) { throw new ShipmentTrackingError(error instanceof Error ? error.message : "Invalid allocation basis"); }
}

// ── Minimal dependency interfaces ───────────────────────────────────

interface Storage {
  // Inbound Shipments
  getInboundShipments(filters?: ShipmentListFilters, executor?: any): Promise<InboundShipment[]>;
  getInboundShipmentPurchaseOrders(shipmentIds: readonly number[], executor?: any): Promise<Map<number, ShipmentPurchaseOrderReference[]>>;
  getInboundShipmentsCount(filters?: ShipmentListFilters, executor?: any): Promise<number>;
  getInboundShipmentById(id: number, executor?: any): Promise<InboundShipment | undefined>;
  getInboundShipmentByNumber(shipmentNumber: string): Promise<InboundShipment | undefined>;
  updateInboundShipment(id: number, updates: Partial<InsertInboundShipment>, executor?: any, recordedAt?: Date): Promise<InboundShipment | null>;
  deleteInboundShipment(id: number, executor?: any): Promise<boolean>;
  // Lines
  getInboundShipmentLines(inboundShipmentId: number, executor?: any): Promise<InboundShipmentLine[]>;
  getInboundShipmentLineById(id: number, executor?: any): Promise<InboundShipmentLine | undefined>;
  getInboundShipmentLinesByPo(purchaseOrderId: number): Promise<InboundShipmentLine[]>;
  getShippedQtyByPoLines(poLineIds: number[], executor?: any): Promise<Map<number, number>>;
  createInboundShipmentLine(data: InsertInboundShipmentLine): Promise<InboundShipmentLine>;
  bulkCreateInboundShipmentLines(lines: InsertInboundShipmentLine[], executor?: any, recordedAt?: Date): Promise<InboundShipmentLine[]>;
  updateInboundShipmentLine(id: number, updates: Partial<InsertInboundShipmentLine>, executor?: any, recordedAt?: Date): Promise<InboundShipmentLine | null>;
  deleteInboundShipmentLine(id: number, executor?: any): Promise<boolean>;
  // Costs
  getInboundFreightCosts(inboundShipmentId: number, executor?: any): Promise<InboundFreightCost[]>;
  getInboundFreightCostById(id: number, executor?: any): Promise<InboundFreightCost | undefined>;
  createInboundFreightCost(data: InsertInboundFreightCost, executor?: any, recordedAt?: Date): Promise<InboundFreightCost>;
  updateInboundFreightCost(id: number, updates: Partial<InsertInboundFreightCost>, executor?: any, recordedAt?: Date): Promise<InboundFreightCost | null>;
  deleteInboundFreightCost(id: number, executor?: any): Promise<boolean>;
  // Allocations
  getInboundFreightCostAllocations(inboundFreightCostId: number, executor?: any): Promise<any[]>;
  getAllocationsForLine(inboundShipmentLineId: number, executor?: any): Promise<any[]>;
  createInboundFreightCostAllocation(data: InsertInboundFreightAllocation, executor?: any): Promise<any>;
  bulkCreateInboundFreightCostAllocations(allocations: InsertInboundFreightAllocation[], executor?: any): Promise<any[]>;
  deleteAllocationsForShipment(inboundShipmentId: number, executor?: any, retained?: ReadonlySet<number>): Promise<void>;
  // Landed cost snapshots
  getLandedCostSnapshots(inboundShipmentLineId: number, executor?: any): Promise<any[]>;
  getLandedCostSnapshotByPoLine(purchaseOrderLineId: number): Promise<any>;
  createLandedCostSnapshot(data: InsertLandedCostSnapshot): Promise<any>;
  bulkCreateLandedCostSnapshots(snapshots: InsertLandedCostSnapshot[], executor?: any): Promise<any[]>;
  deleteLandedCostSnapshotsForShipment(inboundShipmentId: number, executor?: any): Promise<void>;
  createLandedCostAdjustment(data: any, executor?: any): Promise<any>;
  // Status history
  createInboundShipmentStatusHistory(data: any, executor?: any): Promise<InboundShipmentStatusHistory>;
  getInboundShipmentStatusHistory(inboundShipmentId: number): Promise<InboundShipmentStatusHistory[]>;
  // Cross-references
  getInboundShipmentsByPo(purchaseOrderId: number): Promise<InboundShipment[]>;
  getProvisionalLotsByShipment(inboundShipmentId: number, executor?: any): Promise<InventoryLot[]>;
  // PO references
  getPurchaseOrderById(id: number, executor?: any): Promise<any>;
  getPurchaseOrdersByIds?(ids: number[], executor?: any): Promise<any[]>;
  getPurchaseOrderLines(purchaseOrderId: number, executor?: any): Promise<any[]>;
  getPurchaseOrderLineById(id: number, executor?: any): Promise<any>;
  getPurchaseOrderLinesByIds?(ids: number[], executor?: any): Promise<any[]>;
  // Vendor product dimensions
  getVendorProducts(filters?: any, executor?: any): Promise<any[]>;
  // Product variant + product lookups
  getProductVariantById(id: number, executor?: any): Promise<any>;
  getProductVariantsByIds?(ids: number[], executor?: any): Promise<any[]>;
  getProductById(id: number): Promise<any>;
  getProductsByIds?(ids: number[], executor?: any): Promise<any[]>;
}

interface LotCostRevalueService {
  updateLotLandedCostMills(lotId: number, landedCostMills: number): Promise<any | null>;
  withTx(tx: any): LotCostRevalueService;
}

// ── Custom error ────────────────────────────────────────────────────

export class ShipmentTrackingError extends Error {
  constructor(
    message: string,
    public statusCode: number = 400,
    public details?: any,
  ) {
    super(message);
    this.name = "ShipmentTrackingError";
  }
}

// ── State machine ───────────────────────────────────────────────────

const VALID_TRANSITIONS: Record<string, string[]> = {
  draft:              ["booked", "cancelled"],
  booked:             ["in_transit", "cancelled"],
  in_transit:         ["at_port", "delivered", "cancelled"],  // delivered direct for ground/domestic
  at_port:            ["customs_clearance", "cancelled"],
  customs_clearance:  ["delivered", "cancelled"],
  delivered:          ["costing", "cancelled"],
  costing:            ["closed", "cancelled"],
  closed:             ["costing"],
};

// Every line needs the saved measurements required by its charge's physical
// method. Keep allocation pending and closing blocked when that basis is absent.
type AllocationWriteTransaction = Parameters<typeof lockInventoryCostGraph>[0] & Parameters<typeof insertAuditEventDrizzle>[0];
const DIMENSIONAL_METHODS = DIMENSIONAL_ALLOCATION_METHODS;
const DIMENSION_LABELS: Record<string, string> = {
  by_volume: "volume (length × width × height)",
  by_weight: "weight",
  by_chargeable_weight: "chargeable weight",
};
function allocatedCentsPerUnitMills(allocatedCents: unknown, qtyShipped: unknown): number | null {
  // An unallocated line has no recorded amount yet. Keep that evidence unknown;
  // only an explicitly recorded zero can produce a zero per-unit allocation.
  if (allocatedCents === null || allocatedCents === undefined) return null;
  const cents = readIntegerCents(allocatedCents, "allocatedCents", true);
  const qty = Number(qtyShipped);
  if (!Number.isInteger(cents) || cents < 0 || !Number.isInteger(qty) || qty <= 0) return null;
  return perUnitMills(cents * 100, qty);
}

function nonNegativeIntegerOrNull(value: unknown): number | null {
  const numberValue = Number(value);
  if (!Number.isInteger(numberValue) || numberValue < 0) return null;
  return numberValue;
}

function poUnitCostMillsFromLine(poLine: any): number | null {
  const mills = nonNegativeIntegerOrNull(poLine?.unitCostMills);
  if (mills !== null) return mills;

  const cents = nonNegativeIntegerOrNull(poLine?.unitCostCents);
  return cents !== null ? centsToMills(cents) : null;
}

function snapshotPoUnitCostMills(snapshot: any): number | null {
  const cents = nonNegativeIntegerOrNull(snapshot?.poUnitCostCents);
  return cents !== null ? centsToMills(cents) : null;
}

function snapshotLandedUnitCostMills(snapshot: any): number | null {
  const cents = nonNegativeIntegerOrNull(snapshot?.landedUnitCostCents);
  return cents !== null ? centsToMills(cents) : null;
}

function snapshotAllocatedCostCents(snapshot: any): number | null {
  const fields = [
    "freightAllocatedCents",
    "dutyAllocatedCents",
    "insuranceAllocatedCents",
    "otherAllocatedCents",
  ];
  let total = 0;
  for (const field of fields) {
    const cents = nonNegativeIntegerOrNull(snapshot?.[field] ?? 0);
    if (cents === null) return null;
    total += cents;
  }
  const recoverable = nonNegativeIntegerOrNull(snapshot?.recoverableTaxAllocatedCents ?? 0);
  const excluded = readIntegerCents(snapshot?.excludedSupplierAllocatedCents ?? 0, "supplier header exclusion", true);
  return recoverable === null || BigInt(recoverable) + BigInt(excluded) > BigInt(total) ? null : readIntegerCents(BigInt(total) - BigInt(recoverable) - BigInt(excluded), "inventory-valued shipment charges");
}

export type ShipmentTrackingService = ReturnType<typeof createShipmentTrackingService>;

function readPhysicalLineProjection(line: InboundShipmentLine) {
  try { return { ...computeShipmentLinePhysicalTotals(line), physicalMeasurementIssue: null }; }
  catch (error) {
    if (!(error instanceof ShipmentTrackingError)) throw error;
    return { totalWeightKg: null, totalVolumeCbm: null, chargeableWeightKg: null,
      physicalMeasurementIssue: { code: String(error.details?.code ?? "SHIPMENT_LINE_INPUT_INVALID"), message: error.message } };
  }
}
function readPhysicalShipmentProjection(shipment: InboundShipment, lines: InboundShipmentLine[]) {
  try { return { ...shipment, ...summarizeShipmentPhysicalTotals(lines), physicalMeasurementIssue: null }; }
  catch (error) {
    if (!(error instanceof ShipmentTrackingError)) throw error;
    return { ...shipment, totalWeightKg: null, totalVolumeCbm: null,
      physicalMeasurementIssue: { code: String(error.details?.code ?? "SHIPMENT_LINE_INPUT_INVALID"), message: error.message } };
  }
}
function assertShippedQuantities(lines: readonly InboundShipmentLine[], shipmentId: number): void {
  for (const line of lines) if (!Number.isSafeInteger(line.qtyShipped) || line.qtyShipped <= 0) throw new ShipmentTrackingError(
    `Shipment line ${line.id} must have a positive safe integer shipped quantity`, 409,
    { code: "INVALID_SHIPMENT_LINE_QUANTITY", shipmentId, lineId: line.id, qtyShipped: line.qtyShipped });
}

export function createShipmentTrackingService(
  db: any,
  storage: Storage,
  lotCostRevalueService: LotCostRevalueService = createCOGSService(db),
  clock: () => Date = () => new Date(),
) {

  async function runInTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    if (typeof db?.transaction !== "function") {
      throw new ShipmentTrackingError("Database transaction support is required for landed-cost writes", 500);
    }
    return await db.transaction(async (tx: any) => { await lockInventoryCostGraph(tx); return fn(tx); });
  }

  async function lockShipment(tx: any, shipmentId: number): Promise<InboundShipment> {
    const lockResult = await tx.execute(sqlTag`
      SELECT id
      FROM procurement.inbound_shipments
      WHERE id = ${shipmentId}
      FOR UPDATE
    `);
    if (!lockResult.rows?.[0]) {
      throw new ShipmentTrackingError("Shipment not found", 404);
    }
    const shipment = await storage.getInboundShipmentById(shipmentId, tx);
    if (!shipment) {
      throw new ShipmentTrackingError("Shipment not found", 404);
    }
    return shipment;
  }

  // ─── Private helpers ────────────────────────────────────────────

  function resolveAllocationMethod(cost: InboundFreightCost, shipment: InboundShipment) {
    try { return resolveShipmentAllocationMethod(cost.costType, cost.allocationMethod ?? null, shipment.allocationMethodDefault ?? null); }
    catch (error) { throw new ShipmentTrackingError(error instanceof Error ? error.message : "Invalid allocation policy", 409, { code: "INVALID_ALLOCATION_METHOD" }); }
  }

  function needsProductLink(lines: readonly InboundShipmentLine[], method: string) {
    return method === "by_value" && lines.some(line => !line.purchaseOrderLineId || !line.purchaseOrderId);
  }

  async function buildAllocationBasis(lines: InboundShipmentLine[], method: string, executor?: any,
    sourceEvidence?: Pick<ShipmentAllocationReadEvidence, "purchaseLinesById" | "purchaseOrdersById">) {
    const inputs: ShipmentAllocationBasisLine[] = [];
    const purchaseOrdersById = new Map<number, { currency: string | null } | null>();
    for (const line of lines) {
      const poLine = method === "by_value" && line.purchaseOrderLineId
        ? sourceEvidence ? sourceEvidence.purchaseLinesById.get(line.purchaseOrderLineId)
          : await storage.getPurchaseOrderLineById(line.purchaseOrderLineId, executor) : null;
      if (method === "by_value" && poLine && (poLine.lineType !== "product"
        || poLine.purchaseOrderId !== line.purchaseOrderId || poLine.id !== line.purchaseOrderLineId)) {
        throw new ShipmentTrackingError(`Shipment line ${line.id} needs its original product PO source reviewed`, 409,
          { code: "INVALID_ALLOCATION_BASIS", lineId: line.id });
      }
      if (method === "by_value" && line.purchaseOrderId && !purchaseOrdersById.has(line.purchaseOrderId)) {
        purchaseOrdersById.set(line.purchaseOrderId, sourceEvidence
          ? sourceEvidence.purchaseOrdersById.get(line.purchaseOrderId) ?? null
          : await storage.getPurchaseOrderById(line.purchaseOrderId, executor) ?? null);
      }
      inputs.push({ lineId: line.id, qtyShipped: line.qtyShipped, physicalSource: line, totalVolumeCbm: line.totalVolumeCbm,
        totalWeightKg: line.totalWeightKg, chargeableWeightKg: line.chargeableWeightKg,
        poLineId: poLine?.id ?? null, poOrderQty: poLine?.orderQty ?? null,
        poTotalProductCostCents: poLine?.totalProductCostCents ?? null,
        poCurrency: line.purchaseOrderId ? purchaseOrdersById.get(line.purchaseOrderId)?.currency ?? null : null });
    }
    try { return buildShipmentAllocationBasis(inputs, method); }
    catch (error) { throw new ShipmentTrackingError(error instanceof Error ? error.message : "Invalid allocation basis", 409, { code: "INVALID_ALLOCATION_BASIS" }); }
  }

  async function projectLineProductValue(line: InboundShipmentLine, allocatedCents: number, executor?: any,
    sourceEvidence?: Pick<ShipmentAllocationReadEvidence, "purchaseLinesById" | "purchaseOrdersById">) {
    // Legacy shipments can have no purchase source. Keep their product value
    // unknown; the cost-revision owner already records the required review.
    if (line.purchaseOrderLineId == null || line.purchaseOrderId == null) return null;
    const basis = await buildAllocationBasis([line], "by_value", executor, sourceEvidence);
    const evidence = buildShipmentAllocationEvidence(basis, line.id);
    try { return { evidence, amounts: projectShipmentProductValue(evidence, allocatedCents) }; }
    catch (error) {
      throw new ShipmentTrackingError(error instanceof Error ? error.message : "Invalid shipment product value", 409,
        { code: "INVALID_SHIPMENT_PRODUCT_VALUE", lineId: line.id });
    }
  }
  function assertTransition(currentStatus: string, targetStatus: string) {
    const allowed = VALID_TRANSITIONS[currentStatus];
    if (!allowed || !allowed.includes(targetStatus)) {
      throw new ShipmentTrackingError(
        `Cannot transition from '${currentStatus}' to '${targetStatus}'`,
        400,
      );
    }
  }

  async function recordStatusChange(
    inboundShipmentId: number,
    fromStatus: string | null,
    toStatus: string,
    userId?: string,
    notes?: string,
    executor?: any,
    changedAt?: Date,
  ) {
    const entry = {
      inboundShipmentId,
      fromStatus,
      toStatus,
      changedBy: userId || null,
      notes: notes || null,
      ...(changedAt ? { changedAt } : {}),
    };
    if (executor) await storage.createInboundShipmentStatusHistory(entry, executor);
    else await storage.createInboundShipmentStatusHistory(entry);
  }

  async function recomputeShipmentTotals(shipmentId: number, executor?: any, recordedAt?: Date, costsOnly = false) {
    const lines = await storage.getInboundShipmentLines(shipmentId, executor);
    const costs = await storage.getInboundFreightCosts(shipmentId, executor);

    assertShippedQuantities(lines, shipmentId);
    const physicalTotals = costsOnly ? {} : summarizeShipmentPhysicalTotals(lines);

    let estimatedTotal = BigInt(0);
    let actualTotal = BigInt(0);
    let effectiveTotal = BigInt(0);
    for (const cost of costs) {
      for (const amount of [cost.estimatedCents, cost.actualCents]) {
        if (amount !== null && amount !== undefined && !Number.isSafeInteger(amount)) {
          throw new ShipmentTrackingError("Recorded charge amounts must be safe integer cents", 409, { code: "SHIPMENT_COST_AMOUNT_INVALID" });
        }
      }
      estimatedTotal += BigInt(cost.estimatedCents ?? 0);
      actualTotal += BigInt(cost.actualCents ?? 0);
      effectiveTotal += BigInt(cost.actualCents ?? cost.estimatedCents ?? 0);
    }
    if ([estimatedTotal, actualTotal, effectiveTotal].some((amount) => amount > BigInt(Number.MAX_SAFE_INTEGER) || amount < BigInt(Number.MIN_SAFE_INTEGER))) {
      throw new ShipmentTrackingError("Shipment charge totals exceed the supported exact range", 409, { code: "SHIPMENT_COST_TOTAL_OVERFLOW" });
    }
    const estimatedTotalCostCents = Number(estimatedTotal);
    const actualTotalCostCents = Number(actualTotal);

    // NOTE: grossWeightKg, totalGrossVolumeCbm, palletCount are user-entered at shipment level (from BOL) — never overwritten here
    const saved = await storage.updateInboundShipment(shipmentId, {
      ...physicalTotals,
      estimatedTotalCostCents,
      actualTotalCostCents,
    } as any, executor, recordedAt);
    if (costsOnly && (saved?.id !== shipmentId || saved.actualTotalCostCents !== actualTotalCostCents
        || saved.estimatedTotalCostCents !== estimatedTotalCostCents)) {
      shipmentReviewRequired("The shipment totals differ from the revised charges.", "SHIPMENT_REVISION_TOTAL");
    }
  }

  async function refreshAllocationsForShipmentInTransaction(
    tx: any,
    shipmentId: number,
    lockedShipment: InboundShipment,
    recordedAt?: Date,
    actorId?: string,
  ) {
    const lines = await storage.getInboundShipmentLines(shipmentId, tx);
    if (lines.length === 0) {
      await storage.deleteAllocationsForShipment(shipmentId, tx);
      return null;
    }

    return await runAllocationInTransaction(tx, shipmentId, lockedShipment, recordedAt, actorId);
  }

  /** Refresh derived caches under the caller's graph/shipment locks. Saved
   * measurements remain authority even when an old cached total disagrees. */
  async function materializePhysicalTotalsInTransaction(
    tx: any, shipment: InboundShipment, lines: InboundShipmentLine[], at: Date, actorId?: string,
  ): Promise<void> {
    // Validate the complete source and aggregate before starting cache writes.
    const summary = summarizeShipmentPhysicalTotals(lines);
    const physicalChanges: Array<{ lineId: number; before: Record<string, unknown>; after: Record<string, unknown> }> = [];
    for (const line of lines) {
      const totals = computeShipmentLinePhysicalTotals(line);
      const fields = ["totalWeightKg", "totalVolumeCbm", "chargeableWeightKg"] as const;
      if (fields.every(field => line[field] != null && new Decimal(line[field]!).eq(totals[field]))) continue;
      physicalChanges.push({ lineId: line.id, before: Object.fromEntries(fields.map(field => [field, line[field] ?? null])), after: { ...totals } });
      await storage.updateInboundShipmentLine(line.id, totals, tx, at);
    }
    const summaryChanged = (["totalWeightKg", "totalVolumeCbm", "totalPieces", "totalCartons"] as const)
      .some(field => shipment[field] == null || !new Decimal(shipment[field]!).eq(summary[field]));
    if (!physicalChanges.length && !summaryChanged) return;
    await storage.updateInboundShipment(shipment.id, summary, tx, at);
    await insertAuditEventDrizzle(tx, { timestamp: at, level: "AUDIT", actor: actorId ?? "system:shipment-costs",
      action: "procurement.shipment.physical_totals_materialized", target: `shipment:${shipment.id}`,
      changes: { lines: physicalChanges, before: { totalWeightKg: shipment.totalWeightKg, totalVolumeCbm: shipment.totalVolumeCbm,
        totalPieces: shipment.totalPieces, totalCartons: shipment.totalCartons }, after: summary },
      context: { shipmentId: shipment.id, source: "saved_shipment_line_measurements" } });
  }

  async function getAllocationBreakdownsByLine(shipmentId: number, lines: InboundShipmentLine[]) {
    const costs = await storage.getInboundFreightCosts(shipmentId);
    const shipment = await storage.getInboundShipmentById(shipmentId);
    if (!shipment) throw new ShipmentTrackingError("Shipment not found", 404);
    const pendingCategories = new Set<string>();
    const breakdowns = new Map<number, {
      freightAllocatedCents: number;
      dutyAllocatedCents: number;
      insuranceAllocatedCents: number;
      otherAllocatedCents: number;
    }>();

    for (const cost of costs) {
      const allocations = await storage.getInboundFreightCostAllocations(cost.id);
      const category = getCostCategory(cost.costType);
      const { method } = resolveAllocationMethod(cost, shipment);
      if ((cost.actualCents ?? cost.estimatedCents ?? 0) !== 0 && method === "by_value"
        && (needsProductLink(lines, method) || !allocations.length)) {
        pendingCategories.add(category);
        continue;
      }
      if ((cost.actualCents ?? cost.estimatedCents ?? 0) !== 0 && DIMENSIONAL_METHODS.has(method)) {
        let incomplete = allocations.some(allocation => isUnresolvedPhysicalAllocation(allocation.basisEvidence));
        try { incomplete ||= (await buildAllocationBasis(lines, method)).missingDimensionLineIds.length > 0; }
        catch (error) {
          if (!(error instanceof ShipmentTrackingError) || error.details?.code !== "INVALID_ALLOCATION_BASIS") throw error;
          incomplete = true;
        }
        if (incomplete) { pendingCategories.add(category); continue; }
      }

      for (const allocation of allocations) {
        const lineId = Number(allocation.inboundShipmentLineId);
        if (!Number.isInteger(lineId)) continue;

        const current = breakdowns.get(lineId) ?? {
          freightAllocatedCents: 0,
          dutyAllocatedCents: 0,
          insuranceAllocatedCents: 0,
          otherAllocatedCents: 0,
        };
        const cents = readIntegerCents(allocation.allocatedCents ?? 0, "cents", true);

        if (category === "freight") current.freightAllocatedCents += cents;
        else if (category === "duty") current.dutyAllocatedCents += cents;
        else if (category === "insurance") current.insuranceAllocatedCents += cents;
        else current.otherAllocatedCents += cents;

        breakdowns.set(lineId, current);
      }
    }

    return { breakdowns, pendingCategories, costs };
  }


  async function getEnrichedLines(shipmentId: number) {
    const lines = await storage.getInboundShipmentLines(shipmentId);
    const { breakdowns: allocationBreakdowns, pendingCategories, costs } = await getAllocationBreakdownsByLine(shipmentId, lines);
    const exclusions = await readShipmentCostExclusions(db, shipmentId, costs);
    const recoverableTaxes = exclusions.taxByLine;
    const selectedTaxSupplierCosts = await readTaxedShipmentSupplierCosts(db, lines, costs.some(cost => cost.taxTypeId != null));

    // Batch-fetch unique variant IDs and PO line IDs
    const variantIds = Array.from(new Set(lines.map(l => l.productVariantId).filter(Boolean))) as number[];
    const poLineIds = Array.from(new Set(lines.map(l => l.purchaseOrderLineId).filter(Boolean))) as number[];

    const variantMap = new Map<number, any>();
    const productMap = new Map<number, any>();
    const poLineMap = new Map<number, any>();
    const purchaseOrderMap = new Map<number, { currency: string | null }>();

    // Batch-fetch variants
    if (variantIds.length > 0) {
      if (typeof storage.getProductVariantsByIds === "function") {
        const variants = await storage.getProductVariantsByIds(variantIds);
        for (const pv of variants) {
          if (pv) variantMap.set(pv.id, pv);
        }
      } else {
        await Promise.all(variantIds.map(async (id) => {
          const pv = await storage.getProductVariantById(id);
          if (pv) variantMap.set(id, pv);
        }));
      }
    }

    // Batch-fetch products (for real product title) via variant.productId
    const productIds = Array.from(new Set(
      Array.from(variantMap.values()).map((pv: any) => pv.productId).filter(Boolean)
    )) as number[];
    if (productIds.length > 0) {
      if (typeof storage.getProductsByIds === "function") {
        const productsList = await storage.getProductsByIds(productIds);
        for (const product of productsList) {
          if (product) productMap.set(product.id, product);
        }
      } else {
        await Promise.all(productIds.map(async (id) => {
          const product = await storage.getProductById(id);
          if (product) productMap.set(id, product);
        }));
      }
    }

    // Batch-fetch PO lines
    if (poLineIds.length > 0) {
      if (typeof storage.getPurchaseOrderLinesByIds === "function") {
        const poLines = await storage.getPurchaseOrderLinesByIds(poLineIds);
        for (const pol of poLines) {
          if (pol) poLineMap.set(pol.id, pol);
        }
      } else {
        await Promise.all(poLineIds.map(async (id) => {
          const pol = await storage.getPurchaseOrderLineById(id);
          if (pol) poLineMap.set(id, pol);
        }));
      }
    }

    // Batch-fetch PO headers
    const purchaseOrderIds = [...new Set(lines.flatMap((line) => line.purchaseOrderId == null ? [] : [line.purchaseOrderId]))];
    if (purchaseOrderIds.length > 0) {
      if (typeof storage.getPurchaseOrdersByIds === "function") {
        const purchaseOrdersList = await storage.getPurchaseOrdersByIds(purchaseOrderIds);
        for (const purchaseOrder of purchaseOrdersList) {
          if (purchaseOrder) purchaseOrderMap.set(purchaseOrder.id, purchaseOrder);
        }
      } else {
        await Promise.all(purchaseOrderIds.map(async (id) => {
          const purchaseOrder = await storage.getPurchaseOrderById(id);
          if (purchaseOrder) purchaseOrderMap.set(id, purchaseOrder);
        }));
      }
    }

    const shipmentUnitOptions = await readShipmentUnitOptions(db, lines.map((line) => ({ key: line.id,
      ...shipmentReceivingUnitSource(line, line.purchaseOrderLineId ? poLineMap.get(line.purchaseOrderLineId) : undefined),
    })));
    return lines.map(line => {
      const pv = line.productVariantId ? variantMap.get(line.productVariantId) : null;
      const product = pv?.productId ? productMap.get(pv.productId) : null;
      const pol = line.purchaseOrderLineId ? poLineMap.get(line.purchaseOrderLineId) : null;
      const allocationBreakdown = allocationBreakdowns.get(line.id);
      const freightAllocatedCents = pendingCategories.has("freight") ? null : allocationBreakdown?.freightAllocatedCents ?? null;
      const dutyAllocatedCents = pendingCategories.has("duty") ? null : allocationBreakdown?.dutyAllocatedCents ?? null;
      const insuranceAllocatedCents = pendingCategories.has("insurance") ? null : allocationBreakdown?.insuranceAllocatedCents ?? null;
      const otherAllocatedCents = pendingCategories.has("other") ? null : allocationBreakdown?.otherAllocatedCents ?? null;
      const breakdownTotalCents = allocationBreakdown
        ? allocationBreakdown.freightAllocatedCents
          + allocationBreakdown.dutyAllocatedCents
          + allocationBreakdown.insuranceAllocatedCents
          + allocationBreakdown.otherAllocatedCents
        : null;
      const savedAllocation = pendingCategories.size ? null : line.allocatedCostCents ?? breakdownTotalCents;
      const allocatedCostCents = savedAllocation === null ? null : readIntegerCents(savedAllocation, "allocatedCents", true);
      const recoverableTaxCents = recoverableTaxes.get(line.id) ?? 0;
      const inventoryAllocatedCostCents = allocatedCostCents === null ? null
        : readIntegerCents(BigInt(allocatedCostCents) - BigInt(recoverableTaxCents) - BigInt(exclusions.otherByLine.get(line.id) ?? 0), "inventory shipment share", true);
      let productValue: ReturnType<typeof projectShipmentProductValue> | null = null;
      let productValueIssue: { code: string; message: string } | null = null;
      try {
        if (!pol || pol.id !== line.purchaseOrderLineId || pol.purchaseOrderId !== line.purchaseOrderId || pol.lineType !== "product") {
          throw new Error("The shipment line needs its original product PO source reviewed");
        }
        const valueBasis = buildShipmentAllocationBasis([{ lineId: line.id, qtyShipped: line.qtyShipped,
          totalVolumeCbm: null, totalWeightKg: null, chargeableWeightKg: null,
          poLineId: pol.id, poOrderQty: pol.orderQty, poTotalProductCostCents: pol.totalProductCostCents,
          poCurrency: line.purchaseOrderId == null ? null : purchaseOrderMap.get(line.purchaseOrderId)?.currency ?? null }], "by_value");
        productValue = projectShipmentProductValue(buildShipmentAllocationEvidence(valueBasis, line.id), inventoryAllocatedCostCents ?? 0);
      } catch (error) {
        // An invalid source remains visible as unknown in this read projection;
        // allocation/finalization revalidates it and rejects the command.
        productValueIssue = { code: "INVALID_SHIPMENT_PRODUCT_VALUE", message: error instanceof Error ? error.message : "Review shipment product value" };
      }
      const poUnitCostMills = productValue?.poUnitCostMills ?? null;
      const totalAllocatedMillsPerUnit = allocatedCentsPerUnitMills(inventoryAllocatedCostCents, line.qtyShipped);
      const quotedLandedUnitCostMills =
        productValue !== null && totalAllocatedMillsPerUnit !== null ? productValue.landedUnitCostMills : null;
      const selectedSupplier = selectedTaxSupplierCosts.get(line.id);
      const landedUnitCostMills = selectedSupplier === undefined ? quotedLandedUnitCostMills
        : selectedSupplier.unitCostMills === null || totalAllocatedMillsPerUnit === null ? null
          : readIntegerMills(BigInt(selectedSupplier.unitCostMills) + BigInt(totalAllocatedMillsPerUnit), "selected landed cost per piece");
      if (selectedSupplier?.reason) productValueIssue = { code: "PURCHASE_TAX_COST_REVIEW", message: selectedSupplier.reason };
      return {
        ...versionShipmentLine(line),
        ...readPhysicalLineProjection(line),
        allocatedCostCents,
        recoverableTaxCents, inventoryAllocatedCostCents,
        allocationPending: pendingCategories.size > 0,
        freightAllocationPending: pendingCategories.has("freight"),
        sku: line.sku || pol?.sku || pv?.sku || product?.sku || null,
        unitsPerVariant: pv?.unitsPerVariant ?? null,
        shipmentUnits: shipmentUnitOptions.get(line.id)!,
        productName: product?.title || product?.name || pol?.productName || pv?.name || line.sku || null,
        poQtyOrdered: pol?.orderQty ?? null,
        poUnitCostCents: productValue?.poUnitCostCents ?? null,
        poUnitCostMills,
        productValueIssue,
        freightAllocatedCents,
        dutyAllocatedCents,
        insuranceAllocatedCents,
        otherAllocatedCents,
        freightAllocatedMillsPerUnit: allocatedCentsPerUnitMills(freightAllocatedCents, line.qtyShipped),
        dutyAllocatedMillsPerUnit: allocatedCentsPerUnitMills(dutyAllocatedCents, line.qtyShipped),
        insuranceAllocatedMillsPerUnit: allocatedCentsPerUnitMills(insuranceAllocatedCents, line.qtyShipped),
        otherAllocatedMillsPerUnit: allocatedCentsPerUnitMills(otherAllocatedCents, line.qtyShipped),
        totalAllocatedMillsPerUnit,
        landedUnitCostMills,
      };
    });
  }

  // ─── CRUD ───────────────────────────────────────────────────────

  async function executeCreateShipmentInTransaction(tx: ShipmentCreateTransaction, rawData: unknown, actorId: string, now: Date) {
    return createShipmentInTransaction(tx, rawData, actorId, now, lineMutationOwner);
  }

  async function createShipment(rawData: unknown, userId?: string) {
    assertShipmentCreateActor(userId);
    return runInTransaction(tx => executeCreateShipmentInTransaction(tx, rawData, userId, clock()));
  }

  async function getShipment(id: number, executor?: any) {
    const shipment = await storage.getInboundShipmentById(id, executor);
    if (!shipment) throw new ShipmentTrackingError("Shipment not found", 404);
    return readPhysicalShipmentProjection(shipment, await storage.getInboundShipmentLines(id, executor));
  }

  async function getShipments(filters?: any) {
    const shipments = await storage.getInboundShipments(filters);
    const purchaseOrdersByShipment = await storage.getInboundShipmentPurchaseOrders(shipments.map((shipment) => shipment.id));
    const physicalLines = await readShipmentPhysicalLines(db, shipments.map(shipment => shipment.id));
    return shipments.map((shipment) => ({ ...readPhysicalShipmentProjection(shipment, physicalLines.get(shipment.id) ?? []),
      purchaseOrders: purchaseOrdersByShipment.get(shipment.id) ?? [] }));
  }

  async function getShipmentPurchaseOrders(id: number): Promise<ShipmentPurchaseOrderReference[]> {
    return (await storage.getInboundShipmentPurchaseOrders([id])).get(id) ?? [];
  }

  async function getShipmentOperationalState(id: number) {
    const shipment = await storage.getInboundShipmentById(id);
    if (!shipment) throw new ShipmentTrackingError("Shipment not found", 404);
    const [allocationStatus, operationalCounts] = await Promise.all([
      getAllocationStatus(id),
      readSingleShipmentOperationalCounts(db, id, shipment.status),
    ]);
    return deriveShipmentOperationalState({
      shipmentStatus: shipment.status,
      receivingInput: operationalCounts.receivingInput,
      effectiveCostCents: allocationStatus.effectiveCostCents,
      blockerCount: allocationStatus.blockerCount,
      provisionalLotsCount: operationalCounts.provisionalLotsCount,
      appliedCostCount: operationalCounts.appliedCostCount,
      cancellationEvidence: operationalCounts.cancellationEvidence,
      hasProtectedLineHistory: operationalCounts.hasProtectedLineHistory,
    });
  }

  async function updateShipment(id: number, rawUpdates: unknown) {
    const parsed = shipmentHeaderPatchSchema.parse(rawUpdates);
    const updates = {
      ...parsed,
      ...(parsed.eta !== undefined ? { eta: parsed.eta === null ? null : new Date(parsed.eta) } : {}),
      ...(parsed.etd !== undefined ? { etd: parsed.etd === null ? null : new Date(parsed.etd) } : {}),
    } as Partial<InsertInboundShipment>;
    return runInTransaction(async (tx) => {
      const shipment = await lockShipment(tx, id);
      if (shipment.status === "closed" || shipment.status === "cancelled") {
        throw new ShipmentTrackingError("Cannot edit a closed or cancelled shipment");
      }
      if (updates.mode && updates.mode !== shipment.mode) {
        const nextDefault = shipmentDefaultAllocation(updates.mode);
        await planAllocationChange(tx, shipment, nextDefault, false);
        updates.allocationMethodDefault = nextDefault;
      }
      return storage.updateInboundShipment(id, updates, tx);
    });
  }

  async function deleteShipment(id: number) {
    return runInTransaction(async (tx) => {
      const shipment = await lockShipment(tx, id);
      if (shipment.status !== "draft") throw new ShipmentTrackingError("Only draft shipments can be deleted");
      const costs = await storage.getInboundFreightCosts(id, tx);
      if (costs.length > 0) {
        throw new ShipmentTrackingError("Remove draft charges individually before deleting this shipment. Invoice-referenced charges must retain their source shipment.", 409, { code: "SHIPMENT_HAS_COST_HISTORY" });
      }
      await assertShipmentLineHistoryMutable(tx, id);
      const lines = await storage.getInboundShipmentLines(id, tx);
      if (lines.length > 0) throw new ShipmentTrackingError(
        "Remove draft lines individually before deleting the empty shipment so their changes remain audited.",
        409, { code: "SHIPMENT_HAS_LINE_HISTORY" },
      );
      return storage.deleteInboundShipment(id, tx);
    });
  }

  // ─── Status transitions ────────────────────────────────────────

  async function transitionTo(id: number, targetStatus: string, userId?: string, notes?: string, extraUpdates?: Partial<InsertInboundShipment>) {
    return await runInTransaction(async (tx) => {
      // Re-check after the shared shipment lock: a transition that waited for
      // close must not apply a decision made from the previous costing state.
      const shipment = await lockShipment(tx, id);
      assertTransition(shipment.status, targetStatus);
      if (targetStatus === "booked" || targetStatus === "in_transit") await checkReceivingSetup(tx, id, true);
      if (targetStatus === "cancelled") {
        const blockers = shipmentCancellationBlockers(await readShipmentCancellationEvidence(tx, id));
        if (blockers.length > 0) throw new ShipmentTrackingError(
          "This shipment has receiving, inventory or recorded financial history. Review its receipts, invoices and Cost review before correcting it; cancellation would disconnect that evidence.",
          409, { code: "SHIPMENT_CANCELLATION_HISTORY_PROTECTED", shipmentId: id, blockers },
        );
      }
      const changedAt = finalizationTime();
      const updates: Partial<InsertInboundShipment> = { status: targetStatus, ...extraUpdates };

      // Preserve supplied event dates; the injected clock supplies only missing
      // timestamps and the time this state transition was recorded.
      switch (targetStatus) {
        case "booked": {
          const lines = await storage.getInboundShipmentLines(id, tx);
          if (lines.length === 0) {
            throw new ShipmentTrackingError("Cannot book a shipment with no lines");
          }
          break;
        }
        case "in_transit":
          updates.shipDate = updates.shipDate || changedAt;
          break;
        case "at_port":
          updates.actualArrival = updates.actualArrival || changedAt;
          break;
        case "delivered":
          updates.deliveredDate = updates.deliveredDate || changedAt;
          if (shipment.status === "customs_clearance") {
            updates.customsClearedDate = updates.customsClearedDate || changedAt;
          }
          break;
        case "closed":
          updates.closedBy = userId || null;
          updates.closedAt = changedAt;
          break;
      }

      const updated = await storage.updateInboundShipment(id, updates, tx);
      if (!updated) throw new ShipmentTrackingError("Shipment not found", 404);
      await recordStatusChange(id, shipment.status, targetStatus, userId, notes, tx, changedAt);
      return updated;
    });
  }

  async function book(id: number, userId?: string, notes?: string) {
    return transitionTo(id, "booked", userId, notes || "Shipment booked");
  }

  async function markInTransit(id: number, userId?: string, notes?: string, shipDate?: Date) {
    return transitionTo(id, "in_transit", userId, notes || "Shipment departed", { shipDate } as any);
  }

  async function markAtPort(id: number, userId?: string, notes?: string, actualArrival?: Date) {
    return transitionTo(id, "at_port", userId, notes || "Arrived at port", { actualArrival } as any);
  }

  async function markCustomsClearance(id: number, userId?: string, notes?: string) {
    return transitionTo(id, "customs_clearance", userId, notes || "Entered customs clearance");
  }

  async function markDelivered(id: number, userId?: string, notes?: string, deliveredDate?: Date) {
    return transitionTo(id, "delivered", userId, notes || "Delivered to warehouse", { deliveredDate } as any);
  }

  async function startCosting(id: number, userId?: string, notes?: string) {
    const updated = await transitionTo(id, "costing", userId, notes || "Costing started");
    try {
      await syncReceivedShipmentLandedCosts(id, userId);
    } catch (syncErr) {
      logger.warn("procurement.shipment.start_costing_auto_sync_failed", {
        event: "procurement.shipment.start_costing_auto_sync_failed",
        shipmentId: id,
        actorId: userId ?? null,
        errorType: syncErr instanceof Error ? syncErr.name : typeof syncErr,
      });
    }
    return updated;
  }

  async function reopenCosting(id: number, userId?: string, notes?: string) {
    return transitionTo(id, "costing", userId, notes || "Reopened shipment costing for late freight or duty charges");
  }

  async function close(id: number, userId?: string, notes?: string) {
    // Finalize allocations, then PUSH the finalized landed costs onto the received
    // (provisional) lots — closing a shipment flows its freight/duty to inventory
    // automatically, instead of leaving it to a manual "Push Costs to Lots" click.
    // Best-effort: a push failure (e.g. nothing received yet) must NOT block the close;
    // the snapshots persist, the manual push remains as a re-trigger, and any receipt
    // created after close still picks up the landed cost at receive time.
    // Hold the same shipment lock through finalization, closure and history.
    // Releasing it after snapshots would let a charge amendment commit before
    // closure and leave the closed shipment using stale finalized costs.
    const closed = await runInTransaction(async (tx) => {
      const shipment = await lockShipment(tx, id);
      assertTransition(shipment.status, "closed");
      const closedAt = finalizationTime();
      const finalization = await finalizeAllocationsInTransaction(tx, shipment, userId, closedAt);
      const updated = await storage.updateInboundShipment(id, {
        status: "closed", closedBy: userId || null, closedAt,
      }, tx);
      if (!updated) throw new ShipmentTrackingError("Shipment not found", 404);
      await recordStatusChange(
        id, shipment.status, "closed", userId,
        notes || "Shipment closed and allocation saved. Valuation approval is separate.", tx, closedAt,
      );
      return { ...updated, costReviewIssues: finalization.costReviewIssues };
    });
    let costApplication: Awaited<ReturnType<typeof pushLandedCostsToLots>> | { status: "retry_required"; code: string };
    try {
      costApplication = await pushLandedCostsToLots(id, userId);
    } catch (e: any) {
      costApplication = { status: "retry_required", code: "SHIPMENT_LOT_COST_PUSH_FAILED" };
      logger.warn("procurement.shipment.close_lot_cost_push_failed", { event: "procurement.shipment.close_lot_cost_push_failed", shipmentId: id, actorId: userId ?? null, code: e instanceof ShipmentTrackingError ? e.details?.code ?? "SHIPMENT_LOT_COST_PUSH_FAILED" : "SHIPMENT_LOT_COST_PUSH_FAILED", errorType: e instanceof Error ? e.name : typeof e });
    }
    return { ...closed, costApplication };
  }

  async function cancel(id: number, userId?: string, reason?: string) {
    if (!shipmentCostResourceIdSchema.safeParse(id).success) {
      throw new ShipmentTrackingError("Shipment ID must be a positive PostgreSQL integer.", 400,
        { code: "SHIPMENT_CANCELLATION_INPUT_INVALID" });
    }
    if (typeof reason !== "string" || !reason.trim() || reason.length > SHIPMENT_CANCELLATION_REASON_MAX_LENGTH) {
      throw new ShipmentTrackingError("A cancellation reason of 1 to 10,000 characters is required.", 400,
        { code: "SHIPMENT_CANCELLATION_INPUT_INVALID" });
    }
    return transitionTo(id, "cancelled", userId, `Cancelled: ${reason.trim()}`);
  }

  // ─── Line management ───────────────────────────────────────────

  async function resolveDimensionsForVariant(productVariantId: number, vendorId: number | undefined, executor?: any) {
    const vendorProduct = vendorId
      ? (await storage.getVendorProducts({ vendorId, productVariantId }, executor))[0] : undefined;
    const variant = await storage.getProductVariantById(productVariantId, executor);
    const catalog = catalogDimensionsForShipmentLine(variant);
    // Resolve each field independently so partial supplier evidence does not
    // discard available catalog dimensions or overwrite entered line values.
    // Supplier values are already stored at the line's scale.
    return {
      weightKg: vendorProduct?.weightKg ?? catalog.weightKg,
      lengthCm: vendorProduct?.lengthCm ?? catalog.lengthCm,
      widthCm: vendorProduct?.widthCm ?? catalog.widthCm,
      heightCm: vendorProduct?.heightCm ?? catalog.heightCm,
    };
  }

  function costError(message: string, statusCode: number, code: string): never {
    throw new ShipmentTrackingError(message, statusCode, { code });
  }

  async function invoiceSourceExists(tx: any, costId: number): Promise<boolean> {
    const result = await tx.execute(sqlTag`
      SELECT EXISTS (
        SELECT 1 FROM procurement.vendor_invoice_lines WHERE freight_cost_id = ${costId}
      ) AS "hasReference"
    `);
    return result.rows[0]?.hasReference === true;
  }

  async function versionCosts<T extends InboundFreightCost>(costs: T[], executor: any = db) {
    if (costs.length === 0) return [];
    const result = await executor.execute(sqlTag`
      SELECT DISTINCT freight_cost_id AS id FROM procurement.vendor_invoice_lines
      WHERE freight_cost_id = ANY(${sqlTag.param(costs.map((cost) => cost.id))}::int[])
    `);
    const referenced = new Set(result.rows.map((row: { id: number }) => row.id));
    return costs.map((cost) => versionShipmentCost(cost, referenced.has(cost.id)));
  }

  function assertCostCurrencyBasis(cost: Pick<InboundFreightCost, "currency" | "exchangeRate">) {
    if (cost.currency !== "USD" || cost.exchangeRate == null || !new Decimal(cost.exchangeRate).eq(1)) {
      costError("This charge has an unsupported currency basis. Keep its recorded values and resolve currency evidence before changing shipment economics.", 409, "SHIPMENT_COST_CURRENCY_UNSUPPORTED");
    }
  }

  function costFields(data: Record<string, unknown>): Partial<InsertInboundFreightCost> {
    const fields = Object.fromEntries(SHIPMENT_COST_EDITABLE_FIELDS
      .filter((field) => Object.prototype.hasOwnProperty.call(data, field))
      .map((field) => [field, data[field]]));
    if (typeof fields.invoiceDate === "string") fields.invoiceDate = new Date(fields.invoiceDate);
    return fields as Partial<InsertInboundFreightCost>;
  }

  function costFieldChanged(before: InboundFreightCost, updates: Partial<InsertInboundFreightCost>, field: keyof InsertInboundFreightCost): boolean {
    if (!Object.prototype.hasOwnProperty.call(updates, field)) return false;
    const oldValue = before[field as keyof InboundFreightCost];
    const newValue = updates[field];
    // PostgreSQL numeric reads are scale-padded ("1.0000"); an equivalent
    // USD rate must not turn a metadata correction into an economic amendment.
    if (field === "exchangeRate" && oldValue != null && newValue != null) {
      return !new Decimal(String(oldValue)).eq(String(newValue));
    }
    const comparable = (value: unknown) => value instanceof Date ? value.toISOString() : value ?? null;
    return comparable(oldValue) !== comparable(newValue);
  }

  async function resolveCostPerformer(
    tx: any, updates: Partial<InsertInboundFreightCost>, before: InboundFreightCost | null,
  ): Promise<Partial<InsertInboundFreightCost>> {
    if (updates.performedByVendorId === undefined) {
      // Older clients can still correct text-only evidence. Detach a linked identity
      // when its recorded name is replaced, rather than keeping contradictory fields.
      if (before?.performedByVendorId != null && costFieldChanged(before, updates, "performedByName")) {
        return { ...updates, performedByVendorId: null };
      }
      return updates;
    }
    if (updates.performedByVendorId === null) {
      return { ...updates, performedByName: updates.performedByName ?? null };
    }
    // SHARE serializes name snapshots with vendor edits/deletion. The invoice
    // counterparty remains vendorId; the performer never controls AP grouping.
    const [performer] = await tx.select({ name: vendors.name }).from(vendors)
      .where(eq(vendors.id, updates.performedByVendorId)).for("share");
    if (!performer) {
      costError("The selected service performer no longer exists. Refresh the vendor list and select a vendor.", 422, "SHIPMENT_COST_PERFORMER_NOT_FOUND");
    }
    return { ...updates, performedByName: performer.name };
  }

  async function previewNewCharge(tx: Parameters<typeof lockInventoryCostGraph>[0], shipment: InboundShipment,
    input: ShipmentCostCreateCommand) {
    if (shipment.status === "closed" || shipment.status === "cancelled") {
      costError("Open the shipment and reopen costing before adding this bill.", 409, "SHIPMENT_COST_TERMINAL");
    }
    const method = fixedChargeMethods[input.costType] ?? input.allocationMethod ?? chargeDefaults[input.costType]
      ?? shipment.allocationMethodDefault ?? shipmentDefaultAllocation(shipment.mode);
    const lines = await storage.getInboundShipmentLines(shipment.id, tx);
    const basis = needsProductLink(lines, method) ? null : await buildAllocationBasis(lines, method, tx);
    const amount = readIntegerCents(input.actualCents ?? input.estimatedCents ?? 0, "charge amount", true);
    if (amount < 0) costError("Review the freight credit first.", 409, "SIGNED_LANDED_CREDIT_REVIEW");
    const pending = amount > 0 && (!basis || !lines.length || basis.missingDimensionLineIds.length > 0 || basis.usedFallback);
    const shares = pending || !amount || !basis ? [] : allocateShipmentCents(amount, basis);
    const byLine = new Map(shares.map(row => [row.lineId, row.allocatedCents]));
    return chargePreviewSchema.parse({ pending,
      version: costFingerprint({ shipmentId: shipment.id, method, amount, basis, type: input.costType,
        taxTypeId: input.taxTypeId ?? null, lines: lines.map(row => [row.id, row.purchaseOrderLineId, row.qtyShipped]) }),
      lines: lines.map(row => ({ lineId: row.id, sku: row.sku ?? null, cents: byLine.get(row.id) ?? 0 })),
    });
  }

  async function previewShipmentCharge(shipmentId: number, rawBody: unknown) {
    const input = shipmentCostCreateSchema.parse(rawBody);
    return runInTransaction(async tx => previewNewCharge(tx, await lockShipment(tx, shipmentId), input));
  }

  function shipmentBillIdentity(item: InboundFreightCost): ChargeIdentity {
    return { costType: item.costType, vendorId: item.vendorId, reference: item.sourceReference ?? item.invoiceNumber,
      amountCents: item.actualCents ?? item.estimatedCents ?? null };
  }

  // Check the same identities in either order: linking a charged PO to a
  // shipment with bills, or adding a bill to a previously linked shipment.
  async function assertNoDirectBillConflict(
    tx: Parameters<typeof lockInventoryCostGraph>[0], purchaseOrderIds: readonly number[], bills: readonly ChargeIdentity[],
  ) {
    if (!bills.length) return;
    const direct = await readPoLandedCostRecordsForOrders(tx, purchaseOrderIds);
    const duplicate = direct.find(item =>
      bills.some(bill => chargeIdentityConflicts(bill, { ...item, reference: item.invoiceNumber })));
    if (duplicate) costError(
      `This bill is already recorded on purchase order #${duplicate.purchaseOrderId}. Review the original charge.`,
      409, "PO_CHARGE_DUPLICATE",
    );
  }

  // The shipment and cost graph are locked for both create and amend. Check
  // the full resulting bill, excluding only the row being amended.
  async function assertUniqueShipmentBill(
    tx: Parameters<typeof lockInventoryCostGraph>[0], shipmentId: number,
    charges: readonly InboundFreightCost[], candidate: ChargeIdentity, excludeId?: number,
  ) {
    const duplicate = charges.find(item => item.id !== excludeId && chargeIdentityConflicts(candidate, shipmentBillIdentity(item)));
    if (duplicate) costError("This bill may already be recorded. Check charge #" + duplicate.id + " or use a distinct bill reference.", 409, "SHIPMENT_CHARGE_DUPLICATE");
    const lines = await storage.getInboundShipmentLines(shipmentId, tx);
    const orderIds = new Set(lines.flatMap(line => line.purchaseOrderId ? [line.purchaseOrderId] : []));
    await assertNoDirectBillConflict(tx, [...orderIds], [candidate]);
  }

  async function executeCostCommandInTransaction(
    tx: any, command: ShipmentCostCommand, actorId: string, now: Date,
  ) {
    if (!tx || typeof tx.execute !== "function" || typeof tx.insert !== "function") {
      costError("Database transaction support is required for shipment charge writes", 500, "SHIPMENT_COST_TRANSACTION_REQUIRED");
    }
    if (!shipmentCostResourceIdSchema.safeParse(command.resourceId).success) {
      costError("Charge resource ID must be a positive PostgreSQL integer", 400, "SHIPMENT_COST_ID_INVALID");
    }
    if (typeof actorId !== "string" || !actorId.trim()) costError("An authenticated actor is required", 401, "SHIPMENT_COST_ACTOR_REQUIRED");
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
      costError("A valid command clock is required", 500, "SHIPMENT_COST_CLOCK_INVALID");
    }
    const data = command.operation === "create" ? shipmentCostCreateSchema.parse(command.body)
      : command.operation === "update" ? shipmentCostPatchSchema.parse(command.body)
      : command.operation === "delete" ? shipmentCostDeleteSchema.parse(command.body)
      : costError("Unsupported charge command", 400, "SHIPMENT_COST_OPERATION_INVALID");
    // HTTP commands enter directly, outside runInTransaction. Freeze PO value
    // sources before shipment/charge locks, matching PO amendments and close.
    await lockInventoryCostGraph(tx);
    const initial = command.operation === "create" ? null : await storage.getInboundFreightCostById(command.resourceId, tx);
    if (command.operation !== "create" && !initial) costError("Shipment charge not found", 404, "SHIPMENT_COST_NOT_FOUND");
    const shipmentId = initial?.inboundShipmentId ?? command.resourceId;
    const shipment = await lockShipment(tx, shipmentId);
    if (shipment.status === "closed" || shipment.status === "cancelled") {
      costError("Closed or cancelled shipment charges cannot be changed here.", 409, "SHIPMENT_COST_TERMINAL");
    }

    let before: InboundFreightCost | null = null;
    let hasInvoiceSourceReference = false;
    if (command.operation !== "create") {
      await tx.execute(sqlTag`SELECT id FROM procurement.inbound_freight_costs WHERE id = ${command.resourceId} FOR UPDATE`);
      before = await storage.getInboundFreightCostById(command.resourceId, tx) ?? null;
      if (!before || before.inboundShipmentId !== shipmentId) costError("Shipment charge not found", 404, "SHIPMENT_COST_NOT_FOUND");
      // AP link/unlink also locks this row. Re-read AFTER that lock so its
      // current vendor/link state, not the preliminary lookup, is authoritative.
      hasInvoiceSourceReference = await invoiceSourceExists(tx, before.id);
      if (!("expectedVersion" in data) || data.expectedVersion !== shipmentCostVersion(before)) {
        costError("This charge changed since you opened it. Load the latest charge and review your changes.", 409, "SHIPMENT_COST_VERSION_CONFLICT");
      }
    }

    const updates = command.operation === "delete" ? {} : await resolveCostPerformer(tx, costFields(data), before);
    if (before && costFieldChanged(before, updates, "taxTypeId")) costError("Change a saved tax treatment through its administrator-approved tax review.", 409, "SHIPMENT_TAX_APPROVAL_REQUIRED");
    if (before?.taxTypeId != null && updates.costType !== undefined && !["tax", "duty"].includes(updates.costType)) {
      costError("This charge has an approved tax type. It must remain a tax or duty charge.", 409, "SHIPMENT_TAX_APPROVAL_REQUIRED");
    }
    if (before?.taxTypeId != null && [updates.actualCents, updates.estimatedCents].some(amount => amount != null && amount < 0)) {
      costError("Record a supplier tax credit against its original charge; this editor cannot assume its refund allocation.", 422, "SHIPMENT_TAX_CREDIT_REVIEW");
    }
    if (updates.costType !== undefined && updates.costType === "tax"
      && updates.costType !== before?.costType && (updates.taxTypeId ?? before?.taxTypeId) == null) {
      costError("Add this tax charge with a configured tax type, then review its cost changes.", 422, "SHIPMENT_TAX_TYPE_MISSING");
    }
    if (command.operation === "create" && updates.taxTypeId != null) {
      const selected = await tx.execute(sqlTag`SELECT id FROM procurement.purchase_tax_types WHERE id=${updates.taxTypeId} FOR SHARE`);
      if (!selected.rows.length) costError("The selected tax type no longer exists. Reload the tax settings.", 422, "SHIPMENT_TAX_TYPE_MISSING");
    }
    const allocationFields = ["costType", "estimatedCents", "actualCents", "currency", "exchangeRate", "allocationMethod"] as const;
    const protectedFields = [...allocationFields, "vendorId", "invoiceDate"] as const;
    const affectsEconomics = command.operation !== "update" || allocationFields.some((field) => costFieldChanged(before!, updates, field));
    const protectedEdit = command.operation === "delete" || protectedFields.some((field) => before && costFieldChanged(before, updates, field));
    if (before && (before.vendorInvoiceId !== null || hasInvoiceSourceReference) && protectedEdit) {
      costError("This charge is referenced by an invoice. Edit the invoice through Accounts Payable; its source charge cannot be removed or financially amended here.", 409, "SHIPMENT_COST_AP_OWNED");
    }

    const identityFields = ["costType", "vendorId", "estimatedCents", "actualCents"] as const;
    const changesIdentity = command.operation === "create" ||
      (command.operation === "update" && identityFields.some(field => costFieldChanged(before!, updates, field)));
    const costs = affectsEconomics || changesIdentity ? await storage.getInboundFreightCosts(shipmentId, tx) : [];
    if (affectsEconomics) {
      // Existing foreign/unknown-basis rows remain readable and permit metadata
      // correction. Never combine them with USD or silently change their basis.
      for (const cost of costs) assertCostCurrencyBasis(cost);
      if (before) assertCostCurrencyBasis(before);
    }

    let after: InboundFreightCost | null = null;
    if (command.operation === "create") {
      const input = data as ShipmentCostCreateCommand;
      if (input.allocationVersion && (await previewNewCharge(tx, shipment, input)).version !== input.allocationVersion) {
        costError("The allocation changed. Review it again.", 409, "CHARGE_PREVIEW_STALE");
      }
      await assertUniqueShipmentBill(tx, shipmentId, costs, {
        costType: input.costType, vendorId: input.vendorId, reference: input.sourceReference,
        amountCents: input.actualCents ?? input.estimatedCents ?? null,
      });
      after = await storage.createInboundFreightCost({
        ...updates, inboundShipmentId: shipmentId,
        ...(input.sourceReference ? { sourceReference: input.sourceReference } : {}),
        allocationMethod: fixedChargeMethods[input.costType] ?? input.allocationMethod ?? chargeDefaults[input.costType] ?? null,
        costType: (data as ShipmentCostCreateCommand).costType,
        currency: "USD", exchangeRate: "1",
        costStatus: updates.actualCents == null ? "estimated" : "finalized",
      }, tx, now);
    } else if (command.operation === "update") {
      if (changesIdentity) {
        const effective = { ...before!, ...updates };
        await assertUniqueShipmentBill(tx, shipmentId, costs, {
          costType: effective.costType, vendorId: effective.vendorId, reference: effective.sourceReference ?? effective.invoiceNumber,
          amountCents: effective.actualCents ?? effective.estimatedCents ?? null,
        }, before!.id);
      }
      const patch = { ...updates };
      if (costFieldChanged(before!, updates, "actualCents") && !before!.vendorInvoiceId && !hasInvoiceSourceReference) {
        patch.costStatus = updates.actualCents === null ? "estimated" : "finalized";
      }
      after = await storage.updateInboundFreightCost(before!.id, patch, tx, now);
      if (!after) costError("Shipment charge not found", 404, "SHIPMENT_COST_NOT_FOUND");
    } else {
      if (!await storage.deleteInboundFreightCost(before!.id, tx)) costError("Shipment charge not found", 404, "SHIPMENT_COST_NOT_FOUND");
    }

    if (affectsEconomics) {
      await recomputeShipmentTotals(shipmentId, tx);
      await refreshAllocationsForShipmentInTransaction(tx, shipmentId, shipment, now, actorId);
      // The charge command owns this transaction. A retry replays its result,
      // never a separate post-commit inventory write. Missing measurements
      // leave the charge and a provisional hold, while posting failures roll back.
      const sync = await syncReceivedShipmentLandedCostsInTransaction(tx, shipmentId, actorId, now, { advanceToCosting: true });
      if (sync.hasClosedReceipts && !sync.synced) await holdShipmentValuation(tx, shipmentId, actorId, now);
    }
    const targetId = after?.id ?? before!.id;
    await insertAuditEventDrizzle(tx, {
      timestamp: now, level: "AUDIT", actor: actorId,
      action: `procurement.shipment_cost.${command.operation === "create" ? "created" : command.operation === "update" ? "amended" : "deleted"}`,
      target: `shipment_cost:${targetId}`,
      changes: { before, after },
      context: { shipmentId, reason: data.reason ?? null },
    });
    return after ? versionShipmentCost(after, hasInvoiceSourceReference) : { success: true as const };
  }

  // ─── Allocation engine ─────────────────────────────────────────

  async function runAllocationInTransaction(tx: any, shipmentId: number, lockedShipment?: InboundShipment, recordedAt?: Date, actorId?: string,
    retained?: ReadonlySet<number>): Promise<{
    allocations: Array<{
      lineId: number;
      sku: string | null;
      poUnitCostCents: number | null;
      freightCents: number;
      dutyCents: number;
      insuranceCents: number;
      otherCents: number;
      totalAllocatedCents: number;
      landedUnitCostCents: number | null;
    }>;
    totalAllocated: number;
    pendingCostIds: number[];
  }> {
    const at = recordedAt ?? finalizationTime();
    const shipment = lockedShipment ?? await lockShipment(tx, shipmentId);
    const lines = await storage.getInboundShipmentLines(shipmentId, tx);
    const costs = await storage.getInboundFreightCosts(shipmentId, tx);

    if (lines.length === 0) {
      throw new ShipmentTrackingError("No lines to allocate costs to");
    }

    // Per-line accumulators
    assertShippedQuantities(lines, shipmentId);
    const lineAllocations = new Map(lines.map(line => [line.id, {
      freightCents: BigInt(0), dutyCents: BigInt(0), insuranceCents: BigInt(0), otherCents: BigInt(0),
    }]));
    const allNewAllocations: InsertInboundFreightAllocation[] = [];
    const savedAllocations: InsertInboundFreightAllocation[] = [];
    for (const cost of costs) savedAllocations.push(...await storage.getInboundFreightCostAllocations(cost.id, tx));
    const reductions = costs.filter(cost => (cost.actualCents ?? cost.estimatedCents ?? 0) < 0);
    if (reductions.some(cost => !cost.vendorInvoiceId)) {
      throw new ShipmentTrackingError("A reduction requires a reviewed supplier bill.", 409, {
        code: "INVALID_LANDED_COST_AMOUNT", shipmentId,
      });
    }
    const signedInvoices = await readSignedShipmentInvoiceRows(tx, reductions.map(row => row.id));
    if (!signedShipmentChargesApproved(shipmentId, reductions, signedInvoices)) {
      costError("Review the signed invoice line and its allocation before revising shipment costs.", 409, "SIGNED_LANDED_CREDIT_REVIEW");
    }
    const pendingCostIds: number[] = [];

    for (const cost of costs) {
      const effectiveAmount = readIntegerCents(cost.actualCents ?? cost.estimatedCents ?? 0, "effective amount", true);
      if (retained?.has(cost.id)) {
        const saved = savedAllocations.filter(row => row.shipmentCostId === cost.id);
        validateRetainedShares(cost.id, effectiveAmount, lines.map(line => line.id), saved);
        allNewAllocations.push(...saved);
        continue;
      }
      if (effectiveAmount === 0) continue;

      const { method } = resolveAllocationMethod(cost, shipment);
      // Unlinked historical lines have no product denominator. Retain the
      // complete bill without inventing shares or blocking physical receipt.
      if (needsProductLink(lines, method)) {
        // A later generic allocation must never erase a historical billed
        // split that cannot be reconstructed from a PO product denominator.
        if (!retained && cost.vendorInvoiceId && savedAllocations.some(row => row.shipmentCostId === cost.id)) {
          throw new ShipmentTrackingError("Review the original bill and purchase source before replacing these saved shares.", 409,
            { code: "SHIPMENT_BILLED_SPLIT_PROTECTED", shipmentId, costId: cost.id });
        }
        pendingCostIds.push(cost.id);
        continue;
      }
      const basisSummary = await buildAllocationBasis(lines, method, tx);
      if (basisSummary.missingDimensionLineIds.length > 0 || basisSummary.usedFallback) {
        pendingCostIds.push(cost.id);
        continue;
      }
      const basisValues = basisSummary.values;
      const basisTotal = basisSummary.basisTotal;

      const distributed = allocateSignedShipmentCents(effectiveAmount, basisSummary);
      for (const allocation of distributed) {
        allNewAllocations.push({
          shipmentCostId: cost.id,
          inboundShipmentLineId: allocation.lineId,
          allocationBasisValue: storedBasisMirror(basisValues.find((value) => value.lineId === allocation.lineId)!.basis),
          allocationBasisTotal: storedBasisMirror(basisTotal),
          basisEvidence: buildShipmentAllocationEvidence(basisSummary, allocation.lineId),
          sharePercent: allocation.sharePercent,
          allocatedCents: allocation.allocatedCents,
        } as any);

      }
    }

    const categories = new Map(costs.map(row => [row.id, getCostCategory(row.costType)]));
    for (const row of allNewAllocations) {
      const acc = lineAllocations.get(row.inboundShipmentLineId);
      const category = categories.get(row.shipmentCostId);
      if (!acc || !category) shipmentReviewRequired("An allocation refers to a different shipment.");
      const key = `${category}Cents` as const;
      acc[key] += BigInt(readIntegerCents(row.allocatedCents, "charge share", true));
    }
    let total = BigInt(0);
    const exclusions = await readShipmentCostExclusions(tx, shipmentId, costs, allNewAllocations.map(row => ({ shipment_cost_id: row.shipmentCostId, inbound_shipment_line_id: row.inboundShipmentLineId, allocated_cents: row.allocatedCents })));
    const recoverableTaxes = exclusions.taxByLine;
    const resultLines: Awaited<ReturnType<typeof runAllocationInTransaction>>["allocations"] = [];
    const lineUpdates: Array<{ lineId: number; allocatedCostCents: number | null; landedUnitCostCents: number | null }> = [];

    for (const line of lines) {
      const amounts = lineAllocations.get(line.id)!;
      const acc = {
        freightCents: readIntegerCents(amounts.freightCents, "freight allocation", true),
        dutyCents: readIntegerCents(amounts.dutyCents, "duty allocation", true),
        insuranceCents: readIntegerCents(amounts.insuranceCents, "insurance allocation", true),
        otherCents: readIntegerCents(amounts.otherCents, "other allocation", true),
      };
      const gross = amounts.freightCents + amounts.dutyCents + amounts.insuranceCents + amounts.otherCents;
      // Linked stock snapshots require each component to be nonnegative.
      if (gross < BigInt(0) || line.purchaseOrderLineId != null && Object.values(amounts).some(cents => cents < BigInt(0))) {
        costError("A reduction exceeds this line's allocated costs.", 409, "SHIPMENT_REVISION_NEGATIVE");
      }
      const totalForLine = readIntegerCents(gross, "allocated cost");
      total += gross;

      const inventoryChargeCents = readIntegerCents(BigInt(totalForLine) - BigInt(recoverableTaxes.get(line.id) ?? 0) - BigInt(exclusions.otherByLine.get(line.id) ?? 0), "inventory-valued allocation");
      const productValue = await projectLineProductValue(line, inventoryChargeCents, tx);
      const poUnitCostCents = productValue?.amounts.poUnitCostCents ?? null;
      const landedUnitCostCents = pendingCostIds.length ? null : productValue?.amounts.landedUnitCostCents ?? null;
      lineUpdates.push({ lineId: line.id, allocatedCostCents: pendingCostIds.length ? null : totalForLine, landedUnitCostCents });

      resultLines.push({
        lineId: line.id,
        sku: line.sku,
        poUnitCostCents,
        ...acc,
        totalAllocatedCents: totalForLine,
        landedUnitCostCents,
      });
    }

    if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ShipmentTrackingError("Allocated landed cost exceeds safe integer range", 409, {
        code: "LANDED_COST_OVERFLOW", shipmentId,
      });
    }
    const totalAllocated = Number(total);
    const allocationChanged = !shipmentAllocationsEqual(savedAllocations, allNewAllocations);
    if (allocationChanged) {
      const replacing = allNewAllocations.filter(row => !retained?.has(row.shipmentCostId));
      if (retained?.size) await storage.deleteAllocationsForShipment(shipmentId, tx, retained);
      else await storage.deleteAllocationsForShipment(shipmentId, tx);
      await storage.bulkCreateInboundFreightCostAllocations(replacing, tx);
    }
    const changedLines = [];
    for (const update of lineUpdates) {
      const line = lines.find(line => line.id === update.lineId)!;
      if (line.allocatedCostCents === update.allocatedCostCents && line.landedUnitCostCents === update.landedUnitCostCents) continue;
      changedLines.push({ lineId: line.id, before: { allocatedCostCents: line.allocatedCostCents, landedUnitCostCents: line.landedUnitCostCents },
        after: { allocatedCostCents: update.allocatedCostCents, landedUnitCostCents: update.landedUnitCostCents } });
      await storage.updateInboundShipmentLine(update.lineId, {
        allocatedCostCents: update.allocatedCostCents,
        landedUnitCostCents: update.landedUnitCostCents,
      } as any, tx, at);
    }
    // Reviewed revisions must reconcile the persisted splits, line projections
    // and unchanged shipped quantities before AP can commit the new invoice.
    if (retained !== undefined) {
      const stored = await readSavedShipmentAllocation(tx, shipmentId);
      const savedById = new Map(stored.lines.map(line => [line.id, line]));
      const mismatched = lineUpdates.some(update => {
        const saved = savedById.get(update.lineId);
        return !saved || saved.qty !== lines.find(line => line.id === update.lineId)?.qtyShipped
          || saved.allocated !== update.allocatedCostCents || saved.landed !== update.landedUnitCostCents;
      });
      if (mismatched || savedById.size !== lineUpdates.length || !shipmentAllocationsEqual(stored.allocations, allNewAllocations)) {
        shipmentReviewRequired("The saved shipment splits differ from the reviewed allocation.", "SHIPMENT_REVISION_SPLIT");
      }
    }
    if (allocationChanged || changedLines.length) await insertAuditEventDrizzle(tx, {
      timestamp: at, level: "AUDIT", actor: actorId ?? "system:shipment-allocation", action: "procurement.shipment.allocation_refreshed",
      target: `shipment:${shipmentId}`, changes: { before: savedAllocations, after: allNewAllocations, lines: changedLines },
      context: { shipmentId, pendingCostIds, source: "saved_shipment_line_measurements" },
    });

    return { allocations: resultLines, totalAllocated, pendingCostIds };
  }

  async function runAllocation(shipmentId: number, actorId?: string) {
    return await runInTransaction(async (tx) => {
      const shipment = await lockShipment(tx, shipmentId);
      if (shipment.status === "closed") {
        throw new ShipmentTrackingError(
          "Closed shipment costs must be changed through landed-cost finalization so adjustments are recorded",
          409,
          { code: "CLOSED_SHIPMENT_ALLOCATION_REQUIRES_FINALIZATION", shipmentId },
        );
      }
      if (shipment.status === "cancelled") {
        throw new ShipmentTrackingError("Cannot allocate costs for a cancelled shipment");
      }
      return await runAllocationInTransaction(tx, shipmentId, shipment, finalizationTime(), actorId);
    });
  }

  async function getAllocationStatus(shipmentId: number, executor?: any) {
    const shipment = await getShipment(shipmentId, executor);
    const lines = await storage.getInboundShipmentLines(shipmentId, executor);
    const costs = await storage.getInboundFreightCosts(shipmentId, executor);
    return evaluateAllocationStatus(shipment, lines, costs, executor);
  }

  async function evaluateAllocationStatus(shipment: InboundShipment, lines: InboundShipmentLine[], costs: InboundFreightCost[],
    executor?: any, evidence?: ShipmentAllocationReadEvidence) {
    const shipmentId = shipment.id;
    const currentLineIds = new Set(lines.map((line) => line.id));
    const issues: Array<{
      severity: "blocker" | "warning";
      code: string;
      message: string;
      costId?: number;
      lineId?: number;
    }> = [];
    const costStatuses: any[] = [];

    let effectiveCostCents = BigInt(0);
    let allocatedCostCents = BigInt(0);
    let allocatableCostCount = 0;

    if (lines.length === 0) {
      issues.push({
        severity: "blocker",
        code: "no_lines",
        message: "Shipment has no lines to allocate costs to",
      });
    }

    for (const cost of costs) {
      const effectiveCents = cost.actualCents ?? cost.estimatedCents ?? 0;
      const { method, source } = resolveAllocationMethod(cost, shipment);
      const allocations = evidence ? evidence.allocationsByCostId.get(cost.id) ?? []
        : await storage.getInboundFreightCostAllocations(cost.id, executor);
      const recordedAllocatedCents = readIntegerCents(allocations.reduce((sum: bigint, allocation: InsertInboundFreightAllocation) =>
        sum + BigInt(readIntegerCents(allocation.allocatedCents ?? 0, "allocated", true)), BigInt(0)), "allocated total", true);
      const staleAllocationCount = allocations.filter((allocation: any) => !currentLineIds.has(allocation.inboundShipmentLineId)).length;
      let basisSummary: ShipmentAllocationBasis | null = null;
      let basisIssue: string | null = null;
      if (lines.length > 0 && effectiveCents !== 0) {
        try { basisSummary = await buildAllocationBasis(lines, method, executor, evidence); }
        catch (error) {
          if (!(error instanceof ShipmentTrackingError) || error.details?.code !== "INVALID_ALLOCATION_BASIS") throw error;
          basisIssue = error.message;
        }
      }
      const basisValues = basisSummary?.values ?? [];
      const expectedBasisByLine = new Map(
        basisValues.map((value: any) => [value.lineId, value.basis]),
      );
      const expectedCentsByLine = basisSummary && basisSummary.missingDimensionLineIds.length === 0 && Number.isSafeInteger(effectiveCents)
        ? new Map(allocateSignedShipmentCents(effectiveCents, basisSummary).map((value) => [value.lineId, value.allocatedCents]))
        : new Map<number, number>();
      const staleBasisCount = allocations.filter((allocation: any) => {
        if (!currentLineIds.has(allocation.inboundShipmentLineId)) return false;
        if (!basisSummary) return false;
        // A decimal mirror cannot prove a PO product source or an exact ratio.
        // Existing dimensional allocations retain their established comparison.
        if (method === "by_value" || allocation.basisEvidence != null) {
          return !shipmentAllocationEvidenceMatches(allocation.basisEvidence, basisSummary, allocation.inboundShipmentLineId)
            || allocation.allocatedCents !== expectedCentsByLine.get(allocation.inboundShipmentLineId);
        }
        const expectedBasis = expectedBasisByLine.get(allocation.inboundShipmentLineId);
        if (expectedBasis == null) return true;
        return !shipmentAllocationBasisMatches(allocation.allocationBasisValue, expectedBasis)
          || !shipmentAllocationBasisMatches(allocation.allocationBasisTotal, basisSummary.basisTotal);
      }).length;

      effectiveCostCents += BigInt(readIntegerCents(effectiveCents, "effective amount", true));
      if (effectiveCents !== 0) {
        allocatableCostCount += 1;
      }

      const missingIds = new Set(basisSummary?.missingDimensionLineIds ?? []);
      const missingDimLines = lines.filter(line => missingIds.has(line.id));
      // Historical fallback rows remain inspectable, but cannot stand in for a
      // valid current split in the PO, shipment or shared costing work list.
      const unavailablePhysicalBasis = DIMENSIONAL_METHODS.has(method) && (basisIssue !== null || missingDimLines.length > 0
        || allocations.some(allocation => isUnresolvedPhysicalAllocation(allocation.basisEvidence)));
      const allocatedCents = unavailablePhysicalBasis ? 0 : recordedAllocatedCents;
      allocatedCostCents += BigInt(allocatedCents);

      let status = "allocated";
      if (effectiveCents === 0) {
        status = "zero_amount";
      } else if (basisIssue !== null) {
        status = method === "by_value" ? "invalid_value_basis" : "invalid_allocation_basis";
        issues.push({ severity: "blocker", code: status, costId: cost.id,
          message: `${cost.costType}: ${basisIssue}. Review the source before allocating or closing.` });
      } else if (basisSummary?.usedFallback) {
        status = "invalid_value_basis";
        issues.push({ severity: "blocker", code: status, costId: cost.id,
          message: "The total product value is zero. Review the values or explicitly choose another allocation method." });
      } else if (missingDimLines.length > 0) {
        status = "missing_dimensions";
        issues.push({
          severity: "blocker",
          code: "missing_dimensions",
          costId: cost.id,
          message: `${cost.costType} is allocated by ${DIMENSION_LABELS[method] ?? method}, but ${missingDimLines.length} line(s) are missing it: ${missingDimLines.map((line) => line.sku || `line ${line.id}`).join(", ")}. Enter dimensions (or use Resolve Dimensions) before closing.`,
        });
      } else if (allocations.length === 0) {
        status = "needs_allocation";
        issues.push({
          severity: "blocker",
          code: "cost_not_allocated",
          costId: cost.id,
          message: `${cost.costType} cost has not been allocated`,
        });
      } else if (staleAllocationCount > 0) {
        status = "stale_allocation";
        issues.push({
          severity: "blocker",
          code: "stale_allocation_line",
          costId: cost.id,
          message: `${cost.costType} cost has allocations tied to missing shipment lines`,
        });
      } else if (staleBasisCount > 0) {
        status = "stale_allocation_basis";
        issues.push({
          severity: "blocker",
          code: "stale_allocation_basis",
          costId: cost.id,
          message: `${cost.costType} allocation basis no longer matches current ${method} values on ${staleBasisCount} line(s). Re-run allocation before closing.`,
        });
      } else if (allocatedCents !== effectiveCents) {
        status = "allocation_mismatch";
        issues.push({
          severity: "blocker",
          code: "allocation_total_mismatch",
          costId: cost.id,
          message: `${cost.costType} cost allocation total does not match the effective cost`,
        });
      }

      costStatuses.push({
        costId: cost.id,
        costType: cost.costType,
        description: cost.description,
        effectiveCents,
        allocatedCents,
        allocationCount: allocations.length,
        method,
        methodSource: source,
        rawBasisTotal: basisSummary?.rawBasisTotal ?? null,
        basisTotal: basisSummary?.basisTotal ?? null,
        usedFallback: basisSummary?.usedFallback ?? false,
        status,
      });
    }

    // Every finalized sourced line gets a product-value snapshot, even with
    // dimensional/line-count allocation or no charge. Surface the same source
    // failures before a command; orphan legacy lines still return null here.
    // A failed by-value basis already reports this review at the cost level.
    if (!costStatuses.some((cost) => cost.status === "invalid_value_basis")) {
      for (const line of lines) {
        try { await projectLineProductValue(line, 0, executor, evidence); }
        catch (error) {
          if (!(error instanceof ShipmentTrackingError)
            || !["INVALID_ALLOCATION_BASIS", "INVALID_SHIPMENT_PRODUCT_VALUE"].includes(error.details?.code)) throw error;
          issues.push({ severity: "blocker", code: "invalid_product_value", lineId: line.id,
            message: `${line.sku || `Shipment line ${line.id}`}: ${error.message}. Review the PO product source before allocating or closing.` });
        }
      }
    }

    const blockerCount = issues.filter((issue) => issue.severity === "blocker").length;
    const warningCount = issues.filter((issue) => issue.severity === "warning").length;
    const allocationStatus =
      lines.length === 0
        ? "blocked"
        : blockerCount > 0
          ? "needs_allocation"
          : allocatableCostCount === 0
            ? "no_costs"
            : warningCount > 0
              ? "allocated_with_warnings"
              : "allocated";

    return {
      shipmentId,
      status: allocationStatus,
      lineCount: lines.length,
      costCount: costs.length,
      allocatableCostCount,
      effectiveCostCents: readIntegerCents(effectiveCostCents, "effective total", true),
      allocatedCostCents: readIntegerCents(allocatedCostCents, "allocated total", true),
      unallocatedCents: readIntegerCents(effectiveCostCents - allocatedCostCents, "remaining allocation", true),
      issueCount: issues.length,
      blockerCount,
      warningCount,
      costs: costStatuses,
      issues,
    };
  }

  /** Both list membership and overview consume this current posting/reconciliation evidence. */
  async function readShipmentHealthIssues(shipment: InboundShipment, tx: any, evidence: ShipmentHealthReadEvidence,
    review: ShipmentHealthCostReview | null, provisionalCounts: ShipmentProvisionalLotCounts): Promise<LandedCostHealth["items"]> {
    const items: LandedCostHealth["items"] = [];
    if (shipment.status !== "costing" && shipment.status !== "closed") return items;
    const { lines } = evidence;
    const { provisionalLotCount, untracedProvisionalLotCount } = provisionalCounts;
    const allocation = await evaluateAllocationStatus(shipment, lines, evidence.costs, tx, evidence);
    const lineIds = new Set(lines.map(line => line.id));
    if (!review || review.shipmentId !== shipment.id || review.lines.length !== lines.length
      || lineIds.size !== lines.length
      || new Set(review.lines.map(line => line.lineId)).size !== lines.length
      || review.lines.some(line => !lineIds.has(line.lineId))) {
      throw new ShipmentTrackingError("Current shipment cost evidence is incomplete. Reload cost health.", 503,
        { code: "SHIPMENT_COST_HEALTH_EVIDENCE_INCOMPLETE", shipmentId: shipment.id });
    }
    const postedLineIds = new Set(review.lines.filter(isShipmentCostLinePosted).map(line => line.lineId));
    const unpostedLines = review.lines.filter(line => !postedLineIds.has(line.lineId));
    const needsSourceReview = unpostedLines.some(line => line.sourceIssue || line.exceptionReview
      || line.application?.status === "review_required" || (line.application?.issues.length ?? 0) > 0);
    const missingSnapshotLineIds: number[] = [];
    let finalizedLineCount = 0;

    for (const line of lines) {
      const snapshot = evidence.snapshotsByLineId.get(line.id);
      if (snapshot?.landedUnitCostCents != null) {
        finalizedLineCount += 1;
      } else if (!postedLineIds.has(line.id)) {
        missingSnapshotLineIds.push(line.id);
      }
    }

    if (allocation.blockerCount > 0) {

      items.push({
        id: `allocation_blocked-${shipment.id}`,
        type: "allocation_blocked",
        severity: "critical",
        shipmentId: shipment.id,
        shipmentNumber: shipment.shipmentNumber ?? null,
        shipmentStatus: shipment.status,
        detail: `${allocation.blockerCount} allocation blocker${allocation.blockerCount === 1 ? "" : "s"} need review before landed cost can be trusted`,
        action: "review_allocation",
        blockerCount: allocation.blockerCount,
      });
    } else if (allocation.warningCount > 0) {

      items.push({
        id: `allocation_warning-${shipment.id}`,
        type: "allocation_warning",
        severity: "warning",
        shipmentId: shipment.id,
        shipmentNumber: shipment.shipmentNumber ?? null,
        shipmentStatus: shipment.status,
        detail: `${allocation.warningCount} allocation warning${allocation.warningCount === 1 ? "" : "s"} present`,
        action: "review_allocation",
        warningCount: allocation.warningCount,
      });
    }

    if (lines.length > 0 && allocation.allocatableCostCount > 0 && missingSnapshotLineIds.length > 0) {

      items.push({
        id: `pending_finalization-${shipment.id}`,
        type: "pending_finalization",
        severity: shipment.status === "closed" ? "critical" : "warning",
        shipmentId: shipment.id,
        shipmentNumber: shipment.shipmentNumber ?? null,
        shipmentStatus: shipment.status,
        detail: `${missingSnapshotLineIds.length} shipment line${missingSnapshotLineIds.length === 1 ? "" : "s"} do not have finalized landed cost snapshots`,
        action: "finalize_landed_cost",
        missingSnapshotLineIds,
      });
    }

    const supplierReviewCount = review.supplierReviewLineCount;
    if (lines.length > 0 && (supplierReviewCount > 0 || (untracedProvisionalLotCount > 0 && unpostedLines.length === 0))) {
      // A flag alone cannot contradict verified current component postings.
      // Untraced flagged lots remain actionable; estimates and genuine source
      // issues are independently projected even when the legacy flag is 0.

      items.push({
        id: `provisional_other_costs-${shipment.id}`, type: "provisional_other_costs", severity: "warning",
        shipmentId: shipment.id, shipmentNumber: shipment.shipmentNumber ?? null, shipmentStatus: shipment.status,
        detail: `${unpostedLines.length === 0 ? "Landed costs are posted. " : ""}${supplierReviewCount > 0
          ? `${supplierReviewCount} PO lines need product / packaging cost review (${provisionalLotCount} provisional lots on this shipment). ${review.supplierInvoiceReviewRequired ? "Confirm the supplier invoice amounts in cost review." : "Open cost review for the affected receipts and lot history."}`
          : `${untracedProvisionalLotCount} lot${untracedProvisionalLotCount === 1 ? " retains" : "s retain"} a provisional flag without verified supplier-cost coverage. Open cost review to compare their current component evidence; this flag alone does not mean freight is unposted.`}`,
        action: "review_cost_evidence", provisionalLotCount: provisionalLotCount,
        tasks: review.supplierTasks,
      });
    }
    if (unpostedLines.length > 0 && (provisionalLotCount > 0
      || allocation.allocatableCostCount > 0 || needsSourceReview)) {
      const fullyFinalized = finalizedLineCount === lines.length && lines.length > 0;
      const closedProvisional = shipment.status === "closed" && provisionalLotCount > 0;
      const readyToPush = !needsSourceReview && fullyFinalized && !closedProvisional;
      const type = closedProvisional ? "stale_provisional_lots"
        : readyToPush ? "finalized_not_pushed" : "posting_review_required";
      items.push({
        id: `${type}-${shipment.id}`, type,
        severity: shipment.status === "closed" ? "critical" : "warning",
        shipmentId: shipment.id, shipmentNumber: shipment.shipmentNumber ?? null, shipmentStatus: shipment.status,
        detail: `${unpostedLines.length} shipment line${unpostedLines.length === 1 ? " does" : "s do"} not have current posted landed costs. ${needsSourceReview
          ? "Review the current source or reconciliation evidence before updating costs."
          : "Update shipment costs to apply the current source to inventory and sold costs."}`,
        action: needsSourceReview ? "review_cost_evidence" : fullyFinalized ? "push_costs_to_lots" : "finalize_landed_cost",
        provisionalLotCount: provisionalLotCount,
        tasks: review.shipmentTasks,
      });
    }
    return items;
  }

  async function readShipmentHealthPage(shipments: InboundShipment[], tx: any): Promise<Map<number, LandedCostHealth["items"]>> {
    const result = new Map<number, LandedCostHealth["items"]>(shipments.map(shipment => [shipment.id, []]));
    const eligible = shipments.filter(shipment => shipment.status === "costing" || shipment.status === "closed");
    for (let offset = 0; offset < eligible.length; offset += SHIPMENT_SCAN_PAGE_SIZE) {
      const page = eligible.slice(offset, offset + SHIPMENT_SCAN_PAGE_SIZE);
      let evidence: Map<number, ShipmentHealthReadEvidence>;
      let reviews: Map<number, ShipmentHealthCostReview>;
      let provisionalCounts: Map<number, ShipmentProvisionalLotCounts>;
      const supplierSnapshot = createPurchaseCostStatusSnapshotReader(tx);
      try {
        evidence = await readShipmentHealthEvidence(tx, page.map(shipment => shipment.id));
        reviews = await readShipmentCostReviewProjectionsInTransaction(tx, page.map(shipment => shipment.id), projectShipmentHealthCostReview, supplierSnapshot);
        provisionalCounts = await readShipmentProvisionalLotCounts(tx, page.map(shipment => ({ shipmentId: shipment.id,
          tracedLotIds: reviews.get(shipment.id)?.tracedLotIds ?? [],
        })));
      } catch (error) {
        if (!(error instanceof CostEvidenceError) || error.code !== "SHIPMENT_COST_HEALTH_EVIDENCE_INCOMPLETE") throw error;
        throw new ShipmentTrackingError(error.message, 503, { code: error.code });
      }
      for (const shipment of page) {
        const current = evidence.get(shipment.id);
        if (!current) throw new ShipmentTrackingError("Current shipment cost evidence is incomplete. Reload cost health.", 503,
          { code: "SHIPMENT_COST_HEALTH_EVIDENCE_INCOMPLETE", shipmentId: shipment.id });
        const counts = provisionalCounts.get(shipment.id);
        if (!counts) throw new ShipmentTrackingError("Current provisional-lot counts are incomplete. Reload cost health.", 503,
          { code: "SHIPMENT_COST_HEALTH_EVIDENCE_INCOMPLETE", shipmentId: shipment.id });
        result.set(shipment.id, await readShipmentHealthIssues(shipment, tx, current, reviews.get(shipment.id) ?? null, counts));
      }
    }
    return result;
  }

  async function getLandedCostHealth(options: { limit?: number } = {}): Promise<LandedCostHealth> {
    const limit = options.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 250) {
      throw new ShipmentTrackingError("Cost health limit must be an integer between 1 and 250.");
    }
    // Scan all eligible shipments in bounded pages in one snapshot. The limit is
    // a display limit, never a cap on the evidence behind health or work-list membership.
    return db.transaction(async (tx: any): Promise<LandedCostHealth> => {
      const items: LandedCostHealth["items"] = [];
      const counts = { allocationBlockers: 0, allocationWarnings: 0, pendingFinalization: 0,
        finalizedNotPushed: 0, staleProvisionalLots: 0, postingReviewRequired: 0, provisionalOtherCosts: 0 };
      const countKeys: Record<string, keyof typeof counts> = {
        allocation_blocked: "allocationBlockers", allocation_warning: "allocationWarnings",
        pending_finalization: "pendingFinalization", finalized_not_pushed: "finalizedNotPushed",
        stale_provisional_lots: "staleProvisionalLots", posting_review_required: "postingReviewRequired",
        provisional_other_costs: "provisionalOtherCosts",
      };
      let scannedShipments = 0, critical = 0, warning = 0;
      for (let offset = 0; ; offset += SHIPMENT_SCAN_PAGE_SIZE) {
        const page = await storage.getInboundShipments({ status: ["costing", "closed"], limit: SHIPMENT_SCAN_PAGE_SIZE, offset }, tx);
        const health = await readShipmentHealthPage(page, tx);
        for (const shipment of page) {
          scannedShipments++;
          for (const item of health.get(shipment.id)!) {
            if (item.severity === "critical") critical++; else warning++;
            const key = countKeys[item.type];
            if (key) counts[key]++;
            if (items.length < limit) items.push(item);
          }
        }
        if (page.length < SHIPMENT_SCAN_PAGE_SIZE) break;
      }
      return landedCostHealthSchema.parse({ status: critical > 0 ? "critical" : warning > 0 ? "warning" : "healthy",
        scannedShipments, critical, warning, counts, items });
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  async function getShipmentPage(rawQuery: unknown): Promise<ShipmentWorkListPage> {
    const query = shipmentWorkListQuerySchema.parse(rawQuery);
    return db.transaction(async (tx: any): Promise<ShipmentWorkListPage> => {
      const { costFilter, ...filters } = query;
      let shipments: InboundShipment[] = [];
      let total = 0;
      const costHealthItems: LandedCostHealth["items"] = [];
      if (costFilter === "all") {
        total = await storage.getInboundShipmentsCount(filters, tx);
        shipments = await storage.getInboundShipments(filters, tx);
        const health = await readShipmentHealthPage(shipments, tx);
        for (const shipment of shipments) costHealthItems.push(...health.get(shipment.id)!);
      } else {
        // Cost evidence is an application projection, not a SQL status flag. Stream
        // matching headers and retain only the requested page; no full-list materialization.
        for (let offset = 0; ; offset += SHIPMENT_SCAN_PAGE_SIZE) {
          const candidates = await storage.getInboundShipments({ ...filters, limit: SHIPMENT_SCAN_PAGE_SIZE, offset }, tx);
          const health = await readShipmentHealthPage(candidates, tx);
          for (const shipment of candidates) {
            const issues = health.get(shipment.id)!;
            if (!matchesShipmentCostFilter(issues, costFilter)) continue;
            if (total >= query.offset && shipments.length < query.limit) {
              shipments.push(shipment);
              costHealthItems.push(...issues);
            }
            total++;
          }
          if (candidates.length < SHIPMENT_SCAN_PAGE_SIZE) break;
        }
      }
      const purchaseOrders = await storage.getInboundShipmentPurchaseOrders(shipments.map(shipment => shipment.id), tx);
      const physicalLines = await readShipmentPhysicalLines(tx, shipments.map(shipment => shipment.id));
      const receivingEvidenceByShipment = typeof tx.execute === "function"
        ? await readShipmentReceivingEvidenceBatch(tx, shipments.map(shipment => ({ id: shipment.id, status: shipment.status })))
        : new Map();
      // JSON serialization is also the existing HTTP date boundary. Validate the
      // entire outgoing page before sending it, including exact integer money.
      const result = shipmentWorkListPageSchema.safeParse(JSON.parse(JSON.stringify({
        shipments: shipments.map(shipment => {
          const rcvEvidence = receivingEvidenceByShipment.get(shipment.id);
          return {
            ...readPhysicalShipmentProjection(shipment, physicalLines.get(shipment.id) ?? []),
            purchaseOrders: purchaseOrders.get(shipment.id) ?? [],
            ...(rcvEvidence ? { receivingSummary: deriveShipmentReceivingProjection(rcvEvidence).summary } : {}),
          };
        }),
        total, limit: query.limit, offset: query.offset, hasMore: query.offset + shipments.length < total, costHealthItems,
      })));
      if (!result.success) throw new ShipmentTrackingError("Current shipment list evidence is incomplete or invalid. Reload shipments.", 500,
        { code: "SHIPMENT_LIST_EVIDENCE_INVALID", issues: result.error.issues });
      return result.data;
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  function getCostCategory(costType: string): "freight" | "duty" | "insurance" | "other" {
    if (costType === "freight" || costType === "drayage" || costType === "port_handling" || costType === "dimensions_adjustment") return "freight";
    if (costType === "duty" || costType === "tax" || costType === "brokerage") return "duty";
    if (costType === "insurance") return "insurance";
    return "other";
  }

  function nullableNumber(value: unknown): number | null {
    if (value == null) return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function sameNullableNumber(left: unknown, right: unknown): boolean {
    return nullableNumber(left) === nullableNumber(right);
  }

  function frozenSnapshotAmounts(snapshot: any) {
    if (snapshot.productValueEvidence == null) return null;
    const parsed = shipmentAllocationEvidenceSchema.safeParse(snapshot.productValueEvidence);
    const allocatedCents = snapshotAllocatedCostCents(snapshot);
    if (!parsed.success || parsed.data.source.kind !== "po_product_total" || allocatedCents === null || !Number.isSafeInteger(allocatedCents)
      || [snapshot.freightAllocatedCents, snapshot.dutyAllocatedCents, snapshot.insuranceAllocatedCents, snapshot.otherAllocatedCents]
        .some((value) => !Number.isSafeInteger(value) || value < 0)
      || parsed.data.lineId !== snapshot.inboundShipmentLineId
      || parsed.data.source.poLineId !== snapshot.purchaseOrderLineId
      || parsed.data.source.qtyShipped !== snapshot.qty) {
      throw new ShipmentTrackingError("The saved shipment product value needs review before use", 409,
        { code: "LANDED_SNAPSHOT_VALUE_EVIDENCE_INVALID", snapshotId: snapshot.id });
    }
    try { return projectShipmentProductValue(parsed.data, allocatedCents); }
    catch (error) {
      throw new ShipmentTrackingError(error instanceof Error ? error.message : "Invalid saved product value", 409,
        { code: "LANDED_SNAPSHOT_VALUE_EVIDENCE_INVALID", snapshotId: snapshot.id });
    }
  }

  function landedSnapshotMatches(existing: any, next: InsertLandedCostSnapshot): boolean {
    return (
      sameNullableNumber(existing.inboundShipmentLineId, (next as any).inboundShipmentLineId) &&
      sameNullableNumber(existing.purchaseOrderLineId, (next as any).purchaseOrderLineId) &&
      sameNullableNumber(existing.productVariantId, (next as any).productVariantId) &&
      canonicalJson(existing.productValueEvidence ?? null) === canonicalJson(next.productValueEvidence ?? null) &&
      sameNullableNumber(existing.poUnitCostCents, (next as any).poUnitCostCents) &&
      sameNullableNumber(existing.freightAllocatedCents, (next as any).freightAllocatedCents) &&
      sameNullableNumber(existing.dutyAllocatedCents, (next as any).dutyAllocatedCents) &&
      sameNullableNumber(existing.insuranceAllocatedCents, (next as any).insuranceAllocatedCents) &&
      sameNullableNumber(existing.otherAllocatedCents, (next as any).otherAllocatedCents) &&
      sameNullableNumber(existing.recoverableTaxAllocatedCents ?? 0, (next as any).recoverableTaxAllocatedCents ?? 0) &&
      sameNullableNumber(existing.excludedSupplierAllocatedCents ?? 0, next.excludedSupplierAllocatedCents ?? 0) &&
      sameNullableNumber(existing.totalLandedCostCents, (next as any).totalLandedCostCents) &&
      sameNullableNumber(existing.landedUnitCostCents, (next as any).landedUnitCostCents) &&
      sameNullableNumber(existing.qty, (next as any).qty)
    );
  }

  function finalizationTime(): Date {
    const now = clock();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
      throw new ShipmentTrackingError("A valid finalization clock is required", 500, {
        code: "SHIPMENT_FINALIZATION_CLOCK_INVALID",
      });
    }
    return new Date(now.getTime());
  }

  async function finalizeAllocations(shipmentId: number, userId?: string) {
    return await runInTransaction(async (tx) => {
      const shipment = await lockShipment(tx, shipmentId);
      return finalizeAllocationsInTransaction(tx, shipment, userId, finalizationTime());
    });
  }

  /** The operator's single cost update: fresh allocation, audited snapshots and
   * downstream revaluation share the financial command's transaction and clock. */
  async function updateCostsInTransaction(tx: any, shipmentId: number, body: unknown, actorId: string, now: Date, options: CostApplicationOptions = {}): Promise<ShipmentCostUpdateApplicationResult> {
    shipmentCostWorkflowIdSchema.parse(shipmentId);
    const input = shipmentCostUpdateInputSchema.parse(body);
    if (!tx || typeof tx.execute !== "function" || typeof tx.insert !== "function") {
      throw new ShipmentTrackingError("A database transaction is required to update shipment costs.", 500,
        { code: "SHIPMENT_COST_UPDATE_TRANSACTION_REQUIRED" });
    }
    if (typeof actorId !== "string" || !actorId.trim() || !(now instanceof Date) || !Number.isFinite(now.getTime())) {
      throw new ShipmentTrackingError("Valid audit context is required to update shipment costs.", 500,
        { code: "SHIPMENT_COST_UPDATE_AUDIT_REQUIRED" });
    }
    // Measurement corrections use the same posting owner as an ordinary cost
    // update. It requires an existing historical destination approval and owns
    // balanced revisions/reversals; the correction cannot invent a destination.
    if (input.measurementCorrection) return applyShipmentMeasurementCorrection(tx, shipmentId, input.measurementCorrection, actorId, now,
      recordedAt => updateCostsInTransaction(tx, shipmentId, {}, actorId, recordedAt));
    // Durable commands enter outside runInTransaction. Match its graph-before-
    // shipment lock order so receiving, PO edits and revaluation cannot deadlock.
    await lockInventoryCostGraph(tx);
    let shipment = await lockShipment(tx, shipmentId);
    if (
      ["booked", "in_transit", "at_port", "customs_clearance", "delivered"].includes(shipment.status) &&
      await hasProtectedShipmentLineHistory(tx, shipmentId)
    ) {
      const prevStatus = shipment.status;
      const stepUpdates: Partial<InsertInboundShipment> = {
        status: "costing",
        deliveredDate: shipment.deliveredDate || now,
      };
      if (prevStatus === "customs_clearance") {
        stepUpdates.customsClearedDate = shipment.customsClearedDate || now;
      }
      const stepped = await storage.updateInboundShipment(shipmentId, stepUpdates, tx, now);
      if (!stepped) throw new ShipmentTrackingError("Shipment not found", 404);
      await recordStatusChange(
        shipmentId,
        prevStatus,
        "costing",
        userActorIdOrUndefined(actorId),
        "Entered costing during measurement and landed cost update",
        tx,
        now,
      );
      shipment = stepped;
    }
    const finalization = await finalizeAllocationsInTransaction(tx, shipment, actorId, now);
    const application = await applyShipmentCostRevisions(tx, shipmentId, new COGSService(tx), actorId, now, options);
    return { ...shipmentCostUpdateResultSchema.parse({ ...application, shipmentId,
      finalizedLines: finalization.finalized, adjustments: finalization.adjustments }),
      costApplications: application.costApplications };
  }

  /** A reviewed bill changes the cost basis. Refresh the charge allocations
   * only. Previously posted values require a separate final valuation review. */
  async function refreshChargeRevisionInTransaction(
    tx: Parameters<typeof lockInventoryCostGraph>[0], shipmentId: number, actorId: string, at: Date,
    context: { shipmentOnly: boolean; protectedHistory: boolean; retained: ReadonlySet<number> },
  ) {
    await lockInventoryCostGraph(tx);
    const shipment = await lockShipment(tx, shipmentId);
    if (shipment.status === "cancelled" || (!context.shipmentOnly && context.retained.size)) {
      shipmentReviewRequired("Resolve the shipment status and purchase ownership before revising the bill.");
    }
    await recomputeShipmentTotals(shipmentId, tx, at, true);
    const result = await runAllocationInTransaction(tx, shipmentId, shipment, at, actorId, context.retained);
    if (result.pendingCostIds.length) shipmentReviewRequired(
      "Complete the shipment measurements and product allocation basis before approving this revision.", "SHIPMENT_REVISION_BASIS");
    const issues: string[] = [];
    if (context.shipmentOnly) {
      issues.push("Shipment allocation only. No purchase lines are linked and no inventory was revalued.");
      if (context.retained.size) issues.push("Preserved the original splits for unchanged charges.");
    } else if (context.protectedHistory) {
      const pending = await holdShipmentValuation(tx, shipmentId, actorId, at);
      issues.push("Inventory and historical costs remain unchanged. Review final costs again.", ...shipmentValuationNotices(pending));
    }
    const state = context.shipmentOnly ? "shipment_only" : context.protectedHistory ? "review_required" : "pending_finalization";
    return { allocatedCents: result.totalAllocated, lineCount: result.allocations.length, issues, state };
  }

  /** A quantity amendment refreshes open shipment allocations without pretending
   * that an unfinalized shipment has posted inventory costs. */
  async function refreshQuantityAllocationInTransaction(tx: any, shipmentId: number, actorId: string, now: Date, options: CostApplicationOptions = {}) {
    await lockInventoryCostGraph(tx);
    const shipment = await lockShipment(tx, shipmentId);
    await recomputeShipmentTotals(shipmentId, tx, now);
    if (["costing", "closed"].includes(shipment.status)) return updateCostsInTransaction(tx, shipmentId, {}, actorId, now, options);
    if (shipment.status === "cancelled") throw new ShipmentTrackingError("Cancelled shipment quantities cannot be corrected.", 409);
    await runAllocationInTransaction(tx, shipmentId, shipment, now, actorId);
    return { costApplications: [] };
  }

  async function finalizeAllocationsInTransaction(
    tx: any, shipment: InboundShipment, userId: string | undefined, finalizedAt: Date,
  ) {
    const shipmentId = shipment.id;
    if (!["costing", "closed"].includes(shipment.status)) {
      throw new ShipmentTrackingError("Landed costs can only be finalized while shipment is in costing or closed status");
    }

    const lines = await storage.getInboundShipmentLines(shipmentId, tx);

    if (lines.length === 0) {
      throw new ShipmentTrackingError("No lines to finalize");
    }

    // Repair only derived caches from the saved packing evidence. The shipment
    // lock and outer transaction cover this, finalization and status history.
    // Receipt quantities, receive configurations and measurement inputs never
    // change here; a later failure rolls this materialization back as well.
    await materializePhysicalTotalsInTransaction(tx, shipment, lines, finalizedAt, userId);

    // A dimensional cost with an incomplete basis would otherwise equal-split when
    // all values are absent or assign $0 to individual dimensionless lines. Keep the
    // gate inside finalization so the standalone finalize action cannot bypass it.
    const allocationStatus = await getAllocationStatus(shipmentId, tx);
    const dimensionIssues = allocationStatus.issues.filter((issue) => issue.code === "missing_dimensions");
    if (dimensionIssues.length > 0) {
      throw new ShipmentTrackingError(
        `Cannot finalize landed costs — freight is allocated by dimensions but some lines are missing them. ${dimensionIssues.map((issue) => issue.message).join(" ")}`,
        400,
        {
          code: "MISSING_ALLOCATION_DIMENSIONS",
          issues: dimensionIssues,
        },
      );
    }

    // A draft may retain an unresolved bill. Never turn the missing share
    // into a zero-valued final snapshot, even via the standalone action.
    const allocation = await runAllocationInTransaction(tx, shipmentId, shipment, finalizedAt, userId);
    if (allocation.pendingCostIds.length) {
      throw new ShipmentTrackingError("Review the missing allocation basis before finalizing shipment costs.", 409, {
        code: "ALLOCATION_BASIS_MISSING", shipmentId, pendingCostIds: allocation.pendingCostIds,
      });
    }

    // Re-fetch lines after allocation
    const updatedLines = await storage.getInboundShipmentLines(shipmentId, tx);
    const exclusions = await readShipmentCostExclusions(tx, shipmentId, await storage.getInboundFreightCosts(shipmentId, tx));
    const recoverableTaxes = exclusions.taxByLine;

    // Fetch old snapshots before deleting
    const oldSnapshotsByLine = new Map<number, any>();
    for (const line of updatedLines) {
      const snaps = await storage.getLandedCostSnapshots(line.id, tx);
      if (snaps.length > 0) {
        oldSnapshotsByLine.set(line.id, snaps[0]);
      }
    }

    const snapshots: InsertLandedCostSnapshot[] = [];
    const adjustments: any[] = [];

    for (const line of updatedLines) {
      // Get per-category breakdown
      const allocations = await storage.getAllocationsForLine(line.id, tx);
      let freightCents = 0, dutyCents = 0, insuranceCents = 0, otherCents = 0;

      for (const alloc of allocations) {
        const cost = await storage.getInboundFreightCostById(alloc.shipmentCostId, tx);
        if (!cost) continue;
        const category = getCostCategory(cost.costType);
        const cents = alloc.allocatedCents || 0;
        if (category === "freight") freightCents += cents;
        else if (category === "duty") dutyCents += cents;
        else if (category === "insurance") insuranceCents += cents;
        else otherCents += cents;
      }

      const recoverableTaxAllocatedCents = recoverableTaxes.get(line.id) ?? 0;
      const excludedSupplierAllocatedCents = exclusions.otherByLine.get(line.id) ?? 0;
      const inventoryChargeCents = readIntegerCents(BigInt(freightCents) + BigInt(dutyCents) + BigInt(insuranceCents) + BigInt(otherCents)
        - BigInt(recoverableTaxAllocatedCents) - BigInt(excludedSupplierAllocatedCents), "inventory-valued finalized allocation");
      const productValue = await projectLineProductValue(line, inventoryChargeCents, tx);
      const poUnitCostCents = productValue?.amounts.poUnitCostCents ?? null;
      const totalLandedCostCents = productValue?.amounts.totalLandedCostCents ?? null;
      const landedUnitCostCents = productValue?.amounts.landedUnitCostCents ?? null;

      // Closed shipment audit retains the full total delta and distinguishes a
      // product projection correction from changes to actual landed charges.
      if (shipment.status === "closed" || shipment.closedAt != null) {
        const oldSnap = oldSnapshotsByLine.get(line.id);
        // Validate existing frozen authority even when compatibility amounts
        // match; replacing malformed evidence must not silently repair it.
        const priorProjection = oldSnap?.productValueEvidence != null ? frozenSnapshotAmounts(oldSnap) : null;
        if (priorProjection && priorProjection.totalLandedCostCents !== oldSnap.totalLandedCostCents) {
          throw new ShipmentTrackingError("Prior snapshot total does not reconcile to its frozen product evidence", 409,
            { code: "LANDED_COST_ADJUSTMENT_INVALID_VALUES", shipmentId, lineId: line.id });
        }
        const changedSnapshotAmounts = oldSnap && (oldSnap.totalLandedCostCents !== totalLandedCostCents
          || oldSnap.freightAllocatedCents !== freightCents || oldSnap.dutyAllocatedCents !== dutyCents
          || oldSnap.insuranceAllocatedCents !== insuranceCents || oldSnap.otherAllocatedCents !== otherCents);
        if (changedSnapshotAmounts) {
          let adjustment;
          try {
            adjustment = deriveShipmentCostAdjustment(oldSnap, { totalLandedCostCents,
              freightAllocatedCents: freightCents, dutyAllocatedCents: dutyCents,
              insuranceAllocatedCents: insuranceCents, otherAllocatedCents: otherCents }, priorProjection ? "exact" : "legacy");
          } catch (error) {
            throw new ShipmentTrackingError(error instanceof Error ? error.message : "Invalid prior shipment cost values", 409,
              { code: "LANDED_COST_ADJUSTMENT_INVALID_VALUES", shipmentId, lineId: line.id });
          }
          if (adjustment) {
            const adjustmentPoLineId = Number(line.purchaseOrderLineId);
            if (!Number.isSafeInteger(adjustmentPoLineId) || adjustmentPoLineId <= 0) {
              throw new ShipmentTrackingError(
                `Closed shipment line ${line.id} cannot record a landed-cost adjustment without a PO line`,
                409,
                { code: "LANDED_COST_ADJUSTMENT_MISSING_PO_LINE", shipmentId, lineId: line.id },
              );
            }
            adjustments.push({
              inboundShipmentLineId: line.id,
              purchaseOrderLineId: adjustmentPoLineId,
              ...adjustment,
              createdBy: userId || "system",
            });
          }
        }
      }

      snapshots.push({
        inboundShipmentLineId: line.id,
        purchaseOrderLineId: line.purchaseOrderLineId,
        productVariantId: line.productVariantId,
        poUnitCostCents,
        productValueEvidence: productValue?.evidence ?? null,
        freightAllocatedCents: freightCents,
        dutyAllocatedCents: dutyCents,
        insuranceAllocatedCents: insuranceCents,
        otherAllocatedCents: otherCents,
        recoverableTaxAllocatedCents,
        excludedSupplierAllocatedCents,
        totalLandedCostCents,
        landedUnitCostCents,
        qty: line.qtyShipped,
        finalizedAt,
      } as any);
    }

    const unchanged =
      snapshots.length === updatedLines.length &&
      snapshots.every((snapshot: any) => {
        const oldSnap = oldSnapshotsByLine.get(snapshot.inboundShipmentLineId);
        return oldSnap && landedSnapshotMatches(oldSnap, snapshot);
      });

    if (unchanged) {
      const evidence = await recordShipmentCostRevisions(tx, shipmentId, userId || "system:shipment-costs", finalizedAt, { allocationJustFinalized: true });
      return { finalized: snapshots.length, unchanged: true, adjustments: 0, costReviewIssues: evidence.issues };
    }

    await storage.deleteLandedCostSnapshotsForShipment(shipmentId, tx);
    for (const adjustment of adjustments) {
      await storage.createLandedCostAdjustment(adjustment, tx);
    }
    await storage.bulkCreateLandedCostSnapshots(snapshots, tx);
    const evidence = await recordShipmentCostRevisions(tx, shipmentId, userId || "system:shipment-costs", finalizedAt, { allocationJustFinalized: true });
    return { finalized: snapshots.length, unchanged: false, adjustments: adjustments.length, costReviewIssues: evidence.issues };
  }

  // ─── Receiving integration ─────────────────────────────────────

  /**
   * Apply the exact current shipment-line revision through recorded lot lineage.
   * Called when closing the shipment or manually triggered.
   */
  async function pushLandedCostsToLots(shipmentId: number, actorId = "system:shipment-costs") {
    return runInTransaction(async (tx) => {
      const shipment = await lockShipment(tx, shipmentId);
      if (shipment.status === "cancelled") throw new ShipmentTrackingError("Cannot push landed costs for a cancelled shipment");
      return applyShipmentCostRevisions(tx, shipmentId, new COGSService(tx), actorId, finalizationTime());
    });
  }

  async function hasClosedReceiptsInTx(tx: any, shipmentId: number): Promise<boolean> {
    const res = await tx.execute(sqlTag`
      SELECT EXISTS (
        SELECT 1
        FROM procurement.receiving_orders
        WHERE inbound_shipment_id = ${shipmentId}
          AND status = 'closed'
      ) AS "hasReceipts"
    `);
    return res.rows?.[0]?.hasReceipts === true;
  }

  async function readNonReceiptCostedPoLineIdsInTx(tx: any, lines: readonly InboundShipmentLine[]): Promise<number[]> {
    const poLineIds = [...new Set(
      lines
        .map((line) => line.purchaseOrderLineId)
        .filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0),
    )];
    if (poLineIds.length === 0) return [];
    const res = await tx.execute(sqlTag`
      SELECT id
      FROM procurement.purchase_order_lines
      WHERE id = ANY(${sqlTag.param(poLineIds)}::int[])
        AND COALESCE(receipt_costing_enabled, 0) = 0
    `);
    return (res.rows ?? []).map((row: { id: number }) => Number(row.id)).filter((id: number) => Number.isInteger(id) && id > 0);
  }

  /**
   * Stage 1 (Provisional Landed Cost Sync):
   * Whenever a shipment has at least one closed dock receipt:
   *  1. Auto-transitions pre-costing shipments (`booked`, `in_transit`, `at_port`,
   *     `customs_clearance`, `delivered`) into `costing` so they cannot remain orphaned.
   *  2. If freight/duty charges are allocated with zero blockers (`blockerCount === 0`
   *     and `allocatableCostCount > 0`), immediately finalizes snapshots and applies
   *     Provisional Landed Cost onto FIFO lots, child broken-pack lots, and order COGS.
   */
  function userActorIdOrUndefined(actorId?: string): string | undefined {
    if (!actorId || !actorId.trim() || actorId.startsWith("system:")) return undefined;
    return actorId;
  }

  async function syncReceivedShipmentLandedCostsInTransaction(
    tx: any,
    shipmentId: number,
    actorId?: string,
    recordedAt?: Date,
    options: { advanceToCosting?: boolean } = {},
  ) {
    const at = recordedAt ?? finalizationTime();
    const humanActorId = userActorIdOrUndefined(actorId);
    const auditActorId = actorId?.trim() || "system:shipment-costs";
    let shipment = await lockShipment(tx, shipmentId);
    if (shipment.status === "cancelled" || shipment.status === "draft") {
      return {
        synced: false,
        hasClosedReceipts: false,
        status: shipment.status,
        effectiveCostCents: 0,
        blockerCount: 0,
        lotsUpdated: 0,
        issues: [] as Array<{ severity: "blocker" | "warning"; code: string; message: string }>,
      };
    }

    const hasClosedReceipts = await hasClosedReceiptsInTx(tx, shipmentId);
    if (!hasClosedReceipts) {
      return {
        synced: false,
        hasClosedReceipts: false,
        status: shipment.status,
        effectiveCostCents: 0,
        blockerCount: 0,
        lotsUpdated: 0,
        issues: [] as Array<{ severity: "blocker" | "warning"; code: string; message: string }>,
      };
    }

    if (
      options.advanceToCosting &&
      ["booked", "in_transit", "at_port", "customs_clearance", "delivered"].includes(shipment.status)
    ) {
      const prevStatus = shipment.status;
      const updates: Partial<InsertInboundShipment> = {
        status: "costing",
        deliveredDate: shipment.deliveredDate || at,
      };
      if (prevStatus === "customs_clearance") {
        updates.customsClearedDate = shipment.customsClearedDate || at;
      }
      const updated = await storage.updateInboundShipment(shipmentId, updates, tx, at);
      if (updated) {
        shipment = updated;
        await recordStatusChange(
          shipmentId,
          prevStatus,
          "costing",
          humanActorId,
          "Moved to Costing for provisional landed cost application",
          tx,
          at,
        );
      }
    }

    const allocationStatus = await getAllocationStatus(shipmentId, tx);
    // A first receipt can precede the first allocation. The same allocator
    // below creates it from validated inputs. Never waive a missing basis,
    // stale allocation, ineligible line or unreconciled total.
    const readyForInitialAllocation = allocationStatus.issues.every(issue =>
      issue.severity !== "blocker" || issue.code === "cost_not_allocated");
    if (
      ["costing", "closed"].includes(shipment.status) &&
      readyForInitialAllocation &&
      allocationStatus.costCount > 0
    ) {
      await finalizeAllocationsInTransaction(tx, shipment, auditActorId, at);
      const application = await applyShipmentCostRevisions(
        tx,
        shipmentId,
        new COGSService(tx),
        auditActorId,
        at,
      );
      return {
        synced: true,
        hasClosedReceipts: true,
        status: shipment.status,
        effectiveCostCents: allocationStatus.effectiveCostCents,
        blockerCount: 0,
        lotsUpdated: application.total,
        applicationStatus: application.status,
        issues: [] as Array<{ severity: "blocker" | "warning"; code: string; message: string }>,
      };
    }

    return {
      synced: false,
      hasClosedReceipts: true,
      status: shipment.status,
      effectiveCostCents: allocationStatus.effectiveCostCents,
      blockerCount: allocationStatus.blockerCount,
      lotsUpdated: 0,
      issues: allocationStatus.issues,
    };
  }

  async function syncReceivedShipmentLandedCosts(
    shipmentId: number,
    actorId?: string,
    options: { advanceToCosting?: boolean } = {},
  ) {
    return runInTransaction((tx) =>
      syncReceivedShipmentLandedCostsInTransaction(tx, shipmentId, actorId, finalizationTime(), options),
    );
  }

  // PO amendments and allocation changes hold the graph lock first. AP also
  // takes the charge lock. Re-read direct and reverse links after locking.
  async function planAllocationChange(tx: Parameters<typeof lockInventoryCostGraph>[0], shipment: InboundShipment,
    method: string, clearDimensional: boolean) {
    await tx.execute(sqlTag`SELECT id FROM procurement.inbound_freight_costs
      WHERE inbound_shipment_id = ${shipment.id} ORDER BY id FOR UPDATE`);
    const costs = await versionCosts(await storage.getInboundFreightCosts(shipment.id, tx), tx);
    const proposedShipment = { ...shipment, allocationMethodDefault: method };
    const clear: number[] = [];
    const proposed = costs.map(cost => {
      const reset = clearDimensional && !DIMENSIONAL_METHODS.has(method)
        && cost.allocationMethod != null && DIMENSIONAL_METHODS.has(cost.allocationMethod);
      const next = reset ? { ...cost, allocationMethod: null } : cost;
      const changesBasis = resolveAllocationMethod(cost, shipment).method !== resolveAllocationMethod(next, proposedShipment).method;
      if ((reset || changesBasis) && (cost.vendorInvoiceId != null || cost.hasInvoiceSourceReference)) {
        costError("An invoice protects charge #" + cost.id + ". Review it in Accounts Payable before changing the allocation.", 409, "SHIPMENT_COST_AP_OWNED");
      }
      if (reset) clear.push(cost.id);
      return next;
    });
    return { costs, proposed, proposedShipment, clear };
  }

  async function allocationChangePreview(tx: Parameters<typeof lockInventoryCostGraph>[0],
    plan: Awaited<ReturnType<typeof planAllocationChange>>) {
    const { proposed, proposedShipment, costs } = plan;
    const lines = await storage.getInboundShipmentLines(proposedShipment.id, tx);
    const totals = new Map(lines.map(line => [line.id, BigInt(0)]));
    const bases: ShipmentAllocationBasis[] = [];
    let pending = !lines.length;
    for (const cost of proposed) {
      assertCostCurrencyBasis(cost);
      const amount = readIntegerCents(cost.actualCents ?? cost.estimatedCents ?? 0, "charge amount", true);
      if (amount < 0) costError("Review the freight credit first.", 409, "SIGNED_LANDED_CREDIT_REVIEW");
      if (!amount) continue;
      const method = resolveAllocationMethod(cost, proposedShipment).method;
      if (needsProductLink(lines, method)) { pending = true; continue; }
      const basis = await buildAllocationBasis(lines, method, tx);
      bases.push(basis);
      if (basis.missingDimensionLineIds.length || basis.usedFallback || !lines.length) { pending = true; continue; }
      for (const share of allocateShipmentCents(amount, basis)) {
        totals.set(share.lineId, totals.get(share.lineId)! + BigInt(share.allocatedCents));
      }
    }
    return chargePreviewSchema.parse({
      version: costFingerprint({ shipmentId: proposedShipment.id, method: proposedShipment.allocationMethodDefault,
        charges: costs.map(cost => cost.version), bases, lines: lines.map(line => [line.id, line.qtyShipped, line.purchaseOrderLineId]) }),
      pending, lines: lines.map(line => ({ lineId: line.id, sku: line.sku ?? null, cents: Number(totals.get(line.id)) })),
    });
  }

  async function previewAllocationMethod(shipmentId: number, method: string) {
    return runInTransaction(async tx => {
      const shipment = await lockShipment(tx, shipmentId);
      return allocationChangePreview(tx, await planAllocationChange(tx, shipment, method, true));
    });
  }

  async function switchAllocationMethod(
    shipmentId: number,
    method: "by_value" | "by_quantity" | "by_line_count" | "by_weight" | "by_volume" | "by_chargeable_weight",
    actorId?: string,
    expectedVersion?: string,
    ownerTransaction?: AllocationWriteTransaction,
  ) {
    const allowedMethods = new Set([
      "by_value",
      "by_quantity",
      "by_line_count",
      "by_weight",
      "by_volume",
      "by_chargeable_weight",
    ]);
    if (!allowedMethods.has(method)) {
      throw new ShipmentTrackingError("Unsupported allocation method", 400, { code: "INVALID_ALLOCATION_METHOD" });
    }

    const apply = async (tx: AllocationWriteTransaction) => {
      const now = finalizationTime();
      const shipment = await lockShipment(tx, shipmentId);
      if (shipment.status === "closed" || shipment.status === "cancelled") {
        throw new ShipmentTrackingError(
          "Reopen costing before changing the shipment allocation method.",
          409,
          { code: "SHIPMENT_COST_TERMINAL" },
        );
      }

      const plan = await planAllocationChange(tx, shipment, method, true);
      const preview = await allocationChangePreview(tx, plan);
      if (expectedVersion !== undefined && preview.version !== expectedVersion) {
        costError("The calculation changed. Review the allocation again.", 409, "CHARGE_PREVIEW_STALE");
      }
      if (preview.pending) costError("Supply the missing inputs or choose another method.", 409, "ALLOCATION_BASIS_MISSING");
      const previousDefault = shipment.allocationMethodDefault ?? null;
      const updatedShipment = await storage.updateInboundShipment(
        shipmentId,
        { allocationMethodDefault: method },
        tx,
        now,
      );
      if (!updatedShipment) throw new ShipmentTrackingError("Shipment not found", 404);

      const clearedChargeIds = plan.clear;
      for (const id of clearedChargeIds) {
        if (!await storage.updateInboundFreightCost(id, { allocationMethod: null }, tx, now)) {
          costError("The selected charge changed. Review it again.", 409, "CHARGE_PREVIEW_STALE");
        }
      }

      await insertAuditEventDrizzle(tx, {
        timestamp: now,
        level: "AUDIT",
        actor: actorId ?? "system:shipment-allocation",
        action: "procurement.shipment.allocation_method_switched",
        target: `shipment:${shipmentId}`,
        changes: {
          before: { allocationMethodDefault: previousDefault, overrides: plan.costs.filter(c => plan.clear.includes(c.id)).map(c => ({ id: c.id, method: c.allocationMethod })) },
          after: { allocationMethodDefault: method, clearedDimensionalChargeIds: clearedChargeIds },
        },
        context: { shipmentId, method },
      });

      const allocation = await runAllocationInTransaction(tx, shipmentId, updatedShipment, now, actorId);
      const costSync = await syncReceivedShipmentLandedCostsInTransaction(tx, shipmentId, actorId, now, {
        advanceToCosting: true,
      });
      return {
        shipment: updatedShipment,
        allocationMethod: method,
        clearedChargeIds,
        allocation,
        costSync,
      };
    };
    return ownerTransaction ? apply(ownerTransaction) : runInTransaction(apply);
  }

  /**
   * Stage 2 (1-Click Complete Costing & Close Shipment):
   * Advances delivered / received shipments into `costing` if needed, finalizes
   * `landed_cost_snapshots`, pushes landed costs across all root lots, child
   * broken-pack lots, `oms.order_item_costs`, and `catalog.product_variants`,
   * and closes the physical shipment. Only a separate valuation approval
   * can clear provisional flags, even if every charge is actual.
   */
  async function completeCostingAndClose(shipmentId: number, actorId: string, notes?: string) {
    if (!actorId || !actorId.trim()) {
      throw new ShipmentTrackingError("Sign in before completing shipment costing.", 401, {
        code: "SHIPMENT_CLOSE_ACTOR_REQUIRED",
      });
    }
    return runInTransaction(async (tx) => {
      const closedAt = finalizationTime();
      const humanActorId = userActorIdOrUndefined(actorId);
      let shipment = await lockShipment(tx, shipmentId);
      if (shipment.status === "cancelled" || shipment.status === "draft") {
        throw new ShipmentTrackingError(
          `Cannot complete costing for a shipment in '${shipment.status}' status.`,
          409,
          { code: "SHIPMENT_CLOSE_STATUS_INVALID" },
        );
      }

      const hasClosedReceipts = await hasClosedReceiptsInTx(tx, shipmentId);
      if (
        ["booked", "in_transit", "at_port", "customs_clearance"].includes(shipment.status) &&
        !hasClosedReceipts
      ) {
        throw new ShipmentTrackingError(
          "Receive the shipment at the dock or mark it Delivered before completing costing and closing.",
          409,
          { code: "SHIPMENT_NOT_YET_RECEIVED" },
        );
      }

      if (["booked", "in_transit", "at_port", "customs_clearance", "delivered"].includes(shipment.status)) {
        const prevStatus = shipment.status;
        const stepUpdates: Partial<InsertInboundShipment> = {
          status: "costing",
          deliveredDate: shipment.deliveredDate || closedAt,
        };
        if (prevStatus === "customs_clearance") {
          stepUpdates.customsClearedDate = shipment.customsClearedDate || closedAt;
        }
        const stepped = await storage.updateInboundShipment(shipmentId, stepUpdates, tx, closedAt);
        if (!stepped) throw new ShipmentTrackingError("Shipment not found", 404);
        await recordStatusChange(
          shipmentId,
          prevStatus,
          "costing",
          humanActorId,
          "Entered costing during close-out",
          tx,
          closedAt,
        );
        shipment = stepped;
      }

      const finalization = await finalizeAllocationsInTransaction(tx, shipment, actorId, closedAt);

      let closedShipment = shipment;
      if (shipment.status !== "closed") {
        const updated = await storage.updateInboundShipment(
          shipmentId,
          { status: "closed", closedBy: humanActorId ?? null, closedAt },
          tx,
          closedAt,
        );
        if (!updated) throw new ShipmentTrackingError("Shipment not found", 404);
        await recordStatusChange(
          shipmentId,
          shipment.status,
          "closed",
          humanActorId,
          notes || "Shipment closed and allocation saved. Valuation approval is separate.",
          tx,
          closedAt,
        );
        closedShipment = updated;
      }

      const cogsTx = new COGSService(tx);
      const costApplication = await applyShipmentCostRevisions(tx, shipmentId, cogsTx, actorId, closedAt);
      let finalizedLotFlagsCleared = 0;
      if (costApplication.status === "applied") {
        const lines = await storage.getInboundShipmentLines(shipmentId, tx);
        const nonReceiptPoLineIds = await readNonReceiptCostedPoLineIdsInTx(tx, lines);
        finalizedLotFlagsCleared = await cogsTx.markClosedShipmentLotsFinalizedInTx(
          tx,
          shipmentId,
          nonReceiptPoLineIds,
        );
      }

      return {
        ...closedShipment,
        costReviewIssues: finalization.costReviewIssues,
        costApplication,
        finalizedLotFlagsCleared,
      };
    });
  }

  /**
   * Transaction-bound backfill helper for stranded shipments (open received shipments
   * `#95`, `#96`, `#98`, `#99` as well as historical pre-`lot_cost_origins` closed
   * shipments `#77`, `#78`, `#79`, `#90`). Keeps all procurement & inventory writes inside
   * their canonical module owners.
   */
  async function backfillStrandedShipmentLandedCostsInTransaction(
    tx: any,
    shipmentId: number,
    options: {
      actorId: string;
      switchBlockedDimensionalTo?: "by_value" | "by_quantity" | "by_line_count";
      recordedAt?: Date;
    },
  ) {
    await lockInventoryCostGraph(tx);
    const now = options.recordedAt ?? finalizationTime();
    let shipment = await lockShipment(tx, shipmentId);

    if (shipment.status === "closed") {
      const lines = await storage.getInboundShipmentLines(shipmentId, tx);
      const lineShares: Array<{
        purchaseOrderId: number;
        purchaseOrderLineId: number;
        netAllocatedCents: number;
        qtyShipped: number;
      }> = [];
      for (const line of lines) {
        if (!line.purchaseOrderId || !line.purchaseOrderLineId) continue;
        const snaps = await storage.getLandedCostSnapshots(line.id, tx);
        const snap = snaps[0];
        if (!snap) continue;
        const netAllocatedCents = snapshotAllocatedCostCents(snap);
        const qtyShipped = Number(snap.qty ?? line.qtyShipped ?? 0);
        if (netAllocatedCents === null || qtyShipped <= 0) continue;
        lineShares.push({
          purchaseOrderId: Number(line.purchaseOrderId),
          purchaseOrderLineId: Number(line.purchaseOrderLineId),
          netAllocatedCents,
          qtyShipped,
        });
      }

      const cogsTx = new COGSService(tx);
      const graphApplication = await applyShipmentCostRevisions(tx, shipmentId, cogsTx, options.actorId, now);
      const legacyResult = await cogsTx.revalueLegacyShipmentLotsFromSnapshotsInTx(tx, {
        shipmentId,
        lineShares,
        actorId: options.actorId,
        recordedAt: now,
        clearProvisional: false,
        reason: `closed_shipment_landed_backfill:${shipment.shipmentNumber ?? shipmentId}`,
      });
      const nonReceiptPoLineIds = await readNonReceiptCostedPoLineIdsInTx(tx, lines);
      await cogsTx.markClosedShipmentLotsFinalizedInTx(tx, shipmentId, nonReceiptPoLineIds);

      return {
        kind: "closed_legacy_backfill" as const,
        shipmentId,
        shipmentNumber: shipment.shipmentNumber,
        status: shipment.status,
        graphLotsUpdated: graphApplication.total,
        rootLotsUpdated: legacyResult.rootLotsUpdated,
        childLotsUpdated: legacyResult.childLotsUpdated,
        cogsRowsUpdated: legacyResult.cogsRowsUpdated,
        totalCogsDeltaCents: legacyResult.totalCogsDeltaCents,
        lotChanges: legacyResult.lotChanges,
      };
    }

    let switchedAllocationMethod: string | null = null;
    const preAlloc = await getAllocationStatus(shipmentId, tx);
    const hasMissingDims = preAlloc.issues.some((i) => i.code === "missing_dimensions");
    const needsAllocationRefresh = preAlloc.issues.some((i) =>
      ["stale_allocation_basis", "cost_not_allocated", "stale_allocation_line", "allocation_total_mismatch"].includes(i.code),
    );
    if (hasMissingDims && options.switchBlockedDimensionalTo) {
      const targetMethod = options.switchBlockedDimensionalTo;
      const plan = await planAllocationChange(tx, shipment, targetMethod, true);
      const updated = await storage.updateInboundShipment(
        shipmentId,
        { allocationMethodDefault: targetMethod },
        tx,
        now,
      );
      if (!updated) costError("Shipment not found", 404, "SHIPMENT_NOT_FOUND");
      shipment = updated;
      for (const id of plan.clear) {
        if (!await storage.updateInboundFreightCost(id, { allocationMethod: null }, tx, now)) {
          costError("The selected charge changed. Review it again.", 409, "CHARGE_PREVIEW_STALE");
        }
      }
      await insertAuditEventDrizzle(tx, {
        timestamp: now,
        level: "AUDIT",
        actor: options.actorId,
        action: "procurement.shipment.allocation_method_switched",
        target: `shipment:${shipmentId}`,
        changes: { after: { allocationMethodDefault: targetMethod } },
        context: { shipmentId, source: "stranded_shipment_backfill" },
      });
      await runAllocationInTransaction(tx, shipmentId, shipment, now, options.actorId);
      switchedAllocationMethod = targetMethod;
    } else if (needsAllocationRefresh && !hasMissingDims) {
      await runAllocationInTransaction(tx, shipmentId, shipment, now, options.actorId);
    }

    const syncResult = await syncReceivedShipmentLandedCostsInTransaction(
      tx,
      shipmentId,
      options.actorId,
      now,
      { advanceToCosting: true },
    );
    return {
      kind: "open_provisional_sync" as const,
      shipmentId,
      shipmentNumber: shipment.shipmentNumber,
      status: syncResult.status,
      switchedAllocationMethod,
      synced: syncResult.synced,
      effectiveCostCents: syncResult.effectiveCostCents,
      lotsUpdated: syncResult.lotsUpdated,
      blockerCount: syncResult.blockerCount,
      issues: syncResult.issues,
    };
  }

  /**
   * Get the landed unit cost for a PO line (used by receiving.close).
   * Returns null if no finalized landed cost exists.
   */
  async function getLandedCostForPoLine(purchaseOrderLineId: number): Promise<number | null> {
    const snapshot = await storage.getLandedCostSnapshotByPoLine(purchaseOrderLineId);
    if (snapshot?.productValueEvidence != null) return frozenSnapshotAmounts(snapshot)!.landedUnitCostCents;
    return snapshot?.landedUnitCostCents ?? null;
  }

  /**
   * Get the landed unit cost in mills for a PO line (used by receiving.close).
   * Uses frozen exact product evidence when present. Legacy snapshots retain
   * their existing allocation-bucket and PO-unit compatibility reconstruction.
   */
  async function getLandedCostMillsForPoLine(purchaseOrderLineId: number): Promise<number | null> {
    const snapshot = await storage.getLandedCostSnapshotByPoLine(purchaseOrderLineId);
    if (!snapshot) return null;
    // New snapshots retain their product source. A later PO edit must not
    // silently change this already-finalized compatibility projection.
    if (snapshot.productValueEvidence != null) return frozenSnapshotAmounts(snapshot)!.landedUnitCostMills;

    const fallbackMills = snapshotLandedUnitCostMills(snapshot);
    const poLine = await storage.getPurchaseOrderLineById(purchaseOrderLineId);
    const poUnitCostMills = poUnitCostMillsFromLine(poLine) ?? snapshotPoUnitCostMills(snapshot);
    const allocatedCostCents = snapshotAllocatedCostCents(snapshot);
    if (poUnitCostMills === null || allocatedCostCents === null) return fallbackMills;

    const allocatedCostMills =
      allocatedCostCents === 0
        ? 0
        : allocatedCentsPerUnitMills(allocatedCostCents, snapshot.qty);
    if (allocatedCostMills === null) return fallbackMills;

    return poUnitCostMills + allocatedCostMills;
  }

  /**
   * Create a receiving order from a shipment (convenience).
   * Sets up the receiving order linked to the shipment.
   */
  async function getShipmentForReceiving(shipmentId: number) {
    const shipment = await getShipment(shipmentId);
    const lines = await storage.getInboundShipmentLines(shipmentId);

    // Build lookup: has landed cost been finalized?
    const hasSnapshots = new Map<number, boolean>();
    for (const line of lines) {
      const snaps = await storage.getLandedCostSnapshots(line.id);
      hasSnapshots.set(line.id, snaps.length > 0);
    }

    return {
      shipment,
      lines,
      costFinalized: Array.from(hasSnapshots.values()).every(v => v),
      lineCount: lines.length,
      totalQty: lines.reduce((s, l) => s + l.qtyShipped, 0),
    };
  }

  async function checkReceivingSetup(tx: any, shipmentId: number, required: boolean, options: { previous?: ShipmentReceivingSetup; lockEvidence?: boolean } = {}) {
    const { previous } = options;
    if (previous && previous.shipmentId !== shipmentId) throw new Error("Receiving setup review belongs to another shipment");
    const setup = await readShipmentReceivingSetup(tx, storage, shipmentId, options.lockEvidence !== false);
    // Existing booked shipments may need several approved repair batches. An
    // edit may retain inherited issues, but cannot introduce an unready item.
    // Booking/departure supply no previous snapshot and always require all ready.
    const priorIssueIds = new Set(previous?.lines.filter(line => line.issue !== null).map(line => line.lineId));
    const requiresRepair = !setup.lines.length || !previous || setup.lines.some(line => line.issue !== null && !priorIssueIds.has(line.lineId));
    if (required && !setup.ready && requiresRepair) throw new ShipmentTrackingError(
      setup.lines.length ? `${setup.issueCount} shipment item(s) need receiving setup. Edit the shipment, choose or add their configurations, then retry booking or shipping.`
        : "Add shipment items and their receiving configurations before booking or shipping.",
      409, { code: "SHIPMENT_RECEIVING_SETUP_REQUIRED", receivingSetup: setup });
    return setup;
  }

  async function getReceivingSetup(shipmentId: number) {
    return db.transaction(async (tx: any) => {
      if (!await storage.getInboundShipmentById(shipmentId, tx)) throw new ShipmentTrackingError("Shipment not found", 404);
      return readShipmentReceivingSetup(tx, storage, shipmentId);
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  // ─── Public API ────────────────────────────────────────────────

  const lineMutationOwner = createShipmentLineMutationOwner({
    storage, lockShipment, resolveDimensions: resolveDimensionsForVariant,
    assertNewOrderBills: async (tx, shipmentId, purchaseOrderIds) => {
      const charges = await storage.getInboundFreightCosts(shipmentId, tx);
      await assertNoDirectBillConflict(tx, purchaseOrderIds, charges.map(shipmentBillIdentity));
    },
    checkReceivingSetup,
    materializePhysicalTotals: materializePhysicalTotalsInTransaction,
    recomputeTotals: recomputeShipmentTotals,
    refreshAllocations: async (tx, shipmentId, shipment, recordedAt, actorId) => {
      for (const cost of await storage.getInboundFreightCosts(shipmentId, tx)) assertCostCurrencyBasis(cost);
      return refreshAllocationsForShipmentInTransaction(tx, shipmentId, shipment, recordedAt, actorId);
    },
  });

  return {
    // CRUD
    createShipment,
    executeCreateShipmentInTransaction,
    getShipment,
    getShipments,
    getShipmentPage,
    getShipmentPurchaseOrders,
    getShipmentOperationalState,
    getReceivingSetup,
    getShipmentsCount: (filters?: any) => storage.getInboundShipmentsCount(filters),
    getShipmentByNumber: (num: string) => storage.getInboundShipmentByNumber(num),
    updateShipment,
    deleteShipment,

    // Status transitions
    book,
    markInTransit,
    markAtPort,
    markCustomsClearance,
    markDelivered,
    startCosting,
    reopenCosting,
    close,
    cancel,

    // Lines
    executeLineCommandInTransaction: lineMutationOwner.executeLineCommandInTransaction,
    executeLineBatchInTransaction: lineMutationOwner.executeLineBatchInTransaction,
    getLines: (shipmentId: number) => storage.getInboundShipmentLines(shipmentId),
    getEnrichedLines: getEnrichedLines,
    getLinesByPo: (poId: number) => storage.getInboundShipmentLinesByPo(poId),
    getShippedQtyByPoLines: (poLineIds: number[]) => storage.getShippedQtyByPoLines(poLineIds),

    // Costs
    executeCostCommandInTransaction,
    versionCosts,
    getCost: (costId: number) => storage.getInboundFreightCostById(costId),
    getCosts: async (shipmentId: number) => {
      const rows = await db
        .select({
          cost: inboundFreightCosts,
          counterpartyName: vendors.name,
        })
        .from(inboundFreightCosts)
        .leftJoin(vendors, eq(vendors.id, inboundFreightCosts.vendorId))
        .where(eq(inboundFreightCosts.inboundShipmentId, shipmentId));
      return versionCosts(rows.map((r: any) => ({ ...r.cost, vendorName: r.counterpartyName })));
    },

    // Allocation
    runAllocation,
    getAllocationStatus,
    getLandedCostHealth,
    finalizeAllocations,
    updateCostsInTransaction,
    refreshQuantityAllocationInTransaction,
    refreshChargeRevisionInTransaction,
    getCostReview: (shipmentId: number) => readShipmentCostReview(db, shipmentId),

    // Receiving integration
    pushLandedCostsToLots,
    syncReceivedShipmentLandedCosts,
    syncReceivedShipmentLandedCostsInTransaction,
    switchAllocationMethod,
    previewAllocationMethod,
    previewShipmentCharge,
    completeCostingAndClose,
    backfillStrandedShipmentLandedCostsInTransaction,
    getLandedCostForPoLine,
    getLandedCostMillsForPoLine,
    getShipmentForReceiving,

    // Cross-references
    getShipmentsByPo: async (poId: number) => {
      const shipments = await storage.getInboundShipmentsByPo(poId);
      const physicalLines = await readShipmentPhysicalLines(db, shipments.map(shipment => shipment.id));
      return shipments.map(shipment => readPhysicalShipmentProjection(shipment, physicalLines.get(shipment.id) ?? []));
    },
    getStatusHistory: (shipmentId: number) => storage.getInboundShipmentStatusHistory(shipmentId),
  };
}
