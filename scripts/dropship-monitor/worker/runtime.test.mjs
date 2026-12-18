import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validPage } from "../receiver/config.mjs";
import { settings } from "./config.mjs";

const { Miniflare, Log, LogLevel } = createRequire(import.meta.url)("miniflare");
const base = 1_800_000_000_000;
const minute = 60_000;
const operator = "https://staff.invalid/api/internal/dropship-monitor/operator";
const secret = label => createHash("sha256").update("offline fixture " + label).digest("hex");
const env = {
  G06_ENABLED: "true", G06_OPERATOR: "owner", G06_OPERATOR_TOKEN: secret("owner"),
  G06_HEALTH_URL: "https://portal.invalid/api/health",
  G06_HEARTBEAT_URL: "https://archon.invalid/api/internal/dropship-monitor/heartbeat",
  G06_HEARTBEAT_TOKEN: secret("heartbeat"),
};
const sources = ["portal-primary", "portal-backup", "watchdog-primary", "watchdog-backup"];
const key = source => "G06_" + source.replace("-", "_").toUpperCase();
for (const source of sources) {
  env[key(source) + "_URL"] = "https://" + source + ".invalid/api/internal/dropship-monitor/page";
  env[key(source) + "_TOKEN"] = secret(source);
}
const json = body => Response.json(body, { headers: { "Cache-Control": "no-store" } });

test("every role requires an explicit independent canonical endpoint and credential", () => {
  settings(env);
  for (const name of Object.keys(env)) assert.throws(() => settings({ ...env, [name]: undefined }));
  for (const patch of [
    { G06_ENABLED: "false" }, { G06_OPERATOR: "monitor" }, { G06_OPERATOR_TOKEN: env.G06_HEARTBEAT_TOKEN },
    { G06_OPERATOR_TOKEN: "abcd".repeat(16) }, { G06_HEALTH_URL: "http://portal.invalid/api/health" },
    { G06_PORTAL_PRIMARY_URL: env.G06_WATCHDOG_BACKUP_URL }, { G06_WATCHDOG_BACKUP_URL: "https://other.invalid/" },
    { G06_HEALTH_URL: "https://archon.invalid./api/health" }, { G06_WATCHDOG_BACKUP_TOKEN: "a".repeat(24) },
    { G06_PORTAL_BACKUP_TOKEN: env.G06_WATCHDOG_PRIMARY_TOKEN },
  ]) assert.throws(() => settings({ ...env, ...patch }));
});

// Only the local bundle replaces the clock and injects faults. Production has no fixture
// handlers and receives no request parameters for advancing time or sampling.
function modules(at) {
  const entry = {
    type: "ESModule", path: "worker/fixture.mjs",
    contents: `
      export { default } from "./index.mjs";
      import { Watchdog as Production } from "./index.mjs";
      export class Watchdog extends Production {
        constructor(ctx, env) {
          super(ctx, env);
          this.now = ${at};
          this.clock = () => this.now;
          if (["claim", "finish"].includes(env.INJECT_FAILURE)) {
            const method = env.INJECT_FAILURE;
            const apply = this.store[method].bind(this.store);
            this.store[method] = (...args) => {
              apply(...args);
              throw new Error("INJECTED_ROLLBACK");
            };
          }
        }
        cycle(slot) {
          this.now = Math.max(this.now, slot);
          return super.cycle(slot);
        }
      }`,
  };
  const files = ["worker/index.mjs", "worker/http.mjs", "worker/config.mjs", "worker/store.mjs",
    "policy.mjs", "transport.mjs", "heartbeat.mjs", "rehearsal.mjs"];
  return [entry, ...files.map(path => ({
    type: "ESModule", path, contents: readFileSync(new URL("../" + path, import.meta.url), "utf8"),
  }))];
}

async function harness(t, patch = {}) {
  const path = mkdtempSync(join(tmpdir(), "g06-worker-"));
  let mf, root;
  let output = "";
  const h = {
    now: base, pages: [], unexpected: [], gets: 0,
    portal: () => json({ ok: true }),
    archon: () => json({ version: 1, sequence: h.now / minute, completedAtMs: h.now }),
    receive: page => json({ received: page.id }),
    async start(changes = {}) {
      await mf?.dispose();
      const bindings = { ...env, ...changes };
      mf = new Miniflare({
        host: "127.0.0.1", port: 0, cf: false, compatibilityDate: "2026-07-01", bindings,
        modules: modules(h.now), unsafeTriggerHandlers: true, outboundService: intercept,
        durableObjectsPersist: path, durableObjects: { STATE: { className: "Watchdog", useSQLite: true } },
        log: new Log(LogLevel.ERROR),
        handleRuntimeStdio(stdout, stderr) {
          for (const stream of [stdout, stderr]) stream.on("data", chunk => { output += chunk; });
        },
      });
      root = await mf.ready;
      assert.equal(root.hostname, "127.0.0.1");
    },
    async sample(index, outcome = "ok") {
      const slot = base + index * minute;
      h.now = Math.max(slot, h.now);
      const url = new URL("/cdn-cgi/handler/scheduled?cron=*+*+*+*+*&format=json&time=" + slot, root);
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
      const report = await response.json();
      assert.equal(report.outcome, outcome, JSON.stringify(report));
    },
    async operator(body, status = 200, token = env.G06_OPERATOR_TOKEN, url = operator) {
      const response = await mf.dispatchFetch(url, {
        method: body ? "POST" : "GET", body: body && JSON.stringify(body),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      });
      const data = await response.json();
      assert.equal(response.status, status, JSON.stringify(data));
      for (const name of Object.keys(env).filter(name => name.endsWith("TOKEN"))) {
        assert.ok(!JSON.stringify(data).includes(env[name]));
      }
      return data;
    },
    respond(command, id, status = 200, mode = "portal") {
      return h.operator({ command, id, mode, evidence: "OPS-4" }, status);
    },
  };
  async function intercept(req) {
    const auth = req.headers.get("authorization");
    if (req.method === "GET" && req.url === env.G06_HEALTH_URL && auth === null) {
      h.gets++;
      return h.portal();
    }
    if (req.method === "GET" && req.url === env.G06_HEARTBEAT_URL && auth === "Bearer " + env.G06_HEARTBEAT_TOKEN) {
      h.gets++;
      return h.archon();
    }
    const source = sources.find(name => req.url === env[key(name) + "_URL"]);
    if (source && auth === "Bearer " + env[key(source) + "_TOKEN"] && req.method === "POST" &&
        req.headers.get("content-type") === "application/json") {
      const page = await req.json();
      const host = source.startsWith("portal") ? "portal.invalid" : "archon.invalid";
      if (validPage({ source, host }, req.headers.get("idempotency-key"), page)) {
        h.pages.push(page);
        return h.receive(page);
      }
    }
    h.unexpected.push(req.method);
    return new Response(null, { status: 403 });
  }
  t.after(async () => {
    await mf?.dispose();
    rmSync(path, { recursive: true });
    assert.deepEqual(h.unexpected, []);
    for (const name of Object.keys(env).filter(name => name.endsWith("TOKEN"))) {
      assert.ok(!output.includes(env[name]));
    }
  });
  await h.start(patch);
  return h;
}

test("durable retry, overlapping minutes, restart, escalation, human ACK, relapse and reconciliation", async t => {
  const h = await harness(t);
  await h.operator({ command: "init" });
  await h.operator({ command: "init" }, 409);
  const healthy = h.portal;
  h.portal = () => json({ ok: false });
  h.receive = () => json({ received: "wrong" });
  await Promise.all([h.sample(0), h.sample(0)]);
  assert.equal(h.gets, 2);
  assert.equal((await h.operator()).portal.state, "suspect");
  await h.sample(1);
  const first = (await h.operator()).portal.incident;
  assert.equal(first.primary_received, null);
  assert.equal(h.pages.length, 1);
  await h.start();
  h.receive = page => json({ received: page.id });
  await h.sample(0);
  await h.sample(2);
  assert.equal(h.gets, 6);
  assert.deepEqual(h.pages[1], h.pages[0]);
  assert.equal((await h.operator()).portal.incident.primary_received, h.now);
  await h.sample(10);
  assert.equal(h.pages.length, 2);
  await h.sample(11);
  assert.equal(h.pages[2].id, first.id + "-backup");
  await h.respond("ack", first.id);
  await h.respond("ack", first.id);
  await h.respond("reconcile", first.id, 409);
  h.portal = healthy;
  await h.sample(12);
  await h.sample(13);
  assert.equal((await h.operator()).portal.state, "awaiting_reconciliation");
  h.portal = () => new Response("unavailable", { status: 503 });
  await h.sample(14);
  await h.respond("reconcile", first.id, 409);
  await h.start();
  await h.sample(15);
  const next = (await h.operator()).portal.incident;
  assert.notEqual(next.id, first.id);
  assert.equal(next.acknowledged, null);
  assert.equal(h.pages[3].id, next.id + "-primary");
  await h.respond("ack", first.id, 409);
  await h.respond("reconcile", first.id, 409);
  await h.respond("ack", next.id);
  h.portal = healthy;
  await h.sample(16);
  await h.sample(17);
  await h.respond("reconcile", next.id);
  assert.equal((await h.operator()).portal.incident, null);
  assert.equal(h.pages.length, 4);
});

test("no implicit initialization, state rebinding, public inspection, or untrusted operator commands", async t => {
  const h = await harness(t, { G06_ENABLED: "false" });
  await h.sample(0);
  await h.operator(null, 404);
  await h.start();
  await h.operator(null, 503);
  await h.operator({ command: "init" }, 401, secret("wrong"));
  await h.operator(null, 404, env.G06_OPERATOR_TOKEN, "https://staff.invalid/inspect");
  await h.operator(null, 404, env.G06_OPERATOR_TOKEN, operator + "?secret=forbidden");
  await h.operator({ command: "init", extra: true }, 400);
  await h.operator({ command: "init" });
  for (const body of [
    { command: "ack", id: "test", mode: "portal", evidence: "bad data" },
    { command: "ack", id: "test", mode: "portal", evidence: "A", actor: "other" },
    { command: "ack", id: "test", mode: "portal", evidence: "A".repeat(1025) },
    { command: "tick" }, { command: "status" },
  ]) await h.operator(body, 400);
  await h.start({ G06_HEALTH_URL: "https://other.invalid/api/health" });
  await h.operator(null, 503);
  await h.sample(1, "exception");
  await h.start({ G06_PORTAL_BACKUP_URL: env.G06_PORTAL_PRIMARY_URL,
    G06_PORTAL_PRIMARY_URL: env.G06_PORTAL_BACKUP_URL });
  await h.operator(null, 503);
  await h.start({ G06_OPERATOR_TOKEN: secret("rotated") });
  await h.operator(null, 401);
  assert.equal((await h.operator(null, 200, secret("rotated"))).portal.state, "unknown");
  assert.equal(h.gets, 0);
});

test("persistent heartbeat replay, stale and future checks, independent route failure and ACK", async t => {
  const h = await harness(t);
  await h.operator({ command: "init" });
  await h.sample(0);
  const last = (await h.operator()).archon.heartbeat;
  h.archon = () => json({ version: 1, ...last });
  await h.sample(1);
  await h.start();
  h.receive = page => page.route === "primary" ? Response.redirect("https://other.invalid/") : json({ received: page.id });
  await h.sample(2);
  const state = await h.operator();
  const first = state.archon.incident.id;
  assert.equal(state.portal.state, "healthy");
  assert.equal(state.archon.action, "HEARTBEAT_REPLAY");
  assert.equal(state.archon.incident.primary_received, null);
  assert.equal(h.pages[0].id, first + "-primary");
  h.portal = () => Response.redirect("https://other.invalid/");
  h.archon = () => json({ version: 1, sequence: 1000000000, completedAtMs: h.now + 1 });
  await h.sample(3);
  assert.equal((await h.operator()).archon.action, "HEARTBEAT_FUTURE");
  h.portal = () => Response.json({ ok: true });
  h.archon = () => json({ version: 1, sequence: 1000000000, completedAtMs: h.now - 120001 });
  await h.sample(4);
  const pair = await h.operator();
  assert.equal(pair.archon.action, "HEARTBEAT_STALE");
  assert.deepEqual(pair.archon.heartbeat, last);
  assert.equal(pair.portal.action, "PROBE_ERROR");
  const portal = pair.portal.incident.id;
  h.portal = () => json("x".repeat(1025));
  h.archon = () => new Response(null, { status: 401 });
  await h.sample(14);
  assert.deepEqual(h.pages.slice(-4).map(page => page.id).sort(),
    [first + "-backup", first + "-primary", portal + "-backup", portal + "-primary"].sort());
  const both = await h.operator();
  for (const mode of ["archon", "portal"]) {
    assert.equal(both[mode].action, "PROBE_ERROR");
    assert.equal(both[mode].incident.backup_received, h.now);
    assert.equal(both[mode].incident.primary_received, null);
  }
  const count = h.pages.length;
  await h.respond("ack", first, 409, "portal");
  await h.respond("ack", first, 200, "archon");
  await h.respond("ack", portal);
  await h.sample(15);
  assert.equal(h.pages.length, count);
});

test("five-second deadline leaves the other probe healthy", async t => {
  const h = await harness(t);
  await h.operator({ command: "init" });
  h.archon = async () => {
    await new Promise(resolve => setTimeout(resolve, 5500));
    return json({});
  };
  await h.sample(0);
  const status = await h.operator();
  assert.equal(status.archon.action, "TIMEOUT");
  assert.equal(status.portal.action, "HEALTHY");
});

test("one virtual day of minute callbacks advances both probes exactly once per slot", async t => {
  const h = await harness(t);
  await h.operator({ command: "init" });
  const samples = 24 * 60;
  for (let i = 0; i < samples; i++) await h.sample(i);
  const state = await h.operator();
  assert.equal(state.portal.slot, base + (samples - 1) * minute);
  assert.equal(state.archon.heartbeat.completedAtMs, state.portal.slot);
  assert.equal(h.gets, samples * 2);
  assert.deepEqual(h.pages, []);
});

test("failure during claim rolls back the pair, failure after POST preserves the pending key", async t => {
  const h = await harness(t);
  await h.operator({ command: "init" });
  h.portal = () => json({ ok: false });
  await h.sample(0);
  const prior = await h.operator();
  await h.start({ INJECT_FAILURE: "claim" });
  await h.sample(1, "exception");
  assert.deepEqual(h.pages, []);
  await h.start({ INJECT_FAILURE: "finish" });
  assert.deepEqual(await h.operator(), prior);
  await h.sample(1, "exception");
  assert.equal(h.pages.length, 1);
  await h.start();
  const { portal } = await h.operator();
  assert.equal(portal.incident.primary_attempts, 1);
  assert.equal(portal.incident.primary_received, null);
  await h.sample(1);
  assert.equal(h.pages.length, 1);
  await h.sample(2);
  assert.deepEqual(h.pages[1], h.pages[0]);
  assert.equal((await h.operator()).portal.incident.primary_received, h.now);
});

test("late callbacks cannot backfill observations or reconcile on stale health", async t => {
  const h = await harness(t);
  await h.operator({ command: "init" });
  const good = h.portal;
  h.portal = () => json({ ok: false });
  await h.sample(0);
  await h.sample(1);
  const { id } = (await h.operator()).portal.incident;
  await h.respond("ack", id);
  h.portal = good;
  await h.sample(2);
  await h.sample(3);
  h.now += 2 * minute;
  await h.start();
  await h.respond("reconcile", id, 409);
  await h.sample(4, "exception");
  assert.equal(h.gets, 8);
  assert.equal((await h.operator()).portal.slot, base + 3 * minute);
  await h.sample(5);
  assert.equal((await h.operator()).portal.health_streak, 1);
  await h.respond("reconcile", id, 409);
  await h.sample(6);
  await h.respond("reconcile", id);
});

test("a late good heartbeat cannot bridge a skipped slot even under two minutes apart", async t => {
  const h = await harness(t);
  await h.operator({ command: "init" });
  const good = h.archon;
  h.archon = () => new Response(null, { status: 503 });
  await h.sample(0);
  await h.sample(1);
  const { id } = (await h.operator()).archon.incident;
  await h.respond("ack", id, 200, "archon");
  h.now = base + 3 * minute - 1;
  await h.start();
  h.archon = () => json({ version: 1, sequence: 1, completedAtMs: h.now });
  await h.sample(2);
  assert.equal((await h.operator()).archon.health_streak, 1);
  h.archon = good;
  await h.sample(4);
  assert.equal((await h.operator()).archon.incident.rearmed, 0);
  await h.respond("reconcile", id, 409, "archon");
  await h.sample(5);
  await h.respond("reconcile", id, 200, "archon");
});

async function simultaneousLoss(t, receive) {
  const h = await harness(t);
  await h.operator({ command: "init" });
  const good = { portal: h.portal, archon: h.archon };
  if (receive) h.receive = receive;
  h.portal = h.archon = () => new Response(null, { status: 503 });
  await h.sample(0);
  await h.sample(1);
  const { portal, archon } = await h.operator();
  assert.equal(portal.state, "open");
  assert.equal(archon.state, "open");
  assert.notEqual(portal.incident.id, archon.incident.id);
  assert.equal(portal.incident.opened, archon.incident.opened);
  return { h, good, portal: portal.incident.id, archon: archon.incident.id };
}

test("simultaneous loss delivers once per route across restart with both signals visible", async t => {
  const { h, portal, archon } = await simultaneousLoss(t);
  assert.deepEqual(h.pages.map(page => page.id), [portal + "-primary"]);
  await h.start();
  await h.sample(1);
  await h.sample(10);
  assert.equal(h.pages.length, 1);
  await h.sample(11);
  await h.sample(12);
  assert.deepEqual(h.pages.map(page => page.id), [portal + "-primary", portal + "-backup"]);
  const status = await h.operator();
  assert.deepEqual(status.sharedDelivery, { lead: "portal", primary: portal, backup: portal });
  assert.equal(status.archon.incident.id, archon);
  assert.equal(status.archon.incident.primary_received, null);
  assert.equal(status.archon.incident.backup_attempts, 0);
  await h.respond("ack", portal);
  await h.respond("ack", archon, 200, "archon");
  await h.sample(13);
  assert.equal(h.pages.length, 2);
});

test("ACK of one generation cannot mask its unacknowledged peer or a later relapse", async t => {
  const { h, good, portal, archon } = await simultaneousLoss(t);
  await h.respond("ack", portal);
  await h.start();
  await h.sample(2);
  assert.equal((await h.operator()).sharedDelivery, null);
  assert.equal(h.pages[1].id, archon + "-primary");
  await h.sample(11);
  assert.equal(h.pages[2].id, archon + "-backup");
  h.portal = good.portal;
  await h.sample(12);
  await h.sample(13);
  await h.respond("reconcile", portal);
  assert.equal((await h.operator()).archon.incident.id, archon);
  h.portal = () => json({ ok: false });
  await h.sample(14);
  await h.sample(15);
  const next = (await h.operator()).portal.incident;
  assert.notEqual(next.id, portal);
  assert.equal(h.pages[3].id, next.id + "-primary");
  await h.respond("ack", portal, 409);
});

test("portal recovery releases a continuing heartbeat outage with its original deadline", async t => {
  const { h, good, archon } = await simultaneousLoss(t);
  h.portal = good.portal;
  await h.sample(2);
  assert.equal(h.pages[1].id, archon + "-primary");
  await h.sample(3);
  assert.equal((await h.operator()).portal.state, "awaiting_reconciliation");
  await h.start();
  await h.sample(11);
  assert.deepEqual(h.pages.slice(1).map(page => page.id), [archon + "-primary", archon + "-backup"]);
});

test("failed lead uses the same-stage peer immediately and releases it on peer recovery", async t => {
  const { h, good, portal, archon } = await simultaneousLoss(t, page =>
    page.cause === "PROCESS_LIVENESS_FAILED" ? json({ received: "wrong" }) : json({ received: page.id }));
  await h.start();
  await h.sample(3);
  await h.sample(11);
  assert.deepEqual(h.pages.map(page => page.id), [
    portal + "-primary", archon + "-primary", portal + "-backup", archon + "-backup",
  ]);
  const pair = await h.operator();
  assert.deepEqual(pair.sharedDelivery, { lead: "portal", primary: archon, backup: archon });
  assert.equal(pair.portal.incident.primary_received, null);
  h.receive = page => json({ received: page.id });
  h.archon = good.archon;
  await h.sample(12);
  assert.deepEqual(h.pages.slice(-2).map(page => page.id).sort(), [portal + "-backup", portal + "-primary"]);
});

test("both receipts missing retains both keys, a shared backup cannot suppress primary retries", async t => {
  const { h, portal, archon } = await simultaneousLoss(t, () => new Response(null, { status: 503 }));
  await h.start();
  await h.sample(2);
  assert.deepEqual(h.pages.slice(2), h.pages.slice(0, 2));
  h.receive = page => page.route === "backup" ? json({ received: page.id }) : json({ received: null });
  await h.sample(11);
  const status = await h.operator();
  assert.deepEqual(status.sharedDelivery, { lead: "portal", primary: null, backup: portal });
  const count = h.pages.length;
  await h.sample(12);
  assert.deepEqual(h.pages.slice(count).map(page => page.id), [portal + "-primary", archon + "-primary"]);
});

test("paired recovery, ACK and renewed loss use a fresh shared delivery and reject both stale IDs", async t => {
  const { h, good, portal, archon } = await simultaneousLoss(t);
  await h.respond("ack", portal);
  await h.respond("ack", archon, 200, "archon");
  Object.assign(h, good);
  await h.sample(2);
  await h.sample(3);
  const recovered = await h.operator();
  assert.equal(recovered.portal.state, "awaiting_reconciliation");
  assert.equal(recovered.archon.state, "awaiting_reconciliation");
  await h.start();
  h.portal = h.archon = () => new Response(null, { status: 503 });
  await h.sample(4);
  await h.sample(5);
  const next = await h.operator();
  assert.notEqual(next.portal.incident.id, portal);
  assert.notEqual(next.archon.incident.id, archon);
  assert.equal(next.sharedDelivery.primary, next.portal.incident.id);
  assert.equal(h.pages.length, 2);
  await h.respond("ack", portal, 409);
  await h.respond("reconcile", archon, 409, "archon");
  await h.sample(11);
  assert.equal(h.pages.length, 2);
  await h.sample(15);
  assert.equal(h.pages[2].id, next.portal.incident.id + "-backup");
});
