import type { Express, Request, Response } from "express";
import { z } from "zod";
import { valuationOrderIdSchema, valuationVersionSchema } from "@shared/procurement/valuation-approval";
import { requireAuth, requirePermission } from "../../../../routes/middleware";
import { financialCommandFromRequest } from "../../../../platform/commands/http-command";
import { FinancialCommandError } from "../../../../platform/commands/transactional-command.service";
import { logger } from "../../../../platform/observability/logger";
import { CostEvidenceError } from "../../../inventory/cost-evidence-values.api";
import { PoQuantityAmendmentError } from "../../domain/po-quantity-amendment.policy";
import { valuationCommandScope, type createValuationApprovalService } from "../../application/valuation-approval.service";

function failure(error: unknown, req: Request, res: Response) {
  let status = 503, code = "VALUATION_RETRY", message = "Could not verify costs. Retry this review.";
  if (error instanceof FinancialCommandError) {
    status = error.statusCode;
    code = error.code;
    message = error.message;
    for (const [key, value] of Object.entries(error.responseHeaders ?? {})) res.setHeader(key, value);
  } else if (error instanceof CostEvidenceError || error instanceof PoQuantityAmendmentError) {
    status = error instanceof CostEvidenceError ? 409 : error.statusCode;
    code = error.code;
    message = error.message;
  } else if (error instanceof z.ZodError) {
    status = 400;
    code = "VALUATION_INVALID";
    message = "Review the purchase order and cost evidence before approving.";
  }
  const context = { actor: req.session.user?.id, route: req.route?.path, code, type: error instanceof Error ? error.name : "UnknownError" };
  if (status >= 500) logger.error("procurement.valuation.failed", context);
  else logger.warn("procurement.valuation.rejected", context);
  res.status(status).json({ code, error: message });
}

export function registerValuationApprovalRoutes(app: Express, service: ReturnType<typeof createValuationApprovalService>) {
  const approve = requirePermission("purchasing", "approve");
  app.post("/api/purchase-orders/:id/cost-revisions/preview", requireAuth, approve, async (req, res) => {
    try {
      const id = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(valuationOrderIdSchema).parse(req.params.id);
      z.object({}).strict().parse(req.body);
      const preview = await service.preview(id, req.session.user!.id);
      res.json(preview);
    } catch (error) { failure(error, req, res); }
  });
  app.post("/api/cost-revisions/:id/finalizations", requireAuth, approve, async (req, res) => {
    try {
      const revision = valuationVersionSchema.parse(req.params.id);
      const actorId = req.session.user!.id;
      const request = financialCommandFromRequest(req, { actorId, ...valuationCommandScope(revision) });
      const result = await service.approve(revision, req.body, actorId, request);
      res.setHeader("Idempotency-Replayed", result.replayed ? "true" : "false");
      res.status(result.httpStatus).json(result.body);
    } catch (error) { failure(error, req, res); }
  });
}
