import { receivingPathId } from "@shared/procurement/dock-posting";
import { receiptCloseOptions } from "@shared/procurement/receipt-close";
import { registerReceivingEntryRoutes } from "./receiving-entry.routes";
import { PUTAWAY_COMMAND_ROUTE, putawayBody, putawayCommand, putawayConflict, type PutawayCommand } from "@shared/procurement/putaway-command";
import { PutawayError } from "../../application/putaway.service";
import { ReceivingError } from "../../application/receiving.service";
import { registerReceiptReversalRoutes } from "./receipt-reversal.routes";
import { registerReceivingQuarantineRoutes } from "./receiving-quarantine.routes";
import { withReceivingUnitVersion } from "../../application/receiving-unit-contract";
import type { Express, Request } from "express";
import { registerDockPostingRoutes, type PostedDelivery } from "./dock-posting.routes";
import { procurementStorage } from "../..";
import { catalogStorage } from "../../../catalog";
import { warehouseStorage } from "../../../warehouse";
import { inventoryStorage } from "../../../inventory";
import { ordersStorage } from "../../../orders";
const storage = { ...procurementStorage, ...catalogStorage, ...warehouseStorage, ...inventoryStorage, ...ordersStorage };
import { requirePermission, requireAnyPermission, type PermissionGrant } from "../../../../routes/middleware";

export const RECEIVING_READ_GRANTS: readonly PermissionGrant[] = [
  ["inventory", "view"],
  ["inventory", "adjust"],
  ["purchasing", "view"],
] as const;

export const DEFAULT_RECEIVING_LIST_LIMIT = 500;
export const MAX_RECEIVING_LIST_LIMIT = 500;
import { requireIdempotency } from "../../../../middleware/idempotency";
import * as notificationService from "../../../notifications/in-app-notifications.api";
import { millsToCents, centsToMills } from "@shared/utils/money";
import { logger } from "../../../../platform/observability/logger";

/**
 * Resolve an incoming (mills?, cents?) pair on a receiving-line request
 * body into a canonical (cents, mills) pair. Mills is authoritative when
 * provided; cents is derived via `millsToCents` (half-up) if not supplied,
 * or validated to match if it is. Mirrors the contract used for PO lines
 * in `purchasing.service.validateCreateWithLinesInput`.
 *
 * Integer math throughout (coding-standards.md Rule #3). Returns the error
 * message as a string so the caller can emit a 400; we don't throw here
 * because this is a thin request-parsing helper, not a domain boundary.
 */
function resolveUnitCostPair(
  millsIn: number | string | null | undefined,
  centsIn: number | string | null | undefined,
): { cents: number | null; mills: number | null; error?: string } {
  const normInt = (v: unknown): number | null | undefined => {
    if (v === undefined) return undefined;
    if (v === null || v === "") return null;
    const n = typeof v === "number" ? v : Number(v);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return NaN as any;
    return n;
  };
  const mills = normInt(millsIn);
  const cents = normInt(centsIn);
  if (Number.isNaN(mills as number) || Number.isNaN(cents as number)) {
    return { cents: null, mills: null, error: "unit_cost_mills/unit_cost must be non-negative integers" };
  }
  // Both undefined: nothing to set.
  if ((mills === undefined || mills === null) && (cents === undefined || cents === null)) {
    return { cents: null, mills: null };
  }
  if (typeof mills === "number" && typeof cents === "number") {
    const expected = millsToCents(mills);
    if (expected !== cents) {
      return {
        cents: null,
        mills: null,
        error: `unit_cost_mills (${mills}) and unit_cost (${cents}) disagree; expected cents=${expected}`,
      };
    }
    return { cents, mills };
  }
  if (typeof mills === "number") {
    return { cents: millsToCents(mills), mills };
  }
  // cents-only (legacy caller).
  return { cents: cents as number, mills: centsToMills(cents as number) };
}

function notifyPosted(req: Request, id: number, result: PostedDelivery) {
  notificationService.notify("po_received", {
    title: `Receiving Complete: ${result.order?.receiptNumber || `#${id}`}`,
    message: result.unitsReceived ? `${result.unitsReceived} units received` : undefined,
    data: { receivingOrderId: id },
  }).catch((error: unknown) => logger.warn("procurement.receiving_routes", {
    message: "Receipt notification failed", receivingOrderId: id, error,
  }));
  const { replenishment: rcvReplen, picking: rcvPicking } = req.app.locals.services;
  if (rcvReplen && result.putawayLocationIds?.length && typeof rcvReplen.checkReplenForLocation === "function") {
    for (const locId of result.putawayLocationIds) {
      rcvReplen.checkReplenForLocation(locId).catch((err: unknown) =>
        logger.warn("procurement.receiving_routes", { message: `[Replen] Post-receiving check failed for loc ${locId}:`, error: err }),
      );
    }
  }
  if (
    rcvReplen &&
    typeof rcvReplen.reevaluateReplenForProduct === "function" &&
    Array.isArray(result.expressPutawayProductIds)
  ) {
    for (const productId of result.expressPutawayProductIds) {
      rcvReplen.reevaluateReplenForProduct(productId).catch((err: unknown) =>
        logger.warn("procurement.receiving_routes", { message: `[Replen] Post-receiving reevaluate failed for product ${productId}:`, error: err }),
      );
    }
  }
  if (
    rcvPicking &&
    typeof rcvPicking.wakeShortedExceptionOrdersForVariant === "function" &&
    Array.isArray(result.expressPutawayVariantIds)
  ) {
    for (const variantId of result.expressPutawayVariantIds) {
      rcvPicking.wakeShortedExceptionOrdersForVariant(variantId, "receive_express").catch((err: unknown) =>
        logger.warn("procurement.receiving_routes", { message: `[Picking] Post-receiving order wakeup failed for variant ${variantId}:`, error: err }),
      );
    }
  }
}

export function registerReceivingRoutes(app: Express) {
  registerDockPostingRoutes(app, notifyPosted);
  const requireReceivingRead = requireAnyPermission(...RECEIVING_READ_GRANTS);
  registerReceivingEntryRoutes(app);
  registerReceivingQuarantineRoutes(app);
  registerReceiptReversalRoutes(app);
  // ===== RECEIVING ORDERS API =====

  app.get("/api/receiving", requireReceivingRead, async (req, res) => {
    try {
      const status = req.query.status as string | undefined;
      const hasPagination = req.query.limit !== undefined || req.query.offset !== undefined;
      const parsedLimit = req.query.limit !== undefined ? parseInt(String(req.query.limit), 10) : DEFAULT_RECEIVING_LIST_LIMIT;
      const parsedOffset = req.query.offset !== undefined ? parseInt(String(req.query.offset), 10) : 0;
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, MAX_RECEIVING_LIST_LIMIT)
        : DEFAULT_RECEIVING_LIST_LIMIT;
      const offset = Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;

      const rawOrders = status
        ? hasPagination
          ? await storage.getReceivingOrdersByStatus(status, { limit, offset })
          : await storage.getReceivingOrdersByStatus(status)
        : hasPagination
          ? await storage.getAllReceivingOrders({ limit, offset })
          : await storage.getAllReceivingOrders();
      const orders = rawOrders.slice(0, limit);

      // Enrich with vendor info (batch-fetch distinct vendorIds when supported)
      const vendorIds = Array.from(
        new Set(orders.map(o => o.vendorId).filter((id): id is number => typeof id === "number" && id > 0)),
      );
      const vendors =
        typeof (storage as any).getVendorsByIds === "function"
          ? vendorIds.length > 0
            ? await (storage as any).getVendorsByIds(vendorIds)
            : []
          : await storage.getAllVendors();
      const vendorMap = new Map(vendors.map((v: any) => [v.id, v]));

      const enriched = orders.map(order => ({
        ...order,
        vendor: order.vendorId ? vendorMap.get(order.vendorId) : null,
      }));

      res.json(enriched);
    } catch (error) {
      logger.error("procurement.receiving_routes", { message: "Error fetching receiving orders:", error: error });
      res.status(500).json({ error: "Failed to fetch receiving orders" });
    }
  });

  app.get("/api/receiving/putaway-queue", requireReceivingRead, async (req, res) => {
    try {
      const { putaway: putawayService } = req.app.locals.services;
      if (!putawayService) {
        return res.status(503).json({ error: "Putaway service is unavailable" });
      }
      const warehouseIdRaw = req.query.warehouseId;
      let warehouseId: number | null = null;
      if (warehouseIdRaw !== undefined && warehouseIdRaw !== "" && warehouseIdRaw !== "all") {
        if (typeof warehouseIdRaw !== "string" || !/^[1-9]\d*$/.test(warehouseIdRaw) || Number(warehouseIdRaw) > 2_147_483_647) {
          return res.status(400).json({ error: "Choose a valid warehouse." });
        }
        warehouseId = Number(warehouseIdRaw);
      }
      const items = await putawayService.listPendingPutawayQueue(warehouseId);
      res.json(items);
    } catch (error: any) {
      if (error?.statusCode) return res.status(error.statusCode).json({ error: error.message, ...error.details });
      logger.error("procurement.receiving_routes", { message: "Error fetching putaway queue:", error });
      res.status(500).json({ error: "Failed to fetch putaway queue" });
    }
  });

  app.get("/api/receiving/:id", requireReceivingRead, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      logger.info("procurement.receiving_routes", { message: "[RECEIVING] Fetching order id:", detail: id });

      const order = await storage.getReceivingOrderById(id);
      logger.info("procurement.receiving_routes", { message: "[RECEIVING] Order found:", detail: order ? "yes" : "no" });

      if (!order) {
        return res.status(404).json({ error: "Receiving order not found" });
      }

      const lines = await storage.getReceivingLines(id);
      const owners = order.inboundShipmentId && order.purchaseOrderId == null
        ? await req.app.locals.services.receiving.receiptLineOwners(lines) : null;
      logger.info("procurement.receiving_routes", { message: "[RECEIVING] Lines count:", detail: lines.length });

      const vendor = order.vendorId ? await storage.getVendorById(order.vendorId) : null;
      logger.info("procurement.receiving_routes", { message: "[RECEIVING] Vendor:", detail: vendor ? vendor.name : "none" });

      const capabilities = await req.app.locals.services.receiptReversal.getReturnReversalCapabilities(id);
      const enrichedLines = lines.map(line => {
        const reversalCapability = capabilities.lines.get(line.id);
        if (!reversalCapability) throw new Error("Receipt lines changed while loading return history; reload the receipt");
        const owner = line.purchaseOrderLineId == null ? undefined : owners?.get(line.purchaseOrderLineId);
        return { ...withReceivingUnitVersion(line), reversalCapability,
          purchaseOrderId: owner?.purchaseOrderId ?? order.purchaseOrderId ?? null,
          poNumber: owner?.poNumber ?? order.poNumber ?? null };
      });
      res.json({ ...order, lines: enrichedLines, vendor, reversalCapability: capabilities.order });
    } catch (error: any) {
      logger.error("procurement.receiving_routes", { message: "[RECEIVING] Error fetching receiving order:", error: error?.message || error });
      logger.error("procurement.receiving_routes", { message: "[RECEIVING] Stack:", error: error?.stack });
      res.status(500).json({ error: "Failed to fetch receiving order", details: error?.message });
    }
  });

  app.patch("/api/receiving/:id", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { receiving: rcvService } = req.app.locals.services;
      const order = await rcvService.updateOrderDetails(id, req.body ?? {}, req.session.user?.id || null);
      if (!order) {
        return res.status(404).json({ error: "Receiving order not found" });
      }
      res.json(order);
    } catch (error: any) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message, ...error.details });
      logger.error("procurement.receiving_routes", { message: "Error updating receiving order:", error: error });
      res.status(500).json({ error: "Failed to update receiving order" });
    }
  });

  app.delete("/api/receiving/:id", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { receiving: rcvService } = req.app.locals.services;
      const deleted = await rcvService.deleteOrder(id, req.session.user?.id);
      if (!deleted) {
        return res.status(404).json({ error: "Receiving order not found" });
      }
      res.json({ success: true });
    } catch (error: any) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message, ...error.details });
      logger.error("procurement.receiving_routes", { message: "Error deleting receiving order:", error: error });
      res.status(500).json({ error: "Failed to delete receiving order" });
    }
  });

  app.post("/api/receiving/:id/open", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { receiving: rcvService } = req.app.locals.services;
      const result = await rcvService.open(parseInt(req.params.id), req.session.user?.id || null);
      res.json(result);
    } catch (error: any) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
      logger.error("procurement.receiving_routes", { message: "Error opening receiving order:", error: error });
      res.status(500).json({ error: "Failed to open receiving order" });
    }
  });

  // Close/complete a receiving order - updates inventory
  app.post("/api/receiving/:id/retry-costs", requirePermission("purchasing", "approve"), requireIdempotency(), async (req, res) => {
    try {
      const { receiving: rcvService } = req.app.locals.services;
      const result = await rcvService.retryCosts(Number(req.params.id), req.session.user?.id || null);
      res.json(result);
    } catch (error) {
      if (error instanceof ReceivingError) return res.status(error.statusCode).json({ error: error.message, details: error.details });
      logger.error("procurement.receiving_routes", { message: "[Receiving] Cost retry failed", error: error });
      res.status(500).json({ error: "Unable to retry receipt costs" });
    }
  });

  app.post("/api/receiving/:id/close", requirePermission("inventory", "adjust"), requireIdempotency(), async (req, res) => {
    try {
      const { receiving: rcvService } = req.app.locals.services;
      const id = Number(req.params.id);
      const options = receiptCloseOptions.safeParse(req.body === undefined ? {} : req.body);
      if (!/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(id) || id > 2_147_483_647 || !options.success) {
        return res.status(400).json({ code: "INVALID_RECEIPT_CLOSE", error: "Review the receipt and its confirmation before closing." });
      }
      const result = await rcvService.close(id, req.session.user?.id || null, options.data);
      if (result.replayed) return res.json(result);
      notifyPosted(req, id, result);
      res.json(result);
    } catch (error: any) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message, ...error.details });
      logger.error("procurement.receiving_routes", { message: "Error closing receiving order:", error: error });
      res.status(500).json({ error: "Failed to close receiving order" });
    }
  });

  // ===== RECEIVING LINES API =====

  app.get("/api/receiving/:orderId/lines", requireReceivingRead, async (req, res) => {
    try {
      const orderId = parseInt(req.params.orderId);
      const lines = await storage.getReceivingLines(orderId);
      res.json(lines.map(withReceivingUnitVersion));
    } catch (error) {
      logger.error("procurement.receiving_routes", { message: "Error fetching receiving lines:", error: error });
      res.status(500).json({ error: "Failed to fetch receiving lines" });
    }
  });

  app.patch("/api/receiving/lines/:lineId", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const lineId = parseInt(req.params.lineId);
      const updates = { ...req.body } as Record<string, any>;

      // Mills-aware cost update: if the caller sent unit_cost_mills (snake)
      // or unitCostMills (camel), treat mills as authoritative and stamp
      // the cents mirror. If the caller sent ONLY cents, derive mills. If
      // both are provided and disagree, reject.
      const hasAnyCost =
        updates.unitCost !== undefined ||
        updates.unitCostMills !== undefined ||
        updates.unit_cost_mills !== undefined;
      if (hasAnyCost) {
        const millsIn = updates.unit_cost_mills ?? updates.unitCostMills;
        const resolved = resolveUnitCostPair(millsIn, updates.unitCost);
        if (resolved.error) {
          return res.status(400).json({ error: resolved.error });
        }
        // Delete the snake_case key so Drizzle doesn't see an unknown field,
        // then normalize to camelCase the schema expects.
        delete updates.unit_cost_mills;
        updates.unitCost = resolved.cents ?? null;
        updates.unitCostMills = resolved.mills ?? null;
      }

      const { receiving: rcvService } = req.app.locals.services;
      const line = await rcvService.updateLine(lineId, updates, req.session.user?.id ?? null);
      if (!line) {
        return res.status(404).json({ error: "Receiving line not found" });
      }
      res.json(line);
    } catch (error: any) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message, ...error.details });
      logger.error("procurement.receiving_routes", { message: "Error updating receiving line:", error: error });
      res.status(500).json({ error: "Failed to update receiving line" });
    }
  });

  app.post("/api/receiving/lines/:lineId/split", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const lineId = parseInt(req.params.lineId, 10);
      const { receiving: rcvService } = req.app.locals.services;
      const result = await rcvService.splitLine(lineId, req.body ?? {}, req.session.user?.id ?? null);
      res.json(result);
    } catch (error: any) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message, ...error.details });
      logger.error("procurement.receiving_routes", { message: "Error splitting receiving line:", error });
      res.status(500).json({ error: "Failed to split receiving line" });
    }
  });

  // A previous client may already have moved stock. Never forward or replay
  // its request against the versioned transfer writer.
  app.post("/api/receiving/lines/:lineId/putaway", requirePermission("inventory", "adjust"), (_req, res) => {
    res.status(410).json({
      code: "PUTAWAY_CLIENT_OUTDATED",
      error: "Reload Receiving and check the transfer history before moving any stock. This version of putaway is retired.",
    });
  });

  app.post(PUTAWAY_COMMAND_ROUTE, requirePermission("inventory", "adjust"), async (req, res) => {
    let identity: Pick<PutawayCommand, "commandKey" | "taskVersion"> | undefined;
    try {
      const { putaway } = req.app.locals.services;
      if (!putaway) return res.status(503).json({ error: "Putaway service is unavailable" });
      const userId = req.session.user?.id;
      if (!userId) return res.status(401).json({ error: "Sign in to move stock." });
      const body = putawayBody.safeParse(req.body);
      const headerKey = req.header("Idempotency-Key")?.trim();
      if (!body.success || !/^[1-9]\d*$/.test(req.params.lineId) ||
          (headerKey !== undefined && body.data.commandKey !== undefined && headerKey !== body.data.commandKey)) {
        return res.status(400).json({ code: "INVALID_PUTAWAY_COMMAND", error: "Refresh and review the dock, quantity and destination." });
      }
      const command = putawayCommand.safeParse({
        ...body.data, receivingLineId: Number(req.params.lineId), commandKey: headerKey ?? body.data.commandKey,
      });
      if (!command.success) {
        return res.status(400).json({ code: "INVALID_PUTAWAY_COMMAND", error: "A valid line and command key are required." });
      }
      identity = { commandKey: command.data.commandKey, taskVersion: command.data.taskVersion };
      res.json(await putaway.executeLinePutaway({ ...command.data, userId }));
    } catch (error) {
      if (error instanceof PutawayError && error.statusCode === 409 && identity) {
        const conflict = putawayConflict.safeParse({ error: error.message, ...error.details, ...identity });
        if (conflict.success) return res.status(409).json(conflict.data);
      } else if (error instanceof PutawayError && error.statusCode < 500) {
        return res.status(error.statusCode).json({ error: error.message, ...error.details });
      }
      logger.error("procurement.receiving_routes", { message: "Error executing line putaway", error });
      res.status(500).json({ code: "PUTAWAY_UNCONFIRMED", error: "Could not confirm the transfer. Retry the same command." });
    }
  });

  // Create a catalog variant; linking the receipt requires explicit unit confirmation.
  // Uses the same SKU pattern as Shopify sync: BASE-SKU-[P|B|C]###
  app.post("/api/receiving/lines/:lineId/create-variant", requirePermission("inventory", "create"), async (req, res) => {
    try {
      const { receiving: rcvService } = req.app.locals.services;
      const result = await rcvService.createVariantFromLine(parseInt(req.params.lineId));
      res.json(result);
    } catch (error: any) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
      logger.error("procurement.receiving_routes", { message: "Error creating variant from receiving line:", error: error });
      res.status(500).json({ error: "Failed to create variant" });
    }
  });

  // Bulk complete all lines in a receiving order
  app.post("/api/receiving/:orderId/complete-all", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { receiving: rcvService } = req.app.locals.services;
      const result = await rcvService.completeAllLines(parseInt(req.params.orderId), req.body, req.session.user?.id ?? null);
      res.json(result);
    } catch (error: any) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message, ...error.details });
      logger.error("procurement.receiving_routes", { message: "Error completing all lines:", error: error });
      res.status(500).json({ error: "Failed to complete all lines" });
    }
  });

  app.delete("/api/receiving/lines/:lineId", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const lineId = receivingPathId.safeParse(req.params.lineId);
      if (!lineId.success) return res.status(400).json({ code: "RECEIVING_LINE_ID_INVALID", error: "Choose a valid receiving line." });
      const { receiving: rcvService } = req.app.locals.services;
      await rcvService.deleteLine(lineId.data);
      res.json({ success: true });
    } catch (error: any) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message, ...error.details });
      logger.error("procurement.receiving_routes", { message: "Error deleting receiving line:", error: error });
      res.status(500).json({ error: "Failed to delete receiving line" });
    }
  });

  // Bulk add lines from CSV for initial inventory load
  app.post("/api/receiving/:orderId/lines/bulk", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { receiving: rcvService } = req.app.locals.services;
      const result = await rcvService.bulkImportLines(
        parseInt(req.params.orderId),
        req.body.lines,
        req.session?.user?.id || null,
      );
      res.status(201).json(result);
    } catch (error: any) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message, ...error.details });
      logger.error("procurement.receiving_routes", { message: "Error bulk creating receiving lines:", error: error });
      res.status(500).json({ error: "Failed to create receiving lines" });
    }
  });

  // Discard a draft receiving order (no inventory side-effects).
  //
  // Validates status=draft and no received qty before atomically deleting the
  // order + its lines and writing an audit row on the linked PO (Rule #8).
  // Idempotent: calling twice on a non-existent id returns 404 on the second
  // call (the order is already gone).
  app.delete("/api/receiving-orders/:id/discard", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { receiving: rcvService } = req.app.locals.services;
      await rcvService.discardDraftReceivingOrder(
        Number(req.params.id),
        req.session.user?.id,
      );
      res.json({ success: true });
    } catch (error: any) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message, ...error.details });
      logger.error("procurement.receiving_routes", { message: "[Receiving] Error discarding draft receiving order:", error: error });
      res.status(500).json({ error: "Failed to discard receiving order" });
    }
  });

  app.post("/api/receiving-orders/:id/void-zero-post", requirePermission("inventory", "adjust"), async (req, res) => {
    try {
      const { receiving: rcvService } = req.app.locals.services;
      const result = await rcvService.voidZeroPostClosedReceivingOrder(
        Number(req.params.id),
        req.session.user?.id,
      );
      res.json(result);
    } catch (error: any) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message, ...error.details });
      logger.error("procurement.receiving_routes", { message: "[Receiving] Error voiding zero-post closed receiving order:", error: error });
      res.status(500).json({ error: "Failed to void zero-post receiving order" });
    }
  });

  // Immutable reversal history; writes use the durable reversal command routes.
  app.get(
    "/api/procurement/receiving-orders/:id/reversals",
    requireReceivingRead,
    async (req, res) => {
      try {
        const { receiptReversal } = req.app.locals.services;
        const reversals = await receiptReversal.getReversalsForOrder(Number(req.params.id));
        res.json(reversals);
      } catch (error: any) {
        logger.error("procurement.receiving_routes", { message: "[Receiving] Error fetching reversals:", error: error });
        res.status(500).json({ error: "Failed to fetch reversals" });
      }
    },
  );

  // Receive-time validation warnings (Spec D, Part 2). Preview for the
  // receive UI; the close path persists the same warnings as PO exceptions.
  app.get(
    "/api/procurement/receiving-orders/:id/validation-warnings",
    requireReceivingRead,
    async (req, res) => {
      try {
        const { receiveValidation } = req.app.locals.services;
        const warnings = await receiveValidation.evaluateOrder(Number(req.params.id));
        res.json(warnings);
      } catch (error: any) {
        logger.error("procurement.receiving_routes", { message: "[Receiving] Error evaluating validation warnings:", error: error });
        res.status(500).json({ error: "Failed to evaluate validation warnings" });
      }
    },
  );
}
