import { CHECK_INTERVAL_MS } from "./rehearsal.mjs";

export const ESCALATION_MS = 10 * CHECK_INTERVAL_MS;
const RECOVERY_THRESHOLD = 2;

export function incidentState(sampled, healthStreak, incident) {
  if (incident) return healthStreak === RECOVERY_THRESHOLD ? "awaiting_reconciliation" : "open";
  if (sampled === null) return "unknown";
  return healthStreak ? "healthy" : "suspect";
}

// Two consecutive misses open a generation. Recovery rearms even if a human
// has not reconciled. A single subsequent miss must not consume that rearm.
export function transition(previous, action, host, now, slot = null) {
  const healthy = action === "HEALTHY";
  // Node schedules from the last start, so allow jitter until a full check is
  // missed. Workers have explicit slots even when a callback starts late.
  const adjacent = slot === null
    ? previous.sampled !== null && now - previous.sampled < 2 * CHECK_INTERVAL_MS
    : previous.slot !== null && slot - previous.slot === CHECK_INTERVAL_MS;
  const priorGood = adjacent ? previous.health_streak : 0;
  const streak = healthy ? Math.min(priorGood + 1, RECOVERY_THRESHOLD) : 0;
  const prior = previous.incident;
  const relapse = prior?.rearmed === 1 && previous.health_streak === 0;
  if (!healthy && (previous.state === "suspect" || relapse)) {
    const prefix = previous.mode === "archon" ? "g06w-" : "g06-";
    return { id: prefix + host + "-" + now, streak, event: relapse ? "RELAPSE" : "OPEN" };
  }
  const rearmed = streak === RECOVERY_THRESHOLD && prior?.rearmed === 0;
  return { id: prior?.id ?? null, streak, event: rearmed ? "REARMED" : null };
}

export function canReconcile(before, now) {
  return before.incident !== null && before.incident.acknowledged !== null &&
    now >= before.incident.acknowledged && before.state === "awaiting_reconciliation" &&
    now >= before.sampled && now < before.sampled + CHECK_INTERVAL_MS;
}

export function pendingPage(incident, route, now, mode) {
  if (!incident || incident.acknowledged !== null || incident.resolved !== null) return null;
  if (route === "primary" && incident.primary_received !== null) return null;
  if (route === "backup" && (incident.backup_received !== null || now < incident.opened + ESCALATION_MS)) return null;
  const cause = mode === "archon" ? "ARCHON_HEARTBEAT_FAILED" : "PROCESS_LIVENESS_FAILED";
  return Object.freeze({
    id: incident.id + "-" + route, incidentId: incident.id, route,
    severity: "P1", cause, openedAtMs: incident.opened,
  });
}
