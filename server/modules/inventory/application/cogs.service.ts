import { readIntegerMills, readIntegerCents } from "@shared/money-read";
import { allocateDocumentNumber } from "../../../platform/document-numbering/document-number.repository";
import { captureDocumentNumberTime, documentNumberPrefix } from "../../../platform/document-numbering/document-number";
import { readLotCostFollowUps } from "../infrastructure/lot-cost-follow-up.repository";
import { readInventoryValuation } from "./read-inventory-valuation";
import { normalizeLotCosts, recordedUnitCostMills, moneyToSafeNumber, roundedSignedMillsToCents,
  lotCostTotals, hasExactLotCostTotals, lotCostsForIntervals, unitCostMirrorsFromTotals, type LotCostRecord } from "../domain/lot-cost";
import { ensureLotCostQuantityBasis, readLotCostAllocation } from "../infrastructure/cost-quantity.repository";
import { costInteger, lockInventoryCostGraph, CostEvidenceError } from "../infrastructure/cost-evidence.repository";
import { readApprovedValuationLines } from "../../procurement/cost-source-evidence.api";
import type { CostComponent } from "@shared/procurement/cost-source-contracts";
/**
 * FIFO COGS Engine for Echelon WMS.
 *
 * Costs are per variant unit and may remain provisional. Source revisions
 * revalue the recorded lineage without replaying physical quantities. FIFO
 * custody belongs to InventoryLotService; this owner applies financial changes.
 *
 * Tables: inventory.inventory_lots (cost layers), oms.order_item_costs
 * (the single live COGS ledger, written by the existing inventory pick owners).
 * The legacy inventory.order_line_costs ledger is retired (COGS Phase 1).
 */

import { eq, and, sql, asc, desc, isNull, isNotNull } from "drizzle-orm";
import type { PgTransactionConfig } from "drizzle-orm/pg-core";
import { millsToCents, centsToMills, dollarsToMills, perUnitMills } from "@shared/utils/money";
import {
  inventoryLots,
  productVariants,
  products,
  orders,
  orderItems,
} from "@shared/schema";
import type { InventoryLot } from "@shared/schema";
import { assertLegacyQuantityImportAllowed } from "./legacy-quantity-import";
import { parseCostLotsReport, parseInventoryValuationReport } from "@shared/inventory/cost-report-read";
import {
  updateVariantBackfillCostsInCatalog,
  syncVariantCostRollupFromLotsInCatalog,
} from "../../catalog/cross-module-product-mutations.api";
import { revalueSupplierReturnAllocations } from "../infrastructure/supplier-return-cost.repository";
import type { SupplierReturnCostAdjustment } from "@shared/procurement/supplier-return";
import { buildOrderCOGSReport, type OrderCOGSResult } from "../domain/order-cogs-read";
export type { OrderCOGSResult, OrderLineCOGS } from "../domain/order-cogs-read";

/**
 * Parse one lot-cost CSV row. Pure + exported for unit testing.
 * Columns: sku (required), unit_cost (required, dollars), lot_number (optional).
 * unit_cost is dollars → mills ($1 = 10,000 mills) so sub-cent costs survive.
 */
export function parseLotCostCsvRow(row: Record<string, any>):
  | { ok: true; sku: string; costPerPieceMills: number }
  | { ok: false; error: string } {
  // sku = the variant SKU (as shown on the lots / template). cost_per_piece is dollars per
  // piece → mills ($1 = 10,000 mills) so sub-cent piece costs survive. The lot cost is derived
  // as per_piece × the variant's units_per_variant.
  const sku = String(row.sku ?? "").trim();
  const rawCost = String(row.cost_per_piece ?? "").trim();
  if (!sku) return { ok: false, error: "missing sku" };
  if (!rawCost) return { ok: false, error: "missing cost_per_piece" };
  try {
    const value = rawCost.replace(/[$,\s]/g,"");
    if (!/^[+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) throw new RangeError("Invalid decimal price");
    const costPerPieceMills = dollarsToMills(value);
    return { ok: true,sku,costPerPieceMills };
  } catch {
    return { ok: false, error: `invalid cost_per_piece "${rawCost}"` };
  }
}

type DrizzleDb = {
  select: (...args: any[]) => any;
  insert: (...args: any[]) => any;
  update: (...args: any[]) => any;
  delete: (...args: any[]) => any;
  execute: (query: any) => Promise<any>;
  transaction: <T>(fn: (tx: any) => Promise<T>, config?: PgTransactionConfig) => Promise<T>;
};

// ─── Types ──────────────────────────────────────────────────────────

export interface InventoryValuationResult {
  totalValueCents: number;
  totalQty: number;
  zeroCostQty: number;
  provisionalQty: number;
  landedPendingLots: number;
  landedPendingValueCents: number;
  byProduct: Array<{
    productId: number;
    productName: string;
    baseSku: string;
    totalQty: number;
    avgCostPerPiece: number;
    totalValueCents: number;
    activeLots: number;
    zeroCostQty: number;
    hasLandedPending: boolean;
  }>;
}

export interface CostAdjustmentLog {
  lotId: number;
  lotNumber: string;
  productVariantId: number;
  sku: string;
  oldCostCents: number;
  newCostCents: number;
  deltaCents: number;
  adjustedAt: Date;
  reason: string;
}

export interface LotCostRevalueResult extends CostAdjustmentLog {
  cogsRowsUpdated: number;
  totalCogsDeltaCents: number;
  supplierReturnAdjustments?: SupplierReturnCostAdjustment[];
}

// ─── Service ────────────────────────────────────────────────────────

export class COGSService {
  constructor(
    private readonly db: DrizzleDb,
    private readonly clock: () => Date = () => new Date(),
    private readonly transactionBound = false,
  ) {}

  async revalueComponent(lotId: number, component: CostComponent, unitMills: number, reason: string, tx: any) {
    return this.revalueLotCostMills({
      lotId, productCostMills: component === "product" ? unitMills : undefined,
      packagingCostMills: component === "packaging" ? unitMills : undefined,
      landedCostMills: component === "landed" ? unitMills : undefined,
      costSource: "cost_revision", reason, clearProvisional: false,
    }, tx);
  }

  async revalueExactComponent(lotId: number, component: CostComponent, totalMills: number, basisQuantity: number,
    reason: string, actorId: string, tx: any, recordedAt?: Date, sourceRevisionId?: number, options?: { excludedOrderCostIds: readonly number[] }) {
    const amount = BigInt(costInteger(totalMills,"component.totalMills"));
    const quantity = BigInt(costInteger(basisQuantity,"component.basisQuantity",1));
    const unitMills = moneyToSafeNumber((amount * BigInt(2) + quantity) / (quantity * BigInt(2)),"component.unitMirror");
    return this.revalueLotCostMills({lotId,reason,actorId,recordedAt,costSource:"cost_revision",clearProvisional:false,
      productCostMills:component==="product"?unitMills:undefined,
      packagingCostMills:component==="packaging"?unitMills:undefined,
      landedCostMills:component==="landed"?unitMills:undefined,
      exactComponent:{component,totalMills,basisQuantity}, sourceRevisionId, excludedOrderCostIds:options?.excludedOrderCostIds,
    },tx);
  }

  private async cascadeRecostExactQuantities(lotId: number, lot: LotCostRecord, tx: any, excludedIds: readonly number[] = []): Promise<{rowsUpdated:number;totalDeltaCents:number}> {
    const rows = await tx.execute(sql`SELECT id,qty,unit_cost_mills,unit_cost_cents,total_cost_mills,total_cost_cents,
      cost_precision_version,cost_quantity_allocation_id,product_total_cost_mills,packaging_total_cost_mills,landed_total_cost_mills
      FROM oms.order_item_costs WHERE inventory_lot_id=${lotId} ORDER BY id FOR UPDATE`);
    const unitMirror = moneyToSafeNumber(normalizeLotCosts(lot).totalMills,"cogs.unitMirror");
    let rowsUpdated = 0;
    let deltaCents = BigInt(0);
    const excluded = new Set(excludedIds.map(id=>costInteger(id,"excluded cost record",1)));
    for (const row of rows.rows) {
      if (excluded.has(costInteger(row.id,"order cost",1))) continue;
      if (row.cost_quantity_allocation_id == null) throw new CostEvidenceError("COST_COGS_ALLOCATION_MISSING", "Exact COGS revaluation requires a recorded quantity allocation.", {lotId, costId:row.id});
      const allocation = await readLotCostAllocation(tx,costInteger(row.cost_quantity_allocation_id,"allocationId",1));
      const qty = costInteger(row.qty,"cogs.quantity",-2_147_483_647);
      if (Math.abs(qty)!==allocation.quantity || allocation.inventory_lot_id!==lotId
        || (qty<0 && allocation.direction!==-1) || (qty>0 && allocation.direction===-1)) {
        throw new CostEvidenceError("COST_COGS_ALLOCATION_CONFLICT", "COGS quantity and its source intervals identify different allocations.", {lotId, costId:row.id});
      }
      const amount = lotCostsForIntervals(lot,allocation.intervals);
      const sign = qty<0?BigInt(-1):BigInt(1);
      const total = amount.totalMills * sign;
      const prior = Number(row.cost_precision_version)===1 ? BigInt(String(row.total_cost_mills))
        : recordedUnitCostMills(row)*BigInt(qty);
      if (prior===total && readIntegerMills(row.unit_cost_mills, "unit cost", true)===unitMirror
        && row.product_total_cost_mills!=null && BigInt(String(row.product_total_cost_mills))===amount.poMills*sign
        && row.packaging_total_cost_mills!=null && BigInt(String(row.packaging_total_cost_mills))===amount.packagingMills*sign
        && row.landed_total_cost_mills!=null && BigInt(String(row.landed_total_cost_mills))===amount.landedMills*sign) continue;
      deltaCents += roundedSignedMillsToCents(total)-roundedSignedMillsToCents(prior);
      await tx.execute(sql`UPDATE oms.order_item_costs SET unit_cost_mills=${unitMirror},unit_cost_cents=${millsToCents(unitMirror)},
        total_cost_mills=${total.toString()}::bigint,total_cost_cents=${roundedSignedMillsToCents(total).toString()}::bigint,
        product_total_cost_mills=${(amount.poMills*sign).toString()}::bigint,
        packaging_total_cost_mills=${(amount.packagingMills*sign).toString()}::bigint,
        landed_total_cost_mills=${(amount.landedMills*sign).toString()}::bigint,cost_precision_version=1 WHERE id=${row.id}`);
      rowsUpdated++;
    }
    return {rowsUpdated,totalDeltaCents:costInteger(deltaCents.toString(),"cogs.totalDeltaCents",-Number.MAX_SAFE_INTEGER)};
  }

  private assertNonNegativeMills(value: number, field: string) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${field} must be a non-negative safe integer mills value`);
    }
  }

  private async runInTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const transaction = (this.db as any).transaction;
    if (typeof transaction === "function") {
      return transaction.call(this.db, fn);
    }
    return fn(this.db);
  }

  private async cascadeRecostForLotMills(
    lotId: number,
    newUnitCostMills: number,
    tx: any = this.db,
  ): Promise<{ rowsUpdated: number; totalDeltaCents: number }> {
    this.assertNonNegativeMills(newUnitCostMills, "newUnitCostMills");

    const newUnitCostCents = millsToCents(newUnitCostMills);
    const affected = await tx.execute(sql`
      SELECT id,qty,unit_cost_cents,unit_cost_mills,total_cost_cents,total_cost_mills,cost_precision_version
      FROM oms.order_item_costs WHERE inventory_lot_id=${lotId} ORDER BY id FOR UPDATE
    `);

    const rows = (affected.rows || []).filter((row: any) => recordedUnitCostMills(row) !== BigInt(newUnitCostMills));
    if (rows.length === 0) {
      return { rowsUpdated: 0, totalDeltaCents: 0 };
    }

    let deltaCents = BigInt(0);
    for (const row of rows) {
      const oldUnitMills = recordedUnitCostMills(row);
      const qty = BigInt(costInteger(row.qty, "cogs.quantity", -2_147_483_647));
      const nextTotal = BigInt(newUnitCostMills) * qty;
      const priorTotal = oldUnitMills * qty;
      // SQL stores bigint and rounds each extended row, not a rounded unit.
      // Keep that same exact boundary for the audit/export delta.
      const maxStored = BigInt("9223372036854775807");
      if (nextTotal > maxStored || nextTotal < -maxStored || priorTotal > maxStored || priorTotal < -maxStored) {
        throw new Error("COGS extended cost exceeds PostgreSQL bigint range");
      }
      deltaCents += roundedSignedMillsToCents(nextTotal) - roundedSignedMillsToCents(priorTotal);
    }
    const totalDeltaCents = costInteger(deltaCents.toString(), "cogs.totalDeltaCents", -Number.MAX_SAFE_INTEGER);

    await tx.execute(sql`
      UPDATE oms.order_item_costs
      SET unit_cost_mills = ${newUnitCostMills}, total_cost_mills = qty::bigint * ${newUnitCostMills},
          unit_cost_cents = ${newUnitCostCents},
          total_cost_cents = CASE WHEN qty < 0 THEN -(((-qty::bigint * ${newUnitCostMills}) + 50) / 100)
            ELSE ((qty::bigint * ${newUnitCostMills}) + 50) / 100 END,
          cost_precision_version=1
      WHERE id IN (${sql.join(rows.map((row: any) => sql`${costInteger(row.id,"cogs.id",1)}`),sql`, `)})
    `);

    return { rowsUpdated: rows.length, totalDeltaCents };
  }

  private async revalueLotCostMills(params: {
    lotId: number;
    productCostMills?: number;
    packagingCostMills?: number;
    landedCostMills?: number;
    costSource: string;
    reason: string;
    actorId?: string;
    preserveExistingCostSourceUnlessPo?: boolean;
    clearProvisional?: boolean;
    requiredCostSource?: string;
    requireFillMissingEligible?: boolean;
    exactComponent?: {component:CostComponent;totalMills:number;basisQuantity:number};
    excludedOrderCostIds?: readonly number[];
    recordedAt?: Date;
    sourceRevisionId?: number;
    skipVariantRollup?: boolean;
  }, client?: any): Promise<LotCostRevalueResult | null> {
    const revalue = async (tx: any): Promise<LotCostRevalueResult | null> => {
      await lockInventoryCostGraph(tx);
      const now = params.recordedAt ?? this.clock();
      if (!Number.isFinite(now.getTime())) throw new Error("Invalid lot cost clock");
      const result = await tx.execute(sql`
        SELECT il.*, pv.sku
        FROM inventory.inventory_lots il
        LEFT JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
        WHERE il.id = ${params.lotId}
        FOR UPDATE OF il
      `);
      const lot = result.rows?.[0];
      if (!lot) return null;
      if (params.requiredCostSource && String(lot.cost_source || "") !== params.requiredCostSource) {
        return null;
      }

      const current = normalizeLotCosts(lot);
      if (params.requireFillMissingEligible) {
        const isActive = lot.status === undefined || String(lot.status) === "active";
        const hasOnHand = lot.qty_on_hand === undefined || Number(lot.qty_on_hand) > 0;
        const isProvisionalOrZero = Number(lot.cost_provisional ?? 0) === 1 || current.totalMills === BigInt(0);
        if (!isActive || !hasOnHand || !isProvisionalOrZero) {
          return null;
        }
      }
      const currentProductMills = moneyToSafeNumber(current.poMills,"productCostMills");
      const currentPackagingMills = moneyToSafeNumber(current.packagingMills,"packagingCostMills");
      const currentLandedMills = moneyToSafeNumber(current.landedMills,"landedCostMills");
      let productCostMills = params.productCostMills ?? currentProductMills;
      let packagingCostMills = params.packagingCostMills ?? currentPackagingMills;
      let landedCostMills = params.landedCostMills ?? currentLandedMills;
      let extended: ReturnType<typeof lotCostTotals> | null = null;
      if (params.exactComponent || hasExactLotCostTotals(lot)) {
        extended = lotCostTotals(lot);
        const basis = BigInt(extended.basisQuantity);
        if (params.exactComponent && params.exactComponent.basisQuantity!==extended.basisQuantity) throw new CostEvidenceError("COST_QUANTITY_BASIS_CHANGED", "Exact cost quantity conflicts with the original lot quantity.", {lotId:params.lotId});
        const totals = {...extended.totals,
          poMills:params.productCostMills===undefined?extended.totals.poMills:BigInt(params.productCostMills)*basis,
          packagingMills:params.packagingCostMills===undefined?extended.totals.packagingMills:BigInt(params.packagingCostMills)*basis,
          landedMills:params.landedCostMills===undefined?extended.totals.landedMills:BigInt(params.landedCostMills)*basis};
        if (params.exactComponent) {
          const field = params.exactComponent.component==="product"?"poMills":params.exactComponent.component==="packaging"?"packagingMills":"landedMills";
          totals[field]=BigInt(costInteger(params.exactComponent.totalMills,"component.totalMills"));
        }
        totals.totalMills=totals.poMills+totals.packagingMills+totals.landedMills;
        for (const [field,amount] of Object.entries(totals)) costInteger(amount.toString(),`extended.${field}`);
        extended={basisQuantity:extended.basisQuantity,totals};
        const mirrors = unitCostMirrorsFromTotals(totals, extended.basisQuantity);
        productCostMills = moneyToSafeNumber(mirrors.poMills, "cost.productMirror");
        packagingCostMills = moneyToSafeNumber(mirrors.packagingMills, "cost.packagingMirror");
        landedCostMills = moneyToSafeNumber(mirrors.landedMills, "cost.landedMirror");
        await ensureLotCostQuantityBasis(tx,lot,params.actorId??"system:inventory-cost",now);
      }

      this.assertNonNegativeMills(productCostMills, "productCostMills");
      this.assertNonNegativeMills(packagingCostMills, "packagingCostMills");
      this.assertNonNegativeMills(landedCostMills, "landedCostMills");

      const totalUnitCostMills = costInteger((BigInt(productCostMills) + BigInt(packagingCostMills) + BigInt(landedCostMills)).toString(), "totalUnitCostMills");
      this.assertNonNegativeMills(totalUnitCostMills, "totalUnitCostMills");

      const oldTotalMills = moneyToSafeNumber(current.totalMills,"oldTotalMills");
      const oldCostCents = millsToCents(oldTotalMills);
      const newCostCents = millsToCents(totalUnitCostMills);
      const productCostCents = millsToCents(productCostMills);
      const packagingCostCents = millsToCents(packagingCostMills);
      const landedCostCents = millsToCents(landedCostMills);
      const existingCostSource = String(lot.cost_source || "");
      const costSource =
        params.preserveExistingCostSourceUnlessPo && existingCostSource && existingCostSource !== "po"
          ? existingCostSource
          : params.costSource;

      const protectedComponents: CostComponent[] = [];
      if (params.costSource === "manual") {
        if (params.productCostMills !== undefined) protectedComponents.push("product");
        if (params.packagingCostMills !== undefined) protectedComponents.push("packaging");
        if (params.landedCostMills !== undefined) protectedComponents.push("landed");
      } else if (existingCostSource === "manual") {
        protectedComponents.push("product");
      }
      for (const component of protectedComponents) await tx.execute(sql`
        INSERT INTO inventory.cost_component_protections(inventory_lot_id,component,reason,recorded_by,recorded_at)
        VALUES (${params.lotId},${component},${params.costSource === "manual" ? params.reason : "Preserved pre-existing manual product cost"},${params.actorId || "system:inventory-cost"},${now})
        ON CONFLICT (inventory_lot_id,component) DO NOTHING
      `);

      await tx.execute(sql`
        UPDATE inventory.inventory_lots
        SET po_unit_cost_mills = ${productCostMills},
            packaging_cost_mills = ${packagingCostMills},
            landed_cost_mills = ${landedCostMills},
            total_unit_cost_mills = ${totalUnitCostMills},
            unit_cost_mills = ${totalUnitCostMills},
            po_unit_cost_cents = ${productCostCents},
            packaging_cost_cents = ${packagingCostCents},
            landed_cost_cents = ${landedCostCents},
            total_unit_cost_cents = ${newCostCents},
            unit_cost_cents = ${newCostCents},
            cost_provisional = CASE WHEN ${params.clearProvisional === false ? 0 : 1} = 1 THEN 0 ELSE cost_provisional END,
            cost_source = ${costSource}, cost_precision_version=1
            ,cost_basis_qty=${extended?.basisQuantity ?? null},
            product_total_cost_mills=${extended?.totals.poMills.toString() ?? null}::bigint,
            packaging_total_cost_mills=${extended?.totals.packagingMills.toString() ?? null}::bigint,
            landed_total_cost_mills=${extended?.totals.landedMills.toString() ?? null}::bigint
        WHERE id = ${params.lotId}
      `);

      const exactLot = extended ? {...lot,cost_basis_qty:extended.basisQuantity,
        product_total_cost_mills:extended.totals.poMills.toString(),packaging_total_cost_mills:extended.totals.packagingMills.toString(),
        landed_total_cost_mills:extended.totals.landedMills.toString(),po_unit_cost_mills:productCostMills,
        packaging_cost_mills:packagingCostMills,landed_cost_mills:landedCostMills,
        total_unit_cost_mills:totalUnitCostMills,unit_cost_mills:totalUnitCostMills,cost_precision_version:1} : null;
      const cascade = exactLot ? await this.cascadeRecostExactQuantities(params.lotId,exactLot,tx,params.excludedOrderCostIds)
        : await this.cascadeRecostForLotMills(params.lotId, totalUnitCostMills, tx);
      const supplierReturnAdjustments = exactLot ? await revalueSupplierReturnAllocations(tx, {
        previousLot: { ...lot, id: params.lotId }, nextLot: { ...exactLot, id: params.lotId },
        actorId: params.actorId ?? "system:inventory-cost", at: now, reason: params.reason, sourceRevisionId: params.sourceRevisionId,
      }) : [];

      await tx.execute(sql`
        INSERT INTO inventory.cost_adjustment_log
          (lot_id, lot_number, product_variant_id, sku, old_cost_cents, new_cost_cents, delta_cents, reason, created_at)
        VALUES (
          ${params.lotId},
          ${lot.lot_number},
          ${lot.product_variant_id},
          ${lot.sku || ""},
          ${oldCostCents},
          ${newCostCents},
          ${newCostCents - oldCostCents},
          ${params.reason},
          ${now}
        )
      `);

      // Keep catalog.product_variants avg/last cost rollups in sync whenever a lot's
      // landed, packaging, or invoice product cost is revised.
      if (!params.skipVariantRollup && typeof tx.execute === "function" && lot.product_variant_id != null) {
        await syncVariantCostRollupFromLotsInCatalog(tx, {
          productVariantId: Number(lot.product_variant_id),
          lastCostMills: totalUnitCostMills > 0 ? totalUnitCostMills : null,
          updatedAt: now,
        });
      }

      return {
        lotId: params.lotId,
        lotNumber: lot.lot_number,
        productVariantId: lot.product_variant_id,
        sku: lot.sku || "",
        oldCostCents,
        newCostCents,
        deltaCents: newCostCents - oldCostCents,
        adjustedAt: now,
        reason: params.reason,
        cogsRowsUpdated: cascade.rowsUpdated,
        totalCogsDeltaCents: cascade.totalDeltaCents,
        ...(supplierReturnAdjustments.length ? { supplierReturnAdjustments } : {}),
      };
    };
    return client ? revalue(client) : this.runInTransaction(revalue);
  }

  // ---------------------------------------------------------------------------
  // CREATE LOT (with full cost columns)
  // ---------------------------------------------------------------------------

  async createLot(params: {
    productVariantId: number;
    warehouseLocationId: number;
    qtyPieces: number;
    poUnitCostCents?: number;
    poUnitCostMills?: number;
    packagingCostCents?: number;
    packagingCostMills?: number;
    landedCostCents?: number;
    landedCostMills?: number;
    poLineId?: number;
    inboundShipmentId?: number;
    receivingOrderId?: number;
    purchaseOrderId?: number;
    costSource?: string;
    batchNumber?: string;
    receivedAt?: Date;
    notes?: string;
  }): Promise<InventoryLot> {
    const now = captureDocumentNumberTime(this.clock());
    if (this.transactionBound) return this.createLotInsideTransaction(params, now);
    // A bound owner must retain its caller's executor. Standalone imports and
    // adjustments hold allocation and every lot write in one transaction.
    return this.db.transaction((tx) => new COGSService(tx, this.clock, true)
      .createLotInsideTransaction(params, now));
  }

  private async createLotInsideTransaction(
    params: Parameters<COGSService["createLot"]>[0],
    now: Date,
  ): Promise<InventoryLot> {
    await assertLegacyQuantityImportAllowed(this.db, "Legacy cost-lot import");
    const poUnitCostMills = params.poUnitCostMills ?? centsToMills(params.poUnitCostCents ?? 0);
    const packagingCostMills = params.packagingCostMills ?? centsToMills(params.packagingCostCents ?? 0);
    const landedCostMills = params.landedCostMills ?? centsToMills(params.landedCostCents ?? 0);
    const totalUnitCostMills = poUnitCostMills + packagingCostMills + landedCostMills;
    const poUnitCost = millsToCents(poUnitCostMills);
    const packagingCost = millsToCents(packagingCostMills);
    const landedCost = millsToCents(landedCostMills);
    const totalUnitCost = millsToCents(totalUnitCostMills);
    const costSource = params.costSource ?? 'manual';

    const lotNumber = await this.generateLotNumber(now);

    const [lot] = await this.db
      .insert(inventoryLots)
      .values({
        lotNumber,
        productVariantId: params.productVariantId,
        warehouseLocationId: params.warehouseLocationId,
        qtyOnHand: params.qtyPieces,
        qtyReserved: 0,
        qtyPicked: 0,
        receivedAt: params.receivedAt ?? now,
        receivingOrderId: params.receivingOrderId ?? null,
        purchaseOrderId: params.purchaseOrderId ?? null,
        inboundShipmentId: params.inboundShipmentId ?? null,
        // COGS columns
        unitCostCents: totalUnitCost,
        packagingCostCents: packagingCost,
        costProvisional: landedCost === 0 && costSource !== 'manual' ? 1 : 0,
        status: "active",
        notes: params.notes ?? null,
      } as any)
      .returning();

    // Update COGS-specific columns via raw SQL
    await this.db.execute(sql`
      UPDATE inventory.inventory_lots SET
        po_line_id = ${params.poLineId ?? null},
        po_unit_cost_cents = ${poUnitCost},
        packaging_cost_cents = ${packagingCost},
        landed_cost_cents = ${landedCost},
        total_unit_cost_cents = ${totalUnitCost},
        po_unit_cost_mills = ${poUnitCostMills},
        packaging_cost_mills = ${packagingCostMills},
        landed_cost_mills = ${landedCostMills},
        total_unit_cost_mills = ${totalUnitCostMills},
        unit_cost_mills = ${totalUnitCostMills},
        qty_received = ${params.qtyPieces},
        qty_consumed = 0,
        cost_source = ${costSource}, cost_precision_version=1,
        batch_number = ${params.batchNumber ?? null}
      WHERE id = ${lot.id}
    `);

    return lot as InventoryLot;
  }

  // ---------------------------------------------------------------------------
  // UPDATE LOT LANDED COST
  // ---------------------------------------------------------------------------

  async updateLotLandedCost(
    lotId: number,
    landedCostCents: number,
  ): Promise<LotCostRevalueResult | null> {
    return this.updateLotLandedCostMills(lotId, centsToMills(landedCostCents));
  }

  async updateLotLandedCostMills(
    lotId: number,
    landedCostMills: number,
  ): Promise<LotCostRevalueResult | null> {
    return this.revalueLotCostMills({
      lotId,
      landedCostMills,
      costSource: "po_landed",
      reason: "landed_cost_finalized",
      preserveExistingCostSourceUnlessPo: true,
    });
  }

  // ---------------------------------------------------------------------------
  // CASCADE RECOST — update COGS rows when a lot's cost changes
  // ---------------------------------------------------------------------------

  /**
   * After a lot's unit cost is updated (e.g. landed cost finalization), cascade
   * the new cost to all order_item_costs rows that reference that lot. This
   * ensures shipped orders reflect the true cost even when freight arrives late.
   *
   * Returns the number of COGS rows updated and the total delta in cents.
   */
  async cascadeRecostForLot(
    lotId: number,
    newUnitCostCents: number,
  ): Promise<{ rowsUpdated: number; totalDeltaCents: number }> {
    return this.cascadeRecostForLotMills(lotId, centsToMills(newUnitCostCents));
  }

  // ---------------------------------------------------------------------------
  // GET PRODUCT COST LOTS
  // ---------------------------------------------------------------------------

  async getProductCostLots(productVariantId: number): Promise<any[]> {
    const result = await this.db.execute(sql`
      SELECT il.*,
             il.po_unit_cost_cents,
             il.landed_cost_cents,
             il.total_unit_cost_cents,
             il.qty_received,
             il.qty_consumed,
             il.cost_source,
             il.batch_number,
             il.po_line_id,
             pv.sku,
             po.po_number,
             ish.shipment_number
      FROM inventory.inventory_lots il
      LEFT JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
      LEFT JOIN procurement.purchase_orders po ON po.id = il.purchase_order_id
      LEFT JOIN procurement.inbound_shipments ish ON ish.id = il.inbound_shipment_id
      WHERE il.product_variant_id = ${productVariantId}
        AND il.status = 'active'
      ORDER BY il.received_at ASC
    `);
    return result.rows || [];
  }

  // ---------------------------------------------------------------------------
  // GET ORDER COGS
  // ---------------------------------------------------------------------------

  async getOrderCOGS(orderId: number): Promise<OrderCOGSResult | null> {
    costInteger(orderId, "orderId", 1);
    // Financial snapshots and cost rows can change while this report is read.
    // One repeatable-read snapshot avoids combining old lines with new COGS.
    return this.db.transaction((tx) => this.readOrderCOGS(orderId, tx), {
      isolationLevel: "repeatable read", accessMode: "read only",
    });
  }

  private async readOrderCOGS(orderId: number, reader: Pick<DrizzleDb, "select" | "execute">): Promise<OrderCOGSResult | null> {
    // Get order details
    const [order] = await reader
      .select({ id: orders.id, orderNumber: orders.orderNumber, totalCents: orders.totalCents, currency: orders.currency })
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1);

    if (!order) return null;

    // Get order items
    const items = await reader
      .select({ id: orderItems.id, sku: orderItems.sku, name: orderItems.name,
        quantity: orderItems.quantity, totalPriceCents: orderItems.totalPriceCents })
      .from(orderItems)
      .where(eq(orderItems.orderId, orderId))
      .orderBy(asc(orderItems.id));

    // Get COGS entries from the live ledger (oms.order_item_costs, written at
    // pick time by pickFromLots). The legacy inventory.order_line_costs ledger
    // is retired — see recordShipmentCOGS note. Alias columns to the legacy
    // shape (lot_id, qty_consumed) so downstream mapping is unchanged.
    const cogsResult = await reader.execute(sql`
      SELECT olc.order_id, olc.order_item_id,
             olc.inventory_lot_id AS lot_id, olc.qty AS qty_consumed,
             olc.unit_cost_cents, olc.total_cost_cents, olc.unit_cost_mills, olc.total_cost_mills,
             il.lot_number
      FROM oms.order_item_costs olc
      LEFT JOIN inventory.inventory_lots il ON il.id = olc.inventory_lot_id
      WHERE olc.order_id = ${orderId}
      ORDER BY olc.id ASC
    `);
    let combinedCosts = [...(cogsResult.rows || [])];
    const regResult = await reader.execute(sql`
      SELECT
        to_regclass('inventory.return_cost_allocations') IS NOT NULL AS has_returns,
        to_regclass('inventory.inventory_transactions') IS NOT NULL AS has_tx
    `);
    if (regResult.rows?.[0]?.has_returns) {
      const hasTx = Boolean(regResult.rows?.[0]?.has_tx);
      const returnRows = await reader.execute(sql`
        SELECT
          rca.wms_order_id AS order_id,
          rca.wms_order_item_id AS order_item_id,
          COALESCE(src_oic.inventory_lot_id, rca.returned_lot_id) AS lot_id,
          (-rca.quantity) AS qty_consumed,
          COALESCE(rlot.unit_cost_cents, 0) AS unit_cost_cents,
          (-((COALESCE(
            CASE WHEN rlot.cost_basis_qty IS NOT NULL AND rlot.cost_basis_qty = rca.quantity
              THEN COALESCE(rlot.product_total_cost_mills, 0) + COALESCE(rlot.packaging_total_cost_mills, 0) + COALESCE(rlot.landed_total_cost_mills, 0)
              ELSE NULL END,
            rca.quantity::bigint * COALESCE(rlot.total_unit_cost_mills, rlot.unit_cost_mills, COALESCE(rlot.unit_cost_cents, 0)::bigint * 100)
          ) + 50) / 100)) AS total_cost_cents,
          COALESCE(rlot.total_unit_cost_mills, rlot.unit_cost_mills, COALESCE(rlot.unit_cost_cents, 0)::bigint * 100) AS unit_cost_mills,
          (-(COALESCE(
            CASE WHEN rlot.cost_basis_qty IS NOT NULL AND rlot.cost_basis_qty = rca.quantity
              THEN COALESCE(rlot.product_total_cost_mills, 0) + COALESCE(rlot.packaging_total_cost_mills, 0) + COALESCE(rlot.landed_total_cost_mills, 0)
              ELSE NULL END,
            rca.quantity::bigint * COALESCE(rlot.total_unit_cost_mills, rlot.unit_cost_mills, COALESCE(rlot.unit_cost_cents, 0)::bigint * 100)
          ))) AS total_cost_mills,
          COALESCE(src_lot.lot_number, rlot.lot_number) AS lot_number
        FROM inventory.return_cost_allocations rca
        JOIN inventory.inventory_lots rlot ON rlot.id = rca.returned_lot_id
        LEFT JOIN oms.order_item_costs src_oic ON src_oic.id = rca.source_order_item_cost_id
        LEFT JOIN inventory.inventory_lots src_lot ON src_lot.id = src_oic.inventory_lot_id
        WHERE rca.wms_order_id = ${orderId}
          AND rca.wms_order_item_id IS NOT NULL
          AND rca.source_order_item_cost_id IS NOT NULL
          AND (
            ${!hasTx}
            OR NOT EXISTS (
              SELECT 1 FROM inventory.inventory_transactions tx
              WHERE tx.inventory_lot_id = rca.returned_lot_id
                AND (
                  tx.reference_type = 'return_quarantine'
                  OR (tx.transaction_type = 'return' AND tx.target_state IN ('damaged', 'defective'))
                )
            )
          )
        ORDER BY rca.returned_lot_id ASC
      `);
      combinedCosts = [...combinedCosts, ...(returnRows.rows || [])];
    }
    return buildOrderCOGSReport({ order, items, costs: combinedCosts });
  }

  // ---------------------------------------------------------------------------
  // GET ORDER COGS BY ORDER NUMBER
  // ---------------------------------------------------------------------------

  async getOrderCOGSByNumber(orderNumber: string): Promise<OrderCOGSResult | null> {
    const [order] = await this.db
      .select()
      .from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1);

    if (!order) return null;
    return this.getOrderCOGS(order.id);
  }

  // ---------------------------------------------------------------------------
  // INVENTORY VALUATION
  // ---------------------------------------------------------------------------

  async getCostFollowUps(input: { afterId?: number; limit?: number } = {}) {
    return readLotCostFollowUps(this.db,input);
  }

  async getInventoryValuation(): Promise<InventoryValuationResult> {
    const valuation = await readInventoryValuation(this.db);
    return parseInventoryValuationReport({
      totalValueCents: valuation.total.valueCents, totalQty: valuation.total.qty,
      zeroCostQty: valuation.total.zeroCostQty, provisionalQty: valuation.total.provisionalQty,
      landedPendingLots: valuation.landedPendingLots, landedPendingValueCents: valuation.landedPendingValueCents,
      byProduct: valuation.byProduct, totalValueMills: valuation.totalValueMills,
      quantityUnit: valuation.quantityUnit, unknownCostQty: valuation.unknownCostQty,
    });

  }

  // ---------------------------------------------------------------------------
  // MANUAL COST ENTRY (retroactive load)
  // ---------------------------------------------------------------------------

  async manualCostEntry(params: {
    productVariantId: number;
    warehouseLocationId: number;
    qty: number;
    unitCostCents?: number;
    unitCostMills?: number;
    landedCostCents?: number;
    landedCostMills?: number;
    batchNumber?: string;
    receivedAt?: string | Date;
    notes?: string;
  }): Promise<InventoryLot> {
    return this.createLot({
      productVariantId: params.productVariantId,
      warehouseLocationId: params.warehouseLocationId,
      qtyPieces: params.qty,
      poUnitCostCents: params.unitCostCents,
      poUnitCostMills: params.unitCostMills,
      landedCostCents: params.landedCostCents ?? 0,
      landedCostMills: params.landedCostMills,
      costSource: 'manual',
      batchNumber: params.batchNumber,
      receivedAt: params.receivedAt ? new Date(params.receivedAt) : undefined,
      notes: params.notes ?? 'Manual cost entry',
    });
  }

  // ---------------------------------------------------------------------------
  // BULK MANUAL IMPORT
  // ---------------------------------------------------------------------------

  async bulkManualImport(entries: Array<{
    sku: string;
    qty: number;
    unitCostCents: number;
    batchNumber?: string;
  }>): Promise<{ imported: number; errors: Array<{ sku: string; error: string }> }> {
    let imported = 0;
    const errors: Array<{ sku: string; error: string }> = [];

    for (const entry of entries) {
      try {
        // Look up variant by SKU
        const [variant] = await this.db
          .select()
          .from(productVariants)
          .where(eq(productVariants.sku, entry.sku))
          .limit(1);

        if (!variant) {
          errors.push({ sku: entry.sku, error: 'SKU not found' });
          continue;
        }

        // Get default location for this variant
        const locResult = await this.db.execute(sql`
          SELECT warehouse_location_id FROM inventory.inventory_levels
          WHERE product_variant_id = ${variant.id}
          ORDER BY variant_qty DESC
          LIMIT 1
        `);
        const locationId = locResult.rows?.[0]?.warehouse_location_id;
        if (!locationId) {
          errors.push({ sku: entry.sku, error: 'No inventory location found' });
          continue;
        }

        await this.manualCostEntry({
          productVariantId: variant.id,
          warehouseLocationId: locationId,
          qty: entry.qty,
          unitCostCents: entry.unitCostCents,
          batchNumber: entry.batchNumber,
          notes: 'Bulk import',
        });

        imported++;
      } catch (err: any) {
        errors.push({ sku: entry.sku, error: err.message });
      }
    }

    return { imported, errors };
  }

  // ---------------------------------------------------------------------------
  // COST ADJUSTMENTS LOG
  // ---------------------------------------------------------------------------

  async getCostAdjustments(limit: number = 50): Promise<CostAdjustmentLog[]> {
    const result = await this.db.execute(sql`
      SELECT * FROM inventory.cost_adjustment_log
      ORDER BY created_at DESC
      LIMIT ${limit}
    `);
    return (result.rows || []).map((r: any) => ({
      lotId: r.lot_id,
      lotNumber: r.lot_number,
      productVariantId: r.product_variant_id,
      sku: r.sku,
      oldCostCents: readIntegerCents(r.old_cost_cents, "old cost", true),
      newCostCents: readIntegerCents(r.new_cost_cents, "new cost", true),
      deltaCents: readIntegerCents(r.delta_cents, "delta", true),
      adjustedAt: r.created_at,
      reason: r.reason,
    }));
  }

  // ---------------------------------------------------------------------------
  // GET AFFECTED ORDERS FOR LOT (for cost adjustment impact)
  // ---------------------------------------------------------------------------

  async getAffectedOrdersForLot(lotId: number): Promise<any[]> {
    const result = await this.db.execute(sql`
      SELECT DISTINCT o.id, o.order_number, olc.unit_cost_cents,
             olc.qty AS qty_consumed, olc.total_cost_cents
      FROM oms.order_item_costs olc
      JOIN wms.orders o ON o.id = olc.order_id
      WHERE olc.inventory_lot_id = ${lotId}
      ORDER BY o.id DESC
    `);
    return result.rows || [];
  }

  // ---------------------------------------------------------------------------
  // GET ALL LOTS WITH COST DETAILS (for explorer view)
  // ---------------------------------------------------------------------------

  async getAllCostLots(params?: {
    productId?: number;
    search?: string;
    onlyPending?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<{ lots: any[]; total: number }> {
    const limit = params?.limit ?? 50;
    const offset = params?.offset ?? 0;

    let whereClause = sql`il.status = 'active' AND il.qty_on_hand > 0`;

    if (params?.productId) {
      whereClause = sql`${whereClause} AND pv.product_id = ${params.productId}`;
    }
    if (params?.onlyPending) {
      whereClause = sql`${whereClause} AND il.cost_provisional = 1 AND il.inbound_shipment_id IS NOT NULL`;
    }
    if (params?.search) {
      const pattern = `%${params.search}%`;
      whereClause = sql`${whereClause} AND (pv.sku ILIKE ${pattern} OR p.name ILIKE ${pattern} OR il.lot_number ILIKE ${pattern})`;
    }

    const countResult = await this.db.execute(sql`
      SELECT COUNT(*) as total
      FROM inventory.inventory_lots il
      JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
      JOIN catalog.products p ON p.id = pv.product_id
      WHERE ${whereClause}
    `);

    const result = await this.db.execute(sql`
      SELECT il.*,
             il.po_unit_cost_cents,
             il.landed_cost_cents,
             il.total_unit_cost_cents,
             il.qty_received,
             il.qty_consumed,
             il.cost_source,
             il.batch_number,
             pv.sku,
             pv.id as variant_id,
             pv.units_per_variant AS units_per_variant,
             p.name as product_name,
             p.id as product_id,
             p.sku AS base_sku,
             po.po_number,
             ish.shipment_number,
             wl.code as location_code,
             EXTRACT(DAY FROM NOW() - il.received_at) as age_days
      FROM inventory.inventory_lots il
      JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
      JOIN catalog.products p ON p.id = pv.product_id
      LEFT JOIN procurement.purchase_orders po ON po.id = il.purchase_order_id
      LEFT JOIN procurement.inbound_shipments ish ON ish.id = il.inbound_shipment_id
      LEFT JOIN warehouse.warehouse_locations wl ON wl.id = il.warehouse_location_id
      WHERE ${whereClause}
      ORDER BY il.received_at ASC
      LIMIT ${limit} OFFSET ${offset}
    `);

    return parseCostLotsReport({
      lots: result.rows || [],
      total: Number(countResult.rows?.[0]?.total) || 0,
    });
  }

  // ---------------------------------------------------------------------------
  // LOT-COST CSV UPLOAD (cost legacy / provisional lots in bulk)
  // ---------------------------------------------------------------------------

  /** Distinct variant SKUs that have un-costed lots — the per-piece CSV template source. */
  async getUncostedVariants(): Promise<any[]> {
    const result = await this.db.execute(sql`
      SELECT DISTINCT pv.sku
      FROM inventory.inventory_lots il
      JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
      WHERE il.status = 'active' AND il.qty_on_hand > 0
        AND (il.cost_provisional = 1 OR COALESCE(il.total_unit_cost_mills, 0) = 0)
      ORDER BY pv.sku
    `);
    return result.rows || [];
  }

  /**
   * Set a lot's PRODUCT cost in mills (authoritative): po = product, total = po + packaging
   * + landed, cents mirrors derived, provisional cleared, cost_source → 'manual'. Cascades the
   * new total to any booked COGS rows. Used by the lot-cost CSV upload to cost legacy stock.
   */
  async setLotProductCostMills(
    lotId: number,
    productCostMills: number,
    reason: string = 'csv_cost_upload',
    options?: { requireFillMissingEligible?: boolean },
  ): Promise<{ lotId: number; lotNumber: string; sku: string; oldCostCents: number; newCostCents: number } | null> {
    const revalue = await this.revalueLotCostMills({
      lotId,
      productCostMills,
      costSource: "manual",
      reason,
      requireFillMissingEligible: options?.requireFillMissingEligible,
    });
    if (!revalue) return null;
    return {
      lotId: revalue.lotId,
      lotNumber: revalue.lotNumber,
      sku: revalue.sku,
      oldCostCents: revalue.oldCostCents,
      newCostCents: revalue.newCostCents,
    };
  }

  /**
   * Manually recost ANY lot (correction / override) by per-piece cost. Looks up the lot's
   * units_per_variant and sets the lot cost = per_piece × upv (mills) via setLotProductCostMills
   * — cent mirrors, provisional cleared, cost_source → 'manual', cascade to booked COGS, and an
   * audit row in cost_adjustment_log with the given reason. Works on PO/landed/manual lots alike.
   */
  async recostLotPerPiece(
    lotId: number, perPieceMills: number, reason: string, actorId?: string,
  ): Promise<{ lotId: number; lotNumber: string; sku: string; oldCostCents: number; newCostCents: number } | null> {
    this.assertNonNegativeMills(perPieceMills, "perPieceMills");
    if (!reason.trim()) throw new Error("Manual cost correction requires a reason");
    return this.runInTransaction(async (tx) => {
      await lockInventoryCostGraph(tx);
      const result = await tx.execute(sql`
        SELECT COALESCE(origin.units_per_variant_snapshot,pv.units_per_variant) AS upv
        FROM inventory.inventory_lots lot JOIN catalog.product_variants pv ON pv.id=lot.product_variant_id
        LEFT JOIN inventory.effective_lot_cost_origins origin ON origin.inventory_lot_id=lot.id
        WHERE lot.id=${lotId} FOR SHARE OF pv
      `);
      if (!result.rows[0]) return null;
      const upv = costInteger(result.rows[0].upv, "lot.unitsPerVariant", 1);
      return this.revalueLotCostMills({ lotId, productCostMills: costInteger((BigInt(perPieceMills) * BigInt(upv)).toString(), "manual.productMills"),
        costSource: "manual", reason, actorId }, tx);
    });
  }

  /**
   * Apply a parsed per-piece lot-cost CSV. Each row sets one variant SKU's per-PIECE cost; every
   * un-costed (provisional / zero) active lot of that variant is costed as per_piece ×
   * units_per_variant (mills). It never clobbers a real cost layer. preview (apply=false)
   * computes changes without writing.
   */
  async applyLotCostUpload(
    rawRows: Record<string, any>[],
    apply: boolean,
  ): Promise<{ results: any[]; summary: { rows: number; lotsAffected: number; errors: number } }> {
    const results: any[] = [];
    for (const raw of rawRows) {
      const parsed = parseLotCostCsvRow(raw);
      if (!parsed.ok) { results.push({ status: 'error', message: parsed.error, raw }); continue; }

      const perPieceCents = millsToCents(parsed.costPerPieceMills);
      const lotsRes = await this.db.execute(sql`
        SELECT il.id, il.lot_number, pv.sku, pv.units_per_variant AS upv, wl.code AS loc,
               il.qty_on_hand, COALESCE(il.total_unit_cost_cents, 0) AS old_cents
        FROM inventory.inventory_lots il
        JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
        LEFT JOIN warehouse.warehouse_locations wl ON wl.id = il.warehouse_location_id
        WHERE UPPER(pv.sku) = UPPER(${parsed.sku}) AND il.status = 'active' AND il.qty_on_hand > 0
          AND (il.cost_provisional = 1 OR COALESCE(il.total_unit_cost_mills, 0) = 0)`);
      const lots = lotsRes.rows || [];
      if (lots.length === 0) {
        results.push({ status: 'no_match', sku: parsed.sku, message: 'no un-costed lots for SKU' });
        continue;
      }
      for (const lot of lots) {
        const upv = Number(lot.upv) || 1;
        const perVariantMills = parsed.costPerPieceMills * upv; // per-piece × pack size
        if (apply) {
          const updated = await this.setLotProductCostMills(
            Number(lot.id),
            perVariantMills,
            "csv_cost_upload",
            { requireFillMissingEligible: true },
          );
          if (!updated) {
            results.push({
              status: 'skipped',
              sku: lot.sku,
              upv,
              lotNumber: lot.lot_number,
              location: lot.loc,
              qty: Number(lot.qty_on_hand),
              message: 'lot was concurrently costed or is no longer eligible for fill-missing upload',
            });
            continue;
          }
        }
        results.push({
          status: apply ? 'applied' : 'preview',
          sku: lot.sku,
          upv,
          lotNumber: lot.lot_number,
          location: lot.loc,
          qty: Number(lot.qty_on_hand),
          perPieceCents,
          perPieceMills: parsed.costPerPieceMills,
          oldCostCents: readIntegerCents(lot.old_cents, "old cost", true),
          newCostCents: millsToCents(perVariantMills),
          newCostMills: perVariantMills,
        });
      }
    }
    const lotsAffected = results.filter(r => r.status === 'applied' || r.status === 'preview').length;
    const errors = results.filter(r => r.status === 'error' || r.status === 'no_match').length;
    return { results, summary: { rows: rawRows.length, lotsAffected, errors } };
  }

  // ---------------------------------------------------------------------------
  // UPDATE MANUAL LOT
  // ---------------------------------------------------------------------------

  async updateManualLot(lotId: number, updates: {
    unitCostCents?: number;
    unitCostMills?: number;
    batchNumber?: string;
    notes?: string;
  }): Promise<boolean> {
    // Verify it's a manual lot
    const result = await this.db.execute(sql`
      SELECT cost_source FROM inventory.inventory_lots WHERE id = ${lotId}
    `);
    if (!result.rows?.[0] || result.rows[0].cost_source !== 'manual') {
      return false;
    }

    if (updates.unitCostMills !== undefined || updates.unitCostCents !== undefined) {
      const productCostMills = updates.unitCostMills !== undefined
        ? updates.unitCostMills
        : centsToMills(updates.unitCostCents!);
      const revalue = await this.revalueLotCostMills({
        lotId,
        productCostMills,
        costSource: "manual",
        reason: "manual_lot_update",
        requiredCostSource: "manual",
      });
      if (!revalue) return false;
    }
    if (updates.batchNumber !== undefined) {
      await this.db.execute(sql`
        UPDATE inventory_lots SET batch_number = ${updates.batchNumber} WHERE id = ${lotId}
      `);
    }
    if (updates.notes !== undefined) {
      await this.db.execute(sql`
        UPDATE inventory_lots SET notes = ${updates.notes} WHERE id = ${lotId}
      `);
    }

    return true;
  }

  // ---------------------------------------------------------------------------
  // DELETE MANUAL LOT
  // ---------------------------------------------------------------------------

  async deleteManualLot(lotId: number): Promise<boolean> {
    const result = await this.db.execute(sql`
      SELECT cost_source, qty_consumed FROM inventory.inventory_lots WHERE id = ${lotId}
    `);
    const lot = result.rows?.[0];
    if (!lot || lot.cost_source !== 'manual') return false;
    if (Number(lot.qty_consumed) > 0) return false; // Can't delete consumed lots

    await this.db.execute(sql`
      UPDATE inventory_lots SET status = 'depleted' WHERE id = ${lotId}
    `);
    return true;
  }

  // ---------------------------------------------------------------------------
  // GET MANUAL LOTS
  // ---------------------------------------------------------------------------

  async getManualLots(): Promise<any[]> {
    const result = await this.db.execute(sql`
      SELECT il.*,
             il.po_unit_cost_cents,
             il.landed_cost_cents,
             il.total_unit_cost_cents,
             il.qty_received,
             il.qty_consumed,
             il.cost_source,
             il.batch_number,
             pv.sku,
             p.name as product_name
      FROM inventory.inventory_lots il
      JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
      JOIN catalog.products p ON p.id = pv.product_id
      WHERE il.cost_source = 'manual' AND il.status = 'active'
      ORDER BY il.created_at DESC
    `);
    return result.rows || [];
  }

  // ---------------------------------------------------------------------------
  // HELPERS
  // ---------------------------------------------------------------------------

  private async generateLotNumber(now: Date): Promise<string> {
    return allocateDocumentNumber(this.db, { kind: "lot", prefix: documentNumberPrefix("LOT", now, "utc") });
  }

  // ---------------------------------------------------------------------------
  // BACKFILL LOT COSTS BY SKU (manual upload)
  // ---------------------------------------------------------------------------

  /**
   * Backfill zero-cost lots from a user-provided SKU→cost mapping.
   * For each entry, finds all lots where unitCostCents = 0 for that variant
   * and stamps the provided cost. Cascades to COGS rows.
   *
   * Designed for one-time historical backfill where most inventory was loaded
   * without POs.
   */
  async backfillLotCostsBySku(
    entries: Array<{ sku: string; unitCostCents: number }>,
  ): Promise<{
    processed: number;
    lotsUpdated: number;
    cogsRowsUpdated: number;
    skipped: Array<{ sku: string; reason: string }>;
  }> {
    let processed = 0;
    let lotsUpdated = 0;
    let cogsRowsUpdated = 0;
    const skipped: Array<{ sku: string; reason: string }> = [];

    for (const entry of entries) {
      if (!entry.sku || entry.unitCostCents <= 0) {
        skipped.push({ sku: entry.sku || "(empty)", reason: "invalid_entry" });
        continue;
      }

      const variantResult = await this.db.execute(sql`
        SELECT id FROM catalog.product_variants
        WHERE UPPER(sku) = UPPER(${entry.sku})
        LIMIT 1
      `);
      const variant = variantResult.rows?.[0];
      if (!variant) {
        skipped.push({ sku: entry.sku, reason: "sku_not_found" });
        continue;
      }

      const variantId = variant.id;

      const lotsResult = await this.db.execute(sql`
        SELECT id, lot_number
        FROM inventory.inventory_lots
        WHERE product_variant_id = ${variantId}
          AND (
            COALESCE(total_unit_cost_mills, 0) = 0
            OR unit_cost_cents = 0
            OR unit_cost_cents IS NULL
          )
      `);
      const lots = lotsResult.rows || [];

      if (lots.length === 0) {
        skipped.push({ sku: entry.sku, reason: "no_zero_cost_lots" });
        processed++;
        continue;
      }

      for (const lot of lots) {
        const revalue = await this.revalueLotCostMills({
          lotId: Number(lot.id),
          productCostMills: centsToMills(entry.unitCostCents),
          costSource: "backfill",
          reason: "backfill",
          skipVariantRollup: true,
        });
        if (revalue) {
          cogsRowsUpdated += revalue.cogsRowsUpdated;
        }
        lotsUpdated++;
      }

      // Update variant catalog costs so future lots pick this up via the resolver
      await updateVariantBackfillCostsInCatalog(this.db, variantId, entry.unitCostCents);

      processed++;
    }

    return { processed, lotsUpdated, cogsRowsUpdated, skipped };
  }

  /**
   * A closed shipment may only stamp already-approved costs. Mixed descendants
   * must keep their provisional state until every contributing source is final.
   * Stamp `cost_source = 'po_landed'` (preserving `'manual'`) on eligible lots of
   * that shipment and their conversion/transfer descendants whose PO lines do not
   * use receipt-segmented AP invoice provisional tracking.
   */
  async markClosedShipmentLotsFinalizedInTx(
    tx: any,
    shipmentId: number,
    nonReceiptCostedPoLineIds: readonly number[],
  ): Promise<number> {
    const cleanShipmentId = costInteger(shipmentId, "shipmentId", 1);
    await lockInventoryCostGraph(tx);
    const poLineIds = await readApprovedValuationLines(tx, nonReceiptCostedPoLineIds);
    if (poLineIds.length === 0) return 0;

    const updated = await tx.execute(sql`
      WITH RECURSIVE root_lots AS (
        SELECT il.id
        FROM inventory.inventory_lots il
        JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
        WHERE il.inbound_shipment_id = ${cleanShipmentId}
          AND (
            il.po_line_id = ANY(${sql.param(poLineIds)}::int[])
            OR (
              il.po_line_id IS NULL
              AND EXISTS (
                SELECT 1
                FROM procurement.purchase_order_lines pol
                WHERE pol.id = ANY(${sql.param(poLineIds)}::int[])
                  AND pol.purchase_order_id = il.purchase_order_id
                  AND pol.product_id = pv.product_id
              )
            )
          )
        UNION
        SELECT origin.inventory_lot_id AS id
        FROM inventory.effective_lot_cost_origins origin
        JOIN procurement.inbound_shipment_lines isl ON isl.id = origin.inbound_shipment_line_id
        WHERE isl.inbound_shipment_id = ${cleanShipmentId}
          AND origin.purchase_order_line_id = ANY(${sql.param(poLineIds)}::int[])
      ),
      descendant_graph(id) AS (
        SELECT id FROM root_lots
        UNION
        SELECT edge.output_lot_id
        FROM inventory.lot_cost_contributions edge
        JOIN descendant_graph g ON g.id = edge.source_lot_id
      )
      UPDATE inventory.inventory_lots il
      SET cost_source = CASE
            WHEN il.cost_source IN ('po', 'cost_revision') THEN 'po_landed'
            ELSE il.cost_source
          END
      FROM descendant_graph g
      WHERE il.id = g.id
        AND il.cost_provisional = 0
        AND il.cost_source IN ('po', 'cost_revision')
      RETURNING il.id
    `);
    return updated.rows?.length ?? 0;
  }

  /**
   * Backfill finalized or provisional landed costs onto legacy pre-`lot_cost_origins`
   * shipment lots AND any child broken-pack / transferred lots in `inventory.lot_cost_contributions`,
   * cascading into `oms.order_item_costs`, `inventory.cost_adjustment_log`, and `catalog.product_variants`.
   */
  async revalueLegacyShipmentLotsFromSnapshotsInTx(
    tx: any,
    params: {
      shipmentId: number;
      lineShares: ReadonlyArray<{
        purchaseOrderId: number;
        purchaseOrderLineId: number;
        netAllocatedCents: number;
        qtyShipped: number;
      }>;
      actorId: string;
      recordedAt: Date;
      clearProvisional: boolean;
      reason?: string;
    },
  ): Promise<{
    rootLotsUpdated: number;
    childLotsUpdated: number;
    cogsRowsUpdated: number;
    totalCogsDeltaCents: number;
    lotChanges: Array<{
      lotId: number;
      lotNumber: string;
      sku: string;
      unitsPerVariant: number;
      isChildLot: boolean;
      oldLandedMills: number;
      newLandedMills: number;
      oldTotalMills: number;
      newTotalMills: number;
      qtyOnHand: number;
      cogsRowsUpdated: number;
    }>;
  }> {
    await lockInventoryCostGraph(tx);
    const cleanShipmentId = costInteger(params.shipmentId, "shipmentId", 1);
    const shareByPoLineId = new Map<number, {
      purchaseOrderId: number;
      purchaseOrderLineId: number;
      netAllocatedCents: number;
      qtyShipped: number;
    }>();
    for (const share of params.lineShares) {
      const poLineId = costInteger(share.purchaseOrderLineId, "purchaseOrderLineId", 1);
      const existing = shareByPoLineId.get(poLineId);
      if (existing) {
        existing.netAllocatedCents = readIntegerCents(
          BigInt(existing.netAllocatedCents) + BigInt(readIntegerCents(share.netAllocatedCents, "netAllocatedCents", true)),
          "combinedNetAllocatedCents",
          true,
        );
        existing.qtyShipped += costInteger(share.qtyShipped, "qtyShipped", 1);
      } else {
        shareByPoLineId.set(poLineId, {
          purchaseOrderId: costInteger(share.purchaseOrderId, "purchaseOrderId", 1),
          purchaseOrderLineId: poLineId,
          netAllocatedCents: readIntegerCents(share.netAllocatedCents, "netAllocatedCents", true),
          qtyShipped: costInteger(share.qtyShipped, "qtyShipped", 1),
        });
      }
    }
    if (shareByPoLineId.size === 0) {
      return { rootLotsUpdated: 0, childLotsUpdated: 0, cogsRowsUpdated: 0, totalCogsDeltaCents: 0, lotChanges: [] };
    }

    const poLineIds = [...shareByPoLineId.keys()];
    const rootRes = await tx.execute(sql`
      SELECT
        il.*,
        pv.sku,
        GREATEST(COALESCE(pv.units_per_variant, 1), 1) AS units_per_variant,
        COALESCE(
          il.po_line_id,
          (
            SELECT CASE WHEN COUNT(*) = 1 THEN MIN(pol.id) ELSE NULL END
            FROM procurement.purchase_order_lines pol
            WHERE pol.id = ANY(${sql.param(poLineIds)}::int[])
              AND (il.purchase_order_id IS NULL OR pol.purchase_order_id = il.purchase_order_id)
              AND pol.product_id = pv.product_id
          )
        ) AS resolved_po_line_id
      FROM inventory.inventory_lots il
      JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
      WHERE il.inbound_shipment_id = ${cleanShipmentId}
        AND NOT EXISTS (
          SELECT 1 FROM inventory.effective_lot_cost_origins origin
          WHERE origin.inventory_lot_id = il.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM inventory.lot_cost_contributions edge
          WHERE edge.output_lot_id = il.id
        )
      ORDER BY il.id ASC
      FOR UPDATE OF il
    `);

    let rootLotsUpdated = 0;
    let childLotsUpdated = 0;
    let cogsRowsUpdated = 0;
    let totalCogsDeltaBig = BigInt(0);
    const lotChanges: Array<{
      lotId: number;
      lotNumber: string;
      sku: string;
      unitsPerVariant: number;
      isChildLot: boolean;
      oldLandedMills: number;
      newLandedMills: number;
      oldTotalMills: number;
      newTotalMills: number;
      qtyOnHand: number;
      cogsRowsUpdated: number;
    }> = [];

    const computedLandedByLotId = new Map<number, number>();
    const rootLotIds: number[] = [];
    const reason = params.reason ?? `legacy_shipment_landed_backfill:${cleanShipmentId}`;

    for (const root of rootRes.rows ?? []) {
      if (root.resolved_po_line_id == null) continue;
      const lotId = costInteger(root.id, "root.id", 1);
      const poLineId = costInteger(root.resolved_po_line_id, "root.poLineId", 1);
      const share = shareByPoLineId.get(poLineId);
      if (!share || share.qtyShipped <= 0) continue;

      const upv = Math.max(1, Number(root.units_per_variant ?? 1));
      const newLandedMills = perUnitMills(
        Math.max(0, share.netAllocatedCents) * 100 * upv,
        share.qtyShipped,
      );
      const current = normalizeLotCosts(root);
      const oldLandedMills = moneyToSafeNumber(current.landedMills, "oldLandedMills");
      const oldTotalMills = moneyToSafeNumber(current.totalMills, "oldTotalMills");
      computedLandedByLotId.set(lotId, newLandedMills);
      rootLotIds.push(lotId);

      const needsProvisionalClear = params.clearProvisional && Number(root.cost_provisional ?? 0) === 1;
      if (oldLandedMills === newLandedMills && !needsProvisionalClear) continue;

      const revalued = await this.revalueLotCostMills(
        {
          lotId,
          landedCostMills: newLandedMills,
          costSource: params.clearProvisional ? "po_landed" : "cost_revision",
          reason,
          actorId: params.actorId,
          clearProvisional: params.clearProvisional,
          preserveExistingCostSourceUnlessPo: true,
          recordedAt: params.recordedAt,
        },
        tx,
      );
      if (!revalued) continue;

      const newTotalMills = costInteger(
        (current.poMills + current.packagingMills + BigInt(newLandedMills)).toString(),
        "newTotalMills",
      );
      rootLotsUpdated += 1;
      cogsRowsUpdated += revalued.cogsRowsUpdated;
      totalCogsDeltaBig += BigInt(revalued.totalCogsDeltaCents);
      lotChanges.push({
        lotId,
        lotNumber: String(root.lot_number ?? lotId),
        sku: String(root.sku ?? ""),
        unitsPerVariant: upv,
        isChildLot: false,
        oldLandedMills,
        newLandedMills,
        oldTotalMills,
        newTotalMills,
        qtyOnHand: Math.max(0, Number(root.qty_on_hand ?? 0)),
        cogsRowsUpdated: revalued.cogsRowsUpdated,
      });
    }

    if (rootLotIds.length > 0) {
      const descRes = await tx.execute(sql`
        WITH RECURSIVE descendants(id) AS (
          SELECT unnest(${sql.param(rootLotIds)}::int[])
          UNION
          SELECT edge.output_lot_id
          FROM inventory.lot_cost_contributions edge
          JOIN descendants d ON d.id = edge.source_lot_id
        )
        SELECT
          edge.id AS edge_id,
          edge.source_lot_id,
          edge.output_lot_id,
          edge.source_qty,
          edge.output_qty
        FROM inventory.lot_cost_contributions edge
        WHERE edge.output_lot_id IN (SELECT id FROM descendants)
        ORDER BY edge.id ASC
      `);

      const edgesByOutput = new Map<number, Array<{ sourceLotId: number; sourceQty: number; outputQty: number }>>();
      for (const edge of descRes.rows ?? []) {
        const outputLotId = costInteger(edge.output_lot_id, "edge.outputLotId", 1);
        if (computedLandedByLotId.has(outputLotId)) continue;
        const list = edgesByOutput.get(outputLotId) ?? [];
        list.push({
          sourceLotId: costInteger(edge.source_lot_id, "edge.sourceLotId", 1),
          sourceQty: costInteger(edge.source_qty, "edge.sourceQty", 1),
          outputQty: costInteger(edge.output_qty, "edge.outputQty", 1),
        });
        edgesByOutput.set(outputLotId, list);
      }

      const pendingOutputs = new Set(edgesByOutput.keys());
      while (pendingOutputs.size > 0) {
        let advanced = false;
        for (const outputLotId of [...pendingOutputs]) {
          const inputs = edgesByOutput.get(outputLotId) ?? [];
          if (inputs.length === 0) {
            pendingOutputs.delete(outputLotId);
            continue;
          }
          let allParentsKnown = true;
          for (const inp of inputs) {
            if (!computedLandedByLotId.has(inp.sourceLotId)) {
              if (pendingOutputs.has(inp.sourceLotId)) {
                allParentsKnown = false;
                break;
              }
              const extParent = await tx.execute(sql`
                SELECT * FROM inventory.inventory_lots WHERE id = ${inp.sourceLotId}
              `);
              const extRow = extParent.rows?.[0];
              computedLandedByLotId.set(
                inp.sourceLotId,
                extRow ? moneyToSafeNumber(normalizeLotCosts(extRow).landedMills, "extParentLandedMills") : 0,
              );
            }
          }
          if (!allParentsKnown) continue;

          const outputQty = Math.max(1, inputs[0].outputQty);
          let numeratorBig = BigInt(0);
          for (const inp of inputs) {
            const parentLanded = BigInt(computedLandedByLotId.get(inp.sourceLotId) ?? 0);
            numeratorBig += parentLanded * BigInt(inp.sourceQty);
          }
          const denomBig = BigInt(outputQty);
          const childLandedMills = costInteger(
            ((numeratorBig * BigInt(2) + denomBig) / (denomBig * BigInt(2))).toString(),
            "childLandedMills",
          );
          computedLandedByLotId.set(outputLotId, childLandedMills);
          pendingOutputs.delete(outputLotId);
          advanced = true;

          const childRes = await tx.execute(sql`
            SELECT
              il.*,
              pv.sku,
              GREATEST(COALESCE(pv.units_per_variant, 1), 1) AS units_per_variant
            FROM inventory.inventory_lots il
            JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
            WHERE il.id = ${outputLotId}
            FOR UPDATE OF il
          `);
          const childRow = childRes.rows?.[0];
          if (!childRow) continue;

          const current = normalizeLotCosts(childRow);
          const oldLandedMills = moneyToSafeNumber(current.landedMills, "childOldLandedMills");
          const oldTotalMills = moneyToSafeNumber(current.totalMills, "childOldTotalMills");
          const needsProvisionalClear = params.clearProvisional && Number(childRow.cost_provisional ?? 0) === 1;
          if (oldLandedMills === childLandedMills && !needsProvisionalClear) continue;

          const revalued = await this.revalueLotCostMills(
            {
              lotId: outputLotId,
              landedCostMills: childLandedMills,
              costSource: params.clearProvisional ? "po_landed" : "cost_revision",
              reason,
              actorId: params.actorId,
              clearProvisional: params.clearProvisional,
              preserveExistingCostSourceUnlessPo: true,
              recordedAt: params.recordedAt,
            },
            tx,
          );
          if (!revalued) continue;

          const newTotalMills = costInteger(
            (current.poMills + current.packagingMills + BigInt(childLandedMills)).toString(),
            "childNewTotalMills",
          );
          childLotsUpdated += 1;
          cogsRowsUpdated += revalued.cogsRowsUpdated;
          totalCogsDeltaBig += BigInt(revalued.totalCogsDeltaCents);
          lotChanges.push({
            lotId: outputLotId,
            lotNumber: String(childRow.lot_number ?? outputLotId),
            sku: String(childRow.sku ?? ""),
            unitsPerVariant: Math.max(1, Number(childRow.units_per_variant ?? 1)),
            isChildLot: true,
            oldLandedMills,
            newLandedMills: childLandedMills,
            oldTotalMills,
            newTotalMills,
            qtyOnHand: Math.max(0, Number(childRow.qty_on_hand ?? 0)),
            cogsRowsUpdated: revalued.cogsRowsUpdated,
          });
        }
        if (!advanced) break;
      }
    }

    return {
      rootLotsUpdated,
      childLotsUpdated,
      cogsRowsUpdated,
      totalCogsDeltaCents: costInteger(
        totalCogsDeltaBig.toString(),
        "legacyTotalCogsDeltaCents",
        -Number.MAX_SAFE_INTEGER,
      ),
      lotChanges,
    };
  }

  withTx(tx: any): COGSService {
    return new COGSService(tx, this.clock, true);
  }
}

// ─── Factory ────────────────────────────────────────────────────────

export function createCOGSService(db: any) {
  return new COGSService(db);
}
