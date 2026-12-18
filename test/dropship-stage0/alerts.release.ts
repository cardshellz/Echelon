import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DropshipOrderIntakeHealthService } from "../../server/modules/dropship/application/dropship-order-intake-health-service";
import { DROPSHIP_NOTIFICATION_EVENTS as events } from "../../server/modules/dropship/application/dropship-notification-events";
import type { DropshipNotificationSenderInput } from "../../server/modules/dropship/application/dropship-ports";
import {
  deriveDropshipOrderIntakePollFailed,
  deriveDropshipOrderIntakePollSucceeded,
  type DropshipOrderIntakeHealthRecord,
} from "../../server/modules/dropship/domain/dropship-order-intake-health";
import { dropshipOrderIntakeHealthPolicyFromEnv } from "../../server/modules/dropship/infrastructure/dropship-order-intake-health.factory";
import { resetOmsOpsAlertStateForTests, sendOmsOpsAlert } from "../../server/modules/oms/application/oms-ops-alert.service";
import type { OmsOpsHealthSummary } from "../../server/modules/oms/application/ops-health.service";

vi.mock("../../server/modules/oms/application/ops-health.service", () => ({}));
vi.mock("../../server/modules/dropship/infrastructure/dropship-notification.factory", () => ({}));
vi.mock("../../server/modules/dropship/infrastructure/dropship-order-intake-health.repository", () => ({}));

const epoch = Date.parse("2026-12-17T15:00:00Z");
const minuteMs = 60_000;
const pollMinutes = 5;
const store = { vendorId: 1, storeConnectionId: 2, platform: "ebay" };

beforeEach(() => resetOmsOpsAlertStateForTests());
afterEach(() => resetOmsOpsAlertStateForTests());

async function staffAlerts(counts: readonly number[]) {
  const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
  const sent: boolean[] = [];
  for (const [index, count] of counts.entries()) {
    const nowMs = epoch + index * pollMinutes * minuteMs;
    // Only the alert input is exercised. No worker or writeback queries run.
    const health: Omit<OmsOpsHealthSummary, "workers" | "channelWriteback"> = {
      generatedAt: new Date(nowMs).toISOString(),
      status: count ? "critical" : "healthy",
      counts: { critical: count, warning: 0, info: 0 },
      issues: count ? [{
        code: "DROPSHIP_TRACKING_NOT_SENT", severity: "critical", count,
        message: "Synthetic delayed tracking", sample: [],
      }] : [],
    };
    const result = await sendOmsOpsAlert(health as OmsOpsHealthSummary, {
      nowMs, webhookUrl: "https://fixture.invalid", fetchImpl,
    });
    sent.push(result.sent);
  }
  expect(fetchImpl).toHaveBeenCalledTimes(sent.filter(Boolean).length);
  return sent;
}

it("N02.control pages staff immediately for a critical issue and suppresses a repeat", async () => {
  expect(await staffAlerts([0, 1, 1])).toEqual([false, true, false]);
});

it("N02.counts keeps one opening alert when only the affected count changes", async () => {
  expect(await staffAlerts([1, 2])).toEqual([true, false]);
});

it("N02.recurrence pages again for a fresh incident after two clear checks within cooldown", async () => {
  // The synthetic tracking backlog is fully cleared before the new delayed package.
  expect(await staffAlerts([1, 0, 0, 1])).toEqual([true, false, false, true]);
});

type Attempt = { minute: number; notice: DropshipNotificationSenderInput };

async function replay(polls: readonly ("failure" | "success")[], failFirstInsert = false) {
  const connection = { ...store, externalDisplayName: "Synthetic store", shopDomain: null };
  let current: DropshipOrderIntakeHealthRecord | null = null;
  let nowMs = epoch;
  const attempts: Attempt[] = [];
  const accepted: DropshipNotificationSenderInput[] = [];
  const warn = vi.fn();
  const service = new DropshipOrderIntakeHealthService({
    policy: dropshipOrderIntakeHealthPolicyFromEnv({}),
    clock: { now: () => new Date(nowMs) },
    logger: { info: vi.fn(), warn, error: vi.fn() },
    repository: {
      async recordPollFailed(input) {
        const transition = deriveDropshipOrderIntakePollFailed({ ...input, current });
        current = transition.current;
        return { transition, connection };
      },
      async recordPollSucceeded(input) {
        const transition = deriveDropshipOrderIntakePollSucceeded({ ...input, current });
        current = transition.current;
        return { transition, connection };
      },
      async restoreStoresHeldOnlyByOrderIntakeHealth() { return []; },
      async recordStalePolls() { return []; },
    },
    notificationSender: {
      async send(notice) {
        attempts.push({ minute: (nowMs - epoch) / minuteMs, notice });
        if (failFirstInsert && attempts.length === 1) throw new Error("Synthetic failure before insert");
        accepted.push(notice);
      },
    },
  });
  const records: DropshipOrderIntakeHealthRecord[] = [];
  for (const poll of polls) {
    const result = poll === "failure"
      ? await service.recordPollFailed({ ...store, failureCode: "PROVIDER_UNAVAILABLE", failureMessage: "Unavailable" })
      : await service.recordPollSucceeded({ ...store, syncedThrough: new Date(nowMs) });
    records.push(result.transition.current);
    nowMs += pollMinutes * minuteMs;
  }
  return { attempts, accepted, records, warn };
}

it("N03.control records a transient failure without disturbing the vendor", async () => {
  const { records, attempts } = await replay(["failure", "success"]);
  expect(records[0].consecutiveFailures).toBe(1);
  expect(records[1].status).toBe("healthy");
  expect(attempts).toEqual([]);
});

it("N03.isolation continues recording polls after a failed notification insert", async () => {
  const { records, warn } = await replay(["failure", "failure", "failure"], true);
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({
    code: "DROPSHIP_ORDER_INTAKE_HEALTH_NOTIFICATION_FAILED",
    context: expect.objectContaining(store),
  }));
  expect(records.map(record => record.consecutiveFailures)).toEqual([1, 2, 3]);
});

it("N04.retry recovers a rejected critical insert once under the original key", async () => {
  const { attempts, accepted } = await replay(["failure", "failure", "failure", "failure", "failure"], true);
  expect(attempts[0].notice.critical).toBe(true);
  expect(accepted).toEqual([attempts[0].notice]);
});

// Decision 4, eBay imports. Verified impact starts at minute zero. No deadline or vendor action.
// Check notification requests at the sender boundary. Rendering and delivery require separate proof.
const sustainedFailure = Array<"failure">(8).fill("failure");

it("N06.thresholds requests affected-store status at ten minutes and one email at thirty", async () => {
  const { attempts } = await replay(sustainedFailure);
  for (const { notice } of attempts) {
    expect(notice.vendorId).toBe(store.vendorId);
    expect(notice.payload?.storeConnectionId).toBe(store.storeConnectionId);
  }
  const minutes = (channel: "email" | "in_app") =>
    attempts.filter(({ notice }) => notice.channels?.includes(channel)).map(attempt => attempt.minute);
  expect.soft(minutes("in_app")[0]).toBe(10);
  expect.soft(minutes("email")).toEqual([30]);
});

it("N06.flapping consolidates three interruptions without repeated emails or premature recovery", async () => {
  const cycle = ["failure", "failure", "success"] as const;
  const { attempts } = await replay([...cycle, ...cycle, ...cycle]);
  const emails = attempts.filter(({ notice }) => notice.channels?.includes("email"));
  expect.soft(emails.length).toBeLessThanOrEqual(1);
  expect.soft(attempts.filter(({ notice }) => notice.eventType === events.ORDER_INTAKE_RECOVERED)).toEqual([]);
});

it("N06.recovery withholds resolution until two checks and delayed-work reconciliation", async () => {
  // No backlog reconciliation is supplied, even after both transport checks succeed.
  const { accepted } = await replay([...sustainedFailure, "success", "success"]);
  expect(accepted.some(notice => notice.critical && notice.channels?.includes("email"))).toBe(true);
  expect(accepted.map(notice => notice.eventType)).not.toContain(events.ORDER_INTAKE_RECOVERED);
});
