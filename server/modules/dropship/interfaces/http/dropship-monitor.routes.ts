import { timingSafeEqual } from "node:crypto";
import type { Express, Request } from "express";
import { z } from "zod";
import { isOpsPortalHost } from "../../../../ops-portal-branding";
import { logger } from "../../../../platform/observability/logger";
import { dropshipMonitorSnapshot, type DropshipMonitorSnapshot } from "../../application/dropship-monitor";

const PATH = "/api/internal/dropship/monitor";
const TOKEN_FORMAT = /^[a-f0-9]{64}$/;
const REPEATED_PATTERN = /^(.{1,32})\1+$/;
const BEARER_PREFIX = "Bearer ";

interface MonitorRouteOptions {
  token: string | undefined;
  observe: () => Promise<DropshipMonitorSnapshot>;
}

function authorized(request: Request, expected: Buffer): boolean {
  // Node may discard duplicate Authorization values on the ordinary headers object.
  const headers = request.headersDistinct.authorization;
  if (headers?.length !== 1 || !headers[0].startsWith(BEARER_PREFIX)) return false;
  const presented = headers[0].slice(BEARER_PREFIX.length);
  return TOKEN_FORMAT.test(presented) && timingSafeEqual(Buffer.from(presented, "hex"), expected);
}

function isPortalRequest(request: Request): boolean {
  // Check the direct host as well when trust proxy enables X-Forwarded-Host.
  const hosts = [request.hostname, request.get("host")?.split(":")[0]];
  return hosts.some((host) => isOpsPortalHost(host?.replace(/\.$/, "")));
}

export function registerDropshipMonitorRoute(app: Express, options: MonitorRouteOptions): void {
  // Provision a dedicated 32-random-byte secret, lowercase hex. Reject common placeholder patterns.
  const expected = options.token && TOKEN_FORMAT.test(options.token) && !REPEATED_PATTERN.test(options.token)
    ? Buffer.from(options.token, "hex") : null;
  if (!expected && options.token !== undefined) {
    logger.error("dropship.monitor.disabled", { code: "DROPSHIP_MONITOR_INVALID_CONFIG" });
  }
  app.all(PATH, async (request, response) => {
    response.set("Cache-Control", "no-store");
    if (!expected || isPortalRequest(request) || request.originalUrl !== PATH) {
      response.status(404).end();
      return;
    }
    if (request.method !== "GET") {
      response.set("Allow", "GET").status(405).end();
      return;
    }
    if (!authorized(request, expected)) {
      response.set("WWW-Authenticate", "Bearer").status(401).end();
      return;
    }
    try {
      response.json(dropshipMonitorSnapshot.parse(await options.observe()));
    } catch (error) {
      // Never serialize database errors, rows or request headers to the caller or logs.
      logger.error("dropship.monitor.unavailable", {
        code: error instanceof z.ZodError ? "DROPSHIP_MONITOR_INVALID_DATA" : "DROPSHIP_MONITOR_READ_FAILED",
      });
      response.status(503).end();
    }
  });
}
