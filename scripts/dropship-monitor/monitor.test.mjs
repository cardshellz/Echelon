import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { openStore, respond, status, tick } from "./monitor.mjs";
import { configuration, transport } from "./transport.mjs";

const minute = 60_000;
const env = {
  G06_HEALTH_URL: "https://app.invalid/api/health",
  G06_PRIMARY_URL: "https://primary.invalid/staff",
  G06_BACKUP_URL: "https://backup.invalid/staff",
  G06_PRIMARY_TOKEN: "a".repeat(24),
  G06_BACKUP_TOKEN: "b".repeat(24),
};

function storePath(t) {
  const root = mkdtempSync(join(tmpdir(), "g06-"));
  t.after(() => rmSync(root, { recursive: true }));
  return join(root, "monitor.sqlite");
}

test("only distinct HTTPS routes and separate credentials are accepted", () => {
  assert.equal(configuration(env).health.href, env.G06_HEALTH_URL);
  for (const key of Object.keys(env)) assert.throws(() => configuration({ ...env, [key]: undefined }));
  for (const override of [
    { G06_HEALTH_URL: "https://app.invalid/" },
    { G06_PRIMARY_URL: "http://primary.invalid/staff" },
    { G06_PRIMARY_URL: "https://staff:secret@primary.invalid/staff" },
    { G06_BACKUP_URL: env.G06_BACKUP_URL + "?token=secret" },
    { G06_PRIMARY_URL: env.G06_BACKUP_URL },
    { G06_BACKUP_URL: "https://app.invalid./alert" },
    { G06_BACKUP_TOKEN: env.G06_PRIMARY_TOKEN }, { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    { G06_BACKUP_TOKEN: "bad\r\ntoken" },
  ]) assert.throws(() => configuration({ ...env, ...override }));
});

test("strict health contract, bounded responses and matching receipt", async () => {
  const config = configuration(env);
  const good = { headers: { "cache-control": "no-store" } };
  const client = response => transport(config, async () => response);
  assert.equal(await client(Response.json({ ok: true }, good)).probe(), true);
  assert.equal(await client(Response.json({ ok: true })).probe(), false);
  assert.equal(await client(Response.json({ ok: true, more: true }, good)).probe(), false);
  for (const bad of [
    new Response("bad"), Response.json({ ok: true }, { status: 302 }),
    Response.json("x".repeat(1025)), new Response("{", { headers: { "content-type": "application/json" } }),
  ]) await assert.rejects(client(bad).probe());
  for (const body of [null, { received: "wrong" }, { received: "id", extra: true }]) {
    assert.equal(await client(Response.json(body)).deliver({ id: "id", route: "primary" }), false);
  }
});

test("CLI initialization persists once, rejects a changed target and fails closed without state", t => {
  const path = storePath(t);
  const service = fileURLToPath(new URL("./service.mjs", import.meta.url));
  const cli = (command, override = {}) => spawnSync(process.execPath, [service, command], {
    windowsHide: true, encoding: "utf8", timeout: 5_000,
    env: { ...env, G06_DB: path, ...override },
  });
  assert.equal(cli("status").status, 1);
  const started = cli("init");
  assert.equal(started.status, 0, started.stderr);
  assert.equal(JSON.parse(started.stdout).state, "unknown");
  assert.equal(cli("init").status, 1);
  const operator = {
    G06_PRIMARY_URL: undefined, G06_BACKUP_URL: undefined,
    G06_PRIMARY_TOKEN: undefined, G06_BACKUP_TOKEN: undefined,
  };
  assert.equal(cli("status", operator).status, 0);
  const reopen = overrides => openStore(path, env.G06_HEALTH_URL, { routes: configuration({ ...env, ...overrides }) });
  for (const changed of [
    { G06_PRIMARY_URL: env.G06_PRIMARY_URL + "/other" },
    { G06_BACKUP_URL: "https://different.invalid/staff" },
    { G06_PRIMARY_URL: env.G06_BACKUP_URL, G06_BACKUP_URL: env.G06_PRIMARY_URL },
  ]) assert.throws(() => reopen(changed), /STAFF_ROUTES_MISMATCH/);
  reopen({}).close();
  reopen({ G06_PRIMARY_TOKEN: "c".repeat(24), G06_BACKUP_TOKEN: "d".repeat(24) }).close();
  const mismatch = cli("status", { G06_HEALTH_URL: "https://other.invalid/api/health" });
  assert.match(mismatch.stderr, /TARGET_MISMATCH/);
  assert.ok(!mismatch.stderr.includes(env.G06_PRIMARY_TOKEN));
});

test("lost receipt survives restart, one incident escalates at ten minutes despite receipt, recurrence gets a fresh ID", async t => {
  let db;
  t.after(() => db?.close());
  const path = storePath(t);
  db = openStore(path, env.G06_HEALTH_URL, { initialize: true, routes: configuration(env) });
  const requests = [];
  let healthy = false;
  const adapters = transport(configuration(env), async (url, options) => {
    requests.push({ url: url.href, ...options });
    if (options.method === "GET") {
      if (!healthy) throw new Error("synthetic outage");
      return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    }
    if (requests.length === 3) throw new Error("lost receipt");
    return Response.json({ received: options.headers["Idempotency-Key"] });
  });
  const sample = index => tick(db, adapters, index * minute);
  assert.equal((await sample(1)).state, "suspect");
  assert.equal((await sample(1)).action, null);
  const opened = await sample(2);
  const { id } = opened.incident;
  assert.equal(opened.deliveries[0].action, "DELIVERY_ERROR");
  db.close();
  db = openStore(path, env.G06_HEALTH_URL, { routes: configuration(env) });
  assert.equal((await sample(3)).incident.primary_received, 3 * minute);
  healthy = true;
  for (let i = 4; i < 12; i++) assert.deepEqual((await sample(i)).deliveries, []);
  const escalated = await sample(12);
  assert.equal(escalated.state, "awaiting_reconciliation");
  assert.equal(escalated.incident.backup_received, 12 * minute);
  assert.deepEqual((await sample(13)).deliveries, []);
  const pages = requests.filter(item => item.method === "POST");
  assert.equal(pages.length, 3);
  assert.equal(pages[0].body, pages[1].body);
  assert.deepEqual(pages.map(page => page.url), [env.G06_PRIMARY_URL, env.G06_PRIMARY_URL, env.G06_BACKUP_URL]);
  for (const req of requests) {
    assert.equal(req.redirect, "error");
    assert.ok(req.signal instanceof AbortSignal);
    if (req.method === "GET") {
      assert.equal(req.headers, undefined);
      continue;
    }
    const page = JSON.parse(req.body);
    assert.equal(page.severity, "P1");
    assert.equal(page.incidentId, id);
    assert.equal(req.headers["Idempotency-Key"], id + "-" + page.route);
    assert.equal(req.headers.Authorization, "Bearer " + env["G06_" + page.route.toUpperCase() + "_TOKEN"]);
  }
  const answer = (command, at) => respond(db, command, id, "op1", "OPS-7", at * minute);
  await assert.rejects(answer("reconcile", 13), /BLOCKED/);
  await answer("ack", 13);
  await answer("ack", 13);
  await assert.rejects(answer("reconcile", 14), /BLOCKED/);
  healthy = false;
  assert.equal((await sample(14)).state, "open");
  healthy = true;
  await sample(15);
  await assert.rejects(answer("reconcile", 15), /BLOCKED/);
  await sample(16);
  assert.equal((await answer("reconcile", 16)).after.incident, null);
  healthy = false;
  await sample(17);
  assert.notEqual((await sample(18)).incident.id, id);
  await assert.rejects(answer("ack", 18), /NOT_ACTIVE/);
  assert.deepEqual(db.prepare("SELECT action FROM events WHERE actor='op1'").all().map(row => row.action),
    ["ACK", "RECONCILED"]);
});

test("unreachable primary cannot starve backup retries, human acknowledgment stops further pages", async t => {
  const db = openStore(":memory:", env.G06_HEALTH_URL, { initialize: true, routes: configuration(env) });
  t.after(() => db.close());
  const adapters = {
    probe: async () => false,
    deliver: async page => {
      if (page.route === "primary") throw new Error("synthetic failure");
      return false;
    },
  };
  for (const at of [NaN, -1, Number.MAX_SAFE_INTEGER]) await assert.rejects(tick(db, adapters, at), /CLOCK/);
  await tick(db, adapters, 0);
  await tick(db, adapters, minute);
  for (const at of [11, 12]) {
    assert.deepEqual((await tick(db, adapters, at * minute)).deliveries, [
      { route: "backup", action: "UNCONFIRMED" }, { route: "primary", action: "DELIVERY_ERROR" },
    ]);
  }
  const { id } = status(db).incident;
  await respond(db, "ack", id, "backup", "OPS-8", 12 * minute);
  assert.deepEqual((await tick(db, adapters, 13 * minute)).deliveries, []);
  await assert.rejects(tick(db, adapters, 12 * minute), /CLOCK/);
});
test("overlapping writers cannot count a miss twice or issue another page", async t => {
  const db = openStore(":memory:", env.G06_HEALTH_URL, { initialize: true, routes: configuration(env) });
  t.after(() => db.close());
  let requests = 0;
  const adapters = { probe: async () => false, deliver: async () => { requests++; return true; } };
  const first = tick(db, adapters, 0);
  await assert.rejects(tick(db, adapters, 0), /transaction/);
  assert.equal((await first).state, "suspect");
  await tick(db, adapters, minute);
  await tick(db, adapters, minute);
  assert.equal(requests, 1);
});
