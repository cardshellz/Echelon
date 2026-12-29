import { logger } from "./logger";
import { workflowObserverBuild } from "./workflow-events";
import type { TechnicalAttempt, TechnicalAttemptGroup } from "@shared/types/technical-audit";

// One bounded process-local snapshot, not a durable audit ledger. No request,
// response, provider payload, actor, customer, SQL, or error object is retained.
export const TECHNICAL_GROUP_LIMIT = 2048;
export const TECHNICAL_RECENT_LIMIT = 64;
const SAFE_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function technicalCorrelationId(value: unknown): string | null {
  return typeof value === "string" && SAFE_UUID.test(value) ? value : null;
}
export function technicalRouteTemplate(value: unknown): string {
  return typeof value === "string" && /^\/[A-Za-z0-9_/.:[\]()?*+-]{0,254}$/.test(value)
    ? value : "(unmatched or dynamic)";
}
export function technicalWorkerName(value: unknown): string {
  return typeof value === "string" && /^[a-z][a-z0-9_.:-]{0,79}$/.test(value) ? value : "(unregistered worker)";
}
function safeAttempt(event: TechnicalAttempt): TechnicalAttempt {
  const separator = event.name.indexOf(" ");
  const method = event.name.slice(0, separator);
  const name = event.kind === "http"
    ? `${/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method) ? method : "OTHER"} ${technicalRouteTemplate(event.name.slice(separator + 1))}`
    : technicalWorkerName(event.name);
  return { kind: event.kind, name, correlationId: technicalCorrelationId(event.correlationId),
    durationMs: Number.isSafeInteger(event.durationMs) && event.durationMs >= 0 ? Math.min(event.durationMs, 86_400_000) : 0,
    outcome: event.outcome, status: Number.isSafeInteger(event.status) && event.status !== null && event.status >= 100 && event.status <= 599 ? event.status : null };
}
export function createTechnicalAttemptObserver(limits = {groups: TECHNICAL_GROUP_LIMIT, recent: TECHNICAL_RECENT_LIMIT},
  clock: () => Date = () => new Date()) {
  const since = clock().toISOString();
  const groups = new Map<string, TechnicalAttemptGroup>();
  const recent: (TechnicalAttempt & { observedAt: string })[] = [];
  let overflowAttempts = 0;
  return {
    record(input: TechnicalAttempt): void {
      const event = safeAttempt(input);
      const key = `${event.kind}:${event.name}`;
      const observedAt = clock().toISOString();
      let group = groups.get(key);
      if (!group && groups.size < limits.groups) {
        group = { kind: event.kind, name: event.name, completed: 0, rejected: 0, failed: 0, disconnected: 0,
          totalDurationMs: 0, maxDurationMs: 0 };
        groups.set(key, group);
      }
      if (!group) overflowAttempts++;
      else {
        group[event.outcome]++;
        group.totalDurationMs += event.durationMs;
        group.maxDurationMs = Math.max(group.maxDurationMs, event.durationMs);
        group.latestOutcome = event.outcome;
        group.latestObservedAt = observedAt;
        if (event.outcome === "completed") group.lastCompletedObservedAt = observedAt;
        else group.lastNonSuccessObservedAt = observedAt;
      }
      if (event.outcome !== "completed") {
        recent.push({ ...event, observedAt });
        if (recent.length > limits.recent) recent.shift();
      }
    },
    snapshot() {
      return { since, overflowAttempts, groups: [...groups.values()].map(group => ({ ...group })),
        recentNonSuccess: recent.map(event => ({ ...event })).reverse() };
    },
  };
}
const observer = createTechnicalAttemptObserver();
let logBackpressureSkips = 0;
export const getTechnicalAttemptSnapshot = () => ({ ...observer.snapshot(), logBackpressureSkips });

export function recordTechnicalAttempt(input: TechnicalAttempt, emit = true): void {
  try {
    // Only internal HTTP and worker wrappers may enter here. Validate the
    // route template before logging/retaining it, never use req.path.
    const event = safeAttempt(input);
    observer.record(event);
    // Reuse the structured log drain. Failures must not fill an unhealthy pipe.
    if (emit && (process.stdout.writableLength >= 64 * 1024 || process.stderr.writableLength >= 64 * 1024)) {
      logBackpressureSkips++;
      return;
    }
    if (emit) {
      const sink = event.outcome === "failed" || event.outcome === "disconnected" ? logger.warn : logger.info;
      const http = event.kind === "http" ? {
        method: event.name.slice(0, event.name.indexOf(" ")),
        path: event.name.slice(event.name.indexOf(" ") + 1),
        completed: event.outcome !== "disconnected",
      } : {};
      sink(event.kind === "http" ? "http.request_completed" : "technical.attempt", { ...event, ...http, ...workflowObserverBuild(),
        evidence: "transport_or_worker_completion_not_business_commit",
        correlation_id: event.correlationId, omsOrderId: undefined, oms_order_id: undefined,
        wmsOrderId: undefined, wms_order_id: undefined, shipmentId: undefined, shipment_id: undefined,
        channelEventId: undefined, channel_event_id: undefined, engineRef: undefined, engine_ref: undefined });
    }
  } catch { /* Best-effort diagnostics must not change the request/job outcome. */ }
}
