import type { Express, Request, Response } from "express";
import { requirePermission } from "../../../../routes/middleware";
import { logger } from "../../../../platform/observability/logger";
import {
  DropshipAdminVendorLifecycleService,
  makeDropshipAdminVendorLifecycleLogger,
  systemDropshipAdminVendorLifecycleClock,
} from "../../application/dropship-admin-vendor-lifecycle-service";
import { DropshipError } from "../../domain/errors";
import { PgDropshipAdminVendorLifecycleRepository } from "../../infrastructure/dropship-admin-vendor-lifecycle.repository";
import {
  createDropshipFinanceStepUpMiddleware,
  type DropshipFinanceStepUpDependencies,
} from "./dropship-finance-step-up.middleware";

type SessionUser = { id: string };

export function createDropshipAdminVendorLifecycleServiceFromEnv(): DropshipAdminVendorLifecycleService {
  return new DropshipAdminVendorLifecycleService({
    repository: new PgDropshipAdminVendorLifecycleRepository(),
    clock: systemDropshipAdminVendorLifecycleClock,
    logger: makeDropshipAdminVendorLifecycleLogger(),
  });
}

export function registerDropshipAdminVendorLifecycleRoutes(
  app: Express,
  service: DropshipAdminVendorLifecycleService = createDropshipAdminVendorLifecycleServiceFromEnv(),
  financeStepUpDeps?: DropshipFinanceStepUpDependencies,
): void {
  app.get(
    "/api/dropship/admin/vendors",
    requirePermission("dropship", "view"),
    async (req, res) => {
      try {
        const result = await service.listVendors({
          status: parseStatusQuery(req.query.status),
          search: parseOptionalStringQuery(req.query.search),
          page: parseNumberQuery(req.query.page, 1),
          limit: parseNumberQuery(req.query.limit, 50),
        });
        return res.json(result);
      } catch (error) {
        return sendLifecycleError(res, error);
      }
    },
  );

  app.post(
    "/api/dropship/admin/vendors/:vendorId/pause",
    requirePermission("dropship", "manage_operations"),
    async (req, res) => {
      try {
        const result = await service.pauseVendor({
          vendorId: parsePositiveInteger(req.params.vendorId, "vendorId"),
          reason: req.body?.reason,
          idempotencyKey: extractIdempotencyKey(req),
          actor: { actorType: "admin", actorId: sessionUser(req)?.id },
        });
        return res.json(result);
      } catch (error) {
        return sendLifecycleError(res, error);
      }
    },
  );

  app.post(
    "/api/dropship/admin/vendors/:vendorId/resume",
    requirePermission("dropship", "manage_operations"),
    async (req, res) => {
      try {
        const result = await service.resumeVendor({
          vendorId: parsePositiveInteger(req.params.vendorId, "vendorId"),
          reason: req.body?.reason,
          idempotencyKey: extractIdempotencyKey(req),
          actor: { actorType: "admin", actorId: sessionUser(req)?.id },
        });
        return res.json(result);
      } catch (error) {
        return sendLifecycleError(res, error);
      }
    },
  );

  app.post(
    "/api/dropship/admin/vendors/:vendorId/suspend",
    requirePermission("dropship", "manage_operations"),
    async (req, res) => {
      try {
        const result = await service.suspendVendor({
          vendorId: parsePositiveInteger(req.params.vendorId, "vendorId"),
          reason: req.body?.reason,
          idempotencyKey: extractIdempotencyKey(req),
          actor: { actorType: "admin", actorId: sessionUser(req)?.id },
        });
        return res.json(result);
      } catch (error) {
        return sendLifecycleError(res, error);
      }
    },
  );

  app.get(
    "/api/dropship/admin/vendors/:vendorId/wallet-settlement-preview",
    requirePermission("dropship", "view"),
    async (req, res) => {
      try {
        const result = await service.previewVendorWalletSettlement({
          vendorId: parsePositiveInteger(req.params.vendorId, "vendorId"),
          waiveProcessingFee: req.query.waiveProcessingFee === "true",
        });
        return res.json(result);
      } catch (error) {
        return sendLifecycleError(res, error);
      }
    },
  );

  app.post(
    "/api/dropship/admin/vendors/:vendorId/settle-wallet",
    createDropshipFinanceStepUpMiddleware("settle_wallet", financeStepUpDeps),
    async (req, res) => {
      try {
        const authorizeBankMandate = req.body?.authorizeBankMandate !== false;
        const result = await service.settleVendorWallet({
          vendorId: parsePositiveInteger(req.params.vendorId, "vendorId"),
          method: req.body?.method ?? "stripe_refund",
          externalReference:
            typeof req.body?.externalReference === "string" && req.body.externalReference.trim()
              ? req.body.externalReference.trim()
              : undefined,
          allowPartialStripeOnly: req.body?.allowPartialStripeOnly === true,
          waiveProcessingFee: req.body?.waiveProcessingFee === true,
          waiveReturnWindowHold: req.body?.waiveReturnWindowHold === true,
          waiveAchCoolingHold: req.body?.waiveAchCoolingHold === true,
          authorizeBankMandate,
          mandateAcceptance: authorizeBankMandate ? extractMandateAcceptance(req) : undefined,
          reason: req.body?.reason,
          idempotencyKey: extractIdempotencyKey(req),
          actor: { actorType: "admin", actorId: sessionUser(req)?.id },
        });
        return res.json(result);
      } catch (error) {
        return sendLifecycleError(res, error);
      }
    },
  );

  app.post(
    "/api/dropship/admin/vendors/:vendorId/reconcile-queued-settlement",
    requirePermission("dropship", "manage_operations"),
    async (req, res) => {
      try {
        const vendorId = parsePositiveInteger(req.params.vendorId, "vendorId");
        const reconciled = await service.reconcileQueuedWalletSettlements({
          vendorId,
          actor: { actorType: "admin", actorId: sessionUser(req)?.id },
        });
        return res.json(reconciled);
      } catch (error) {
        return sendLifecycleError(res, error);
      }
    },
  );

  app.post(
    "/api/dropship/admin/vendors/:vendorId/close",
    createDropshipFinanceStepUpMiddleware("close_vendor", financeStepUpDeps),
    async (req, res) => {
      try {
        const result = await service.closeVendor({
          vendorId: parsePositiveInteger(req.params.vendorId, "vendorId"),
          waiveReturnWindowHold: req.body?.waiveReturnWindowHold === true,
          reason: req.body?.reason,
          idempotencyKey: extractIdempotencyKey(req),
          actor: { actorType: "admin", actorId: sessionUser(req)?.id },
        });
        return res.json(result);
      } catch (error) {
        return sendLifecycleError(res, error);
      }
    },
  );

  app.post(
    "/api/dropship/admin/vendors/:vendorId/qa-test-mode",
    createDropshipFinanceStepUpMiddleware("set_qa_test_mode", financeStepUpDeps),
    async (req, res) => {
      try {
        const result = await service.setQaTestMode({
          vendorId: parsePositiveInteger(req.params.vendorId, "vendorId"),
          enabled: req.body?.enabled,
          reason: req.body?.reason,
          idempotencyKey: extractIdempotencyKey(req),
          actor: { actorType: "admin", actorId: sessionUser(req)?.id },
        });
        return res.json(result);
      } catch (error) {
        return sendLifecycleError(res, error);
      }
    },
  );

  app.get(
    "/api/dropship/admin/vendors/:vendorId/reset-test-preview",
    requirePermission("dropship", "manage_operations"),
    async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const preview = await service.previewTestReset({
          vendorId: parseResetVendorId(req.params.vendorId),
        });
        return res.json(preview);
      } catch (error) {
        return sendLifecycleError(res, error);
      }
    },
  );

  app.post(
    "/api/dropship/admin/vendors/:vendorId/reset-test",
    createDropshipFinanceStepUpMiddleware("reset_test", financeStepUpDeps),
    async (req, res) => {
      try {
        const { cancelOpenTestOrdersAndRmas, wipeTestWalletBalance } = req.body ?? {};
        if ((cancelOpenTestOrdersAndRmas !== undefined && typeof cancelOpenTestOrdersAndRmas !== "boolean")
          || (wipeTestWalletBalance !== undefined && typeof wipeTestWalletBalance !== "boolean")) {
          throw new DropshipError("DROPSHIP_INVALID_VENDOR_LIFECYCLE_REQUEST", "Reset flags must be boolean.", { retryable: false });
        }
        const result = await service.resetTestVendor({
          vendorId: parseResetVendorId(req.params.vendorId),
          confirmation: req.body?.confirmation,
          cancelOpenTestOrdersAndRmas: cancelOpenTestOrdersAndRmas === true,
          wipeTestWalletBalance: wipeTestWalletBalance === true,
          reason: req.body?.reason,
          idempotencyKey: extractIdempotencyKey(req),
          actor: { actorType: "admin", actorId: sessionUser(req)?.id },
        });
        return res.json(result);
      } catch (error) {
        return sendLifecycleError(res, error);
      }
    },
  );
}

function extractMandateAcceptance(req: Request): { ipAddress: string; userAgent: string } {
  const cfIp = req.header("cf-connecting-ip")?.trim();
  const forwarded = req.header("x-forwarded-for")?.split(",")[0]?.trim();
  const rawIp = cfIp || forwarded || req.ip?.trim() || "127.0.0.1";
  const ipAddress = rawIp.startsWith("::ffff:") ? rawIp.slice(7) : rawIp;
  const userAgent = (req.get("user-agent")?.trim() || "CardShellz-Echelon-Admin/1.0").slice(0, 500);
  return {
    ipAddress: ipAddress || "127.0.0.1",
    userAgent,
  };
}

function sessionUser(req: Request): SessionUser | null {
  const candidate = req.session?.user as SessionUser | undefined;
  return candidate?.id ? candidate : null;
}

function extractIdempotencyKey(req: Request): string {
  const headerKey = req.header("Idempotency-Key")?.trim();
  const bodyKey = typeof req.body?.idempotencyKey === "string" ? req.body.idempotencyKey.trim() : "";
  return headerKey || bodyKey;
}

function parseResetVendorId(raw: unknown): number {
  if (typeof raw !== "string" || !/^[1-9][0-9]*$/.test(raw)) {
    throw new DropshipError("DROPSHIP_INVALID_VENDOR_ID", "vendorId must be a positive integer.", {
      field: "vendorId", retryable: false,
    });
  }
  return Number(raw);
}

function parsePositiveInteger(raw: unknown, field: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new DropshipError(
      "DROPSHIP_INVALID_VENDOR_ID",
      `${field} must be a positive integer.`,
      { field, retryable: false },
    );
  }
  return n;
}

function parseOptionalStringQuery(value: unknown): string | undefined {
  if (Array.isArray(value)) return parseOptionalStringQuery(value[0]);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseNumberQuery(value: unknown, fallback: number): number {
  const raw = parseOptionalStringQuery(value);
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function parseStatusQuery(
  value: unknown,
): "all" | "onboarding" | "active" | "paused" | "lapsed" | "suspended" | "closed" {
  const raw = parseOptionalStringQuery(value);
  if (
    raw === "onboarding"
    || raw === "active"
    || raw === "paused"
    || raw === "lapsed"
    || raw === "suspended"
    || raw === "closed"
  ) {
    return raw;
  }
  return "all";
}

const CONFLICT_CODES = new Set([
  "DROPSHIP_IDEMPOTENCY_CONFLICT",
  "DROPSHIP_VENDOR_TEST_RESET_DISABLED",
  "DROPSHIP_VENDOR_CLOSE_BLOCKED",
  "DROPSHIP_VENDOR_PAUSE_INVALID_STATE",
  "DROPSHIP_VENDOR_CLOSED_IMMUTABLE",
  "DROPSHIP_VENDOR_NOT_QA_TEST_ACCOUNT",
  "DROPSHIP_VENDOR_TEST_RESET_ACTIVE_ORDERS_BLOCKED",
  "DROPSHIP_QA_RESET_ORDER_STOP_BLOCKED",
  "DROPSHIP_VENDOR_RETURN_WINDOW_HOLD_ACTIVE",
  "DROPSHIP_VENDOR_FRESH_ACH_HOLD_ACTIVE",
  "DROPSHIP_VENDOR_WALLET_SETTLEMENT_BLOCKED",
  "DROPSHIP_STRIPE_WALLET_SETTLEMENT_DISABLED",
  "DROPSHIP_WALLET_SETTLEMENT_RECONCILIATION_REQUIRED",
  "DROPSHIP_WALLET_SETTLEMENT_PENDING_FUNDS_BLOCKED",
  "DROPSHIP_WALLET_NEGATIVE_BALANCE_BLOCKED",
  "DROPSHIP_WALLET_STRIPE_REFUND_CAPACITY_INSUFFICIENT",
  "DROPSHIP_EXTERNAL_PAYOUT_RESTRICTED",
  "DROPSHIP_STRIPE_TOPUP_CIRCUIT_BREAKER_TRIPPED",
]);

function sendLifecycleError(res: Response, error: unknown): Response {
  if (error instanceof DropshipError) {
    const status = error.code === "DROPSHIP_VENDOR_NOT_FOUND"
      ? 404
      : CONFLICT_CODES.has(error.code)
        ? 409
        : 400;
    return res.status(status).json({
      error: {
        code: error.code,
        message: error.message,
        context: error.context ?? {},
      },
    });
  }
  logger.error("dropship.admin_vendor_lifecycle.unhandled_error", {
    error: error instanceof Error ? error.message : String(error),
  });
  return res.status(500).json({
    error: {
      code: "DROPSHIP_ADMIN_VENDOR_LIFECYCLE_ERROR",
      message: "Vendor lifecycle request failed.",
    },
  });
}
