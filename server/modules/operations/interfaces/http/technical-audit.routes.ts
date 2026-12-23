import type { Express } from "express";
import { requirePermission } from "../../../../routes/middleware";
import { limitPageRead } from "../../../../platform/http/page-read-limit";
import { readTechnicalAuditCatalog, readTechnicalAuditRuntime } from "../../application/technical-audit.service";

export function registerTechnicalAuditRoutes(app: Express, catalog = readTechnicalAuditCatalog, runtime = readTechnicalAuditRuntime): void {
  // Master Admin capabilities remain the authority; neither diagnostic route
  // accepts arbitrary SQL, paths, operations, or unrestricted log records.
  app.get("/api/operations/technical-audit/catalog",
    requirePermission("operations", "view"), requirePermission("operations", "view_technical"),
    limitPageRead(async (_req, res) => {
      res.setHeader("Cache-Control", "private, no-store");
      try { return res.json(catalog()); }
      catch { return res.status(503).json({code: "TECHNICAL_AUDIT_CATALOG_UNAVAILABLE"}); }
    }));
  app.get("/api/operations/technical-audit/runtime",
    requirePermission("operations", "view"), requirePermission("operations", "view_technical"),
    limitPageRead(async (_req, res) => {
      res.setHeader("Cache-Control", "private, no-store");
      try { return res.json(await runtime()); }
      catch { return res.status(503).json({code: "TECHNICAL_AUDIT_RUNTIME_UNAVAILABLE"}); }
    }));
}
