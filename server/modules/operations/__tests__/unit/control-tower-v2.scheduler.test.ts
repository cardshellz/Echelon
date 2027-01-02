import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../../db", () => ({ db: {}, pool: { connect: vi.fn() } }));
vi.mock("../../../../infrastructure/scheduler-lock", () => ({ withAdvisoryLock: vi.fn() }));
vi.mock("../../application/control-tower-flow-snapshot.service", () => ({ refreshControlTowerFlowSnapshotIfDue: vi.fn() }));
vi.mock("../../application/control-tower-v2.job", () => ({ runControlTowerProjectionJob: vi.fn() }));

import { withAdvisoryLock } from "../../../../infrastructure/scheduler-lock";
import { db, pool } from "../../../../db";
import { refreshControlTowerFlowSnapshotIfDue } from "../../application/control-tower-flow-snapshot.service";
import { runControlTowerProjectionJob } from "../../application/control-tower-v2.job";
import {
  controlTowerProjectorInitialDelayMs,
  startControlTowerProjectionScheduler,
} from "../../application/control-tower-v2.scheduler";
import { spyLoggerJson } from "../../../../__tests__/helpers/logger-spy";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(withAdvisoryLock).mockReset();
  vi.mocked(pool.connect).mockReset();
  vi.mocked(refreshControlTowerFlowSnapshotIfDue).mockReset();
  vi.mocked(runControlTowerProjectionJob).mockReset();
});

const projectorCalls = () => vi.mocked(withAdvisoryLock).mock.calls.filter(([id]) => id === 736207);
const snapshotCalls = () => vi.mocked(withAdvisoryLock).mock.calls.filter(([id]) => id === 736208);

describe("Control Tower projector schedule", () => {
  it("starts halfway through short intervals and caps long-interval startup delay", () => {
    expect(controlTowerProjectorInitialDelayMs(30_000)).toBe(15_000);
    expect(controlTowerProjectorInitialDelayMs(60_000)).toBe(30_000);
    expect(controlTowerProjectorInitialDelayMs(300_000)).toBe(120_000);
    expect(controlTowerProjectorInitialDelayMs(60 * 60_000)).toBe(120_000);
    expect(() => controlTowerProjectorInitialDelayMs(29_999)).toThrow();
    expect(() => controlTowerProjectorInitialDelayMs(Number.NaN)).toThrow();
  });

  it("keeps every five-minute run off the startup-aligned shipping cadence", async () => {
    vi.useFakeTimers();
    spyLoggerJson("log");
    vi.mocked(withAdvisoryLock).mockResolvedValue(null);
    const handle = startControlTowerProjectionScheduler({
      environment: { CONTROL_TOWER_PROJECTOR_INTERVAL_MS: "300000" },
    });

    await vi.advanceTimersByTimeAsync(119_999);
    expect(projectorCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(projectorCalls()).toHaveLength(1);
    expect(projectorCalls()[0]).toEqual([736207, expect.any(Function)]);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(projectorCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(projectorCalls()).toHaveLength(2);

    const observedSnapshots = snapshotCalls().length;
    expect(observedSnapshots).toBeGreaterThan(0);
    handle.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(projectorCalls()).toHaveLength(2);
    expect(snapshotCalls()).toHaveLength(observedSnapshots);
  });

  it("does not run if stopped before the initial delay", async () => {
    vi.useFakeTimers();
    spyLoggerJson("log");
    const runProjection = vi.mocked(withAdvisoryLock).mockResolvedValue(null);
    const handle = startControlTowerProjectionScheduler({
      environment: { CONTROL_TOWER_PROJECTOR_INTERVAL_MS: "300000" },
    });

    handle.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(runProjection).not.toHaveBeenCalled();
  });

  it("keeps the snapshot due checker independent while the projector is blocked", async () => {
    vi.useFakeTimers();
    spyLoggerJson("log");
    spyLoggerJson("warn");
    let resolveProjector!: () => void;
    let resolveSnapshot!: () => void;
    vi.mocked(withAdvisoryLock).mockImplementation((id) => {
      if (id === 736207 && projectorCalls().length === 1) return new Promise<null>((resolve) => { resolveProjector = () => resolve(null); });
      if (id === 736208 && snapshotCalls().length === 2) return new Promise<null>((resolve) => { resolveSnapshot = () => resolve(null); });
      return Promise.resolve(null);
    });
    const handle = startControlTowerProjectionScheduler({ environment: { CONTROL_TOWER_PROJECTOR_INTERVAL_MS: "60000" } });
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(projectorCalls()).toHaveLength(1);
      expect(snapshotCalls()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(snapshotCalls()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(projectorCalls()).toHaveLength(1);
      expect(snapshotCalls()).toHaveLength(2);
      resolveProjector();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(projectorCalls()).toHaveLength(2);
      expect(snapshotCalls()).toHaveLength(2);
      resolveSnapshot();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(projectorCalls()).toHaveLength(3);
      expect(snapshotCalls()).toHaveLength(3);
    } finally {
      handle.stop();
    }
  });

  it("invokes only the owning callback for each lock and releases both clients", async () => {
    vi.useFakeTimers();
    spyLoggerJson("log");
    const projectionClient = { release: vi.fn() } as unknown as Awaited<ReturnType<typeof pool.connect>>;
    const snapshotClient = { release: vi.fn() } as unknown as Awaited<ReturnType<typeof pool.connect>>;
    // The actual callbacks run, rather than merely counting scheduled lock requests.
    vi.mocked(pool.connect).mockResolvedValueOnce(projectionClient as never).mockResolvedValueOnce(snapshotClient as never);
    vi.mocked(withAdvisoryLock).mockImplementation(async (_id, run) => run());
    vi.mocked(runControlTowerProjectionJob).mockResolvedValue({ mode: "execute", startedAt: "start", completedAt: "end", failedSources: 0, sources: [] });
    vi.mocked(refreshControlTowerFlowSnapshotIfDue).mockResolvedValue({ outcome: "refreshed", snapshotKey: "order-flow-30d", durationMs: 14, generatedAt: "fresh" });
    const handle = startControlTowerProjectionScheduler();
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(runControlTowerProjectionJob).toHaveBeenCalledExactlyOnceWith({ client: projectionClient, execute: true });
      expect(refreshControlTowerFlowSnapshotIfDue).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(runControlTowerProjectionJob).toHaveBeenCalledTimes(1);
      expect(refreshControlTowerFlowSnapshotIfDue).toHaveBeenCalledExactlyOnceWith({ client: snapshotClient, db });
      expect((projectionClient as unknown as { release: ReturnType<typeof vi.fn> }).release).toHaveBeenCalledOnce();
      expect((snapshotClient as unknown as { release: ReturnType<typeof vi.fn> }).release).toHaveBeenCalledOnce();
    } finally {
      handle.stop();
    }
  });

  it("reports a failed run and continues on the next interval", async () => {
    vi.useFakeTimers();
    spyLoggerJson("log");
    const error = spyLoggerJson("error");
    let failures = 0;
    vi.mocked(withAdvisoryLock).mockImplementation(async (id) => {
      if (id === 736207 && failures++ === 0) throw new Error("database unavailable");
      return null;
    });
    const handle = startControlTowerProjectionScheduler({
      environment: { CONTROL_TOWER_PROJECTOR_INTERVAL_MS: "300000" },
    });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(error).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(projectorCalls()).toHaveLength(2);
    handle.stop();
  });
});
