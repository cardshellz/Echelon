import bcrypt from "bcrypt";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { hasPermission, identityStorage, readStaffCredentialState } from "../../../identity";
import { logger } from "../../../../platform/observability/logger";

export const DROPSHIP_ADMIN_STEP_UP_PASSWORD_HEADER = "x-dropship-admin-password";
const MAX_FAILED_STEP_UP_ATTEMPTS = 5;
const STEP_UP_LOCKOUT_WINDOW_MS = 15 * 60 * 1000;

interface StepUpAttemptRecord {
  failures: number;
  windowStartedAtMs: number;
}

export interface DropshipFinanceStepUpDependencies {
  hasPermissionFn?: (userId: string, resource: string, action: string) => Promise<boolean>;
  loadActiveUserFn?: (userId: string) => Promise<{
    id: string;
    active: number | null;
    password: string;
    mustChangePassword: boolean;
  } | null>;
  comparePasswordFn?: (plain: string, hashed: string) => Promise<boolean>;
  nowMs?: () => number;
}

const defaultAttemptStore = new Map<string, StepUpAttemptRecord>();

export function clearDropshipFinanceStepUpAttemptsForTest(): void {
  defaultAttemptStore.clear();
}

async function defaultLoadActiveUser(userId: string) {
  const [user, credState] = await Promise.all([
    identityStorage.getUser(userId),
    readStaffCredentialState(userId),
  ]);
  if (!user) return null;
  return {
    id: user.id,
    active: user.active,
    password: user.password,
    mustChangePassword: Boolean(credState?.mustChangePassword),
  };
}

/**
 * Enforces two independent safeguards on every money-moving or QA-fencing
 * Dropship Admin endpoint (`settle-wallet`, `manual-credit`, `usdc/confirmed-credit`,
 * `close`, `qa-test-mode`, `reset-test`):
 *
 * 1. **Owner / Finance Authority**: Ordinary staff delegated `dropship:manage_operations`
 *    cannot authorize money movement or QA test mode. The actor must hold explicit
 *    `dropship:manage_finance`, OR hold full system owner authority
 *    (`dropship:manage_operations` + `users:manage_roles`).
 * 2. **Live Step-Up Password Re-Authentication**: Verifies the operator's current
 *    Echelon password against `identity.users` (`active === 1`, `mustChangePassword === false`)
 *    on every request, with a 5-attempt / 15-minute brute-force lockout. Prevents an
 *    unattended browser session or stolen session cookie from moving money or minting credits.
 */
export function createDropshipFinanceStepUpMiddleware(
  actionName: string,
  deps: DropshipFinanceStepUpDependencies = {},
  attemptStore: Map<string, StepUpAttemptRecord> = defaultAttemptStore,
): RequestHandler {
  const checkPermission = deps.hasPermissionFn ?? hasPermission;
  const loadUser = deps.loadActiveUserFn ?? defaultLoadActiveUser;
  const comparePassword = deps.comparePasswordFn ?? ((plain: string, hashed: string) => bcrypt.compare(plain, hashed));
  const nowMsFn = deps.nowMs ?? (() => Date.now());

  return async (req: Request, res: Response, next: NextFunction) => {
    const sessionUser = req.session?.user as { id?: string } | undefined;
    const userId = sessionUser?.id?.trim();
    if (!userId) {
      return res.status(401).json({
        error: {
          code: "DROPSHIP_AUTH_REQUIRED",
          message: "Authentication required.",
        },
      });
    }

    const nowMs = nowMsFn();
    const clientIp =
      req.header("cf-connecting-ip")?.trim()
      || req.header("x-forwarded-for")?.split(",")[0]?.trim()
      || req.ip
      || "unknown";
    const lockKey = `${userId}:${clientIp}`;
    const existingAttempt = attemptStore.get(lockKey);
    if (existingAttempt) {
      if (nowMs - existingAttempt.windowStartedAtMs >= STEP_UP_LOCKOUT_WINDOW_MS) {
        attemptStore.delete(lockKey);
      } else if (existingAttempt.failures >= MAX_FAILED_STEP_UP_ATTEMPTS) {
        logger.warn("dropship.admin_finance.step_up_locked", {
          code: "DROPSHIP_FINANCE_STEP_UP_LOCKED",
          message: "Blocked Dropship finance action due to repeated failed password confirmations.",
          context: { userId, actionName, clientIp, failures: existingAttempt.failures },
        });
        return res.status(429).json({
          error: {
            code: "DROPSHIP_FINANCE_STEP_UP_LOCKED",
            message: "Too many failed password confirmations. Wait 15 minutes before retrying financial actions.",
          },
        });
      }
    }

    const hasExplicitFinance = await checkPermission(userId, "dropship", "manage_finance");
    let authorized = hasExplicitFinance;
    if (!authorized) {
      const [hasDropshipOps, hasRoleAdmin] = await Promise.all([
        checkPermission(userId, "dropship", "manage_operations"),
        checkPermission(userId, "users", "manage_roles"),
      ]);
      authorized = hasDropshipOps && hasRoleAdmin;
    }

    if (!authorized) {
      logger.warn("dropship.admin_finance.authority_denied", {
        code: "DROPSHIP_FINANCE_AUTHORITY_REQUIRED",
        message: "Denied Dropship financial action for staff without dropship:manage_finance or owner authority.",
        context: { userId, actionName },
      });
      return res.status(403).json({
        error: {
          code: "DROPSHIP_FINANCE_AUTHORITY_REQUIRED",
          message: "Financial permission (dropship:manage_finance or full Owner/Administrator) is required for wallet settlements, credits, and QA test controls.",
        },
      });
    }

    const headerPassword = req.header(DROPSHIP_ADMIN_STEP_UP_PASSWORD_HEADER);
    const bodyPassword =
      req.body && typeof req.body === "object" && typeof (req.body as Record<string, unknown>).currentPassword === "string"
        ? ((req.body as Record<string, unknown>).currentPassword as string)
        : undefined;
    const providedPassword = headerPassword ?? bodyPassword ?? "";

    // Strip password from req.body immediately so downstream routes never log or hash it.
    if (req.body && typeof req.body === "object" && "currentPassword" in req.body) {
      delete (req.body as Record<string, unknown>).currentPassword;
    }

    if (!providedPassword.trim()) {
      return res.status(401).json({
        error: {
          code: "DROPSHIP_FINANCE_STEP_UP_REQUIRED",
          message: "Enter your Echelon admin password to authorize this financial action.",
        },
      });
    }

    const liveUser = await loadUser(userId);
    if (!liveUser || liveUser.active !== 1 || liveUser.mustChangePassword) {
      return res.status(403).json({
        error: {
          code: "DROPSHIP_FINANCE_STEP_UP_ACCOUNT_INELIGIBLE",
          message: "Your staff account is inactive or requires a password change before authorizing financial actions.",
        },
      });
    }

    const matched = await comparePassword(providedPassword, liveUser.password);
    if (!matched) {
      const current = attemptStore.get(lockKey);
      const nextFailures =
        current && nowMs - current.windowStartedAtMs < STEP_UP_LOCKOUT_WINDOW_MS
          ? current.failures + 1
          : 1;
      attemptStore.set(lockKey, {
        failures: nextFailures,
        windowStartedAtMs:
          current && nowMs - current.windowStartedAtMs < STEP_UP_LOCKOUT_WINDOW_MS
            ? current.windowStartedAtMs
            : nowMs,
      });
      logger.warn("dropship.admin_finance.step_up_failed", {
        code: "DROPSHIP_FINANCE_STEP_UP_INVALID",
        message: "Dropship financial step-up password confirmation failed.",
        context: { userId, actionName, clientIp, failures: nextFailures },
      });
      return res.status(403).json({
        error: {
          code: "DROPSHIP_FINANCE_STEP_UP_INVALID",
          message: "Incorrect Echelon admin password. Financial action was not executed.",
        },
      });
    }

    attemptStore.delete(lockKey);
    return next();
  };
}
