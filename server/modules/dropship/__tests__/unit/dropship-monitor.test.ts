import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type RequestOptions, type Server } from "node:http";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOpsPortalHostBoundaryMiddleware } from "../../../../ops-portal-host-boundary";
import { observeDropship } from "../../application/dropship-monitor";
import { staleProcessingMinutesFromEnv } from "../../infrastructure/dropship-order-processing-config";
import { registerDropshipMonitorFromEnv } from "../../monitor.api";

const mock = vi.hoisted(() => ({
  createPool: vi.fn(), query: vi.fn(), release: vi.fn(), end: vi.fn(), error: vi.fn(),
}));
vi.mock("../../../../db", () => ({ createSideChannelPool: mock.createPool }));
vi.mock("../../../../platform/observability/logger", () => ({ logger: { error: mock.error } }));

const now = new Date("2026-12-01T12:00:00Z");
const empty = { oldestDueAt: null, oldestPollAt: null, unpolledStores: 0, uncertainPayments: 0 };
const path = "/api/internal/dropship/monitor";
const token = createHash("sha256").update("monitor fixture only").digest("hex");
const authorization = "Bearer " + token;
const host = "app.example.test";

describe("dropship monitor observations", () => {
  it("distinguishes just-due work, missing polls and uncertain reloads", async () => {
    const read = vi.fn().mockResolvedValue({ ...empty, oldestDueAt: now, unpolledStores: 2, uncertainPayments: 1 });
    expect(await observeDropship({ read }, () => now)).toEqual({
      version: 1, observedAtMs: now.getTime(), oldestDueOrderAgeMs: 0,
      oldestPollAgeMs: null, unpolledStores: 2, uncertainPayments: 1,
    });
    expect(read).toHaveBeenCalledWith(now);
  });

  it.each([-1, 0.5, null, "1", Number.MAX_SAFE_INTEGER + 1])("rejects invalid count %s", async (count) => {
    const read = vi.fn().mockResolvedValue({ ...empty, unpolledStores: count });
    await expect(observeDropship({ read }, () => now)).rejects.toThrow();
    read.mockResolvedValue({ ...empty, uncertainPayments: count });
    await expect(observeDropship({ read }, () => now)).rejects.toThrow();
  });

  it("rejects future cursors and invalid clocks", async () => {
    const read = vi.fn().mockResolvedValue({ ...empty, oldestPollAt: new Date(now.getTime() + 1) });
    await expect(observeDropship({ read }, () => new Date(NaN))).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    await expect(observeDropship({ read }, () => now)).rejects.toThrow();
  });

  it("shares the sweep's claim expiry configuration", () => {
    expect(staleProcessingMinutesFromEnv({})).toBe(30);
    expect(staleProcessingMinutesFromEnv({ DROPSHIP_ORDER_PROCESSING_STALE_PROCESSING_MINUTES: "0" })).toBe(30);
    expect(staleProcessingMinutesFromEnv({ DROPSHIP_ORDER_PROCESSING_STALE_PROCESSING_MINUTES: "17" })).toBe(17);
  });
});

describe("authenticated dropship monitor HTTP boundary", () => {
  let server: Server;
  const session = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mock.query.mockReset().mockResolvedValue({ rows: [empty] });
    mock.end.mockResolvedValue(undefined);
    mock.createPool.mockReturnValue({
      on: vi.fn(), end: mock.end,
      connect: async () => ({ query: mock.query, release: mock.release }),
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (server?.listening) {
      server.close();
      await once(server, "close");
    }
    expect(session).not.toHaveBeenCalled();
  });

  async function listen(configured: string | undefined): Promise<void> {
    vi.stubEnv("DROPSHIP_MONITOR_TOKEN", configured);
    const app = express();
    server = createServer(app);
    app.set("trust proxy", 1);
    app.use(createOpsPortalHostBoundaryMiddleware());
    registerDropshipMonitorFromEnv(app, server);
    app.use((_request, response) => { session(); response.sendStatus(403); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }

  function get(options: RequestOptions = {}): Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: string }> {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback port");
    return new Promise((resolve, reject) => {
      request({ hostname: "127.0.0.1", port: address.port, headers: { host, authorization }, path, ...options }, response => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (part: string) => { body += part; });
        response.on("error", reject);
        response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
      }).on("error", reject).end();
    });
  }

  it("keeps the production route between the portal and session middleware", () => {
    const source = readFileSync("server/index.ts", "utf8");
    expect(source).toMatch(/app\.use\(createOpsPortalHostBoundaryMiddleware\(\)\);[\s\S]*registerDropshipMonitorFromEnv\(app, httpServer\);\s*app\.use\(sessionMiddleware\);/);
  });

  it.each([undefined, "", token.slice(1), token.toUpperCase(), "a".repeat(64), "0123456789abcdef".repeat(4)])(
    "stays disabled on missing or malformed configuration %#", async configured => {
      await listen(configured);
      expect((await get()).status).toBe(404);
      expect(mock.createPool).not.toHaveBeenCalled();
    });

  it("fails closed for missing, malformed, incorrect and duplicate credentials", async () => {
    await listen(token);
    for (const value of [undefined, token, authorization + "0", "Bearer " + "0".repeat(64), [authorization, authorization]]) {
      const headers = Array.isArray(value)
        ? ["Host", host, ...value.flatMap(item => ["Authorization", item])]
        : value ? { host, authorization: value } : { host };
      const result = await get({ headers });
      expect(result.status).toBe(401);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.body).toBe("");
    }
    expect(mock.createPool).not.toHaveBeenCalled();
  });

  it("blocks both portal hosts, proxy variants, query strings and non-GET methods", async () => {
    await listen(token);
    for (const headers of [
      { host: "cardshellz.io" }, { host: "www.cardshellz.io" }, { host: "cardshellz.io." },
      { host: "cardshellz.io", "x-forwarded-host": host }, { host, "x-forwarded-host": "cardshellz.io" },
    ]) expect((await get({ headers: { ...headers, authorization } })).status).toBe(404);
    expect((await get({ path: path + "?token=test" })).status).toBe(404);
    for (const method of ["HEAD", "POST", "PUT", "DELETE"]) expect((await get({ method })).status).toBe(405);
    expect(mock.createPool).not.toHaveBeenCalled();
  });

  it("returns only aggregate fields on the app host without sessions, caching or writes", async () => {
    await listen(token);
    const result = await get();
    expect(result.status).toBe(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.headers["set-cookie"]).toBeUndefined();
    expect(JSON.parse(result.body)).toEqual({
      version: 1, observedAtMs: expect.any(Number), oldestDueOrderAgeMs: null,
      oldestPollAgeMs: null, unpolledStores: 0, uncertainPayments: 0,
    });
    expect(mock.createPool).toHaveBeenCalledWith(expect.objectContaining({ max: 1, statementTimeoutMs: 2_000 }));
    expect(mock.query.mock.calls.map(call => call[0])).toEqual(["BEGIN READ ONLY", expect.stringContaining("SELECT MIN"), "COMMIT"]);
    expect(mock.release).toHaveBeenCalledWith(false);
  });

  it("discards a failed transaction, redacts exceptions and rejects malformed rows", async () => {
    await listen(token);
    mock.query.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("private data"));
    expect(await get()).toMatchObject({ status: 503, body: "" });
    expect(mock.release).toHaveBeenCalledWith(true);
    mock.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [{ ...empty, customer: "private data" }] });
    expect(await get()).toMatchObject({ status: 503, body: "" });
    expect(JSON.stringify(mock.error.mock.calls)).not.toContain("private data");
    expect((await get()).status).toBe(200);
  });
});
