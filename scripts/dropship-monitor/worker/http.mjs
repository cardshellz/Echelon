import { validHealth } from "../rehearsal.mjs";
import { evaluateHeartbeat } from "../heartbeat.mjs";

const LIMIT_BYTES = 1024;
const TIMEOUT_MS = 5000;

async function readJson(message) {
  if (!message.body ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(message.headers.get("content-type")) ||
      Number(message.headers.get("content-length")) > LIMIT_BYTES) {
    await message.body?.cancel();
    throw new Error("BAD_CONTRACT");
  }
  const bytes = new Uint8Array(LIMIT_BYTES);
  const reader = message.body.getReader();
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > LIMIT_BYTES - size) throw new Error("OVERSIZE");
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel();
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
}

// Bound the entire request including response streaming. Never follow redirects
// with the heartbeat or route-specific credential.
async function bounded(work) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("TIMEOUT"));
    }, TIMEOUT_MS);
  });
  try {
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function exchange(url, options) {
  return bounded(async signal => {
    const response = await fetch(url, { ...options, signal, redirect: "manual", cache: "no-store" });
    if (response.status !== 200 || response.redirected || response.headers.get("cache-control") !== "no-store") {
      await response.body?.cancel();
      throw new Error("BAD_CONTRACT");
    }
    return readJson(response);
  });
}

export async function probe(config, previous, clock) {
  const headers = config.heartbeatToken ? { Authorization: "Bearer " + config.heartbeatToken } : {};
  let body;
  try {
    body = await exchange(config.health, { method: "GET", headers });
  } catch (error) {
    return { action: error?.message === "TIMEOUT" ? "TIMEOUT" : "PROBE_ERROR" };
  }
  if (!config.heartbeatToken) return { action: validHealth(200, body) ? "HEALTHY" : "MISS" };
  const action = evaluateHeartbeat(body, clock(), previous);
  return { action, heartbeat: action === "HEALTHY" ? body : previous };
}

export async function deliver(route, page) {
  try {
    const body = await exchange(route.url, {
      method: "POST", body: JSON.stringify(page),
      headers: {
        Authorization: "Bearer " + route.token,
        "Content-Type": "application/json",
        "Idempotency-Key": page.id,
      },
    });
    return body?.received === page.id && Object.keys(body).length === 1 ? "RECEIVED" : "UNCONFIRMED";
  } catch (error) {
    return error?.message === "TIMEOUT" ? "TIMEOUT" : "DELIVERY_ERROR";
  }
}

export async function command(request) {
  if (request.headers.has("content-encoding")) throw new Error("INVALID_COMMAND");
  const body = await bounded(() => readJson(request));
  if (body?.command === "init" && Object.keys(body).length === 1) return body;
  if (!["ack", "reconcile"].includes(body?.command) || Object.keys(body).length !== 4 ||
      !["portal", "archon"].includes(body.mode) ||
      typeof body.id !== "string" || !/^[a-z0-9.:[\]-]{1,300}$/.test(body.id) ||
      typeof body.evidence !== "string" || !/^[\w.-]{1,100}$/.test(body.evidence)) {
    throw new Error("INVALID_COMMAND");
  }
  return body;
}
