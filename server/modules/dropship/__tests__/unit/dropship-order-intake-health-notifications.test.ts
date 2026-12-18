import { describe, expect, it, vi } from "vitest";
import {
  DropshipOrderIntakeHealthService,
  type DropshipOrderIntakeHealthRepository,
  type DropshipOrderIntakeHealthRepositoryResult,
} from "../../application/dropship-order-intake-health-service";
import { DROPSHIP_NOTIFICATION_EVENTS } from "../../application/dropship-notification-events";
import type { DropshipNotificationSender } from "../../application/dropship-ports";
import type {
  DropshipOrderIntakeHealthPolicy,
  DropshipOrderIntakeHealthStatus,
} from "../../domain/dropship-order-intake-health";

const now = new Date("2026-08-25T14:00:00.000Z");
const policy: DropshipOrderIntakeHealthPolicy = {
  degradedAfterFailures: 2,
  stoppedAfterFailures: 6,
  degradedAfterMs: 15 * 60_000,
  stoppedAfterMs: 30 * 60_000,
};

describe("DropshipOrderIntakeHealthService outage notifications", () => {
  it("resolves only channels with a delivery receipt after the backlog check", async () => {
    const succeeded = makeResult("healthy", "healthy", "poll_succeeded");
    succeeded.transition.current.incident = {
      startedMs: now.getTime() - 45 * 60_000, lastCheckMs: now.getTime(), successfulChecks: 2,
      statusDue: true, emailDue: true, reconciled: true,
    };
    const notificationSender = {
      send: vi.fn(async () => ({})),
      listEventsByKey: vi.fn(async ({ idempotencyKey }: { idempotencyKey: string }) =>
        idempotencyKey.endsWith(":resolved") ? [] : idempotencyKey.includes(":email:")
          ? [{ channel: "email", status: "pending" }]
          : [{ channel: "in_app", status: "delivered" }]),
    };
    const service = makeService({
      repository: { ...fakeRepository({}), recordPollSucceeded: async () => succeeded },
      notificationSender,
    });
    await service.recordPollSucceeded({ vendorId: 10, storeConnectionId: 22, platform: "ebay", syncedThrough: now });
    expect(notificationSender.send).toHaveBeenCalledTimes(1);
    expect(notificationSender.send).toHaveBeenCalledWith(expect.objectContaining({
      eventType: DROPSHIP_NOTIFICATION_EVENTS.ORDER_INTAKE_RECOVERED, channels: ["in_app"],
    }));
  });

  it("retries a lost resolution insert on the next observation and never resends a pending email", async () => {
    const recovered = makeResult("healthy", "healthy", "poll_succeeded");
    const incident = {
      startedMs: now.getTime() - 45 * 60_000, lastCheckMs: now.getTime(), successfulChecks: 2,
      statusDue: true, emailDue: true, reconciled: true,
    };
    recovered.transition.current.incident = incident;
    recovered.transition.previousIncident = incident;
    const completeResolution = vi.fn(async () => undefined);
    const repository = { ...fakeRepository({}), recordPollSucceeded: async () => recovered, completeResolution };
    const input = { vendorId: 10, storeConnectionId: 22, platform: "ebay", syncedThrough: now };
    let recorded = false;
    let failBeforeCommit = true;
    const notificationSender = {
      send: vi.fn(async (request: { idempotencyKey: string }) => {
        if (failBeforeCommit) throw new Error("Synthetic insert failure");
        recorded = true;
        throw new Error("Synthetic crash after commit");
      }),
      listEventsByKey: async ({ idempotencyKey }: { idempotencyKey: string }) => {
        if (!idempotencyKey.includes(":email:")) return [];
        if (idempotencyKey.endsWith(":delayed")) return [{ channel: "email", status: "delivered" }];
        return recorded ? [{ channel: "email", status: "pending" }] : [];
      },
    };
    await makeService({ repository, notificationSender }).recordPollSucceeded(input);
    expect(completeResolution).not.toHaveBeenCalled();
    failBeforeCommit = false;
    await makeService({ repository, notificationSender }).recordPollSucceeded(input);
    expect(completeResolution).toHaveBeenCalledWith(expect.objectContaining({ startedMs: incident.startedMs }));
    expect(notificationSender.send).toHaveBeenCalledTimes(3);
    const keys = notificationSender.send.mock.calls.map(([notice]) => notice.idempotencyKey);
    expect(new Set(keys)).toEqual(new Set([`order-intake-health:22:${incident.startedMs}:email:resolved`]));
  });

  it("sends the delayed email without repeating the earlier in-app alert", async () => {
    const stopped = makeResult("stopped", "degraded", "poll_failed");
    const startedMs = now.getTime() - 30 * 60_000;
    stopped.transition.previousIncident = {
      startedMs, lastCheckMs: null, successfulChecks: 0, statusDue: true, emailDue: false, reconciled: false,
    };
    stopped.transition.current.incident = { ...stopped.transition.previousIncident, emailDue: true };
    const notificationSender = { send: vi.fn(async () => ({})) };
    const service = makeService({
      repository: fakeRepository({ failed: stopped }),
      notificationSender,
    });

    await service.recordPollFailed({
      vendorId: 10,
      storeConnectionId: 22,
      platform: "ebay",
      failureCode: "EBAY_UNAVAILABLE",
      failureMessage: "provider unavailable",
    });

    expect(notificationSender.send).toHaveBeenCalledWith(expect.objectContaining({
      eventType: DROPSHIP_NOTIFICATION_EVENTS.ORDER_INTAKE_STOPPED,
      critical: true,
      channels: ["email"],
      title: "Order imports are delayed",
    }));
    // Vendor words: no system names, workers or heartbeats.
    const sent = (notificationSender.send.mock.calls as unknown as Array<[{ title: string; message: string }]>)[0][0];
    expect(`${sent.title} ${sent.message}`).not.toMatch(/Echelon|heartbeat|worker|cursor|intake|Dropship/i);
  });

  it("keeps internal heartbeat details out of the affected store notice", async () => {
    const stale = makeResult("degraded", "healthy", "poll_stale");
    stale.transition.current.incident = {
      startedMs: now.getTime() - 16 * 60_000, lastCheckMs: null, successfulChecks: 0,
      statusDue: true, emailDue: false, reconciled: false,
    };
    stale.transition.current.consecutiveFailures = 0;
    stale.transition.current.lastFailureCode = "DROPSHIP_ORDER_INTAKE_STALE";
    stale.transition.current.lastFailureMessage = "No heartbeat for 16 minutes.";
    const notificationSender = { send: vi.fn(async () => ({})) };
    const service = makeService({
      repository: fakeRepository({ stale: [stale] }),
      notificationSender,
    });

    const result = await service.monitorStalePolls({ platform: "ebay", limit: 100 });

    expect(result.storesTransitioned).toBe(1);
    expect(notificationSender.send).toHaveBeenCalledWith(expect.objectContaining({
      eventType: DROPSHIP_NOTIFICATION_EVENTS.ORDER_INTAKE_DEGRADED,
      critical: true,
      channels: ["in_app"],
      payload: {
        vendorId: 10, storeConnectionId: 22, platform: "ebay",
        startedAt: new Date(now.getTime() - 16 * 60_000).toISOString(),
      },
    }));
  });
});

function makeService(input: {
  repository: DropshipOrderIntakeHealthRepository;
  notificationSender: DropshipNotificationSender;
}) {
  return new DropshipOrderIntakeHealthService({
    ...input,
    clock: { now: () => now },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    policy,
  });
}

function fakeRepository(input: {
  failed?: DropshipOrderIntakeHealthRepositoryResult;
  stale?: DropshipOrderIntakeHealthRepositoryResult[];
}): DropshipOrderIntakeHealthRepository {
  return {
    recordPollSucceeded: vi.fn(async () => makeResult("healthy", "degraded", "poll_succeeded")),
    recordPollFailed: vi.fn(async () => input.failed ?? makeResult("warning", "healthy", "poll_failed")),
    recordStalePolls: vi.fn(async () => input.stale ?? []),
    restoreStoresHeldOnlyByOrderIntakeHealth: vi.fn(async () => []),
  };
}

function makeResult(
  status: DropshipOrderIntakeHealthStatus,
  previousStatus: DropshipOrderIntakeHealthStatus | null,
  reason: "poll_succeeded" | "poll_failed" | "poll_stale",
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
      transitioned: true,
      reason,
      current: {
        vendorId: 10,
        storeConnectionId: 22,
        platform: "ebay",
        mode: "poll",
        status,
        consecutiveFailures: status === "stopped" ? 6 : status === "healthy" ? 0 : 2,
        lastAttemptAt: now,
        lastSuccessAt: status === "healthy" ? now : new Date(now.getTime() - 60_000),
        lastFailureAt: status === "healthy" ? null : now,
        lastFailureCode: status === "healthy" ? null : "EBAY_UNAVAILABLE",
        lastFailureMessage: status === "healthy" ? null : "provider unavailable",
        statusChangedAt: now,
        createdAt: new Date(now.getTime() - 60_000),
        updatedAt: now,
      },
    },
  };
}
