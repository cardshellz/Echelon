import type { Express, Request, Response } from "express";
import { z } from "zod";
import { poAmendmentIdSchema } from "@shared/procurement/po-quantity-amendment";
import { deliveryScheduleCommand } from "@shared/procurement/po-delivery-schedule";
import { financialCommandFromRequest } from "../../../../platform/commands/http-command";
import { FinancialCommandError } from "../../../../platform/commands/transactional-command.service";
import { requirePermission } from "../../../../routes/middleware";
import { logger } from "../../../../platform/observability/logger";
import { PurchasingError } from "../../purchasing/purchasing.types";
import { revisionCommands, type createPoRevisionService } from "../../application/po-revision.service";
import { purchaseOrderDraftHeaderPatchSchema } from "../../application/purchase-order-draft-header";

function orderId(value: unknown) {
  const parsed = typeof value === "string" && /^[1-9]\d*$/.test(value) && poAmendmentIdSchema.safeParse(Number(value));
  if (!parsed || !parsed.success) throw new PurchasingError("Enter a valid purchase order ID.", 400, { code: "INVALID_PURCHASE_ORDER_ID" });
  return parsed.data;
}

function failure(req: Request, res: Response, error: unknown) {
  if (error instanceof FinancialCommandError) return res.status(error.statusCode).set(error.responseHeaders ?? {})
    .json({ error: error.message, details: { code: error.code, ...error.details } });
  if (error instanceof PurchasingError) return res.status(error.statusCode).json({ error: error.message, details: error.details });
  if (error instanceof z.ZodError) return res.status(409).json({ error: "Review the PO and supplier evidence.", details: { code: "PO_REVISION_SOURCE_INVALID" } });
  logger.error("po_revision_request_failed", { actorId: req.session.user?.id, poId: req.params.id, errorType: error instanceof Error ? error.name : "unknown" });
  return res.status(500).json({ error: "Unable to verify the change. Retry the saved request.", details: { code: "PO_REVISION_FAILED" } });
}

export function registerPoRevisionRoutes(app: Express, resolve: () => ReturnType<typeof createPoRevisionService>) {
  const edit = requirePermission("purchasing", "edit");
  app.post("/api/purchase-orders/:id/reopen/preview", edit, async (req, res) => {
    try { res.json(await resolve().previewReopen(orderId(req.params.id), req.body, req.session.user!.id)); }
    catch (error) { failure(req, res, error); }
  });
  app.post("/api/purchase-orders/:id/supplier-change/preview", edit, async (req, res) => {
    try { res.json(await resolve().preview(orderId(req.params.id), req.body, req.session.user!.id)); }
    catch (error) { failure(req, res, error); }
  });
  function apply(action: keyof typeof revisionCommands) {
    return async (req: Request, res: Response) => {
      try {
        const id = orderId(req.params.id);
        const actorId = req.session.user!.id;
        if (action === "schedule" && !deliveryScheduleCommand.safeParse(req.body).success) {
          throw new PurchasingError("Enter a valid date and review the current purchase order before saving.", 400, {
            code: "PO_DELIVERY_SCHEDULE_INVALID",
          });
        }
        if (action === "header") {
          const { expectedUpdatedAt, ...patch } = req.body ?? {};
          const parsed = purchaseOrderDraftHeaderPatchSchema.safeParse(patch);
          if (!parsed.success) throw new PurchasingError("Invalid draft purchase order header update", 400, {
            code: "INVALID_PO_DRAFT_HEADER_PATCH", issues: parsed.error.issues,
          });
          if (!z.string().datetime({ offset: true }).safeParse(expectedUpdatedAt).success) {
            throw new PurchasingError("Review the current order before editing.", 400, { code: "PO_DRAFT_VERSION_REQUIRED" });
          }
        }
        const descriptor = financialCommandFromRequest(req, { ...revisionCommands[action], actorId, resourceKey: `purchase_order:${id}` });
        const result = await resolve().apply(action, id, req.body, actorId, descriptor);
        res.status(result.httpStatus).set("Idempotency-Replayed", String(result.replayed)).json(result.body);
      } catch (error) { failure(req, res, error); }
    };
  }
  app.post(revisionCommands.supplier.routeTemplate, edit, apply("supplier"));
  app.post(revisionCommands.reopen.routeTemplate, edit, apply("reopen"));
  app.patch(revisionCommands.charges.routeTemplate, edit, apply("charges"));
  app.patch(revisionCommands.schedule.routeTemplate, edit, apply("schedule"));
  app.patch(revisionCommands.header.routeTemplate, edit, apply("header"));
}
