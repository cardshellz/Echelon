import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withEmptyEchelonHost } from "./postgres.mjs";

const root = resolve(import.meta.dirname, "../..");
const origin = "echelon.fixture.test";
const loopback = "127.0.0.1";
const bootTimeoutMs = 45_000;
const pollMs = 100;

// No target, port, credentials or connection string can be supplied by the caller.
if (process.argv.length !== 2 || !existsSync(join(root, "dist/index.cjs"))) {
  throw new Error("Build Echelon first and run the private host rehearsal without arguments");
}
for (const name of [".env", ".env.local", ".env.production", ".env.production.local"]) {
  if (existsSync(join(root, name))) throw new Error("Use a clean checkout without environment files");
}

async function request(port, path, headers = {}) {
  const req = get({
    host: loopback, port, path, agent: false, timeout: 5000,
    headers: { host: origin, "x-forwarded-proto": "https", ...headers },
  });
  req.on("timeout", () => req.destroy(new Error("Local web probe timed out")));
  const [res] = await once(req, "response");
  let body = "";
  for await (const chunk of res) body += chunk;
  return { status: res.statusCode, body };
}

function auditEvents(file) {
  const rows = readFileSync(file, "utf8").split("\n");
  // The child may be appending its last row. Require a complete audit at exit.
  if (rows.pop() !== "") throw new Error("Incomplete transport audit");
  return rows.map(line => JSON.parse(line));
}

async function listener(child, audit) {
  for (let elapsed = 0; elapsed < bootTimeoutMs; elapsed += pollMs) {
    if (child.exitCode !== null || child.signalCode) throw new Error("Sandbox web startup failed");
    const event = auditEvents(audit).find(event => event.decision === "listening");
    if (event && Number.isInteger(event.port) && event.port > 0 && event.port <= 65535) return event.port;
    await delay(pollMs);
  }
  throw new Error("Sandbox did not bind its private listener");
}

await withEmptyEchelonHost(async env => {
  const migration = spawnSync(process.execPath, ["--import", "tsx", "migrations/run-migrations.ts"], {
    cwd: root, env: { ...env, TSX_DISABLE_CACHE: "1" }, stdio: "ignore", windowsHide: true, timeout: 120_000,
  });
  assert.ifError(migration.error);
  assert.equal(migration.status, 0, "Disposable Echelon migration failed");
  const audit = join(env.TMPDIR, "web.jsonl");
  writeFileSync(audit, "", { flag: "wx" });
  const token = randomBytes(32).toString("hex");
  const child = spawn(process.execPath, ["--require", "./scripts/dropship-stage0/guard.cjs", "dist/index.cjs"], {
    cwd: root, windowsHide: true, stdio: "ignore",
    env: {
      ...env, STAGE0_WEB_BUNDLE: "1", STAGE0_AUDIT: audit, ECHELON_TEST_DATABASE_DISPOSABLE: "true",
      PORT: "0", NODE_ENV: "production", SESSION_SECRET: randomBytes(32).toString("hex"),
      DROPSHIP_MONITOR_TOKEN: token,
    },
  });
  const closed = once(child, "close").then(() => true, () => false);
  try {
    const port = await listener(child, audit);
    const health = await request(port, "/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), { ok: true });
    assert.equal((await request(port, "/api/health", { host: "club.fixture.test" })).status, 421);
    assert.equal((await request(port, "/api/dropship/admin/vendors")).status, 404);
    assert.equal((await request(port, "/ws", { connection: "Upgrade", upgrade: "websocket" })).status, 404);
    const portal = await request(port, "/dropship-portal");
    assert.equal(portal.status, 200);
    assert.ok(portal.body.includes('id="root"'));
    const monitor = "/api/internal/dropship/monitor";
    assert.equal((await request(port, monitor)).status, 401);
    const probe = await request(port, monitor, { authorization: "Bearer " + token });
    assert.equal(probe.status, 200);
    assert.equal(JSON.parse(probe.body).uncertainPayments, 0);
  } finally {
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    if (!(await closed)) throw new Error("Unable to launch isolated web bundle");
  }
  const events = auditEvents(audit);
  assert.equal(events.filter(event => event.decision === "installed").length, 1);
  assert.equal(events.filter(event => event.decision === "listening").length, 1);
  assert.ok(events.some(event => event.decision === "local" && event.transport === "postgres"));
  assert.deepEqual(events.filter(event => !["installed", "listening"].includes(event.decision)
    && !(event.decision === "local" && event.transport === "postgres")), []);
  console.log(JSON.stringify({ code: "STAGE0_WEB", host: loopback, listeners: 1, probes: 7, unexpected: 0 }));
});
