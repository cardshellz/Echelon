import type { Server } from "node:http";
import type { Express } from "express";
import { createSideChannelPool } from "../../db";
import { logger } from "../../platform/observability/logger";
import { observeDropship, type DropshipMonitorSnapshot } from "./application/dropship-monitor";
import { PgDropshipMonitorReader } from "./infrastructure/dropship-monitor.repository";
import { staleProcessingMinutesFromEnv } from "./infrastructure/dropship-order-processing-config";
import { registerDropshipMonitorRoute } from "./interfaces/http/dropship-monitor.routes";

// A single bounded connection keeps the monitor off the order-processing pool.
const MONITOR_POOL_CONFIG = {
  max: 1,
  statementTimeoutMs: 2_000,
  queryTimeoutMs: 3_000,
  connectionTimeoutMs: 1_500,
  idleTimeoutMs: 90_000,
} as const;

function createReader(server: Server): PgDropshipMonitorReader {
  const pool = createSideChannelPool(MONITOR_POOL_CONFIG);
  pool.on("error", () => logger.warn("dropship.monitor.pool", { code: "DROPSHIP_MONITOR_IDLE_CONNECTION_ERROR" }));
  server.once("close", () => {
    void pool.end().catch(() => logger.error("dropship.monitor.pool", { code: "DROPSHIP_MONITOR_CLOSE_FAILED" }));
  });
  return new PgDropshipMonitorReader(pool, staleProcessingMinutesFromEnv(process.env));
}

export function registerDropshipMonitorFromEnv(app: Express, server: Server): void {
  let reader: PgDropshipMonitorReader | undefined;
  let inFlight: Promise<DropshipMonitorSnapshot> | undefined;
  registerDropshipMonitorRoute(app, {
    token: process.env.DROPSHIP_MONITOR_TOKEN,
    observe: () => {
      // Only authenticated traffic can allocate a connection. Concurrent checks share one read.
      reader ??= createReader(server);
      inFlight ??= observeDropship(reader, () => new Date()).finally(() => { inFlight = undefined; });
      return inFlight;
    },
  });
}
