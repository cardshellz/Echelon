import { z } from "zod";
import { isAgentAccount } from "./workspace/authority/policy";
import { workspaceVersion } from "@shared/procurement/workspace";
import { valuationOrderIdSchema } from "@shared/procurement/valuation-approval";
import { startNonOverlappingScheduler } from "../../../infrastructure/non-overlapping-scheduler";
import { schedulerIsDisabled } from "../../../infrastructure/scheduler-config";
import { logger } from "../../../platform/observability/logger";

const INITIAL_DELAY_MS = 30_000;
const INTERVAL_MS = 60_000;
const LOG_EVENT = "procurement.completion_pilot";
const MAX_CONFIG_LENGTH = 1_024;

// This pilot intentionally accepts exactly one PO. Expanding the allowlist
// requires reviewing cross-order pause and recovery behavior first.
const pilotSchema = z.object({
  operatorId: z.string().min(1).max(100).regex(/^[^\s\u0000-\u001f\u007f]+$/).refine(id => !isAgentAccount(id)),
  purchaseOrderIds: z.tuple([valuationOrderIdSchema]),
}).strict();

const checkpointSchema = z.object({
  checkpointId: z.string().regex(/^[1-9]\d*$/),
  state: z.enum(["closed", "open", "review_required", "cancelled"]),
  version: workspaceVersion,
}).strict();

interface PilotDependencies {
  purchasing: {
    reconcileCompletion(id: number, operatorId: string): Promise<z.infer<typeof checkpointSchema> | null>;
  };
  schedule?: typeof startNonOverlappingScheduler;
  log?: Pick<typeof logger, "info" | "error">;
}

function parseConfiguration(raw: string) {
  if (raw.length > MAX_CONFIG_LENGTH) return null;
  try {
    const input: unknown = JSON.parse(raw);
    const result = pilotSchema.safeParse(input);
    // IDs cannot contain whitespace. A plain JSON round trip also rejects
    // duplicate keys and decimal literals that rounded to another PO's ID.
    return result.success && raw.replace(/\s+/g, "") === JSON.stringify(input) ? result.data : null;
  } catch {
    return null;
  }
}

/** The owner rechecks operator authority and autoCloseOnReconcile under
 * transaction locks on each pass. This in-process pause is intentionally
 * sticky until restart. Remove PROCUREMENT_COMPLETION_PILOT to stay paused
 * through a restart or release. No background fallback to an order scan. */
export function startCompletionPilot(
  dependencies: PilotDependencies,
  env: NodeJS.ProcessEnv = process.env,
): { stop(): Promise<void> } | null {
  const raw = env.PROCUREMENT_COMPLETION_PILOT;
  if (raw === undefined || schedulerIsDisabled("PROCUREMENT_COMPLETION_PILOT_DISABLED", env)
    || (env.DYNO !== undefined && env.DYNO !== "web.1")) return null;
  const log = dependencies.log ?? logger;
  const config = parseConfiguration(raw);
  if (!config) {
    log.error(LOG_EVENT, { code: "PO_COMPLETION_PILOT_INVALID_CONFIG" });
    return null;
  }
  const { operatorId, purchaseOrderIds: [purchaseOrderId] } = config;
  let stopped = false;
  let pending: Promise<void> | null = null;

  function pause() {
    if (stopped) return;
    stopped = true;
    timer.stop();
  }

  async function reconcile() {
    const value = await dependencies.purchasing.reconcileCompletion(purchaseOrderId, operatorId);
    if (value === null) {
      log.info(LOG_EVENT, { code: "PO_COMPLETION_SETTING_DISABLED", purchaseOrderId });
      return;
    }
    const result = checkpointSchema.parse(value);
    if (result.state === "review_required") {
      pause();
      log.error(LOG_EVENT, { code: "PO_COMPLETION_PILOT_REVIEW_REQUIRED", purchaseOrderId, ...result });
      return;
    }
    log.info(LOG_EVENT, { code: "PO_COMPLETION_CHECKPOINT", purchaseOrderId, ...result });
  }

  const timer = (dependencies.schedule ?? startNonOverlappingScheduler)({
    taskName: "procurement-completion-pilot", initialDelayMs: INITIAL_DELAY_MS, intervalMs: INTERVAL_MS,
    logger: { error: () => {
      pause();
      log.error(LOG_EVENT, { code: "PO_COMPLETION_SCHEDULER_FAILED", purchaseOrderId });
    } },
    async run() {
      if (stopped || pending) return;
      pending = reconcile().catch(() => {
        // Never relay a provider, DB, or validation message containing business data.
        pause();
        log.error(LOG_EVENT, { code: "PO_COMPLETION_PILOT_FAILED", purchaseOrderId });
      });
      try { await pending; } finally { pending = null; }
    },
  });
  return { async stop() {
    pause();
    await pending;
  } };
}
