import { readIntegerCents, readIntegerMills } from "@shared/money-read";
import { OPEN_COMMITTED_PO_STATUSES, RECEIVABLE_PO_STATUSES } from "@shared/procurement/purchase-order-status";
import { createShipmentCharge, changeShipmentCharge } from "./shipment-charge-writer.repository";
import { allocateDocumentNumber } from "../../../platform/document-numbering/document-number.repository";
import { documentNumberPrefix } from "../../../platform/document-numbering/document-number";
import { readShipmentList, countShipmentList, type ShipmentListFilters } from "./shipment-work-list.repository";
import { projectExpectedReceipts } from "../domain/expected-receipts";
import { attachSupplierSourcingCandidates } from "./supplier-sourcing.repository";
import { comparePurchaseBuyingPriority, purchaseBuyingDisposition } from "@shared/procurement/purchase-buying-review";
import { readShipmentPurchaseOrders } from "./shipment-purchase-orders.repository";
import type { ShipmentPurchaseOrderReference } from "@shared/procurement/shipment-purchase-orders";
import { readPurchasePlanningSnapshot } from "./purchase-planning-snapshot.repository";
import { purchaseInventorySnapshotQuery } from "./purchase-inventory-snapshot.query";
import { getPurchasePlanningPolicyService } from "../application/purchase-planning-policy.runtime";
import { getSettingsForWarehouse } from "../../warehouse/settings.api";
import { setProductReorderExcludedInCatalog } from "../../catalog/cross-module-product-mutations.api";
import { updateWarehouseAutoDraftAndForecastSettingsInTx } from "../../inventory/cross-module-inventory-mutations.api";
import {
  db,
  type Vendor,
  type InsertVendor,
  type ReceivingOrder,
  type InsertReceivingOrder,
  type ReceivingLine,
  type InsertReceivingLine,
  type VendorProduct,
  type InsertVendorProduct,
  type PoApprovalTier,
  type InsertPoApprovalTier,
  type PurchaseOrder,
  type InsertPurchaseOrder,
  type PurchaseOrderLine,
  type InsertPurchaseOrderLine,
  type PoStatusHistory,
  type InsertPoStatusHistory,
  type PoRevision,
  type InsertPoRevision,
  type PoReceipt,
  type InsertPoReceipt,
  type PurchasingRecommendationPoHandoff,
  type InventoryLot,
  type InboundShipment,
  type InsertInboundShipment,
  type InboundShipmentLine,
  type InsertInboundShipmentLine,
  type InboundFreightCost,
  type InsertInboundFreightCost,
  type InsertInboundFreightAllocation,
  type InsertLandedCostSnapshot,
  type InboundShipmentStatusHistory,
  vendors,
  receivingOrders,
  receivingLines,
  vendorProducts,
  poApprovalTiers,
  purchaseOrders,
  purchaseOrderLines,
  poStatusHistory,
  poRevisions,
  poReceipts,
  inventoryLots,
  inboundShipments,
  inboundShipmentLines,
  inboundFreightCosts,
  inboundFreightAllocations,
  landedCostSnapshots,
  landedCostAdjustments,
  inboundShipmentStatusHistory,
  reorderExclusionRules,
  autoDraftRuns,
  purchasingRecommendationDecisions,
  purchasingRecommendationPoHandoffs,
  products,
  eq, and, or, inArray, notInArray, sql, desc, asc, lte, like, ilike,
} from "../../../storage/base";
import {
  generatePurchasingRecommendations,
  type PurchasingRecommendationProductMeta,
  type PurchasingRecommendationRawRow,
} from "../application/purchasing-recommendation.engine";
import { normalizePurchasingForecastPolicy } from "../application/purchasing-forecast-policy";

export interface IProcurementStorage {
  getAllVendors(): Promise<Vendor[]>;
  getVendorById(id: number, executor?: any): Promise<Vendor | undefined>;
  getVendorsByIds(ids: number[], executor?: any): Promise<Vendor[]>;
  getVendorByCode(code: string, executor?: any): Promise<Vendor | undefined>;
  createVendor(data: InsertVendor, executor?: any): Promise<Vendor>;
  updateVendor(id: number, updates: Partial<InsertVendor>, executor?: any): Promise<Vendor | null>;
  getAllReceivingOrders(options?: { limit?: number; offset?: number }): Promise<ReceivingOrder[]>;
  getReceivingOrderById(id: number, executor?: any): Promise<ReceivingOrder | undefined>;
  getReceivingOrderByReceiptNumber(receiptNumber: string): Promise<ReceivingOrder | undefined>;
  getReceivingOrdersForPurchaseOrder(purchaseOrderId: number, executor?: any): Promise<ReceivingOrder[]>;
  getReceivingOrdersByStatus(status: string, options?: { limit?: number; offset?: number }): Promise<ReceivingOrder[]>;
  createReceivingOrder(data: InsertReceivingOrder, executor?: any): Promise<ReceivingOrder>;
  updateReceivingOrder(id: number, updates: Partial<InsertReceivingOrder>, executor?: any): Promise<ReceivingOrder | null>;
  deleteReceivingOrder(id: number, executor?: any): Promise<boolean>;
  generateReceiptNumber(executor: any, recordedAt?: Date): Promise<string>;
  getReceivingLines(receivingOrderId: number, executor?: any): Promise<ReceivingLine[]>;
  getReceivingLineById(id: number, executor?: any): Promise<ReceivingLine | undefined>;
  createReceivingLine(data: InsertReceivingLine, executor?: any): Promise<ReceivingLine>;
  updateReceivingLine(id: number, updates: Partial<InsertReceivingLine> & { updatedAt?: Date }, executor?: any): Promise<ReceivingLine | null>;
  deleteReceivingLine(id: number, executor?: any): Promise<boolean>;
  bulkCreateReceivingLines(lines: InsertReceivingLine[], executor?: any): Promise<ReceivingLine[]>;
  getVendorProducts(filters?: { vendorId?: number; productId?: number; productVariantId?: number; isActive?: number }, executor?: any): Promise<VendorProduct[]>;
  getVendorProductsByProductIds(productIds: number[]): Promise<VendorProduct[]>;
  getVendorProductById(id: number, executor?: any): Promise<VendorProduct | undefined>;
  getPreferredVendorProduct(productId: number, productVariantId?: number): Promise<VendorProduct | undefined>;
  createVendorProduct(data: InsertVendorProduct): Promise<VendorProduct>;
  updateVendorProduct(id: number, updates: Partial<InsertVendorProduct>): Promise<VendorProduct | null>;
  deleteVendorProduct(id: number): Promise<boolean>;

  /**
   * Spec A follow-up: two-layer catalog typeahead.
   * Returns products in a vendor's catalog (top section) plus other products
   * matching the query that aren't yet in this vendor's catalog (bottom section).
   */
  searchVendorCatalog(opts: {
    vendorId: number;
    q: string;
    limit: number;
  }): Promise<{
    inCatalog: Array<{
      vendorProductId: number;
      productId: number;
      productVariantId: number | null;
      receiveUnitsPerVariant: number | null;
      sku: string | null;
      productName: string;
      variantName: string | null;
      vendorSku: string | null;
      vendorProductName: string | null;
      unitCostCents: number;
      // Per-unit cost in mills (4-decimal). Derived from unit_cost_cents
      // when unit_cost_mills is NULL (legacy rows).
      unitCostMills: number;
      pricingBasis: "legacy_unknown" | "per_piece" | "per_purchase_uom";
      purchaseUom: string | null;
      quotedUnitCostMills: number | null;
      piecesPerPurchaseUom: number | null;
      packSize: number | null;
      moq: number | null;
      leadTimeDays: number | null;
      isPreferred: boolean;
    }>;
    outOfCatalog: Array<{
      productId: number;
      productVariantId: number | null;
      sku: string | null;
      productName: string;
      variantName: string | null;
    }>;
  }>;
  getAllPoApprovalTiers(): Promise<PoApprovalTier[]>;
  getPoApprovalTierById(id: number): Promise<PoApprovalTier | undefined>;
  getMatchingApprovalTier(totalCents: number): Promise<PoApprovalTier | undefined>;
  createPoApprovalTier(data: InsertPoApprovalTier): Promise<PoApprovalTier>;
  updatePoApprovalTier(id: number, updates: Partial<InsertPoApprovalTier>): Promise<PoApprovalTier | null>;
  deletePoApprovalTier(id: number): Promise<boolean>;
  getPurchaseOrders(filters?: { status?: string | string[]; physicalStatus?: string | string[]; financialStatus?: string | string[]; vendorId?: number; search?: string; limit?: number; offset?: number }): Promise<PurchaseOrder[]>;
  getPurchaseOrdersCount(filters?: { status?: string | string[]; physicalStatus?: string | string[]; financialStatus?: string | string[]; vendorId?: number; search?: string }): Promise<number>;
  getPurchaseOrderById(id: number, executor?: any): Promise<PurchaseOrder | undefined>;
  getPurchaseOrdersByIds(ids: number[], executor?: any): Promise<PurchaseOrder[]>;
  getPurchaseOrderByPoNumber(poNumber: string): Promise<PurchaseOrder | undefined>;
  createPurchaseOrder(data: InsertPurchaseOrder, historyData?: Omit<InsertPoStatusHistory, "purchaseOrderId">, executor?: any): Promise<PurchaseOrder>;
  updatePurchaseOrder(id: number, updates: Partial<InsertPurchaseOrder>, executor?: any): Promise<PurchaseOrder | null>;
  updatePurchaseOrderStatusWithHistory(id: number, updates: Partial<InsertPurchaseOrder>, historyData: Omit<InsertPoStatusHistory, 'purchaseOrderId'>, executor?: any): Promise<PurchaseOrder | null>;
  deletePurchaseOrder(id: number, executor?: any): Promise<boolean>;
  generatePoNumber(executor: any, recordedAt?: Date): Promise<string>;
  getPurchaseOrderLines(purchaseOrderId: number, executor?: any): Promise<PurchaseOrderLine[]>;
  getPurchaseOrderLineById(id: number, executor?: any): Promise<PurchaseOrderLine | undefined>;
  getPurchaseOrderLinesByIds(ids: number[], executor?: any): Promise<PurchaseOrderLine[]>;
  createPurchaseOrderLine(data: InsertPurchaseOrderLine): Promise<PurchaseOrderLine>;
  bulkCreatePurchaseOrderLines(lines: InsertPurchaseOrderLine[]): Promise<PurchaseOrderLine[]>;
  updatePurchaseOrderLine(id: number, updates: Partial<InsertPurchaseOrderLine>, executor?: any): Promise<PurchaseOrderLine | null>;
  deletePurchaseOrderLine(id: number): Promise<boolean>;
  getOpenPoLinesForVariant(productVariantId: number): Promise<PurchaseOrderLine[]>;
  createPoStatusHistory(data: InsertPoStatusHistory): Promise<PoStatusHistory>;
  getPoStatusHistory(purchaseOrderId: number): Promise<PoStatusHistory[]>;
  createPoRevision(data: InsertPoRevision): Promise<PoRevision>;
  getPoRevisions(purchaseOrderId: number): Promise<PoRevision[]>;
  createPoReceipt(data: InsertPoReceipt): Promise<PoReceipt>;
  getPoReceipts(purchaseOrderId: number): Promise<PoReceipt[]>;
  getPoReceiptsByLine(purchaseOrderLineId: number): Promise<PoReceipt[]>;
  reconcilePoReceiptLine(input: {
    purchaseOrderLineId: number;
    receivingLineId: number;
    lineUpdates: Partial<InsertPurchaseOrderLine>;
    receipt: InsertPoReceipt;
  }, executor?: any): Promise<{ applied: boolean; receipt?: PoReceipt; purchaseOrderLine?: PurchaseOrderLine | null }>;
  getInboundShipments(filters?: ShipmentListFilters, executor?: any): Promise<InboundShipment[]>;
  getInboundShipmentPurchaseOrders(shipmentIds: readonly number[], executor?: any): Promise<Map<number, ShipmentPurchaseOrderReference[]>>;
  getInboundShipmentsCount(filters?: ShipmentListFilters, executor?: any): Promise<number>;
  getInboundShipmentById(id: number, executor?: any): Promise<InboundShipment | undefined>;
  getInboundShipmentByNumber(shipmentNumber: string): Promise<InboundShipment | undefined>;
  updateInboundShipment(id: number, updates: Partial<InsertInboundShipment>, executor?: any, recordedAt?: Date): Promise<InboundShipment | null>;
  deleteInboundShipment(id: number, executor?: any): Promise<boolean>;
  getInboundShipmentLines(inboundShipmentId: number, executor?: any): Promise<InboundShipmentLine[]>;
  getInboundShipmentLineById(id: number, executor?: any): Promise<InboundShipmentLine | undefined>;
  getInboundShipmentLinesByPo(purchaseOrderId: number): Promise<InboundShipmentLine[]>;
  getShippedQtyByPoLines(poLineIds: number[], executor?: any): Promise<Map<number, number>>;
  createInboundShipmentLine(data: InsertInboundShipmentLine): Promise<InboundShipmentLine>;
  bulkCreateInboundShipmentLines(lines: InsertInboundShipmentLine[], executor?: any, recordedAt?: Date): Promise<InboundShipmentLine[]>;
  updateInboundShipmentLine(id: number, updates: Partial<InsertInboundShipmentLine>, executor?: any, recordedAt?: Date): Promise<InboundShipmentLine | null>;
  deleteInboundShipmentLine(id: number, executor?: any): Promise<boolean>;
  getInboundFreightCosts(inboundShipmentId: number, executor?: any): Promise<InboundFreightCost[]>;
  getInboundFreightCostById(id: number, executor?: any): Promise<InboundFreightCost | undefined>;
  createInboundFreightCost(data: InsertInboundFreightCost, executor?: any, recordedAt?: Date): Promise<InboundFreightCost>;
  updateInboundFreightCost(id: number, updates: Partial<InsertInboundFreightCost>, executor?: any, recordedAt?: Date): Promise<InboundFreightCost | null>;
  deleteInboundFreightCost(id: number, executor?: any): Promise<boolean>;
  getInboundFreightCostAllocations(inboundFreightCostId: number, executor?: any): Promise<any[]>;
  getAllocationsForLine(inboundShipmentLineId: number, executor?: any): Promise<any[]>;
  createInboundFreightCostAllocation(data: InsertInboundFreightAllocation, executor?: any): Promise<any>;
  bulkCreateInboundFreightCostAllocations(allocations: InsertInboundFreightAllocation[], executor?: any): Promise<any[]>;
  deleteAllocationsForShipment(inboundShipmentId: number, executor?: any, retained?: ReadonlySet<number>): Promise<void>;
  getLandedCostSnapshots(inboundShipmentLineId: number, executor?: any): Promise<any[]>;
  getLandedCostSnapshotByPoLine(purchaseOrderLineId: number, executor?: any): Promise<any>;
  createLandedCostSnapshot(data: InsertLandedCostSnapshot, executor?: any): Promise<any>;
  bulkCreateLandedCostSnapshots(snapshots: InsertLandedCostSnapshot[], executor?: any): Promise<any[]>;
  deleteLandedCostSnapshotsForShipment(inboundShipmentId: number, executor?: any): Promise<void>;
  createLandedCostAdjustment(data: any, executor?: any): Promise<any>;
  createInboundShipmentStatusHistory(data: any, executor?: any): Promise<InboundShipmentStatusHistory>;
  getInboundShipmentStatusHistory(inboundShipmentId: number): Promise<InboundShipmentStatusHistory[]>;
  getInboundShipmentsByPo(purchaseOrderId: number): Promise<InboundShipment[]>;
  getProvisionalLotsByShipment(inboundShipmentId: number, executor?: any): Promise<InventoryLot[]>;
  getReorderAnalysisData(lookbackDays: number): Promise<any[]>;
  getOrderProfitabilityReport(limit: number, offset: number): Promise<any[]>;
  getProductProfitabilityReport(limit: number, offset: number): Promise<any[]>;
  getVendorSpendReport(): Promise<any[]>;
  getCostVarianceReport(): Promise<any[]>;
  getOpenPoSummaryReport(): Promise<any[]>;
  getPoAgingReport(): Promise<any[]>;
  getExpectedReceiptsReport(): Promise<any[]>;

  // Purchasing Dashboard
  getReorderExclusionRules(): Promise<any[]>;
  createReorderExclusionRule(data: { field: string; value: string; createdBy?: string }): Promise<any>;
  deleteReorderExclusionRule(id: number): Promise<boolean>;
  getExclusionRuleMatchCount(field: string, value: string): Promise<number>;
  getTotalExcludedProducts(): Promise<number>;
  setProductReorderExcluded(productId: number, excluded: boolean): Promise<void>;
  getLatestAutoDraftRun(): Promise<any | undefined>;
  getRecentAutoDraftRuns(limit?: number): Promise<any[]>;
  getRecentRecommendationDecisions(limit?: number): Promise<any[]>;
  getLatestRecommendationDecisions(recommendationIds: string[], kinds?: string[]): Promise<any[]>;
  getLatestRecommendationDecisionsByDecision(decision: string, limit?: number): Promise<any[]>;
  createRecommendationDecision(data: any): Promise<any>;
  getRecommendationPoHandoffForPo(purchaseOrderId: number): Promise<PurchasingRecommendationPoHandoff | undefined>;
  getRecommendationPoHandoffForLine(purchaseOrderLineId: number): Promise<PurchasingRecommendationPoHandoff | undefined>;
  getDashboardData(lookbackDays: number): Promise<any>;
  getAutoDraftSettings(warehouseId?: number): Promise<any>;
  updateAutoDraftSettings(warehouseId: number | undefined, settings: any): Promise<void>;
}

export const procurementMethods: IProcurementStorage = {
  async getAllVendors(): Promise<Vendor[]> {
    return await db.select().from(vendors).orderBy(asc(vendors.name));
  },

  async getVendorById(id: number, executor: any = db): Promise<Vendor | undefined> {
    const result = await executor.select().from(vendors).where(eq(vendors.id, id)).limit(1);
    return result[0];
  },

  async getVendorsByIds(ids: number[], executor: any = db): Promise<Vendor[]> {
    const uniqueIds = [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0);
    if (uniqueIds.length === 0) return [];
    return await executor.select().from(vendors).where(inArray(vendors.id, uniqueIds));
  },

  async getVendorByCode(code: string, executor: any = db): Promise<Vendor | undefined> {
    const result = await executor.select().from(vendors).where(eq(vendors.code, code.toUpperCase())).limit(1);
    return result[0];
  },

  async createVendor(data: InsertVendor, executor: any = db): Promise<Vendor> {
    const result = await executor.insert(vendors).values({
      ...data,
      code: data.code.toUpperCase(),
    }).returning();
    return result[0];
  },

  async updateVendor(id: number, updates: Partial<InsertVendor>, executor: any = db): Promise<Vendor | null> {
    const updateData: any = { ...updates, updatedAt: new Date() };
    if (updates.code) updateData.code = updates.code.toUpperCase();
    const result = await executor.update(vendors)
      .set(updateData)
      .where(eq(vendors.id, id))
      .returning();
    return result[0] || null;
  },

  async getAllReceivingOrders(options?: { limit?: number; offset?: number }): Promise<ReceivingOrder[]> {
    const limit = Math.max(1, Math.min(options?.limit ?? 500, 500));
    const offset = Math.max(0, options?.offset ?? 0);
    return await db.select().from(receivingOrders).orderBy(desc(receivingOrders.createdAt)).limit(limit).offset(offset);
  },

  async getReceivingOrderById(id: number, executor: any = db): Promise<ReceivingOrder | undefined> {
    const result = await executor.select().from(receivingOrders).where(eq(receivingOrders.id, id)).limit(1);
    return result[0];
  },

  async getReceivingOrderByReceiptNumber(receiptNumber: string): Promise<ReceivingOrder | undefined> {
    const result = await db.select().from(receivingOrders).where(eq(receivingOrders.receiptNumber, receiptNumber)).limit(1);
    return result[0];
  },

  async getReceivingOrdersForPurchaseOrder(purchaseOrderId: number, executor: any = db): Promise<ReceivingOrder[]> {
    return await executor.select().from(receivingOrders)
      .where(or(eq(receivingOrders.purchaseOrderId, purchaseOrderId),
        sql`${receivingOrders.purchaseOrderId} IS NULL AND ${receivingOrders.inboundShipmentId} IS NOT NULL AND EXISTS (
          SELECT 1 FROM procurement.receiving_lines rl
          JOIN procurement.purchase_order_lines pol ON pol.id=rl.purchase_order_line_id
          WHERE rl.receiving_order_id=${receivingOrders.id} AND pol.purchase_order_id=${purchaseOrderId}
        )`))
      .orderBy(desc(receivingOrders.createdAt));
  },

  async getReceivingOrdersByStatus(status: string, options?: { limit?: number; offset?: number }): Promise<ReceivingOrder[]> {
    const limit = Math.max(1, Math.min(options?.limit ?? 500, 500));
    const offset = Math.max(0, options?.offset ?? 0);
    return await db.select().from(receivingOrders)
      .where(eq(receivingOrders.status, status))
      .orderBy(desc(receivingOrders.createdAt))
      .limit(limit)
      .offset(offset);
  },

  async createReceivingOrder(data: InsertReceivingOrder, executor: any = db): Promise<ReceivingOrder> {
    const result = await executor.insert(receivingOrders).values(data).returning();
    return result[0];
  },

  async updateReceivingOrder(id: number, updates: Partial<InsertReceivingOrder>, executor: any = db): Promise<ReceivingOrder | null> {
    const result = await executor.update(receivingOrders)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(receivingOrders.id, id))
      .returning();
    return result[0] || null;
  },

  async deleteReceivingOrder(id: number, executor: any = db): Promise<boolean> {
    const result = await executor.delete(receivingOrders).where(eq(receivingOrders.id, id));
    return (result.rowCount ?? 0) > 0;
  },

  async generateReceiptNumber(executor: any, recordedAt: Date = new Date()): Promise<string> {
    if (!executor || executor === db) throw new TypeError("Receipt numbering requires the insertion transaction");
    return allocateDocumentNumber(executor, { kind: "receipt", prefix: documentNumberPrefix("RCV", recordedAt, "utc") });
  },

  async getReceivingLines(receivingOrderId: number, executor: any = db): Promise<ReceivingLine[]> {
    return await executor.select().from(receivingLines)
      .where(eq(receivingLines.receivingOrderId, receivingOrderId))
      .orderBy(asc(receivingLines.id));
  },

  async getReceivingLineById(id: number, executor: any = db): Promise<ReceivingLine | undefined> {
    const result = await executor.select().from(receivingLines).where(eq(receivingLines.id, id)).limit(1);
    return result[0];
  },

  async createReceivingLine(data: InsertReceivingLine, executor: any = db): Promise<ReceivingLine> {
    const result = await executor.insert(receivingLines).values(data).returning();
    return result[0];
  },

  async updateReceivingLine(id: number, updates: Partial<InsertReceivingLine> & { updatedAt?: Date }, executor: any = db): Promise<ReceivingLine | null> {
    const result = await executor.update(receivingLines)
      .set({ ...updates, updatedAt: updates.updatedAt ?? new Date() })
      .where(eq(receivingLines.id, id))
      .returning();
    return result[0] || null;
  },

  async deleteReceivingLine(id: number, executor: any = db): Promise<boolean> {
    const result = await executor.delete(receivingLines).where(eq(receivingLines.id, id));
    return (result.rowCount ?? 0) > 0;
  },

  async bulkCreateReceivingLines(lines: InsertReceivingLine[], executor: any = db): Promise<ReceivingLine[]> {
    if (lines.length === 0) return [];
    return await executor.insert(receivingLines).values(lines).returning();
  },

  async getVendorProducts(filters?: { vendorId?: number; productId?: number; productVariantId?: number; isActive?: number }, executor: any = db): Promise<VendorProduct[]> {
    const conditions: any[] = [];
    if (filters?.vendorId) conditions.push(eq(vendorProducts.vendorId, filters.vendorId));
    if (filters?.productId) conditions.push(eq(vendorProducts.productId, filters.productId));
    if (filters?.productVariantId) conditions.push(eq(vendorProducts.productVariantId, filters.productVariantId));
    if (filters?.isActive !== undefined) conditions.push(eq(vendorProducts.isActive, filters.isActive));

    let query = executor.select().from(vendorProducts).orderBy(desc(vendorProducts.isPreferred), asc(vendorProducts.vendorId));
    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }
    return await query;
  },

  async getVendorProductsByProductIds(productIds: number[]): Promise<VendorProduct[]> {
    const uniqueIds = [...new Set(productIds)]
      .filter((id) => Number.isSafeInteger(id) && id > 0)
      .sort((a, b) => a - b);
    if (uniqueIds.length === 0) return [];
    return await db
      .select()
      .from(vendorProducts)
      .where(inArray(vendorProducts.productId, uniqueIds))
      .orderBy(vendorProducts.productId, desc(vendorProducts.isPreferred), asc(vendorProducts.vendorId));
  },

  async getVendorProductById(id: number, executor: any = db): Promise<VendorProduct | undefined> {
    const result = await executor.select().from(vendorProducts).where(eq(vendorProducts.id, id)).limit(1);
    return result[0];
  },

  async getPreferredVendorProduct(productId: number, productVariantId?: number): Promise<VendorProduct | undefined> {
    const conditions: any[] = [
      eq(vendorProducts.productId, productId),
      eq(vendorProducts.isPreferred, 1),
      eq(vendorProducts.isActive, 1),
    ];
    if (productVariantId) {
      conditions.push(eq(vendorProducts.productVariantId, productVariantId));
    }
    const result = await db.select().from(vendorProducts)
      .where(and(...conditions))
      .limit(1);
    return result[0];
  },

  async createVendorProduct(data: InsertVendorProduct): Promise<VendorProduct> {
    const result = await db.insert(vendorProducts).values(data).returning();
    return result[0];
  },

  async updateVendorProduct(id: number, updates: Partial<InsertVendorProduct>): Promise<VendorProduct | null> {
    const result = await db.update(vendorProducts)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(vendorProducts.id, id))
      .returning();
    return result[0] || null;
  },

  async deleteVendorProduct(id: number): Promise<boolean> {
    // Vendor-product ids are retained on historical PO lines as quote
    // provenance. "Delete" therefore means deactivate, never physical erase.
    const result = await db
      .update(vendorProducts)
      .set({ isActive: 0, updatedAt: new Date() })
      .where(eq(vendorProducts.id, id))
      .returning();
    return result.length > 0;
  },

  async searchVendorCatalog(opts: { vendorId: number; q: string; limit: number }) {
    // Rule #1: DB search stays in the storage layer.
    // Rule #12: q is parameterised — never interpolated into raw SQL.
    const vendorId = Number(opts.vendorId);
    const qTrim = (opts.q ?? "").trim().toLowerCase();
    // Typeahead cap. Higher default + ceiling so the un-typed preview covers a
    // realistic catalog without a giant payload; typing narrows via LIKE, so the
    // cap only bounds the browse list (no per-keystroke flood). Bump the ceiling
    // or add pagination if the catalog grows into the thousands.
    const combined = Math.max(1, Math.min(200, Math.floor(opts.limit) || 100));
    const like = qTrim.length > 0 ? `%${qTrim}%` : "%";
    const prefix = qTrim.length > 0 ? `${qTrim}%` : "";
    // rank: 0 SKU prefix, 1 SKU contains, 2 name contains, 3 other.
    // inCatalog gets priority — we fetch up to `combined` rows, then fill
    // outOfCatalog with the remainder.
    const inCatalogRows = await db.execute<{
      vendor_product_id: number;
      product_id: number;
      product_variant_id: number | null;
      receive_variant_active: boolean | null;
      receive_units_per_variant: number | string | null;
      sku: string | null;
      product_name: string;
      variant_name: string | null;
      vendor_sku: string | null;
      vendor_product_name: string | null;
      unit_cost_cents: number | string | null;
      unit_cost_mills: number | string | null;
      pricing_basis: "legacy_unknown" | "per_piece" | "per_purchase_uom" | null;
      purchase_uom: string | null;
      quoted_unit_cost_mills: number | string | null;
      pieces_per_purchase_uom: number | null;
      quote_reference: string | null;
      quoted_at: Date | null;
      quote_valid_until: string | null;
      pack_size: number | null;
      moq: number | null;
      lead_time_days: number | null;
      is_preferred: number | null;
    }>(sql`
      SELECT * FROM (
        SELECT DISTINCT ON (vp.product_id, COALESCE(vp.product_variant_id, 0))
          vp.id              AS vendor_product_id,
          vp.product_id      AS product_id,
          vp.product_variant_id AS product_variant_id,
          pv.is_active       AS receive_variant_active,
          pv.units_per_variant AS receive_units_per_variant,
          p.sku              AS sku,
          p.name             AS product_name,
          pv.name            AS variant_name,
          vp.vendor_sku      AS vendor_sku,
          vp.vendor_product_name AS vendor_product_name,
          vp.unit_cost_cents AS unit_cost_cents,
          vp.unit_cost_mills AS unit_cost_mills,
          vp.pricing_basis   AS pricing_basis,
          vp.purchase_uom    AS purchase_uom,
          vp.quoted_unit_cost_mills AS quoted_unit_cost_mills,
          vp.pieces_per_purchase_uom AS pieces_per_purchase_uom,
          vp.quote_reference AS quote_reference,
          vp.quoted_at AS quoted_at,
          vp.quote_valid_until AS quote_valid_until,
          vp.pack_size       AS pack_size,
          vp.moq             AS moq,
          vp.lead_time_days  AS lead_time_days,
          vp.is_preferred    AS is_preferred,
          (
            CASE
              WHEN ${qTrim.length === 0 ? sql`true` : sql`LOWER(COALESCE(pv.sku, p.sku, '')) LIKE ${prefix}`} THEN 0
              WHEN LOWER(COALESCE(pv.sku, p.sku, '')) LIKE ${like} THEN 1
              WHEN LOWER(COALESCE(vp.vendor_sku, '')) LIKE ${like} THEN 1
              WHEN LOWER(p.name) LIKE ${like} THEN 2
              WHEN LOWER(COALESCE(vp.vendor_product_name, '')) LIKE ${like} THEN 2
              ELSE 3
            END
          ) AS rank
        FROM procurement.vendor_products vp
        JOIN catalog.products p ON p.id = vp.product_id
        LEFT JOIN catalog.product_variants pv ON pv.id = vp.product_variant_id
        WHERE vp.vendor_id = ${vendorId}
          AND vp.is_active = 1
          ${qTrim.length === 0 ? sql`` : sql`AND (
            LOWER(COALESCE(pv.sku, p.sku, '')) LIKE ${like}
            OR LOWER(COALESCE(vp.vendor_sku, '')) LIKE ${like}
            OR LOWER(p.name) LIKE ${like}
            OR LOWER(COALESCE(pv.name, '')) LIKE ${like}
            OR LOWER(COALESCE(vp.vendor_product_name, '')) LIKE ${like}
          )`}
        ORDER BY vp.product_id, COALESCE(vp.product_variant_id, 0), vp.is_preferred DESC NULLS LAST, vp.id ASC
      ) AS distinct_products
      ORDER BY rank ASC, is_preferred DESC NULLS LAST, product_name ASC
      LIMIT ${combined}
    `);

    const inCatalog = inCatalogRows.rows.map((r) => {
      const activeReceiveVariant = r.product_variant_id != null && r.receive_variant_active === true;
      return {
        vendorProductId: Number(r.vendor_product_id),
        productId: Number(r.product_id),
        // vendor_products.product_variant_id is legacy catalog metadata. It
        // may suggest receiving, but an archived variant cannot be promoted
        // into the PO's inventory destination.
        productVariantId: activeReceiveVariant ? Number(r.product_variant_id) : null,
        receiveUnitsPerVariant:
          activeReceiveVariant && r.receive_units_per_variant != null
            ? Number(r.receive_units_per_variant)
            : null,
        sku: r.sku,
        productName: r.product_name,
        variantName: activeReceiveVariant ? r.variant_name : null,
        vendorSku: r.vendor_sku,
        vendorProductName: r.vendor_product_name,
        unitCostCents: readIntegerCents(r.unit_cost_cents ?? 0, "unit cost", true),
        // unit_cost_mills is the 4-decimal source of truth when present.
        // If NULL (legacy row), fall back to cents × 100 so the client
        // still gets a usable mills value.
        unitCostMills:
          r.unit_cost_mills != null
            ? readIntegerMills(r.unit_cost_mills, "unit cost", true)
            : readIntegerCents(r.unit_cost_cents ?? 0, "unit cost", true) * 100,
        pricingBasis:
          r.pricing_basis === "per_piece" || r.pricing_basis === "per_purchase_uom"
            ? r.pricing_basis
            : "legacy_unknown" as const,
        purchaseUom: r.purchase_uom,
        quotedUnitCostMills:
          r.quoted_unit_cost_mills != null ? readIntegerMills(r.quoted_unit_cost_mills, "quoted unit cost", true) : null,
        piecesPerPurchaseUom:
          r.pieces_per_purchase_uom != null ? Number(r.pieces_per_purchase_uom) : null,
        quoteReference: r.quote_reference,
        quotedAt: r.quoted_at,
        quoteValidUntil: r.quote_valid_until,
        packSize: r.pack_size != null ? Number(r.pack_size) : null,
        moq: r.moq != null ? Number(r.moq) : null,
        leadTimeDays: r.lead_time_days != null ? Number(r.lead_time_days) : null,
        isPreferred: Number(r.is_preferred ?? 0) === 1,
      };
    });

    const remaining = combined - inCatalog.length;
    if (remaining <= 0) {
      return { inCatalog, outOfCatalog: [] as Array<{
        productId: number;
        productVariantId: number | null;
        sku: string | null;
        productName: string;
        variantName: string | null;
      }> };
    }

    // Build the "exclude" set. Purchasing is product-SKU based, so any active
    // vendor catalog row for a product means that product is already in catalog,
    // even when the vendor row carries hidden variant metadata.
    const exclusionRows = await db.execute<{ product_id: number; product_variant_id: number | null }>(sql`
      SELECT product_id, product_variant_id
      FROM procurement.vendor_products
      WHERE vendor_id = ${vendorId} AND is_active = 1
    `);
    const excludedVariantIds = new Set<number>();
    const excludedProductIds = new Set<number>();
    for (const row of exclusionRows.rows) {
      excludedProductIds.add(Number(row.product_id));
      if (row.product_variant_id != null) {
        excludedVariantIds.add(Number(row.product_variant_id));
      }
    }

    const outOfCatalogRows = await db.execute<{
      product_id: number;
      product_variant_id: number | null;
      sku: string | null;
      product_name: string;
      variant_name: string | null;
      rank: number;
    }>(sql`
      -- One row per PRODUCT (product-level, variant_id NULL) so non-catalog
      -- products are purchasable at the product level — consistent with catalog
      -- products and the product-level PO model. The LEFT JOIN to variants is
      -- only so typing a VARIANT sku/name still surfaces the parent product.
      SELECT
        p.id AS product_id,
        NULL::int AS product_variant_id,
        p.sku AS sku,
        p.name AS product_name,
        NULL::text AS variant_name,
        MIN(
          CASE
            WHEN ${qTrim.length === 0 ? sql`true` : sql`LOWER(COALESCE(p.sku, '')) LIKE ${prefix}`} THEN 0
            WHEN LOWER(COALESCE(p.sku, '')) LIKE ${like} THEN 1
            WHEN LOWER(p.name) LIKE ${like} THEN 2
            WHEN LOWER(COALESCE(pv.sku, '')) LIKE ${like} THEN 1
            WHEN LOWER(COALESCE(pv.name, '')) LIKE ${like} THEN 2
            ELSE 3
          END
        ) AS rank
      FROM catalog.products p
      LEFT JOIN catalog.product_variants pv ON pv.product_id = p.id AND pv.is_active = true
      WHERE p.is_active = true
        ${qTrim.length === 0 ? sql`` : sql`AND (
          LOWER(COALESCE(p.sku, '')) LIKE ${like}
          OR LOWER(p.name) LIKE ${like}
          OR LOWER(COALESCE(pv.sku, '')) LIKE ${like}
          OR LOWER(COALESCE(pv.name, '')) LIKE ${like}
        )`}
      GROUP BY p.id, p.sku, p.name
      ORDER BY rank ASC, p.name ASC
      LIMIT ${remaining * 3}
    `);

    const outOfCatalog: Array<{
      productId: number;
      productVariantId: number | null;
      sku: string | null;
      productName: string;
      variantName: string | null;
    }> = [];
    const seenKeys = new Set<string>();
    for (const row of outOfCatalogRows.rows) {
      if (outOfCatalog.length >= remaining) break;
      const pid = Number(row.product_id);
      const vid = row.product_variant_id != null ? Number(row.product_variant_id) : null;
      // Skip rows already in this vendor's catalog. In the purchasing UI, the
      // product is the selectable identity; vendor variants are metadata.
      if (vid != null && excludedVariantIds.has(vid)) continue;
      if (excludedProductIds.has(pid)) continue;
      // Dedupe on the (productId, variantId) key — a LEFT JOIN with no
      // variant rows produces a (pid, null) row which shouldn't collide with
      // actual variant rows.
      const key = `${pid}:${vid ?? 'null'}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      outOfCatalog.push({
        productId: pid,
        productVariantId: vid,
        sku: row.sku,
        productName: row.product_name,
        variantName: row.variant_name,
      });
    }

    return { inCatalog, outOfCatalog };
  },

  async getAllPoApprovalTiers(): Promise<PoApprovalTier[]> {
    return await db.select().from(poApprovalTiers).orderBy(asc(poApprovalTiers.sortOrder));
  },

  async getPoApprovalTierById(id: number): Promise<PoApprovalTier | undefined> {
    const result = await db.select().from(poApprovalTiers).where(eq(poApprovalTiers.id, id)).limit(1);
    return result[0];
  },

  async getMatchingApprovalTier(totalCents: number): Promise<PoApprovalTier | undefined> {
    const result = await db.select().from(poApprovalTiers)
      .where(and(
        lte(poApprovalTiers.thresholdCents, totalCents),
        eq(poApprovalTiers.active, 1),
      ))
      .orderBy(desc(poApprovalTiers.thresholdCents))
      .limit(1);
    return result[0];
  },

  async createPoApprovalTier(data: InsertPoApprovalTier): Promise<PoApprovalTier> {
    const result = await db.insert(poApprovalTiers).values(data).returning();
    return result[0];
  },

  async updatePoApprovalTier(id: number, updates: Partial<InsertPoApprovalTier>): Promise<PoApprovalTier | null> {
    const result = await db.update(poApprovalTiers)
      .set(updates)
      .where(eq(poApprovalTiers.id, id))
      .returning();
    return result[0] || null;
  },

  async deletePoApprovalTier(id: number): Promise<boolean> {
    const result = await db.delete(poApprovalTiers).where(eq(poApprovalTiers.id, id)).returning();
    return result.length > 0;
  },

  async getPurchaseOrders(filters?: { status?: string | string[]; physicalStatus?: string | string[]; financialStatus?: string | string[]; vendorId?: number; search?: string; limit?: number; offset?: number }): Promise<PurchaseOrder[]> {
    const conditions: any[] = [];
    if (filters?.status) {
      if (Array.isArray(filters.status)) {
        conditions.push(inArray(purchaseOrders.status, filters.status));
      } else {
        conditions.push(eq(purchaseOrders.status, filters.status));
      }
    }
    // Phase 2: dual-track physical/financial status filters
    if (filters?.physicalStatus) {
      const vals = Array.isArray(filters.physicalStatus) ? filters.physicalStatus : [filters.physicalStatus];
      conditions.push(vals.length === 1 ? eq(purchaseOrders.physicalStatus, vals[0]) : inArray(purchaseOrders.physicalStatus, vals));
    }
    if (filters?.financialStatus) {
      const vals = Array.isArray(filters.financialStatus) ? filters.financialStatus : [filters.financialStatus];
      conditions.push(vals.length === 1 ? eq(purchaseOrders.financialStatus, vals[0]) : inArray(purchaseOrders.financialStatus, vals));
    }
    if (filters?.vendorId) conditions.push(eq(purchaseOrders.vendorId, filters.vendorId));
    if (filters?.search) {
      conditions.push(or(
        like(purchaseOrders.poNumber, `%${filters.search}%`),
        like(purchaseOrders.referenceNumber, `%${filters.search}%`),
      )!);
    }

    let query = db.select().from(purchaseOrders).orderBy(desc(purchaseOrders.createdAt));
    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }
    if (filters?.limit) query = query.limit(filters.limit) as typeof query;
    if (filters?.offset) query = query.offset(filters.offset) as typeof query;
    return await query;
  },

  async getPurchaseOrdersCount(filters?: { status?: string | string[]; physicalStatus?: string | string[]; financialStatus?: string | string[]; vendorId?: number; search?: string }): Promise<number> {
    const conditions: any[] = [];
    if (filters?.status) {
      if (Array.isArray(filters.status)) {
        conditions.push(inArray(purchaseOrders.status, filters.status));
      } else {
        conditions.push(eq(purchaseOrders.status, filters.status));
      }
    }
    // Phase 2: dual-track physical/financial status filters
    if (filters?.physicalStatus) {
      const vals = Array.isArray(filters.physicalStatus) ? filters.physicalStatus : [filters.physicalStatus];
      conditions.push(vals.length === 1 ? eq(purchaseOrders.physicalStatus, vals[0]) : inArray(purchaseOrders.physicalStatus, vals));
    }
    if (filters?.financialStatus) {
      const vals = Array.isArray(filters.financialStatus) ? filters.financialStatus : [filters.financialStatus];
      conditions.push(vals.length === 1 ? eq(purchaseOrders.financialStatus, vals[0]) : inArray(purchaseOrders.financialStatus, vals));
    }
    if (filters?.vendorId) conditions.push(eq(purchaseOrders.vendorId, filters.vendorId));
    if (filters?.search) {
      conditions.push(or(
        like(purchaseOrders.poNumber, `%${filters.search}%`),
        like(purchaseOrders.referenceNumber, `%${filters.search}%`),
      )!);
    }

    let query = db.select({ count: sql<number>`count(*)` }).from(purchaseOrders);
    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }
    const result = await query;
    return Number(result[0]?.count ?? 0);
  },

  async getPurchaseOrderById(id: number, executor: any = db): Promise<PurchaseOrder | undefined> {
    const result = await executor.select().from(purchaseOrders).where(eq(purchaseOrders.id, id)).limit(1);
    return result[0];
  },

  async getPurchaseOrdersByIds(ids: number[], executor: any = db): Promise<PurchaseOrder[]> {
    const uniqueIds = [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0);
    if (uniqueIds.length === 0) return [];
    return await executor.select().from(purchaseOrders).where(inArray(purchaseOrders.id, uniqueIds));
  },

  async getPurchaseOrderByPoNumber(poNumber: string): Promise<PurchaseOrder | undefined> {
    const result = await db.select().from(purchaseOrders).where(eq(purchaseOrders.poNumber, poNumber)).limit(1);
    return result[0];
  },

  async createPurchaseOrder(data: InsertPurchaseOrder, historyData?: Omit<InsertPoStatusHistory, "purchaseOrderId">, executor?: any): Promise<PurchaseOrder> {
    const create = async (tx: any): Promise<PurchaseOrder> => {
      const [created] = await tx.insert(purchaseOrders).values(data).returning();
      if (!created) throw new Error("Purchase order insert returned no record");
      if (historyData) await tx.insert(poStatusHistory).values({ ...historyData, purchaseOrderId: created.id });
      return created;
    };
    return executor ? create(executor) : db.transaction(create);
  },

  async updatePurchaseOrder(id: number, updates: Partial<InsertPurchaseOrder>, executor: any = db): Promise<PurchaseOrder | null> {
    const result = await executor.update(purchaseOrders)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(purchaseOrders.id, id))
      .returning();
    return result[0] || null;
  },

  async updatePurchaseOrderStatusWithHistory(
    id: number,
    updates: Partial<InsertPurchaseOrder>,
    historyData: Omit<InsertPoStatusHistory, 'purchaseOrderId'>,
    executor?: any,
  ): Promise<PurchaseOrder | null> {
    // Defensive validation: this helper writes to po_status_history, which
    // has to_status NOT NULL. Callers must supply valid historyData with at
    // least `toStatus`. If you just need to update PO fields without a
    // status transition, use updatePurchaseOrder() instead.
    if (!historyData || typeof historyData !== "object") {
      throw new Error(
        "updatePurchaseOrderStatusWithHistory requires historyData. Use updatePurchaseOrder() for non-status updates.",
      );
    }
    if (!historyData.toStatus) {
      throw new Error(
        "updatePurchaseOrderStatusWithHistory requires historyData.toStatus. " +
        "Received keys: " + Object.keys(historyData).join(",") + ". " +
        "Use updatePurchaseOrder() for non-status updates.",
      );
    }

    const applyUpdate = async (tx: any) => {
      const result = await tx.update(purchaseOrders)
        .set({ ...updates, updatedAt: new Date() })
        .where(eq(purchaseOrders.id, id))
        .returning();

      const updatedPo = result[0] || null;
      if (updatedPo) {
        await tx.insert(poStatusHistory).values({
          ...historyData,
          purchaseOrderId: id,
        });
      }
      return updatedPo;
    };

    return executor ? await applyUpdate(executor) : await db.transaction(applyUpdate);
  },

  async deletePurchaseOrder(id: number, executor: any = db): Promise<boolean> {
    const result = await executor.delete(purchaseOrders)
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.status, "draft"))).returning();
    return result.length > 0;
  },

  async generatePoNumber(executor: any, recordedAt: Date = new Date()): Promise<string> {
    if (!executor || executor === db) throw new TypeError("PO numbering requires the insertion transaction");
    return allocateDocumentNumber(executor, { kind: "purchase_order", prefix: documentNumberPrefix("PO", recordedAt, "utc") });
  },

  async getPurchaseOrderLines(purchaseOrderId: number, executor: any = db): Promise<PurchaseOrderLine[]> {
    return await executor.select().from(purchaseOrderLines)
      .where(eq(purchaseOrderLines.purchaseOrderId, purchaseOrderId))
      .orderBy(asc(purchaseOrderLines.lineNumber));
  },

  async getPurchaseOrderLineById(id: number, executor: any = db): Promise<PurchaseOrderLine | undefined> {
    const result = await executor.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.id, id)).limit(1);
    return result[0];
  },

  async getPurchaseOrderLinesByIds(ids: number[], executor: any = db): Promise<PurchaseOrderLine[]> {
    const uniqueIds = [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0);
    if (uniqueIds.length === 0) return [];
    return await executor.select().from(purchaseOrderLines).where(inArray(purchaseOrderLines.id, uniqueIds));
  },

  async createPurchaseOrderLine(data: InsertPurchaseOrderLine): Promise<PurchaseOrderLine> {
    const result = await db.insert(purchaseOrderLines).values({ ...data, receiptCostingEnabled: 1 }).returning();
    return result[0];
  },

  async bulkCreatePurchaseOrderLines(lines: InsertPurchaseOrderLine[]): Promise<PurchaseOrderLine[]> {
    if (lines.length === 0) return [];
    return await db.insert(purchaseOrderLines).values(lines.map(line => ({ ...line, receiptCostingEnabled: 1 }))).returning();
  },

  async updatePurchaseOrderLine(id: number, updates: Partial<InsertPurchaseOrderLine>, executor: any = db): Promise<PurchaseOrderLine | null> {
    const result = await executor.update(purchaseOrderLines)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(purchaseOrderLines.id, id))
      .returning();
    return result[0] || null;
  },

  async deletePurchaseOrderLine(id: number): Promise<boolean> {
    const result = await db.delete(purchaseOrderLines).where(eq(purchaseOrderLines.id, id)).returning();
    return result.length > 0;
  },

  async getOpenPoLinesForVariant(productVariantId: number): Promise<PurchaseOrderLine[]> {
    const variantRows = await db.execute<{ product_id: number }>(sql`
      SELECT product_id
      FROM catalog.product_variants
      WHERE id = ${productVariantId}
      LIMIT 1
    `);
    const productId = variantRows.rows[0]?.product_id;
    if (!productId) return [];

    return await db.select().from(purchaseOrderLines)
      .innerJoin(purchaseOrders, eq(purchaseOrderLines.purchaseOrderId, purchaseOrders.id))
      .where(and(
        eq(purchaseOrderLines.productId, Number(productId)),
        inArray(purchaseOrderLines.status, ['open', 'partially_received']),
        inArray(purchaseOrders.status, [...OPEN_COMMITTED_PO_STATUSES]),
      ))
      .then(rows => rows.map(r => r.purchase_order_lines));
  },

  async createPoStatusHistory(data: InsertPoStatusHistory): Promise<PoStatusHistory> {
    const result = await db.insert(poStatusHistory).values(data).returning();
    return result[0];
  },

  async getPoStatusHistory(purchaseOrderId: number): Promise<PoStatusHistory[]> {
    return await db.select().from(poStatusHistory)
      .where(eq(poStatusHistory.purchaseOrderId, purchaseOrderId))
      .orderBy(asc(poStatusHistory.changedAt));
  },

  async createPoRevision(data: InsertPoRevision): Promise<PoRevision> {
    const result = await db.insert(poRevisions).values(data).returning();
    return result[0];
  },

  async getPoRevisions(purchaseOrderId: number): Promise<PoRevision[]> {
    return await db.select().from(poRevisions)
      .where(eq(poRevisions.purchaseOrderId, purchaseOrderId))
      .orderBy(desc(poRevisions.createdAt));
  },

  async createPoReceipt(data: InsertPoReceipt): Promise<PoReceipt> {
    const result = await db.insert(poReceipts).values(data).returning();
    return result[0];
  },

  async getPoReceipts(purchaseOrderId: number): Promise<PoReceipt[]> {
    return await db.select().from(poReceipts)
      .where(eq(poReceipts.purchaseOrderId, purchaseOrderId))
      .orderBy(desc(poReceipts.createdAt));
  },

  async getPoReceiptsByLine(purchaseOrderLineId: number): Promise<PoReceipt[]> {
    return await db.select().from(poReceipts)
      .where(eq(poReceipts.purchaseOrderLineId, purchaseOrderLineId))
      .orderBy(desc(poReceipts.createdAt));
  },

  async reconcilePoReceiptLine(input: {
    purchaseOrderLineId: number;
    receivingLineId: number;
    lineUpdates: Partial<InsertPurchaseOrderLine>;
    receipt: InsertPoReceipt;
  }, executor?: any): Promise<{ applied: boolean; receipt?: PoReceipt; purchaseOrderLine?: PurchaseOrderLine | null }> {
    const applyReconciliation = async (tx: any) => {
      const existingReceipt = await tx.select()
        .from(poReceipts)
        .where(and(
          eq(poReceipts.purchaseOrderLineId, input.purchaseOrderLineId),
          eq(poReceipts.receivingLineId, input.receivingLineId),
        ))
        .limit(1);

      if (existingReceipt[0]) {
        return { applied: false, receipt: existingReceipt[0] };
      }

      const updatedLines = await tx.update(purchaseOrderLines)
        .set({ ...input.lineUpdates, updatedAt: new Date() })
        .where(eq(purchaseOrderLines.id, input.purchaseOrderLineId))
        .returning();
      if (!updatedLines[0]) {
        return { applied: false };
      }

      const insertedReceipts = await tx.insert(poReceipts)
        .values(input.receipt)
        .returning();

      return {
        applied: true,
        purchaseOrderLine: updatedLines[0],
        receipt: insertedReceipts[0],
      };
    };

    if (executor) {
      return await applyReconciliation(executor);
    }

    try {
      return await db.transaction(applyReconciliation);
    } catch (error: any) {
      if (error?.code === "23505" || error?.cause?.code === "23505") {
        const existingReceipt = await db.select()
          .from(poReceipts)
          .where(and(
            eq(poReceipts.purchaseOrderLineId, input.purchaseOrderLineId),
            eq(poReceipts.receivingLineId, input.receivingLineId),
          ))
          .limit(1);

        if (existingReceipt[0]) {
          return { applied: false, receipt: existingReceipt[0] };
        }
      }

      throw error;
    }
  },

  getInboundShipments(filters?: ShipmentListFilters, executor: any = db): Promise<InboundShipment[]> {
    return readShipmentList(executor, filters);
  },

  getInboundShipmentsCount(filters?: ShipmentListFilters, executor: any = db): Promise<number> {
    return countShipmentList(executor, filters);
  },

  getInboundShipmentPurchaseOrders(shipmentIds: readonly number[], executor: any = db): Promise<Map<number, ShipmentPurchaseOrderReference[]>> {
    return readShipmentPurchaseOrders(executor, shipmentIds);
  },

  async getInboundShipmentById(id: number, executor: any = db): Promise<InboundShipment | undefined> {
    const result = await executor.select().from(inboundShipments).where(eq(inboundShipments.id, id)).limit(1);
    return result[0];
  },

  async getInboundShipmentByNumber(shipmentNumber: string): Promise<InboundShipment | undefined> {
    const result = await db.select().from(inboundShipments).where(eq(inboundShipments.shipmentNumber, shipmentNumber)).limit(1);
    return result[0];
  },

  async updateInboundShipment(id: number, updates: Partial<InsertInboundShipment>, executor: any = db, recordedAt = new Date()): Promise<InboundShipment | null> {
    const result = await executor.update(inboundShipments).set({ ...updates, updatedAt: recordedAt } as any).where(eq(inboundShipments.id, id)).returning();
    return result[0] || null;
  },

  async deleteInboundShipment(id: number, executor: any = db): Promise<boolean> {
    const result = await executor.delete(inboundShipments).where(eq(inboundShipments.id, id)).returning();
    return result.length > 0;
  },

  async getInboundShipmentLines(inboundShipmentId: number, executor: any = db): Promise<InboundShipmentLine[]> {
    return await executor
      .select()
      .from(inboundShipmentLines)
      .where(eq(inboundShipmentLines.inboundShipmentId, inboundShipmentId))
      .orderBy(asc(inboundShipmentLines.createdAt), asc(inboundShipmentLines.id));
  },

  async getInboundShipmentLineById(id: number, executor: any = db): Promise<InboundShipmentLine | undefined> {
    const result = await executor.select().from(inboundShipmentLines).where(eq(inboundShipmentLines.id, id)).limit(1);
    return result[0];
  },

  async getInboundShipmentLinesByPo(purchaseOrderId: number): Promise<InboundShipmentLine[]> {
    return await db.select().from(inboundShipmentLines).where(eq(inboundShipmentLines.purchaseOrderId, purchaseOrderId));
  },

  // Legacy shipment-only tally for remaining read consumers. Authoritative
  // command capacity and the shipment chooser use shipment-source-capacity.ts,
  // which also verifies receipt/reversal evidence and direct PO receipts.
  // Cancelled headers remain excluded by this legacy projection; this status
  // alone does not prove that no goods moved or that receipt history is absent.
  async getShippedQtyByPoLines(poLineIds: number[], executor: any = db): Promise<Map<number, number>> {
    const NON_COUNTING_SHIPMENT_STATUSES = ["cancelled"];
    const map = new Map<number, number>();
    if (poLineIds.length === 0) return map;
    const rows = await executor
      .select({
        poLineId: inboundShipmentLines.purchaseOrderLineId,
        shipped: sql<number>`COALESCE(SUM(${inboundShipmentLines.qtyShipped}), 0)`,
      })
      .from(inboundShipmentLines)
      .innerJoin(inboundShipments, eq(inboundShipments.id, inboundShipmentLines.inboundShipmentId))
      .where(
        and(
          inArray(inboundShipmentLines.purchaseOrderLineId, poLineIds),
          notInArray(inboundShipments.status, NON_COUNTING_SHIPMENT_STATUSES),
        ),
      )
      .groupBy(inboundShipmentLines.purchaseOrderLineId);
    for (const r of rows as any[]) {
      if (r.poLineId != null) map.set(Number(r.poLineId), Number(r.shipped));
    }
    return map;
  },

  async createInboundShipmentLine(data: InsertInboundShipmentLine): Promise<InboundShipmentLine> {
    const result = await db.insert(inboundShipmentLines).values(data as any).returning();
    return result[0];
  },

  async bulkCreateInboundShipmentLines(lines: InsertInboundShipmentLine[], executor: any = db, recordedAt = new Date()): Promise<InboundShipmentLine[]> {
    if (lines.length === 0) return [];
    return await executor.insert(inboundShipmentLines).values(lines.map((line) => ({ ...line, createdAt: recordedAt, updatedAt: recordedAt })) as any).returning();
  },

  async updateInboundShipmentLine(id: number, updates: Partial<InsertInboundShipmentLine>, executor: any = db, recordedAt = new Date()): Promise<InboundShipmentLine | null> {
    const result = await executor.update(inboundShipmentLines).set({ ...updates, updatedAt: recordedAt } as any).where(eq(inboundShipmentLines.id, id)).returning();
    return result[0] || null;
  },

  async deleteInboundShipmentLine(id: number, executor: any = db): Promise<boolean> {
    const result = await executor.delete(inboundShipmentLines).where(eq(inboundShipmentLines.id, id)).returning();
    return result.length > 0;
  },

  async getInboundFreightCosts(inboundShipmentId: number, executor: any = db): Promise<InboundFreightCost[]> {
    return await executor.select().from(inboundFreightCosts).where(eq(inboundFreightCosts.inboundShipmentId, inboundShipmentId));
  },

  async getInboundFreightCostById(id: number, executor: any = db): Promise<InboundFreightCost | undefined> {
    const result = await executor.select().from(inboundFreightCosts).where(eq(inboundFreightCosts.id, id)).limit(1);
    return result[0];
  },

  async createInboundFreightCost(data: InsertInboundFreightCost, executor: any = db, recordedAt = new Date()): Promise<InboundFreightCost> {
    return createShipmentCharge(executor, data, recordedAt);
  },

  async updateInboundFreightCost(id: number, updates: Partial<InsertInboundFreightCost>, executor: any = db, recordedAt = new Date()): Promise<InboundFreightCost | null> {
    return changeShipmentCharge(executor, id, updates, recordedAt);
  },

  async deleteInboundFreightCost(id: number, executor: any = db): Promise<boolean> {
    const result = await executor.delete(inboundFreightCosts).where(eq(inboundFreightCosts.id, id)).returning();
    return result.length > 0;
  },

  async getInboundFreightCostAllocations(inboundFreightCostId: number, executor: any = db): Promise<any[]> {
    return await executor.select().from(inboundFreightAllocations).where(eq(inboundFreightAllocations.shipmentCostId, inboundFreightCostId));
  },

  async getAllocationsForLine(inboundShipmentLineId: number, executor: any = db): Promise<any[]> {
    return await executor.select().from(inboundFreightAllocations).where(eq(inboundFreightAllocations.inboundShipmentLineId, inboundShipmentLineId));
  },

  async createInboundFreightCostAllocation(data: InsertInboundFreightAllocation, executor: any = db): Promise<any> {
    const result = await executor.insert(inboundFreightAllocations).values(data as any).returning();
    return result[0];
  },

  async bulkCreateInboundFreightCostAllocations(allocations: InsertInboundFreightAllocation[], executor: any = db): Promise<any[]> {
    if (allocations.length === 0) return [];
    return await executor.insert(inboundFreightAllocations).values(allocations as any).returning();
  },

  async deleteAllocationsForShipment(inboundShipmentId: number, executor: any = db, retained?: ReadonlySet<number>): Promise<void> {
    const costs = (await this.getInboundFreightCosts(inboundShipmentId, executor)).filter(cost => !retained?.has(cost.id));
    if (costs.length > 0) {
      await executor.delete(inboundFreightAllocations).where(inArray(inboundFreightAllocations.shipmentCostId, costs.map(c => c.id)));
    }
  },

  async getLandedCostSnapshots(inboundShipmentLineId: number, executor: any = db): Promise<any[]> {
    return await executor.select().from(landedCostSnapshots).where(eq(landedCostSnapshots.inboundShipmentLineId, inboundShipmentLineId));
  },

  async getLandedCostSnapshotByPoLine(purchaseOrderLineId: number, executor: any = db): Promise<any> {
    const result = await executor.select().from(landedCostSnapshots).where(eq(landedCostSnapshots.purchaseOrderLineId, purchaseOrderLineId)).limit(1);
    return result[0];
  },

  async createLandedCostSnapshot(data: InsertLandedCostSnapshot, executor: any = db): Promise<any> {
    const result = await executor.insert(landedCostSnapshots).values(data as any).returning();
    return result[0];
  },

  async createLandedCostAdjustment(data: any, executor: any = db): Promise<any> {
    const result = await executor.insert(landedCostAdjustments).values(data).returning();
    return result[0];
  },

  async bulkCreateLandedCostSnapshots(snapshots: InsertLandedCostSnapshot[], executor: any = db): Promise<any[]> {
    if (snapshots.length === 0) return [];
    return await executor.insert(landedCostSnapshots).values(snapshots as any).returning();
  },

  async deleteLandedCostSnapshotsForShipment(inboundShipmentId: number, executor: any = db): Promise<void> {
    const lines = await this.getInboundShipmentLines(inboundShipmentId, executor);
    if (lines.length > 0) {
      await executor.delete(landedCostSnapshots).where(inArray(landedCostSnapshots.inboundShipmentLineId, lines.map(l => l.id)));
    }
  },

  async createInboundShipmentStatusHistory(data: any, executor: any = db): Promise<InboundShipmentStatusHistory> {
    const result = await executor.insert(inboundShipmentStatusHistory).values(data).returning();
    return result[0];
  },

  async getInboundShipmentStatusHistory(inboundShipmentId: number): Promise<InboundShipmentStatusHistory[]> {
    return await db.select().from(inboundShipmentStatusHistory)
      .where(eq(inboundShipmentStatusHistory.inboundShipmentId, inboundShipmentId))
      .orderBy(desc(inboundShipmentStatusHistory.changedAt));
  },

  async getInboundShipmentsByPo(purchaseOrderId: number): Promise<InboundShipment[]> {
    const subIds = await db
      .selectDistinct({ id: inboundShipmentLines.inboundShipmentId })
      .from(inboundShipmentLines)
      .leftJoin(purchaseOrderLines, eq(purchaseOrderLines.id, inboundShipmentLines.purchaseOrderLineId))
      .where(or(eq(inboundShipmentLines.purchaseOrderId, purchaseOrderId), eq(purchaseOrderLines.purchaseOrderId, purchaseOrderId)));
    if (subIds.length === 0) return [];
    return await db.select().from(inboundShipments)
      .where(inArray(inboundShipments.id, subIds.map(r => r.id)))
      .orderBy(desc(inboundShipments.createdAt));
  },

  async getProvisionalLotsByShipment(inboundShipmentId: number, executor: any = db): Promise<InventoryLot[]> {
    return await executor.select().from(inventoryLots)
      .where(and(
        eq((inventoryLots as any).inboundShipmentId, inboundShipmentId),
        eq((inventoryLots as any).costProvisional, 1)
      ));
  },

  async getReorderAnalysisData(lookbackDays: number): Promise<any[]> {
    // Physical receiving commits separately from PO reconciliation. Warehouse
    // stock and exact closed receipts must come from one coherent snapshot.
    return readPurchasePlanningSnapshot(db, async (tx) => {
      const normalizedLookbackDays = Math.max(1, Math.trunc(Number(lookbackDays) || 30));
      const settings = await getSettingsForWarehouse(undefined, tx);
      const forecastSettings = await tx.execute(sql`
      SELECT
        purchasing_forecast_method,
        purchasing_forecast_short_window_days,
        purchasing_forecast_long_window_days,
        purchasing_forecast_seasonal_enabled,
        purchasing_forecast_seasonal_window_days,
        purchasing_forecast_weight_short,
        purchasing_forecast_weight_standard,
        purchasing_forecast_weight_long,
        purchasing_forecast_weight_seasonal,
        purchasing_forward_demand_enabled,
        purchasing_forward_demand_horizon_days,
        purchasing_forward_demand_high_weight,
        purchasing_forward_demand_medium_weight,
        purchasing_forward_demand_low_weight,
        purchasing_automation_min_order_count,
        purchasing_automation_min_active_days
      FROM inventory.warehouse_settings
      WHERE id = ${settings?.id ?? null}
    `);
      const configured = (forecastSettings.rows as any[])[0] ?? {};
      const forecastPolicy = normalizePurchasingForecastPolicy({
      method: configured.purchasing_forecast_method,
      shortWindowDays: configured.purchasing_forecast_short_window_days,
      standardWindowDays: normalizedLookbackDays,
      longWindowDays: configured.purchasing_forecast_long_window_days,
      seasonalEnabled: configured.purchasing_forecast_seasonal_enabled,
      seasonalWindowDays: configured.purchasing_forecast_seasonal_window_days,
      weights: {
        short: configured.purchasing_forecast_weight_short,
        standard: configured.purchasing_forecast_weight_standard,
        long: configured.purchasing_forecast_weight_long,
        seasonal: configured.purchasing_forecast_weight_seasonal,
      },
      forwardDemandEnabled: configured.purchasing_forward_demand_enabled,
      forwardDemandHorizonDays: configured.purchasing_forward_demand_horizon_days,
      forwardDemandConfidenceWeights: {
        high: configured.purchasing_forward_demand_high_weight,
        medium: configured.purchasing_forward_demand_medium_weight,
        low: configured.purchasing_forward_demand_low_weight,
      },
      automationMinimumOrderCount: configured.purchasing_automation_min_order_count,
      automationMinimumActiveDays: configured.purchasing_automation_min_active_days,
    });
      const shortWindowDays = Math.min(forecastPolicy.shortWindowDays, normalizedLookbackDays);
      const longWindowDays = Math.max(forecastPolicy.longWindowDays, normalizedLookbackDays);
      const seasonalWindowDays = forecastPolicy.seasonalWindowDays;
    const seasonalScanWindowDays = forecastPolicy.seasonalEnabled ? 365 + seasonalWindowDays * 2 : 0;
    const demandScanWindowDays = Math.max(
      normalizedLookbackDays * 2,
      shortWindowDays * 2,
      longWindowDays * 2,
      seasonalScanWindowDays,
    );
    // Boundary note: reads inventory_levels directly instead of atpService.getAtpPerVariant().
    // This is intentional — the reorder query needs bulk aggregation across ALL products in one
    // query (N+1 atpService calls would be prohibitively slow), and it needs per-location detail
    // (reserved vs on-hand breakdown) that the ATP service doesn't expose. This is a read-only
    // cross-boundary query for procurement decision support.
      const rows = await tx.execute(sql`
      SELECT
        p.id AS product_id,
        p.sku AS base_sku,
        p.name AS product_name,
        p.category AS product_category,
        COALESCE(pl_agg.product_line_names, ARRAY[]::text[]) AS product_line_names,
        p.lead_time_days,
        p.safety_stock_days,
        preferred_vendor.vendor_product_id,
        preferred_vendor.vendor_id AS preferred_vendor_id,
        preferred_vendor.vendor_name AS preferred_vendor_name,
        preferred_vendor.unit_cost_cents AS estimated_cost_cents,
        preferred_vendor.unit_cost_mills AS estimated_cost_mills,
        preferred_vendor.pricing_basis AS vendor_pricing_basis,
        preferred_vendor.purchase_uom AS vendor_purchase_uom,
        preferred_vendor.quoted_unit_cost_mills AS vendor_quoted_unit_cost_mills,
        preferred_vendor.pieces_per_purchase_uom AS vendor_pieces_per_purchase_uom,
        preferred_vendor.pack_size AS vendor_pack_size,
        preferred_vendor.moq AS vendor_moq,
        preferred_vendor.quote_reference AS vendor_quote_reference,
        preferred_vendor.quoted_at AS vendor_quoted_at,
        preferred_vendor.quoted_at_date AS vendor_quoted_at_date,
        preferred_vendor.quote_valid_until AS vendor_quote_valid_until,
        preferred_vendor.last_cost_mills,
        preferred_vendor.last_cost_cents,
        preferred_vendor.last_purchased_at AS vendor_product_last_purchased_at,
        preferred_vendor.updated_at AS vendor_product_updated_at,
        preferred_vendor.lead_time_days AS vendor_lead_time_days,
        preferred_vendor.currency AS vendor_currency,
        preferred_vendor.minimum_order_cents AS vendor_minimum_order_cents,
        preferred_vendor.free_freight_threshold_cents AS vendor_free_freight_threshold_cents,
        transaction_timestamp() AS recommendation_analysis_as_of,
        current_date::text AS recommendation_analysis_date,
        COALESCE(inv.total_pieces, 0)::bigint AS total_pieces,
        COALESCE(inv.excluded_quarantine_pieces, 0)::bigint AS excluded_quarantine_pieces,
        COALESCE(inv.total_reserved_pieces, 0)::bigint AS total_reserved_pieces,
        COALESCE(vel.total_outbound_pieces, 0)::bigint AS total_outbound_pieces,
        COALESCE(vel.previous_outbound_pieces, 0)::bigint AS previous_outbound_pieces,
        COALESCE(vel.demand_order_count, 0)::int AS demand_order_count,
        COALESCE(vel.demand_active_days, 0)::int AS demand_active_days,
        vel.latest_demand_at,
        vel.latest_known_demand_at,
        COALESCE(vel.paid_demand_pieces, 0)::bigint AS paid_demand_pieces,
        COALESCE(vel.zero_revenue_demand_pieces, 0)::bigint AS zero_revenue_demand_pieces,
        COALESCE(vel.coupon_discount_demand_pieces, 0)::bigint AS coupon_discount_demand_pieces,
        ${shortWindowDays}::int AS short_window_days,
        COALESCE(vel.short_outbound_pieces, 0)::bigint AS short_outbound_pieces,
        COALESCE(vel.previous_short_outbound_pieces, 0)::bigint AS previous_short_outbound_pieces,
        COALESCE(vel.short_demand_order_count, 0)::int AS short_demand_order_count,
        COALESCE(vel.short_demand_active_days, 0)::int AS short_demand_active_days,
        vel.short_latest_demand_at,
        ${longWindowDays}::int AS long_window_days,
        COALESCE(vel.long_outbound_pieces, 0)::bigint AS long_outbound_pieces,
        COALESCE(vel.previous_long_outbound_pieces, 0)::bigint AS previous_long_outbound_pieces,
        COALESCE(vel.long_demand_order_count, 0)::int AS long_demand_order_count,
        COALESCE(vel.long_demand_active_days, 0)::int AS long_demand_active_days,
        vel.long_latest_demand_at,
        ${seasonalWindowDays}::int AS seasonal_window_days,
        COALESCE(vel.seasonal_outbound_pieces, 0)::bigint AS seasonal_outbound_pieces,
        COALESCE(vel.previous_seasonal_outbound_pieces, 0)::bigint AS previous_seasonal_outbound_pieces,
        COALESCE(vel.seasonal_demand_order_count, 0)::int AS seasonal_demand_order_count,
        COALESCE(vel.seasonal_demand_active_days, 0)::int AS seasonal_demand_active_days,
        vel.seasonal_latest_demand_at,
        inv.variant_count,
        order_uom.variant_id,
        order_uom.receive_variant_selection,
        (SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
          'requiresShipping', eligibility.requires_shipping,
          'trackInventory', eligibility.track_inventory
        ) ORDER BY eligibility.id)
         FROM catalog.product_variants eligibility
         WHERE eligibility.product_id = p.id AND eligibility.is_active = true
        ) AS inventory_variant_policies,
        order_uom.units_per_variant AS order_uom_units,
        order_uom.sku AS order_uom_sku,
        order_uom.hierarchy_level AS order_uom_level,
        (SELECT MAX(it2.created_at)
         FROM inventory.inventory_transactions it2
         JOIN catalog.product_variants pv2 ON pv2.id = it2.product_variant_id
         WHERE pv2.product_id = p.id
           AND it2.transaction_type = 'receipt') AS last_received_at,
        COALESCE(fwd.weighted_pieces, 0)::bigint AS forward_demand_pieces,
        COALESCE(fwd.raw_pieces, 0)::bigint AS forward_demand_raw_pieces,
        COALESCE(fwd.event_count, 0)::int AS forward_demand_event_count,
        COALESCE(fwd.contributions, '[]'::jsonb) AS forward_demand_contributions,
        CURRENT_DATE AS forward_demand_planning_as_of_date,
        ${forecastPolicy.forwardDemandHorizonDays}::int AS forward_demand_horizon_days
      FROM catalog.products p
      LEFT JOIN (
        ${purchaseInventorySnapshotQuery()}
      ) inv ON inv.product_id = p.id
      LEFT JOIN (
        SELECT pv.product_id,
               SUM(
                 CASE
                   WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${normalizedLookbackDays})
                   THEN oi.quantity * pv.units_per_variant
                   ELSE 0
                 END
               ) AS total_outbound_pieces,
               SUM(
                 CASE
                   WHEN o.order_placed_at <= NOW() - MAKE_INTERVAL(days => ${normalizedLookbackDays})
                    AND o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${normalizedLookbackDays * 2})
                   THEN oi.quantity * pv.units_per_variant
                   ELSE 0
                 END
               ) AS previous_outbound_pieces,
               COUNT(DISTINCT CASE
                 WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${normalizedLookbackDays})
                 THEN oi.order_id
                 ELSE NULL
               END) AS demand_order_count,
                COUNT(DISTINCT CASE
                  WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${normalizedLookbackDays})
                  THEN DATE(o.order_placed_at)
                  ELSE NULL
                END) AS demand_active_days,
                MAX(CASE
                  WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${normalizedLookbackDays})
                  THEN o.order_placed_at
                  ELSE NULL
                END) AS latest_demand_at,
                MAX(o.order_placed_at) AS latest_known_demand_at,
                SUM(
                  CASE
                    WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${normalizedLookbackDays})
                     AND GREATEST(
                       COALESCE(oi.total_price_cents, 0),
                       COALESCE(ool.total_price_cents, 0),
                       COALESCE(oi.paid_price_cents, 0) * oi.quantity,
                       COALESCE(ool.paid_price_cents, 0) * oi.quantity
                     ) > 0
                    THEN oi.quantity * pv.units_per_variant
                    ELSE 0
                  END
                ) AS paid_demand_pieces,
                SUM(
                  CASE
                    WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${normalizedLookbackDays})
                     AND GREATEST(
                       COALESCE(oi.total_price_cents, 0),
                       COALESCE(ool.total_price_cents, 0),
                       COALESCE(oi.paid_price_cents, 0) * oi.quantity,
                       COALESCE(ool.paid_price_cents, 0) * oi.quantity
                     ) <= 0
                    THEN oi.quantity * pv.units_per_variant
                    ELSE 0
                  END
                ) AS zero_revenue_demand_pieces,
                SUM(
                  CASE
                    WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${normalizedLookbackDays})
                     AND COALESCE(ool.coupon_discount_cents, 0) > 0
                    THEN oi.quantity * pv.units_per_variant
                    ELSE 0
                  END
                ) AS coupon_discount_demand_pieces,
                SUM(
                  CASE
                    WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${shortWindowDays})
                    THEN oi.quantity * pv.units_per_variant
                    ELSE 0
                  END
                ) AS short_outbound_pieces,
                SUM(
                  CASE
                    WHEN o.order_placed_at <= NOW() - MAKE_INTERVAL(days => ${shortWindowDays})
                     AND o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${shortWindowDays * 2})
                    THEN oi.quantity * pv.units_per_variant
                    ELSE 0
                  END
                ) AS previous_short_outbound_pieces,
                COUNT(DISTINCT CASE
                  WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${shortWindowDays})
                  THEN oi.order_id
                  ELSE NULL
                END) AS short_demand_order_count,
                COUNT(DISTINCT CASE
                  WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${shortWindowDays})
                  THEN DATE(o.order_placed_at)
                  ELSE NULL
                END) AS short_demand_active_days,
                MAX(CASE
                  WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${shortWindowDays})
                  THEN o.order_placed_at
                  ELSE NULL
                END) AS short_latest_demand_at,
                SUM(
                  CASE
                    WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${longWindowDays})
                    THEN oi.quantity * pv.units_per_variant
                    ELSE 0
                  END
                ) AS long_outbound_pieces,
                SUM(
                  CASE
                    WHEN o.order_placed_at <= NOW() - MAKE_INTERVAL(days => ${longWindowDays})
                     AND o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${longWindowDays * 2})
                    THEN oi.quantity * pv.units_per_variant
                    ELSE 0
                  END
                ) AS previous_long_outbound_pieces,
                COUNT(DISTINCT CASE
                  WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${longWindowDays})
                  THEN oi.order_id
                  ELSE NULL
                END) AS long_demand_order_count,
                COUNT(DISTINCT CASE
                  WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${longWindowDays})
                  THEN DATE(o.order_placed_at)
                  ELSE NULL
                END) AS long_demand_active_days,
                MAX(CASE
                  WHEN o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${longWindowDays})
                  THEN o.order_placed_at
                  ELSE NULL
                END) AS long_latest_demand_at,
                SUM(
                  CASE
                    WHEN o.order_placed_at <= NOW() - INTERVAL '1 year'
                     AND o.order_placed_at > NOW() - INTERVAL '1 year' - MAKE_INTERVAL(days => ${seasonalWindowDays})
                    THEN oi.quantity * pv.units_per_variant
                    ELSE 0
                  END
                ) AS seasonal_outbound_pieces,
                SUM(
                  CASE
                    WHEN o.order_placed_at <= NOW() - INTERVAL '1 year' - MAKE_INTERVAL(days => ${seasonalWindowDays})
                     AND o.order_placed_at > NOW() - INTERVAL '1 year' - MAKE_INTERVAL(days => ${seasonalWindowDays * 2})
                    THEN oi.quantity * pv.units_per_variant
                    ELSE 0
                  END
                ) AS previous_seasonal_outbound_pieces,
                COUNT(DISTINCT CASE
                  WHEN o.order_placed_at <= NOW() - INTERVAL '1 year'
                   AND o.order_placed_at > NOW() - INTERVAL '1 year' - MAKE_INTERVAL(days => ${seasonalWindowDays})
                  THEN oi.order_id
                  ELSE NULL
                END) AS seasonal_demand_order_count,
                COUNT(DISTINCT CASE
                  WHEN o.order_placed_at <= NOW() - INTERVAL '1 year'
                   AND o.order_placed_at > NOW() - INTERVAL '1 year' - MAKE_INTERVAL(days => ${seasonalWindowDays})
                  THEN DATE(o.order_placed_at)
                  ELSE NULL
                END) AS seasonal_demand_active_days,
                MAX(CASE
                  WHEN o.order_placed_at <= NOW() - INTERVAL '1 year'
                   AND o.order_placed_at > NOW() - INTERVAL '1 year' - MAKE_INTERVAL(days => ${seasonalWindowDays})
                  THEN o.order_placed_at
                  ELSE NULL
                END) AS seasonal_latest_demand_at
        FROM wms.order_items oi
        LEFT JOIN oms.oms_order_lines ool ON ool.id = oi.oms_order_line_id
        JOIN wms.orders o ON o.id = oi.order_id
        JOIN catalog.product_variants pv ON pv.sku = oi.sku AND pv.is_active = true
        WHERE o.cancelled_at IS NULL
          AND o.warehouse_status != 'cancelled'
          AND oi.status != 'cancelled'
          AND COALESCE(oi.requires_shipping, 1) = 1
          AND o.order_placed_at > NOW() - MAKE_INTERVAL(days => ${demandScanWindowDays})
        GROUP BY pv.product_id
      ) vel ON vel.product_id = p.id
      LEFT JOIN LATERAL (
        -- A tied level is unresolved, never a default chosen by row order.
        -- MIN is used for identity and pack fields only for a singleton set.
        SELECT
          CASE WHEN COUNT(*) = 1 THEN MIN(pv.id) END AS variant_id,
          CASE WHEN COUNT(*) = 1 THEN MIN(pv.units_per_variant) END AS units_per_variant,
          CASE WHEN COUNT(*) = 1 THEN MIN(pv.sku) END AS sku,
          MAX(pv.hierarchy_level) AS hierarchy_level,
          JSONB_BUILD_OBJECT(
            'version', 1,
            'highestHierarchyLevel', MAX(pv.hierarchy_level),
            'candidateCount', COUNT(*),
            'selectedVariantId', CASE WHEN COUNT(*) = 1 THEN MIN(pv.id) END
          ) AS receive_variant_selection
        FROM catalog.product_variants pv
        WHERE pv.product_id = p.id AND pv.is_active = true
          AND pv.hierarchy_level = (
            SELECT MAX(highest.hierarchy_level) FROM catalog.product_variants highest
            WHERE highest.product_id = p.id AND highest.is_active = true
          )
      ) order_uom ON true
      LEFT JOIN LATERAL (
        SELECT
          vp.id AS vendor_product_id,
          vp.vendor_id,
          v.name AS vendor_name,
          v.currency, v.minimum_order_cents, v.free_freight_threshold_cents,
          vp.unit_cost_cents,
          vp.unit_cost_mills,
          vp.pricing_basis,
          vp.purchase_uom,
          vp.quoted_unit_cost_mills,
          vp.pieces_per_purchase_uom,
          vp.pack_size,
          vp.moq,
          vp.quote_reference,
          vp.quoted_at,
          vp.quoted_at::date::text AS quoted_at_date,
          vp.quote_valid_until,
          vp.last_cost_mills,
          vp.last_cost_cents,
          vp.last_purchased_at,
          vp.updated_at,
          vp.lead_time_days,
          vp.product_variant_id
        FROM procurement.vendor_products vp
        JOIN procurement.vendors v ON v.id = vp.vendor_id
        WHERE vp.product_id = p.id
          AND vp.is_preferred = 1
          AND vp.is_active = 1
          AND v.active = 1
          AND (
            vp.product_variant_id = order_uom.variant_id
            OR vp.product_variant_id IS NULL
          )
        ORDER BY
          CASE
            WHEN vp.product_variant_id = order_uom.variant_id THEN 0
            WHEN vp.product_variant_id IS NULL THEN 1
            ELSE 2
          END,
          vp.id
        LIMIT 1
      ) preferred_vendor ON true
      LEFT JOIN (
        SELECT
          contribution.product_id,
          SUM(contribution.weighted_pieces) AS weighted_pieces,
          SUM(contribution.expected_pieces) AS raw_pieces,
          COUNT(DISTINCT contribution.demand_event_id) AS event_count,
          JSONB_AGG(
            JSONB_BUILD_OBJECT(
              'productId', contribution.product_id,
              'productVariantId', contribution.product_variant_id,
              'demandEventId', contribution.demand_event_id,
              'demandEventLineId', contribution.demand_event_line_id,
              'eventName', contribution.event_name,
              'eventType', contribution.event_type,
              'eventStatus', contribution.event_status,
              'eventStartDate', contribution.event_start_date,
              'eventEndDate', contribution.event_end_date,
              'planningAsOfDate', contribution.planning_as_of_date,
              'expectedPieces', contribution.expected_pieces,
              'confidence', contribution.confidence,
              'confidenceWeightPercent', contribution.confidence_weight_percent,
              'weightedPieces', contribution.weighted_pieces,
              'eventUpdatedAt', contribution.event_updated_at,
              'lineUpdatedAt', contribution.line_updated_at
            )
            ORDER BY
              contribution.event_start_date,
              contribution.demand_event_id,
              contribution.demand_event_line_id
          ) AS contributions
        FROM (
          SELECT
            del.product_id,
            del.product_variant_id,
            de.id AS demand_event_id,
            del.id AS demand_event_line_id,
            de.name AS event_name,
            de.event_type,
            de.status AS event_status,
            de.start_date AS event_start_date,
            de.end_date AS event_end_date,
            CURRENT_DATE AS planning_as_of_date,
            del.expected_pieces,
            del.confidence,
            CASE del.confidence
              WHEN 'high'   THEN ${forecastPolicy.forwardDemandConfidenceWeights.high}
              WHEN 'medium' THEN ${forecastPolicy.forwardDemandConfidenceWeights.medium}
              WHEN 'low'    THEN ${forecastPolicy.forwardDemandConfidenceWeights.low}
              ELSE 0
            END AS confidence_weight_percent,
            (
              del.expected_pieces::bigint
              * CASE del.confidence
                  WHEN 'high'   THEN ${forecastPolicy.forwardDemandConfidenceWeights.high}
                  WHEN 'medium' THEN ${forecastPolicy.forwardDemandConfidenceWeights.medium}
                  WHEN 'low'    THEN ${forecastPolicy.forwardDemandConfidenceWeights.low}
                  ELSE 0
                END::bigint
              + 99
            ) / 100 AS weighted_pieces,
            de.updated_at AS event_updated_at,
            del.updated_at AS line_updated_at
          FROM procurement.demand_event_lines del
          JOIN procurement.demand_events de ON de.id = del.demand_event_id
          WHERE ${forecastPolicy.forwardDemandEnabled}
            AND de.status IN ('planned', 'active')
            AND de.start_date <= CURRENT_DATE + MAKE_INTERVAL(days => ${forecastPolicy.forwardDemandHorizonDays})
            AND (de.end_date IS NULL OR de.end_date >= CURRENT_DATE)
        ) contribution
        GROUP BY contribution.product_id
      ) fwd ON fwd.product_id = p.id
      LEFT JOIN (
        -- Product-line names for cockpit grouping/filtering. Inactive lines are
        -- excluded so retired groupings do not resurface as filter facets.
        SELECT plp.product_id,
               ARRAY_AGG(pl.name ORDER BY pl.sort_order, pl.name) AS product_line_names
        FROM catalog.product_line_products plp
        JOIN catalog.product_lines pl ON pl.id = plp.product_line_id
        WHERE pl.is_active = true
        GROUP BY plp.product_id
      ) pl_agg ON pl_agg.product_id = p.id
      WHERE p.is_active = true
      ORDER BY p.sku, p.name
    `);
      return attachSupplierSourcingCandidates(tx, rows.rows as unknown as PurchasingRecommendationRawRow[]);
    });
  },

  async getOrderProfitabilityReport(limit: number, offset: number): Promise<any[]> {
    // Boundary note: read-only reporting query that intentionally crosses OMS/WMS/Procurement
    // boundaries by joining orders, order_items, order_item_costs, and return_cost_allocations.
    // Excludes cancelled orders and unpicked orders that have no recorded FIFO COGS yet so
    // unshipped orders never masquerade as 100% margin.
    const rcaRegRes = await db.execute(sql`SELECT to_regclass('inventory.return_cost_allocations') AS reg`);
    const hasReturnAllocations = Boolean((rcaRegRes.rows[0] as { reg?: string | null } | undefined)?.reg);
    const returnDeductionJoin = hasReturnAllocations
      ? sql`
      LEFT JOIN (
        SELECT
          rca.order_item_id,
          SUM(COALESCE(rca.product_cost_mills, 0) + COALESCE(rca.packaging_cost_mills, 0) + COALESCE(rca.landed_cost_mills, 0)) AS return_cogs_mills
        FROM inventory.return_cost_allocations rca
        LEFT JOIN inventory.inventory_transactions it ON it.id = rca.inventory_transaction_id
        WHERE COALESCE(it.transaction_type, 'return') <> 'return_quarantine'
          AND (
            to_regclass('oms.return_lines') IS NULL
            OR rca.return_line_id IS NULL
            OR NOT EXISTS (
              SELECT 1 FROM oms.return_lines rl
              WHERE rl.id = rca.return_line_id
                AND COALESCE(rl.disposition, '') IN ('quarantine', 'scrap', 'dispose', 'damaged', 'defective')
            )
          )
        GROUP BY rca.order_item_id
      ) rca_agg ON rca_agg.order_item_id = oi.id`
      : sql``;
    const lineCogsExpr = hasReturnAllocations
      ? sql`GREATEST(0, ROUND((COALESCE(oic_agg.cogs_mills, 0) - COALESCE(rca_agg.return_cogs_mills, 0))::numeric / 100, 0))::bigint`
      : sql`GREATEST(0, ROUND(COALESCE(oic_agg.cogs_mills, 0)::numeric / 100, 0))::bigint`;

    const rows = await db.execute(sql`
      SELECT
        o.id AS order_id,
        o.order_number,
        o.customer_name,
        o.order_placed_at,
        o.warehouse_status,
        COALESCE(SUM(oi.total_price_cents), 0) AS revenue_cents,
        COALESCE(SUM(${lineCogsExpr}), 0) AS cogs_cents,
        COALESCE(SUM(oi.total_price_cents), 0) - COALESCE(SUM(${lineCogsExpr}), 0) AS profit_cents,
        CASE WHEN SUM(oi.total_price_cents) > 0
          THEN ROUND((SUM(oi.total_price_cents) - COALESCE(SUM(${lineCogsExpr}), 0))::numeric / SUM(oi.total_price_cents) * 100, 2)
          ELSE 0
        END AS margin_percent,
        COUNT(DISTINCT oi.id) AS line_count
      FROM wms.orders o
      JOIN wms.order_items oi ON oi.order_id = o.id
      LEFT JOIN (
        SELECT
          order_item_id,
          SUM(COALESCE(total_cost_mills, total_cost_cents::bigint * 100)) AS cogs_mills,
          COUNT(*) > 0 AS has_cogs
        FROM oms.order_item_costs
        GROUP BY order_item_id
      ) oic_agg ON oic_agg.order_item_id = oi.id
      ${returnDeductionJoin}
      WHERE oi.total_price_cents IS NOT NULL
        AND COALESCE(o.warehouse_status, '') NOT IN ('cancelled', 'canceled')
      GROUP BY o.id, o.order_number, o.customer_name, o.order_placed_at, o.warehouse_status
      HAVING BOOL_OR(COALESCE(oic_agg.has_cogs, false))
          OR COALESCE(o.warehouse_status, '') IN ('picked', 'packed', 'ready_to_ship', 'shipped', 'delivered', 'completed')
      ORDER BY o.order_placed_at DESC NULLS LAST
      LIMIT ${limit} OFFSET ${offset}
    `);
    return rows.rows as any[];
  },

  async getProductProfitabilityReport(limit: number, offset: number): Promise<any[]> {
    // Boundary note: read-only reporting query that intentionally crosses OMS/WMS/Procurement
    // boundaries. Joins product_variants, order_items, orders, and FIFO order_item_costs.
    const rcaRegRes = await db.execute(sql`SELECT to_regclass('inventory.return_cost_allocations') AS reg`);
    const hasReturnAllocations = Boolean((rcaRegRes.rows[0] as { reg?: string | null } | undefined)?.reg);
    const returnDeductionJoin = hasReturnAllocations
      ? sql`
      LEFT JOIN (
        SELECT
          rca.order_item_id,
          SUM(COALESCE(rca.product_cost_mills, 0) + COALESCE(rca.packaging_cost_mills, 0) + COALESCE(rca.landed_cost_mills, 0)) AS return_cogs_mills
        FROM inventory.return_cost_allocations rca
        LEFT JOIN inventory.inventory_transactions it ON it.id = rca.inventory_transaction_id
        WHERE COALESCE(it.transaction_type, 'return') <> 'return_quarantine'
          AND (
            to_regclass('oms.return_lines') IS NULL
            OR rca.return_line_id IS NULL
            OR NOT EXISTS (
              SELECT 1 FROM oms.return_lines rl
              WHERE rl.id = rca.return_line_id
                AND COALESCE(rl.disposition, '') IN ('quarantine', 'scrap', 'dispose', 'damaged', 'defective')
            )
          )
        GROUP BY rca.order_item_id
      ) rca_agg ON rca_agg.order_item_id = oi.id`
      : sql``;
    const lineCogsExpr = hasReturnAllocations
      ? sql`GREATEST(0, ROUND((COALESCE(oic_agg.cogs_mills, 0) - COALESCE(rca_agg.return_cogs_mills, 0))::numeric / 100, 0))::bigint`
      : sql`GREATEST(0, ROUND(COALESCE(oic_agg.cogs_mills, 0)::numeric / 100, 0))::bigint`;

    const rows = await db.execute(sql`
      SELECT
        pv.id AS product_variant_id,
        pv.sku,
        p.title AS product_name,
        SUM(oi.quantity) AS units_sold,
        COALESCE(SUM(oi.total_price_cents), 0) AS revenue_cents,
        COALESCE(SUM(${lineCogsExpr}), 0) AS cogs_cents,
        COALESCE(SUM(oi.total_price_cents), 0) - COALESCE(SUM(${lineCogsExpr}), 0) AS profit_cents,
        CASE WHEN SUM(oi.total_price_cents) > 0
          THEN ROUND((SUM(oi.total_price_cents) - COALESCE(SUM(${lineCogsExpr}), 0))::numeric / SUM(oi.total_price_cents) * 100, 2)
          ELSE 0
        END AS margin_percent,
        pv.last_cost_cents,
        pv.avg_cost_cents,
        pv.last_cost_mills,
        pv.avg_cost_mills
      FROM wms.order_items oi
      JOIN wms.orders o ON o.id = oi.order_id
      JOIN catalog.product_variants pv ON UPPER(pv.sku) = UPPER(oi.sku)
      JOIN catalog.products p ON p.id = pv.product_id
      LEFT JOIN (
        SELECT
          order_item_id,
          SUM(COALESCE(total_cost_mills, total_cost_cents::bigint * 100)) AS cogs_mills,
          COUNT(*) > 0 AS has_cogs
        FROM oms.order_item_costs
        GROUP BY order_item_id
      ) oic_agg ON oic_agg.order_item_id = oi.id
      ${returnDeductionJoin}
      WHERE oi.total_price_cents IS NOT NULL
        AND COALESCE(o.warehouse_status, '') NOT IN ('cancelled', 'canceled')
        AND (
          COALESCE(oic_agg.has_cogs, false)
          OR COALESCE(o.warehouse_status, '') IN ('picked', 'packed', 'ready_to_ship', 'shipped', 'delivered', 'completed')
        )
      GROUP BY pv.id, pv.sku, p.title, pv.last_cost_cents, pv.avg_cost_cents, pv.last_cost_mills, pv.avg_cost_mills
      ORDER BY profit_cents DESC
      LIMIT ${limit} OFFSET ${offset}
    `);
    return rows.rows as any[];
  },

  async getVendorSpendReport(): Promise<any[]> {
    const rows = await db.execute(sql`
      SELECT
        v.id AS vendor_id,
        v.name AS vendor_name,
        COUNT(DISTINCT po.id) AS po_count,
        SUM(po.total_cents) AS total_spend_cents,
        SUM(CASE WHEN po.status = 'closed' THEN po.total_cents ELSE 0 END) AS closed_spend_cents,
        SUM(CASE WHEN po.status = ANY(${sql.param(RECEIVABLE_PO_STATUSES)}::varchar[]) THEN po.total_cents ELSE 0 END) AS open_spend_cents,
        MIN(po.order_date) AS first_po_date,
        MAX(po.order_date) AS last_po_date
      FROM procurement.purchase_orders po
      JOIN procurement.vendors v ON v.id = po.vendor_id
      WHERE po.status NOT IN ('cancelled', 'draft')
      GROUP BY v.id, v.name
      ORDER BY total_spend_cents DESC
    `);
    return rows.rows as any[];
  },

  async getCostVarianceReport(): Promise<any[]> {
    const rows = await db.execute(sql`
      SELECT
        pr.id,
        po.po_number,
        v.name AS vendor_name,
        pol.sku,
        pol.product_name,
        pr.po_unit_cost_cents,
        pr.actual_unit_cost_cents,
        pr.variance_cents,
        pr.qty_received,
        CASE WHEN pr.po_unit_cost_cents > 0
          THEN ROUND((pr.variance_cents::numeric / pr.po_unit_cost_cents) * 100, 2)
          ELSE 0
        END AS variance_percent,
        pr.created_at
      FROM procurement.po_receipts pr
      JOIN procurement.purchase_orders po ON po.id = pr.purchase_order_id
      JOIN procurement.purchase_order_lines pol ON pol.id = pr.purchase_order_line_id
      JOIN procurement.vendors v ON v.id = po.vendor_id
      WHERE pr.variance_cents IS NOT NULL AND pr.variance_cents != 0
      ORDER BY ABS(pr.variance_cents) DESC
      LIMIT 100
    `);
    return rows.rows as any[];
  },

  async getOpenPoSummaryReport(): Promise<any[]> {
    const rows = await db.execute(sql`
      SELECT
        po.status,
        COUNT(*) AS po_count,
        SUM(po.total_cents) AS total_value_cents,
        SUM(po.line_count) AS total_lines,
        MIN(po.expected_delivery_date) AS earliest_delivery,
        MAX(po.expected_delivery_date) AS latest_delivery
      FROM procurement.purchase_orders po
      WHERE po.status = ANY(${sql.param(["draft", "pending_approval", ...OPEN_COMMITTED_PO_STATUSES])}::varchar[])
      GROUP BY po.status
      ORDER BY
        CASE po.status
          WHEN 'draft' THEN 1
          WHEN 'pending_approval' THEN 2
          WHEN 'approved' THEN 3
          WHEN 'placed' THEN 4
          WHEN 'sent' THEN 5
          WHEN 'acknowledged' THEN 6
          WHEN 'partially_received' THEN 7
        END
    `);
    return rows.rows as any[];
  },

  async getPoAgingReport(): Promise<any[]> {
    const rows = await db.execute(sql`
      SELECT
        po.id,
        po.po_number,
        v.name AS vendor_name,
        po.status,
        po.total_cents,
        po.order_date,
        po.expected_delivery_date,
        EXTRACT(DAY FROM (NOW() - po.order_date))::integer AS days_open,
        CASE
          WHEN po.expected_delivery_date < NOW() THEN 'overdue'
          WHEN po.expected_delivery_date < NOW() + INTERVAL '7 days' THEN 'due_soon'
          ELSE 'on_track'
        END AS delivery_status
      FROM procurement.purchase_orders po
      JOIN procurement.vendors v ON v.id = po.vendor_id
      WHERE po.status = ANY(${sql.param(RECEIVABLE_PO_STATUSES)}::varchar[])
        AND po.order_date IS NOT NULL
      ORDER BY po.order_date ASC
    `);
    return rows.rows as any[];
  },

  async getExpectedReceiptsReport(): Promise<any[]> {
    const rows = await db.execute(sql`
      SELECT
        po.id AS purchase_order_id,
        po.po_number,
        v.name AS vendor_name,
        po.status,
        po.expected_delivery_date,
        po.confirmed_delivery_date,
        COALESCE(po.confirmed_delivery_date, po.expected_delivery_date) AS eta,
        pol.order_qty, COALESCE(pol.received_qty, 0) AS received_qty,
        COALESCE(pol.cancelled_qty, 0) AS cancelled_qty, pol.total_product_cost_cents
      FROM procurement.purchase_orders po
      JOIN procurement.vendors v ON v.id = po.vendor_id
      JOIN procurement.purchase_order_lines pol ON pol.purchase_order_id = po.id
        AND pol.status IN ('open', 'partially_received')
        AND pol.line_type = 'product'
      WHERE po.status = ANY(${sql.param(RECEIVABLE_PO_STATUSES)}::varchar[])
      ORDER BY COALESCE(po.confirmed_delivery_date, po.expected_delivery_date) ASC NULLS LAST, po.id, pol.id
    `);
    return projectExpectedReceipts(rows.rows);
  },

  // ===== PURCHASING DASHBOARD METHODS =====

  async getReorderExclusionRules(): Promise<any[]> {
    return await db.select().from(reorderExclusionRules).orderBy(asc(reorderExclusionRules.field));
  },

  async createReorderExclusionRule(data: { field: string; value: string; createdBy?: string }): Promise<any> {
    const [rule] = await db.insert(reorderExclusionRules).values({
      field: data.field,
      value: data.value,
      createdBy: data.createdBy,
    }).returning();
    return rule;
  },

  async deleteReorderExclusionRule(id: number): Promise<boolean> {
    const result = await db.delete(reorderExclusionRules).where(eq(reorderExclusionRules.id, id));
    return (result.rowCount ?? 0) > 0;
  },

  async getExclusionRuleMatchCount(field: string, value: string): Promise<number> {
    let condition: any;
    switch (field) {
      case "category":
        condition = sql`LOWER(${products.category}) = LOWER(${value})`;
        break;
      case "brand":
        condition = sql`LOWER(${products.brand}) = LOWER(${value})`;
        break;
      case "product_type":
        condition = sql`LOWER(${products.productType}) = LOWER(${value})`;
        break;
      case "sku_prefix":
        condition = sql`${products.sku} ILIKE ${value + "%"}`;
        break;
      case "sku_exact":
        condition = sql`LOWER(${products.sku}) = LOWER(${value})`;
        break;
      case "tag":
        condition = sql`${products.tags} @> jsonb_build_array(${value})`;
        break;
      default:
        return 0;
    }
    const rows = await db.execute(sql`
      SELECT COUNT(*)::int AS cnt FROM ${products}
      WHERE ${products.isActive} = true AND ${condition}
    `);
    return Number((rows.rows as any[])[0]?.cnt || 0);
  },

  async getTotalExcludedProducts(): Promise<number> {
    const rules = await db.select().from(reorderExclusionRules);
    if (rules.length === 0) {
      const rows = await db.execute(sql`
        SELECT COUNT(*)::int AS cnt FROM ${products}
        WHERE ${products.isActive} = true AND ${products.reorderExcluded} = true
      `);
      return Number((rows.rows as any[])[0]?.cnt || 0);
    }

    // Build exclusion conditions from rules
    const conditions = rules.map((r: any) => {
      switch (r.field) {
        case "category": return sql`LOWER(${products.category}) = LOWER(${r.value})`;
        case "brand": return sql`LOWER(${products.brand}) = LOWER(${r.value})`;
        case "product_type": return sql`LOWER(${products.productType}) = LOWER(${r.value})`;
        case "sku_prefix": return sql`${products.sku} ILIKE ${r.value + "%"}`;
        case "sku_exact": return sql`LOWER(${products.sku}) = LOWER(${r.value})`;
        case "tag": return sql`${products.tags} @> jsonb_build_array(${r.value})`;
        default: return sql`false`;
      }
    });

    const combinedCondition = conditions.length === 1 ? conditions[0] : sql`(${sql.join(conditions, sql` OR `)})`;

    const rows = await db.execute(sql`
      SELECT COUNT(DISTINCT ${products.id})::int AS cnt FROM ${products}
      WHERE ${products.isActive} = true
        AND (${products.reorderExcluded} = true OR ${combinedCondition})
    `);
    return Number((rows.rows as any[])[0]?.cnt || 0);
  },

  async setProductReorderExcluded(productId: number, excluded: boolean): Promise<void> {
    await setProductReorderExcludedInCatalog(db, productId, excluded);
  },

  async getLatestAutoDraftRun(): Promise<any | undefined> {
    const [run] = await db.select().from(autoDraftRuns).orderBy(desc(autoDraftRuns.runAt)).limit(1);
    return run;
  },

  async getRecentAutoDraftRuns(limit: number = 10): Promise<any[]> {
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
    return await db.select()
      .from(autoDraftRuns)
      .orderBy(desc(autoDraftRuns.runAt))
      .limit(safeLimit);
  },

  async getRecentRecommendationDecisions(limit: number = 25): Promise<any[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    return await db.select()
      .from(purchasingRecommendationDecisions)
      .orderBy(desc(purchasingRecommendationDecisions.decidedAt))
      .limit(safeLimit);
  },

  async getLatestRecommendationDecisions(recommendationIds: string[], kinds: string[] = []): Promise<any[]> {
    const uniqueIds = Array.from(new Set(recommendationIds.map((id) => String(id).trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return [];

    const conditions = [inArray(purchasingRecommendationDecisions.recommendationId, uniqueIds)];
    const uniqueKinds = Array.from(new Set(kinds.map((kind) => String(kind).trim()).filter(Boolean)));
    if (uniqueKinds.length > 0) {
      conditions.push(inArray(purchasingRecommendationDecisions.kind, uniqueKinds));
    }

    return await db.select()
      .from(purchasingRecommendationDecisions)
      .where(and(...conditions))
      .orderBy(desc(purchasingRecommendationDecisions.decidedAt));
  },

  async getLatestRecommendationDecisionsByDecision(decision: string, limit: number = 25): Promise<any[]> {
    const safeDecision = String(decision ?? "").trim();
    if (!safeDecision) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));

    const result = await db.execute(sql`
      WITH latest_decisions AS (
        SELECT DISTINCT ON (recommendation_id, kind)
          id,
          recommendation_id AS "recommendationId",
          kind,
          decision,
          status,
          decision_reason AS "decisionReason",
          note,
          source,
          auto_draft_run_id AS "autoDraftRunId",
          product_id AS "productId",
          product_variant_id AS "productVariantId",
          vendor_id AS "vendorId",
          sku,
          product_name AS "productName",
          candidate_score AS "candidateScore",
          candidate_band AS "candidateBand",
          recommendation_snapshot AS "recommendationSnapshot",
          decided_by AS "decidedBy",
          decided_at AS "decidedAt",
          created_at AS "createdAt"
        FROM procurement.purchasing_recommendation_decisions
        WHERE status = 'active'
        ORDER BY recommendation_id, kind, decided_at DESC, id DESC
      )
      SELECT *
      FROM latest_decisions
      WHERE decision = ${safeDecision}
      ORDER BY "decidedAt" DESC, id DESC
      LIMIT ${safeLimit}
    `);

    return result.rows ?? [];
  },

  async createRecommendationDecision(data: any): Promise<any> {
    const [decision] = await db.insert(purchasingRecommendationDecisions).values(data).returning();
    return decision;
  },

  async getRecommendationPoHandoffForPo(purchaseOrderId: number): Promise<PurchasingRecommendationPoHandoff | undefined> {
    const [handoff] = await db.select()
      .from(purchasingRecommendationPoHandoffs)
      .where(eq(purchasingRecommendationPoHandoffs.purchaseOrderId, purchaseOrderId))
      .limit(1);
    return handoff;
  },

  async getRecommendationPoHandoffForLine(purchaseOrderLineId: number): Promise<PurchasingRecommendationPoHandoff | undefined> {
    const [handoff] = await db.select()
      .from(purchasingRecommendationPoHandoffs)
      .where(eq(purchasingRecommendationPoHandoffs.purchaseOrderLineId, purchaseOrderLineId))
      .limit(1);
    return handoff;
  },

  async getAutoDraftSettings(warehouseId?: number): Promise<any> {
    const rows = await db.transaction(async (tx) => {
      const settings = await getSettingsForWarehouse(warehouseId, tx);
      return tx.execute(sql`
      SELECT
        COALESCE(auto_draft_mode, 'draft_po') AS auto_draft_mode,
        COALESCE(auto_draft_approval_policy, 'high_confidence_only') AS auto_draft_approval_policy,
        COALESCE(auto_draft_include_order_soon, false) AS include_order_soon,
        COALESCE(auto_draft_skip_on_open_po, true) AS skip_on_open_po,
        COALESCE(auto_draft_skip_no_vendor, true) AS skip_no_vendor,
        COALESCE(recommendation_candidate_score_strong_threshold, 80) AS candidate_score_strong_threshold,
        COALESCE(recommendation_candidate_score_review_threshold, 60) AS candidate_score_review_threshold,
        COALESCE(velocity_lookback_days, 30) AS purchasing_forecast_standard_window_days,
        COALESCE(purchasing_forecast_method, 'weighted_blend_v1') AS purchasing_forecast_method,
        COALESCE(purchasing_forecast_short_window_days, 7) AS purchasing_forecast_short_window_days,
        COALESCE(purchasing_forecast_long_window_days, 90) AS purchasing_forecast_long_window_days,
        COALESCE(purchasing_forecast_seasonal_enabled, true) AS purchasing_forecast_seasonal_enabled,
        COALESCE(purchasing_forecast_seasonal_window_days, 30) AS purchasing_forecast_seasonal_window_days,
        COALESCE(purchasing_forecast_weight_short, 30) AS purchasing_forecast_weight_short,
        COALESCE(purchasing_forecast_weight_standard, 35) AS purchasing_forecast_weight_standard,
        COALESCE(purchasing_forecast_weight_long, 20) AS purchasing_forecast_weight_long,
        COALESCE(purchasing_forecast_weight_seasonal, 15) AS purchasing_forecast_weight_seasonal,
        COALESCE(purchasing_forward_demand_enabled, true) AS purchasing_forward_demand_enabled,
        COALESCE(purchasing_forward_demand_horizon_days, 90) AS purchasing_forward_demand_horizon_days,
        COALESCE(purchasing_forward_demand_high_weight, 100) AS purchasing_forward_demand_high_weight,
        COALESCE(purchasing_forward_demand_medium_weight, 70) AS purchasing_forward_demand_medium_weight,
        COALESCE(purchasing_forward_demand_low_weight, 40) AS purchasing_forward_demand_low_weight,
        COALESCE(purchasing_automation_min_order_count, 2) AS purchasing_automation_min_order_count,
        COALESCE(purchasing_automation_min_active_days, 2) AS purchasing_automation_min_active_days,
        COALESCE(rfq_draft_automation_mode, 'manual') AS rfq_draft_automation_mode,
        COALESCE(rfq_draft_minimum_confidence, 'high') AS rfq_draft_minimum_confidence,
        COALESCE(rfq_draft_require_trusted_forecast, TRUE) AS rfq_draft_require_trusted_forecast,
        COALESCE(rfq_draft_maximum_lines_per_run, 100) AS rfq_draft_maximum_lines_per_run,
        COALESCE(auto_draft_po_review_warning_days, 2) AS auto_draft_po_review_warning_days,
        COALESCE(auto_draft_po_review_critical_days, 5) AS auto_draft_po_review_critical_days,
        COALESCE(auto_draft_po_supplier_send_warning_days, 2) AS auto_draft_po_supplier_send_warning_days,
        COALESCE(auto_draft_po_supplier_send_critical_days, 5) AS auto_draft_po_supplier_send_critical_days,
        COALESCE(auto_draft_po_supplier_followup_warning_days, 7) AS auto_draft_po_supplier_followup_warning_days,
        COALESCE(auto_draft_po_supplier_followup_critical_days, 14) AS auto_draft_po_supplier_followup_critical_days,
        COALESCE(auto_draft_po_receiving_warning_days, 3) AS auto_draft_po_receiving_warning_days,
        COALESCE(auto_draft_po_receiving_critical_days, 10) AS auto_draft_po_receiving_critical_days,
        COALESCE(auto_draft_po_ap_closeout_warning_days, 7) AS auto_draft_po_ap_closeout_warning_days,
        COALESCE(auto_draft_po_ap_closeout_critical_days, 21) AS auto_draft_po_ap_closeout_critical_days,
        COALESCE(auto_draft_po_exception_warning_days, 1) AS auto_draft_po_exception_warning_days,
        COALESCE(auto_draft_po_exception_critical_days, 3) AS auto_draft_po_exception_critical_days,
        COALESCE(auto_draft_po_closeout_warning_days, 7) AS auto_draft_po_closeout_warning_days,
        COALESCE(auto_draft_po_closeout_critical_days, 14) AS auto_draft_po_closeout_critical_days
      FROM inventory.warehouse_settings
      WHERE id = ${settings?.id ?? null}
      `);
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    const row = (rows.rows as any[])[0];
    const planningPolicyRecord = await getPurchasePlanningPolicyService().read();
    return {
      planningPolicy: planningPolicyRecord.policy,
      planningPolicyRevision: planningPolicyRecord.revision,
      autoDraftMode: row?.auto_draft_mode === "review_only" ? "review_only" : "draft_po",
      approvalPolicy: row?.auto_draft_approval_policy === "high_confidence_and_strong_candidate"
        ? "high_confidence_and_strong_candidate"
        : "high_confidence_only",
      includeOrderSoon: row?.include_order_soon ?? false,
      skipOnOpenPo: row?.skip_on_open_po ?? true,
      skipNoVendor: row?.skip_no_vendor ?? true,
      candidateScoreStrongThreshold: row?.candidate_score_strong_threshold ?? 80,
      candidateScoreReviewThreshold: row?.candidate_score_review_threshold ?? 60,
      rfqDraftAutomationMode: row?.rfq_draft_automation_mode === "preferred_vendor" ? "preferred_vendor" : "manual",
      rfqDraftMinimumConfidence: row?.rfq_draft_minimum_confidence === "medium" ? "medium" : "high",
      rfqDraftRequireTrustedForecast: row?.rfq_draft_require_trusted_forecast ?? true,
      rfqDraftMaximumLinesPerRun: Math.min(500, Math.max(1, Number(row?.rfq_draft_maximum_lines_per_run ?? 100))),
      forecastPolicy: normalizePurchasingForecastPolicy({
        growthPercent: planningPolicyRecord.policy.growthPercent,
        replacementForecasts: planningPolicyRecord.policy.replacementForecasts,
        method: row?.purchasing_forecast_method,
        shortWindowDays: row?.purchasing_forecast_short_window_days,
        standardWindowDays: row?.purchasing_forecast_standard_window_days,
        longWindowDays: row?.purchasing_forecast_long_window_days,
        seasonalEnabled: row?.purchasing_forecast_seasonal_enabled,
        seasonalWindowDays: row?.purchasing_forecast_seasonal_window_days,
        weights: {
          short: row?.purchasing_forecast_weight_short,
          standard: row?.purchasing_forecast_weight_standard,
          long: row?.purchasing_forecast_weight_long,
          seasonal: row?.purchasing_forecast_weight_seasonal,
        },
        forwardDemandEnabled: row?.purchasing_forward_demand_enabled,
        forwardDemandHorizonDays: row?.purchasing_forward_demand_horizon_days,
        forwardDemandConfidenceWeights: {
          high: row?.purchasing_forward_demand_high_weight,
          medium: row?.purchasing_forward_demand_medium_weight,
          low: row?.purchasing_forward_demand_low_weight,
        },
        automationMinimumOrderCount: row?.purchasing_automation_min_order_count,
        automationMinimumActiveDays: row?.purchasing_automation_min_active_days,
      }),
      stalePoThresholds: {
        reviewPendingWarningDays: row?.auto_draft_po_review_warning_days ?? 2,
        reviewPendingCriticalDays: row?.auto_draft_po_review_critical_days ?? 5,
        supplierSendWarningDays: row?.auto_draft_po_supplier_send_warning_days ?? 2,
        supplierSendCriticalDays: row?.auto_draft_po_supplier_send_critical_days ?? 5,
        supplierFollowupWarningDays: row?.auto_draft_po_supplier_followup_warning_days ?? 7,
        supplierFollowupCriticalDays: row?.auto_draft_po_supplier_followup_critical_days ?? 14,
        receivingWarningDays: row?.auto_draft_po_receiving_warning_days ?? 3,
        receivingCriticalDays: row?.auto_draft_po_receiving_critical_days ?? 10,
        apCloseoutWarningDays: row?.auto_draft_po_ap_closeout_warning_days ?? 7,
        apCloseoutCriticalDays: row?.auto_draft_po_ap_closeout_critical_days ?? 21,
        exceptionBlockedWarningDays: row?.auto_draft_po_exception_warning_days ?? 1,
        exceptionBlockedCriticalDays: row?.auto_draft_po_exception_critical_days ?? 3,
        closeoutWarningDays: row?.auto_draft_po_closeout_warning_days ?? 7,
        closeoutCriticalDays: row?.auto_draft_po_closeout_critical_days ?? 14,
      },
    };
  },

  async updateAutoDraftSettings(warehouseId: number | undefined, settings: any): Promise<void> {
    const autoDraftMode =
      settings.autoDraftMode === "review_only" || settings.autoDraftMode === "draft_po"
        ? settings.autoDraftMode
        : null;
    const approvalPolicy =
      settings.approvalPolicy === "high_confidence_only" || settings.approvalPolicy === "high_confidence_and_strong_candidate"
        ? settings.approvalPolicy
        : null;
    const forecastPolicy = settings.forecastPolicy
      ? normalizePurchasingForecastPolicy(settings.forecastPolicy)
      : null;
    const rfqDraftAutomationMode = settings.rfqDraftAutomationMode === "preferred_vendor"
      ? "preferred_vendor"
      : settings.rfqDraftAutomationMode === "manual" ? "manual" : null;
    const rfqDraftMinimumConfidence = settings.rfqDraftMinimumConfidence === "medium"
      ? "medium"
      : settings.rfqDraftMinimumConfidence === "high" ? "high" : null;
    const rfqDraftMaximumLinesPerRun = Number.isSafeInteger(settings.rfqDraftMaximumLinesPerRun)
      && settings.rfqDraftMaximumLinesPerRun >= 1
      && settings.rfqDraftMaximumLinesPerRun <= 500
      ? settings.rfqDraftMaximumLinesPerRun
      : null;
    // Resolve and update one canonical row in the same snapshot. Concurrent
    // changes to that row must serialize or fail, never retarget the write.
    await db.transaction(async (tx) => {
      const target = await getSettingsForWarehouse(warehouseId, tx);
      if (!target) return;
      await updateWarehouseAutoDraftAndForecastSettingsInTx(tx, {
        targetId: target.id,
        autoDraftMode,
        approvalPolicy,
        includeOrderSoon: settings.includeOrderSoon ?? null,
        skipOnOpenPo: settings.skipOnOpenPo ?? null,
        skipNoVendor: settings.skipNoVendor ?? null,
        candidateScoreStrongThreshold: settings.candidateScoreStrongThreshold ?? null,
        candidateScoreReviewThreshold: settings.candidateScoreReviewThreshold ?? null,
        standardWindowDays: forecastPolicy?.standardWindowDays ?? null,
        forecastMethod: forecastPolicy?.method ?? null,
        shortWindowDays: forecastPolicy?.shortWindowDays ?? null,
        longWindowDays: forecastPolicy?.longWindowDays ?? null,
        seasonalEnabled: forecastPolicy?.seasonalEnabled ?? null,
        seasonalWindowDays: forecastPolicy?.seasonalWindowDays ?? null,
        weightShort: forecastPolicy?.weights.short ?? null,
        weightStandard: forecastPolicy?.weights.standard ?? null,
        weightLong: forecastPolicy?.weights.long ?? null,
        weightSeasonal: forecastPolicy?.weights.seasonal ?? null,
        forwardDemandEnabled: forecastPolicy?.forwardDemandEnabled ?? null,
        forwardDemandHorizonDays: forecastPolicy?.forwardDemandHorizonDays ?? null,
        forwardDemandHighWeight: forecastPolicy?.forwardDemandConfidenceWeights.high ?? null,
        forwardDemandMediumWeight: forecastPolicy?.forwardDemandConfidenceWeights.medium ?? null,
        forwardDemandLowWeight: forecastPolicy?.forwardDemandConfidenceWeights.low ?? null,
        automationMinimumOrderCount: forecastPolicy?.automationMinimumOrderCount ?? null,
        automationMinimumActiveDays: forecastPolicy?.automationMinimumActiveDays ?? null,
        rfqDraftAutomationMode,
        rfqDraftMinimumConfidence,
        rfqDraftRequireTrustedForecast: settings.rfqDraftRequireTrustedForecast ?? null,
        rfqDraftMaximumLinesPerRun,
        reviewPendingWarningDays: settings.stalePoThresholds?.reviewPendingWarningDays ?? null,
        reviewPendingCriticalDays: settings.stalePoThresholds?.reviewPendingCriticalDays ?? null,
        supplierSendWarningDays: settings.stalePoThresholds?.supplierSendWarningDays ?? null,
        supplierSendCriticalDays: settings.stalePoThresholds?.supplierSendCriticalDays ?? null,
        supplierFollowupWarningDays: settings.stalePoThresholds?.supplierFollowupWarningDays ?? null,
        supplierFollowupCriticalDays: settings.stalePoThresholds?.supplierFollowupCriticalDays ?? null,
        receivingWarningDays: settings.stalePoThresholds?.receivingWarningDays ?? null,
        receivingCriticalDays: settings.stalePoThresholds?.receivingCriticalDays ?? null,
        apCloseoutWarningDays: settings.stalePoThresholds?.apCloseoutWarningDays ?? null,
        apCloseoutCriticalDays: settings.stalePoThresholds?.apCloseoutCriticalDays ?? null,
        exceptionBlockedWarningDays: settings.stalePoThresholds?.exceptionBlockedWarningDays ?? null,
        exceptionBlockedCriticalDays: settings.stalePoThresholds?.exceptionBlockedCriticalDays ?? null,
        closeoutWarningDays: settings.stalePoThresholds?.closeoutWarningDays ?? null,
        closeoutCriticalDays: settings.stalePoThresholds?.closeoutCriticalDays ?? null,
      });
    }, { isolationLevel: "repeatable read" });
  },

  async getDashboardData(lookbackDays: number): Promise<any> {
    // Get reorder analysis data with exclusion filtering
    const [rawRows, autoDraftSettings] = await Promise.all([
      this.getReorderAnalysisData(lookbackDays),
      this.getAutoDraftSettings(),
    ]);

    // Get exclusion rules to filter out
    const rules = await db.select().from(reorderExclusionRules);

    // Global defaults for lead time / safety stock. Used as a fallback when
    // a product has no explicit per-product value set. Hierarchy:
    //   1. vendor_products.leadTimeDays  (per-vendor-per-product; most specific)
    //   2. products.leadTimeDays          (per-product)
    //   3. echelon_settings.default_lead_time_days   (global fallback)
    //   4. hardcoded 14 / 7 (last resort)
    const defaultsQuery = await db.execute(sql`
      SELECT key, value FROM warehouse.echelon_settings
      WHERE key IN ('default_lead_time_days','default_safety_stock_days')
    `);
    const defaultsMap = new Map<string, string>();
    for (const r of defaultsQuery.rows as any[]) defaultsMap.set(r.key, r.value);
    const defaultLeadTimeDays =
      Number.parseInt(defaultsMap.get("default_lead_time_days") ?? "14", 10) || 14;
    const defaultSafetyStockDays =
      Number.parseInt(defaultsMap.get("default_safety_stock_days") ?? "7", 10) || 7;

    // Enrich raw rows with product fields for exclusion check
    const enrichedRows = await db.execute(sql`
      SELECT p.id, p.category, p.brand, p.product_type, p.sku, p.tags, p.reorder_excluded
      FROM ${products} p
      WHERE p.is_active = true
    `);
    const productMeta = new Map<number, PurchasingRecommendationProductMeta>();
    for (const pm of enrichedRows.rows as any[]) {
      productMeta.set(pm.id, pm);
    }

    const recommendationResult = generatePurchasingRecommendations({
      rows: rawRows as PurchasingRecommendationRawRow[],
      lookbackDays,
      productMetaById: productMeta,
      exclusionRules: rules,
      autoDraftSettings,
      defaults: {
        leadTimeDays: defaultLeadTimeDays,
        safetyStockDays: defaultSafetyStockDays,
      },
    });

    const activeItems = recommendationResult.items;

    // Categorize
    const purchaseNeeds = activeItems
      .filter((item) => purchaseBuyingDisposition(item) === "purchase_now")
      .sort(comparePurchaseBuyingPriority);
    const stockoutItems = purchaseNeeds.filter((item) => item.status === "stockout");
    const orderNowItems = purchaseNeeds.filter((item) => item.status === "order_now");
    const healthBreakdown = {
      stockout: activeItems.filter((i: any) => i.status === "stockout").length,
      order_now: activeItems.filter((i: any) => i.status === "order_now").length,
      order_soon: activeItems.filter((i: any) => i.status === "order_soon").length,
      on_order: activeItems.filter((i: any) => i.status === "on_order").length,
      ok: activeItems.filter((i: any) => i.status === "ok").length,
      no_movement: activeItems.filter((i: any) => i.status === "no_movement").length,
      total: activeItems.length,
    };

    // POs
    const draftPOs = await db.select({
      id: purchaseOrders.id,
      poNumber: purchaseOrders.poNumber,
      vendorId: purchaseOrders.vendorId,
      status: purchaseOrders.status,
      physicalStatus: purchaseOrders.physicalStatus,
      totalCents: purchaseOrders.totalCents,
      lineCount: purchaseOrders.lineCount,
      source: purchaseOrders.source,
      expectedDeliveryDate: purchaseOrders.expectedDeliveryDate,
      receivedLineCount: purchaseOrders.receivedLineCount,
    }).from(purchaseOrders)
      .where(inArray(purchaseOrders.status, ["draft", ...RECEIVABLE_PO_STATUSES]))
      .orderBy(asc(purchaseOrders.createdAt));

    // Get vendor names for POs
    const allVendors = await db.select().from(vendors);
    const vendorMap = new Map(allVendors.map((v: any) => [v.id, v.name]));

    const draftPos = draftPOs.filter((po: any) => po.status === "draft").map((po: any) => ({
      id: po.id,
      poNumber: po.poNumber,
      vendorName: vendorMap.get(po.vendorId) || "Unknown",
      lineCount: po.lineCount || 0,
      totalCents: po.totalCents,
      source: po.source || "manual",
    }));

    const inFlightPos = draftPOs.filter((po: any) => po.status !== "draft").map((po: any) => ({
      id: po.id,
      poNumber: po.poNumber,
      vendorName: vendorMap.get(po.vendorId) || "Unknown",
      status: po.status,
      lineCount: po.lineCount || 0,
      receivedLineCount: po.receivedLineCount || 0,
      totalCents: po.totalCents,
      expectedDeliveryDate: po.expectedDeliveryDate,
    }));

    // Open PO value
    const openPoRows = await db.execute(sql`
      SELECT COALESCE(SUM(${purchaseOrders.totalCents}), 0)::bigint AS total
      FROM ${purchaseOrders}
      WHERE ${purchaseOrders.status} NOT IN ('closed', 'cancelled')
    `);
    const openPoValueCents = Number((openPoRows.rows as any[])[0]?.total || 0);

    // No vendor items
    const noVendorItems: any[] = [];
    for (const item of [...stockoutItems, ...orderNowItems].slice(0, 10)) {
      if (!item.preferredVendorId) {
        noVendorItems.push({
          productId: item.productId,
          sku: item.sku,
          productName: item.productName,
          totalOnHand: item.totalOnHand,
        });
      }
    }

    // Spend (last 30 days)
    const spendRows = await db.execute(sql`
      SELECT
        COALESCE(SUM(${purchaseOrders.totalCents}), 0)::bigint AS total_received_cents,
        COUNT(DISTINCT ${purchaseOrders.id})::int AS po_count,
        COUNT(DISTINCT ${purchaseOrders.vendorId})::int AS supplier_count
      FROM ${purchaseOrders}
      WHERE ${purchaseOrders.status} = 'received'
        AND ${purchaseOrders.closedAt} > NOW() - INTERVAL '30 days'
    `);
    const spendRow = (spendRows.rows as any[])[0] || {};

    // Top supplier
    const topSupplierRows = await db.execute(sql`
      SELECT ${vendors.name} AS name, COALESCE(SUM(${purchaseOrders.totalCents}), 0)::bigint AS total
      FROM ${purchaseOrders}
      JOIN ${vendors} ON ${vendors.id} = ${purchaseOrders.vendorId}
      WHERE ${purchaseOrders.status} = 'received'
        AND ${purchaseOrders.closedAt} > NOW() - INTERVAL '30 days'
      GROUP BY ${vendors.name}
      ORDER BY total DESC
      LIMIT 1
    `);
    const topSupplier = (topSupplierRows.rows as any[])[0] || {};

    // Latest auto-draft run
    const lastAutoDraftRun = await this.getLatestAutoDraftRun();

    // In-transit count
    const inTransitCount = draftPOs.filter(po => ["sent", "acknowledged"].includes(po.status)
      || (po.status === "placed" && ["shipped", "in_transit"].includes(po.physicalStatus ?? ""))).length;

    return {
      stockouts: stockoutItems.length,
      orderNow: orderNowItems.length,
      draftPoCount: draftPos.length,
      inTransitCount,
      openPoValueCents,
      noVendorCount: noVendorItems.length,

      stockoutItems: stockoutItems.slice(0, 5).map((i: any) => ({
        productId: i.productId,
        sku: i.sku,
        productName: i.productName,
        totalOnHand: i.totalOnHand,
      })),

      draftPos,

      inFlightPos,

      noVendorItems: noVendorItems.slice(0, 5),

      orderNowItems: orderNowItems.slice(0, 10).map((i: any) => ({
        productId: i.productId,
        sku: i.sku,
        productName: i.productName,
        daysOfSupply: i.daysOfSupply,
        suggestedOrderQty: i.suggestedOrderQty,
        orderUomLabel: i.orderUomLabel,
        preferredVendorId: i.preferredVendorId,
      })),

      healthBreakdown,

      spend: {
        totalReceivedCents: readIntegerCents(spendRow.total_received_cents ?? 0, "total received", true),
        openPoValueCents,
        avgPoCents: Number(spendRow.po_count) > 0 ? Math.round(readIntegerCents(spendRow.total_received_cents ?? 0, "avg po", true) / Number(spendRow.po_count)) : 0,
        topSupplierName: topSupplier.name || null,
        topSupplierCents: Number(topSupplier.total || 0),
        activeSupplierCount: Number(spendRow.supplier_count || 0),
      },

      lastAutoDraftRun: lastAutoDraftRun ? {
        runAt: lastAutoDraftRun.runAt || lastAutoDraftRun.run_at,
        status: lastAutoDraftRun.status,
        heartbeatAt: lastAutoDraftRun.heartbeatAt || lastAutoDraftRun.heartbeat_at || null,
        leaseExpiresAt: lastAutoDraftRun.leaseExpiresAt || lastAutoDraftRun.lease_expires_at || null,
        finishedAt: lastAutoDraftRun.finishedAt || lastAutoDraftRun.finished_at || null,
        itemsAnalyzed: lastAutoDraftRun.itemsAnalyzed || lastAutoDraftRun.items_analyzed || 0,
        posCreated: lastAutoDraftRun.posCreated || lastAutoDraftRun.pos_created || 0,
        posUpdated: lastAutoDraftRun.posUpdated || lastAutoDraftRun.pos_updated || 0,
        linesAdded: lastAutoDraftRun.linesAdded || lastAutoDraftRun.lines_added || 0,
        skippedNoVendor: lastAutoDraftRun.skippedNoVendor || lastAutoDraftRun.skipped_no_vendor || 0,
        skippedExcluded: lastAutoDraftRun.skippedExcluded || lastAutoDraftRun.skipped_excluded || 0,
        skippedOnOrder: lastAutoDraftRun.skippedOnOrder || lastAutoDraftRun.skipped_on_order || 0,
        errorMessage: lastAutoDraftRun.errorMessage || lastAutoDraftRun.error_message || null,
        summaryJson: lastAutoDraftRun.summaryJson || lastAutoDraftRun.summary_json || null,
      } : null,
    };
  },
};
