import type { Express, Request, Response } from "express";
import { requirePermission } from "../../../../routes/middleware";
import { DropshipError } from "../../domain/errors";
import type { DropshipReturnService } from "../../application/dropship-return-service";
import type { DropshipNoInspectionReviewService } from "../../application/dropship-no-inspection-review-service";
import { createDropshipReturnServiceFromEnv } from "../../infrastructure/dropship-return.factory";
import { createDropshipNoInspectionReviewServiceFromEnv } from "../../infrastructure/dropship-no-inspection-review.factory";
import { requireDropshipAuth } from "./dropship-auth.routes";
import {
  dropshipVendorReturnCreateResponseSchema,
  dropshipVendorReturnDetailResponseSchema,
  dropshipVendorReturnListResponseSchema,
} from "../../../../../shared/dropship/vendor-portal-redaction";
import { logger } from "../../../../platform/observability/logger";

type SessionUser = {
  id: string;
};

export function registerDropshipReturnRoutes(
  app: Express,
  service: DropshipReturnService = createDropshipReturnServiceFromEnv(),
  noInspectionReviewService: DropshipNoInspectionReviewService = createDropshipNoInspectionReviewServiceFromEnv(),
): void {
  app.get("/api/dropship/returns", requireDropshipAuth, async (req, res) => {
    try {
      const result = await service.listForMember(req.session.dropship!.memberId, {
        statuses: parseStatusesQuery(req.query.statuses ?? req.query.status),
        search: parseOptionalStringQuery(req.query.search),
        page: parsePositiveIntegerQuery(req.query.page, 1),
        limit: parsePositiveIntegerQuery(req.query.limit, 50),
      });
      const response = dropshipVendorReturnListResponseSchema.safeParse(result);
      if (!response.success) {
        logger.error("DROPSHIP_VENDOR_RETURN_LIST_CONTRACT_INVALID", {
          code: "DROPSHIP_VENDOR_RETURN_LIST_CONTRACT_INVALID",
          message: "Return list did not fit the vendor contract; nothing was sent.",
          context: {
            memberId: req.session.dropship!.memberId,
            issues: response.error.issues.map((issue) => ({ path: issue.path.join("."), code: issue.code })),
          },
        });
        return res.status(500).json({
          error: {
            code: "DROPSHIP_RETURN_INTERNAL_ERROR",
            message: "Dropship return request failed.",
          },
        });
      }
      return res.json(response.data);
    } catch (error) {
      return sendDropshipReturnError(res, error);
    }
  });

  app.post("/api/dropship/returns", requireDropshipAuth, async (req, res) => {
    try {
      const result = await service.createRmaForMember(req.session.dropship!.memberId, {
        ...req.body,
        idempotencyKey: resolveIdempotencyKey(req),
      });
      const response = dropshipVendorReturnCreateResponseSchema.safeParse(result);
      if (!response.success) {
        logger.error("DROPSHIP_VENDOR_RETURN_CREATE_CONTRACT_INVALID", {
          code: "DROPSHIP_VENDOR_RETURN_CREATE_CONTRACT_INVALID",
          message: "Return creation did not fit the vendor contract.",
          context: {
            memberId: req.session.dropship!.memberId,
            issues: response.error.issues.map((issue) => ({ path: issue.path.join("."), code: issue.code })),
          },
        });
        return res.status(500).json({
          error: { code: "DROPSHIP_RETURN_INTERNAL_ERROR", message: "Dropship return request failed." },
        });
      }
      return res.status(response.data.idempotentReplay ? 200 : 201).json(response.data);
    } catch (error) {
      // Validation and conflict contexts contain order and request internals.
      if (error instanceof DropshipError) {
        return res.status(statusForDropshipReturnError(error.code)).json({
          error: { code: error.code, message: "Dropship return request failed." },
        });
      }
      return sendDropshipReturnError(res, error);
    }
  });

  app.get("/api/dropship/returns/:rmaId", requireDropshipAuth, async (req, res) => {
    try {
      const rmaId = parsePositiveInteger(req.params.rmaId, "rmaId");
      const rma = await service.getForMember(
        req.session.dropship!.memberId,
        rmaId,
      );
      const response = dropshipVendorReturnDetailResponseSchema.safeParse({ rma });
      if (!response.success) {
        logger.error("DROPSHIP_VENDOR_RETURN_DETAIL_CONTRACT_INVALID", {
          code: "DROPSHIP_VENDOR_RETURN_DETAIL_CONTRACT_INVALID",
          message: "Return detail did not fit the vendor contract; nothing was sent.",
          context: {
            rmaId,
            memberId: req.session.dropship!.memberId,
            issues: response.error.issues.map((issue) => ({ path: issue.path.join("."), code: issue.code })),
          },
        });
        return res.status(500).json({
          error: {
            code: "DROPSHIP_RETURN_INTERNAL_ERROR",
            message: "Dropship return request failed.",
          },
        });
      }
      return res.json(response.data);
    } catch (error) {
      return sendDropshipReturnError(res, error);
    }
  });

  app.get("/api/dropship/admin/returns", requirePermission("dropship", "view"), async (req, res) => {
    try {
      const result = await service.listForAdmin({
        vendorId: parseOptionalPositiveIntegerQuery(req.query.vendorId),
        statuses: parseStatusesQuery(req.query.statuses ?? req.query.status),
        search: parseOptionalStringQuery(req.query.search),
        page: parsePositiveIntegerQuery(req.query.page, 1),
        limit: parsePositiveIntegerQuery(req.query.limit, 50),
      });
      return res.json(result);
    } catch (error) {
      return sendDropshipReturnError(res, error);
    }
  });

  app.get("/api/dropship/admin/returns/policy", requirePermission("dropship", "view"), async (_req, res) => {
    try {
      const policy = await service.getActiveReturnPolicy();
      return res.json({ policy });
    } catch (error) {
      return sendDropshipReturnError(res, error);
    }
  });

  app.post(
    "/api/dropship/admin/returns/policies",
    requirePermission("dropship", "manage_operations"),
    async (req, res) => {
      try {
        const result = await service.createReturnPolicy({
          ...req.body,
          idempotencyKey: resolveIdempotencyKey(req),
          actor: adminActor(req),
        });
        return res.status(result.idempotentReplay ? 200 : 201).json(result);
      } catch (error) {
        return sendDropshipReturnError(res, error);
      }
    },
  );

  app.post("/api/dropship/admin/returns", requirePermission("dropship", "manage_operations"), async (req, res) => {
    try {
      const result = await service.createRma({
        ...req.body,
        idempotencyKey: resolveIdempotencyKey(req),
        actor: adminActor(req),
      });
      return res.status(result.idempotentReplay ? 200 : 201).json(result);
    } catch (error) {
      return sendDropshipReturnError(res, error);
    }
  });

  app.get(
    "/api/dropship/admin/returns/source-orders/:intakeId",
    requirePermission("dropship", "view"),
    async (req, res) => {
      try {
        const vendorId = parseOptionalPositiveIntegerQuery(req.query.vendorId);
        if (vendorId === undefined) {
          throw new DropshipError(
            "DROPSHIP_RETURN_CREATE_INVALID_INPUT",
            "A positive vendorId is required.",
          );
        }
        const order = await service.getOrderReferenceForAdmin({
          vendorId,
          intakeId: parsePositiveInteger(req.params.intakeId, "intakeId"),
        });
        return res.json({ order });
      } catch (error) {
        return sendDropshipReturnError(res, error);
      }
    },
  );

  app.get("/api/dropship/admin/returns/:rmaId", requirePermission("dropship", "view"), async (req, res) => {
    try {
      const rma = await service.getForAdmin(parsePositiveInteger(req.params.rmaId, "rmaId"));
      return res.json({ rma });
    } catch (error) {
      return sendDropshipReturnError(res, error);
    }
  });

  app.post(
    "/api/dropship/admin/returns/:rmaId/status",
    requirePermission("dropship", "manage_operations"),
    async (req, res) => {
      try {
        const result = await service.updateStatus({
          rmaId: parsePositiveInteger(req.params.rmaId, "rmaId"),
          status: req.body?.status,
          notes: req.body?.notes ?? null,
          idempotencyKey: resolveIdempotencyKey(req),
          actor: adminActor(req),
        });
        return res.json(result);
      } catch (error) {
        return sendDropshipReturnError(res, error);
      }
    },
  );

  app.post(
    "/api/dropship/admin/returns/:rmaId/inspection",
    requirePermission("dropship", "manage_operations"),
    async (req, res) => {
      try {
        const result = await service.processInspection({
          ...req.body,
          rmaId: parsePositiveInteger(req.params.rmaId, "rmaId"),
          idempotencyKey: resolveIdempotencyKey(req),
          actor: adminActor(req),
        });
        return res.json(result);
      } catch (error) {
        return sendDropshipReturnError(res, error);
      }
    },
  );

  // No-inspection review (D3): approve → pool credit; deny → closed w/ reason.
  app.post(
    "/api/dropship/admin/returns/:rmaId/no-inspection-review",
    requirePermission("dropship", "manage_operations"),
    async (req, res) => {
      try {
        const actor = adminActor(req);
        if (!actor.actorId) {
          throw new DropshipError(
            "DROPSHIP_RETURN_INVALID_REQUEST",
            "No-inspection review requires an authenticated admin actor.",
          );
        }
        const result = await noInspectionReviewService.review({
          rmaId: parsePositiveInteger(req.params.rmaId, "rmaId"),
          decision: req.body?.decision,
          reason: req.body?.reason ?? null,
          idempotencyKey: resolveIdempotencyKey(req),
          actor: { actorType: "admin", actorId: actor.actorId },
        });
        return res.json(result);
      } catch (error) {
        return sendDropshipReturnError(res, error);
      }
    },
  );

  // Pool replenishment (D3): a linked carrier claim paid out — credit the pool.
  app.post(
    "/api/dropship/admin/insurance-pool/replenishments",
    requirePermission("dropship", "manage_operations"),
    async (req, res) => {
      try {
        const result = await noInspectionReviewService.recordClaimReplenishment({
          carrierClaimId: req.body?.carrierClaimId,
          amountCents: req.body?.amountCents,
          currency: req.body?.currency ?? "USD",
          providerPayoutReference: req.body?.providerPayoutReference,
          idempotencyKey: resolveIdempotencyKey(req),
          actor: adminActor(req),
        });
        return res.status(result.idempotentReplay ? 200 : 201).json(result);
      } catch (error) {
        return sendDropshipReturnError(res, error);
      }
    },
  );
}

function sendDropshipReturnError(res: Response, error: unknown): Response {
  if (error instanceof DropshipError) {
    return res.status(statusForDropshipReturnError(error.code)).json({
      error: {
        code: error.code,
        message: error.message,
        context: error.context,
      },
    });
  }

  logger.error("dropship.return_routes", { message: "[DropshipReturnRoutes] Unexpected return error:", error: error });
  // Extra diagnostic: log the stack trace explicitly for Heroku log drain
  if (error instanceof Error) {
    logger.error("dropship.return_routes", { message: `[DROPSHIP-500-DEBUG] ${error.name}: ${error.message}\n${error.stack}` });
  } else {
    logger.error("dropship.return_routes", { message: `[DROPSHIP-500-DEBUG] Non-Error thrown: ${JSON.stringify(error)}` });
  }
  return res.status(500).json({
    error: {
      code: "DROPSHIP_RETURN_INTERNAL_ERROR",
      message: "Dropship return request failed.",
    },
  });
}

function statusForDropshipReturnError(code: string): number {
  switch (code) {
    case "DROPSHIP_RETURN_LIST_INVALID_INPUT":
    case "DROPSHIP_RETURN_CREATE_INVALID_INPUT":
    case "DROPSHIP_RETURN_STATUS_INVALID_INPUT":
    case "DROPSHIP_RETURN_INSPECTION_INVALID_INPUT":
    case "DROPSHIP_RETURN_INVALID_REQUEST":
    case "DROPSHIP_RETURN_POLICY_INVALID_INPUT":
    case "DROPSHIP_NO_INSPECTION_REVIEW_INVALID_INPUT":
    case "DROPSHIP_NO_INSPECTION_REASON_REQUIRED":
    case "DROPSHIP_NO_INSPECTION_CREDIT_BASIS_INVALID":
    case "DROPSHIP_POOL_REPLENISHMENT_INVALID_INPUT":
      return 400;
    case "DROPSHIP_AUTH_REQUIRED":
      return 401;
    case "DROPSHIP_ENTITLEMENT_REQUIRED":
      return 403;
    case "DROPSHIP_RMA_NOT_FOUND":
    case "DROPSHIP_VENDOR_NOT_FOUND":
    case "DROPSHIP_STORE_CONNECTION_NOT_FOUND":
    case "DROPSHIP_ORDER_INTAKE_NOT_FOUND":
    case "DROPSHIP_RMA_ITEM_NOT_FOUND":
    case "DROPSHIP_RETURN_POLICY_NOT_FOUND":
    case "DROPSHIP_RETURN_ECONOMICS_NOT_FOUND":
    case "DROPSHIP_NO_INSPECTION_CREDIT_BASIS_MISSING":
      return 404;
    case "DROPSHIP_RMA_IDEMPOTENCY_CONFLICT":
    case "DROPSHIP_RMA_STATUS_IDEMPOTENCY_CONFLICT":
    case "DROPSHIP_RMA_ALREADY_INSPECTED":
    case "DROPSHIP_RMA_ILLEGAL_TRANSITION":
    case "DROPSHIP_RMA_NOT_IN_NO_INSPECTION_REVIEW":
    case "DROPSHIP_RETURN_WINDOW_EXPIRED":
    case "DROPSHIP_RETURN_QUANTITY_EXCEEDED":
    case "DROPSHIP_RETURN_CANONICAL_SETTLEMENT_CONFLICT":
    case "DROPSHIP_RETURN_CREDIT_EXCEEDS_ORDER_DEBIT":
    case "DROPSHIP_RETURN_POLICY_REQUIRED":
    case "DROPSHIP_RETURN_POLICY_IDEMPOTENCY_CONFLICT":
    case "DROPSHIP_RETURN_POLICY_COMMAND_INCOMPLETE":
      return 409;
    case "DROPSHIP_WALLET_INSUFFICIENT_FUNDS":
      return 402;
    case "DROPSHIP_WALLET_ACCOUNT_NOT_ACTIVE":
    case "DROPSHIP_WALLET_CURRENCY_MISMATCH":
      return 409;
    default:
      return 500;
  }
}

function resolveIdempotencyKey(req: Request): string {
  const header = req.header("Idempotency-Key") ?? req.header("X-Idempotency-Key");
  const bodyKey = typeof req.body?.idempotencyKey === "string" ? req.body.idempotencyKey : null;
  const key = bodyKey ?? header;
  if (!key) {
    throw new DropshipError(
      "DROPSHIP_RETURN_INVALID_REQUEST",
      "Idempotency-Key header or idempotencyKey body field is required.",
    );
  }
  return key;
}

function adminActor(req: Request): { actorType: "admin"; actorId?: string } {
  return {
    actorType: "admin",
    actorId: sessionUser(req)?.id,
  };
}

function sessionUser(req: Request): SessionUser | null {
  const candidate = req.session.user as SessionUser | undefined;
  return candidate?.id ? candidate : null;
}

function parseStatusesQuery(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const statuses = value.flatMap((entry) => parseStatusesQuery(entry) ?? []);
    return statuses.length > 0 ? statuses : undefined;
  }
  const parsed = parseOptionalStringQuery(value);
  if (!parsed) return undefined;
  return parsed.split(",").map((status) => status.trim()).filter(Boolean);
}

function parseOptionalStringQuery(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return parseOptionalStringQuery(value[0]);
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function parseOptionalPositiveIntegerQuery(value: unknown): number | undefined {
  const parsed = parseOptionalStringQuery(value);
  if (!parsed) return undefined;
  const number = Number(parsed);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

function parsePositiveIntegerQuery(value: unknown, fallback: number): number {
  return parseOptionalPositiveIntegerQuery(value) ?? fallback;
}

function parsePositiveInteger(value: string | undefined, key: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new DropshipError("DROPSHIP_RETURN_INVALID_REQUEST", "Route parameter must be a positive integer.", {
      key,
      value,
    });
  }
  return parsed;
}
