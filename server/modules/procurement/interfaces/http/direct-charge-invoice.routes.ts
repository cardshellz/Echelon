import type { Express, Request, Response } from "express";
import { z } from "zod";
import { directChargeInvoiceIdSchema } from "@shared/procurement/direct-charge-invoice";
import { requirePermission } from "../../../../routes/middleware";
import { financialCommandFromRequest } from "../../../../platform/commands/http-command";
import { FinancialCommandError } from "../../../../platform/commands/transactional-command.service";
import { logger } from "../../../../platform/observability/logger";
import { CostEvidenceError } from "../../../inventory/cost-evidence-values.api";
import { createDirectChargeInvoiceService, directChargeInvoiceScope } from "../../application/direct-charge-invoice.service";
import { WorkspaceAuthorityError } from "../../application/workspace/authority";
import { DirectChargeInvoiceError } from "../../domain/direct-charge-invoice";
import type { AmendmentDatabase } from "../../infrastructure/po-quantity-amendment.repository";

const pathId = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(directChargeInvoiceIdSchema);
const search = z.object({ vendorId: pathId.optional(), search: z.string().trim().max(100).optional() }).strict();
const noQuery = z.object({}).strict();

function actor(req: Request): string {
  const actorId = req.session?.user?.id;
  if (!actorId || actorId !== actorId.trim() || actorId.length > 100)
    throw new DirectChargeInvoiceError("DIRECT_CHARGE_LOGIN_REQUIRED", "Sign in to review this bill.", 401);
  return actorId;
}

function failure(error: unknown, req: Request, res: Response) {
  let status = 503, code = "DIRECT_CHARGE_RETRY", message = "The link could not be confirmed. Retry this saved request.";
  if (error instanceof DirectChargeInvoiceError || error instanceof FinancialCommandError
    || error instanceof WorkspaceAuthorityError || error instanceof CostEvidenceError) {
    status = error instanceof CostEvidenceError ? 409 : error.statusCode;
    code = error.code;
    message = error.message;
    if (error instanceof FinancialCommandError) {
      for (const [key, value] of Object.entries(error.responseHeaders ?? {})) res.setHeader(key, value);
    }
  } else if (error instanceof z.ZodError) {
    status = 400; code = "DIRECT_CHARGE_INPUT_INVALID"; message = "Check the bill, selected charges and approval details.";
  }
  const details = { code, status, actorId: req.session?.user?.id, route: req.route?.path, errorType: error instanceof Error ? error.name : "unknown" };
  if (status >= 500) logger.error("procurement.direct_charge_invoice.failed", details);
  else logger.warn("procurement.direct_charge_invoice.rejected", details);
  return res.status(status).json({ code, error: message });
}

export function registerDirectChargeInvoiceRoutes(app: Express, database: AmendmentDatabase) {
  const service = createDirectChargeInvoiceService(database, () => new Date());
  const permissions = [requirePermission("purchasing", "view"), requirePermission("purchasing", "edit"),
    requirePermission("purchasing", "approve")];
  app.get("/api/purchase-orders/:id/direct-charge-invoices", ...permissions, async (req, res) => {
    try {
      res.json(await service.options(pathId.parse(req.params.id), search.parse(req.query), actor(req)));
    } catch (error) { failure(error, req, res); }
  });
  app.post("/api/vendor-invoices/:id/direct-charges/preview", ...permissions, async (req, res) => {
    try {
      noQuery.parse(req.query);
      res.json(await service.preview(pathId.parse(req.params.id), req.body, actor(req)));
    } catch (error) { failure(error, req, res); }
  });
  app.post("/api/vendor-invoices/:id/direct-charges/approve", ...permissions, async (req, res) => {
    try {
      noQuery.parse(req.query);
      const invoiceId = pathId.parse(req.params.id), actorId = actor(req);
      const descriptor = financialCommandFromRequest(req, { ...directChargeInvoiceScope(invoiceId), actorId });
      const result = await service.approve(invoiceId, req.body, actorId, descriptor);
      res.setHeader("Idempotency-Replayed", result.replayed ? "true" : "false");
      res.status(result.httpStatus).json(result.body);
    } catch (error) { failure(error, req, res); }
  });
}
