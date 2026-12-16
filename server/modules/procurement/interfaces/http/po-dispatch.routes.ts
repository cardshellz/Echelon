import type { Express, Request, Response } from "express";
import { z } from "zod";
import { supplierDispatchCommand, supplierDispatchKey } from "@shared/procurement/po-dispatch";
import { requirePermission } from "../../../../routes/middleware";
import { logger } from "../../../../platform/observability/logger";
import type { PurchasingService } from "../../application/purchasing.service";
import { PurchasingError } from "../../purchasing/purchasing.types";
import { PoEmailOutboxError } from "../../application/po-email-outbox.service";
import { SupplierPoDocumentError } from "../../application/supplier-po-document";

const id = z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(z.number().int().max(2_147_483_647));
const copyParams = z.object({ channel: z.enum(["email", "external"]), dispatchId: id });
const base = "/api/purchase-orders/:id/dispatches";

type Handle = (req: Request, res: Response, poId: number, actorId: string) => Promise<Response>;
function dispatchRoute(handle: Handle) {
  return async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "private, no-store");
    const actorId = req.session.user?.id;
    if (!actorId) return res.status(401).json({ error: "Sign in to review supplier dispatch." });
    const po = id.safeParse(req.params.id);
    if (!po.success) return res.status(400).json({ error: "Invalid purchase order." });
    const context = { purchaseOrderId: po.data, actorId, method: req.method };
    try {
      return await handle(req, res, po.data, actorId);
    } catch (error) {
      if (error instanceof PurchasingError || error instanceof PoEmailOutboxError || error instanceof SupplierPoDocumentError) {
        const code = error instanceof PurchasingError ? error.details?.code : error.code;
        logger.warn("procurement.dispatch.rejected", { ...context, code });
        return res.status(error.statusCode).json({ error: error.message, details: { code } });
      }
      logger.error("procurement.dispatch.failed", { ...context, errorType: error instanceof Error ? error.name : "unknown" });
      return res.status(500).json({ error: "Supplier dispatch could not be verified. Check its history before retrying." });
    }
  };
}

export function registerSupplierDispatchRoutes(app: Express, purchasing: Pick<PurchasingService, "supplierDispatch">) {
  const view = requirePermission("purchasing", "view");
  app.get(base, view, dispatchRoute(async (_req, res, poId, actorId) =>
    res.json(await purchasing.supplierDispatch.review(poId, actorId))));
  app.get(base + "/history", view, dispatchRoute(async (_req, res, poId, actorId) =>
    res.json(await purchasing.supplierDispatch.history(poId, actorId))));
  app.get(base + "/:channel/:dispatchId/document", view, dispatchRoute(async (req, res, poId, actorId) => {
    const params = copyParams.safeParse(req.params);
    if (!params.success) return res.status(400).json({ error: "Invalid supplier dispatch." });
    return res.json(await purchasing.supplierDispatch.document(poId, actorId, params.data.channel, params.data.dispatchId));
  }));
  // The action determines its live create, edit or approve grant. The service
  // validates and locks those grants even on an idempotent replay.
  app.post(base, view, dispatchRoute(async (req, res, poId, actorId) => {
    const command = supplierDispatchCommand.safeParse(req.body);
    const key = supplierDispatchKey.safeParse(req.get("Idempotency-Key"));
    if (!command.success || !key.success) {
      return res.status(400).json({ error: "Check the dispatch details and confirmation.", details: { code: "INVALID_PO_DISPATCH" } });
    }
    const result = await purchasing.supplierDispatch.execute(poId, actorId, key.data, command.data);
    res.setHeader("Idempotency-Replayed", String(result.replayed));
    return res.status(command.data.kind === "email" ? 202 : 200).json(result);
  }));
}
