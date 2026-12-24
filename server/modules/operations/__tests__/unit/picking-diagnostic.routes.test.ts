import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express, { type Request, type Response, type NextFunction } from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { readPickingDiagnostic } from "../../application/picking-diagnostic.service";

vi.mock("../../../../db", () => ({ pool: {} }));
vi.mock("../../../../routes/middleware", () => ({
  requirePermission: (resource: string, action: string) => (req: Request, res: Response, next: NextFunction) => {
    if (!req.headers.authorization) return res.sendStatus(401);
    if (!String(req.headers.authorization).split(",").includes(resource + ":" + action)) return res.sendStatus(403);
    next();
  },
}));
import { registerPickingDiagnosticRoutes } from "../../interfaces/http/picking-diagnostic.routes";
const grants = ["operations:view", "operations:view_technical", "orders:view", "picking:view", "inventory:view"];
describe("picking diagnostic HTTP route", () => {
  let server: Server, url: string;
  const read = vi.fn<(id: number) => ReturnType<typeof readPickingDiagnostic>>();
  beforeEach(async () => {
    read.mockReset().mockResolvedValue(null);
    const app = express();
    registerPickingDiagnosticRoutes(app, read);
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/operations/diagnostics/picking/";
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  it("rejects unauthenticated users without reading data", async () => {
    expect((await fetch(url + "7")).status).toBe(401);
    expect(read).not.toHaveBeenCalled();
  });
  it.each(grants)("requires %s independently", async missing => {
    expect((await fetch(url + "7", { headers: { authorization: grants.filter(g => g !== missing).join(",") } })).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
  });
  it.each(["0", "-1", "1x", "2147483648"])("rejects invalid order ID %s", async id => {
    expect((await fetch(url + id, { headers: { authorization: grants.join(",") } })).status).toBe(400);
    expect(read).not.toHaveBeenCalled();
  });
  it("does not cache or leak operational errors", async () => {
    read.mockRejectedValueOnce(new Error("synthetic-private-data"));
    const result = await fetch(url + "7", { headers: { authorization: grants.join(",") } });
    expect(result.status).toBe(503);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(await result.text()).not.toContain("synthetic-private-data");
  });
  it("returns a distinct missing-order answer for an authorized read", async () => {
    const result = await fetch(url + "7", { headers: { authorization: grants.join(",") } });
    expect(result.status).toBe(404);
    expect(read).toHaveBeenCalledWith(7);
  });
});
