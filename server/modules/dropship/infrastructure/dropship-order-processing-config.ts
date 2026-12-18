import { envPositiveInteger } from "../../../infrastructure/scheduler-config";

const DEFAULT_STALE_PROCESSING_MINUTES = 30;

/** The intake recovery sweep and its monitor must use the same claim lifetime. */
export function staleProcessingMinutesFromEnv(env: NodeJS.ProcessEnv): number {
  return envPositiveInteger("DROPSHIP_ORDER_PROCESSING_STALE_PROCESSING_MINUTES", DEFAULT_STALE_PROCESSING_MINUTES, env);
}
