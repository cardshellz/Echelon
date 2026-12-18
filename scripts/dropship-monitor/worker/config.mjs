import { configuration } from "../transport.mjs";

const PAGE_PATH = "/api/internal/dropship-monitor/page";
const validSecret = token => typeof token === "string" && /^[a-f0-9]{64}$/.test(token) &&
  !/^(.{1,32})\1+$/.test(token);

function routes(env, source) {
  const group = "G06_" + source + "_";
  return {
    G06_PRIMARY_URL: env[group + "PRIMARY_URL"],
    G06_BACKUP_URL: env[group + "BACKUP_URL"],
    G06_PRIMARY_TOKEN: env[group + "PRIMARY_TOKEN"],
    G06_BACKUP_TOKEN: env[group + "BACKUP_TOKEN"],
  };
}

// Pin the target and role order in durable storage. Secret rotation leaves the
// binding unchanged. Use the same canonical URL contract as the Node service.
export function settings(env) {
  if (env.G06_ENABLED !== "true") throw new Error("DISABLED");
  const portal = configuration({ G06_HEALTH_URL: env.G06_HEALTH_URL, ...routes(env, "PORTAL") });
  const archon = configuration({
    G06_MODE: "archon", G06_HEARTBEAT_URL: env.G06_HEARTBEAT_URL,
    G06_HEARTBEAT_TOKEN: env.G06_HEARTBEAT_TOKEN, ...routes(env, "WATCHDOG"),
  });
  const actor = env.G06_OPERATOR;
  if (typeof actor !== "string" || !/^[\w.@-]{1,100}$/.test(actor) || actor === "monitor") {
    throw new Error("INVALID_OPERATOR");
  }
  const receivers = [portal.primary, portal.backup, archon.primary, archon.backup];
  if (receivers.some(route => route.url.pathname !== PAGE_PATH)) throw new Error("INVALID_PAGE_PATH");
  const urls = [portal.health, archon.health, ...receivers.map(route => route.url)];
  if (urls.some(url => url.host.length > 255 || !/^[a-z0-9.:[\]-]+$/.test(url.host)) ||
      new Set(urls.map(url => url.hostname.replace(/\.$/, ""))).size !== urls.length) {
    throw new Error("INVALID_DESTINATIONS");
  }
  const secrets = [env.G06_OPERATOR_TOKEN, archon.heartbeatToken, ...receivers.map(route => route.token)];
  if (secrets.includes(actor) || !secrets.every(validSecret) || new Set(secrets).size !== secrets.length) {
    throw new Error("INVALID_CREDENTIALS");
  }
  const binding = JSON.stringify([1, actor, ...urls.map(url => url.href)]);
  return { portal, archon, actor, binding };
}
