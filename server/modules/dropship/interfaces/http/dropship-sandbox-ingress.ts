import type { Express } from "express";
import { TLSSocket } from "node:tls";
import { isAllowedOpsPortalApiPath } from "../../../../ops-portal-host-boundary";
import { dropshipSandboxOrigin } from "../../domain/dropship-sandbox";

function allowsSandboxPath(path: string): boolean {
  // Express matches routes case-insensitively. Reject ambiguous path
  // delimiters before applying the portal's staff/admin exclusion.
  if (path.includes("//") || path.includes("\\") || /%(?:25|2f|3f|5c)/i.test(path)) return false;
  if (path === "/api/internal/dropship/monitor") return true;
  return isAllowedOpsPortalApiPath(path.toLowerCase())
    || path === "/dropship-portal" || path.startsWith("/dropship-portal/")
    || path.startsWith("/assets/");
}

/** Install before parsers, sessions, logging and handlers. A local TLS proxy
 * must replace (never append) the scheme, preserve Host, and strip forwarding
 * overrides. The isolated network must exclude other clients on loopback. */
export function installDropshipSandboxIngress(app: Express, env: NodeJS.ProcessEnv): boolean {
  const origin = dropshipSandboxOrigin(env);
  if (!origin) return false;
  const { host, hostname } = new URL(origin);
  app.use((req, res, next) => {
    const headers = req.headersDistinct;
    const socket = req.socket;
    const directTls = socket instanceof TLSSocket;
    const scheme = headers["x-forwarded-proto"];
    const secure = directTls
      ? "servername" in socket && socket.servername === hostname && scheme === undefined
      : scheme?.length === 1 && scheme[0] === "https";
    if (socket.remoteAddress !== "127.0.0.1" || !secure
        || headers.host?.length !== 1 || headers.host[0] !== host
        || headers.forwarded || headers["x-forwarded-host"] || headers["x-forwarded-port"]
        || !req.originalUrl.startsWith("/") || req.originalUrl.startsWith("//")) {
      res.set("Cache-Control", "no-store").status(421).end();
      return;
    }
    if (req.path === "/" && req.method === "GET") {
      res.redirect(302, "/dropship-portal");
      return;
    }
    if (!allowsSandboxPath(req.path) || headers.upgrade) {
      res.set("Cache-Control", "no-store").status(404).end();
      return;
    }
    next();
  });
  return true;
}
