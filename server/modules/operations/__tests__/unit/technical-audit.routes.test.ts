import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express, { type Request, type Response, type NextFunction } from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { TechnicalAuditCatalog, TechnicalAuditRuntime } from "@shared/types/technical-audit";

vi.mock("../../../../routes/middleware", () => ({
  requirePermission: (resource: string, action: string) => (req: Request, res: Response, next: NextFunction) => {
    if (!req.headers.authorization) return res.sendStatus(401);
    if (!String(req.headers.authorization).split(",").includes(resource + ":" + action)) return res.sendStatus(403);
    next();
  },
}));
vi.mock("../../application/technical-audit.service", () => ({readTechnicalAuditCatalog: vi.fn(), readTechnicalAuditRuntime: vi.fn()}));
import { registerTechnicalAuditRoutes } from "../../interfaces/http/technical-audit.routes";

describe("technical audit HTTP routes", () => {
  let server: Server, url: string;
  const catalog = vi.fn<() => TechnicalAuditCatalog>();
  const runtime = vi.fn<() => Promise<TechnicalAuditRuntime>>();
  beforeEach(async () => {
    catalog.mockReset().mockReturnValue({version:1} as TechnicalAuditCatalog);
    runtime.mockReset().mockResolvedValue({scope:"current_web_process_only"} as TechnicalAuditRuntime);
    const app = express();
    registerTechnicalAuditRoutes(app, catalog, runtime);
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/operations/technical-audit/";
  });
  afterEach(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  it.each(["catalog", "runtime"])("requires both capabilities on %s", async endpoint => {
    expect((await fetch(url + endpoint)).status).toBe(401);
    for (const authorization of ["operations:view", "operations:view_technical"])
      expect((await fetch(url + endpoint, {headers:{authorization}})).status).toBe(403);
    expect(catalog).not.toHaveBeenCalled(); expect(runtime).not.toHaveBeenCalled();
  });
  it("returns only authorized evidence, uncached, and hides errors", async () => {
    const headers = {authorization: "operations:view,operations:view_technical"};
    expect(await (await fetch(url + "catalog", {headers})).json()).toEqual({version:1});
    const result = await fetch(url + "runtime", {headers});
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(await result.json()).toEqual({scope:"current_web_process_only"});
    runtime.mockRejectedValueOnce(new Error("synthetic-private-error"));
    const failure = await fetch(url + "runtime", {headers});
    expect(failure.status).toBe(503);
    expect(await failure.text()).not.toContain("synthetic-private-error");
  });
});
