import type { TechnicalAuditRuntime } from "@shared/types/technical-audit";
import { getTechnicalAttemptSnapshot } from "../../../platform/observability/technical-attempts";
import { workflowObserverBuild } from "../../../platform/observability/workflow-events";
import { getRegisteredJobsStatusSnapshot } from "../../../infrastructure/job-registry";
import { readTechnicalAuditCatalog } from "../infrastructure/technical-audit-catalog.repository";

export { readTechnicalAuditCatalog };

/** Technical, process-local metadata only. No raw scheduler error, SQL, DB
 * query, business record, provider call, or mutation. */
export async function readTechnicalAuditRuntime(): Promise<TechnicalAuditRuntime> {
  const jobs = await getRegisteredJobsStatusSnapshot();
  return { scope: "current_web_process_only", observer: workflowObserverBuild(),
    ...getTechnicalAttemptSnapshot(),
    registeredJobs: jobs.map(job => ({
      name: job.name, cadenceMs: job.cadenceMs, disabled: job.disabled, inFlight: job.inFlight,
      lastOutcome: job.lastOutcome, lastStartedAt: job.lastStartedAt, lastCompletedAt: job.lastCompletedAt,
      runCount: job.runCount, errorCount: job.errorCount, skippedLockHeldCount: job.skippedLockHeldCount,
    })),
  };
}
