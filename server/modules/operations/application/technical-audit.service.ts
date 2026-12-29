import type { TechnicalAuditRuntime, TechnicalAttemptGroup, TechnicalJobWorkerObservation } from "@shared/types/technical-audit";
import { getTechnicalAttemptSnapshot } from "../../../platform/observability/technical-attempts";
import { workflowObserverBuild } from "../../../platform/observability/workflow-events";
import { getRegisteredJobsStatusSnapshot, type RegisteredJobStatusSnapshot } from "../../../infrastructure/job-registry";
import { readTechnicalAuditCatalog } from "../infrastructure/technical-audit-catalog.repository";

export { readTechnicalAuditCatalog };

/** Join by the actual catalog lock ID, not inferred job-name fragments.
 * The same invocation may be seen by both wrappers. Retain each lane separately;
 * a returned lock callback is neither proof of a durable success stamp nor of
 * business convergence. Row-lease IDs are not advisory-lock identities. */
export function projectTechnicalAuditJobs(jobs: RegisteredJobStatusSnapshot[], groups: TechnicalAttemptGroup[]): TechnicalAuditRuntime["registeredJobs"] {
  const workerGroups = new Map(groups.filter(group => group.kind === "worker").map(group => [group.name, group]));
  return jobs.map(job => {
    const workerObservations: TechnicalJobWorkerObservation[] = [];
    const named = workerGroups.get(job.name);
    const wrapped = job.concurrencyMechanism === "session_advisory_lock"
      ? workerGroups.get(`scheduler.lock_${job.advisoryLockId}`) : undefined;
    if (named) workerObservations.push({ source: "named_worker", group: named });
    if (wrapped && wrapped !== named) workerObservations.push({ source: "advisory_lock_wrapper", group: wrapped });
    return {
      name: job.name, cadenceMs: job.cadenceMs, disabled: job.disabled, inFlight: job.inFlight,
      lockHeldInProcess: job.lockHeldInProcess,
      lastOutcome: job.lastOutcome === "never_run" ? "not_observed_in_process" : job.lastOutcome,
      lastStartedAt: job.lastStartedAt, lastCompletedAt: job.localLastCompletedAt,
      runCount: job.runCount, errorCount: job.errorCount, skippedLockHeldCount: job.skippedLockHeldCount,
      workerObservations, durableLastSuccess: { status: "not_queried" },
    };
  });
}

/** Technical, process-local metadata only. No raw scheduler error, SQL, DB
 * query, business record, provider call, or mutation. */
export async function readTechnicalAuditRuntime(): Promise<TechnicalAuditRuntime> {
  const jobs = await getRegisteredJobsStatusSnapshot();
  const snapshot = getTechnicalAttemptSnapshot();
  return { scope: "current_web_process_only", observer: workflowObserverBuild(),
    ...snapshot, registeredJobs: projectTechnicalAuditJobs(jobs, snapshot.groups),
  };
}
