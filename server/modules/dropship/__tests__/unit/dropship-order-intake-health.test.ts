import { describe, expect, it, vi } from "vitest";
import {
  DropshipOrderIntakeHealthService,
  type DropshipOrderIntakeHealthRepository,
  type DropshipOrderIntakeHealthRepositoryResult,
} from "../../application/dropship-order-intake-health-service";
import {
  deriveDropshipOrderIntakePollFailed,
  deriveDropshipOrderIntakePollStale,
  deriveDropshipOrderIntakePollSucceeded,
  type DropshipOrderIntakeHealthPolicy,
  type DropshipOrderIntakeHealthRecord,
} from "../../domain/dropship-order-intake-health";
import { DROPSHIP_NOTIFICATION_EVENTS } from "../../application/dropship-notification-events";

const policy: DropshipOrderIntakeHealthPolicy = {
  degradedAfterFailures: 2,
  stoppedAfterFailures: 6,
  degradedAfterMs: 15 * 60_000,
  stoppedAfterMs: 30 * 60_000,
};
const now = new Date("2026-08-25T14:00:00.000Z");

describe("dropship order-intake health domain", () => {
  it("moves one failure to warning, repeated failures to degraded, and sustained failures to stopped", () => {
    let current: DropshipOrderIntakeHealthRecord | null = makeHealthy();
    const statuses: string[] = [];
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const transition = deriveDropshipOrderIntakePollFailed({
        current,
        vendorId: 10,
        storeConnectionId: 22,
        platform: "ebay",
        mode: "poll",
        failureCode: "EBAY_UNAVAILABLE",
        failureMessage: "provider unavailable",
        now: new Date(now.getTime() + attempt * 60_000),
        policy,
      });
      current = transition.current;
      statuses.push(transition.current.status);
    }

    expect(statuses).toEqual(["warning", "degraded", "degraded", "degraded", "degraded", "stopped"]);
    expect(current).toMatchObject({
      consecutiveFailures: 6,
      lastFailureCode: "EBAY_UNAVAILABLE",
    });
  });

  it("resets failure evidence and records a recovery transition on success", () => {
    const failed = deriveDropshipOrderIntakePollFailed({
      current: makeHealthy(),
      vendorId: 10,
      storeConnectionId: 22,
      platform: "ebay",
      mode: "poll",
      failureCode: "ONE",
      failureMessage: "one",
      now,
      policy: { ...policy, degradedAfterFailures: 1 },
    });
    const recovered = deriveDropshipOrderIntakePollSucceeded({
      current: failed.current,
      vendorId: 10,
      storeConnectionId: 22,
      platform: "ebay",
      mode: "poll",
      now: new Date(now.getTime() + 60_000),
    });

    expect(recovered).toMatchObject({ previousStatus: "degraded", transitioned: true });
    expect(recovered.current).toMatchObject({
      status: "healthy",
      consecutiveFailures: 0,
      lastFailureAt: null,
      lastFailureCode: null,
      lastFailureMessage: null,
    });
  });

  it("ignores late overlapping poll successes and holds repeated conflicts for review", () => {
    const base = { vendorId: 10, storeConnectionId: 22, platform: "ebay", mode: "poll" as const };
    let current = deriveDropshipOrderIntakePollFailed({
      ...base, current: makeHealthy(), now, policy, failureCode: "DOWN", failureMessage: "Failed",
    }).current;
    function succeed(minutes: number, hadOrderConflict = false) {
      const syncedThrough = new Date(now.getTime() + minutes * 60_000);
      current = deriveDropshipOrderIntakePollSucceeded({
        ...base, current, now: syncedThrough, syncedThrough, hadOrderConflict, backlogReconciled: true,
      }).current;
      return current.incident;
    }
    expect(succeed(-1)?.successfulChecks).toBe(0);
    expect(succeed(1)?.successfulChecks).toBe(1);
    expect(succeed(2, true)?.successfulChecks).toBe(0);
    expect(succeed(3)?.reconciled).toBe(false);
    expect(succeed(4)?.reconciled).toBe(false);
  });

  it("detects a missing heartbeat without treating a successful zero-order poll as stale", () => {
    const fresh = deriveDropshipOrderIntakePollStale({
      current: makeHealthy(),
      vendorId: 10,
      storeConnectionId: 22,
      platform: "ebay",
      mode: "poll",
      observedSince: new Date(now.getTime() - 60 * 60_000),
      now,
      policy,
    });
    const stopped = deriveDropshipOrderIntakePollStale({
      current: { ...makeHealthy(), lastAttemptAt: new Date(now.getTime() - 31 * 60_000) },
      vendorId: 10,
      storeConnectionId: 22,
      platform: "ebay",
      mode: "poll",
      observedSince: new Date(now.getTime() - 60 * 60_000),
      now,
      policy,
    });

    expect(fresh).toBeNull();
    expect(stopped).toMatchObject({
      previousStatus: "healthy",
      transitioned: true,
      reason: "poll_stale",
      current: { status: "stopped", lastFailureCode: "DROPSHIP_ORDER_INTAKE_STALE" },
    });
  });
});

describe("DropshipOrderIntakeHealthService store recovery", () => {
  it("restores the stores held only by their intake health check and logs each change", async () => {
    const repository = fakeRepository({
      restored: [{
        vendorId: 10,
        storeConnectionId: 22,
        platform: "ebay",
        externalDisplayName: "marz_cards",
        shopDomain: null,
      }],
    });
    const logger = nullLogger();
    const service = new DropshipOrderIntakeHealthService({
      repository,
      clock: { now: () => now },
      logger,
      policy,
    });

    const restored = await service.restoreStoresHeldOnlyByOrderIntakeHealth({ platform: "ebay", limit: 25 });

    expect(restored.map((store) => store.storeConnectionId)).toEqual([22]);
    expect(repository.restoreStoresHeldOnlyByOrderIntakeHealth).toHaveBeenCalledWith({
      platform: "ebay",
      limit: 25,
      now,
    });
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({
      code: "DROPSHIP_STORE_SETUP_STATUS_RESTORED",
      context: expect.objectContaining({ storeConnectionId: 22, before: "attention_required", after: "ready" }),
    }));
  });

  it("refuses invalid input before touching the repository", async () => {
    const repository = fakeRepository({});
    const service = new DropshipOrderIntakeHealthService({
      repository,
      clock: { now: () => now },
      logger: nullLogger(),
      policy,
    });

    await expect(service.restoreStoresHeldOnlyByOrderIntakeHealth({ platform: "", limit: 25 })).rejects.toThrow();
    await expect(service.restoreStoresHeldOnlyByOrderIntakeHealth({ platform: "ebay", limit: 0 })).rejects.toThrow();
    expect(repository.restoreStoresHeldOnlyByOrderIntakeHealth).not.toHaveBeenCalled();
  });
});

describe("DropshipOrderIntakeHealthService notifications", () => {
  it("records only the in-app critical notice at the first vendor milestone", async () => {
    const result = makeResult("degraded", "warning", true);
    const startedMs = now.getTime() - 10 * 60_000;
    result.transition.current.incident = {
      startedMs, lastCheckMs: null, successfulChecks: 0, statusDue: true, emailDue: false, reconciled: false,
    };
    const repository = fakeRepository({ failed: result });
    const notificationSender = { send: vi.fn(async () => ({})) };
    const service = new DropshipOrderIntakeHealthService({
      repository,
      notificationSender,
      clock: { now: () => now },
      logger: nullLogger(),
      policy,
    });

    await service.recordPollFailed({
      vendorId: 10,
      storeConnectionId: 22,
      platform: "ebay",
      failureCode: "EBAY_UNAVAILABLE",
      failureMessage: "provider unavailable",
    });

    expect(notificationSender.send).toHaveBeenCalledWith(expect.objectContaining({
      eventType: DROPSHIP_NOTIFICATION_EVENTS.ORDER_INTAKE_DEGRADED,
      critical: true,
      channels: ["in_app"],
      idempotencyKey: `order-intake-health:22:${startedMs}:in_app:delayed`,
    }));
  });

  it("does not email on the first warning or on repeated calls within the same state", async () => {
    const notificationSender = { send: vi.fn(async () => ({})) };
    const service = new DropshipOrderIntakeHealthService({
      repository: fakeRepository({ failed: makeResult("warning", "healthy", true) }),
      notificationSender,
      clock: { now: () => now },
      logger: nullLogger(),
      policy,
    });

    await service.recordPollFailed({
      vendorId: 10,
      storeConnectionId: 22,
      platform: "ebay",
      failureCode: "ONE",
      failureMessage: "one",
    });

    expect(notificationSender.send).not.toHaveBeenCalled();
  });

  it("withholds recovery on transport health alone", async () => {
    const notificationSender = { send: vi.fn(async () => ({})) };
    const service = new DropshipOrderIntakeHealthService({
      repository: fakeRepository({ succeeded: makeResult("healthy", "stopped", true) }),
      notificationSender,
      clock: { now: () => now },
      logger: nullLogger(),
      policy,
    });

    await service.recordPollSucceeded({
      vendorId: 10,
      storeConnectionId: 22,
      platform: "ebay",
      syncedThrough: now,
    });

    expect(notificationSender.send).not.toHaveBeenCalled();
  });
});

function makeHealthy(): DropshipOrderIntakeHealthRecord {
  return {
    vendorId: 10,
    storeConnectionId: 22,
    platform: "ebay",
    mode: "poll",
    status: "healthy",
    consecutiveFailures: 0,
    lastAttemptAt: now,
    lastSuccessAt: now,
    lastFailureAt: null,
    lastFailureCode: null,
    lastFailureMessage: null,
    statusChangedAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

function makeResult(
  status: DropshipOrderIntakeHealthRecord["status"],
  previousStatus: DropshipOrderIntakeHealthRecord["status"] | null,
  transitioned: boolean,
): DropshipOrderIntakeHealthRepositoryResult {
  return {
    connection: {
      vendorId: 10,
      storeConnectionId: 22,
      platform: "ebay",
      externalDisplayName: "marz_cards",
      shopDomain: null,
    },
    transition: {
      previousStatus,
      transitioned,
      reason: status === "healthy" ? "poll_succeeded" : "poll_failed",
      current: {
        ...makeHealthy(),
        status,
        consecutiveFailures: status === "healthy" ? 0 : 2,
        lastFailureAt: status === "healthy" ? null : now,
        lastFailureCode: status === "healthy" ? null : "EBAY_UNAVAILABLE",
        lastFailureMessage: status === "healthy" ? null : "provider unavailable",
      },
    },
  };
}

function fakeRepository(results: {
  succeeded?: DropshipOrderIntakeHealthRepositoryResult;
  failed?: DropshipOrderIntakeHealthRepositoryResult;
  restored?: Awaited<ReturnType<DropshipOrderIntakeHealthRepository["restoreStoresHeldOnlyByOrderIntakeHealth"]>>;
}): DropshipOrderIntakeHealthRepository {
  return {
    recordPollSucceeded: vi.fn(async () => results.succeeded ?? makeResult("healthy", null, true)),
    recordPollFailed: vi.fn(async () => results.failed ?? makeResult("warning", "healthy", true)),
    recordStalePolls: vi.fn(async () => []),
    restoreStoresHeldOnlyByOrderIntakeHealth: vi.fn(async () => results.restored ?? []),
  };
}

function nullLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}
