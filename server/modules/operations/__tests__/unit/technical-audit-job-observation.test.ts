import { afterEach, describe, expect, it } from "vitest";
import { getRegisteredJobsStatusSnapshot, registerScheduledJob, resetJobRegistryForTest } from "../../../../infrastructure/job-registry";
import { createTechnicalAttemptObserver, recordTechnicalAttempt } from "../../../../platform/observability/technical-attempts";
import { projectTechnicalAuditJobs, readTechnicalAuditRuntime } from "../../application/technical-audit.service";

const jobName = "oms.fulfillment_sweeper_outbound";
const lockName = "scheduler.lock_8484";
function register(name = jobName, lock = 8484, concurrency: "session_advisory_lock" | "row_skip_locked" = "session_advisory_lock") {
  registerScheduledJob({ name, advisoryLockId: lock, concurrencyMechanism: concurrency,
    cadenceMs: 300_000, writableStates: [], deadLetterPolicy: "none",
    autoStartLoop: false, persistedRunKey: "fulfillment_outbound", run: async () => {} });
}
const event = (name: string, outcome: "completed" | "failed") => ({
  kind: "worker" as const, name, outcome, durationMs: 10, correlationId: null, status: null,
});

afterEach(resetJobRegistryForTest);
describe("technical audit runtime job identities", () => {
  it("links exact advisory lock work to the registered canonical job without inventing a registry run", async () => {
    register();
    // Exercise the actual runtime endpoint service: the external job never entered
    // the registration wrapper, but the real lock observer retained observations.
    for (let n = 0; n < 5; n++) recordTechnicalAttempt(event(lockName, "completed"), false);
    for (let n = 0; n < 17; n++) recordTechnicalAttempt(event(lockName, "failed"), false);
    const runtime = await readTechnicalAuditRuntime();
    expect(runtime.registeredJobs.find(job => job.name === jobName)).toMatchObject({
      lastOutcome: "not_observed_in_process", lastCompletedAt: null,
      runCount: 0, errorCount: 0, durableLastSuccess: {status: "not_queried"},
      workerObservations: [{ source: "advisory_lock_wrapper", group: {
        name: lockName, completed: 5, failed: 17, latestOutcome: "failed",
        latestObservedAt: expect.any(String), lastCompletedObservedAt: expect.any(String),
        lastNonSuccessObservedAt: expect.any(String),
      }}],
    });
  });

  it("does not present a separately loaded durable timestamp as local completion", async () => {
    register();
    const durable = "2026-12-28T17:00:00.000Z";
    const jobs = await getRegisteredJobsStatusSnapshot({ execute: async () => ({ rows: [
      { job_key: "fulfillment_outbound", last_completed_at: new Date(durable) },
    ] }) });
    expect(jobs[0]).toMatchObject({
      persistedLastCompletedAt: durable, lastCompletedAt: durable, localLastCompletedAt: null,
    });
    expect(projectTechnicalAuditJobs(jobs, [])[0]).toMatchObject({
      lastCompletedAt: null, durableLastSuccess: { status: "not_queried" },
    });
  });

  it("keeps nested named and lock observations separate and leaves absent jobs unobserved", async () => {
    register();
    register("inventory.synthetic", 999, "row_skip_locked");
    register("orders.synthetic", 1000);
    const times = ["2026-12-29T17:00:00Z","2026-12-29T17:01:00Z","2026-12-29T17:02:00Z"];
    const observer = createTechnicalAttemptObserver({groups: 4, recent: 1}, () => new Date(times.shift() ?? "2026-12-29T17:03:00Z"));
    observer.record(event(jobName, "completed"));
    observer.record(event(lockName, "failed"));
    observer.record(event("scheduler.lock_999", "completed"));
    const projected = projectTechnicalAuditJobs(await getRegisteredJobsStatusSnapshot(), observer.snapshot().groups);
    expect(projected.find(row => row.name === jobName)?.workerObservations).toEqual([
      expect.objectContaining({ source: "named_worker", group: expect.objectContaining({completed: 1, failed: 0}) }),
      expect.objectContaining({ source: "advisory_lock_wrapper", group: expect.objectContaining({completed: 0, failed: 1, latestObservedAt: "2026-12-29T17:02:00.000Z"}) }),
    ]);
    expect(projected.find(row => row.name === "inventory.synthetic")?.workerObservations).toEqual([]);
    expect(projected.find(row => row.name === "orders.synthetic")).toMatchObject({
      lastOutcome: "not_observed_in_process", workerObservations: [], durableLastSuccess: { status: "not_queried" },
    });
  });
});
