import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createServer, request } from "node:http";
import test from "node:test";
import { createMonitor, validHealth } from "./rehearsal.mjs";

const LOOPBACK = "127.0.0.1";
const IO_TIMEOUT_MS = 3_000;

async function readBody(message) {
  let body = "";
  message.setEncoding("utf8");
  for await (const chunk of message) {
    body += chunk;
    if (body.length > 1024) throw new Error("Unexpected fixture payload size");
  }
  return body;
}

// Direct HTTP only to the ports allocated by our own fixtures. No redirect
// following, proxy discovery, inherited API keys, or operator-supplied URLs.
async function exchange(port, alert) {
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const req = request({
    host: LOOPBACK, port, agent: false, signal: AbortSignal.timeout(IO_TIMEOUT_MS),
    method: alert ? "POST" : "GET",
    path: alert ? "/internal-alert" : "/api/health",
    headers: alert ? { "Idempotency-Key": alert.id, "Content-Type": "application/json" } : {},
  });
  const response = once(req, "response");
  req.end(alert ? JSON.stringify(alert) : undefined);
  const [res] = await response;
  const body = JSON.parse(await readBody(res));
  if (!alert) return validHealth(res.statusCode, body);
  if (res.statusCode !== 200) throw new Error("Receiver did not acknowledge alert");
  return body.received;
}

async function startApp(t) {
  const app = fork(new URL("./mock-app.mjs", import.meta.url), [], {
    execArgv: [], env: {}, windowsHide: true,
  });
  t.after(() => {
    if (app.exitCode === null && app.signalCode === null) app.kill();
  });
  const [ready] = await once(app, "message", { signal: AbortSignal.timeout(IO_TIMEOUT_MS) });
  return {
    port: ready.port,
    stop: async () => {
      const done = once(app, "exit", { signal: AbortSignal.timeout(IO_TIMEOUT_MS) });
      app.disconnect();
      const [code] = await done;
      assert.equal(code, 0);
    },
  };
}

test("app exits, the second miss reaches a separate receiver, and a lost acknowledgment is retried once", async t => {
  const attempts = [];
  const inbox = new Set();
  const receiver = createServer(async (req, res) => {
    const id = req.headers["idempotency-key"];
    if (req.method !== "POST" || req.url !== "/internal-alert" || !/^g06-app-down-\d+$/.test(id)) {
      res.writeHead(400).end();
      return;
    }
    let payload;
    try {
      payload = await readBody(req);
      if (JSON.parse(payload).id !== id) throw new Error("Invalid incident identity");
    } catch {
      res.writeHead(400).end();
      return;
    }
    attempts.push({ id, payload });
    inbox.add(id);
    // The first attempt was recorded, but no acknowledgment reached the sender.
    if (attempts.length === 1) res.destroy();
    else res.writeHead(200).end(JSON.stringify({ received: id }));
  });
  receiver.listen(0, LOOPBACK);
  await once(receiver, "listening");
  t.after(() => receiver.close());
  let app = await startApp(t);
  const sample = createMonitor({
    probe: () => exchange(app.port),
    deliver: alert => exchange(receiver.address().port, alert),
  });

  assert.equal((await sample()).state, "healthy");
  await app.stop();
  const first = await sample();
  assert.equal(first.atMs, 60_000);
  assert.equal(first.state, "suspect");
  assert.equal(attempts.length, 0);
  const second = await sample();
  assert.equal(second.atMs, 120_000);
  assert.equal(second.state, "open");
  assert.equal(second.deliveryError, "DELIVERY_FAILED");
  assert.equal(inbox.size, 1);
  assert.equal((await sample()).acknowledged, true);
  assert.equal((await sample()).state, "open");
  app = await startApp(t);
  assert.equal((await sample()).state, "open");
  const last = await sample();
  assert.equal(last.state, "awaiting_reconciliation");
  assert.equal(last.succeeded, 2);
  assert.deepEqual(attempts, [second.incident, second.incident].map(alert => ({
    id: alert.id, payload: JSON.stringify(alert),
  })));
  assert.deepEqual([...inbox], ["g06-app-down-120000"]);
  t.diagnostic(JSON.stringify({ first, second, last, attempts: attempts.length, received: inbox.size }));
  await app.stop();
});

test("health requires the exact successful HTTP contract", () => {
  assert.ok(validHealth(200, { ok: true }));
  for (const body of [null, {}, { ok: 1 }, { ok: "true" }, { ok: true, extra: true }]) {
    assert.equal(validHealth(200, body), false);
  }
  for (const status of [204, 302, 500]) assert.equal(validHealth(status, { ok: true }), false);
});

test("transient failures reset, wrong receipts stay pending even when probes resume", async () => {
  const results = [false, true, false, false, true, true, false];
  const attempts = [];
  const sample = createMonitor({
    probe: async () => results.shift(),
    deliver: async alert => {
      attempts.push(alert.id);
      return attempts.length < 3 ? "wrong-id" : alert.id;
    },
  });
  for (const state of ["suspect", "healthy", "suspect"]) assert.equal((await sample()).state, state);
  assert.deepEqual(attempts, []);
  assert.equal((await sample()).deliveryError, "UNCONFIRMED_RECEIPT");
  assert.equal((await sample()).acknowledged, false);
  assert.equal((await sample()).acknowledged, true);
  assert.equal((await sample()).state, "open");
  assert.deepEqual(attempts, Array(3).fill("g06-app-down-180000"));
});

test("overlapping calls cannot turn a single miss into an incident", async () => {
  const sample = createMonitor({ probe: async () => false, deliver: async () => assert.fail("unexpected alert") });
  const first = sample();
  await assert.rejects(sample(), /still running/);
  assert.equal((await first).state, "suspect");
});
