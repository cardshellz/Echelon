import { once } from "node:events";
import express from "express";
import { expect, it, vi } from "vitest";
import { createOpsPortalHostBoundaryMiddleware } from "../../../ops-portal-host-boundary";
import { registerLivenessRoute } from "../../http/liveness";

it("reports only process liveness without accessing a session or setting cookies", async () => {
  const app = express();
  const sessionAccess = vi.fn();
  app.use(createOpsPortalHostBoundaryMiddleware());
  registerLivenessRoute(app);
  app.use((_request, response) => {
    sessionAccess();
    response.sendStatus(404);
  });
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback port");
    const url = `http://127.0.0.1:${address.port}/api/health`;
    const result = await fetch(url);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.headers.has("set-cookie")).toBe(false);
    expect(await result.json()).toEqual({ ok: true });
    expect(sessionAccess).not.toHaveBeenCalled();
    expect((await fetch(url, { method: "POST" })).status).toBe(404);
    expect(sessionAccess).toHaveBeenCalledOnce();
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
});
