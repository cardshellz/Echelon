import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openStore, tick } from "../monitor.mjs";
import { configuration as monitorConfig, transport } from "../transport.mjs";
import { configuration, validPage } from "./config.mjs";
import { emailSender } from "./email.mjs";
import { receiver } from "./http.mjs";
import { deliverOne, enqueue, openQueue, summary } from "./outbox.mjs";

const env = {
  PAGE_SOURCE: "archon-backup",
  PAGE_PORT: "4123",
  PAGE_OWNER: "owner@example.invalid",
  PAGE_FROM: "sender@example.invalid",
  PAGE_TOKEN: createHash("sha256").update("synthetic receiver").digest("hex"),
  PAGE_RESEND_KEY: "re_" + "x".repeat(24),
};
const config = configuration(env);
const page = { id: "dropship-4-2-backup", incidentId: 4, generation: 2, stage: "backup", severity: "P1" };
const receipt = "00000000-1111-2222-3333-444444444444";
const minute = 60_000;
const localPath = "/api/internal/dropship-monitor/page";

test("the configured sender, owner, source, role and canonical target are mandatory", () => {
  for (const key of Object.keys(env)) assert.throws(() => configuration({ ...env, [key]: undefined }));
  for (const override of [
    { PAGE_PORT: "0" }, { PAGE_PORT: "65536" }, { PAGE_SOURCE: "archon-primary" },
    { PAGE_TARGET_HOST: "portal.invalid" }, { PAGE_OWNER: "one@test.invalid,two@test.invalid" },
    { PAGE_FROM: "one@test.invalid\r\nBcc:other@test.invalid" }, { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    { PAGE_TOKEN: "ab".repeat(32) }, { PAGE_RESEND_KEY: "invalid" },
    { PAGE_SOURCE: "portal-primary" }, { PAGE_SOURCE: "portal-backup", PAGE_TARGET_HOST: "a.invalid/secret" },
  ]) assert.throws(() => configuration({ ...env, ...override }));
  for (const target of ["portal", "watchdog"]) {
    for (const route of ["primary", "backup"]) {
      const source = target + "-" + route;
      const settings = configuration({ ...env, PAGE_SOURCE: source, PAGE_TARGET_HOST: "app.invalid" });
      const incidentId = (target === "portal" ? "g06-" : "g06w-") + "app.invalid-60000";
      const payload = {
        id: incidentId + "-" + route, incidentId, route, severity: "P1", openedAtMs: minute,
        cause: target === "portal" ? "PROCESS_LIVENESS_FAILED" : "ARCHON_HEARTBEAT_FAILED",
      };
      assert.ok(validPage(settings, payload.id, payload));
      assert.ok(!validPage(config, payload.id, payload));
      for (const override of [{ cause: "other" }, { extra: true }, { openedAtMs: 1 }, { route: "wrong" }]) {
        assert.ok(!validPage(settings, payload.id, { ...payload, ...override }));
      }
    }
  }
});

function post(port, payload, headers = {}, path = localPath) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const req = request({
    host: "127.0.0.1", port, path, method: "POST", agent: false, signal: AbortSignal.timeout(3_000),
    headers: {
      Authorization: "Bearer " + config.token, "Idempotency-Key": page.id,
      "Content-Type": "application/json", ...headers,
    },
  });
  const result = once(req, "response");
  req.end(body);
  return result.then(async ([response]) => {
    let data = "";
    for await (const chunk of response) data += chunk;
    return { status: response.statusCode, body: JSON.parse(data) };
  });
}

test("loopback receiver rejects unauthenticated and malformed requests and durably deduplicates", async t => {
  const db = openQueue(":memory:", config, true);
  const logs = [];
  const server = receiver(config, db, () => minute, event => logs.push(event));
  t.after(() => { server.close(); db.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  assert.equal((await post(port, page, {}, "/")).status, 404);
  assert.equal((await post(port, page, { Authorization: "Bearer invalid" })).status, 401);
  assert.equal((await post(port, page, { "Idempotency-Key": "wrong" })).status, 400);
  assert.equal((await post(port, page, { "Content-Type": "text/plain" })).status, 400);
  for (const invalid of [
    "{", "x".repeat(1025), {}, null, { ...page, incidentId: 0 }, { ...page, generation: -1 },
    { ...page, stage: "primary" }, { ...page, severity: "P2" }, { ...page, owner: "other@example.invalid" },
  ]) assert.equal((await post(port, invalid)).status, 400);
  assert.deepEqual(summary(db), []);
  // Losing one receipt may cause an overlapping retry.
  for (const result of await Promise.all([post(port, page), post(port, page)])) {
    assert.deepEqual(result, { status: 200, body: { received: page.id } });
  }
  assert.deepEqual(logs.map(event => event.action), ["QUEUED", "DUPLICATE"]);
  assert.equal(summary(db)[0].count, 1);
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  const next = { ...page, id: "dropship-4-3-backup", generation: 3 };
  assert.equal((await post(port, next, { "Idempotency-Key": next.id })).status, 503);
  assert.equal(summary(db)[0].count, 1);
  for (const secret of [env.PAGE_TOKEN, env.PAGE_RESEND_KEY, env.PAGE_OWNER, "fixture"]) {
    assert.equal(JSON.stringify(logs).includes(secret), false);
  }
});

test("CLI init is local, receiver binding survives restart, lost provider receipt retries one owner and key", async t => {
  const root = mkdtempSync(join(tmpdir(), "g06-page-"));
  const path = join(root, "pages.sqlite");
  let db;
  t.after(() => { db?.close(); rmSync(root, { recursive: true }); });
  const service = fileURLToPath(new URL("./service.mjs", import.meta.url));
  const cli = command => spawnSync(process.execPath, [service, command], {
    env: command === "status" ? { PAGE_DB: path } : { ...env, PAGE_DB: path },
    windowsHide: true, timeout: 5_000, encoding: "utf8",
  });
  assert.equal(cli("status").status, 1);
  const init = cli("init");
  assert.equal(init.status, 0, init.stderr);
  assert.equal(cli("init").status, 1);
  assert.throws(() => openQueue(path, { ...config, owner: "another@example.invalid" }), /MISMATCH/);
  assert.throws(() => openQueue(path, { ...config, source: "portal-primary" }), /MISMATCH/);
  db = openQueue(path, config);
  const requests = [];
  const send = emailSender(config, async (url, options) => {
    requests.push({ url, ...options });
    if (requests.length === 1) throw new Error("lost " + env.PAGE_RESEND_KEY);
    return Response.json({ id: receipt });
  });
  enqueue(db, page.id, minute);
  assert.equal((await deliverOne(db, send, () => minute)).action, "DELIVERY_UNCONFIRMED");
  db.close();
  db = openQueue(path, config);
  assert.equal(enqueue(db, page.id, minute + 1), "DUPLICATE");
  assert.equal(await deliverOne(db, send, () => 2 * minute - 1), null);
  assert.equal((await deliverOne(db, send, () => 2 * minute)).action, "PROVIDER_ACCEPTED");
  assert.equal(enqueue(db, page.id, 3 * minute), "DUPLICATE");
  assert.equal(await deliverOne(db, send, () => 3 * minute), null);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body, requests[1].body);
  assert.deepEqual(requests[0].headers, requests[1].headers);
  const req = requests[0];
  assert.equal(req.url, "https://api.resend.com/emails");
  assert.equal(req.method, "POST");
  assert.equal(req.redirect, "error");
  assert.ok(req.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(req.body).to, [env.PAGE_OWNER]);
  assert.match(req.headers["Idempotency-Key"], /^dropship\/[0-9a-f]{64}$/);
  assert.equal(req.headers.Authorization, "Bearer " + env.PAGE_RESEND_KEY);
  assert.ok(!req.body.includes(env.PAGE_TOKEN));
  const result = cli("status");
  assert.equal(JSON.parse(result.stdout).pages[0].state, "accepted");
  assert.ok(!result.stdout.includes(env.PAGE_RESEND_KEY));
});

test("expired claims are fenced, pending messages age into review before provider key expiry", async t => {
  const db = openQueue(":memory:", config, true);
  t.after(() => db.close());
  enqueue(db, page.id, minute);
  let now = minute;
  const late = Promise.withResolvers();
  const first = deliverOne(db, () => late.promise, () => now);
  assert.equal(await deliverOne(db, async () => receipt, () => now), null);
  now += 30_000;
  assert.equal((await deliverOne(db, async () => receipt, () => now)).action, "PROVIDER_ACCEPTED");
  late.resolve(null);
  assert.equal((await first).action, "LEASE_LOST");
  assert.equal(summary(db)[0].state, "accepted");
  enqueue(db, "dropship-4-3-backup", now);
  now += 23 * 60 * minute;
  const aged = await deliverOne(db, async () => receipt, () => now);
  assert.equal(aged.action, "REVIEW_REQUIRED");
  assert.equal(aged.attempt, 0);
  assert.equal(await deliverOne(db, async () => receipt, () => now), null);
});

test("a provider error, malformed receipt or oversized body cannot mark a message accepted", async () => {
  for (const response of [
    Response.json({ id: receipt }, { status: 500 }), Response.json({ id: "wrong" }),
    Response.json({ id: receipt, extra: true }),
    Response.json({}), Response.json({ id: receipt, extra: "x".repeat(1024) }), new Response("bad"),
  ]) assert.equal(await emailSender(config, async () => response)(page.id), null);
});

test("provider failures are classified without echoing response content and remain pending", async t => {
  const db = openQueue(":memory:", config, true);
  t.after(() => db.close());
  enqueue(db, page.id, minute);
  let at = minute;
  for (const [status, expected] of [[401, "PROVIDER_AUTH_FAILED"], [429, "PROVIDER_THROTTLED"], [422, "PROVIDER_REJECTED"]]) {
    const send = emailSender(config, async () => Response.json({ error: env.PAGE_RESEND_KEY }, { status }));
    const result = await deliverOne(db, send, () => at);
    assert.equal(result.action, expected);
    assert.ok(!JSON.stringify(result).includes(env.PAGE_RESEND_KEY));
    assert.equal(summary(db)[0].state, "pending");
    at += minute;
  }
});

test("a watchdog outage reaches the actual G06 receiver and a lost HTTP receipt cannot duplicate email", async t => {
  const settings = configuration({ ...env, PAGE_SOURCE: "watchdog-primary", PAGE_TARGET_HOST: "archon.invalid" });
  const routes = monitorConfig({
    G06_MODE: "archon", G06_HEARTBEAT_URL: "https://archon.invalid/api/internal/dropship-monitor/heartbeat",
    G06_HEARTBEAT_TOKEN: createHash("sha256").update("fixture only").digest("hex"),
    G06_PRIMARY_URL: "https://first.invalid" + localPath, G06_PRIMARY_TOKEN: settings.token,
    G06_BACKUP_URL: "https://second.invalid" + localPath, G06_BACKUP_TOKEN: "b".repeat(24),
  });
  const monitor = openStore(":memory:", routes.health.href, { initialize: true, routes });
  const db = openQueue(":memory:", settings, true);
  const logs = [];
  const server = receiver(settings, db, () => 2 * minute, event => logs.push(event));
  t.after(() => { server.close(); db.close(); monitor.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const adapters = transport(routes, async (url, options) => {
    if (options.method === "GET") throw new Error("synthetic outage");
    const result = await post(server.address().port, options.body, options.headers, url.pathname);
    if (logs.length === 1) throw new Error("synthetic lost receipt");
    return Response.json(result.body, { status: result.status });
  });
  await tick(monitor, adapters, minute);
  assert.equal((await tick(monitor, adapters, 2 * minute)).incident.primary_received, null);
  assert.equal((await tick(monitor, adapters, 3 * minute)).incident.primary_received, 3 * minute);
  assert.deepEqual(logs.map(event => event.action), ["QUEUED", "DUPLICATE"]);
  const emails = [];
  const send = emailSender(settings, async (_url, options) => {
    emails.push(JSON.parse(options.body));
    return Response.json({ id: receipt });
  });
  assert.equal((await deliverOne(db, send, () => 3 * minute)).action, "PROVIDER_ACCEPTED");
  assert.equal(await deliverOne(db, send, () => 4 * minute), null);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /g06w-archon.invalid-120000-primary/);
  assert.deepEqual(emails[0].to, [settings.owner]);
});

test("a full pending queue preserves existing receipts and refuses additional work until capacity frees", async t => {
  const db = openQueue(":memory:", config, true);
  t.after(() => db.close());
  for (let i = 1; i <= 500; i++) enqueue(db, `dropship-${i}-1-backup`, minute);
  assert.equal(enqueue(db, "dropship-1-1-backup", minute), "DUPLICATE");
  assert.throws(() => enqueue(db, page.id, minute), /QUEUE_FULL/);
  await deliverOne(db, async () => receipt, () => minute);
  assert.equal(enqueue(db, page.id, minute), "QUEUED");
});
