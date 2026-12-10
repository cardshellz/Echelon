import type { Express, Request, Response } from "express";
import { z } from "zod";
import { db } from "../../../../db";
import { requirePermission } from "../../../../routes/middleware";
import { logger } from "../../../../platform/observability/logger";
import { financialCommandFromRequest } from "../../../../platform/commands/http-command";
import {
  FinancialCommandError,
  type FinancialCommandResult,
} from "../../../../platform/commands/transactional-command.service";
import {
  createPoDepositService,
  PoDepositError,
} from "../../application/po-deposit.service";

const positiveIdParamSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.number().int().positive().max(2_147_483_647));

function getActorId(req: Request): string {
  return String(req.session?.user?.id ?? "").trim();
}

function sendFinancialCommandError(res: Response, error: FinancialCommandError) {
  for (const [name, value] of Object.entries(error.responseHeaders ?? {})) {
    res.setHeader(name, value);
  }
  return res.status(error.statusCode).json({
    code: error.code,
    error: error.message,
    details: { code: error.code, ...(error.details ?? {}) },
  });
}

function sendPoDepositCommandResponse(
  res: Response,
  commandResult: FinancialCommandResult,
  summary?: unknown,
) {
  res.setHeader("Idempotency-Replayed", commandResult.replayed ? "true" : "false");
  if (commandResult.terminalState !== "succeeded") {
    return res.status(commandResult.httpStatus).json(commandResult.body);
  }
  return res.status(commandResult.httpStatus).json({
    ...(commandResult.body as Record<string, unknown>),
    ...(summary ? { depositSummary: summary } : {}),
  });
}

function sendPoDepositError(res: Response, error: unknown, context: Record<string, unknown>) {
  if (error instanceof FinancialCommandError) {
    return sendFinancialCommandError(res, error);
  }
  if (error instanceof z.ZodError) {
    return res.status(400).json({
      code: "PO_DEPOSIT_INPUT_INVALID",
      error: error.issues[0]?.message ?? "Invalid PO deposit input.",
      details: error.issues,
    });
  }
  if (error instanceof PoDepositError) {
    return res.status(error.statusCode).json({
      code: error.code,
      error: error.message,
      details: error.details,
    });
  }
  logger.error("procurement.po_deposit.failed", {
    event: "procurement.po_deposit.failed",
    ...context,
    errorType: error instanceof Error ? error.name : typeof error,
    message: error instanceof Error ? error.message : String(error),
  });
  return res.status(500).json({
    code: "PO_DEPOSIT_INTERNAL_ERROR",
    error: "Failed to process PO deposit.",
  });
}

export function registerPoDepositRoutes(
  app: Express,
  service = createPoDepositService(db as any),
) {
  app.get(
    "/api/purchase-orders/:id/deposits",
    requirePermission("purchasing", "view"),
    async (req, res) => {
      try {
        const poId = positiveIdParamSchema.parse(req.params.id);
        const result = await service.getPoDeposits(poId);
        return res.json(result);
      } catch (error) {
        return sendPoDepositError(res, error, { poId: req.params.id, op: "get" });
      }
    },
  );

  app.post(
    "/api/purchase-orders/:id/deposits",
    requirePermission("purchasing", "approve"),
    async (req, res) => {
      try {
        const poId = positiveIdParamSchema.parse(req.params.id);
        const actorId = getActorId(req);
        const descriptor = financialCommandFromRequest(req, {
          actorId,
          routeTemplate: "/api/purchase-orders/:id/deposits",
          resourceKey: `purchase_order:${poId}`,
          commandName: "procurement.po.deposit.record",
        });
        const outcome = await service.recordPoDeposit(poId, req.body, actorId, descriptor);
        return sendPoDepositCommandResponse(res, outcome.commandResult, outcome.summary);
      } catch (error) {
        return sendPoDepositError(res, error, { poId: req.params.id, op: "record" });
      }
    },
  );

  app.post(
    "/api/purchase-orders/:id/deposits/:paymentId/apply",
    requirePermission("purchasing", "approve"),
    async (req, res) => {
      try {
        const poId = positiveIdParamSchema.parse(req.params.id);
        const paymentId = positiveIdParamSchema.parse(req.params.paymentId);
        const actorId = getActorId(req);
        const descriptor = financialCommandFromRequest(req, {
          actorId,
          routeTemplate: "/api/purchase-orders/:id/deposits/:paymentId/apply",
          resourceKey: `purchase_order:${poId}:deposit:${paymentId}`,
          commandName: "procurement.po.deposit.apply",
        });
        const outcome = await service.applyPoDepositToInvoices(
          poId,
          paymentId,
          req.body,
          actorId,
          descriptor,
        );
        return sendPoDepositCommandResponse(res, outcome.commandResult, outcome.summary);
      } catch (error) {
        return sendPoDepositError(res, error, {
          poId: req.params.id,
          paymentId: req.params.paymentId,
          op: "apply",
        });
      }
    },
  );

  app.post(
    "/api/purchase-orders/:id/deposits/:paymentId/settle-po",
    requirePermission("purchasing", "approve"),
    async (req, res) => {
      try {
        const poId = positiveIdParamSchema.parse(req.params.id);
        const paymentId = positiveIdParamSchema.parse(req.params.paymentId);
        const actorId = getActorId(req);
        const descriptor = financialCommandFromRequest(req, {
          actorId,
          routeTemplate: "/api/purchase-orders/:id/deposits/:paymentId/settle-po",
          resourceKey: `purchase_order:${poId}:deposit:${paymentId}`,
          commandName: "procurement.po.deposit.settle_po",
        });
        const outcome = await service.settlePoDepositAgainstPo(
          poId,
          paymentId,
          req.body,
          actorId,
          descriptor,
        );
        return sendPoDepositCommandResponse(res, outcome.commandResult, outcome.summary);
      } catch (error) {
        return sendPoDepositError(res, error, {
          poId: req.params.id,
          paymentId: req.params.paymentId,
          op: "settle_po",
        });
      }
    },
  );
}
