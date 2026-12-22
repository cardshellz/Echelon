import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { withEmptyEchelonHost } from "../../scripts/dropship-stage0/postgres.mjs";
import { checkShopifyOrders } from "./g02-shopify-orders.mjs";
import { checkStripeWebhook } from "./g02-stripe-webhook.mjs";
import { withVerificationMailbox } from "./isolation/smtp-sink.mjs";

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

async function request(port, path, headers = {}, payload) {
  const req = httpRequest({
    host: loopback, port, path, method: payload ? "POST" : "GET", agent: false, timeout: 5000,
    headers: { host: origin, "x-forwarded-proto": "https", ...headers },
  });
  req.on("timeout", () => req.destroy(new Error("Local web probe timed out")));
  const response = once(req, "response");
  req.end(payload);
  const [res] = await response;
  let body = "";
  for await (const chunk of res) body += chunk;
  const cookie = res.headers["set-cookie"]?.[0]?.split(";")[0];
  return { status: res.statusCode, body, location: res.headers.location, cookie };
}

// A signed uninstall for the right domain but a stale stored Shop ID must
// leave the actual connection, credential and audit tables untouched.
async function checkDeliveries({ port, database, secret, tokenKey, stripeSecret, nextVerificationCode }) {
  if (process.env.NODE_PG_FORCE_NATIVE) throw new Error("Stage 0 requires the JavaScript PostgreSQL driver");
  const { Client } = await import("pg");
  const client = new Client({ connectionString: database, ssl: false, connectionTimeoutMillis: 3000, statement_timeout: 3000 });
  const domain = "vendor-a.myshopify.com";
  try {
    await client.connect();
    await client.query(`
      WITH member AS (
        INSERT INTO membership.members (shopify_customer_id, email, email_is_synthetic)
        VALUES ('g02', 'g02@example.test', true) RETURNING id
      ), vendor AS (
        INSERT INTO dropship.dropship_vendors (member_id) SELECT id FROM member RETURNING id
      ), store AS (
        INSERT INTO dropship.dropship_store_connections
          (vendor_id, platform, shop_domain, status, provider_environment, external_account_id,
           external_account_identity_scheme, external_account_verified_at, config, access_token_ref)
        SELECT id, 'shopify', $1, 'connected', 'production', '999', 'provider_user_id', $2,
          '{"tokenMetadata":{"partnerDevelopment":true}}', 'synthetic-g02-nonsecret-reference'
        FROM vendor RETURNING id, access_token_ref
      )
      INSERT INTO dropship.dropship_store_connection_tokens
        (store_connection_id, token_kind, token_ref, key_id, ciphertext, iv, auth_tag)
      SELECT id, 'access', access_token_ref, 'fixture', 'fixture', 'fixture', 'fixture' FROM store
    `, [domain, new Date("2026-01-01T00:00:00Z")]);
    const payload = JSON.stringify({ id: 10, myshopify_domain: domain });
    const reply = await request(port, "/api/dropship/webhooks/shopify/app/uninstalled", {
      "content-type": "application/json", "x-shopify-shop-domain": domain,
      "x-shopify-hmac-sha256": createHmac("sha256", secret).update(payload).digest("base64"),
    }, payload);
    assert.equal(reply.status, 403);
    assert.equal(JSON.parse(reply.body).error.code, "DROPSHIP_SANDBOX_GRANT_INVALID");
    const result = await client.query(`
      SELECT c.status, count(t.id)::int AS tokens, count(a.id)::int AS audits
      FROM dropship.dropship_store_connections c
      LEFT JOIN dropship.dropship_store_connection_tokens t ON t.store_connection_id = c.id
      LEFT JOIN dropship.dropship_audit_events a ON a.store_connection_id = c.id
      WHERE c.shop_domain = $1 GROUP BY c.id`, [domain]);
    assert.deepEqual(result.rows, [{ status: "connected", tokens: 1, audits: 0 }]);
    const shopify = await checkShopifyOrders({
      client, port, request, webhookSecret: secret, tokenKey, nextVerificationCode, apiSecret: secret,
    });
    const stripe = await checkStripeWebhook({ client, port, request, secret: stripeSecret });
    return { shopify, stripe };
  } finally {
    await client.end();
  }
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

test("compiled app verifies vendor login, Shopify consent, order ownership and Stripe redelivery",
  async () => withEmptyEchelonHost(env => withVerificationMailbox(mailbox => rehearse(env, mailbox))));

async function rehearse(env, mailbox) {
  const migration = spawnSync(process.execPath, ["--import", "tsx", "migrations/run-migrations.ts"], {
    cwd: root, env: { ...env, TSX_DISABLE_CACHE: "1" }, stdio: "ignore", windowsHide: true, timeout: 120_000,
  });
  assert.ifError(migration.error);
  assert.equal(migration.status, 0, "Disposable Echelon migration failed");
  const audit = join(env.TMPDIR, "web.jsonl");
  writeFileSync(audit, "", { flag: "wx" });
  const token = randomBytes(32).toString("hex");
  const webhookSecret = randomBytes(32).toString("hex");
  const sessionSecret = randomBytes(32).toString("hex");
  const tokenKey = randomBytes(32).toString("hex");
  const stripeSecret = "whsec_" + randomBytes(32).toString("hex");
  const child = spawn(process.execPath, ["--require", "./scripts/dropship-stage0/guard.cjs",
    "--require", "./test/dropship-stage0/web-provider-reads.cjs", "dist/index.cjs"], {
    cwd: root, windowsHide: true, stdio: "ignore",
    env: {
      ...env, STAGE0_WEB_BUNDLE: "1", STAGE0_AUDIT: audit, ECHELON_TEST_DATABASE_DISPOSABLE: "true",
      PORT: "0", NODE_ENV: "production", SESSION_SECRET: sessionSecret,
      DROPSHIP_SANDBOX_SMTP_PORT: mailbox.port,
      DROPSHIP_MONITOR_TOKEN: token,
      DROPSHIP_SHOPIFY_SANDBOX_SHOPS: "vendor-a.myshopify.com:10,vendor-b.myshopify.com:20",
      DROPSHIP_SHOPIFY_WEBHOOK_SECRET: webhookSecret,
      DROPSHIP_SHOPIFY_ENABLED: "true",
      DROPSHIP_SHOPIFY_API_KEY: "g02-client", DROPSHIP_SHOPIFY_API_SECRET: webhookSecret,
      DROPSHIP_SHOPIFY_WEBHOOK_BASE_URL: env.DROPSHIP_SANDBOX_ORIGIN,
      DROPSHIP_SHOPIFY_OAUTH_REDIRECT_URI: env.DROPSHIP_SANDBOX_ORIGIN + "/api/dropship/store-connections/oauth/callback",
      DROPSHIP_TOKEN_ENCRYPTION_KEY: tokenKey,
      STRIPE_SECRET_KEY: "sk_test_G02Fixture",
      DROPSHIP_STRIPE_SANDBOX_ACCOUNT_ID: "acct_G02Fixture",
      DROPSHIP_STRIPE_WEBHOOK_SECRET: stripeSecret,
    },
  });
  const closed = once(child, "close").then(() => true, () => false);
  let deliveries;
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
    deliveries = await checkDeliveries({
      port, database: env.DATABASE_URL, secret: webhookSecret, tokenKey, stripeSecret,
      nextVerificationCode: mailbox.nextVerificationCode,
    });
  } finally {
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    if (!(await closed)) throw new Error("Unable to launch isolated web bundle");
  }
  const events = auditEvents(audit);
  assert.equal(events.filter(event => event.decision === "installed").length, 1);
  assert.equal(events.filter(event => event.decision === "listening").length, 1);
  assert.ok(events.some(event => event.decision === "local" && event.transport === "postgres"));
  const outbound = events.filter(event => !["installed", "listening"].includes(event.decision)
    && !(event.decision === "local" && event.transport === "postgres"));
  const receipt = (route, method, outcome = "captured") => ({ decision: "receipt", route, method, outcome });
  assert.deepEqual(outbound, [
    { decision: "local", transport: "mailbox" }, { decision: "local", transport: "mailbox" },
    receipt("shopify-token", "POST"), receipt("shopify-identity", "POST"), receipt("shopify-topics", "POST"),
    receipt("shopify-b", "POST", "wrong_identity"),
    receipt("shopify-a", "POST"), receipt("shopify-a", "POST"),
    receipt("shopify-b", "POST"), receipt("shopify-b", "POST"),
    { decision: "denied", transport: "child-uname", probe: null },
    receipt("stripe-account", "GET", "wrong_identity"), receipt("stripe-account", "GET"),
    receipt("stripe-method", "GET"), receipt("stripe-method", "GET"),
    receipt("stripe-method", "GET"), receipt("stripe-method", "GET"),
  ]);
  console.log(JSON.stringify({ code: "STAGE0_WEB", host: loopback, listeners: 1,
    probes: 8 + deliveries.shopify.probes + deliveries.stripe.probes, staleUninstall: "refused",
    ...deliveries, simulatedRequests: outbound.filter(event => event.decision === "receipt").length,
    capturedVerificationEmails: 2, blockedMetadataCommands: 1, unexpected: 0 }));
}
