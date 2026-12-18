import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateHeartbeat } from "./heartbeat.mjs";
import { openStore, respond, status, tick } from "./monitor.mjs";
import { configuration, transport } from "./transport.mjs";

const minute = 60_000;
const env = {
  G06_MODE: "archon",
  G06_HEARTBEAT_URL: "https://archon.invalid/api/internal/dropship-monitor/heartbeat",
  G06_HEARTBEAT_TOKEN: createHash("sha256").update("synthetic watchdog fixture").digest("hex"),
  G06_PRIMARY_URL: "https://first.invalid/page",
  G06_PRIMARY_TOKEN: "p".repeat(24),
  G06_BACKUP_URL: "https://alternate.invalid/page",
  G06_BACKUP_TOKEN: "b".repeat(24),
};
const routes = configuration(env);
const beat = (sequence, completedAtMs) => ({ version: 1, sequence, completedAtMs });
const reply = data => Response.json(data, { headers: { "cache-control": "no-store" } });

test("the watchdog requires a dedicated, authenticated, canonical target and an explicit mode", () => {
  assert.equal(routes.health.href, env.G06_HEARTBEAT_URL);
  for (const override of [
    { G06_MODE: undefined }, { G06_MODE: "typo" }, { G06_MODE: "portal" },
    { G06_HEALTH_URL: "https://app.invalid/api/health" },
    { G06_HEARTBEAT_URL: "https://archon.invalid/api/health" },
    { G06_HEARTBEAT_URL: env.G06_HEARTBEAT_URL.replace("https:", "http:") },
    { G06_HEARTBEAT_URL: env.G06_HEARTBEAT_URL + "?query" },
    { G06_HEARTBEAT_URL: env.G06_HEARTBEAT_URL.replace("archon", "first") },
    { G06_HEARTBEAT_TOKEN: undefined }, { G06_HEARTBEAT_TOKEN: "c".repeat(63) },
    { G06_HEARTBEAT_TOKEN: "abcd".repeat(16) },
    { G06_HEARTBEAT_TOKEN: "G".repeat(64) }, { G06_PRIMARY_TOKEN: env.G06_HEARTBEAT_TOKEN },
    { G06_BACKUP_TOKEN: env.G06_HEARTBEAT_TOKEN },
  ]) assert.throws(() => configuration({ ...env, ...override }));
});

test("only recent, exact version 1 completions advancing both fields count", () => {
  const now = 4 * minute;
  for (const value of [null, false, [], {}, { ...beat(1, now), version: 2 }, { ...beat(1, now), extra: 1 }]) {
    assert.equal(evaluateHeartbeat(value, now, null), "HEARTBEAT_INVALID");
  }
  for (const invalid of [undefined, null, 0, -1, 1.5, "1", Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(evaluateHeartbeat(beat(invalid, now), now, null), "HEARTBEAT_INVALID");
    assert.equal(evaluateHeartbeat(beat(1, invalid), now, null), "HEARTBEAT_INVALID");
  }
  assert.equal(evaluateHeartbeat(beat(1, now + 1), now, null), "HEARTBEAT_FUTURE");
  assert.equal(evaluateHeartbeat(beat(1, 2 * minute - 1), now, null), "HEARTBEAT_STALE");
  assert.equal(evaluateHeartbeat(beat(1, 2 * minute), now, null), "HEALTHY");
  const last = beat(3, now - 1);
  for (const value of [beat(3, now), beat(2, now), beat(4, now - 1), beat(4, now - 2)]) {
    assert.equal(evaluateHeartbeat(value, now, last), "HEARTBEAT_REPLAY");
  }
  assert.equal(evaluateHeartbeat(beat(Number.MAX_SAFE_INTEGER, now), now, last), "HEALTHY");
});

test("one repeated sample from timing jitter resets on progress without paging", async t => {
  const db = openStore(":memory:", routes.health.href, { initialize: true, routes });
  t.after(() => db.close());
  let pages = 0;
  const samples = [beat(1, minute + 1), beat(1, minute + 1), beat(3, 3 * minute),
    beat(3, 3 * minute), beat(5, 5 * minute)];
  for (const [index, sample] of samples.entries()) {
    const start = (index + 1) * minute;
    const result = await tick(db, {
      probe: async () => sample,
      deliver: async () => { pages++; return true; },
    }, start, () => start + 2);
    assert.equal(result.action, index % 2 ? "HEARTBEAT_REPLAY" : "HEALTHY");
    assert.equal(result.incident, null);
  }
  assert.equal(pages, 0);
});

test("replay persists across restarts, late ACK cannot suppress watchdog relapse, secrets stay scoped", async t => {
  const root = mkdtempSync(join(tmpdir(), "g06-heartbeat-"));
  const path = join(root, "watchdog.sqlite");
  const service = fileURLToPath(new URL("./service.mjs", import.meta.url));
  const cli = (command, options) => spawnSync(process.execPath, [service, command], {
    env: { ...options, G06_DB: path }, windowsHide: true, timeout: 5_000, encoding: "utf8",
  });
  const reopen = () => openStore(path, routes.health.href, { routes });
  let db;
  t.after(() => { db?.close(); rmSync(root, { recursive: true }); });
  const initialized = cli("init", env);
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.equal(JSON.parse(initialized.stdout).heartbeat, null);
  const portal = cli("status", { G06_HEALTH_URL: "https://portal.invalid/api/health" });
  assert.match(portal.stderr, /TARGET_MISMATCH/);
  db = reopen();
  const requests = [];
  const sample = (at, response) => tick(db, transport(routes, async (url, options) => {
    requests.push({ url: url.href, ...options });
    if (options.method === "POST") return Response.json({ received: options.headers["Idempotency-Key"] });
    if (!response) throw new Error("unavailable");
    return response;
  }), at * minute);
  const answer = (id, at, action = "ack") => respond(db, action, id, "owner", "OPS-9", at * minute);
  const initial = beat(1, minute);
  assert.equal((await sample(1, reply(initial))).action, "HEALTHY");
  assert.equal((await sample(2, reply(initial))).state, "suspect");
  db.close();
  db = reopen();
  const opened = await sample(3, reply(initial));
  assert.equal(opened.action, "HEARTBEAT_REPLAY");
  assert.equal(opened.incident.primary_received, 3 * minute);
  const first = opened.incident.id;
  await answer(first, 3);
  await sample(4, reply(beat(4, 4 * minute)));
  assert.equal((await sample(5, reply(beat(5, 5 * minute)))).state, "awaiting_reconciliation");
  assert.equal((await sample(6, Response.json(beat(6, 6 * minute)))).action, "HEARTBEAT_INVALID");
  const renewed = await sample(7, Response.json(beat(7, 7 * minute), { status: 401 }));
  assert.equal(renewed.action, "PROBE_ERROR");
  assert.notEqual(renewed.incident.id, first);
  await assert.rejects(answer(first, 7), /NOT_ACTIVE/);
  assert.equal((await sample(8, reply(beat(8, 8 * minute + 1)))).action, "HEARTBEAT_FUTURE");
  assert.equal((await sample(9, reply(beat(9, 6 * minute)))).action, "HEARTBEAT_STALE");
  assert.equal((await sample(10)).action, "PROBE_ERROR");
  assert.deepEqual(status(db).heartbeat, { sequence: 5, completedAtMs: 5 * minute });
  assert.equal((await sample(17)).incident.backup_received, 17 * minute);
  await answer(renewed.incident.id, 17);
  await sample(18, reply(beat(18, 18 * minute)));
  await assert.rejects(answer(renewed.incident.id, 18, "reconcile"), /BLOCKED/);
  await sample(19, reply(beat(19, 19 * minute)));
  await answer(renewed.incident.id, 19, "reconcile");
  const result = cli("status", { G06_MODE: "archon", G06_HEARTBEAT_URL: env.G06_HEARTBEAT_URL });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).incident, null);
  const pages = requests.filter(req => req.method === "POST");
  assert.deepEqual(pages.map(req => req.url), [env.G06_PRIMARY_URL, env.G06_PRIMARY_URL, env.G06_BACKUP_URL]);
  for (const req of requests) {
    assert.equal(req.redirect, "error");
    assert.equal(req.cache, "no-store");
    if (req.method === "GET") {
      assert.equal(req.url, env.G06_HEARTBEAT_URL);
      assert.equal(req.headers.Authorization, "Bearer " + env.G06_HEARTBEAT_TOKEN);
    } else {
      const page = JSON.parse(req.body);
      assert.match(page.id, /^g06w-/);
      assert.equal(page.cause, "ARCHON_HEARTBEAT_FAILED");
      assert.equal(req.headers.Authorization, "Bearer " + env["G06_" + page.route.toUpperCase() + "_TOKEN"]);
    }
  }
  const evidence = db.prepare("SELECT * FROM events").all();
  for (const secret of [env.G06_HEARTBEAT_TOKEN, env.G06_PRIMARY_TOKEN, env.G06_BACKUP_TOKEN]) {
    assert.ok(!JSON.stringify([result.stdout, result.stderr, evidence, pages.map(page => page.body)]).includes(secret));
  }
});
