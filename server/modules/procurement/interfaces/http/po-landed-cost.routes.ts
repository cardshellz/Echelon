import type { Express, Request, Response } from "express";
import { z } from "zod";
import { hasPermission } from "../../../identity";
import { financialCommandFromRequest } from "../../../../platform/commands/http-command";
import { FinancialCommandError } from "../../../../platform/commands/transactional-command.service";
import { chargePreviewSchema } from "@shared/procurement/charge-preview";
import { executePoCharge, poChargeScope, requiresChargeApproval } from "../../application/po-landed-cost.commands";
import { db } from "../../../../db";
import { requirePermission } from "../../../../routes/middleware";
import { logger } from "../../../../platform/observability/logger";
import {
  createPoLandedCostService,
  PoLandedCostError,
} from "../../application/po-landed-cost.service";

const positiveIdParamSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.number().int().positive().max(2_147_483_647));

function getActorId(req: Request): string {
  return String(req.session?.user?.id ?? "").trim();
}

function parsePositiveIdParam(raw: string, label: string): number {
  const parsed = positiveIdParamSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PoLandedCostError(`Invalid ${label}.`, 400, "PO_LANDED_COST_INPUT_INVALID", {
      issues: parsed.error.issues,
    });
  }
  return parsed.data;
}

function sendPoLandedCostError(res: Response, error: unknown, context: Record<string, unknown>) {
  if (error instanceof FinancialCommandError) {
    for (const [header, value] of Object.entries(error.responseHeaders ?? {})) res.setHeader(header, value);
    return res.status(error.statusCode).json({ code: error.code, error: error.message, details: error.details });
  }
  if (error instanceof PoLandedCostError) {
    return res.status(error.statusCode).json({
      code: error.code,
      error: error.message,
      details: error.details,
    });
  }
  logger.error("procurement.po_landed_cost.failed", {
    event: "procurement.po_landed_cost.failed",
    ...context,
    errorType: error instanceof Error ? error.name : typeof error,
    message: error instanceof Error ? error.message : String(error),
  });
  return res.status(500).json({
    code: "PO_LANDED_COST_INTERNAL_ERROR",
    error: "Failed to process PO landed cost charge.",
  });
}

export function registerPoLandedCostRoutes(
  app: Express,
  service = createPoLandedCostService(db as any),
) {
  app.get(
    "/api/purchase-orders/:id/landed-costs",
    requirePermission("purchasing", "view"),
    async (req, res) => {
      try {
        const poId = parsePositiveIdParam(req.params.id, "purchase order id");
        const result = await service.getPoLandedCosts(poId);
        return res.json(result);
      } catch (error) {
        return sendPoLandedCostError(res, error, { poId: req.params.id, op: "get" });
      }
    },
  );

  app.post("/api/purchase-orders/:id/landed-costs/preview", requirePermission("purchasing", "view"), async (req, res) => {
    try {
      const poId = parsePositiveIdParam(req.params.id, "purchase order id");
      const result = await service.previewPoLandedCost(poId, req.body);
      return res.json(chargePreviewSchema.parse(result));
    } catch (error) {
      return sendPoLandedCostError(res, error, { poId: req.params.id, op: "preview" });
    }
  });

  app.post("/api/purchase-orders/:id/landed-costs/:chargeId/preview", requirePermission("purchasing", "approve"), async (req, res) => {
    try {
      const id = parsePositiveIdParam(req.params.id, "purchase order id");
      const chargeId = parsePositiveIdParam(req.params.chargeId, "charge id");
      return res.json(chargePreviewSchema.parse(await service.previewPoLandedChange(id, chargeId, req.body)));
    } catch (error) {
      return sendPoLandedCostError(res, error, { poId: req.params.id, op: "preview_change" });
    }
  });

  async function handleCharge(req: Request, res: Response, operation: "create" | "update" | "delete") {
    try {
      const poId = parsePositiveIdParam(req.params.id, "purchase order id");
      const chargeId = operation === "create" ? null : parsePositiveIdParam(req.params.chargeId, "charge id");
      const actorId = getActorId(req);
      if (!actorId) throw new PoLandedCostError("Sign in before saving.", 401, "ACTOR_REQUIRED");
      const previewVersion = req.get("X-Allocation-Version");
      if (previewVersion !== undefined && !chargePreviewSchema.shape.version.safeParse(previewVersion).success) {
        throw new PoLandedCostError("Invalid allocation review.", 400, "CHARGE_PREVIEW_INVALID");
      }
      const command = { operation, poId, chargeId, actorId, body: req.body, previewVersion };
      if (requiresChargeApproval(command) && !await hasPermission(actorId, "purchasing", "approve")) {
        throw new PoLandedCostError("Purchasing approval is required to override or change a charge.", 403, "CHARGE_APPROVAL_REQUIRED");
      }
      const result = await executePoCharge(command, financialCommandFromRequest(req, poChargeScope(command)));
      res.setHeader("Idempotency-Replayed", String(result.replayed));
      return res.status(result.httpStatus).json(result.body);
    } catch (error) {
      return sendPoLandedCostError(res, error, { poId: req.params.id, chargeId: req.params.chargeId, op: operation });
    }
  }
  app.post("/api/purchase-orders/:id/landed-costs", requirePermission("purchasing", "edit"), (req, res) => handleCharge(req, res, "create"));
  app.patch("/api/purchase-orders/:id/landed-costs/:chargeId", requirePermission("purchasing", "edit"), (req, res) => handleCharge(req, res, "update"));
  app.delete("/api/purchase-orders/:id/landed-costs/:chargeId", requirePermission("purchasing", "edit"), (req, res) => handleCharge(req, res, "delete"));
}
