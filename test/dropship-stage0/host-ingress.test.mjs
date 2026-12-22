import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { KeyObject, randomBytes, webcrypto } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import test from "node:test";
import { SubjectAlternativeNameExtension, X509CertificateGenerator } from "@peculiar/x509";
import express from "express";
import { register } from "tsx/esm/api";
import { withEmptyEchelonHost } from "../../scripts/dropship-stage0/postgres.mjs";

const loopback = "127.0.0.1";
const name = "echelon.fixture.test";
const path = "/api/internal/dropship/monitor";
const env = { DROPSHIP_REQUIRE_SANDBOX: "true", DROPSHIP_SANDBOX_ORIGIN: "https://" + name };

for (const entry of ["server/index.ts", "migrations/run-migrations.ts"]) {
  test(entry + " refuses unsafe sandbox boot before using database settings", () => {
    // No caller settings, real connection string or credentials. Even a
    // broken preflight must not access an actual database.
    const child = spawnSync(process.execPath, ["--import", "tsx", entry], {
      env: {
        ...env, TSX_DISABLE_CACHE: "1", DATABASE_URL: "invalid-sentinel",
        ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
      },
      encoding: "utf8", timeout: 90_000, windowsHide: true,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.match(child.stderr, /code: ['"]DROPSHIP_SANDBOX_HOST_INVALID['"]/);
    assert.doesNotMatch(child.stderr, /invalid-sentinel/);
  });
}

// Per-run identity, held in memory and trusted only by the fixture client.
// The .test name is for TLS verification. No DNS resolution is performed.
async function ephemeralIdentity() {
  const keys = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"],
  );
  const certificate = await X509CertificateGenerator.createSelfSigned({
    name: "CN=" + name, keys, signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
    extensions: [new SubjectAlternativeNameExtension([{ type: "dns", value: name }])],
  }, webcrypto);
  const key = KeyObject.from(keys.privateKey).export({ type: "pkcs8", format: "pem" });
  return { key, cert: certificate.toString("pem") };
}

async function listen(t, server) {
  server.listen(0, loopback);
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.equal(address.address, loopback);
  return address.port;
}

async function probe(transport, port, options, headers) {
  const req = transport.request({
    host: loopback, port, path, agent: false, timeout: 3000, ...options,
    headers: { host: name, ...headers },
  });
  req.on("timeout", () => req.destroy(new Error("Local monitor timeout")));
  const response = once(req, "response");
  req.end();
  const [res] = await response;
  let body = "";
  for await (const chunk of res) body += chunk;
  return { status: res.statusCode, cache: res.headers["cache-control"], body };
}

function migrate(environment, firstBoot) {
  const result = spawnSync(process.execPath, ["--import", "tsx", "migrations/run-migrations.ts"], {
    env: { ...environment, TSX_DISABLE_CACHE: "1" }, encoding: "utf8", windowsHide: true, timeout: 120_000,
  });
  // Never dump driver output or the generated URL into the job log.
  assert.ifError(result.error);
  assert.equal(result.status, 0, "Disposable Echelon migrations failed");
  const baseline = result.stdout.split(/\r?\n/).filter(line => line.includes('"action":"migration_baseline"'));
  const applied = /Applied (\d+) new migration\(s\)/.exec(result.stdout);
  assert.equal(baseline.length, firstBoot ? 1 : 0);
  assert.ok(applied);
  if (firstBoot) {
    const record = JSON.parse(baseline[0]);
    assert.equal(record.outcome, "applied");
    assert.ok(Number.isSafeInteger(record.recorded) && record.recorded > 0);
    return record.recorded + Number(applied[1]);
  }
  assert.equal(applied[1], "0");
}

test("isolated Echelon boot, migration replay and HTTPS", async t => {
  if (process.env.NODE_PG_FORCE_NATIVE) throw new Error("Stage 0 requires the JavaScript PostgreSQL driver");
  const unregister = register();
  t.after(unregister);
  const { Pool } = await import("pg");
  const { PgDropshipMonitorReader } = await import(
    "../../server/modules/dropship/infrastructure/dropship-monitor.repository.ts");
  const { observeDropship } = await import("../../server/modules/dropship/application/dropship-monitor.ts");
  await withEmptyEchelonHost(async environment => {
    const recorded = migrate(environment, true);
    migrate(environment, false);
    const pool = new Pool({
      connectionString: environment.DATABASE_URL, ssl: false, max: 1,
      connectionTimeoutMillis: 3000, statement_timeout: 3000,
    });
    try {
      const result = await pool.query(`
        SELECT current_database() AS db, current_user AS login, rolsuper, rolcreatedb, rolcreaterole,
          (SELECT count(*)::int FROM public._migrations) AS migrations,
          (SELECT count(*)::int FROM dropship.dropship_store_connections) AS stores,
          (SELECT count(*)::int FROM dropship.dropship_order_intake) AS orders,
          (SELECT count(*)::int FROM dropship.dropship_wallet_ledger) AS ledger
        FROM pg_roles WHERE rolname = current_user`);
      assert.deepEqual(result.rows, [{
        db: "echelon", login: "echelon", rolsuper: false, rolcreatedb: false, rolcreaterole: false,
        migrations: recorded, stores: 0, orders: 0, ledger: 0,
      }]);
      const reader = new PgDropshipMonitorReader(pool, 30);
      await t.test("sandbox HTTPS ingress isolates the Echelon monitor route", async ctx => {
        await checkIngress(ctx, () => observeDropship(reader, () => new Date(observedAtMs)));
      });
      t.diagnostic(JSON.stringify({ code: "STAGE0_HOST", recorded, replayApplied: 0, stores: 0, orders: 0, ledger: 0 }));
    } finally {
      await pool.end();
    }
  });
});

const observedAtMs = Date.parse("2026-12-01T12:00:00Z");
async function checkIngress(t, observe) {
  const { installDropshipSandboxIngress } = await import(
    "../../server/modules/dropship/interfaces/http/dropship-sandbox-ingress.ts");
  const { registerDropshipMonitorRoute } = await import(
    "../../server/modules/dropship/interfaces/http/dropship-monitor.routes.ts");
  const app = express();
  const token = randomBytes(32).toString("hex");
  const authorization = "Bearer " + token;
  const snapshot = {
    version: 1, observedAtMs, oldestDueOrderAgeMs: null,
    oldestPollAgeMs: null, unpolledStores: 0, uncertainPayments: 0,
  };
  let observations = 0;
  assert.equal(installDropshipSandboxIngress(app, env), true);
  registerDropshipMonitorRoute(app, { token, observe: async () => { observations++; return observe(); } });
  let vendorRequests = 0;
  app.use((_req, res) => { vendorRequests++; res.status(204).end(); });
  const identity = await ephemeralIdentity();
  const secure = await listen(t, https.createServer(identity, app));
  const local = await listen(t, http.createServer(app));
  const tls = { ca: identity.cert, servername: name, rejectUnauthorized: true };
  const refused = { status: 421, cache: "no-store", body: "" };
  for (const headers of [
    { host: "club.fixture.test" }, { host: "archon.fixture.test" }, { host: "cardshellz.io" },
    { host: name + ":8443" }, { "x-forwarded-host": "elsewhere.test" }, { "x-forwarded-port": "80" },
    { forwarded: "host=elsewhere.test" }, { "x-forwarded-proto": "https" },
  ]) {
    assert.deepEqual(await probe(https, secure, tls, { authorization, ...headers }), refused);
  }
  await assert.rejects(probe(https, secure, { ...tls, servername: "club.fixture.test" }, {}),
    { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  for (const headers of [{}, { "x-forwarded-proto": "http" }, { "x-forwarded-proto": "https,http" }]) {
    assert.deepEqual(await probe(http, local, {}, { authorization, ...headers }), refused);
  }
  assert.equal((await probe(https, secure, tls, {})).status, 401);
  assert.equal((await probe(https, secure, { ...tls, method: "POST" }, { authorization })).status, 405);
  for (const blocked of [
    "/ws", "/api/dropship/admin", "/api/dropship/Admin/vendors", "/api/dropship/%61dmin/vendors",
    "/api/dropship//admin", "/api/dropship/../staff", "/api/staff", "/api/shipstation/webhooks/ship-notify",
  ]) {
    assert.equal((await probe(https, secure, { ...tls, path: blocked }, {})).status, 404);
  }
  const upgrade = { connection: "Upgrade", upgrade: "websocket" };
  assert.equal((await probe(https, secure, { ...tls, path: "/dropship-portal" }, upgrade)).status, 404);
  assert.equal(vendorRequests, 0);
  for (const allowed of [
    "/dropship-portal", "/api/dropship/store-connections/oauth/callback?state=fixture",
    "/api/dropship/webhooks/shopify/orders/paid", "/api/webhooks/dropship/stripe",
  ]) {
    assert.equal((await probe(https, secure, { ...tls, path: allowed }, {})).status, 204);
  }
  assert.equal(vendorRequests, 4);
  assert.equal(observations, 0);
  const success = { status: 200, cache: "no-store", body: JSON.stringify(snapshot) };
  assert.deepEqual(await probe(https, secure, tls, { authorization }), success);
  assert.deepEqual(await probe(http, local, {}, { authorization, "x-forwarded-proto": "https" }), success);
  assert.equal(observations, 2);
}
