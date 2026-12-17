import type { Express, Request, Response } from "express";
import { z } from "zod";
import { shipmentCostResourceIdSchema } from "@shared/procurement/shipment-cost-command";
import { requirePermission } from "../../../../routes/middleware";
import { financialCommandFromRequest } from "../../../../platform/commands/http-command";
import { FinancialCommandError } from "../../../../platform/commands/transactional-command.service";
import { logger } from "../../../../platform/observability/logger";
import { type createInvoiceRevisionService, invoiceRevisionScope, revisionFailure } from "../../application/invoice-revision.service";
import { InvoiceRevisionError } from "../../domain/invoice-revision";

const pathId = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(shipmentCostResourceIdSchema);
const noQuery = z.object({}).strict();

function identity(req: Request) {
  const actorId = req.session?.user?.id;
  if (!actorId) throw new InvoiceRevisionError("REVISION_LOGIN_REQUIRED", "Sign in to review this invoice.", 401);
  const parsed = pathId.safeParse(req.params.id);
  if (!parsed.success || !noQuery.safeParse(req.query).success) {
    throw new InvoiceRevisionError("REVISION_PATH_INVALID", "Check the invoice number and request.", 400);
  }
  return { actorId, invoiceId: parsed.data };
}

function fail(error: unknown, req: Request, res: Response) {
  const failure = revisionFailure(error);
  let status = failure.kind === "rejected" ? failure.httpStatus : 503;
  let code = failure.errorCode, message = failure.errorMessage;
  if (error instanceof FinancialCommandError) {
    status = error.statusCode;
    code = error.code;
    message = error.message;
    for (const [key, value] of Object.entries(error.responseHeaders ?? {})) res.setHeader(key, value);
  }
  const details = { actorId: req.session?.user?.id, route: req.route?.path, status, code, errorType: error instanceof Error ? error.name : "unknown" };
  if (status >= 500) logger.error("procurement.invoice_revision.unavailable", details);
  else logger.warn("procurement.invoice_revision.invalid", details);
  res.status(status).json({ code, error: message });
}

export function registerInvoiceRevisionRoutes(app: Express, service: ReturnType<typeof createInvoiceRevisionService>) {
  const permissions = [requirePermission("purchasing", "view"), requirePermission("purchasing", "edit"), requirePermission("purchasing", "approve")];
  app.get("/api/vendor-invoices/:id/revisions", ...permissions, async (req, res) => {
    try {
      const { invoiceId, actorId } = identity(req);
      res.setHeader("Cache-Control", "private, no-store");
      res.json(await service.context(invoiceId, actorId));
    } catch (error) { fail(error, req, res); }
  });
  app.post("/api/vendor-invoices/:id/revisions/preview", ...permissions, async (req, res) => {
    try {
      const { invoiceId, actorId } = identity(req);
      res.json(await service.preview(invoiceId, req.body, actorId));
    } catch (error) { fail(error, req, res); }
  });
  app.post("/api/vendor-invoices/:id/revisions/approve", ...permissions, async (req, res) => {
    try {
      const { invoiceId, actorId } = identity(req);
      const descriptor = financialCommandFromRequest(req, { ...invoiceRevisionScope(invoiceId), actorId });
      const result = await service.approve(invoiceId, req.body, actorId, descriptor);
      res.setHeader("Idempotency-Replayed", result.replayed ? "true" : "false");
      res.status(result.httpStatus).json(result.body);
    } catch (error) { fail(error, req, res); }
  });
}
