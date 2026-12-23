import type { RequestHandler } from "express";
import { getContext } from "./log-context";
import { recordTechnicalAttempt, technicalCorrelationId, technicalRouteTemplate } from "./technical-attempts";

export interface HttpRequestLog {
  method: string;
  path: string;
  status: number;
  durationMs: number;
  completed: boolean;
  correlationId: string | null;
}

function writeHttp(entry: HttpRequestLog): void {
  recordTechnicalAttempt({ kind: "http", name: `${entry.method} ${entry.path}`, correlationId: entry.correlationId,
    status: entry.status, durationMs: entry.durationMs,
    outcome: !entry.completed ? "disconnected" : entry.status >= 500 ? "failed" : entry.status >= 400 ? "rejected" : "completed" });
}

/** Metadata only. Use the registered route template rather than a raw URL,
 * which can contain customer identities, tokens or arbitrary user input.
 * A terminal response is transport evidence, never a business commit. */
export function createHttpRequestLogger(
  write: (entry: HttpRequestLog) => void = writeHttp,
  now: () => number = () => performance.now(),
): RequestHandler {
  return (req, res, next) => {
    if (!req.path.startsWith("/api/") && !req.path.startsWith("/webhooks/")) return next();
    const start = now();
    const method = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(req.method) ? req.method : "OTHER";
    const correlationId = technicalCorrelationId(getContext()?.correlationId);
    const complete = () => {
      res.off("finish", complete);
      res.off("close", complete);
      // Read only the matched route template at finish, never a substituted URL.
      write({ method, path: technicalRouteTemplate(req.route?.path), status: res.statusCode,
        durationMs: Math.max(0, Math.round(now() - start)), completed: res.writableFinished, correlationId });
    };
    res.once("finish", complete);
    res.once("close", complete);
    next();
  };
}
