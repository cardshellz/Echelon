import {
  db as defaultDb, eq, and, or, sql, desc, asc, gte, lte, like,
  type InventoryLevel, type InsertInventoryLevel,
  type InventoryTransaction, type InsertInventoryTransaction,
  type AdjustmentReason, type InsertAdjustmentReason,
  type ChannelFeed, type InsertChannelFeed,
  type ProductVariant,
  inventoryLevels, inventoryTransactions, adjustmentReasons,
  channelFeeds, productVariants, warehouseLocations, productLocations,
} from "../../../storage/base";
import { repointPendingWmsOrderItemsForInventoryTransfer } from "../../wms/order-intake-and-items.api";
import { getTableColumns } from "drizzle-orm";
import { interpretInventoryShipmentQuantity, type InventoryShipmentQuantityEvidence } from "@shared/inventory/shipment-quantity";
import { shipmentQuantityEvidenceProjection } from "./shipment-quantity-evidence.sql";
import { openOperationalQuantityPosting } from "./operational-quantity-posting";
import { lockInventoryCostGraph } from "./cost-evidence.repository";
import { InventoryLotService } from "../application/lots.service";
import {
  updateChannelFeedByIdInChannels,
  insertChannelFeedInChannels,
  updateChannelFeedSyncStatusByIdInChannels,
} from "../../channels/channel-feed-listing-mutations.api";

export type InventoryTransactionHistory = InventoryTransaction & {
  shipmentQuantityEvidence: InventoryShipmentQuantityEvidence;
};

function transactionHistoryRow(row: InventoryTransaction & { rawShipmentQuantityEvidence: unknown }): InventoryTransactionHistory {
  const { rawShipmentQuantityEvidence, ...transaction } = row;
  return { ...transaction, shipmentQuantityEvidence: interpretInventoryShipmentQuantity(rawShipmentQuantityEvidence) };
}

export interface IInventoryStorage {
  getAllInventoryLevels(tx?: any): Promise<InventoryLevel[]>;
  getInventoryLevelsByProductVariantId(productVariantId: number): Promise<InventoryLevel[]>;
  getInventoryLevelByLocationAndVariant(warehouseLocationId: number, productVariantId: number, tx?: any): Promise<InventoryLevel | undefined>;
  lockInventoryLevel(warehouseLocationId: number, productVariantId: number, tx: any): Promise<InventoryLevel | undefined>;
  createInventoryLevel(level: InsertInventoryLevel, tx?: any): Promise<InventoryLevel>;
  upsertInventoryLevel(level: InsertInventoryLevel, tx?: any): Promise<InventoryLevel>;
  adjustInventoryLevel(id: number, adjustments: { variantQty?: number; reservedQty?: number; pickedQty?: number; backorderQty?: number }, tx?: any): Promise<InventoryLevel | null>;
  updateInventoryLevel(id: number, updates: { productVariantId?: number; variantQty?: number }, tx?: any): Promise<InventoryLevel | null>;
  getTotalOnHandByProductVariantId(productVariantId: number, pickableOnly?: boolean): Promise<number>;
  getTotalReservedByProductVariantId(productVariantId: number): Promise<number>;

  createInventoryTransaction(transaction: InsertInventoryTransaction, tx?: any): Promise<InventoryTransaction>;
  getInventoryTransactionsByProductVariantId(productVariantId: number, limit?: number): Promise<InventoryTransactionHistory[]>;
  getInventoryTransactions(filters: {
    batchId?: string;
    transactionType?: string;
    startDate?: Date;
    endDate?: Date;
    locationId?: number;
    limit?: number;
    offset?: number;
  }): Promise<InventoryTransactionHistory[]>;

  executeTransfer(params: {
    commandKey?: string;
    fromLocationId: number;
    toLocationId: number;
    productVariantId: number;
    quantity: number;
    userId: string;
    notes?: string;
    referenceType?: string;
    referenceId?: string;
  }, tx?: any): Promise<InventoryTransaction>;
  getTransferHistory(limit?: number): Promise<{
    id: number;
    fromLocation: string;
    toLocation: string;
    sku: string;
    productName: string;
    quantity: number;
    userId: string;
    createdAt: Date;
    canUndo: boolean;
  }[]>;
  undoTransfer(transactionId: number, userId: string): Promise<InventoryTransaction>;

  getAllAdjustmentReasons(): Promise<AdjustmentReason[]>;
  getActiveAdjustmentReasons(): Promise<AdjustmentReason[]>;
  getAdjustmentReasonByCode(code: string): Promise<AdjustmentReason | undefined>;
  getAdjustmentReasonById(id: number): Promise<AdjustmentReason | undefined>;
  createAdjustmentReason(reason: InsertAdjustmentReason): Promise<AdjustmentReason>;
  updateAdjustmentReason(id: number, updates: Partial<InsertAdjustmentReason>): Promise<AdjustmentReason | null>;

  getChannelFeedsByProductVariantId(productVariantId: number): Promise<ChannelFeed[]>;
  getChannelFeedByVariantAndChannel(productVariantId: number, channelType: string): Promise<ChannelFeed | undefined>;
  upsertChannelFeed(feed: InsertChannelFeed): Promise<ChannelFeed>;
  updateChannelFeedSyncStatus(id: number, qty: number): Promise<ChannelFeed | null>;
  getChannelFeedsByChannel(channelType: string): Promise<(ChannelFeed & { variant: ProductVariant })[]>;

  hasInventoryAtLocation(warehouseLocationId: number): Promise<boolean>;

  getInventoryLevelById(id: number): Promise<InventoryLevel | undefined>;
  deleteInventoryLevel(id: number): Promise<void>;
  hasProductLocationAssignment(productVariantId: number, warehouseLocationId: number): Promise<boolean>;
  getAssignedLocationIdsForVariant(productVariantId: number): Promise<number[]>;

  searchSkusByLocation(locationId: number, limit: number, searchPattern?: string): Promise<Record<string, unknown>[]>;
  searchSkusByPattern(searchPattern: string, limit: number): Promise<Record<string, unknown>[]>;
  searchSkuLocations(searchPattern: string): Promise<Record<string, unknown>[]>;
  getSourceInventoryForConversion(variantId: number, locationId?: number): Promise<Record<string, unknown>[]>;

  getInventoryLevelsSummary(warehouseId?: number | null): Promise<Record<string, unknown>[]>;
  getInventoryByBin(warehouseId?: number | null, search?: string): Promise<Record<string, unknown>[]>;
  getVariantLocationBreakdown(variantId: number, warehouseId?: number | null): Promise<Record<string, unknown>[]>;
  getInventoryExport(): Promise<Record<string, unknown>[]>;

  getSyncHealthStats(): Promise<Record<string, unknown>>;
  getDebugOrderDates(orderNumber: string): Promise<Record<string, unknown> | null>;
  getDebugSyncStatus(): Promise<{ missingCount: number; sampleOrders: Record<string, unknown>[] }>;
}

export function createInventoryMethods(
  // Both pool and caller-owned client executors expose these query methods.
  // This repository never acquires a connection through the driver $client.
  db: Omit<typeof defaultDb, "$client"> = defaultDb,
): IInventoryStorage {
  return {
  async getAllInventoryLevels(tx?: any): Promise<InventoryLevel[]> {
    return await (tx || db).select().from(inventoryLevels);
  },

  async getInventoryLevelsByProductVariantId(productVariantId: number): Promise<InventoryLevel[]> {
    return await db
      .select()
      .from(inventoryLevels)
      .where(eq(inventoryLevels.productVariantId, productVariantId));
  },

  async getInventoryLevelByLocationAndVariant(warehouseLocationId: number, productVariantId: number, tx?: any): Promise<InventoryLevel | undefined> {
    const result = await (tx || db)
      .select()
      .from(inventoryLevels)
      .where(and(
        eq(inventoryLevels.warehouseLocationId, warehouseLocationId),
        eq(inventoryLevels.productVariantId, productVariantId)
      ));
    return result[0];
  },

  async lockInventoryLevel(warehouseLocationId: number, productVariantId: number, tx: any): Promise<InventoryLevel | undefined> {
    if (!tx) throw new Error("Transaction is required for lockInventoryLevel");
    const result = await tx.execute(sql`
      SELECT * FROM inventory.inventory_levels
      WHERE warehouse_location_id = ${warehouseLocationId}
        AND product_variant_id = ${productVariantId}
      FOR UPDATE LIMIT 1
    `);

    if (!result.rows || result.rows.length === 0) return undefined;

    const row = result.rows[0];
    return {
      id: row.id,
      warehouseLocationId: row.warehouse_location_id,
      productVariantId: row.product_variant_id,
      variantQty: row.variant_qty,
      reservedQty: row.reserved_qty,
      pickedQty: row.picked_qty,
      packedQty: row.packed_qty,
      backorderQty: row.backorder_qty,
      updatedAt: row.updated_at
    } as InventoryLevel;
  },

  async createInventoryLevel(level: InsertInventoryLevel, tx: any = db): Promise<InventoryLevel> {
    const result = await tx.insert(inventoryLevels).values(level).returning();
    return result[0];
  },

  async upsertInventoryLevel(level: InsertInventoryLevel, tx: any = db): Promise<InventoryLevel> {
    if (!level.productVariantId) {
      throw new Error("productVariantId is required for upsertInventoryLevel");
    }

    // Atomic FOR UPDATE inside transaction if tx is passed
    const existingResult = await tx.execute(sql`
      SELECT id FROM inventory.inventory_levels
      WHERE warehouse_location_id = ${level.warehouseLocationId}
        AND product_variant_id = ${level.productVariantId}
      FOR UPDATE LIMIT 1
    `);

    const existing = existingResult.rows && existingResult.rows.length > 0 ? existingResult.rows[0] : null;

    if (existing) {
      const result = await tx
        .update(inventoryLevels)
        .set({ ...level, updatedAt: new Date() })
        .where(eq(inventoryLevels.id, existing.id))
        .returning();
      return result[0];
    } else {
      const result = await tx.insert(inventoryLevels).values(level).returning();
      return result[0];
    }
  },

  async adjustInventoryLevel(id: number, adjustments: { variantQty?: number; reservedQty?: number; pickedQty?: number; backorderQty?: number }, tx: any = db): Promise<InventoryLevel | null> {
    const updates: any = { updatedAt: new Date() };

    if (adjustments.variantQty !== undefined) {
      updates.variantQty = sql`${inventoryLevels.variantQty} + ${adjustments.variantQty}`;
    }
    if (adjustments.reservedQty !== undefined) {
      updates.reservedQty = sql`${inventoryLevels.reservedQty} + ${adjustments.reservedQty}`;
    }
    if (adjustments.pickedQty !== undefined) {
      updates.pickedQty = sql`${inventoryLevels.pickedQty} + ${adjustments.pickedQty}`;
    }
    if (adjustments.backorderQty !== undefined) {
      updates.backorderQty = sql`${inventoryLevels.backorderQty} + ${adjustments.backorderQty}`;
    }

    const result = await tx
      .update(inventoryLevels)
      .set(updates)
      .where(eq(inventoryLevels.id, id))
      .returning();
    return result[0] || null;
  },

  async updateInventoryLevel(id: number, updates: { productVariantId?: number; variantQty?: number }, tx: any = db): Promise<InventoryLevel | null> {
    const setValues: any = { updatedAt: new Date() };

    if (updates.productVariantId !== undefined) {
      setValues.productVariantId = updates.productVariantId;
    }
    if (updates.variantQty !== undefined) {
      setValues.variantQty = updates.variantQty;
    }

    const result = await tx
      .update(inventoryLevels)
      .set(setValues)
      .where(eq(inventoryLevels.id, id))
      .returning();
    return result[0] || null;
  },

  async getTotalOnHandByProductVariantId(productVariantId: number, pickableOnly: boolean = false): Promise<number> {
    if (pickableOnly) {
      const result = await db
        .select({ total: sql<number>`COALESCE(SUM(${inventoryLevels.variantQty}), 0)` })
        .from(inventoryLevels)
        .innerJoin(warehouseLocations, eq(inventoryLevels.warehouseLocationId, warehouseLocations.id))
        .where(and(
          eq(inventoryLevels.productVariantId, productVariantId),
          eq(warehouseLocations.isPickable, 1)
        ));
      return result[0]?.total || 0;
    } else {
      const result = await db
        .select({ total: sql<number>`COALESCE(SUM(${inventoryLevels.variantQty}), 0)` })
        .from(inventoryLevels)
        .where(eq(inventoryLevels.productVariantId, productVariantId));
      return result[0]?.total || 0;
    }
  },

  async getTotalReservedByProductVariantId(productVariantId: number): Promise<number> {
    const result = await db
      .select({ total: sql<number>`COALESCE(SUM(${inventoryLevels.reservedQty}), 0)` })
      .from(inventoryLevels)
      .where(eq(inventoryLevels.productVariantId, productVariantId));
    return result[0]?.total || 0;
  },

  async createInventoryTransaction(transaction: InsertInventoryTransaction, tx: any = db): Promise<InventoryTransaction> {
    const result = await tx.insert(inventoryTransactions).values(transaction).returning();
    return result[0];
  },

  async getInventoryTransactionsByProductVariantId(productVariantId: number, limit: number = 100): Promise<InventoryTransactionHistory[]> {
    const rows = await db
      .select({ ...getTableColumns(inventoryTransactions),
        rawShipmentQuantityEvidence: shipmentQuantityEvidenceProjection(sql`${inventoryTransactions}`),
      })
      .from(inventoryTransactions)
      .where(eq(inventoryTransactions.productVariantId, productVariantId))
      .orderBy(desc(inventoryTransactions.createdAt))
      .limit(limit);
    return rows.map(transactionHistoryRow);
  },

  async getInventoryTransactions(filters: {
    batchId?: string;
    transactionType?: string;
    startDate?: Date;
    endDate?: Date;
    locationId?: number;
    limit?: number;
    offset?: number;
  }): Promise<InventoryTransactionHistory[]> {
    const conditions = [];
    if (filters.batchId) conditions.push(eq(inventoryTransactions.batchId, filters.batchId));
    if (filters.transactionType) conditions.push(eq(inventoryTransactions.transactionType, filters.transactionType));
    if (filters.startDate) conditions.push(gte(inventoryTransactions.createdAt, filters.startDate));
    if (filters.endDate) conditions.push(lte(inventoryTransactions.createdAt, filters.endDate));
    if (filters.locationId) {
      conditions.push(or(
        eq(inventoryTransactions.fromLocationId, filters.locationId),
        eq(inventoryTransactions.toLocationId, filters.locationId),
      )!);
    }

    let query = db
      .select({ ...getTableColumns(inventoryTransactions),
        rawShipmentQuantityEvidence: shipmentQuantityEvidenceProjection(sql`${inventoryTransactions}`),
      })
      .from(inventoryTransactions)
      .orderBy(desc(inventoryTransactions.createdAt))
      .limit(filters.limit || 100)
      .offset(filters.offset || 0);

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    return (await query).map(transactionHistoryRow);
  },

  async executeTransfer(params: {
    commandKey?: string;
    fromLocationId: number;
    toLocationId: number;
    productVariantId: number;
    quantity: number;
    userId: string;
    notes?: string;
    referenceType?: string;
    referenceId?: string;
  }, tx: any = db): Promise<InventoryTransaction> {
    if (tx === db) {
      return await db.transaction(async (t) => {
        return await this.executeTransfer(params, t);
      });
    }

    const { fromLocationId, toLocationId, productVariantId, quantity, userId, notes, referenceType, referenceId } = params;
    const quantityPosting = await openOperationalQuantityPosting(tx);
    if (quantityPosting) {
      const replay = await quantityPosting.beginOperation(params.commandKey, { operation: "storage_transfer", ...params });
      if (replay) {
        const transaction = replay.result.transaction;
        if (!transaction || typeof transaction !== "object" || !Number.isInteger((transaction as InventoryTransaction).id)) {
          throw new Error("Stored transfer replay has an invalid transaction identity");
        }
        const restored = transaction as InventoryTransaction;
        const createdAt = new Date(restored.createdAt);
        if (!Number.isFinite(createdAt.getTime())) throw new Error("Stored transfer replay has an invalid receipt time");
        return { ...restored, createdAt, voidedAt: restored.voidedAt ? new Date(restored.voidedAt) : null };
      }
    }
    for (const value of [fromLocationId, toLocationId, productVariantId, quantity]) {
      if (!Number.isInteger(value) || value <= 0 || value > 2_147_483_647) {
        throw new Error("Transfer identities and quantity must be positive PostgreSQL integers");
      }
    }
    if (fromLocationId === toLocationId || !userId.trim()) {
      throw new Error("Transfer requires distinct locations and an actor");
    }
    await lockInventoryCostGraph(tx);
    const locations = (await tx.execute(sql`SELECT id, code, zone, warehouse_id, is_active, is_pickable, location_type, cycle_count_freeze_id
      FROM warehouse.warehouse_locations WHERE id IN (${fromLocationId}, ${toLocationId}) ORDER BY id FOR SHARE`)).rows as any[];
    if (locations.length !== 2 || locations.some((location: any) => location.is_active !== 1 || location.cycle_count_freeze_id !== null)
      || locations[0].warehouse_id == null || locations[0].warehouse_id !== locations[1].warehouse_id) {
      throw new Error("Transfer requires active unfrozen locations in the same warehouse");
    }
    const fromLocRow = locations.find((l: any) => Number(l.id) === fromLocationId)!;
    const toLocRow = locations.find((l: any) => Number(l.id) === toLocationId)!;
    if (quantityPosting) {
      await tx.execute(sql`SELECT id FROM inventory.inventory_levels
        WHERE warehouse_location_id IN (${fromLocationId}, ${toLocationId}) AND product_variant_id = ${productVariantId}
        ORDER BY warehouse_location_id, product_variant_id, id FOR UPDATE`);
    }

    const sourceResult = await tx.execute(sql`
      SELECT id, variant_qty, reserved_qty FROM inventory.inventory_levels
      WHERE warehouse_location_id = ${fromLocationId}
        AND product_variant_id = ${productVariantId}
      FOR UPDATE LIMIT 1
    `);

    const sourceLevel = sourceResult.rows && sourceResult.rows.length > 0 ? sourceResult.rows[0] : null;

    if (!sourceLevel || sourceLevel.variant_qty < quantity) {
      throw new Error(`Insufficient inventory at source location. Available: ${sourceLevel?.variant_qty || 0}`);
    }

    const variant = await tx.select().from(productVariants).where(eq(productVariants.id, productVariantId)).limit(1);
    if (!variant.length) {
      throw new Error("Variant not found");
    }

    // If pulling `quantity` on-hand out of the source would leave its reserved_qty
    // above its remaining on-hand (which violates check_reserved_lte_on_hand), the
    // spillover reserved must follow the stock. Mirrors the forward move-reserved
    // path in inventory.use-cases.transfer(); also makes undoTransfer correct when
    // it reverses a reserve-moved transfer. Bounded by reserved and by quantity.
    const sourceReserved = Number(sourceLevel.reserved_qty) || 0;
    const sourceOnHandAfter = Number(sourceLevel.variant_qty) - quantity;
    let reservedToMove = 0;
    if (sourceReserved > sourceOnHandAfter) {
      reservedToMove = Math.min(sourceReserved - sourceOnHandAfter, quantity, sourceReserved);
    }
    if (quantityPosting && reservedToMove > 0) throw new Error("Transfer cannot relocate canonical claim ownership; release and replan the claim first");
    if (!quantityPosting && reservedToMove > 0) {
      if (Number(toLocRow.is_pickable) !== 1) {
        throw new Error("Reserved order stock must move to a pickable destination bin");
      }
      const conflict = await tx.execute(sql`
        SELECT oi.id
        FROM wms.order_items oi
        JOIN wms.orders o ON o.id = oi.order_id
        JOIN catalog.product_variants pv ON UPPER(pv.sku) = UPPER(oi.sku)
        WHERE pv.id = ${productVariantId}
          AND UPPER(oi.location) = UPPER(${String(fromLocRow.code)})
          AND oi.requires_shipping = 1
          AND (oi.picked_quantity > 0 OR oi.status = 'picked')
          AND o.warehouse_status NOT IN ('shipped', 'cancelled', 'completed')
        LIMIT 1
      `);
      if (conflict.rows.length > 0) {
        throw new Error(`Cannot move reserved stock from ${String(fromLocRow.code)}: an order at this bin is mid-pick`);
      }
    }

    // Source: decrement on-hand and (if needed) reserved in a SINGLE update so the
    // row never transiently violates check_reserved_lte_on_hand.
    if (!quantityPosting) await tx
      .update(inventoryLevels)
      .set({
        variantQty: sql`${inventoryLevels.variantQty} - ${quantity}`,
        ...(reservedToMove > 0 ? { reservedQty: sql`${inventoryLevels.reservedQty} - ${reservedToMove}` } : {}),
        updatedAt: new Date()
      })
      .where(eq(inventoryLevels.id, sourceLevel.id));

    const destResult = await tx.execute(sql`
      SELECT id FROM inventory.inventory_levels
      WHERE warehouse_location_id = ${toLocationId}
        AND product_variant_id = ${productVariantId}
      FOR UPDATE LIMIT 1
    `);
    const destLevel = destResult.rows && destResult.rows.length > 0 ? destResult.rows[0] : null;

    if (destLevel) {
      if (!quantityPosting) await tx
        .update(inventoryLevels)
        .set({
          variantQty: sql`${inventoryLevels.variantQty} + ${quantity}`,
          ...(reservedToMove > 0 ? { reservedQty: sql`${inventoryLevels.reservedQty} + ${reservedToMove}` } : {}),
          updatedAt: new Date()
        })
        .where(eq(inventoryLevels.id, destLevel.id));
    } else {
      await tx.insert(inventoryLevels).values({
        warehouseLocationId: toLocationId,
        productVariantId: productVariantId,
        variantQty: quantityPosting ? 0 : quantity,
        reservedQty: reservedToMove,
        pickedQty: 0,
        packedQty: 0,
        backorderQty: 0
      });
    }

    // Re-point pending, un-started order lines (matched to the variant by SKU —
    // order_items has no variant FK) so the picker follows the stock to the new
    // bin. Bounded strictly to reservedToMove units.
    let repointed = 0;
    if (reservedToMove > 0) {
      repointed = await repointPendingWmsOrderItemsForInventoryTransfer(tx, {
        productVariantId,
        fromLocationCode: String(fromLocRow.code),
        toLocationCode: String(toLocRow.code),
        toZone: toLocRow.zone ?? "U",
        maxUnitsToRepoint: reservedToMove,
        warehouseId: Number(fromLocRow.warehouse_id),
      });
    }

    const batchId = `TRANSFER-${Date.now()}`;
    const transaction = await tx.insert(inventoryTransactions).values({
      productVariantId,
      fromLocationId,
      toLocationId,
      transactionType: "transfer",
      unitsPerVariantSnapshot: variant[0].unitsPerVariant,
      variantQtyDelta: quantity,
      variantQtyBefore: sourceLevel.variant_qty,
      variantQtyAfter: sourceLevel.variant_qty - quantity,
      batchId,
      sourceState: "on_hand",
      targetState: "on_hand",
      referenceType: referenceType ?? "internal",
      referenceId: referenceId ?? null,
      notes: notes || `Transfer by ${userId}`,
      userId
    }).returning();

    const receipt = transaction[0];
    const lotSvc = new InventoryLotService(tx);
    if (quantityPosting) {
      await lotSvc.transferLots({
        productVariantId,
        fromLocationId,
        toLocationId,
        qty: quantity,
        notes,
        actorId: userId,
        occurredAt: receipt.createdAt,
        operationKey: `inventory_transfer:${receipt.id}`,
        quantityPosting,
      });
      await quantityPosting.post({
        idempotencyKey: params.commandKey!, kind: "transfer", actor: userId,
        reason: notes || "Warehouse stock transfer", occurredAt: receipt.createdAt.toISOString(),
        reference: { type: "inventory_transaction", id: String(receipt.id) },
      });
      await quantityPosting.finishOperation({ transaction: receipt });
    } else {
      const existingLots = await lotSvc.getLotsAtLocation(productVariantId, fromLocationId);
      if (existingLots.length > 0) {
        await lotSvc.transferLots({
          productVariantId,
          fromLocationId,
          toLocationId,
          qty: quantity,
          notes,
          actorId: userId,
          occurredAt: receipt.createdAt,
          operationKey: `inventory_transfer:${receipt.id}`,
          reservedQtyToMove: reservedToMove,
        });
      }
    }

    // Separate ledger row for the reserved movement, for a complete audit trail.
    if (reservedToMove > 0) {
      await tx.insert(inventoryTransactions).values({
        productVariantId,
        fromLocationId,
        toLocationId,
        transactionType: "reserve_move",
        variantQtyDelta: reservedToMove,
        variantQtyBefore: sourceReserved,
        variantQtyAfter: sourceReserved - reservedToMove,
        batchId,
        sourceState: "reserved",
        targetState: "reserved",
        referenceType: referenceType ?? "internal",
        referenceId: referenceId ?? null,
        notes:
          `Moved ${reservedToMove} reserved unit(s) with stock transfer; ` +
          `re-pointed ${repointed} pending order line(s)` +
          (notes ? `. ${notes}` : ""),
        userId
      });
    }

    return transaction[0];
  },

  async getTransferHistory(limit: number = 50): Promise<{
    id: number;
    fromLocation: string;
    toLocation: string;
    sku: string;
    productName: string;
    quantity: number;
    userId: string;
    createdAt: Date;
    canUndo: boolean;
  }[]> {
    const results = await db
      .select({
        id: inventoryTransactions.id,
        fromLocationId: inventoryTransactions.fromLocationId,
        toLocationId: inventoryTransactions.toLocationId,
        productVariantId: inventoryTransactions.productVariantId,
        quantity: inventoryTransactions.variantQtyDelta,
        userId: inventoryTransactions.userId,
        createdAt: inventoryTransactions.createdAt,
        batchId: inventoryTransactions.batchId,
        referenceType: inventoryTransactions.referenceType,
        notes: inventoryTransactions.notes,
      })
      .from(inventoryTransactions)
      .where(eq(inventoryTransactions.transactionType, "transfer"))
      .orderBy(desc(inventoryTransactions.createdAt))
      .limit(limit);

    const txIds = results.map((r) => r.id);
    const creditedIds = new Set<number>();
    if (txIds.length > 0) {
      const regRes = await db.execute(sql`SELECT to_regclass('inventory.replen_transfer_credits') AS reg`);
      if (regRes.rows?.[0]?.reg) {
        const idSql = sql.join(txIds.map((id) => sql`${id}`), sql`, `);
        const creditRows = await db.execute(sql`
          SELECT transfer_id
          FROM inventory.replen_transfer_credits
          WHERE transfer_id IN (${idSql})
        `);
        for (const row of (creditRows.rows ?? []) as any[]) {
          creditedIds.add(Number(row.transfer_id));
        }
      }
    }

    const enriched = await Promise.all(results.map(async (row) => {
      const fromLoc = row.fromLocationId
        ? await db.select().from(warehouseLocations).where(eq(warehouseLocations.id, row.fromLocationId)).limit(1)
        : [];
      const toLoc = row.toLocationId
        ? await db.select().from(warehouseLocations).where(eq(warehouseLocations.id, row.toLocationId)).limit(1)
        : [];
      const variant = row.productVariantId
        ? await db.select().from(productVariants).where(eq(productVariants.id, row.productVariantId)).limit(1)
        : [];

      const reverseExists = await db
        .select({ id: inventoryTransactions.id })
        .from(inventoryTransactions)
        .where(and(
          eq(inventoryTransactions.transactionType, "transfer"),
          sql`(${inventoryTransactions.notes} = ${`Undo of transfer ${row.id}`} OR (${inventoryTransactions.referenceType} = 'transfer_reversal' AND ${inventoryTransactions.referenceId} = ${String(row.id)}))`
        ))
        .limit(1);

      const nonReversibleWorkflow =
        row.referenceType === "interwarehouse_transfer" ||
        row.referenceType === "receiving_putaway" ||
        row.referenceType === "replenishment_task" ||
        row.referenceType === "transfer_reversal" ||
        Boolean(row.notes?.startsWith("Undo of transfer ")) ||
        creditedIds.has(row.id);

      return {
        id: row.id,
        fromLocation: fromLoc[0]?.code || "Unknown",
        toLocation: toLoc[0]?.code || "Unknown",
        sku: variant[0]?.sku || "Unknown",
        productName: variant[0]?.name || "Unknown",
        quantity: row.quantity || 0,
        userId: row.userId || "system",
        createdAt: row.createdAt,
        canUndo: !nonReversibleWorkflow && reverseExists.length === 0,
      };
    }));

    return enriched;
  },

  async undoTransfer(transactionId: number, userId: string): Promise<InventoryTransaction> {
    return db.transaction(async (tx) => {
    // Serializes both replay detection and the compensating transfer; two undo
    // clicks cannot create two new physical debits.
    await tx.execute(sql`SELECT id FROM inventory.inventory_transactions WHERE id = ${transactionId} FOR UPDATE`);
    const original = await tx
      .select()
      .from(inventoryTransactions)
      .where(eq(inventoryTransactions.id, transactionId))
      .limit(1);

    if (!original.length) {
      throw new Error("Transaction not found");
    }

    const txn = original[0];
    if (txn.transactionType !== "transfer") {
      throw new Error("Can only undo transfer transactions");
    }
    if (txn.referenceType === "interwarehouse_transfer") {
      throw new Error("Inter-warehouse transfer legs cannot be undone directly; reconcile or cancel the transfer order");
    }
    if (txn.referenceType === "replenishment_task") {
      throw new Error("Replenishment task transfers cannot be undone directly");
    }
    if (txn.referenceType === "receiving_putaway") {
      throw new Error("Directed putaway transfers cannot be undone directly");
    }
    if (txn.referenceType === "transfer_reversal" || txn.notes?.startsWith("Undo of transfer ")) {
      throw new Error("A reverse transfer cannot itself be undone; create a new transfer instead");
    }

    const creditReg = await tx.execute(sql`SELECT to_regclass('inventory.replen_transfer_credits') AS reg`);
    if (creditReg.rows?.[0]?.reg) {
      const credited = await tx.execute(sql`
        SELECT 1 FROM inventory.replen_transfer_credits
        WHERE transfer_id = ${transactionId}
        LIMIT 1
      `);
      if ((credited.rows ?? []).length > 0) {
        throw new Error("Transfers already credited to a replenishment task cannot be undone");
      }
    }

    const alreadyUndone = await tx
      .select({ id: inventoryTransactions.id })
      .from(inventoryTransactions)
      .where(and(
        eq(inventoryTransactions.transactionType, "transfer"),
        sql`(${inventoryTransactions.notes} = ${`Undo of transfer ${transactionId}`} OR (${inventoryTransactions.referenceType} = 'transfer_reversal' AND ${inventoryTransactions.referenceId} = ${String(transactionId)}))`
      ))
      .limit(1);

    if (alreadyUndone.length) {
      throw new Error("This transfer has already been undone");
    }

    return await this.executeTransfer({
      commandKey: `undo_transfer:${transactionId}`,
      fromLocationId: txn.toLocationId!,
      toLocationId: txn.fromLocationId!,
      productVariantId: txn.productVariantId!,
      quantity: txn.variantQtyDelta || 0,
      userId,
      referenceType: "transfer_reversal",
      referenceId: String(transactionId),
      notes: `Undo of transfer ${transactionId}`
    }, tx);
    });
  },

  async getAllAdjustmentReasons(): Promise<AdjustmentReason[]> {
    return await db.select().from(adjustmentReasons).orderBy(asc(adjustmentReasons.sortOrder));
  },

  async getActiveAdjustmentReasons(): Promise<AdjustmentReason[]> {
    return await db
      .select()
      .from(adjustmentReasons)
      .where(eq(adjustmentReasons.isActive, 1))
      .orderBy(asc(adjustmentReasons.sortOrder));
  },

  async getAdjustmentReasonByCode(code: string): Promise<AdjustmentReason | undefined> {
    const result = await db
      .select()
      .from(adjustmentReasons)
      .where(eq(adjustmentReasons.code, code.toUpperCase()));
    return result[0];
  },

  async getAdjustmentReasonById(id: number): Promise<AdjustmentReason | undefined> {
    const result = await db.select().from(adjustmentReasons).where(eq(adjustmentReasons.id, id));
    return result[0];
  },

  async createAdjustmentReason(reason: InsertAdjustmentReason): Promise<AdjustmentReason> {
    const result = await db.insert(adjustmentReasons).values({
      ...reason,
      code: reason.code.toUpperCase(),
    }).returning();
    return result[0];
  },

  async updateAdjustmentReason(id: number, updates: Partial<InsertAdjustmentReason>): Promise<AdjustmentReason | null> {
    const result = await db
      .update(adjustmentReasons)
      .set(updates)
      .where(eq(adjustmentReasons.id, id))
      .returning();
    return result[0] || null;
  },

  async getChannelFeedsByProductVariantId(productVariantId: number): Promise<ChannelFeed[]> {
    return await db
      .select()
      .from(channelFeeds)
      .where(eq(channelFeeds.productVariantId, productVariantId));
  },

  async getChannelFeedByVariantAndChannel(productVariantId: number, channelType: string): Promise<ChannelFeed | undefined> {
    const result = await db
      .select()
      .from(channelFeeds)
      .where(and(
        eq(channelFeeds.productVariantId, productVariantId),
        eq(channelFeeds.channelType, channelType)
      ));
    return result[0];
  },

  async upsertChannelFeed(feed: InsertChannelFeed): Promise<ChannelFeed> {
    const existing = await (this as any).getChannelFeedByVariantAndChannel(feed.productVariantId, feed.channelType || "shopify");

    if (existing) {
      return updateChannelFeedByIdInChannels(db, existing.id, feed);
    }
    return insertChannelFeedInChannels(db, feed);
  },

  async updateChannelFeedSyncStatus(id: number, qty: number): Promise<ChannelFeed | null> {
    return updateChannelFeedSyncStatusByIdInChannels(db, id, qty);
  },

  async getChannelFeedsByChannel(channelType: string): Promise<(ChannelFeed & { variant: ProductVariant })[]> {
    const result = await db
      .select({
        id: channelFeeds.id,
        productVariantId: channelFeeds.productVariantId,
        channelType: channelFeeds.channelType,
        channelVariantId: channelFeeds.channelVariantId,
        channelProductId: channelFeeds.channelProductId,
        channelSku: channelFeeds.channelSku,
        isActive: channelFeeds.isActive,
        lastSyncedAt: channelFeeds.lastSyncedAt,
        lastSyncedQty: channelFeeds.lastSyncedQty,
        createdAt: channelFeeds.createdAt,
        updatedAt: channelFeeds.updatedAt,
        variant: productVariants
      })
      .from(channelFeeds)
      .innerJoin(productVariants, eq(channelFeeds.productVariantId, productVariants.id))
      .where(eq(channelFeeds.channelType, channelType));
    return result as (ChannelFeed & { variant: ProductVariant })[];
  },

  async hasInventoryAtLocation(warehouseLocationId: number): Promise<boolean> {
    const result = await db.select({ id: inventoryLevels.id })
      .from(inventoryLevels)
      .where(eq(inventoryLevels.warehouseLocationId, warehouseLocationId))
      .limit(1);
    return result.length > 0;
  },

  async getInventoryLevelById(id: number): Promise<InventoryLevel | undefined> {
    const result = await db.select().from(inventoryLevels).where(eq(inventoryLevels.id, id)).limit(1);
    return result[0];
  },

  async deleteInventoryLevel(id: number): Promise<void> {
    await db.delete(inventoryLevels).where(eq(inventoryLevels.id, id));
  },

  async hasProductLocationAssignment(productVariantId: number, warehouseLocationId: number): Promise<boolean> {
    const result = await db.select({ id: productLocations.id })
      .from(productLocations)
      .where(and(
        eq(productLocations.productVariantId, productVariantId),
        eq(productLocations.warehouseLocationId, warehouseLocationId),
      ))
      .limit(1);
    return result.length > 0;
  },

  async getAssignedLocationIdsForVariant(productVariantId: number): Promise<number[]> {
    const result = await db.select({ warehouseLocationId: productLocations.warehouseLocationId })
      .from(productLocations)
      .where(eq(productLocations.productVariantId, productVariantId));
    return result.map(a => a.warehouseLocationId).filter((id): id is number => id !== null);
  },

  async searchSkusByLocation(locationId: number, limit: number, searchPattern?: string): Promise<Record<string, unknown>[]> {
    const patternFilter = searchPattern
      ? sql`AND (
          LOWER(pv.sku) LIKE ${searchPattern} OR
          LOWER(COALESCE(pv.name, '')) LIKE ${searchPattern} OR
          LOWER(COALESCE(to_jsonb(pv)->>'barcode', '')) LIKE ${searchPattern}
        )`
      : sql``;
    const result = await db.execute(sql`
      SELECT
        pv.sku as sku,
        pv.name as name,
        pv.id as "variantId",
        to_jsonb(pv)->>'barcode' as barcode,
        (to_jsonb(pv)->>'product_id')::int as "productId",
        COALESCE((to_jsonb(pv)->>'units_per_variant')::int, 1) as "unitsPerVariant",
        GREATEST(il.variant_qty - COALESCE(il.reserved_qty,0),0) as available,
        il.variant_qty as "onHand",
        COALESCE(il.reserved_qty,0) as reserved,
        wl.id as "locationId",
        wl.code as location
      FROM inventory.inventory_levels il
      JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
      JOIN warehouse.warehouse_locations wl ON wl.id = il.warehouse_location_id
      WHERE il.warehouse_location_id = ${locationId}
        AND il.variant_qty > 0
        AND pv.requires_shipping = true
        AND COALESCE(pv.track_inventory, true) = true
        ${patternFilter}
      ORDER BY pv.sku
      LIMIT ${limit}
    `);
    return result.rows as Record<string, unknown>[];
  },

  async searchSkusByPattern(searchPattern: string, limit: number): Promise<Record<string, unknown>[]> {
    const result = await db.execute(sql`
      SELECT
        pv.sku as sku,
        pv.name as name,
        'product_variant' as source,
        pv.product_id as "productId",
        pv.id as "productVariantId",
        pv.units_per_variant as "unitsPerVariant",
        to_jsonb(pv)->>'barcode' as barcode
      FROM catalog.product_variants pv
      WHERE pv.is_active = true
        AND pv.requires_shipping = true
        AND COALESCE(pv.track_inventory, true) = true
        AND pv.sku IS NOT NULL
        AND (
          LOWER(pv.sku) LIKE ${searchPattern} OR
          LOWER(COALESCE(pv.name, '')) LIKE ${searchPattern} OR
          LOWER(COALESCE(to_jsonb(pv)->>'barcode', '')) LIKE ${searchPattern}
        )
      ORDER BY pv.sku
      LIMIT ${limit}
    `);
    return result.rows as Record<string, unknown>[];
  },

  async searchSkuLocations(searchPattern: string): Promise<Record<string, unknown>[]> {
    const result = await db.execute(sql`
      SELECT
        pv.sku,
        pv.name,
        pv.id as "variantId",
        to_jsonb(pv)->>'barcode' as barcode,
        wl.code as location,
        wl.zone,
        wl.location_type as "locationType",
        GREATEST(il.variant_qty - COALESCE(il.reserved_qty,0),0) as available,
        il.variant_qty as "onHand",
        COALESCE(il.reserved_qty,0) as reserved,
        il.warehouse_location_id as "locationId",
        w.code as "warehouseCode"
      FROM inventory.inventory_levels il
      JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
      JOIN warehouse.warehouse_locations wl ON wl.id = il.warehouse_location_id
      LEFT JOIN warehouse.warehouses w ON w.id = wl.warehouse_id
      WHERE il.variant_qty > 0
        AND pv.requires_shipping = true
        AND COALESCE(pv.track_inventory, true) = true
        AND (
          LOWER(pv.sku) LIKE ${searchPattern} OR
          LOWER(COALESCE(pv.name, '')) LIKE ${searchPattern} OR
          LOWER(COALESCE(to_jsonb(pv)->>'barcode', '')) LIKE ${searchPattern}
        )
      ORDER BY pv.sku, wl.code
    `);
    return result.rows as Record<string, unknown>[];
  },

  async getSourceInventoryForConversion(variantId: number, locationId?: number): Promise<Record<string, unknown>[]> {
    if (locationId) {
      const result = await db.execute(sql`
        SELECT il.*, wl.code as location_code
        FROM inventory.inventory_levels il
        JOIN warehouse.warehouse_locations wl ON wl.id = il.warehouse_location_id
        WHERE il.product_variant_id = ${variantId}
          AND il.warehouse_location_id = ${locationId}
          AND il.variant_qty > 0
      `);
      return result.rows as Record<string, unknown>[];
    }
    const result = await db.execute(sql`
      SELECT il.*, wl.code as location_code
      FROM inventory.inventory_levels il
      JOIN warehouse.warehouse_locations wl ON wl.id = il.warehouse_location_id
      WHERE il.product_variant_id = ${variantId}
        AND il.variant_qty > 0
    `);
    return result.rows as Record<string, unknown>[];
  },

  async getInventoryLevelsSummary(warehouseId?: number | null): Promise<Record<string, unknown>[]> {
    const result = warehouseId ? await db.execute(sql`
      SELECT
        pv.id as variant_id,
        pv.sku as variant_sku,
        pv.name as variant_name,
        pv.units_per_variant,
        pv.parent_variant_id,
        pv.hierarchy_level,
        pv.is_base_unit,
        p.id as product_id,
        p.sku as base_sku,
        p.name as product_name,
        p.inventory_strategy,
        pv.barcode,
        COALESCE(SUM(il.variant_qty), 0) as total_variant_qty,
        COALESCE(SUM(il.reserved_qty), 0) as total_reserved_qty,
        COALESCE(SUM(il.picked_qty), 0) as total_picked_qty,
        COUNT(DISTINCT il.warehouse_location_id) as location_count,
        COALESCE(SUM(CASE WHEN wl.is_pickable = 1 THEN il.variant_qty ELSE 0 END), 0) as pickable_variant_qty,
        COUNT(DISTINCT pl.id) as bin_count,
        MAX(CASE WHEN rr.id IS NOT NULL AND rr.is_active = 1 THEN 1
                  WHEN rtd.id IS NOT NULL AND rtd.is_active = 1 THEN 1
                  ELSE 0 END) as has_replen_rule
      FROM catalog.product_variants pv
      LEFT JOIN catalog.products p ON pv.product_id = p.id
      LEFT JOIN inventory.inventory_levels il
        ON il.product_variant_id = pv.id
       AND EXISTS (
         SELECT 1
         FROM warehouse.warehouse_locations warehouse_scope
         WHERE warehouse_scope.id = il.warehouse_location_id
           AND warehouse_scope.warehouse_id = ${warehouseId}
       )
      LEFT JOIN warehouse.warehouse_locations wl ON il.warehouse_location_id = wl.id
      LEFT JOIN warehouse.product_locations pl ON pl.product_variant_id = pv.id AND pl.warehouse_location_id = wl.id
      LEFT JOIN inventory.replen_rules rr ON rr.product_id = pv.product_id
      LEFT JOIN inventory.replen_tier_defaults rtd ON rtd.hierarchy_level = pv.hierarchy_level AND rtd.is_active = 1
      WHERE pv.is_active = true
        AND pv.requires_shipping = true
        AND COALESCE(pv.track_inventory, true) = true
      GROUP BY pv.id, pv.sku, pv.name, pv.units_per_variant, pv.parent_variant_id, pv.hierarchy_level, pv.is_base_unit, p.id, p.sku, p.name, p.inventory_strategy, pv.barcode
      -- Keep zero-physical SKUs visible for authoritative ATP projection, just
      -- like the all-warehouses query. A retired catalog flag cannot decide
      -- whether an exact SKU has conversion/build supply in this warehouse.
      ORDER BY pv.sku
    `) : await db.execute(sql`
      SELECT
        pv.id as variant_id,
        pv.sku as variant_sku,
        pv.name as variant_name,
        pv.units_per_variant,
        pv.parent_variant_id,
        pv.hierarchy_level,
        pv.is_base_unit,
        p.id as product_id,
        p.sku as base_sku,
        p.name as product_name,
        p.inventory_strategy,
        pv.barcode,
        COALESCE(SUM(il.variant_qty), 0) as total_variant_qty,
        COALESCE(SUM(il.reserved_qty), 0) as total_reserved_qty,
        COALESCE(SUM(il.picked_qty), 0) as total_picked_qty,
        COUNT(DISTINCT il.warehouse_location_id) as location_count,
        COALESCE(SUM(CASE WHEN wl.is_pickable = 1 THEN il.variant_qty ELSE 0 END), 0) as pickable_variant_qty,
        COUNT(DISTINCT pl.id) as bin_count,
        MAX(CASE WHEN rr.id IS NOT NULL AND rr.is_active = 1 THEN 1
                  WHEN rtd.id IS NOT NULL AND rtd.is_active = 1 THEN 1
                  ELSE 0 END) as has_replen_rule
      FROM catalog.product_variants pv
      LEFT JOIN catalog.products p ON pv.product_id = p.id
      LEFT JOIN inventory.inventory_levels il ON il.product_variant_id = pv.id
      LEFT JOIN warehouse.warehouse_locations wl ON il.warehouse_location_id = wl.id
      LEFT JOIN warehouse.product_locations pl ON pl.product_variant_id = pv.id
      LEFT JOIN inventory.replen_rules rr ON rr.product_id = pv.product_id
      LEFT JOIN inventory.replen_tier_defaults rtd ON rtd.hierarchy_level = pv.hierarchy_level AND rtd.is_active = 1
      WHERE pv.is_active = true
        AND pv.requires_shipping = true
        AND COALESCE(pv.track_inventory, true) = true
      GROUP BY pv.id, pv.sku, pv.name, pv.units_per_variant, pv.parent_variant_id, pv.hierarchy_level, pv.is_base_unit, p.id, p.sku, p.name, p.inventory_strategy, pv.barcode
      ORDER BY pv.sku
    `);
    return result.rows as Record<string, unknown>[];
  },

  async getInventoryByBin(warehouseId?: number | null, search?: string): Promise<Record<string, unknown>[]> {
    const result = await db.execute(sql`
      SELECT
        wl.id as warehouse_location_id,
        wl.code as location_code,
        wl.location_type,
        wl.zone,
        wl.is_pickable,
        wl.warehouse_id,
        w.code as warehouse_code,
        il.id as inventory_level_id,
        il.product_variant_id,
        pv.sku,
        pv.name as variant_name,
        COALESCE(p.title, p.name) as product_name,
        il.variant_qty,
        il.reserved_qty,
        il.picked_qty,
        CASE WHEN pl.id IS NOT NULL THEN 1 ELSE 0 END as is_assigned,
        (SELECT pv2.sku FROM warehouse.product_locations pl2
         JOIN catalog.product_variants pv2 ON pl2.product_variant_id = pv2.id
         WHERE pl2.warehouse_location_id = wl.id LIMIT 1) as assigned_sku
      FROM inventory.inventory_levels il
      JOIN warehouse.warehouse_locations wl ON il.warehouse_location_id = wl.id
      JOIN catalog.product_variants pv ON il.product_variant_id = pv.id
      LEFT JOIN catalog.products p ON pv.product_id = p.id
      LEFT JOIN warehouse.product_locations pl ON pl.product_variant_id = pv.id AND pl.warehouse_location_id = wl.id
      LEFT JOIN warehouse.warehouses w ON wl.warehouse_id = w.id
      WHERE (il.variant_qty != 0 OR il.reserved_qty != 0)
        AND pv.requires_shipping = true
        AND COALESCE(pv.track_inventory, true) = true
        ${warehouseId ? sql`AND wl.warehouse_id = ${warehouseId}` : sql``}
        ${search ? sql`AND (wl.code LIKE ${'%' + search + '%'} OR pv.sku LIKE ${'%' + search + '%'} OR pv.name LIKE ${'%' + search + '%'})` : sql``}
      ORDER BY wl.code, pv.sku
    `);
    return result.rows as Record<string, unknown>[];
  },

  async getVariantLocationBreakdown(variantId: number, warehouseId?: number | null): Promise<Record<string, unknown>[]> {
    const result = await db.execute(sql`
      SELECT
        il.id,
        il.warehouse_location_id,
        wl.code as location_code,
        wl.zone,
        il.variant_qty,
        il.reserved_qty,
        il.picked_qty
      FROM inventory.inventory_levels il
      LEFT JOIN warehouse.warehouse_locations wl ON il.warehouse_location_id = wl.id
      WHERE il.product_variant_id = ${variantId}
        ${warehouseId ? sql`AND wl.warehouse_id = ${warehouseId}` : sql``}
      ORDER BY wl.code
    `);
    return result.rows as Record<string, unknown>[];
  },

  async getInventoryExport(): Promise<Record<string, unknown>[]> {
    const result = await db.execute(sql`
      SELECT
        pv.sku,
        pv.name as variant_name,
        p.sku as base_sku,
        p.name as item_name,
        wl.code as location_code,
        wl.zone,
        wl.location_type,
        wl.bin_type,
        wl.is_pickable,
        il.variant_qty,
        il.reserved_qty,
        il.picked_qty,
        (il.variant_qty - il.reserved_qty) as available_qty
      FROM inventory.inventory_levels il
      JOIN catalog.product_variants pv ON il.product_variant_id = pv.id
      LEFT JOIN catalog.products p ON pv.product_id = p.id
      LEFT JOIN warehouse.warehouse_locations wl ON il.warehouse_location_id = wl.id
      WHERE il.variant_qty > 0
        AND pv.requires_shipping = true
        AND COALESCE(pv.track_inventory, true) = true
      ORDER BY wl.code, pv.sku
    `);
    return result.rows as Record<string, unknown>[];
  },

  async getSyncHealthStats(): Promise<Record<string, unknown>> {
    const result = await db.execute(sql`
      SELECT
        (SELECT MAX(ordered_at) FROM oms.oms_orders) as latest_oms_order,
        (SELECT MAX(created_at) FROM wms.orders) as latest_synced_order,
        (SELECT COUNT(*) FROM oms.oms_orders oms
         WHERE NOT EXISTS(SELECT 1 FROM wms.orders WHERE order_number = oms.external_order_number)
         AND oms.created_at > NOW() - INTERVAL '24 hours'
         AND oms.cancelled_at IS NULL
         AND oms.fulfillment_status IS DISTINCT FROM 'fulfilled'
        ) as unsynced_24h
    `);
    return (result.rows[0] || {}) as Record<string, unknown>;
  },

  async getDebugOrderDates(orderNumber: string): Promise<Record<string, unknown> | null> {
    const result = await db.execute(sql`
      SELECT id, order_number, order_placed_at, shopify_created_at, created_at
      FROM wms.orders WHERE order_number LIKE ${'%' + orderNumber}
      LIMIT 1
    `);
    return (result.rows[0] as Record<string, unknown>) || null;
  },

  async getDebugSyncStatus(): Promise<{ missingCount: number; sampleOrders: Record<string, unknown>[] }> {
    const missing = await db.execute<{ count: string }>(sql`
      SELECT COUNT(*) as count FROM oms.oms_orders
      WHERE external_order_number NOT IN (SELECT order_number FROM wms.orders WHERE order_number IS NOT NULL)
    `);

    const sample = await db.execute<{
      id: string;
      order_number: string | null;
      created_at: Date | null;
    }>(sql`
      SELECT id::text as id, external_order_number as order_number, created_at FROM oms.oms_orders
      WHERE external_order_number NOT IN (SELECT order_number FROM wms.orders WHERE order_number IS NOT NULL)
      ORDER BY created_at DESC
      LIMIT 5
    `);

    const sampleWithItems = [];
    for (const order of sample.rows) {
      const items = await db.execute<{
        id: string;
        fulfillment_status: string | null;
        fulfillable_quantity: number | null;
        quantity: number;
      }>(sql`
        SELECT id::text as id, fulfillment_status, quantity as fulfillable_quantity, quantity FROM oms_order_lines WHERE order_id = ${order.id}::bigint
      `);
      sampleWithItems.push({
        ...order,
        items: items.rows.map(i => ({
          id: i.id,
          fulfillmentStatus: i.fulfillment_status,
          fulfillableQty: i.fulfillable_quantity,
          qty: i.quantity
        }))
      });
    }

    return {
      missingCount: parseInt(missing.rows[0].count),
      sampleOrders: sampleWithItems,
    };
  },
  };
}

export const inventoryMethods: IInventoryStorage = createInventoryMethods();
