import { CHECK_INTERVAL_MS } from "./rehearsal.mjs";

export const HEARTBEAT_PATH = "/api/internal/dropship-monitor/heartbeat";
const MAX_AGE_MS = 2 * CHECK_INTERVAL_MS;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

// The Archon worker records each finished cycle, including a failed observation.
// A new heartbeat proves the worker ran. It says nothing about portal health.
export function evaluateHeartbeat(body, receivedAt, last) {
  if (body?.version !== 1 || Object.keys(body).length !== 3 ||
      !positiveInteger(body.sequence) || !positiveInteger(body.completedAtMs)) {
    return "HEARTBEAT_INVALID";
  }
  if (body.completedAtMs > receivedAt) return "HEARTBEAT_FUTURE";
  if (receivedAt - body.completedAtMs > MAX_AGE_MS) return "HEARTBEAT_STALE";
  if (last && (body.sequence <= last.sequence || body.completedAtMs <= last.completedAtMs)) {
    return "HEARTBEAT_REPLAY";
  }
  return "HEALTHY";
}
