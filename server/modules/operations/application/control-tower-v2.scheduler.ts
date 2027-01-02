import { db, pool } from "../../../db";
import { withAdvisoryLock } from "../../../infrastructure/scheduler-lock";
import { refreshControlTowerFlowSnapshotIfDue } from "./control-tower-flow-snapshot.service";
import { runControlTowerProjectionJob } from "./control-tower-v2.job";
import { logger } from "../../../platform/observability/logger";

const CONTROL_TOWER_PROJECTOR_LOCK_ID = 736207;
const CONTROL_TOWER_FLOW_SNAPSHOT_LOCK_ID = 736208;
const DEFAULT_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 30_000;
const MAX_INTERVAL_MS = 60 * 60_000;
const MAX_INITIAL_PHASE_DELAY_MS = 2 * 60_000;
// Check due state independently of the work-item scan; the snapshot owner
// retains its configured refresh cadence and stale-evidence semantics.
const FLOW_SNAPSHOT_CHECK_INTERVAL_MS = 60_000;
const FLOW_SNAPSHOT_INITIAL_DELAY_MS = 45_000;

function projectorIntervalMs(environment: NodeJS.ProcessEnv): number {
  const configured = Number(environment.CONTROL_TOWER_PROJECTOR_INTERVAL_MS);
  return Number.isInteger(configured) && configured >= MIN_INTERVAL_MS && configured <= MAX_INTERVAL_MS
    ? configured
    : DEFAULT_INTERVAL_MS;
}

export function controlTowerProjectorInitialDelayMs(intervalMs: number): number {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) {
    throw new Error("Control Tower projector interval is outside the supported range");
  }
  // Phase the lower-priority projection away from boot and shipping sweeps.
  return Math.min(Math.floor(intervalMs / 2), MAX_INITIAL_PHASE_DELAY_MS);
}

export interface ControlTowerProjectionSchedulerHandle {
  stop(): void;
}

export async function runControlTowerProjectionOnce(): Promise<void> {
  const client = await pool.connect();
  try {
    const result = await runControlTowerProjectionJob({ client, execute: true });
    logger.info("operations.control_tower_v2_scheduler", { message: "[Operations Control Tower projector] run complete", startedAt: result.startedAt, completedAt: result.completedAt, failedSources: result.failedSources, sources: result.sources.map((source) => ({
        name: source.sourceName,
        status: source.status,
        rowsScanned: source.rowsScanned,
        rowsFailed: source.rowsFailed,
      })) });
  } finally {
    client.release();
  }
}

async function runFlowSnapshotOnce(): Promise<void> {
  const client = await pool.connect();
  try {
    const result = await refreshControlTowerFlowSnapshotIfDue({ client, db });
    if (result.outcome !== "not_due") {
      logger.info("operations.control_tower_flow_snapshot_scheduler", { message: "[Operations Control Tower flow snapshot] run complete", flowSnapshot: result });
    }
  } finally {
    client.release();
  }
}

// Each lane has its own in-process overlap guard and cross-dyno advisory lock.
// A blocked work-item source cannot suppress the due check of the read model,
// and a slow snapshot cannot suppress work-item projections.
function startLane(params: {
  lockId: number;
  intervalMs: number;
  initialDelayMs: number;
  label: string;
  logEvent: string;
  run: () => Promise<void>;
}): ControlTowerProjectionSchedulerHandle {
  let stopped = false;
  let inFlight = false;
  let intervalTimer: NodeJS.Timeout | null = null;
  const run = () => {
    if (stopped) return;
    if (inFlight) {
      logger.warn(params.logEvent, { message: `[${params.label}] skipping overlapping tick while previous run is still active` });
      return;
    }
    inFlight = true;
    withAdvisoryLock(params.lockId, params.run)
      .catch((error) => {
        logger.error(params.logEvent, { message: `[${params.label}] scheduled projection failed`, error });
      })
      .finally(() => { inFlight = false; });
  };
  const initialTimer = setTimeout(() => {
    if (stopped) return;
    run();
    intervalTimer = setInterval(run, params.intervalMs);
    intervalTimer.unref?.();
  }, params.initialDelayMs);
  initialTimer.unref?.();
  return {
    stop() {
      stopped = true;
      clearTimeout(initialTimer);
      if (intervalTimer !== null) clearInterval(intervalTimer);
    },
  };
}

let activeSchedulerHandle: ControlTowerProjectionSchedulerHandle | null = null;

export function startControlTowerProjectionScheduler(options: {
  environment?: NodeJS.ProcessEnv;
} = {}): ControlTowerProjectionSchedulerHandle {
  if (activeSchedulerHandle !== null) {
    logger.warn("operations.control_tower_v2_scheduler", { message: "[Operations Control Tower projector] scheduler already running; reusing existing handle" });
    return activeSchedulerHandle;
  }

  const intervalMs = projectorIntervalMs(options.environment ?? process.env);
  const initialDelayMs = controlTowerProjectorInitialDelayMs(intervalMs);
  logger.info("operations.control_tower_v2_scheduler", { message: `[Operations Control Tower projector] scheduler started intervalMs=${intervalMs} initialDelayMs=${initialDelayMs}` });
  const projector = startLane({ lockId: CONTROL_TOWER_PROJECTOR_LOCK_ID, intervalMs, initialDelayMs, label: "Operations Control Tower projector", logEvent: "operations.control_tower_v2_scheduler", run: runControlTowerProjectionOnce });
  logger.info("operations.control_tower_flow_snapshot_scheduler", { message: "[Operations Control Tower flow snapshot] independent due-check scheduler started", intervalMs: FLOW_SNAPSHOT_CHECK_INTERVAL_MS, initialDelayMs: FLOW_SNAPSHOT_INITIAL_DELAY_MS });
  const snapshot = startLane({ lockId: CONTROL_TOWER_FLOW_SNAPSHOT_LOCK_ID, intervalMs: FLOW_SNAPSHOT_CHECK_INTERVAL_MS, initialDelayMs: FLOW_SNAPSHOT_INITIAL_DELAY_MS, label: "Operations Control Tower flow snapshot", logEvent: "operations.control_tower_flow_snapshot_scheduler", run: runFlowSnapshotOnce });

  const handle: ControlTowerProjectionSchedulerHandle = {
    stop() {
      projector.stop();
      snapshot.stop();
      if (activeSchedulerHandle === handle) activeSchedulerHandle = null;
    },
  };
  activeSchedulerHandle = handle;
  return handle;
}
