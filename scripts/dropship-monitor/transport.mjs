// Only the HTTP adapter handles credentials. Errors and logs omit URLs and response text.
import { validHealth } from "./rehearsal.mjs";
import { HEARTBEAT_PATH } from "./heartbeat.mjs";

const TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 1024;

function endpoint(value, key) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(key);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.href !== value ||
      url.search || url.hash || value.includes("?") || value.includes("#")) throw new Error(key);
  return url;
}

export function healthTarget(env) {
  if (env.G06_MODE === "archon") {
    if (env.G06_HEALTH_URL !== undefined) throw new Error("MIXED_TARGETS");
    const heartbeat = endpoint(env.G06_HEARTBEAT_URL, "INVALID_HEARTBEAT_URL");
    if (heartbeat.pathname !== HEARTBEAT_PATH) throw new Error("INVALID_HEARTBEAT_URL");
    return heartbeat;
  }
  if (env.G06_MODE !== undefined && env.G06_MODE !== "portal") throw new Error("INVALID_MODE");
  if (env.G06_HEARTBEAT_URL !== undefined || env.G06_HEARTBEAT_TOKEN !== undefined) {
    throw new Error("MIXED_TARGETS");
  }
  const health = endpoint(env.G06_HEALTH_URL, "INVALID_HEALTH_URL");
  if (health.pathname !== "/api/health") throw new Error("INVALID_HEALTH_URL");
  return health;
}

export function configuration(env) {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw new Error("TLS_VERIFICATION_REQUIRED");
  const health = healthTarget(env);
  const primary = endpoint(env.G06_PRIMARY_URL, "INVALID_PRIMARY_URL");
  const backup = endpoint(env.G06_BACKUP_URL, "INVALID_BACKUP_URL");
  if (new Set([health, primary, backup].map(url => url.hostname.replace(/\.$/, ""))).size !== 3) {
    throw new Error("DISTINCT_HOSTS_REQUIRED");
  }
  const token = env.G06_PRIMARY_TOKEN;
  const alternate = env.G06_BACKUP_TOKEN;
  if (![token, alternate].every(value => typeof value === "string" && /^[\w.~+/-]{24,512}={0,2}$/.test(value))
      || token === alternate) throw new Error("INVALID_STAFF_TOKENS");
  const routes = { primary: { url: primary, token }, backup: { url: backup, token: alternate } };
  if (env.G06_MODE === "archon") {
    const heartbeatToken = env.G06_HEARTBEAT_TOKEN;
    // Match Archon's configuration checks for malformed or repeated test keys.
    if (typeof heartbeatToken !== "string" || !/^[a-f0-9]{64}$/.test(heartbeatToken) ||
        /^(.{1,32})\1+$/.test(heartbeatToken) || [token, alternate].includes(heartbeatToken)) {
      throw new Error("INVALID_HEARTBEAT_TOKEN");
    }
    return { health, heartbeatToken, ...routes };
  }
  return { health, ...routes };
}

async function readJson(response) {
  if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type"))) {
    await response.body?.cancel();
    throw new Error("INVALID_RESPONSE");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new Error("OVERSIZE_RESPONSE");
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

export function transport(config, request = fetch) {
  const send = (url, options) => request(url, {
    redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store", ...options,
  });
  return {
    async probe() {
      if (config.health.pathname === HEARTBEAT_PATH) {
        const response = await send(config.health, {
          method: "GET", headers: { Authorization: "Bearer " + config.heartbeatToken },
        });
        const body = await readJson(response);
        return response.headers.get("cache-control") === "no-store" ? body : null;
      }
      const response = await send(config.health, { method: "GET" });
      const body = await readJson(response);
      return response.headers.get("cache-control") === "no-store" && validHealth(response.status, body);
    },
    async deliver(alert) {
      const { url, token } = config[alert.route];
      const response = await send(url, {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + token,
          "Content-Type": "application/json",
          "Idempotency-Key": alert.id,
        },
        body: JSON.stringify(alert),
      });
      const receipt = await readJson(response);
      return receipt?.received === alert.id && Object.keys(receipt).length === 1;
    },
  };
}
