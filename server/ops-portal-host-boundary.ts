import type { NextFunction, Request, RequestHandler, Response } from "express";
import { isOpsPortalHost } from "./ops-portal-branding";

/**
 * Determines whether an incoming API request path is part of the public/vendor
 * `.ops` portal surface allowed on `cardshellz.io` (`F-16` / Owner Decision #5).
 *
 * Internal staff, WMS, OMS, procurement, finance, and `/api/dropship/admin/*`
 * routes return `false` (`404 Not Found`) on `cardshellz.io` / `www.cardshellz.io`.
 */
export function isAllowedOpsPortalApiPath(rawPath: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return false;
  }

  // Collapse duplicate slashes and strip any query string if present.
  const withoutQuery = decoded.split("?")[0] ?? "";
  const normalized = withoutQuery.replace(/\/{2,}/g, "/");
  if (!normalized.startsWith("/")) {
    return false;
  }

  // Reject any dot-segment path traversal attempt outright.
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return false;
  }

  if (normalized === "/api/health" || normalized === "/api/health/") {
    return true;
  }

  if (
    normalized === "/api/webhooks/stripe-dropship"
    || normalized === "/api/webhooks/stripe-dropship/"
    || normalized.startsWith("/api/webhooks/dropship/")
  ) {
    return true;
  }

  // Explicitly block all staff/admin dropship endpoints on cardshellz.io.
  if (
    normalized === "/api/dropship/admin"
    || normalized.startsWith("/api/dropship/admin/")
  ) {
    return false;
  }

  return normalized.startsWith("/api/dropship/");
}

export function createOpsPortalHostBoundaryMiddleware(): RequestHandler {
  return function opsPortalHostBoundary(req: Request, res: Response, next: NextFunction): void {
    if (!isOpsPortalHost(req.hostname)) {
      next();
      return;
    }

    const requestPath = req.originalUrl || req.path || "/";
    const pathOnly = requestPath.split("?")[0] ?? "/";

    // Block internal staff WebSocket and non-.ops API surfaces on cardshellz.io.
    if (pathOnly === "/ws" || pathOnly.startsWith("/ws/") || pathOnly.startsWith("/api")) {
      if (!isAllowedOpsPortalApiPath(pathOnly)) {
        res.status(404).json({
          error: {
            code: "NOT_FOUND",
            message: "Not found.",
          },
        });
        return;
      }
    }

    next();
  };
}
