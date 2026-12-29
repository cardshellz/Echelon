import { getOmsOpsHealth, type OmsOpsHealthSummary, type OmsOpsIssue } from "./ops-health.service";
import {
  getOmsOpsAlertSchedulerHeartbeat,
  markOmsOpsAlertSchedulerRunFailed,
  markOmsOpsAlertSchedulerRunStarted,
  markOmsOpsAlertSchedulerRunSucceeded,
  markOmsOpsAlertSchedulerStarted,
  resetOmsOpsAlertSchedulerHeartbeatForTests,
} from "./oms-ops-alert-heartbeat";
import { logger } from "../../../platform/observability/logger";

const LOG_PREFIX = "[OMS Ops Alert]";
const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;
const WEBHOOK_TIMEOUT_MS = 5_000;

// The existing OMS webhook is a process-local fallback. Display counts still
// change, but only a new cause or a recurrence should break the cooldown.
interface DeliveredIssue {
  sentAt: number;
  lastObservation: number;
  clearOnce: boolean;
}
const deliveredIssues = new Map<string, DeliveredIssue>();
const pendingCodes = new Set<string>();

function observeRecovery(health: OmsOpsHealthSummary, active: ReadonlySet<string>): void {
  const observed = Date.parse(health.generatedAt);
  if (!Number.isFinite(observed)) return;
  const failedChecks = new Set(health.issues.filter(issue => issue.code === "OMS_FLOW_CHECK_FAILED")
    .flatMap(issue => issue.sample.flatMap(row => row && typeof row === "object" && "check" in row ? [String(row.check)] : [])));
  for (const [code, previous] of deliveredIssues) {
    // Missing evidence is not a recovery observation for a prior alert.
    if (observed <= previous.lastObservation) continue;
    if ((health.channelWriteback === null && code === "CHANNEL_WRITEBACK_MASKED_SPLIT") ||
        (health.canonicalWriteback == null && code === "CANONICAL_WRITEBACK_NEEDS_REVIEW") || failedChecks.has(code)) {
      deliveredIssues.set(code, { ...previous, lastObservation: observed, clearOnce: false });
      continue;
    }
    const clear = !active.has(code);
    if (clear && previous.clearOnce) deliveredIssues.delete(code);
    else deliveredIssues.set(code, { ...previous, lastObservation: observed, clearOnce: clear });
  }
}

function getDefaultDb(): any {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("../../../db").db;
}

function getWithAdvisoryLock(): <T>(lockId: number, fn: () => Promise<T>) => Promise<T | null> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("../../../infrastructure/scheduler-lock").withAdvisoryLock;
}

export interface OmsOpsAlertDecision {
  shouldAlert: boolean;
  signature: string;
  reason: "not_critical" | "cooldown" | "new_critical_signature";
  criticalIssues: OmsOpsIssue[];
}

export interface OmsOpsAlertSendResult {
  sent: boolean;
  reason: string;
  signature: string;
}

export function buildOmsOpsAlertSignature(health: OmsOpsHealthSummary): string {
  return health.issues
    .filter((issue) => issue.severity === "critical" && issue.count > 0)
    .map((issue) => `${issue.code}:${issue.count}`)
    .sort()
    .join("|");
}

export function evaluateOmsOpsAlert(
  health: OmsOpsHealthSummary,
  nowMs = Date.now(),
  cooldownMs = DEFAULT_COOLDOWN_MS,
): OmsOpsAlertDecision {
  const criticalIssues = health.issues.filter((issue) => issue.severity === "critical" && issue.count > 0);
  const signature = buildOmsOpsAlertSignature(health);

  if (criticalIssues.length === 0) {
    return { shouldAlert: false, signature, reason: "not_critical", criticalIssues };
  }

  const needsPage = criticalIssues.some(({ code }) => {
    const last = deliveredIssues.get(code);
    return !pendingCodes.has(code) && (!last || nowMs < last.sentAt || nowMs - last.sentAt >= cooldownMs);
  });
  if (!needsPage) {
    return { shouldAlert: false, signature, reason: "cooldown", criticalIssues };
  }

  return { shouldAlert: true, signature, reason: "new_critical_signature", criticalIssues };
}

export function buildOmsOpsAlertPayload(health: OmsOpsHealthSummary, criticalIssues: OmsOpsIssue[]) {
  const topLines = criticalIssues
    .slice(0, 8)
    .map((issue) => `- ${issue.code}: ${issue.count} - ${issue.message}`);
  const sample = criticalIssues[0]?.sample?.slice(0, 2) ?? [];

  return {
    content: [
      `CRITICAL: OMS/WMS flow health is ${health.status}`,
      `Critical count: ${health.counts.critical}; warning count: ${health.counts.warning}`,
      ...topLines,
      sample.length ? `Sample: ${JSON.stringify(sample)}` : "",
    ].filter(Boolean).join("\n"),
  };
}

export async function sendOmsOpsAlert(
  health: OmsOpsHealthSummary,
  options: {
    webhookUrl?: string | null;
    fetchImpl?: typeof fetch;
    nowMs?: number;
    cooldownMs?: number;
  } = {},
): Promise<OmsOpsAlertSendResult> {
  const nowMs = options.nowMs ?? Date.now();
  const decision = evaluateOmsOpsAlert(health, nowMs, options.cooldownMs ?? DEFAULT_COOLDOWN_MS);
  const active = new Set(decision.criticalIssues.map(issue => issue.code));
  observeRecovery(health, active);

  if (!decision.shouldAlert) {
    return { sent: false, reason: decision.reason, signature: decision.signature };
  }

  const webhookUrl =
    options.webhookUrl ||
    process.env.OMS_OPS_ALERT_WEBHOOK_URL ||
    process.env.DISCORD_WEBHOOK_URL ||
    null;

  if (!webhookUrl) {
    const payload = buildOmsOpsAlertPayload(health, decision.criticalIssues);
    logger.warn("oms.ops_alert_service", { message: `${LOG_PREFIX} critical health detected but OMS_OPS_ALERT_WEBHOOK_URL is not configured\n${payload.content}` });
    return { sent: false, reason: "webhook_not_configured", signature: decision.signature };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const claimed = [...active].filter(code => !pendingCodes.has(code));
  for (const code of claimed) pendingCodes.add(code);
  try {
    const response = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildOmsOpsAlertPayload(health, decision.criticalIssues)),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`OMS ops alert webhook returned ${response.status}`);
    const observed = Date.parse(health.generatedAt);
    for (const code of claimed) {
      deliveredIssues.set(code, {
        sentAt: nowMs,
        lastObservation: Number.isFinite(observed) ? observed : nowMs,
        clearOnce: false,
      });
    }
  } finally {
    for (const code of claimed) pendingCodes.delete(code);
  }
  return { sent: true, reason: decision.reason, signature: decision.signature };
}

export async function runOmsOpsAlertCheck(dbArg: any = getDefaultDb()): Promise<OmsOpsAlertSendResult> {
  const health = await getOmsOpsHealth(dbArg);
  const result = await sendOmsOpsAlert(health);
  if (result.sent) {
    logger.warn("oms.ops_alert_service", { message: `${LOG_PREFIX} sent critical alert signature=${result.signature}` });
  }
  return result;
}

export function resetOmsOpsAlertStateForTests(): void {
  deliveredIssues.clear();
  pendingCodes.clear();
  resetOmsOpsAlertSchedulerHeartbeatForTests();
}

export function startOmsOpsAlertScheduler(dbArg: any = getDefaultDb()): void {
  if (process.env.DISABLE_SCHEDULERS === "true") return;
  const withAdvisoryLock = getWithAdvisoryLock();
  const lockId = 918406;
  markOmsOpsAlertSchedulerStarted();

  const runLocked = () => {
    markOmsOpsAlertSchedulerRunStarted();
    return withAdvisoryLock(lockId, async () => {
      await runOmsOpsAlertCheck(dbArg);
      markOmsOpsAlertSchedulerRunSucceeded();
    }).catch((err) => {
      markOmsOpsAlertSchedulerRunFailed(err);
      logger.error("oms.ops_alert_service", { message: `${LOG_PREFIX} scheduled run error: ${getOmsOpsAlertSchedulerHeartbeat().lastError}` });
    });
  };

  logger.info("oms.ops_alert_service", { message: `${LOG_PREFIX} Scheduler started (every 5 minutes, dyno-safe lock)` });
  setTimeout(runLocked, 45_000);
  setInterval(runLocked, 5 * 60 * 1000);
}
