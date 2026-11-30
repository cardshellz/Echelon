import { protectEbayPolicyWriteBoundary } from "../../../channels/ebay-policy-write-boundary.api";
import { readIntegerCents, readIntegerMills, MoneyInputError } from "@shared/money-read";
import { dollarsToMills } from "@shared/utils/money";
import { lotCostFollowUpQuerySchema } from "@shared/inventory/lot-cost-follow-up";
import { returnCommandRequestSchema, returnCommandResultFor } from "@shared/inventory/return-command";
import { isLevelDeleteForbiddenError, isRetiredEmptyLevel } from "../../domain/retired-inventory-level";
import type { Express } from "express";
import { awaitPageReads, limitPageRead } from "../../../../platform/http/page-read-limit";
import { offsetPageQuerySchema } from "../../../../platform/http/page-query";
import { sql } from "drizzle-orm";
import { db } from "../../../../db";
import { inventoryStorage } from "../..";
import { warehouseStorage } from "../../../warehouse";
import { catalogStorage } from "../../../catalog";
import { ordersStorage } from "../../../orders";
import { channelsStorage } from "../../../channels";
const storage = { ...inventoryStorage, ...warehouseStorage, ...catalogStorage, ...ordersStorage, ...channelsStorage };
import { requirePermission, requireAuth, upload } from "../../../../routes/middleware";
import { insertWarehouseLocationSchema, insertProductSchema, insertProductVariantSchema } from "@shared/schema";
import Papa from "papaparse";
import { projectInventoryLevels } from "../../application/inventory-levels.query";
import { projectWarehouseInventorySummary } from "../../application/warehouse-inventory-summary.query";
import { isInventoryManagedVariant } from "@shared/catalog/variant-inventory-eligibility";
import { requireLegacyQuantityImport, sendInventoryQuantityError, validateInventoryCommandKey } from "../quantity-command.middleware";
import { readInventoryQuantityCapabilities } from "../../infrastructure/quantity-authority.query";
import { OrderCOGSCurrencyError } from "../../domain/order-cogs-read";
import {
  createInventoryLegacyAdminControlService,
  INVENTORY_LEGACY_ADMIN_CONTROLS,
  sendInventoryLegacyAdminControlError,
} from "../../../inventory-planning/legacy-admin-control.api";
import { projectCanonicalVariantsInsideRuntimeTransaction } from "../../../inventory-planning/inventory-availability-runtime-atp.service.api";
import type { InventoryAvailabilityRuntimeAtpContext } from "../../../inventory-planning/inventory-availability-runtime-atp.service.api";
import { createChannelSyncService } from "../../../channels/sync.service.api";
import { AppError } from "@shared/errors";
import { ZodError } from "zod";
import { FinancialCommandError } from "../../../../platform/commands/transactional-command.service";
import { ReturnRestockError, CostEvidenceError, LotCostError } from "../../return-inventory.api";
import { InventoryQuantityError } from "../../domain/quantity-ledger";
import { inventoryQuantityErrorStatus } from "../../application/inventory-quantity-error-status";
import { logger } from "../../../../platform/observability/logger";

type InventoryRouteTransaction = Pick<typeof db, "select" | "insert" | "update" | "delete" | "execute">;

export function registerInventoryRoutes(app: Express) {
  const inventoryLegacyAdminControl = createInventoryLegacyAdminControlService();
  app.get("/api/inventory/quantity-capabilities", requireAuth, async (_req, res, next) => {
    try { res.json(await readInventoryQuantityCapabilities()); }
    catch (error) { next(error); }
  });

  // ============================================
  // INVENTORY ADJUSTMENTS
  // ============================================

  app.post("/api/inventory/adjust", requirePermission("inventory", "adjust"), validateInventoryCommandKey, async (req, res) => {
    try {
      const { inventoryCore } = req.app.locals.services;
      const {
        inventoryItemId,
        productVariantId: pvId,
        warehouseLocationId,
        baseUnitsDelta,
        qtyDelta: bodyQtyDelta,
        reason,
        reasonId,
        notes,
        unitCostCents,
      } = req.body;
      const userId = req.session.user?.id;
      const adjustVariantId = Number(pvId || inventoryItemId);
      const locId = Number(warehouseLocationId);
      const rawDelta = bodyQtyDelta ?? baseUnitsDelta;
      const qtyDelta = typeof rawDelta === "number" ? rawDelta : Number(rawDelta);
      const trimmedReason = typeof reason === "string" ? reason.trim() : "";

      if (
        !Number.isSafeInteger(adjustVariantId) || adjustVariantId <= 0 ||
        !Number.isSafeInteger(locId) || locId <= 0 ||
        !Number.isSafeInteger(qtyDelta) || qtyDelta === 0 ||
        !trimmedReason
      ) {
        return res.status(400).json({ error: "Missing or invalid required fields: productVariantId, warehouseLocationId, non-zero qtyDelta, reason" });
      }
      if (unitCostCents !== undefined && (!Number.isSafeInteger(unitCostCents) || unitCostCents < 0)) {
        return res.status(400).json({ error: "unitCostCents must be a non-negative integer when provided" });
      }
      if (reasonId !== undefined && (!Number.isSafeInteger(Number(reasonId)) || Number(reasonId) <= 0)) {
        return res.status(400).json({ error: "reasonId must be a positive integer when provided" });
      }

      const variant = await storage.getProductVariantById(adjustVariantId);
      if (!variant) {
        return res.status(404).json({ error: "Variant not found" });
      }
      if (!variant.isActive) {
        return res.status(400).json({ error: "Cannot adjust stock for an inactive variant" });
      }
      const location = await storage.getWarehouseLocationById(locId);
      if (!location) {
        return res.status(404).json({ error: "Warehouse location not found" });
      }
      if (location.isActive !== 1 || location.locationType === "in_transit" || location.locationType === "3pl_virtual") {
        return res.status(400).json({ error: "Adjustments require an active physical warehouse location" });
      }

      const combinedNotes = typeof notes === "string" && notes.trim().length > 0
        ? `${trimmedReason}: ${notes.trim()}`
        : trimmedReason;

      await inventoryCore.adjustInventory({
        commandKey: req.body.commandKey,
        productVariantId: adjustVariantId,
        warehouseLocationId: locId,
        qtyDelta,
        reason: combinedNotes,
        reasonId: reasonId !== undefined ? Number(reasonId) : undefined,
        unitCostCents,
        userId,
      });

      const { replenishment: adjReplen } = req.app.locals.services;
      if (adjReplen) {
        adjReplen.checkReplenForLocation(locId).catch((err: any) =>
          logger.warn("inventory.routes", { message: `[Replen] Post-adjust check failed for loc ${locId}:`, error: err })
        );
      }

      res.json({ success: true });
    } catch (error) {
      logger.error("inventory.routes", { message: "Error adjusting inventory:", error: error });
      if (sendInventoryQuantityError(res, error)) return;
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({ code: error.code, error: error.message, context: error.context });
      }
      res.status(500).json({ error: "Failed to adjust inventory" });
    }
  });

  // Search SKUs for typeahead (used in cycle counts, receiving, etc.)
  // product_variants is source of truth for sellable SKUs
  app.get("/api/inventory/skus/search", requireAuth, async (req, res) => {
    try {
      const query = String(req.query.q || "").trim().toLowerCase();
      const locationId = req.query.locationId ? parseInt(String(req.query.locationId)) : null;
      const defaultLimit = locationId ? 500 : 20;
      const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit)) || defaultLimit));

      if (locationId) {
        const searchPattern = query ? `%${query}%` : undefined;
        const rows = await storage.searchSkusByLocation(locationId, limit, searchPattern);
        if (rows.length === 0) return res.json(rows);

        const [sourceLoc, allLocations, allVariants] = await Promise.all([
          storage.getWarehouseLocationById(locationId).catch(() => undefined),
          storage.getAllWarehouseLocations().catch(() => []),
          storage.getAllProductVariants().catch(() => []),
        ]);
        const locById = new Map(allLocations.map((l) => [l.id, l]));
        const variantsByProductId = new Map<number, typeof allVariants>();
        for (const v of allVariants) {
          if (!v.productId || !v.isActive) continue;
          const list = variantsByProductId.get(v.productId) ?? [];
          list.push(v);
          variantsByProductId.set(v.productId, list);
        }

        const enriched = await Promise.all(
          rows.map(async (row) => {
            const variantId = Number(row.variantId);
            const productId = row.productId != null ? Number(row.productId) : null;
            const unitsPerVariant = Number(row.unitsPerVariant ?? 1);
            let primaryPickLocationId: number | null = null;
            let primaryPickLocationCode: string | null = null;
            try {
              const assignedIds = await storage.getAssignedLocationIdsForVariant(variantId);
              const candidateLocs = assignedIds
                .map((id) => locById.get(id))
                .filter((loc): loc is NonNullable<typeof loc> => Boolean(loc && loc.isActive === 1 && loc.locationType === "pick"));
              const scopedLoc =
                (sourceLoc?.warehouseId != null
                  ? candidateLocs.find((l) => l.warehouseId === sourceLoc.warehouseId)
                  : undefined) ?? candidateLocs[0];
              if (scopedLoc) {
                primaryPickLocationId = scopedLoc.id;
                primaryPickLocationCode = scopedLoc.code;
              }
            } catch {
              // ignore slotting enrichment errors
            }

            let breakTargetVariantId: number | null = null;
            let breakTargetSku: string | null = null;
            let breakOutputQty: number | null = null;
            if (productId && unitsPerVariant > 1) {
              const siblings = (variantsByProductId.get(productId) ?? [])
                .filter((v) => v.id !== variantId && v.unitsPerVariant > 0 && v.unitsPerVariant < unitsPerVariant && unitsPerVariant % v.unitsPerVariant === 0)
                .sort((a, b) => a.unitsPerVariant - b.unitsPerVariant);
              const baseOrChild = siblings[0];
              if (baseOrChild) {
                breakTargetVariantId = baseOrChild.id;
                breakTargetSku = baseOrChild.sku ?? null;
                breakOutputQty = Math.floor(unitsPerVariant / baseOrChild.unitsPerVariant);
              }
            }

            return {
              ...row,
              primaryPickLocationId,
              primaryPickLocationCode,
              breakTargetVariantId,
              breakTargetSku,
              breakOutputQty,
            };
          }),
        );
        return res.json(enriched);
      }

      if (!query) {
        return res.json([]);
      }

      const searchPattern = `%${query}%`;
      const result = await storage.searchSkusByPattern(searchPattern, limit);
      res.json(result);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error searching SKUs:", error: error });
      res.status(500).json({ error: "Failed to search SKUs" });
    }
  });

  app.get("/api/inventory/sku-locations", requireAuth, async (req, res) => {
    try {
      const query = String(req.query.q || "").trim().toLowerCase();
      if (!query || query.length < 2) {
        return res.json([]);
      }

      const searchPattern = `%${query}%`;
      const result = await storage.searchSkuLocations(searchPattern);
      res.json(result);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching SKU locations:", error: error });
      res.status(500).json({ error: "Failed to fetch SKU locations" });
    }
  });

  // ============================================
  // BIN-TO-BIN TRANSFERS
  // ============================================

  app.post("/api/inventory/transfer", requirePermission("inventory", "adjust"), validateInventoryCommandKey, async (req, res) => {
    try {
      const result = await req.app.locals.services.inventoryTransfers.transfer(req.body, req.session.user?.id || "system");
      res.json(result);
    } catch (error: any) {
      // Reserved stock stands in the way: return a structured 409 so the client
      // can offer to move the reservation with the stock (Option A confirm flow),
      // rather than a generic 400. Same for an in-progress pick at the source.
      if (error?.code === "TRANSFER_BLOCKED_BY_RESERVATION" || error?.code === "TRANSFER_BLOCKED_BY_ACTIVE_PICK") {
        return res.status(409).json({
          code: error.code,
          error: error.message,
          context: error.context ?? null,
        });
      }
      logger.error("inventory.routes", { message: "Transfer error:", error: error });
      if (sendInventoryQuantityError(res, error)) return;
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({ code: error.code, error: error.message, context: error.context });
      }
      if (error instanceof FinancialCommandError) {
        for (const [header, value] of Object.entries(error.responseHeaders ?? {})) res.setHeader(header, value);
        return res.status(error.statusCode).json({ code: error.code, error: error.message, context: error.details });
      }
      if (error instanceof ZodError) {
        return res.status(400).json({ code: "TRANSFER_INPUT_INVALID", error: "Invalid transfer request", issues: error.issues });
      }
      res.status(500).json({ code: "INVENTORY_TRANSFER_FAILED", error: "Failed to transfer inventory" });
    }
  });

  // Cross-building inventory has a durable two-leg lifecycle. Dispatch removes
  // source ATP into isolated transit custody; receive is a separate atomic post.
  const sendInterwarehouseError = (res: any, error: any, commandKey?: unknown) => {
    logger.error("inventory.routes", { message: "Inter-warehouse transfer error:", error: error });
    const receipt = typeof commandKey === "string" && commandKey.trim().length >= 8 && commandKey.trim().length <= 120
      ? { interwarehouseCommandReceipt: { contractVersion: "interwarehouse_transfer_v1", commandKey: commandKey.trim(), outcome: "rejected" } }
      : {};
    if (error instanceof AppError) {
      res.status(error.statusCode).json({ code: error.code, error: error.message, context: { ...error.context, ...receipt } });
      return;
    }
    if (error instanceof InventoryQuantityError) {
      res.status(inventoryQuantityErrorStatus(error))
        .json({ code: error.code, error: error.message, context: { ...error.context, ...receipt } });
      return;
    }
    if (error instanceof ZodError) {
      res.status(400).json({ code: "INTERWAREHOUSE_INPUT_INVALID", error: "Invalid warehouse transfer request", issues: error.issues, context: receipt });
      return;
    }
    res.status(500).json({ code: "INTERWAREHOUSE_TRANSFER_FAILED", error: "The warehouse transfer could not be completed" });
  };

  app.get("/api/inventory/interwarehouse-transfers", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const limit = req.query.limit == null ? 50 : Number(req.query.limit);
      res.json(await req.app.locals.services.interwarehouseTransfers.list(limit));
    } catch (error) {
      sendInterwarehouseError(res, error);
    }
  });

  app.get("/api/inventory/interwarehouse-transfers/:id", requirePermission("inventory", "view"), async (req, res) => {
    try {
      res.json(await req.app.locals.services.interwarehouseTransfers.getById(Number(req.params.id)));
    } catch (error) {
      sendInterwarehouseError(res, error);
    }
  });

  app.post("/api/inventory/interwarehouse-transfers", requirePermission("inventory", "adjust"), validateInventoryCommandKey, async (req, res) => {
    try {
      const result = await req.app.locals.services.interwarehouseTransfers.createAndDispatch(
        req.body,
        req.session.user?.id || "system",
      );
      res.status(201).json(result);
    } catch (error) {
      sendInterwarehouseError(res, error, req.body?.commandKey);
    }
  });

  app.post("/api/inventory/interwarehouse-transfers/:id/receive", requirePermission("inventory", "adjust"), validateInventoryCommandKey, async (req, res) => {
    try {
      res.json(await req.app.locals.services.interwarehouseTransfers.receive(
        Number(req.params.id), req.body, req.session.user?.id || "system",
      ));
    } catch (error) {
      sendInterwarehouseError(res, error, req.body?.commandKey);
    }
  });

  app.post("/api/inventory/interwarehouse-transfers/:id/reconcile", requirePermission("inventory", "adjust"), validateInventoryCommandKey, async (req, res) => {
    try {
      res.json(await req.app.locals.services.interwarehouseTransfers.reconcileMissing(
        Number(req.params.id), req.body, req.session.user?.id || "system",
      ));
    } catch (error) {
      sendInterwarehouseError(res, error, req.body?.commandKey);
    }
  });

  app.post("/api/inventory/interwarehouse-transfers/:id/cancel", requirePermission("inventory", "adjust"), validateInventoryCommandKey, async (req, res) => {
    try {
      res.json(await req.app.locals.services.interwarehouseTransfers.cancel(
        Number(req.params.id), req.body, req.session.user?.id || "system",
      ));
    } catch (error) {
      sendInterwarehouseError(res, error, req.body?.commandKey);
    }
  });

  // SKU Conversion — move inventory from one variant to another across all locations
  // Delegates to InventoryUseCases.convertSku which handles tx + ledger atomically.
  app.post("/api/inventory/convert-sku", requirePermission("inventory", "adjust"), validateInventoryCommandKey, async (req, res) => {
    try {
      const { inventoryCore } = req.app.locals.services;
      const { fromVariantId, toVariantId, locationId, quantity, notes } = req.body;

      if (!fromVariantId || !toVariantId) {
        return res.status(400).json({ error: "fromVariantId and toVariantId are required" });
      }
      const fromVarId = parseInt(String(fromVariantId));
      const toVarId = parseInt(String(toVariantId));
      if (isNaN(fromVarId) || isNaN(toVarId)) {
        return res.status(400).json({ error: "Variant IDs must be valid integers" });
      }

      const fromVariant = await storage.getProductVariantById(fromVarId);
      const toVariant = await storage.getProductVariantById(toVarId);
      if (!fromVariant) return res.status(404).json({ error: "Source variant not found" });
      if (!toVariant) return res.status(404).json({ error: "Destination variant not found" });

      const userId = req.session.user?.id || "system";
      const locId = locationId ? parseInt(String(locationId)) : undefined;
      const convertQty = quantity ? parseInt(String(quantity)) : undefined;
      if (convertQty !== undefined && (isNaN(convertQty) || convertQty <= 0)) {
        return res.status(400).json({ error: "Quantity must be a positive integer" });
      }

      const result = await inventoryCore.convertSku({
        commandKey: req.body.commandKey,
        fromVariantId: fromVarId,
        toVariantId: toVarId,
        locationId: locId,
        quantity: convertQty,
        notes: notes ? `SKU conversion: ${fromVariant.sku} → ${toVariant.sku}. ${notes}` : undefined,
        userId,
      });

      // Fire channel sync for both variants (fire-and-forget)
      const { channelSync } = req.app.locals.services;
      if (channelSync) {
        channelSync.queueSyncAfterInventoryChange(fromVarId).catch(() => {});
        channelSync.queueSyncAfterInventoryChange(toVarId).catch(() => {});
      }

      res.json({
        success: true,
        fromSku: fromVariant.sku,
        toSku: toVariant.sku,
        totalConverted: result.totalConverted,
        conversions: result.conversions,
        batchId: result.batchId,
      });
    } catch (error) {
      logger.error("inventory.routes", { message: "SKU conversion error:", error: error });
      if (sendInventoryQuantityError(res, error)) return;
      res.status(400).json({ error: String(error) });
    }
  });

  app.get("/api/inventory/transfers", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 50;
      const transfers = await storage.getTransferHistory(limit);
      res.json(transfers);
    } catch (error) {
      logger.error("inventory.routes", { message: "Get transfers error:", error: error });
      res.status(500).json({ error: "Failed to get transfer history" });
    }
  });

  app.post("/api/inventory/transfer/:id/undo", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { inventoryCore, replenishment: undoReplen } = req.app.locals.services;
      const transactionId = parseInt(req.params.id, 10);
      if (!Number.isSafeInteger(transactionId) || transactionId <= 0) {
        return res.status(400).json({ error: "Invalid transfer transaction ID" });
      }
      const userId = req.session.user?.id || "system";

      const transaction = await inventoryCore.undoTransfer(transactionId, userId);
      if (undoReplen && transaction.fromLocationId) {
        undoReplen.checkReplenForLocation(transaction.fromLocationId).catch((err: any) =>
          logger.warn("inventory.routes", { message: `[Replen] Post-reverse-transfer check failed for loc ${transaction.fromLocationId}:`, error: err })
        );
      }
      res.json({ success: true, transaction });
    } catch (error) {
      logger.error("inventory.routes", { message: "Undo transfer error:", error: error });
      if (sendInventoryQuantityError(res, error)) return;
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({ code: error.code, error: error.message, context: error.context });
      }
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Inventory Transactions History
  app.get("/api/inventory/transactions", requirePermission("inventory", "audit"), limitPageRead(async (req, res) => {
    try {
      const { batchId, transactionType, startDate, endDate, locationCode } = req.query;
      const pageQuery = offsetPageQuerySchema.safeParse(req.query);
      if (!pageQuery.success) return res.status(400).json({ code: "INVALID_PAGE_QUERY", error: "limit must be 1-200 and offset a nonnegative integer" });

      // Resolve locationCode → locationId
      let locationId: number | undefined;
      if (locationCode) {
        const allLocations = await storage.getAllWarehouseLocations();
        const loc = allLocations.find(l => l.code.toLowerCase() === (locationCode as string).toLowerCase());
        if (loc) locationId = loc.id;
      }

      const transactions = await storage.getInventoryTransactions({
        batchId: batchId as string,
        transactionType: transactionType as string,
        startDate: startDate ? new Date(startDate as string) : undefined,
        endDate: endDate ? new Date(endDate as string) : undefined,
        locationId,
        ...pageQuery.data,
      });

      // Enrich with location, variant, and order details
      const locIds = new Set<number>();
      const varIds = new Set<number>();
      const orderIds = new Set<number>();
      for (const tx of transactions) {
        if (tx.fromLocationId) locIds.add(tx.fromLocationId);
        if (tx.toLocationId) locIds.add(tx.toLocationId);
        if (tx.productVariantId) varIds.add(tx.productVariantId);
        if (tx.orderId) orderIds.add(tx.orderId);
      }
      const [allLocs, allVariants, orderList] = await awaitPageReads([
        locIds.size > 0 ? storage.getWarehouseLocationsByIds([...locIds]) : [],
        varIds.size > 0 ? storage.getProductVariantsByIds([...varIds]) : [],
        orderIds.size > 0 ? awaitPageReads([...orderIds].map(id => storage.getOrderById(id))) : [],
      ]);
      const locMap = new Map(allLocs.filter(l => locIds.has(l.id)).map(l => [l.id, l]));
      const varMap = new Map(allVariants.filter(v => varIds.has(v.id)).map(v => [v.id, v]));
      const orderMap = new Map(orderList.filter(Boolean).map(o => [o!.id, o!]));

      res.json(transactions.map(tx => ({
        ...tx,
        fromLocation: tx.fromLocationId ? locMap.get(tx.fromLocationId) ?? null : null,
        toLocation: tx.toLocationId ? locMap.get(tx.toLocationId) ?? null : null,
        product: tx.productVariantId ? varMap.get(tx.productVariantId) ?? null : null,
        order: tx.orderId ? orderMap.get(tx.orderId) ? { id: orderMap.get(tx.orderId)!.id, orderNumber: orderMap.get(tx.orderId)!.orderNumber } : null : null,
      })));
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching transactions:", error: error });
      res.status(500).json({ error: "Failed to fetch transactions" });
    }
  }));

  // CSV Inventory Upload - bulk update inventory levels
  app.post("/api/inventory/upload-csv", requirePermission("inventory", "upload"), requireLegacyQuantityImport, upload.single("file"), async (req, res) => {
    try {
      if (!req.session.user) {
        return res.status(403).json({ error: "Admin or lead access required" });
      }

      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      const csvContent = req.file.buffer.toString("utf-8");
      const parsed = Papa.parse<{ location_code: string; sku: string; quantity: string }>(csvContent, {
        header: true,
        skipEmptyLines: true,
        transformHeader: (header) => header.trim().toLowerCase().replace(/\s+/g, "_"),
      });

      if (parsed.errors.length > 0) {
        return res.status(400).json({
          error: "CSV parsing errors",
          details: parsed.errors.slice(0, 5)
        });
      }

      const results: { row: number; sku: string; location: string; status: string; message: string }[] = [];
      const userId = req.session.user.id;
      let successCount = 0;
      let errorCount = 0;

      // Generate a unique batch ID for this upload
      const batchId = `CSV-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      // Try to get the CSV_UPLOAD reason code (optional - table may not exist yet)
      let csvReason: any = null;
      try {
        csvReason = await storage.getAdjustmentReasonByCode("CSV_UPLOAD");
      } catch (err) {
        // Reason codes table not set up yet - continue without it
        logger.info("inventory.routes", { message: "Note: adjustment_reasons table not available, continuing without reason codes" });
      }

      const csvAffectedLocations = new Set<number>();
      for (let i = 0; i < parsed.data.length; i++) {
        const row = parsed.data[i];
        const rowNum = i + 2; // Account for header row

        const locationCode = row.location_code?.trim();
        const sku = row.sku?.trim();
        const quantityStr = row.quantity?.trim();

        if (!locationCode || !sku || !quantityStr) {
          results.push({ row: rowNum, sku: sku || "", location: locationCode || "", status: "error", message: "Missing required fields (location_code, sku, quantity)" });
          errorCount++;
          continue;
        }

        const quantity = parseInt(quantityStr, 10);
        if (isNaN(quantity) || quantity < 0) {
          results.push({ row: rowNum, sku, location: locationCode, status: "error", message: "Invalid quantity (must be a non-negative number)" });
          errorCount++;
          continue;
        }

        // Find the warehouse location
        const warehouseLocation = await storage.getWarehouseLocationByCode(locationCode);
        if (!warehouseLocation) {
          results.push({ row: rowNum, sku, location: locationCode, status: "error", message: `Location not found: ${locationCode}` });
          errorCount++;
          continue;
        }

        // Try to find as variant SKU first, then as base product SKU
        let variant = await storage.getProductVariantBySku(sku);
        let product: any = null;

        if (variant) {
          // Found as variant SKU - get the parent product
          product = await storage.getProductById(variant.productId);
        } else {
          // Try as base SKU - find the product and use unitsPerVariant=1
          product = await storage.getProductBySku(sku);
        }

        if (!product) {
          results.push({ row: rowNum, sku, location: locationCode, status: "error", message: `SKU not found: ${sku}` });
          errorCount++;
          continue;
        }

        try {
          const targetQty = quantity;

          if (!variant) {
            results.push({ row: rowNum, sku, location: locationCode, status: "error", message: `No variant found for SKU: ${sku}` });
            errorCount++;
            continue;
          }

          const postCommitEffects: Array<() => Promise<void>> = [];
          await db.transaction(async (tx: any) => {
            const { inventoryCore } = req.app.locals.services;
            const csvAdjCore = inventoryCore.withTx(tx);
            await csvAdjCore.assertCountableCustody({
              productVariantId: variant.id, warehouseLocationId: warehouseLocation.id,
            });
            const existingLevel = await storage.getInventoryLevelByLocationAndVariant(warehouseLocation.id, variant.id, tx);
            const variantQtyBefore = existingLevel ? (existingLevel.variantQty || 0) : 0;
            const variantQtyDelta = targetQty - variantQtyBefore;
            if (variantQtyDelta !== 0) {
              await csvAdjCore.adjustInventory({
                productVariantId: variant.id,
                warehouseLocationId: warehouseLocation.id,
                qtyDelta: variantQtyDelta,
                reason: `CSV import (${batchId}): Set ${sku} at ${locationCode} to ${targetQty} units (was ${variantQtyBefore})`,
                reasonId: csvReason?.id,
                userId,
                deferUntilCommit: (effect: () => Promise<void>) => postCommitEffects.push(effect),
              });
            }
          });
          for (const effect of postCommitEffects) await effect();

          results.push({ row: rowNum, sku, location: locationCode, status: "success", message: `Updated to ${targetQty} units` });
          successCount++;
          csvAffectedLocations.add(warehouseLocation.id);
        } catch (err: any) {
          results.push({ row: rowNum, sku, location: locationCode, status: "error", message: err.message || "Database error" });
          errorCount++;
        }
      }

      const { replenishment: csvReplen } = req.app.locals.services;
      if (csvReplen && csvAffectedLocations.size > 0) {
        for (const locId of csvAffectedLocations) {
          csvReplen.checkReplenForLocation(locId).catch((err: any) =>
            logger.warn("inventory.routes", { message: `[Replen] Post-CSV-upload check failed for loc ${locId}:`, error: err })
          );
        }
      }

      res.json({
        success: true,
        batchId,
        summary: {
          totalRows: parsed.data.length,
          successCount,
          errorCount,
        },
        results,
      });
    } catch (error) {
      logger.error("inventory.routes", { message: "Error processing CSV upload:", error: error });
      res.status(500).json({ error: "Failed to process CSV upload" });
    }
  });

  // CSV Template download
  app.get("/api/inventory/csv-template", requireAuth, (req, res) => {
    const template = "location_code,sku,quantity\nFP-A-01,EG-SLV-STD-P100,50\nBK-B-02,EG-SLV-STD-B500,10\n";
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", "attachment; filename=inventory_template.csv");
    res.send(template);
  });

  app.post("/api/inventory/receive", requirePermission("inventory", "adjust"), validateInventoryCommandKey, async (req, res) => {
    if (!req.session.user) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    try {
      const { inventoryCore } = req.app.locals.services;
      const { variantId, warehouseLocationId, quantity, referenceId, reason, notes, unitCostCents, unitCostMills } = req.body;
      const userId = req.session.user.id;
      const parsedVariantId = Number(variantId);
      const parsedLocationId = Number(warehouseLocationId);
      const parsedQty = Number(quantity);
      const reasonText = String(reason ?? notes ?? "").trim();

      if (
        !Number.isSafeInteger(parsedVariantId) || parsedVariantId <= 0 ||
        !Number.isSafeInteger(parsedLocationId) || parsedLocationId <= 0 ||
        !Number.isSafeInteger(parsedQty) || parsedQty <= 0 ||
        !reasonText
      ) {
        return res.status(400).json({ error: "Missing or invalid required fields: variantId, warehouseLocationId, positive quantity, and reason/notes" });
      }
      const hasValidCents = unitCostCents !== undefined && Number.isSafeInteger(unitCostCents) && unitCostCents >= 0;
      const hasValidMills = unitCostMills !== undefined && Number.isSafeInteger(unitCostMills) && unitCostMills >= 0;
      if (!hasValidCents && !hasValidMills) {
        return res.status(400).json({ error: "Ad-hoc stock intake requires unitCostCents or unitCostMills" });
      }

      const targetVariant = await storage.getProductVariantById(parsedVariantId);
      if (!targetVariant) {
        return res.status(404).json({ error: "Variant not found" });
      }
      if (!targetVariant.isActive) {
        return res.status(400).json({ error: "Cannot receive stock for inactive variant" });
      }

      const location = await storage.getWarehouseLocationById(parsedLocationId);
      if (!location) {
        return res.status(404).json({ error: "Warehouse location not found" });
      }
      if (location.isActive !== 1 || location.locationType === "in_transit" || location.locationType === "3pl_virtual") {
        return res.status(400).json({ error: "Stock intake requires an active physical warehouse location" });
      }

      const refId = referenceId || (req.body.commandKey ? `RCV-${req.body.commandKey}` : `RCV-${Date.now()}`);

      await inventoryCore.receiveInventory({
        commandKey: req.body.commandKey,
        productVariantId: parsedVariantId,
        warehouseLocationId: parsedLocationId,
        qty: parsedQty,
        referenceId: refId,
        notes: reasonText,
        unitCostCents: hasValidCents ? unitCostCents : undefined,
        unitCostMills: hasValidMills ? unitCostMills : undefined,
        userId,
      });

      res.json({ success: true, variantQtyReceived: parsedQty });
    } catch (error) {
      logger.error("inventory.routes", { message: "Error receiving inventory:", error: error });
      if (sendInventoryQuantityError(res, error)) return;
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({ code: error.code, error: error.message, context: error.context });
      }
      res.status(500).json({ error: "Failed to receive inventory" });
    }
  });

  // Get inventory levels by variant ID (for expandable location breakdown)
  app.get("/api/inventory/variants/:variantId/locations", requireAuth, async (req, res) => {
    if (!req.session.user) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    try {
      const variantId = parseInt(req.params.variantId);
      if (isNaN(variantId) || variantId <= 0) {
        return res.status(400).json({ error: "Invalid variant ID" });
      }
      const warehouseIdRaw = req.query.warehouseId;
      const warehouseId = warehouseIdRaw == null ? null : Number(warehouseIdRaw);
      if (warehouseId != null && (!Number.isInteger(warehouseId) || warehouseId <= 0)) {
        return res.status(400).json({ error: "Invalid warehouse ID" });
      }

      // Verify variant exists
      const variant = await storage.getProductVariantById(variantId);
      if (!variant) {
        return res.status(404).json({ error: "Variant not found" });
      }

      const levels = await storage.getInventoryLevelsByProductVariantId(variantId);

      // Join with warehouse locations to get location codes
      const locations = await storage.getAllWarehouseLocations();
      const locationMap = new Map(locations.map(l => [l.id, l]));

      // Check which locations have this variant assigned
      const assignedLocationIdsList = await storage.getAssignedLocationIdsForVariant(variantId);
      const assignedLocationIds = new Set(assignedLocationIdsList);

      const result = levels
        .filter((level) => warehouseId == null
          || locationMap.get(level.warehouseLocationId)?.warehouseId === warehouseId)
        // History-only rows (empty and unassigned) can never be deleted; hide them.
        .filter((level) => !isRetiredEmptyLevel(level, assignedLocationIds.has(level.warehouseLocationId)))
        .map((level) => {
          const unreservedQty = level.variantQty - level.reservedQty;
          return {
            ...level,
            unreservedQty,
            // Backward-compatible physical alias; this is not ATP.
            available: unreservedQty,
            isAssigned: assignedLocationIds.has(level.warehouseLocationId),
            location: locationMap.get(level.warehouseLocationId),
          };
        });

      res.json(result);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error getting variant locations:", error: error });
      res.status(500).json({ error: "Failed to get variant locations" });
    }
  });

  // Delete an orphan inventory_levels row (0 qty, not assigned)
  app.delete("/api/inventory/levels/:id", requirePermission("inventory", "edit"), async (req, res) => {
    try {
      const { inventoryCore } = req.app.locals.services;
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ error: "Invalid ID" });

      const outcome = await inventoryCore.deleteEmptyUnassignedLevel(id);
      if (!outcome.deleted) {
        return res.status(outcome.statusCode ?? 400).json({ error: outcome.error });
      }
      res.json({ success: true });
    } catch (error: any) {
      if (isLevelDeleteForbiddenError(error)) {
        // Expected since the quantity ledger opened: the row keeps stock history.
        return res.status(409).json({ code: "INVENTORY_LEVEL_HISTORY_RETAINED",
          error: "Empty bin rows keep their stock history and can't be deleted. They are hidden from inventory automatically." });
      }
      logger.error("inventory.routes", { message: "Error deleting inventory level:", error: error });
      res.status(500).json({ error: error.message || "Failed to delete" });
    }
  });

  // Check backorder status for an item
  app.get("/api/inventory/backorder-status/:itemId", requireAuth, async (req, res) => {
    try {
      const itemId = parseInt(req.params.itemId);
      const readBackorderStatus = async (
        authority: "legacy" | "canonical",
        transaction: InventoryRouteTransaction,
        context: InventoryAvailabilityRuntimeAtpContext,
      ) => {
        const variant = await storage.getProductVariantById(itemId, transaction);
        if (!variant || !isInventoryManagedVariant(variant)) {
          return { isBackordered: false, backorderQty: 0, atp: 0 };
        }
        if (authority === "legacy") {
          const atpBase = await context.legacy.getAtpBase(variant.productId);
          return {
            isBackordered: atpBase < 0,
            backorderQty: atpBase < 0 ? Math.abs(atpBase) : 0,
            atp: atpBase,
          };
        }
        const rows = await projectCanonicalVariantsInsideRuntimeTransaction(
          context,
          variant.productId,
          { kind: "network" },
        );
        const atpUnits = rows.find((row) => row.productVariantId === variant.id)?.atpUnits ?? 0;
        return { isBackordered: false, backorderQty: 0, atp: atpUnits };
      };
      const status = await inventoryLegacyAdminControl.executeAuthorityAwareRead({
        legacy: (transaction, context) => readBackorderStatus("legacy", transaction, context),
        canonical: (transaction, context) => readBackorderStatus("canonical", transaction, context),
      });
      res.json(status);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error checking backorder status:", error: error });
      if (sendInventoryLegacyAdminControlError(res, error)) return;
      res.status(500).json({ error: "Failed to check backorder status" });
    }
  });

  // Inventory Transactions (Audit Trail)
  app.get("/api/inventory/transactions/:itemId", requireAuth, async (req, res) => {
    try {
      const itemId = parseInt(req.params.itemId);
      const limit = parseInt(req.query.limit as string) || 100;
      const transactions = await storage.getInventoryTransactionsByProductVariantId(itemId, limit);
      res.json(transactions);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching inventory transactions:", error: error });
      res.status(500).json({ error: "Failed to fetch transactions" });
    }
  });

  // Full inventory summary with all items and their variant availability
  // Optional query params: warehouseId (filter by warehouse)
  app.get("/api/inventory/summary", requireAuth, async (req, res) => {
    try {
      const warehouseIdRaw = req.query.warehouseId;
      const warehouseId = warehouseIdRaw == null ? null : Number(warehouseIdRaw);
      if (warehouseId != null && (!Number.isInteger(warehouseId) || warehouseId <= 0)) {
        return res.status(400).json({
          error: "INVALID_WAREHOUSE_ID",
          message: "warehouseId must be a positive integer",
        });
      }

      if (warehouseId) {
        const readWarehouseSummary = async (
          authority: "legacy" | "canonical",
          transaction: InventoryRouteTransaction,
          context: InventoryAvailabilityRuntimeAtpContext,
        ) => {
          const [allLocations, allLevels, allVariants, allProducts] = await Promise.all([
            storage.getAllWarehouseLocations(transaction),
            storage.getAllInventoryLevels(transaction),
            storage.getAllProductVariants(false, transaction),
            storage.getAllProducts(false, transaction),
          ]);
          const warehouseLocationIds = new Set(
            allLocations.filter((location) => location.warehouseId === warehouseId).map((location) => location.id),
          );
          return projectWarehouseInventorySummary({
            warehouseId,
            authority,
            levels: allLevels.filter((level) => warehouseLocationIds.has(level.warehouseLocationId)),
            variants: allVariants.filter(isInventoryManagedVariant),
            products: allProducts,
            atp: authority === "legacy"
              ? context.legacy
              : {
                  getAtpPerVariantByWarehouse: (productId: number, selectedWarehouseId: number) =>
                    projectCanonicalVariantsInsideRuntimeTransaction(
                      context,
                      productId,
                      { kind: "warehouse", warehouseId: selectedWarehouseId },
                    ),
                },
          });
        };
        const summaries = await inventoryLegacyAdminControl.executeAuthorityAwareRead({
          legacy: (transaction, context) => readWarehouseSummary("legacy", transaction, context),
          canonical: (transaction, context) => readWarehouseSummary("canonical", transaction, context),
        });
        res.json(summaries);
      } else {
        // Original behavior: full summary across all warehouses
        const products = await storage.getAllProducts();
        const summaries = await Promise.all(
          products.map(product => (req.app.locals.services).atp.getInventoryItemSummary(product.id))
        );
        res.json(summaries.filter(Boolean));
      }
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching inventory summary:", error: error });
      if (sendInventoryLegacyAdminControlError(res, error)) return;
      res.status(500).json({ error: "Failed to fetch summary" });
    }
  });

  // Sync inventory to all active channels via channel-sync service.
  // Supports single-product sync (productId in body) or full sync.
  app.post("/api/inventory/sync-shopify", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { inventoryPublicationWork } = req.app.locals.services;
      const { productId } = req.body;

      if (productId) {
        const work = await inventoryPublicationWork.syncProduct(
          Number(productId),
          "legacy_sync_shopify_product_route",
        );
        return res.json({
          message: "Channel inventory sync completed",
          authority: work.authority,
          skippedReason: work.skippedReason,
          synced: work.inventory.reduce((total, item) => total + item.variantsPushed, 0),
          errors: work.inventory.flatMap((item) => item.details
            .filter((detail) => detail.status === "error" && detail.error)
            .map((detail) => `${detail.sku}: ${detail.error}`)),
          variants: work.inventory.flatMap((item) => item.details),
        });
      }

      const work = await inventoryPublicationWork.syncAllProducts("legacy_sync_shopify_all_route");
      res.json({
        message: "Channel inventory sync completed",
        authority: work.authority,
        skippedReason: work.skippedReason,
        synced: work.inventory.reduce((total, item) => total + item.variantsPushed, 0),
        errors: work.inventory.flatMap((item) => item.details
          .filter((detail) => detail.status === "error" && detail.error)
          .map((detail) => `${detail.sku}: ${detail.error}`)),
        total: work.inventory.reduce((total, item) => total + item.products, 0),
      });
    } catch (error) {
      logger.error("inventory.routes", { message: "Error syncing inventory to channels:", error: error });
      res.status(500).json({ error: "Failed to sync inventory" });
    }
  });

  // ============================================
  // BREAK / ASSEMBLY ROUTES
  // ============================================

  app.post("/api/inventory/break", requirePermission("inventory", "adjust"), validateInventoryCommandKey, async (req, res) => {
    try {
      const { breakAssembly } = req.app.locals.services;
      const { sourceVariantId, targetVariantId, sourceQty, warehouseLocationId, targetLocationId } = req.body;
      const userId = req.session.user?.id;

      if (!sourceVariantId || !targetVariantId || !sourceQty || !warehouseLocationId) {
        return res.status(400).json({ error: "Missing required fields: sourceVariantId, targetVariantId, sourceQty, warehouseLocationId" });
      }

      const result = await breakAssembly.breakVariant({
        commandKey: req.body.commandKey,
        sourceVariantId,
        targetVariantId,
        sourceQty,
        warehouseLocationId,
        targetLocationId: targetLocationId || undefined,
        userId,
      });

      const { replenishment: breakReplen } = req.app.locals.services;
      if (breakReplen) {
        const targetLocId = result.targetLocationId ?? targetLocationId ?? warehouseLocationId;
        breakReplen.checkReplenForLocation(targetLocId).catch((err: any) =>
          logger.warn("inventory.routes", { message: `[Replen] Post-break check failed for loc ${targetLocId}:`, error: err })
        );
      }

      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error breaking variant:", error: error });
      if (sendInventoryQuantityError(res, error)) return;
      res.status(400).json({ error: error.message || "Failed to break variant" });
    }
  });

  app.post("/api/inventory/assemble", requirePermission("inventory", "adjust"), validateInventoryCommandKey, async (req, res) => {
    try {
      const { breakAssembly } = req.app.locals.services;
      const { sourceVariantId, targetVariantId, targetQty, warehouseLocationId } = req.body;
      const userId = req.session.user?.id;

      if (!sourceVariantId || !targetVariantId || !targetQty || !warehouseLocationId) {
        return res.status(400).json({ error: "Missing required fields: sourceVariantId, targetVariantId, targetQty, warehouseLocationId" });
      }

      const result = await breakAssembly.assembleVariant({
        commandKey: req.body.commandKey,
        sourceVariantId,
        targetVariantId,
        targetQty,
        warehouseLocationId,
        userId,
      });

      const { replenishment: asmReplen } = req.app.locals.services;
      if (asmReplen) {
        asmReplen.checkReplenForLocation(warehouseLocationId).catch((err: any) =>
          logger.warn("inventory.routes", { message: `[Replen] Post-assemble check failed for loc ${warehouseLocationId}:`, error: err })
        );
      }

      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error assembling variant:", error: error });
      if (sendInventoryQuantityError(res, error)) return;
      res.status(400).json({ error: error.message || "Failed to assemble variant" });
    }
  });

  app.get("/api/inventory/conversion-preview", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { breakAssembly } = req.app.locals.services;
      const sourceVariantId = parseInt(String(req.query.sourceVariantId));
      const targetVariantId = parseInt(String(req.query.targetVariantId));
      const qty = parseInt(String(req.query.qty));
      const direction = String(req.query.direction || "break");

      if (isNaN(sourceVariantId) || isNaN(targetVariantId) || isNaN(qty)) {
        return res.status(400).json({ error: "sourceVariantId, targetVariantId, and qty are required" });
      }

      const preview = await breakAssembly.getConversionPreview({
        sourceVariantId,
        targetVariantId,
        qty,
        direction: direction as "break" | "assemble",
      });

      res.json(preview);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error getting conversion preview:", error: error });
      res.status(400).json({ error: error.message || "Failed to get preview" });
    }
  });

  // ============================================
  // RETURNS ROUTES
  // ============================================

  app.post("/api/returns/process", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { returns } = req.app.locals.services;
      const userId = req.session.user?.id;

      const parsed = returnCommandRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ code: "RETURN_INPUT_INVALID", error: "Return identities, quantities and conditions must be valid." });
      }
      const { commandKey, ...body } = parsed.data;

      const result = await returns.processReturn({
        ...body,
        userId,
        commandKey,
      });

      const { replenishment: retReplen } = req.app.locals.services;
      if (retReplen) {
        retReplen.checkReplenForLocation(body.warehouseLocationId).catch((err: any) =>
          logger.warn("inventory.routes", { message: `[Replen] Post-return check failed for loc ${body.warehouseLocationId}:`, error: err })
        );
      }

      res.json(returnCommandResultFor(body).parse(result));
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error processing return:", error: error });
      if (error instanceof ReturnRestockError || error instanceof CostEvidenceError || error instanceof LotCostError) {
        return res.status(error.statusCode).json({ code: error.code,error: error.message,context: error.context });
      }
      res.status(500).json({ error: "Failed to process return" });
    }
  });

  app.get("/api/returns/:orderId", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { returns } = req.app.locals.services;
      const orderId = parseInt(req.params.orderId);

      if (isNaN(orderId)) {
        return res.status(400).json({ error: "Invalid order ID" });
      }

      const history = await returns.getReturnHistory(orderId);
      res.json(history);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error getting return history:", error: error });
      res.status(500).json({ error: error.message || "Failed to get return history" });
    }
  });

  // --- Returns: Order Lookup (enriches items with productVariantId) ---

  app.get("/api/returns/order-lookup/:orderNumber", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { returns } = req.app.locals.services;
      const orderNumber = req.params.orderNumber;

      const order = await storage.getOrderByOrderNumber(orderNumber);
      if (!order) {
        return res.status(404).json({ error: "Order not found" });
      }

      // Get order items
      const items = await storage.getOrderItems(order.id);

      // Resolve SKU → productVariantId for each item
      const enrichedItems = await Promise.all(
        items.map(async (item: any) => {
          let productVariantId: number | null = null;
          if (item.sku) {
            const variant = await storage.getProductVariantBySku(item.sku);
            productVariantId = variant?.id ?? null;
          }
          return {
            id: item.id,
            sku: item.sku,
            name: item.name,
            quantity: item.quantity,
            pickedQuantity: item.pickedQuantity,
            fulfilledQuantity: item.fulfilledQuantity,
            status: item.status,
            productVariantId,
          };
        })
      );

      // Get existing return history
      const returnHistory = await returns.getReturnHistory(order.id);

      res.json({
        order: {
          id: order.id,
          orderNumber: order.orderNumber,
          customerName: order.customerName,
          customerEmail: order.customerEmail,
          orderPlacedAt: order.orderPlacedAt,
          warehouseStatus: order.warehouseStatus,
          financialStatus: order.financialStatus,
          itemCount: order.itemCount,
          },
        items: enrichedItems,
        returnHistory,
      });
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error looking up order for return:", error: error });
      res.status(500).json({ error: error.message || "Failed to look up order" });
    }
  });

  // ============================================
  // ORDER RESERVATION ROUTES
  // ============================================

  app.post("/api/orders/:id/reserve", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { reservation } = req.app.locals.services;
      const orderId = parseInt(req.params.id);

      if (isNaN(orderId)) {
        return res.status(400).json({ error: "Invalid order ID" });
      }

      const result = await reservation.reserveOrder(orderId);
      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error reserving order:", error: error });
      res.status(500).json({ error: error.message || "Failed to reserve order" });
    }
  });

  app.delete("/api/orders/:id/reserve", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { reservation } = req.app.locals.services;
      const orderId = parseInt(req.params.id);

      if (isNaN(orderId)) {
        return res.status(400).json({ error: "Invalid order ID" });
      }

      const result = await reservation.releaseOrderReservation(orderId, "Manual release via API");
      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error releasing reservation:", error: error });
      res.status(500).json({ error: error.message || "Failed to release reservation" });
    }
  });

  app.get("/api/orders/:id/reservation", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { reservation } = req.app.locals.services;
      const orderId = parseInt(req.params.id);

      if (isNaN(orderId)) {
        return res.status(400).json({ error: "Invalid order ID" });
      }

      const status = await reservation.getOrderReservationStatus(orderId);
      res.json(status);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error getting reservation status:", error: error });
      res.status(500).json({ error: error.message || "Failed to get reservation status" });
    }
  });

  // ============================================
  // CHANNEL SYNC ROUTES
  // ============================================

  app.post("/api/channel-sync/product/:productId", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { inventoryPublicationWork } = req.app.locals.services;
      const productId = parseInt(req.params.productId);

      if (isNaN(productId)) {
        return res.status(400).json({ error: "Invalid product ID" });
      }

      const result = await inventoryPublicationWork.syncProduct(productId, "manual_product_sync");
      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error syncing product:", error: error });
      if (sendInventoryLegacyAdminControlError(res, error)) return;
      res.status(500).json({ error: error.message || "Failed to sync product" });
    }
  });

  // Update channel allocation settings (% or fixed qty)
  app.put("/api/channels/:id/allocation", requirePermission("channels", "edit"), async (req, res) => {
    try {
      const channelId = parseInt(req.params.id);
      const { allocationPct, allocationFixedQty } = req.body;

      const updated = await inventoryLegacyAdminControl.executeLegacyWrite(
        INVENTORY_LEGACY_ADMIN_CONTROLS.channelAllocation,
        (transaction) => storage.updateChannelAllocation(
          channelId,
          allocationPct ?? null,
          allocationFixedQty ?? null,
          transaction,
        ),
      );
      if (!updated) return res.status(404).json({ error: "Channel not found" });

      res.json(updated);
    } catch (error: any) {
      if (sendInventoryLegacyAdminControlError(res, error)) return;
      res.status(500).json({ error: error.message || "Failed to update channel allocation" });
    }
  });

  app.post("/api/channel-sync/all", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { inventoryPublicationWork } = req.app.locals.services;
      const channelId = Number(req.body?.channelId);
      if (!Number.isSafeInteger(channelId) || channelId <= 0) {
        return res.status(400).json({
          error: "A positive channelId is required; manual inventory publication cannot fan out across channels.",
        });
      }
      // Fire-and-forget: respond immediately to avoid Heroku 30s timeout
      res.status(202).json({
        status: "started",
        channelId,
        message: "Authority-aware channel-scoped inventory publication started in background",
      });

      // Run sync in background
      inventoryPublicationWork.syncChannelProducts(channelId, "manual_channel_sync")
        .then((result) => {
          logger.info("manual_channel_inventory_publication_completed", { event: "manual_channel_inventory_publication_completed", authority: result.authority, channelId, result });
        })
        .catch((err: any) => {
          logger.error("manual_channel_inventory_publication_failed", { event: "manual_channel_inventory_publication_failed", channelId, error: err instanceof Error ? err.message : String(err) });
        });
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error starting channel sync:", error: error });
      if (sendInventoryLegacyAdminControlError(res, error)) return;
      res.status(500).json({ error: error.message || "Failed to start sync" });
    }
  });

  // --- Channel Sync Monitoring ---

  app.get("/api/channel-sync/status", requirePermission("channels", "view"), async (req, res) => {
    try {
      const { channelSync } = req.app.locals.services;
      const channelId = req.query.channelId ? parseInt(req.query.channelId as string) : undefined;
      const status = await channelSync.getLastSyncStatus(channelId);
      res.json(status);
    } catch (error: any) {
      res.status(500).json({ error: error.message || "Failed to get sync status" });
    }
  });

  app.get("/api/channel-sync/log", requirePermission("channels", "view"), async (req, res) => {
    try {
      const { channelSync } = req.app.locals.services;
      const log = await channelSync.getSyncLog({
        channelId: req.query.channelId ? parseInt(req.query.channelId as string) : undefined,
        productId: req.query.productId ? parseInt(req.query.productId as string) : undefined,
        status: req.query.status as string | undefined,
        limit: req.query.limit ? parseInt(req.query.limit as string) : 100,
        offset: req.query.offset ? parseInt(req.query.offset as string) : 0,
      });
      res.json(log);
    } catch (error: any) {
      res.status(500).json({ error: error.message || "Failed to get sync log" });
    }
  });

  app.get("/api/channel-sync/divergence", requirePermission("channels", "view"), async (req, res) => {
    try {
      // channel_feeds.lastSyncedQty is legacy evidence. Once canonical
      // authority is active, callers must use exact target/outbox/readback
      // evidence rather than comparing canonical ATP to this retired table.
      const divergence = await inventoryLegacyAdminControl.executeLegacyRead(
        INVENTORY_LEGACY_ADMIN_CONTROLS.channelFeedRead,
        (transaction, context) => createChannelSyncService(transaction, context.legacy)
          .getDivergence(),
      );
      res.json(divergence);
    } catch (error: any) {
      if (sendInventoryLegacyAdminControlError(res, error)) return;
      res.status(500).json({ error: error.message || "Failed to get divergence" });
    }
  });

  app.post("/api/channel-sync/refresh-enabled", requirePermission("warehouse", "manage"), async (req, res) => {
    try {
      const { channelSync } = req.app.locals.services;
      const enabled = await channelSync.refreshSyncEnabled();
      res.json({ enabled });
    } catch (error: any) {
      res.status(500).json({ error: error.message || "Failed to refresh sync status" });
    }
  });

  // ============================================
  // INVENTORY ALERTS (anomaly detection)
  // ============================================

  app.get("/api/inventory/alerts", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { inventoryAlerts } = req.app.locals.services;
      const alerts = await inventoryAlerts.checkAll();
      const critical = alerts.filter((a: any) => a.severity === "critical").length;
      const warning = alerts.filter((a: any) => a.severity === "warning").length;
      res.json({ alerts, summary: { total: alerts.length, critical, warning } });
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error checking inventory alerts:", error: error });
      res.status(500).json({ error: error.message || "Failed to check alerts" });
    }
  });

  // ============================================
  // INVENTORY LOTS
  // ============================================

  app.get("/api/inventory/lots", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { inventoryLots } = req.app.locals.services;
      const variantId = req.query.variantId ? Number(req.query.variantId) : undefined;
      const locationId = req.query.locationId ? Number(req.query.locationId) : undefined;

      let lots;
      if (variantId && locationId) {
        lots = await inventoryLots.getLotsAtLocation(variantId, locationId);
      } else if (variantId) {
        lots = await inventoryLots.getLotsByVariant(variantId);
      } else {
        lots = await inventoryLots.getActiveLots(500);
      }

      res.json(lots);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error fetching inventory lots:", error: error });
      res.status(500).json({ error: error.message || "Failed to fetch lots" });
    }
  });

  app.get("/api/inventory/lots/:id", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { inventoryLots } = req.app.locals.services;
      const lot = await inventoryLots.getLot(Number(req.params.id));
      if (!lot) return res.status(404).json({ error: "Lot not found" });
      res.json(lot);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error fetching lot:", error: error });
      res.status(500).json({ error: error.message || "Failed to fetch lot" });
    }
  });

  app.get("/api/inventory/valuation", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { inventoryLots } = req.app.locals.services;
      const valuation = await inventoryLots.getInventoryValuation();
      res.json(valuation);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error computing inventory valuation:", error: error });
      res.status(500).json({ error: error.message || "Failed to compute valuation" });
    }
  });

  app.post("/api/inventory/lots/create-legacy", requirePermission("inventory", "adjust"), requireLegacyQuantityImport, async (req, res) => {
    try {
      const { inventoryLots } = req.app.locals.services;
      const result = await inventoryLots.createLegacyLots();
      res.json({ success: true, ...result });
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error creating legacy lots:", error: error });
      res.status(500).json({ error: error.message || "Failed to create legacy lots" });
    }
  });

  // ============================================
  // BOOTSTRAP ROUTES
  // ============================================

  app.post("/api/inventory/bootstrap/dry-run", requirePermission("warehouse", "manage"), async (req, res) => {
    try {
      const user = req.session?.user;
      if (!user) {
        return res.status(403).json({ error: "Admin access required" });
      }

      const productLocationsData = await storage.getAllProductLocations();

      const variantPattern = /^(.+)-(P|B|C)(\d+)$/i;

      const baseSkuMap: Record<string, {
        baseSku: string;
        name: string;
        variants: Array<{
          sku: string;
          type: string;
          pieces: number;
          name: string;
          location: string;
        }>;
      }> = {};

      const skusWithoutVariant: Array<{ sku: string; name: string; location: string }> = [];

      for (const pl of productLocationsData) {
        if (!pl.sku) continue;
        const match = pl.sku.match(variantPattern);

        if (match) {
          const baseSku = match[1];
          const variantType = match[2].toUpperCase();
          const pieces = parseInt(match[3], 10);

          if (!baseSkuMap[baseSku]) {
            let baseName = pl.name || "";
            const packMatch = baseName.match(/\s*[-–]\s*(Pack|Box|Case)\s+of\s+\d+.*/i);
            if (packMatch) {
              baseName = baseName.substring(0, packMatch.index).trim();
            }

            baseSkuMap[baseSku] = {
              baseSku,
              name: baseName,
              variants: []
            };
          }

          baseSkuMap[baseSku].variants.push({
            sku: pl.sku,
            type: variantType === 'P' ? 'Pack' : variantType === 'B' ? 'Box' : 'Case',
            pieces,
            name: pl.name || "",
            location: pl.location || ""
          });
        } else {
          skusWithoutVariant.push({
            sku: pl.sku,
            name: pl.name || "",
            location: pl.location || ""
          });
        }
      }

      const results: Array<{
        baseSku: string;
        baseName: string;
        variants: Array<{
          sku: string;
          type: string;
          pieces: number;
          hierarchyLevel: number;
          parentVariant: string | null;
        }>;
      }> = [];

      for (const [baseSku, data] of Object.entries(baseSkuMap)) {
        const sortedVariants = data.variants.sort((a, b) => a.pieces - b.pieces);

        const variantsWithHierarchy = sortedVariants.map((v, idx) => {
          let hierarchyLevel = 1;
          if (v.type === 'Box') hierarchyLevel = 2;
          if (v.type === 'Case') hierarchyLevel = 3;

          let parentVariant: string | null = null;
          if (idx > 0) {
            parentVariant = sortedVariants[idx - 1].sku;
          }

          return {
            sku: v.sku,
            type: v.type,
            pieces: v.pieces,
            hierarchyLevel,
            parentVariant
          };
        });

        results.push({
          baseSku,
          baseName: data.name,
          variants: variantsWithHierarchy
        });
      }

      const standaloneItems = skusWithoutVariant.map(s => ({
        baseSku: s.sku,
        baseName: s.name,
        variants: [{
          sku: s.sku,
          type: 'Pack',
          pieces: 1,
          hierarchyLevel: 1,
          parentVariant: null
        }]
      }));

      res.json({
        summary: {
          totalSkusAnalyzed: productLocationsData.length,
          baseSkusWithVariants: Object.keys(baseSkuMap).length,
          standaloneSkus: skusWithoutVariant.length,
          totalVariantsToCreate: results.reduce((sum, r) => sum + r.variants.length, 0) + standaloneItems.length
        },
        baseSkusWithVariants: results,
        standaloneItems: standaloneItems.slice(0, 20),
        message: "DRY RUN - No data written. Review above and POST to /api/inventory/bootstrap to execute."
      });
    } catch (error) {
      logger.error("inventory.routes", { message: "Error in bootstrap dry run:", error: error });
      res.status(500).json({ error: "Failed to run bootstrap analysis" });
    }
  });

  app.post("/api/inventory/bootstrap", requirePermission("warehouse", "manage"), async (req, res) => {
    try {
      const user = req.session?.user;
      if (!user) {
        return res.status(403).json({ error: "Admin access required" });
      }

      const productLocationsData = await storage.getAllProductLocations();

      const variantPattern = /^(.+)-(P|B|C)(\d+)$/i;

      const baseSkuMap: Record<string, {
        baseSku: string;
        name: string;
        variants: Array<{
          sku: string;
          type: string;
          pieces: number;
          name: string;
          location: string;
          barcode: string | null;
        }>;
      }> = {};

      const skusWithoutVariant: Array<{ sku: string; name: string; location: string; barcode: string | null }> = [];

      for (const pl of productLocationsData) {
        if (!pl.sku) continue;
        const match = pl.sku.match(variantPattern);

        if (match) {
          const baseSku = match[1];
          const variantType = match[2].toUpperCase();
          const pieces = parseInt(match[3], 10);

          if (!baseSkuMap[baseSku]) {
            let baseName = pl.name || "";
            const packMatch = baseName.match(/\s*[-–]\s*(Pack|Box|Case|1 Holder|1 Pack)\s+(of\s+)?\d*.*/i);
            if (packMatch) {
              baseName = baseName.substring(0, packMatch.index).trim();
            }

            baseSkuMap[baseSku] = { baseSku, name: baseName, variants: [] };
          }

          baseSkuMap[baseSku].variants.push({
            sku: pl.sku,
            type: variantType === 'P' ? 'pack' : variantType === 'B' ? 'box' : 'case',
            pieces,
            name: pl.name || "",
            location: pl.location || "",
            barcode: pl.barcode
          });
        } else {
          skusWithoutVariant.push({
            sku: pl.sku,
            name: pl.name || "",
            location: pl.location || "",
            barcode: pl.barcode
          });
        }
      }

      let productsCreated = 0;
      let variantsCreated = 0;
      let locationsCreated = 0;
      let levelsCreated = 0;
      const errors: string[] = [];

      for (const [baseSku, data] of Object.entries(baseSkuMap)) {
        try {
          let product = await storage.getProductBySku(baseSku);

          if (!product) {
            product = await storage.createProduct({
              sku: baseSku,
              name: data.name,
              baseUnit: 'each',
            });
            productsCreated++;
          }

          const sortedVariants = data.variants.sort((a, b) => a.pieces - b.pieces);
          const createdVariantIds: Record<string, number> = {};

          for (let idx = 0; idx < sortedVariants.length; idx++) {
            const v = sortedVariants[idx];

            let variant = await storage.getProductVariantBySku(v.sku);

            if (!variant) {
              const parentVariantId = idx > 0 ? createdVariantIds[sortedVariants[idx - 1].sku] : null;

              variant = await storage.createProductVariant({
                productId: product.id,
                sku: v.sku,
                name: v.name || `${data.name} - ${v.type} of ${v.pieces}`,
                unitsPerVariant: v.pieces,
                hierarchyLevel: v.type === 'pack' ? 1 : v.type === 'box' ? 2 : 3,
                parentVariantId,
                barcode: v.barcode
              });
              variantsCreated++;
            }
            createdVariantIds[v.sku] = variant.id;

            let warehouseLoc = await storage.getWarehouseLocationByCode(v.location);
            if (!warehouseLoc && v.location && v.location !== 'UNASSIGNED') {
              warehouseLoc = await storage.createWarehouseLocation({
                code: v.location,
                name: v.location,
                locationType: 'pick',
                zone: v.location.charAt(0) || 'A',
                isPickable: 1,
                movementPolicy: 'implicit'
              });
              locationsCreated++;
            }

            if (warehouseLoc) {
              const existingLevel = await storage.getInventoryLevelByLocationAndVariant(warehouseLoc.id, variant.id);
              if (!existingLevel) {
                await storage.upsertInventoryLevel({
                  productVariantId: variant.id,
                  warehouseLocationId: warehouseLoc.id,
                  reservedQty: 0,
                  pickedQty: 0,
                  packedQty: 0,
                  backorderQty: 0
                });
                levelsCreated++;
              }
            }
          }
        } catch (err: any) {
          errors.push(`Error processing ${baseSku}: ${err.message}`);
        }
      }

      for (const item of skusWithoutVariant) {
        try {
          let product = await storage.getProductBySku(item.sku);

          if (!product) {
            product = await storage.createProduct({
              sku: item.sku,
              name: item.name,
              baseUnit: 'each',
            });
            productsCreated++;
          }

          let variant = await storage.getProductVariantBySku(item.sku);
          if (!variant) {
            variant = await storage.createProductVariant({
              productId: product.id,
              sku: item.sku,
              name: item.name || item.sku,
              unitsPerVariant: 1,
              hierarchyLevel: 1,
              barcode: item.barcode
            });
            variantsCreated++;
          }

          let warehouseLoc = await storage.getWarehouseLocationByCode(item.location);
          if (!warehouseLoc && item.location && item.location !== 'UNASSIGNED') {
            warehouseLoc = await storage.createWarehouseLocation({
              code: item.location,
              name: item.location,
              locationType: 'pick',
              zone: item.location.charAt(0) || 'A',
              isPickable: 1,
              movementPolicy: 'implicit'
            });
            locationsCreated++;
          }

          if (warehouseLoc) {
            const existingLevel = await storage.getInventoryLevelByLocationAndVariant(warehouseLoc.id, variant.id);
            if (!existingLevel) {
              await storage.upsertInventoryLevel({
                productVariantId: variant.id,
                warehouseLocationId: warehouseLoc.id,
                reservedQty: 0,
                pickedQty: 0,
                packedQty: 0,
                backorderQty: 0
              });
              levelsCreated++;
            }
          }
        } catch (err: any) {
          errors.push(`Error processing standalone ${item.sku}: ${err.message}`);
        }
      }

      res.json({
        success: true,
        summary: {
          productsCreated,
          variantsCreated,
          locationsCreated,
          levelsCreated
        },
        errors: errors.length > 0 ? errors : undefined,
        message: "Bootstrap complete. Products, variants, and levels have been created."
      });
    } catch (error) {
      logger.error("inventory.routes", { message: "Error in bootstrap:", error: error });
      res.status(500).json({ error: "Failed to bootstrap inventory" });
    }
  });

  // ============================================
  // INVENTORY LOCATIONS & CATALOG ROUTES
  // ============================================

  app.get("/api/inventory/locations", requireAuth, async (req, res) => {
    try {
      const locations = await storage.getAllWarehouseLocations();
      res.json(locations);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching warehouse locations:", error: error });
      res.status(500).json({ error: "Failed to fetch locations" });
    }
  });

  app.post("/api/inventory/locations", requirePermission("warehouse", "manage"), async (req, res) => {
    try {
      const parsed = insertWarehouseLocationSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid location data", details: parsed.error });
      }
      const location = await storage.createWarehouseLocation(parsed.data);
      res.status(201).json(location);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error creating warehouse location:", error: error });
      res.status(500).json({ error: "Failed to create location" });
    }
  });

  app.get("/api/catalog/products", requireAuth, async (req, res) => {
    try {
      const allProducts = await storage.getAllProducts();
      res.json(allProducts);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching catalog products:", error: error });
      res.status(500).json({ error: "Failed to fetch catalog products" });
    }
  });

  app.get("/api/catalog/products/search", requireAuth, async (req, res) => {
    try {
      const query = String(req.query.q || "").trim().toLowerCase();
      const limit = parseInt(String(req.query.limit)) || 20;
      if (!query || query.length < 2) return res.json([]);

      const searchPattern = `%${query}%`;

      const result = await storage.searchCatalogProductsWithImage(searchPattern, limit);

      res.json(result.map(r => ({
        id: r.product_id,
        variantId: r.variant_id,
        sku: r.variant_sku,
        title: r.product_title || r.variant_name,
        imageUrl: r.image_url,
        matchedVariantSku: r.variant_sku !== r.product_sku ? r.variant_sku : null,
      })));
    } catch (error) {
      logger.error("inventory.routes", { message: "Error searching catalog products:", error: error });
      res.status(500).json({ error: "Failed to search catalog products" });
    }
  });

  app.get("/api/catalog/products/:id", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const product = await storage.getProductById(id);
      if (!product) {
        return res.status(404).json({ error: "Product not found" });
      }

      const variants = await storage.getProductVariantsByProductId(product.id);
      const assets = await storage.getProductAssetsByProductId(product.id);

      res.json({ ...product, variants, assets });
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching catalog product:", error: error });
      res.status(500).json({ error: "Failed to fetch catalog product" });
    }
  });

  app.post("/api/catalog/products", requirePermission("inventory", "create"), protectEbayPolicyWriteBoundary("create"), async (req, res) => {
    try {
      const validatedData = insertProductSchema.parse(req.body);
      const createProduct = (executor: InventoryRouteTransaction = db) => storage.createProduct(validatedData, executor);
      const product = hasExplicitLegacyInventoryStrategy(req.body)
        ? await inventoryLegacyAdminControl.executeLegacyWrite(
            INVENTORY_LEGACY_ADMIN_CONTROLS.inventoryStrategy,
             createProduct,
          )
        : await createProduct();
      res.json(product);
    } catch (error: any) {
      if (sendInventoryLegacyAdminControlError(res, error)) return;
      if (error.name === "ZodError") {
        return res.status(400).json({ error: "Invalid product data", details: error.errors });
      }
      logger.error("inventory.routes", { message: "Error creating catalog product:", error: error });
      res.status(500).json({ error: error.message || "Failed to create catalog product" });
    }
  });

  app.patch("/api/catalog/products/:id", requirePermission("inventory", "edit"), protectEbayPolicyWriteBoundary("update"), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const validatedData = insertProductSchema.partial().parse(req.body);
      const requestedLegacyInventoryStrategy = hasExplicitLegacyInventoryStrategy(req.body);
      const updateProduct = (
        assertLegacyInventoryStrategyMutation: () => void = () => undefined,
        transaction?: InventoryRouteTransaction,
      ) => {
        const run = async (tx: InventoryRouteTransaction) => {
        await tx.execute(sql`
          SELECT id
          FROM catalog.products
          WHERE id = ${id}
          FOR UPDATE
        `);
        const currentProduct = await storage.getProductById(id, tx);
        if (!currentProduct) return null;
        const persistedData = { ...validatedData };
        if (
          requestedLegacyInventoryStrategy
          && currentProduct.inventoryStrategy !== validatedData.inventoryStrategy
        ) {
          assertLegacyInventoryStrategyMutation();
        } else if (requestedLegacyInventoryStrategy) {
          delete persistedData.inventoryStrategy;
        }
          return storage.updateProduct(id, persistedData, tx);
        };
        return transaction ? run(transaction) : db.transaction(run);
      };
      const product = requestedLegacyInventoryStrategy
        ? await inventoryLegacyAdminControl.executeGuardedLegacyWrite(
            INVENTORY_LEGACY_ADMIN_CONTROLS.inventoryStrategy,
            (guard, transaction) => updateProduct(guard.assertLegacyMutation, transaction),
          )
        : await updateProduct();
      if (!product) {
        return res.status(404).json({ error: "Product not found" });
      }
      res.json(product);
    } catch (error: any) {
      if (sendInventoryLegacyAdminControlError(res, error)) return;
      if (error.name === "ZodError") {
        return res.status(400).json({ error: "Invalid product data", details: error.errors });
      }
      logger.error("inventory.routes", { message: "Error updating catalog product:", error: error });
      res.status(500).json({ error: error.message || "Failed to update catalog product" });
    }
  });

  app.delete("/api/catalog/products/:id", requirePermission("inventory", "edit"), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const deleted = await storage.deleteProduct(id);
      if (!deleted) {
        return res.status(404).json({ error: "Product not found" });
      }
      res.json({ success: true });
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error deleting catalog product:", error: error });
      res.status(500).json({ error: error.message || "Failed to delete catalog product" });
    }
  });

  app.get("/api/inventory/items", requireAuth, async (req, res) => {
    try {
      const items = await storage.getAllProducts();
      res.json(items);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching products:", error: error });
      res.status(500).json({ error: "Failed to fetch products" });
    }
  });

  app.get("/api/inventory/items/unassigned", requireAuth, async (req, res) => {
    try {
      const productsData = await storage.getProductsWithoutLocations();
      res.json(productsData);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching unassigned products:", error: error });
      res.status(500).json({ error: "Failed to fetch unassigned products" });
    }
  });

  app.get("/api/inventory/items/:id", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { atp } = req.app.locals.services;
      const summary = await atp.getInventoryItemSummary(id);
      if (!summary) {
        return res.status(404).json({ error: "Item not found" });
      }
      res.json(summary);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching inventory item:", error: error });
      res.status(500).json({ error: "Failed to fetch item" });
    }
  });

  app.post("/api/inventory/items", requirePermission("inventory", "create"), protectEbayPolicyWriteBoundary("create"), async (req, res) => {
    try {
      const parsed = insertProductSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid product data", details: parsed.error });
      }
      const createProduct = (executor: InventoryRouteTransaction = db) => storage.createProduct(parsed.data, executor);
      const item = hasExplicitLegacyInventoryStrategy(req.body)
        ? await inventoryLegacyAdminControl.executeLegacyWrite(
            INVENTORY_LEGACY_ADMIN_CONTROLS.inventoryStrategy,
            createProduct,
          )
        : await createProduct();
      res.status(201).json(item);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error creating product:", error: error });
      if (sendInventoryLegacyAdminControlError(res, error)) return;
      res.status(500).json({ error: "Failed to create product" });
    }
  });

  app.get("/api/inventory/variants", requireAuth, async (req, res) => {
    try {
      const variants = await storage.getAllProductVariants();
      res.json(variants);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching product variants:", error: error });
      res.status(500).json({ error: "Failed to fetch variants" });
    }
  });

  app.patch("/api/inventory/variants/:variantId", requirePermission("inventory", "adjust"), protectEbayPolicyWriteBoundary("update"), async (req, res) => {
    try {
      const variantId = parseInt(req.params.variantId);
      const { unitsPerVariant } = req.body;

      if (!unitsPerVariant || unitsPerVariant < 1) {
        return res.status(400).json({ error: "unitsPerVariant must be at least 1" });
      }

      const updated = await storage.updateProductVariant(variantId, { unitsPerVariant });
      if (!updated) {
        return res.status(404).json({ error: "Variant not found" });
      }

      res.json(updated);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error updating variant:", error: error });
      res.status(500).json({ error: "Failed to update variant" });
    }
  });

  app.get("/api/inventory/items/:id/variants", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const variants = await storage.getProductVariantsByProductId(id);
      res.json(variants);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching variants for product:", error: error });
      res.status(500).json({ error: "Failed to fetch variants" });
    }
  });

  app.post("/api/inventory/variants", requirePermission("inventory", "create"), protectEbayPolicyWriteBoundary("create"), async (req, res) => {
    try {
      const parsed = insertProductVariantSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid variant data", details: parsed.error });
      }
      const variant = await storage.createProductVariant(parsed.data);
      res.status(201).json(variant);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error creating product variant:", error: error });
      res.status(500).json({ error: "Failed to create variant" });
    }
  });

  app.get("/api/inventory/levels/:variantId", requireAuth, async (req, res) => {
    try {
      const variantId = parseInt(req.params.variantId);
      const levels = await storage.getInventoryLevelsByProductVariantId(variantId);
      res.json(levels);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching inventory levels:", error: error });
      res.status(500).json({ error: "Failed to fetch levels" });
    }
  });

  // ============================================
  // MIGRATE LOCATIONS & SYNC/DEBUG ROUTES
  // ============================================

  app.post("/api/inventory/migrate-locations", requirePermission("warehouse", "manage"), async (req, res) => {
    try {
      if (!req.session.user) {
        return res.status(403).json({ error: "Admin access required" });
      }

      const productLocs = await storage.getAllProductLocations();
      let created = 0;
      let updated = 0;
      let skipped = 0;
      const errors: string[] = [];

      for (const loc of productLocs) {
        try {
          if (!loc.location || loc.location === "UNASSIGNED") {
            skipped++;
            continue;
          }

          const code = loc.location.toUpperCase();
          const zone = (loc.zone || code.split("-")[0] || "U").toUpperCase();

          const existing = await storage.getWarehouseLocationByCode(code);
          if (!existing) {
            await storage.createWarehouseLocation({
              code,
              name: `Bin ${code}`,
              locationType: "pick",
              zone,
              isPickable: 1,
              movementPolicy: "implicit",
            });
            created++;
          } else {
            skipped++;
          }
        } catch (err: any) {
          errors.push(`${loc.sku}: ${err.message}`);
        }
      }

      res.json({
        message: "Location migration completed",
        created,
        updated,
        skipped,
        total: productLocs.length,
        errors: errors.slice(0, 10),
      });
    } catch (error) {
      logger.error("inventory.routes", { message: "Error migrating locations:", error: error });
      res.status(500).json({ error: "Failed to migrate locations" });
    }
  });

  // DISABLED: order-sync-listener deleted (Phase 3)
  app.post("/api/sync/trigger-orders", requirePermission("shopify", "sync"), async (req, res) => {
    res.status(410).json({ error: "Order sync listener removed - orders now sync via OMS webhooks" });
  });

  app.post("/api/debug/trigger-sync", requirePermission("shopify", "sync"), async (req, res) => {
    res.status(410).json({ error: "Order sync listener removed - orders now sync via OMS webhooks" });
  });

  /**
   * Backfill OMS → WMS bridge.
   * Finds oms_orders rows that don't have a matching wms.orders row and
   * creates the WMS order for each. This is the recovery path after a
   * downtime window where the webhook → wms bridge didn't run.
   */
  app.post("/api/sync/cleanup-gid-duplicates", requireAuth, async (req, res) => {
    try {
      const wmsSync = (req.app.locals.services as any)?.wmsSync;
      if (!wmsSync?.cleanupGidDuplicateShipments) {
        return res.status(500).json({ error: "wmsSync service unavailable" });
      }
      const result = await wmsSync.cleanupGidDuplicateShipments();
      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "[GID Cleanup] Failed:", error: error });
      res.status(500).json({ error: error?.message || "Failed to cleanup GID duplicates" });
    }
  });

  app.post("/api/sync/reconcile-cancellations", requireAuth, async (req, res) => {
    try {
      const wmsSync = (req.app.locals.services as any)?.wmsSync;
      if (!wmsSync?.reconcileCancellations) {
        return res.status(500).json({ error: "wmsSync service unavailable" });
      }
      const limit = Math.min(
        Math.max(parseInt(String(req.body?.limit || req.query?.limit || "200"), 10) || 200, 1),
        1000
      );
      const result = await wmsSync.reconcileCancellations(limit);
      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "[Reconcile] Cancel reconciliation failed:", error: error });
      res.status(500).json({ error: error?.message || "Failed to reconcile cancellations" });
    }
  });

  app.post("/api/sync/backfill-oms-to-wms", requireAuth, async (req, res) => {
    try {
      const wmsSync = (req.app.locals.services as any)?.wmsSync;
      if (!wmsSync?.backfillUnsynced) {
        return res.status(500).json({ error: "wmsSync service unavailable" });
      }
      const limit = Math.min(
        Math.max(parseInt(String(req.body?.limit || req.query?.limit || "200"), 10) || 200, 1),
        1000
      );
      const synced = await wmsSync.backfillUnsynced(limit);
      res.json({ synced, limit });
    } catch (error: any) {
      logger.error("inventory.routes", { message: "[Backfill] OMS→WMS failed:", error: error });
      res.status(500).json({ error: error?.message || "Failed to backfill OMS to WMS" });
    }
  });

  /**
   * Manual trigger for the unified order-pipeline recovery.
   * Runs the same SyncRecoveryService.runAll() that fires on a 10-min
   * schedule in the background.
   */
  app.post("/api/sync/recover-orders", requireAuth, async (req, res) => {
    try {
      const syncRecovery = (req.app.locals.services as any)?.syncRecovery;
      if (!syncRecovery?.runAll) {
        return res
          .status(500)
          .json({ error: "syncRecovery service unavailable" });
      }
      const result = await syncRecovery.runAll();
      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "[Recover] Failed:", error: error });
      res
        .status(500)
        .json({ error: error?.message || "Failed to run recovery" });
    }
  });

  app.get("/api/sync/health", requireAuth, async (req, res) => {
    try {
      // DISABLED: order-sync-listener deleted
      const health = { status: "removed", message: "Order sync listener removed in Phase 3" };

      const row = await storage.getSyncHealthStats() as any;
      const latestShopifyOrder = row?.latest_shopify_order;
      const latestSyncedOrder = row?.latest_synced_order;
      const unsynced24h = parseInt(row?.unsynced_24h || "0");

      let syncGapMinutes: number | null = null;
      if (latestShopifyOrder && latestSyncedOrder) {
        const shopifyTime = new Date(latestShopifyOrder).getTime();
        const syncedTime = new Date(latestSyncedOrder).getTime();
        syncGapMinutes = Math.max(0, Math.floor((shopifyTime - syncedTime) / 60000));
      }

      const needsAlert = unsynced24h > 0 || health.status === "error";

      res.json({
        ...health,
        latestShopifyOrder,
        latestSyncedOrder,
        syncGapMinutes,
        unsynced24h,
        needsAlert,
        alertMessage: needsAlert ?
          health.status === "error" ? `Sync error: ${(health as any).lastSyncError}` :
          unsynced24h > 0 ? `${unsynced24h} orders waiting to sync` :
          null : null,
      });
    } catch (error) {
      logger.error("inventory.routes", { message: "Error checking sync health:", error: error });
      res.status(500).json({ error: String(error) });
    }
  });

  app.post("/api/sync/send-alert", requirePermission("system", "admin"), async (req, res) => {
    try {
      // DISABLED: order-sync-listener deleted
      const health = { status: "removed" };

      const adminEmail = await storage.getSetting("admin_alert_email");

      if (!adminEmail) {
        return res.status(400).json({ error: "No admin email configured. Set admin_alert_email in settings." });
      }

      const sendgridApiKey = process.env.SENDGRID_API_KEY;

      if (sendgridApiKey) {
        logger.info("inventory.routes", { message: "[ALERT] Would send email alert to:", detail: adminEmail });
        res.json({ success: true, message: "Alert sent (SendGrid configured)", recipient: adminEmail });
      } else {
        logger.info("inventory.routes", { message: "[ALERT] Sync alert triggered but SendGrid not configured" });
        logger.info("inventory.routes", { message: "[ALERT] Would send to:", detail: adminEmail });
        logger.info("inventory.routes", { message: "[ALERT] Status:", detail: health.status });
        logger.info("inventory.routes", { message: "[ALERT] Error:", detail: (health as any).lastSyncError });

        res.json({
          success: true,
          message: "Alert logged (SendGrid not configured - add SENDGRID_API_KEY to enable email)",
          recipient: adminEmail,
          health,
        });
      }
    } catch (error) {
      logger.error("inventory.routes", { message: "Error sending sync alert:", error: error });
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/debug/order-dates/:orderNumber", requireAuth, async (req, res) => {
    try {
      const orderNumber = req.params.orderNumber;
      const row = await storage.getDebugOrderDates(orderNumber);
      if (!row) {
        return res.json({ error: "Order not found" });
      }
      res.json({
        orderNumber: (row as any).order_number,
        orderPlacedAt: (row as any).order_placed_at,
        shopifyCreatedAt: (row as any).shopify_created_at,
        createdAt: (row as any).created_at,
        serverNow: new Date().toISOString()
      });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/debug/sync-status", requireAuth, async (req, res) => {
    try {
      const debugStatus = await storage.getDebugSyncStatus();

      res.json({
        missingOrdersCount: debugStatus.missingCount,
        sampleMissingOrders: debugStatus.sampleOrders
      });
    } catch (error) {
      logger.error("inventory.routes", { message: "Debug sync error:", error: error });
      res.status(500).json({ error: String(error) });
    }
  });

  // ============================================
  // INVENTORY LEVELS (variant-centric view)
  // ============================================

  app.get("/api/inventory/levels", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const warehouseIdRaw = req.query.warehouseId;
      const warehouseId = warehouseIdRaw == null ? undefined : Number(warehouseIdRaw);
      if (warehouseId != null && (!Number.isInteger(warehouseId) || warehouseId <= 0)) {
        return res.status(400).json({
          error: "INVALID_WAREHOUSE_ID",
          message: "warehouseId must be a positive integer",
        });
      }

      const inventoryRows = await storage.getInventoryLevelsSummary(warehouseId);
      const result = await projectInventoryLevels({
        rows: inventoryRows,
        atp: req.app.locals.services.atp,
        conversions: req.app.locals.services.inventoryConversions,
        warehouseId,
      });

      res.json(result);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching inventory levels:", error: error });
      res.status(500).json({ error: "Failed to fetch inventory levels" });
    }
  });

  // Active, saved conversion directions for one product (read-only). Manual
  // case-break forms offer only these; the server re-authorizes on execution.
  app.get("/api/inventory/products/:productId/allowed-conversions", requirePermission("inventory", "view"), async (req, res) => {
    const productId = Number(req.params.productId);
    if (!Number.isSafeInteger(productId) || productId <= 0) {
      return res.status(400).json({
        error: "INVALID_PRODUCT_ID",
        message: "productId must be a positive integer",
      });
    }
    try {
      const conversions = await req.app.locals.services.inventoryConversions.getAllowedConversions(productId);
      res.json(conversions);
    } catch (error) {
      logger.error("inventory.allowed_conversions.read_failed", { outcome: "failed", error_code: "INVENTORY_ALLOWED_CONVERSIONS_READ_FAILED", product_id: productId, message: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ error: "INVENTORY_ALLOWED_CONVERSIONS_READ_FAILED", message: "Failed to read allowed conversions" });
    }
  });

  // ============================================
  // BIN-CENTRIC VIEW & INVENTORY MANAGEMENT
  // ============================================

  app.get("/api/inventory/by-bin", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const warehouseId = req.query.warehouseId ? parseInt(req.query.warehouseId as string) : null;
      const search = (req.query.search as string || "").trim();

      const result = { rows: await storage.getInventoryByBin(warehouseId, search || undefined) as any[] };

      const binMap = new Map<number, {
        locationId: number;
        locationCode: string;
        locationType: string;
        zone: string | null;
        isPickable: boolean;
        warehouseId: number | null;
        warehouseCode: string | null;
        assignedSku: string | null;
        items: Array<{
          inventoryLevelId: number;
          variantId: number;
          sku: string | null;
          variantName: string | null;
          productName: string | null;
          variantQty: number;
          reservedQty: number;
          pickedQty: number;
          unreservedQty: number;
          /** @deprecated Physical compatibility alias for unreservedQty. */
          available: number;
          isAssigned: boolean;
        }>;
        totalQty: number;
        totalReserved: number;
        totalUnreservedQty: number;
        /** @deprecated Physical compatibility alias for totalUnreservedQty. */
        totalAvailable: number;
        skuCount: number;
        hasUnassigned: boolean;
      }>();

      for (const row of result.rows) {
        const locId = row.warehouse_location_id;
        if (!binMap.has(locId)) {
          binMap.set(locId, {
            locationId: locId,
            locationCode: row.location_code,
            locationType: row.location_type,
            zone: row.zone,
            isPickable: row.is_pickable === 1,
            warehouseId: row.warehouse_id,
            warehouseCode: row.warehouse_code,
            assignedSku: row.assigned_sku,
            items: [],
            totalQty: 0,
            totalReserved: 0,
            totalUnreservedQty: 0,
            totalAvailable: 0,
            skuCount: 0,
            hasUnassigned: false,
          });
        }
        const bin = binMap.get(locId)!;
        const unreservedQty = row.variant_qty - row.reserved_qty;
        const isAssigned = row.is_assigned === 1;
        bin.items.push({
          inventoryLevelId: row.inventory_level_id,
          variantId: row.product_variant_id,
          sku: row.sku,
          variantName: row.variant_name,
          productName: row.product_name,
          variantQty: row.variant_qty,
          reservedQty: row.reserved_qty,
          pickedQty: row.picked_qty,
          unreservedQty,
          available: unreservedQty,
          isAssigned,
        });
        bin.totalQty += row.variant_qty;
        bin.totalReserved += row.reserved_qty;
        bin.totalUnreservedQty += unreservedQty;
        bin.totalAvailable = bin.totalUnreservedQty;
        bin.skuCount++;
        if (!isAssigned) bin.hasUnassigned = true;
      }

      res.json(Array.from(binMap.values()));
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching inventory by bin:", error: error });
      res.status(500).json({ error: "Failed to fetch inventory by bin" });
    }
  });

  app.get("/api/inventory/levels/:variantId/locations", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const variantId = parseInt(req.params.variantId);
      const warehouseId = req.query.warehouseId ? parseInt(req.query.warehouseId as string) : null;

      const resultRows = await storage.getVariantLocationBreakdown(variantId, warehouseId) as any[];

      const locations = resultRows.map((row: any) => ({
        id: row.id,
        warehouseLocationId: row.warehouse_location_id,
        locationCode: row.location_code,
        zone: row.zone,
        variantQty: row.variant_qty,
        reservedQty: row.reserved_qty,
        pickedQty: row.picked_qty,
        unreservedQty: row.variant_qty - row.reserved_qty,
        // Backward-compatible physical alias; this is not ATP.
        available: row.variant_qty - row.reserved_qty,
      }));

      res.json(locations);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error fetching variant locations:", error: error });
      res.status(500).json({ error: "Failed to fetch variant locations" });
    }
  });

  app.get("/api/inventory/export", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { locationType, binType, zone } = req.query;

      let rows = await storage.getInventoryExport() as any[];

      if (locationType && typeof locationType === 'string') {
        const types = locationType.split(',');
        rows = rows.filter(r => r.location_type && types.includes(r.location_type));
      }
      if (binType && typeof binType === 'string') {
        const types = binType.split(',');
        rows = rows.filter(r => r.bin_type && types.includes(r.bin_type));
      }
      if (zone && typeof zone === 'string') {
        rows = rows.filter(r => r.zone === zone);
      }

      const exportData = rows.map(row => ({
        sku: row.sku,
        variantName: row.variant_name,
        baseSku: row.base_sku,
        itemName: row.item_name,
        locationCode: row.location_code,
        zone: row.zone,
        locationType: row.location_type,
        binType: row.bin_type,
        isPickable: row.is_pickable === 1,
        variantQty: row.variant_qty,
        reservedQty: row.reserved_qty,
        pickedQty: row.picked_qty,
        unreservedQty: row.available_qty,
        // Backward-compatible physical alias; this is not ATP.
        availableQty: row.available_qty,
      }));

      res.json(exportData);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error exporting inventory:", error: error });
      res.status(500).json({ error: "Failed to export inventory" });
    }
  });

  app.post("/api/inventory/add-stock", requirePermission("inventory", "adjust"), validateInventoryCommandKey, async (req, res) => {
    try {
      const { inventoryCore } = req.app.locals.services;
      const { variantId, warehouseLocationId, variantQty, reason, notes, unitCostCents, unitCostMills } = req.body;
      const userId = req.session.user?.id;
      const parsedVariantId = Number(variantId);
      const parsedLocationId = Number(warehouseLocationId);
      const parsedQty = Number(variantQty);
      const reasonText = String(reason ?? notes ?? "").trim();

      if (
        !Number.isSafeInteger(parsedVariantId) || parsedVariantId <= 0 ||
        !Number.isSafeInteger(parsedLocationId) || parsedLocationId <= 0 ||
        !Number.isSafeInteger(parsedQty) || parsedQty <= 0 ||
        !reasonText
      ) {
        return res.status(400).json({ error: "Missing or invalid required fields: variantId, warehouseLocationId, positive variantQty, and reason/notes" });
      }
      const hasValidCents = unitCostCents !== undefined && Number.isSafeInteger(unitCostCents) && unitCostCents >= 0;
      const hasValidMills = unitCostMills !== undefined && Number.isSafeInteger(unitCostMills) && unitCostMills >= 0;
      if (!hasValidCents && !hasValidMills) {
        return res.status(400).json({ error: "Ad-hoc stock addition requires unitCostCents or unitCostMills" });
      }

      const variant = await storage.getProductVariantById(parsedVariantId);
      if (!variant) {
        return res.status(404).json({ error: "Variant not found" });
      }
      if (!variant.isActive) {
        return res.status(400).json({ error: "Cannot add stock for an inactive variant" });
      }
      const location = await storage.getWarehouseLocationById(parsedLocationId);
      if (!location) {
        return res.status(404).json({ error: "Warehouse location not found" });
      }
      if (location.isActive !== 1 || location.locationType === "in_transit" || location.locationType === "3pl_virtual") {
        return res.status(400).json({ error: "Stock addition requires an active physical warehouse location" });
      }

      await inventoryCore.receiveInventory({
        commandKey: req.body.commandKey,
        productVariantId: parsedVariantId,
        warehouseLocationId: parsedLocationId,
        qty: parsedQty,
        referenceId: req.body.commandKey ? `ADD-${req.body.commandKey}` : `ADD-${Date.now()}`,
        notes: reasonText,
        unitCostCents: hasValidCents ? unitCostCents : undefined,
        unitCostMills: hasValidMills ? unitCostMills : undefined,
        userId,
      });

      const { replenishment: addReplen } = req.app.locals.services;
      if (addReplen) {
        addReplen.checkReplenForLocation(parsedLocationId).catch((err: any) =>
          logger.warn("inventory.routes", { message: `[Replen] Post-add-stock check failed for loc ${parsedLocationId}:`, error: err })
        );
      }

      res.json({ success: true, variantQtyAdded: parsedQty });
    } catch (error) {
      logger.error("inventory.routes", { message: "Error adding stock:", error: error });
      if (sendInventoryQuantityError(res, error)) return;
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({ code: error.code, error: error.message, context: error.context });
      }
      res.status(500).json({ error: "Failed to add stock" });
    }
  });

  app.post("/api/inventory/adjust-stock", requirePermission("inventory", "adjust"), validateInventoryCommandKey, async (req, res) => {
    try {
      const { inventoryCore } = req.app.locals.services;
      const { variantId, warehouseLocationId, variantQtyDelta, reasonCode, reasonId, notes, unitCostCents } = req.body;
      const userId = req.session.user?.id;
      const parsedVariantId = Number(variantId);
      const parsedLocationId = Number(warehouseLocationId);
      const parsedDelta = Number(variantQtyDelta);
      const trimmedReason = typeof reasonCode === "string" ? reasonCode.trim() : "";

      if (
        !Number.isSafeInteger(parsedVariantId) || parsedVariantId <= 0 ||
        !Number.isSafeInteger(parsedLocationId) || parsedLocationId <= 0 ||
        !Number.isSafeInteger(parsedDelta) || parsedDelta === 0 ||
        !trimmedReason
      ) {
        return res.status(400).json({ error: "Missing or invalid required fields: variantId, warehouseLocationId, non-zero variantQtyDelta, reasonCode" });
      }
      if (unitCostCents !== undefined && (!Number.isSafeInteger(unitCostCents) || unitCostCents < 0)) {
        return res.status(400).json({ error: "unitCostCents must be a non-negative integer when provided" });
      }

      const variant = await storage.getProductVariantById(parsedVariantId);
      if (!variant) {
        return res.status(404).json({ error: "Variant not found" });
      }
      if (!variant.isActive) {
        return res.status(400).json({ error: "Cannot adjust stock for an inactive variant" });
      }
      const location = await storage.getWarehouseLocationById(parsedLocationId);
      if (!location) {
        return res.status(404).json({ error: "Warehouse location not found" });
      }
      if (location.isActive !== 1 || location.locationType === "in_transit" || location.locationType === "3pl_virtual") {
        return res.status(400).json({ error: "Adjustments require an active physical warehouse location" });
      }

      const combinedNotes = typeof notes === "string" && notes.trim().length > 0
        ? `${trimmedReason}: ${notes.trim()}`
        : trimmedReason;

      await inventoryCore.adjustInventory({
        commandKey: req.body.commandKey,
        productVariantId: parsedVariantId,
        warehouseLocationId: parsedLocationId,
        qtyDelta: parsedDelta,
        reason: combinedNotes,
        reasonId: reasonId !== undefined ? Number(reasonId) : undefined,
        unitCostCents,
        userId,
      });

      const { replenishment: adjStockReplen } = req.app.locals.services;
      if (adjStockReplen) {
        adjStockReplen.checkReplenForLocation(parsedLocationId).catch((err: any) =>
          logger.warn("inventory.routes", { message: `[Replen] Post-adjust-stock check failed for loc ${parsedLocationId}:`, error: err })
        );
      }

      res.json({ success: true, variantQtyDelta: parsedDelta });
    } catch (error) {
      logger.error("inventory.routes", { message: "Error adjusting stock:", error: error });
      if (sendInventoryQuantityError(res, error)) return;
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({ code: error.code, error: error.message, context: error.context });
      }
      res.status(500).json({ error: "Failed to adjust stock" });
    }
  });

  app.post("/api/inventory/import-csv", requirePermission("inventory", "upload"), requireLegacyQuantityImport, upload.single("file"), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      const userId = req.session.user?.id;
      const csvContent = req.file.buffer.toString("utf-8");
      const { data, errors } = Papa.parse<{ sku: string; location_code: string; quantity: string }>(csvContent, {
        header: true,
        skipEmptyLines: true,
      });

      if (errors.length > 0) {
        return res.status(400).json({ error: "CSV parse error", details: errors });
      }

      const csvResults = {
        processed: 0,
        created: 0,
        updated: 0,
        errors: [] as string[],
      };

      for (const row of data) {
        try {
          const sku = row.sku?.trim();
          const locationCode = row.location_code?.trim();
          const variantQty = parseInt(row.quantity, 10);

          if (!sku || !locationCode || isNaN(variantQty) || variantQty < 0) {
            csvResults.errors.push(`Invalid row: SKU=${sku}, Location=${locationCode}, Qty=${row.quantity}`);
            continue;
          }

          const variant = await storage.getProductVariantBySku(sku);

          if (!variant) {
            csvResults.errors.push(`Variant not found: ${sku}`);
            continue;
          }

          const location = await storage.getWarehouseLocationByCode(locationCode);
          if (!location) {
            csvResults.errors.push(`Location not found: ${locationCode}`);
            continue;
          }

          const effects: Array<() => Promise<void>> = [];
          const rowOutcome = await db.transaction(async (tx: any) => {
            const { inventoryCore } = req.app.locals.services;
            const csvAdjCore = inventoryCore.withTx(tx);
            await csvAdjCore.assertCountableCustody({
              productVariantId: variant.id, warehouseLocationId: location.id,
            });
            const existingLevel = await storage.getInventoryLevelByLocationAndVariant(location.id, variant.id, tx);
            if (existingLevel) {
              const currentQty = existingLevel.variantQty || 0;
              const delta = variantQty - currentQty;
              if (delta !== 0) {
                await csvAdjCore.adjustInventory({
                  productVariantId: variant.id,
                  warehouseLocationId: location.id,
                  qtyDelta: delta,
                  reason: "CSV_UPLOAD",
                  userId,
                  deferUntilCommit: (effect: () => Promise<void>) => effects.push(effect),
                });
                return "updated" as const;
              }
              return "unchanged" as const;
            } else {
              if (variantQty > 0) {
                await csvAdjCore.adjustInventory({
                  productVariantId: variant.id,
                  warehouseLocationId: location.id,
                  qtyDelta: variantQty,
                  reason: "CSV_UPLOAD",
                  userId,
                  deferUntilCommit: (effect: () => Promise<void>) => effects.push(effect),
                });
                return "created" as const;
              }
              return "unchanged" as const;
            }
          });
          if (rowOutcome === "created") csvResults.created++;
          if (rowOutcome === "updated") csvResults.updated++;
          for (const effect of effects) await effect();

          csvResults.processed++;
        } catch (rowError) {
          csvResults.errors.push(`Error processing row: ${JSON.stringify(row)} - ${rowError}`);
        }
      }

      res.json(csvResults);
    } catch (error) {
      logger.error("inventory.routes", { message: "Error importing inventory CSV:", error: error });
      res.status(500).json({ error: "Failed to import CSV" });
    }
  });

  app.get("/api/inventory/import-template", requireAuth, (req, res) => {
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", "attachment; filename=inventory_import_template.csv");
    res.send("sku,location_code,quantity\nSKU-001,A-01-01,100\nSKU-002,A-01-02,50");
  });

  // ============================================
  // EXTERNAL INVENTORY SYNC
  // ============================================

  app.post("/api/sync/external-inventory", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { inventorySource } = req.app.locals.services;
      res.json({ status: "started", message: "External inventory sync started for all warehouses" });
      inventorySource.syncAll()
        .then((results: any[]) => {
          for (const r of results) {
            logger.info("inventory.routes", { message: `[InventorySource] ${r.warehouseCode}: ${r.synced} synced, ${r.skipped} skipped, ${r.errors.length} errors` });
          }
        })
        .catch((err: any) => {
          logger.error("inventory.routes", { message: "[InventorySource] Bulk sync failed:", error: err });
        });
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error starting bulk inventory source sync:", error: error });
      res.status(500).json({ error: error.message || "Failed to start sync" });
    }
  });

  // ============================================
  // COGS ENGINE — Cost Dashboard APIs
  // ============================================

  // Inventory valuation summary
  app.get("/api/cogs/cost-follow-ups", requirePermission("inventory", "view"), async (req,res) => {
    const parsed = lotCostFollowUpQuerySchema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ code: "COST_FOLLOW_UP_QUERY_INVALID",error: "Invalid cost follow-up cursor or limit." });
    try {
      const { cogs } = req.app.locals.services;
      res.json(await cogs.getCostFollowUps(parsed.data));
    } catch (error) {
      logger.error("cost_follow_up_read_failed", { event: "cost_follow_up_read_failed", code: error && typeof error === "object" && "code" in error ? error.code : "UNCLASSIFIED" });
      res.status(500).json({ code: "COST_FOLLOW_UP_READ_FAILED",error: "Could not read accounting follow-up evidence." });
    }
  });

  app.get("/api/cogs/valuation", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const valuation = await cogs.getInventoryValuation();
      res.json(valuation);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error getting inventory valuation:", error: error });
      res.status(500).json({ error: "Failed to get inventory valuation" });
    }
  });

  app.get("/api/cogs/unit-margins", requirePermission("inventory", "view"), async (_req, res) => {
    try {
      const { getUnitEconomicsReport } = await import("../../application/unit-economics.service");
      const report = await getUnitEconomicsReport();
      res.json(report);
    } catch (error: any) {
      logger.error("inventory.unit_margins.failed", {
        event: "inventory.unit_margins.failed",
        errorType: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({ error: "Failed to load unit COGS and membership tier margins" });
    }
  });

  app.get("/api/cogs/legacy-cost-template", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { buildLegacyCostTemplateCsv } = await import("../../application/legacy-cost-upload.service");
      const scope = req.query.scope === "all" ? "all" : "uncosted";
      const csv = await buildLegacyCostTemplateCsv(scope);
      const filename =
        scope === "all" ? "echelon_all_product_costs.csv" : "echelon_uncosted_products_template.csv";
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(csv);
    } catch (error: any) {
      logger.error("inventory.legacy_cost_template.failed", {
        event: "inventory.legacy_cost_template.failed",
        errorType: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({ error: "Failed to build legacy cost template" });
    }
  });

  app.post(
    "/api/cogs/legacy-cost-upload",
    requirePermission("inventory", "adjust"),
    upload.single("file"),
    async (req, res) => {
      try {
        if (!req.file) {
          return res.status(400).json({ error: "No CSV file uploaded" });
        }
        const csvContent = req.file.buffer.toString("utf-8").replace(/^\uFEFF/, "");
        const { data, errors } = Papa.parse<Record<string, unknown>>(csvContent, {
          header: true,
          skipEmptyLines: true,
        });
        if (errors.length > 0) {
          return res.status(400).json({ error: "CSV parse error", details: errors.slice(0, 5) });
        }
        const apply = req.query.apply === "true";
        const actorId = (req as any).user?.id ? String((req as any).user.id) : undefined;
        const { cogs } = req.app.locals.services;
        const { applyLegacyCostRows } = await import("../../application/legacy-cost-upload.service");
        const result = await applyLegacyCostRows(cogs, data, { apply, actorId });
        res.json(result);
      } catch (error: any) {
        logger.error("inventory.legacy_cost_upload.failed", {
          event: "inventory.legacy_cost_upload.failed",
          errorType: error instanceof Error ? error.name : typeof error,
          message: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({ error: "Failed to process legacy cost spreadsheet" });
      }
    },
  );

  app.post(
    "/api/cogs/products/:productId/legacy-cost",
    requirePermission("inventory", "adjust"),
    async (req, res) => {
      try {
        const productId = Number(req.params.productId);
        if (!/^[1-9]\d*$/.test(req.params.productId) || !Number.isSafeInteger(productId)) {
          return res.status(400).json({ error: "Invalid productId" });
        }
        const actorId = (req as any).user?.id ? String((req as any).user.id) : undefined;
        const { cogs } = req.app.locals.services;
        const { setProductLegacyUnitCost } = await import(
          "../../application/legacy-cost-upload.service"
        );
        const result = await setProductLegacyUnitCost({
          cogsService: cogs,
          productId,
          rawCostPerUnit: req.body?.costPerUnit,
          reason: typeof req.body?.reason === "string" ? req.body.reason : undefined,
          actorId,
        });
        res.json(result);
      } catch (error: any) {
        if (error instanceof RangeError) {
          return res.status(400).json({ error: error.message });
        }
        logger.error("inventory.product_legacy_cost.failed", {
          event: "inventory.product_legacy_cost.failed",
          errorType: error instanceof Error ? error.name : typeof error,
          message: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({ error: "Failed to save legacy unit cost" });
      }
    },
  );

  // Product cost explorer — all lots with cost details
  app.get("/api/cogs/lots", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const productId = req.query.productId ? parseInt(String(req.query.productId)) : undefined;
      const search = req.query.search ? String(req.query.search) : undefined;
      const onlyPending = req.query.onlyPending === "true";
      const limit = parseInt(String(req.query.limit)) || 50;
      const offset = parseInt(String(req.query.offset)) || 0;

      const result = await cogs.getAllCostLots({ productId, search, onlyPending, limit, offset });
      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error getting cost lots:", error: error });
      res.status(500).json({ error: "Failed to get cost lots" });
    }
  });

  // Product cost lots (for a specific variant)
  app.get("/api/cogs/lots/variant/:variantId", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const variantId = parseInt(req.params.variantId);
      const lots = await cogs.getProductCostLots(variantId);
      res.json(lots);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error getting variant cost lots:", error: error });
      res.status(500).json({ error: "Failed to get variant cost lots" });
    }
  });

  // Lot-cost CSV: download a template of the un-costed lots (one row per lot, cost blank).
  app.get("/api/cogs/lot-cost-template", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const variants = await cogs.getUncostedVariants();
      const header = "sku,cost_per_piece";
      const rows = variants.map((v: any) => `${v.sku},`);
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", "attachment; filename=lot_costs_template.csv");
      res.send([header, ...rows].join("\n"));
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error building lot-cost template:", error: error });
      res.status(500).json({ error: "Failed to build lot-cost template" });
    }
  });

  // Lot-cost CSV: upload costs. ?apply=true writes; default returns a preview (no writes).
  app.post("/api/cogs/lot-cost-upload", requirePermission("inventory", "adjust"), upload.single("file"), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });
      const { cogs } = req.app.locals.services;
      const csvContent = req.file.buffer.toString("utf-8");
      const { data, errors } = Papa.parse<Record<string, any>>(csvContent, { header: true, skipEmptyLines: true });
      if (errors.length > 0) {
        return res.status(400).json({ error: "CSV parse error", details: errors.slice(0, 5) });
      }
      const apply = req.query.apply === "true";
      const result = await cogs.applyLotCostUpload(data, apply);
      res.json({ apply, ...result });
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error processing lot-cost upload:", error: error });
      res.status(500).json({ error: "Failed to process lot-cost upload" });
    }
  });

  // Order COGS lookup by order number
  app.get("/api/cogs/order", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const orderNumber = String(req.query.orderNumber || "").trim();
      if (!orderNumber || orderNumber.length > 50) {
        return res.status(400).json({ error: "orderNumber must contain 1 to 50 characters" });
      }
      const result = await cogs.getOrderCOGSByNumber(orderNumber);
      if (!result) {
        return res.status(404).json({ error: "Order not found" });
      }
      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error getting order COGS:", error: error });
      if (error instanceof OrderCOGSCurrencyError) {
        return res.status(422).json({ error: error.message, code: error.code, currency: error.currency });
      }
      res.status(500).json({ error: "Failed to get order COGS" });
    }
  });

  // Order COGS by order ID
  app.get("/api/cogs/order/:orderId", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const orderId = Number(req.params.orderId);
      if (!/^[1-9]\d*$/.test(req.params.orderId) || !Number.isSafeInteger(orderId)) {
        return res.status(400).json({ error: "orderId must be a positive safe integer" });
      }
      const result = await cogs.getOrderCOGS(orderId);
      if (!result) {
        return res.status(404).json({ error: "Order not found" });
      }
      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error getting order COGS:", error: error });
      if (error instanceof OrderCOGSCurrencyError) {
        return res.status(422).json({ error: error.message, code: error.code, currency: error.currency });
      }
      res.status(500).json({ error: "Failed to get order COGS" });
    }
  });

  // Manual cost entry — single lot
  app.post("/api/cogs/manual-entry", requirePermission("inventory", "adjust"), requireLegacyQuantityImport, async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const {
        productVariantId,
        warehouseLocationId,
        qty,
        unitCostCents,
        unitCostMills,
        landedCostCents,
        landedCostMills,
        batchNumber,
        receivedAt,
        notes,
      } = req.body;

      if (!productVariantId || !warehouseLocationId || !qty || (unitCostCents === undefined && unitCostMills === undefined)) {
        return res.status(400).json({ error: "Missing required fields: productVariantId, warehouseLocationId, qty, unitCostCents (or unitCostMills)" });
      }

      const lot = await cogs.manualCostEntry({
        productVariantId,
        warehouseLocationId,
        qty: parseInt(qty),
        unitCostCents: unitCostCents == null ? undefined : readIntegerCents(unitCostCents, "unitCostCents"),
        unitCostMills: unitCostMills == null ? undefined : readIntegerMills(unitCostMills, "unitCostMills"),
        landedCostCents: landedCostCents == null ? undefined : readIntegerCents(landedCostCents, "landedCostCents"),
        landedCostMills: landedCostMills == null ? undefined : readIntegerMills(landedCostMills, "landedCostMills"),
        batchNumber,
        receivedAt,
        notes,
      });

      res.json({ success: true, lot });
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error creating manual cost entry:", error: error });
      if (error instanceof MoneyInputError)
        return res.status(400).json({ error: error.message, code: error.code, context: error.context });
      if (sendInventoryQuantityError(res, error)) return;
      res.status(500).json({ error: error.message || "Failed to create manual cost entry" });
    }
  });

  // Bulk import (from spreadsheet paste)
  app.post("/api/cogs/bulk-import", requirePermission("inventory", "adjust"), requireLegacyQuantityImport, async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const { entries } = req.body; // Array of { sku, qty, unitCostCents, batchNumber }

      if (!entries || !Array.isArray(entries) || entries.length === 0) {
        return res.status(400).json({ error: "entries array required" });
      }

      const result = await cogs.bulkManualImport(entries);
      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error bulk importing costs:", error: error });
      if (sendInventoryQuantityError(res, error)) return;
      res.status(500).json({ error: error.message || "Failed to bulk import" });
    }
  });

  // Backfill zero-cost lots by SKU (manual CSV upload)
  app.post("/api/cogs/backfill-costs", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const { entries } = req.body; // Array of { sku, unitCostCents }

      if (!entries || !Array.isArray(entries) || entries.length === 0) {
        return res.status(400).json({ error: "entries array required — each entry needs { sku, unitCostCents }" });
      }

      for (const entry of entries) {
        if (typeof entry.sku !== "string" || !entry.sku.trim()) {
          return res.status(400).json({ error: `Invalid entry: sku is required` });
        }
        if (typeof entry.unitCostCents !== "number" || entry.unitCostCents <= 0) {
          return res.status(400).json({ error: `Invalid entry for SKU "${entry.sku}": unitCostCents must be a positive integer (cents)` });
        }
      }

      const result = await cogs.backfillLotCostsBySku(entries);
      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error backfilling lot costs:", error: error });
      res.status(500).json({ error: error.message || "Failed to backfill lot costs" });
    }
  });

  // Get manual lots
  app.get("/api/cogs/manual-lots", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const lots = await cogs.getManualLots();
      res.json(lots);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error getting manual lots:", error: error });
      res.status(500).json({ error: "Failed to get manual lots" });
    }
  });

  // Update manual lot
  app.patch("/api/cogs/manual-lots/:lotId", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const lotId = parseInt(req.params.lotId);
      const { unitCostCents, unitCostMills, batchNumber, notes } = req.body;

      const success = await cogs.updateManualLot(lotId, {
        unitCostCents: unitCostCents == null ? undefined : readIntegerCents(unitCostCents, "unitCostCents"),
        unitCostMills: unitCostMills == null ? undefined : readIntegerMills(unitCostMills, "unitCostMills"),
        batchNumber,
        notes,
      });
      if (!success) {
        return res.status(400).json({ error: "Can only edit manual cost lots" });
      }
      res.json({ success: true });
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error updating manual lot:", error: error });
      res.status(500).json({ error: "Failed to update manual lot" });
    }
  });

  // Delete manual lot
  app.delete("/api/cogs/manual-lots/:lotId", requirePermission("inventory", "adjust"), requireLegacyQuantityImport, async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const lotId = parseInt(req.params.lotId);

      const success = await cogs.deleteManualLot(lotId);
      if (!success) {
        return res.status(400).json({ error: "Can only delete unconsumed manual lots" });
      }
      res.json({ success: true });
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error deleting manual lot:", error: error });
      res.status(500).json({ error: "Failed to delete manual lot" });
    }
  });

  // Recost ANY lot (correction / override) by per-piece cost. Lot cost = per_piece × pack size
  // (mills); clears provisional, cost_source → manual, cascades booked COGS, audit-logged.
  app.post("/api/cogs/lots/:lotId/recost", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const lotId = parseInt(req.params.lotId);
      if (!Number.isInteger(lotId) || lotId <= 0) return res.status(400).json({ error: "Invalid lotId" });
      const rawCost = req.body?.cost_per_piece;
      if ((typeof rawCost !== "string" && typeof rawCost !== "number") || String(rawCost).trim() === "")
        return res.status(400).json({ error: "Invalid cost_per_piece" });
      let perPieceMills: number;
      try {
        perPieceMills = dollarsToMills(String(rawCost).replace(/[$,\s]/g, ""));
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return res.status(400).json({ error: "Invalid cost_per_piece" });
      }
      const note = String(req.body?.reason ?? "").trim();
      const reason = note ? `manual_recost: ${note}` : "manual_recost";
      const result = await cogs.recostLotPerPiece(lotId, perPieceMills, reason, req.session.user?.id);
      if (!result) return res.status(404).json({ error: "Lot not found" });
      res.json(result);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error recosting lot:", error: error });
      res.status(500).json({ error: "Failed to recost lot" });
    }
  });

  // Cost adjustments log
  app.get("/api/cogs/adjustments", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const limit = parseInt(String(req.query.limit)) || 50;
      const adjustments = await cogs.getCostAdjustments(limit);
      res.json(adjustments);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error getting cost adjustments:", error: error });
      res.status(500).json({ error: "Failed to get cost adjustments" });
    }
  });

  // Affected orders for a lot (for cost adjustment impact)
  app.get("/api/cogs/lots/:lotId/affected-orders", requirePermission("inventory", "view"), async (req, res) => {
    try {
      const { cogs } = req.app.locals.services;
      const lotId = parseInt(req.params.lotId);
      const orders = await cogs.getAffectedOrdersForLot(lotId);
      res.json(orders);
    } catch (error: any) {
      logger.error("inventory.routes", { message: "Error getting affected orders:", error: error });
      res.status(500).json({ error: "Failed to get affected orders" });
    }
  });
}

function hasExplicitLegacyInventoryStrategy(value: unknown): boolean {
  return Boolean(
    value
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.prototype.hasOwnProperty.call(value, "inventoryStrategy"),
  );
}
