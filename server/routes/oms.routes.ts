import { requireAuth, requirePermission } from "./middleware";
import { limitPageRead } from "../platform/http/page-read-limit";
import { numberedPageQuerySchema } from "../platform/http/page-query";
/**
 * OMS API Routes
 *
 * Unified order management endpoints.
 */

import type { Express, Request, Response } from "express";
import type { OmsService } from "../modules/oms/channel-order-intake.api";
import {
  type ShipStationService,
  adoptShipStationUnmappedPhysicalAsReship,
  getShipStationUnmappedPhysicalPreview,
  resolveShipStationUnmappedPhysicalAsProviderEcho,
  resolveShipStationUnmappedPhysicalAsReturnLabel,
  resolveShipStationUnmappedPhysicalAsVoidedLabel,
} from "../modules/oms/shipstation-execution.api";
import { sql } from "drizzle-orm";
import { db } from "../db";
import {
  getOmsOpsHealth,
  getFlowWaterfall,
  getFlowBucketSamples,
  getFlowTrace,
  getWmsShipmentReviewTrace,
  remediateOmsFlowIssue,
  type OmsFlowReconciliationDependencies,
  createHistoricalOrderLineIdentityRepairService,
  HistoricalIdentityRepairError,
} from "../modules/oms/operations-observability.api";
import {
  enqueueWebhookInboxReplay,
  requeueDeadWebhookRetry,
} from "../modules/oms/webhook-retry.api";
import { hasPermission } from "../modules/identity";
import {
  CHANNEL_FULFILLMENT_REVIEW_RETRY,
  ChannelFulfillmentReviewRetryError,
  CHANNEL_FULFILLMENT_RECEIPT_RETRY,
  ChannelFulfillmentReceiptRetryError,
} from "../modules/oms/channel-fulfillment-authority.api";
import { pushShipmentThroughEngine } from "../modules/orders/shipment-rollup-and-context.api";
import {
  fromEngineRef,
  type ShippingEngine,
} from "../modules/shipping/engine-and-reconcile.api";
import { logger } from "../platform/observability/logger";

const AUDIT_USER_OPERATOR_PREFIX = "user:";
const MAX_AUDIT_OPERATOR_LENGTH = 120;
const MAX_AUDIT_USER_ID_LENGTH = MAX_AUDIT_OPERATOR_LENGTH - AUDIT_USER_OPERATOR_PREFIX.length;

function stableAuditUserId(rawUserId: unknown): string | null {
  if (typeof rawUserId === "number") {
    return Number.isSafeInteger(rawUserId) && rawUserId > 0 ? String(rawUserId) : null;
  }
  if (typeof rawUserId !== "string") return null;
  const userId = rawUserId.trim();
  if (userId.length === 0 || userId.length > MAX_AUDIT_USER_ID_LENGTH) return null;
  return /^[^\u0000-\u001f\u007f]+$/.test(userId) ? userId : null;
}

export function registerOmsRoutes(app: Express) {
  const getOms = (req: Request): OmsService => (req.app.locals.services as any).oms;
  const getShippingEngine = (req: Request): ShippingEngine | null =>
    (req.app.locals.services as any).shippingEngine || null;
  const getShipStation = (req: Request): ShipStationService | null =>
    (req.app.locals.services as any).shipStation || null;
  const getFlowReconciliationDependencies = (
    req: Request,
  ): OmsFlowReconciliationDependencies => {
    const services = req.app.locals.services as any;
    if (!services?.channelFulfillmentAuthority) {
      throw new Error("Canonical fulfillment authority is unavailable");
    }
    return {
      reservation: services.reservation ?? null,
      fulfillmentAuthority: services.channelFulfillmentAuthority,
      reviewRetry: services.channelFulfillmentReviewRetry,
      receiptRetry: services.channelFulfillmentReceiptRetry,
    };
  };
  const getHistoricalIdentityRepair = (req: Request) => {
    const reservation = (req.app.locals.services as any)?.reservation;
    if (!reservation?.reconcileOrderDemand) {
      throw new HistoricalIdentityRepairError(
        "REPAIR_CLAIM_OWNER_UNAVAILABLE",
        "Canonical inventory claim owner is unavailable",
        503,
      );
    }
    return createHistoricalOrderLineIdentityRepairService(db, reservation);
  };
  const sendHistoricalIdentityRepairError = (
    res: Response,
    error: unknown,
    fallback: string,
  ) => {
    if (error instanceof HistoricalIdentityRepairError) {
      res.status(error.status).json({ error: error.message, code: error.code, context: error.context });
      return;
    }
    res.status(500).json({ error: fallback, code: "REPAIR_UNEXPECTED_ERROR" });
  };

  // -----------------------------------------------------------------------
  // GET /api/oms/orders/stats — summary stats (must be before :id route)
  // -----------------------------------------------------------------------
  app.get("/api/oms/orders/stats", requireAuth, async (req: Request, res: Response) => {
    try {
      const stats = await getOms(req).getStats();
      res.json(stats);
    } catch (err: any) {
      logger.error("routes.oms_routes", { message: "[OMS Routes] Stats error:", error: err });
      res.status(500).json({ error: err.message });
    }
  });

  // -----------------------------------------------------------------------
  // GET /api/oms/ops/health — OMS/WMS/Shipping exception visibility
  // -----------------------------------------------------------------------
  app.get("/api/oms/ops/health", requireAuth, async (_req: Request, res: Response) => {
    try {
      res.json(await getOmsOpsHealth(db));
    } catch (err: any) {
      logger.error("routes.oms_routes", { message: "[OMS Routes] Ops health error:", error: err });
      res.status(500).json({ error: err.message });
    }
  });

  // Deploying these routes is inert. A triage operator must first review the
  // exact source/catalog/WMS evidence hash, then submit that hash to apply one
  // order atomically. The apply path resumes its canonical claim handoff by a
  // durable idempotency key; it is not a startup backfill.
  app.get(
    "/api/oms/ops/historical-line-identity-repair/:omsOrderId/preview",
    requirePermission("operations", "triage"),
    async (req: Request, res: Response) => {
      try {
        res.setHeader("Cache-Control", "private, no-store");
        res.json(await getHistoricalIdentityRepair(req).preview(Number(req.params.omsOrderId)));
      } catch (error) {
        logger.error("routes.oms_routes", { message: "[OMS Routes] Historical line identity repair preview failed", error: error });
        sendHistoricalIdentityRepairError(res, error, "Failed to preview historical line identity repair");
      }
    },
  );

  app.post(
    "/api/oms/ops/historical-line-identity-repair/:omsOrderId/apply",
    requirePermission("operations", "triage"),
    async (req: Request, res: Response) => {
      try {
        const userId = stableAuditUserId(req.session.user?.id);
        if (!userId) {
          throw new HistoricalIdentityRepairError(
            "REPAIR_OPERATOR_REQUIRED",
            "An authenticated operator is required",
            403,
          );
        }
        res.setHeader("Cache-Control", "private, no-store");
        res.json(await getHistoricalIdentityRepair(req).apply(
          Number(req.params.omsOrderId),
          req.body,
          { operator: `${AUDIT_USER_OPERATOR_PREFIX}${userId}`, userId },
        ));
      } catch (error) {
        logger.error("routes.oms_routes", { message: "[OMS Routes] Historical line identity repair apply failed", error: error });
        sendHistoricalIdentityRepairError(res, error, "Failed to apply historical line identity repair");
      }
    },
  );

  // -----------------------------------------------------------------------
  // GET /api/oms/ops/flow-waterfall — funnel view of where orders diverge
  // (read-only: throughput + open-exception buckets, tagged by funnel stage)
  // -----------------------------------------------------------------------
  app.get("/api/oms/ops/flow-waterfall", requireAuth, async (req: Request, res: Response) => {
    try {
      const requested = Number(req.query.windowDays);
      const windowDays =
        Number.isFinite(requested) && requested > 0
          ? Math.min(365, Math.floor(requested))
          : undefined;
      res.json(await getFlowWaterfall(db, { windowDays }));
    } catch (err: any) {
      logger.error("routes.oms_routes", { message: "[OMS Routes] Flow waterfall error:", error: err });
      res.status(500).json({ error: err.message });
    }
  });

  // -----------------------------------------------------------------------
  // GET /api/oms/ops/flow-bucket/:code — on-demand drill-down rows for one
  // exception bucket (read-only, single connection, LIMIT 50)
  // -----------------------------------------------------------------------
  app.get("/api/oms/ops/flow-bucket/:code", requireAuth, async (req: Request, res: Response) => {
    try {
      const code = String(req.params.code ?? "").trim();
      const requested = Number(req.query.windowDays);
      const windowDays =
        Number.isFinite(requested) && requested > 0
          ? Math.min(365, Math.floor(requested))
          : undefined;
      res.setHeader("Cache-Control", "private, no-store");
      res.json(await getFlowBucketSamples(db, code, { windowDays }));
    } catch (err: any) {
      logger.error("routes.oms_routes", { message: "[OMS Routes] Flow bucket error:", error: err });
      res.status(500).json({ error: err.message });
    }
  });

  app.get(
    "/api/oms/ops/shipstation-unmapped/preview",
    requireAuth,
    async (req: Request, res: Response) => {
      try {
        const shipStation = getShipStation(req);
        if (!shipStation) {
          res.status(503).json({ error: "ShipStation service is unavailable" });
          return;
        }
        res.setHeader("Cache-Control", "private, no-store");
        res.json(await getShipStationUnmappedPhysicalPreview(db, shipStation, {
          exceptionId: req.query.exceptionId == null ? undefined : Number(req.query.exceptionId),
          shipmentId: req.query.shipmentId == null ? undefined : Number(req.query.shipmentId),
        }));
      } catch (err: any) {
        logger.error("routes.oms_routes", { message: "[OMS Routes] ShipStation unmapped preview error:", error: err });
        const message = err?.message || "Failed to load ShipStation remediation evidence";
        const status = /positive integer|exactly one|required/i.test(message)
          ? 400
          : /not found/i.test(message)
            ? 404
            : /unavailable/i.test(message)
              ? 503
              : 409;
        res.status(status).json({ error: message });
      }
    },
  );

  app.post(
    "/api/oms/ops/shipstation-unmapped/resolve-return-label",
    requirePermission("operations", "triage"),
    async (req: Request, res: Response) => {
      try {
        const shipStation = getShipStation(req);
        if (!shipStation) {
          res.status(503).json({ error: "ShipStation service is unavailable" });
          return;
        }
        const operator =
          req.session.user?.username ||
          req.session.user?.displayName ||
          String(req.session.user?.id || "unknown");
        res.json(await resolveShipStationUnmappedPhysicalAsReturnLabel(
          db,
          shipStation,
          {
            exceptionId: req.body?.exceptionId,
            shipmentId: req.body?.shipmentId,
            operator,
            notes: req.body?.notes,
          },
        ));
      } catch (err: any) {
        logger.error("routes.oms_routes", { message: "[OMS Routes] ShipStation return-label resolution error:", error: err });
        const message = err?.message || "Failed to resolve ShipStation return label";
        const status = /positive integer|exactly one|required/i.test(message)
          ? 400
          : /permission denied/i.test(message)
            ? 403
            : /unavailable/i.test(message)
              ? 503
              : 409;
        res.status(status).json({ error: message });
      }
    },
  );

  app.post(
    "/api/oms/ops/shipstation-unmapped/resolve-voided-label",
    requirePermission("operations", "triage"),
    async (req: Request, res: Response) => {
      try {
        const shipStation = getShipStation(req);
        if (!shipStation) {
          res.status(503).json({ error: "ShipStation service is unavailable" });
          return;
        }
        const operator =
          req.session.user?.username ||
          req.session.user?.displayName ||
          String(req.session.user?.id || "unknown");
        res.json(await resolveShipStationUnmappedPhysicalAsVoidedLabel(
          db,
          shipStation,
          {
            exceptionId: req.body?.exceptionId,
            shipmentId: req.body?.shipmentId,
            notes: req.body?.notes,
            operator,
          },
        ));
      } catch (err: any) {
        logger.error("routes.oms_routes", { message: "[OMS Routes] ShipStation voided-label resolution error:", error: err });
        const message = err?.message || "Failed to resolve ShipStation voided label";
        const status = /positive integer|exactly one|required|does not report/i.test(message)
          ? 400
          : /not found/i.test(message)
            ? 404
            : /unavailable/i.test(message)
              ? 503
              : 409;
        res.status(status).json({ error: message });
      }
    },
  );

  app.post(
    "/api/oms/ops/shipstation-unmapped/resolve-provider-echo",
    requirePermission("operations", "triage"),
    async (req: Request, res: Response) => {
      try {
        const shipStation = getShipStation(req);
        if (!shipStation) {
          res.status(503).json({ error: "ShipStation service is unavailable" });
          return;
        }
        const operator =
          req.session.user?.username ||
          req.session.user?.displayName ||
          String(req.session.user?.id || "unknown");
        res.json(await resolveShipStationUnmappedPhysicalAsProviderEcho(
          db,
          shipStation,
          {
            exceptionId: req.body?.exceptionId,
            shipmentId: req.body?.shipmentId,
            notes: req.body?.notes,
            operator,
          },
        ));
      } catch (err: any) {
        logger.error("routes.oms_routes", { message: "[OMS Routes] ShipStation provider-echo resolution error:", error: err });
        const message = err?.message || "Failed to link ShipStation provider evidence";
        const status = /positive integer|exactly one|required|not proven|provider record/i.test(message)
          ? 400
          : /not found/i.test(message)
            ? 404
            : /unavailable/i.test(message)
              ? 503
              : 409;
        res.status(status).json({ error: message });
      }
    },
  );

  app.post(
    "/api/oms/ops/shipstation-unmapped/adopt-reship",
    requirePermission("operations", "triage"),
    async (req: Request, res: Response) => {
      try {
        const shipStation = getShipStation(req);
        if (!shipStation) {
          res.status(503).json({ error: "ShipStation service is unavailable" });
          return;
        }
        const userId = req.session.user?.id;
        if (!userId || !(await hasPermission(userId, "inventory", "adjust"))) {
          res.status(403).json({ error: "Permission denied: inventory:adjust" });
          return;
        }
        const operator =
          req.session.user?.username ||
          req.session.user?.displayName ||
          String(req.session.user?.id || "unknown");
        res.json(await adoptShipStationUnmappedPhysicalAsReship(db, shipStation, {
          exceptionId: req.body?.exceptionId,
          shipmentId: req.body?.shipmentId,
          originalShipmentId: req.body?.originalShipmentId,
          reason: req.body?.reason,
          notes: req.body?.notes,
          contentsAuthority: req.body?.contentsAuthority,
          lineMappings: req.body?.lineMappings,
          operator,
        }, getFlowReconciliationDependencies(req).fulfillmentAuthority));
      } catch (err: any) {
        logger.error("routes.oms_routes", { message: "[OMS Routes] ShipStation reship adoption error:", error: err });
        const message = err?.message || "Failed to adopt ShipStation reship";
        const status = /positive integer|exactly one|required|valid|must be|must equal|confirm at least one|operator-confirmed|actual contents|does not match/i.test(message)
          ? 400
          : /not found/i.test(message)
            ? 404
            : /unavailable/i.test(message)
              ? 503
              : 409;
        res.status(status).json({ error: message });
      }
    },
  );

  // -----------------------------------------------------------------------
  // GET /api/oms/ops/flow-trace?ref=<order number|id> — per-order life story
  // (read-only: cross-system trace + computed stage ladder + raw timeline)
  // -----------------------------------------------------------------------
  app.get("/api/oms/ops/flow-trace/:ref", requireAuth, async (req: Request, res: Response) => {
    try {
      const ref = String(req.params.ref ?? "").trim();
      if (!ref) {
        res.status(400).json({ error: "ref path param required" });
        return;
      }
      res.json(await getFlowTrace(db, ref));
    } catch (err: any) {
      logger.error("routes.oms_routes", { message: "[OMS Routes] Flow trace error:", error: err });
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/oms/ops/wms-orders/:id/shipment-review", requireAuth,
    requirePermission("operations", "view"), requirePermission("operations", "view_technical"), requirePermission("orders", "view"),
    requirePermission("shipments", "view"), limitPageRead(async (req: Request, res: Response) => {
      const id = Number(req.params.id);
      if (!/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(id))
        return res.status(400).json({ error: "Invalid WMS order ID" });
      try { return res.json(await getWmsShipmentReviewTrace(db, id)); }
      catch (error) {
        logger.error("routes.oms_routes", { message: "WMS shipment review trace failed", orderId: id, error });
        return res.status(500).json({ error: "Shipment review evidence unavailable" });
      }
    }),
  );

  app.post(
    "/api/oms/ops/webhook-inbox/:id/replay",
    requirePermission("operations", "triage"),
    async (req: Request, res: Response) => {
      try {
        const id = Number(req.params.id);
        const operator =
          req.session.user?.username ||
          req.session.user?.displayName ||
          String(req.session.user?.id || "unknown");
        const result = await enqueueWebhookInboxReplay(db, id, operator);
        res.json(result);
      } catch (err: any) {
        logger.error("routes.oms_routes", { message: "[OMS Routes] Webhook inbox replay error:", error: err });
        const message = err?.message || "Failed to queue webhook replay";
        const status = /positive integer/i.test(message)
          ? 400
          : /not found/i.test(message)
            ? 404
            : /already succeeded|not a replayable/i.test(message)
              ? 409
              : 500;
        res.status(status).json({ error: message });
      }
    },
  );

  app.post(
    "/api/oms/ops/webhook-retry/:id/requeue",
    requirePermission("operations", "triage"),
    async (req: Request, res: Response) => {
      try {
        const id = Number(req.params.id);
        const operator =
          req.session.user?.username ||
          req.session.user?.displayName ||
          String(req.session.user?.id || "unknown");
        const result = await requeueDeadWebhookRetry(db, id, operator);
        res.json(result);
      } catch (err: any) {
        logger.error("routes.oms_routes", { message: "[OMS Routes] Webhook retry requeue error:", error: err });
        const message = err?.message || "Failed to requeue webhook retry";
        const status = /positive integer/i.test(message)
          ? 400
          : /not found/i.test(message)
            ? 404
            : /not dead-lettered/i.test(message)
              ? 409
              : 500;
        res.status(status).json({ error: message });
      }
    },
  );

  app.post(
    "/api/oms/ops/reconciliation/remediate",
    requirePermission("operations", "triage"),
    async (req: Request, res: Response) => {
      try {
        const code = String(req.body?.code || "");
        const userId = stableAuditUserId(req.session.user?.id);
        if (!userId) {
          if (code === CHANNEL_FULFILLMENT_REVIEW_RETRY) {
            throw new ChannelFulfillmentReviewRetryError(
              "REVIEW_RETRY_ACTOR_REQUIRED", "An authenticated operator is required for reviewed recovery", 403,
            );
          }
          if (code === CHANNEL_FULFILLMENT_RECEIPT_RETRY) {
            throw new ChannelFulfillmentReceiptRetryError(
              "RECEIPT_RETRY_ACTOR_REQUIRED", "An authenticated operator is required for reviewed recovery", 403,
            );
          }
        }
        const operator = code === CHANNEL_FULFILLMENT_REVIEW_RETRY
          || code === CHANNEL_FULFILLMENT_RECEIPT_RETRY
          ? `${AUDIT_USER_OPERATOR_PREFIX}${userId}`
          : (
            req.session.user?.username ||
            req.session.user?.displayName ||
            String(req.session.user?.id || "unknown")
          );
        const result = await remediateOmsFlowIssue(db, {
          code,
          omsOrderId: req.body?.omsOrderId,
          wmsOrderId: req.body?.wmsOrderId,
          shipmentId: req.body?.shipmentId,
          commandId: req.body?.commandId,
          receiptId: req.body?.receiptId,
          previewOnly: req.body?.previewOnly,
          expectedStateFingerprint: req.body?.expectedStateFingerprint,
          notifyCustomer: req.body?.notifyCustomer,
          reason: req.body?.reason,
          operator,
        }, getFlowReconciliationDependencies(req));
        res.json(result);
      } catch (err: any) {
        logger.error("routes.oms_routes", { message: "[OMS Routes] Reconciliation remediation error:", error: err });
        if (err instanceof ChannelFulfillmentReviewRetryError) {
          res.status(err.status).json({ error: err.message, code: err.code, context: err.context });
          return;
        }
        if (err instanceof ChannelFulfillmentReceiptRetryError) {
          res.status(err.status).json({ error: err.message, code: err.code, context: err.context });
          return;
        }
        const message = err?.message || "Failed to remediate OMS flow issue";
        const status = /positive integer/i.test(message)
          ? 400
          : /unsupported|no succeeded Shopify orders\/paid|no longer replayable/i.test(message)
            ? 409
            : 500;
        res.status(status).json({ error: message });
      }
    },
  );

  // -----------------------------------------------------------------------
  // GET /api/oms/orders — list orders with filters
  // -----------------------------------------------------------------------
  app.get("/api/oms/orders", requireAuth, limitPageRead(async (req: Request, res: Response) => {
    try {
      const { channelId, status, search, startDate, endDate } = req.query;
      const pageQuery = numberedPageQuerySchema.safeParse(req.query);
      if (!pageQuery.success) return res.status(400).json({ code: "INVALID_PAGE_QUERY", error: "limit must be 1-200 and page a positive integer within the supported range" });

      const result = await getOms(req).listOrders({
        channelId: channelId ? Number(channelId) : undefined,
        status: status as string | undefined,
        search: search as string | undefined,
        startDate: startDate as string | undefined,
        endDate: endDate as string | undefined,
        ...pageQuery.data,
      });

      res.json(result);
    } catch (err: any) {
      logger.error("routes.oms_routes", { message: "[OMS Routes] List orders error:", error: err });
      res.status(500).json({ error: err.message });
    }
  }));

  // -----------------------------------------------------------------------
  // GET /api/oms/orders/:id/flow-history — optional audit history
  // -----------------------------------------------------------------------
  app.get("/api/oms/orders/:id/flow-history", requireAuth, async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ error: "Order ID must be a positive integer" });
    }

    try {
      const flowHistory = await getOms(req).getOrderFlowHistoryById(id);
      if (!flowHistory) {
        return res.status(404).json({ error: "Order not found" });
      }
      res.json({ flowHistory });
    } catch (err: any) {
      logger.error("routes.oms_routes", { message: "[OMS Routes] Get order flow history error:", code: "OMS_FLOW_HISTORY_UNAVAILABLE", orderId: id, error: err instanceof Error ? err.message : String(err) });
      res.status(500).json({ error: "Order activity history is temporarily unavailable" });
    }
  });

  // -----------------------------------------------------------------------
  // GET /api/oms/orders/:id — order detail with lines and events
  // -----------------------------------------------------------------------
  app.get("/api/oms/orders/:id", requireAuth, async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id <= 0) {
        return res.status(400).json({ error: "Order ID must be a positive integer" });
      }
      const order = await getOms(req).getOrderById(id);

      if (!order) {
        return res.status(404).json({ error: "Order not found" });
      }

      res.json(order);
    } catch (err: any) {
      logger.error("routes.oms_routes", { message: "[OMS Routes] Get order error:", error: err });
      res.status(500).json({ error: err.message });
    }
  });

  // -----------------------------------------------------------------------
  // POST /api/oms/orders/:id/assign-warehouse — manual warehouse assignment
  // -----------------------------------------------------------------------
  app.post("/api/oms/orders/:id/assign-warehouse", requireAuth, async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      const { warehouseId } = req.body;

      await getOms(req).assignWarehouse(id, warehouseId || 1);
      const order = await getOms(req).getOrderById(id);

      res.json(order);
    } catch (err: any) {
      logger.error("routes.oms_routes", { message: "[OMS Routes] Assign warehouse error:", error: err });
      res.status(500).json({ error: err.message });
    }
  });

  // -----------------------------------------------------------------------
  // POST /api/oms/orders/:id/mark-shipped — manual ship with tracking
  // -----------------------------------------------------------------------
  app.post("/api/oms/orders/:id/mark-shipped", requireAuth, async (req: Request, res: Response) => {
    return res.status(409).json({
      code: "PHYSICAL_SHIPMENT_REQUIRED",
      error:
        "An OMS order cannot be marked shipped directly. Record the package and its exact items through the WMS or shipping workflow.",
    });
  });

  // -----------------------------------------------------------------------
  // POST /api/oms/orders/:id/reserve — manual inventory reservation
  // -----------------------------------------------------------------------
  app.post("/api/oms/orders/:id/reserve", requireAuth, async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      const result = await getOms(req).reserveInventory(id);
      res.json(result);
    } catch (err: any) {
      logger.error("routes.oms_routes", { message: "[OMS Routes] Reserve error:", error: err });
      res.status(500).json({ error: err.message });
    }
  });

  // -----------------------------------------------------------------------
  // POST /api/oms/shipments/:id/push — manual WMS shipment push to engine
  // -----------------------------------------------------------------------
  app.post("/api/oms/shipments/:id/push", requireAuth, async (req: Request, res: Response) => {
    try {
      const shipmentId = Number(req.params.id);
      if (!Number.isInteger(shipmentId) || shipmentId <= 0) {
        return res.status(400).json({ error: "Invalid shipment ID" });
      }
      const engine = getShippingEngine(req);
      const ss = getShipStation(req);
      if (engine && engine.isConfigured()) {
        const pushed = await pushShipmentThroughEngine(db, engine, shipmentId);
        return res.json({
          success: true,
          engineRef: pushed.engineRef,
          shipstationOrderId:
            pushed.engineRef.engine === "shipstation"
              ? fromEngineRef(pushed.engineRef)
              : null,
          orderKey: pushed.engineRef.engineShipmentRef ?? null,
        });
      }
      if (!ss || !ss.isConfigured()) {
        return res.status(503).json({ error: "Shipping engine not configured" });
      }
      const result = await ss.pushShipment(shipmentId);
      res.json({ success: true, ...result });
    } catch (err: any) {
      logger.error("routes.oms_routes", { message: "[OMS Routes] Push shipment error:", error: err });
      res.status(err.httpStatus || 500).json({ error: err.message, code: err.code });
    }
  });

  // -----------------------------------------------------------------------
  // POST /api/oms/orders/:id/push-to-shipstation — manual ShipStation push
  //
  // RETIRED legacy path: this used to call the OMS-level pushOrder, which
  // created a ShipStation order keyed `echelon-oms-<omsOrderId>` — a DIFFERENT key
  // than the canonical WMS shipment push (`echelon-wms-shp-<shipmentId>`).
  // Because ShipStation dedups on orderKey, an order could end up duplicated
  // in ShipStation (one SS order per path). We now delegate to the single
  // canonical shipment push so there is exactly one SS order per shipment.
  // -----------------------------------------------------------------------
  app.post("/api/oms/orders/:id/push-to-shipstation", requireAuth, async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: "Invalid order ID" });
      }
      const engine = getShippingEngine(req);
      const ss = getShipStation(req);

      if ((!engine || !engine.isConfigured()) && (!ss || !ss.isConfigured())) {
        return res.status(503).json({ error: "Shipping engine not configured" });
      }

      // overrideReview = an explicit operator "clear-review-and-push" (P2 of
      // ENGINE-CANCEL-DIVERGENCE-DESIGN.md). It bypasses the requires_review /
      // cancelled-SS-order guards and clears the review flag, so it is gated on
      // the same privileged permission as holds (admin/lead, not pickers).
      const overrideReview = req.body?.overrideReview === true;
      if (overrideReview) {
        const userId = req.session.user?.id;
        if (!userId || !(await hasPermission(userId, "orders", "hold"))) {
          return res.status(403).json({
            error: "Permission denied: orders:hold is required to override a review flag",
          });
        }
      }

      // Resolve the canonical (non-voided) WMS shipment for this OMS order.
      const shipmentLookup = await db.execute(sql`
        SELECT s.id
          FROM wms.outbound_shipments s
          JOIN wms.orders o ON o.id = s.order_id
         WHERE o.source = 'oms'
           AND o.oms_fulfillment_order_id = ${String(id)}
           AND s.status NOT IN ('voided', 'cancelled')
         ORDER BY s.id
         LIMIT 1
      `);
      const shipmentId = shipmentLookup.rows?.[0]?.id
        ? Number(shipmentLookup.rows[0].id)
        : null;

      if (!shipmentId) {
        return res.status(409).json({
          error:
            "No active WMS shipment for this order yet — it must sync to WMS before it can be pushed to ShipStation.",
          code: "NO_WMS_SHIPMENT",
        });
      }

      const result =
        engine && engine.isConfigured()
          ? await pushShipmentThroughEngine(db, engine, shipmentId, { overrideReview }).then(
              (pushed) => ({
                engineRef: pushed.engineRef,
                shipstationOrderId:
                  pushed.engineRef.engine === "shipstation"
                    ? fromEngineRef(pushed.engineRef)
                    : null,
                orderKey: pushed.engineRef.engineShipmentRef ?? null,
              }),
            )
          : await ss!.pushShipment(shipmentId, { overrideReview });
      const updated = await getOms(req).getOrderById(id);

      res.json({
        shipstationOrderId: result.shipstationOrderId,
        orderKey: result.orderKey,
        order: updated,
      });
    } catch (err: any) {
      logger.error("routes.oms_routes", { message: "[OMS Routes] Push to ShipStation error:", error: err });
      res.status(err.httpStatus || 500).json({ error: err.message, code: err.code });
    }
  });
}
