// Local rehearsal only. Each awaited sample advances a virtual clock by one minute.
export const CHECK_INTERVAL_MS = 60_000;
const FAILURE_THRESHOLD = 2;
const SUCCESS_THRESHOLD = 2;

export function validHealth(status, body) {
  return status === 200 && body?.ok === true && Object.keys(body).length === 1;
}

/**
 * One incident per exercise. Neither probe success nor transport acknowledgment
 * closes an incident. Backlog reconciliation is deliberately outside this drill.
 * @param {{ probe: () => Promise<boolean>, deliver: (alert: Readonly<{id: string, openedAtMs: number}>) => Promise<string> }} adapters
 */
export function createMonitor({ probe, deliver }) {
  if (typeof probe !== "function" || typeof deliver !== "function") throw new TypeError("Missing local adapters");
  let nextMs = 0;
  let failed = 0;
  let succeeded = 0;
  let incident = null;
  let acknowledged = false;
  let running = false;

  return async function sample() {
    if (running) throw new Error("Previous sample still running");
    running = true;
    try {
      const atMs = nextMs;
      nextMs += CHECK_INTERVAL_MS;
      let healthy = false;
      let probeError = null;
      try {
        healthy = await probe() === true;
        if (!healthy) probeError = "UNHEALTHY_RESPONSE";
      } catch {
        probeError = "PROBE_FAILED";
      }

      failed = healthy ? 0 : failed + 1;
      succeeded = healthy ? succeeded + 1 : 0;
      if (failed === FAILURE_THRESHOLD && !incident) {
        incident = Object.freeze({ id: `g06-app-down-${atMs}`, openedAtMs: atMs });
      }

      let deliveryError = null;
      if (incident && !acknowledged) {
        try {
          acknowledged = await deliver(incident) === incident.id;
          if (!acknowledged) deliveryError = "UNCONFIRMED_RECEIPT";
        } catch {
          deliveryError = "DELIVERY_FAILED";
        }
      }

      let state = healthy ? "healthy" : "suspect";
      if (incident) state = succeeded >= SUCCESS_THRESHOLD ? "awaiting_reconciliation" : "open";
      return Object.freeze({ atMs, state, probeError, failed, succeeded, incident, acknowledged, deliveryError });
    } finally {
      running = false;
    }
  };
}
