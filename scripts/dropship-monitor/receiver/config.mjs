const address = /^[a-zA-Z0-9_+-]+(?:\.[a-zA-Z0-9_+-]+)*@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;

export function configuration(env) {
  const source = env.PAGE_SOURCE;
  const host = env.PAGE_TARGET_HOST;
  const from = env.PAGE_FROM;
  const owner = env.PAGE_OWNER;
  const token = env.PAGE_TOKEN;
  const apiKey = env.PAGE_RESEND_KEY;
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw new Error("TLS_VERIFICATION_REQUIRED");
  if (source === "archon-backup") {
    if (host !== undefined) throw new Error("UNEXPECTED_TARGET");
  } else {
    if (!["portal-primary", "portal-backup", "watchdog-primary", "watchdog-backup"].includes(source)) {
      throw new Error("INVALID_SOURCE");
    }
    const url = typeof host === "string" && URL.parse("https://" + host);
    if (!url || host !== url.host || host.length > 255 || !/^[a-z0-9.:[\]-]+$/.test(host)) {
      throw new Error("INVALID_TARGET");
    }
  }
  if (![from, owner].every(value => typeof value === "string" && value.length <= 254 && address.test(value))) {
    throw new Error("INVALID_MAILBOX");
  }
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) || /^(.{1,32})\1+$/.test(token) ||
      typeof apiKey !== "string" || !/^re_[\w-]{16,256}$/.test(apiKey)) throw new Error("INVALID_CREDENTIAL");
  if (!/^[1-9]\d{0,4}$/.test(env.PAGE_PORT) || Number(env.PAGE_PORT) > 65535) throw new Error("INVALID_PORT");
  return { source, host, from, owner, token, apiKey, port: Number(env.PAGE_PORT) };
}

const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

export function validPage({ source, host }, key, page) {
  if (typeof key !== "string" || page?.id !== key || page.severity !== "P1") return false;
  if (source === "archon-backup") {
    return Object.keys(page).length === 5 && positiveInteger(page.incidentId) &&
      positiveInteger(page.generation) && page.stage === "backup" &&
      key === `dropship-${page.incidentId}-${page.generation}-backup`;
  }
  const [target, route] = source.split("-");
  const watchdog = target === "watchdog";
  const incident = (watchdog ? "g06w-" : "g06-") + host + "-" + page.openedAtMs;
  return Object.keys(page).length === 6 && positiveInteger(page.openedAtMs) &&
    page.cause === (watchdog ? "ARCHON_HEARTBEAT_FAILED" : "PROCESS_LIVENESS_FAILED") &&
    page.incidentId === incident && page.route === route && key === incident + "-" + route;
}
