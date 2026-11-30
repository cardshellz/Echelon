/**
 * Environment switches for the .ops cost detection worker. Read here, once,
 * so the runner and the admin view agree on whether this process runs it.
 */
export const DROPSHIP_COST_DETECTION_ENABLED_VARIABLE = "DROPSHIP_COST_DETECTION_WORKER_ENABLED";
export const DROPSHIP_COST_DETECTION_DISABLED_VARIABLE = "DROPSHIP_COST_DETECTION_WORKER_DISABLED";

/**
 * Default-enabled in production so wholesale cost changes are detected and
 * surfaced without relying on manual env opt-in; opt-in in dev/test.
 * DISABLE_SCHEDULERS, *_DISABLED=true, and *_ENABLED=false always win.
 */
export function isDropshipCostDetectionWorkerEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  if (environment.DISABLE_SCHEDULERS === "true") return false;
  if (environment[DROPSHIP_COST_DETECTION_DISABLED_VARIABLE] === "true") return false;
  const configured = environment[DROPSHIP_COST_DETECTION_ENABLED_VARIABLE];
  if (configured === "false") return false;
  if (configured === "true") return true;
  return environment.NODE_ENV === "production" && configured === undefined;
}
