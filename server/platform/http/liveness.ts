import type { Express } from "express";

/** Process liveness only. Session, database and worker health need separate probes. */
export function registerLivenessRoute(app: Express): void {
  app.get("/api/health", (_request, response) => {
    response.set("Cache-Control", "no-store").json({ ok: true });
  });
}
