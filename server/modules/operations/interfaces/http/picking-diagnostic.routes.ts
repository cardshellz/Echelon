import type { Express } from "express";
import { pool } from "../../../../db";
import { requirePermission } from "../../../../routes/middleware";
import { limitPageRead } from "../../../../platform/http/page-read-limit";
import { logger } from "../../../../platform/observability/logger";
import { readPickingDiagnostic } from "../../application/picking-diagnostic.service";

export function registerPickingDiagnosticRoutes(app: Express, read = (orderId: number) => readPickingDiagnostic(pool, orderId)) {
  app.get("/api/operations/diagnostics/picking/:orderId",
    requirePermission("operations", "view"),
    requirePermission("operations", "view_technical"),
    requirePermission("orders", "view"),
    requirePermission("picking", "view"),
    requirePermission("inventory", "view"),
    limitPageRead(async (req, res) => {
      res.setHeader("Cache-Control", "private, no-store");
      const input = req.params.orderId;
      if (typeof input !== "string" || !/^[1-9][0-9]{0,9}$/.test(input) || Number(input) > 2147483647) {
        return res.status(400).json({ code: "INVALID_WMS_ORDER_ID" });
      }
      try {
        const diagnostic = await read(Number(input));
        if (diagnostic === null) return res.status(404).json({ code: "WMS_ORDER_NOT_FOUND" });
        return res.json(diagnostic);
      } catch {
        // No raw database error, payload or credentials in HTTP or logs.
        logger.warn("operations.picking_diagnostic.unavailable", { wms_order_id: Number(input), outcome: "unavailable" });
        return res.status(503).json({ code: "PICKING_DIAGNOSTIC_UNAVAILABLE", error: "Diagnostic evidence unavailable. Retry." });
      }
    }),
  );
}
