import assert from "node:assert/strict";
import test from "node:test";
import { evaluateHeartbeat } from "../heartbeat.mjs";
import { validHealth } from "../rehearsal.mjs";
import { bundles } from "./bundle.mjs";
import { verifyResponse } from "./response.mjs";

const portal = "https://portal.invalid/api/health";
const archon = "https://archon.invalid/api/internal/dropship-monitor/heartbeat";
const headers = { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" };
const response = { status: 200, headers, body: '{"ok":true}' };

test("each portable script pins one endpoint and only Archon requests a managed secret", async () => {
  const code = await bundles(portal, archon);
  assert.ok(code.portal.includes(portal));
  assert.ok(!code.portal.includes(archon));
  assert.doesNotMatch(code.portal, /Authorization|k6\/secrets|g06-heartbeat/);
  assert.ok(code.archon.includes(archon));
  assert.ok(!code.archon.includes(portal));
  assert.match(code.archon, /g06-heartbeat/);
  for (const script of Object.values(code)) {
    assert.match(script, /redirects: 0/);
    assert.doesNotMatch(script, /console\.|__ENV|__G06_TARGET__|process\.env|insecureSkipTLSVerify/);
  }
});

test("reject ambiguous, mixed, unencrypted and credential-bearing targets before bundling", async () => {
  for (const invalid of [undefined, portal, archon.replace("archon", "portal"),
    archon.replace("https:", "http:"), archon + "#", archon + "?key=bad",
    archon.replace("archon", "user@archon"), archon.replace(".invalid", ".invalid:9443"),
    archon.replace("archon.invalid", "127.0.0.1"), archon.replace("archon.invalid", "localhost")]) {
    await assert.rejects(bundles(portal, invalid), /INVALID_|SEPARATE_/);
  }
});

test("portal rejects unexpected successful responses, redirects, oversized bodies and stale caches", () => {
  const verify = r => verifyResponse(r, body => validHealth(200, body));
  assert.equal(verify(response), true);
  assert.equal(verify({ ...response, body: response.body.padEnd(1024) }), true);
  for (const variation of [
    { status: 302 }, { status: 503 }, { headers: {} }, { headers: { ...headers, "Cache-Control": "public" } },
    { headers: { ...headers, "Content-Type": "text/html" } },
    ...["", null, "null", "{}", "[]", "invalid", '{"ok":false}', '{"ok":true,"extra":1}',
      response.body.padEnd(1025)].map(body => ({ body })),
  ]) assert.equal(verify({ ...response, ...variation }), false);
});

test("hosted check verifies completed cycle age and strict fields even on HTTP 200", () => {
  const now = 1_800_000_000_000;
  const verify = data => verifyResponse({ ...response, body: JSON.stringify({
    version: 1, sequence: 42, completedAtMs: now, ...data,
  }) }, body => evaluateHeartbeat(body, now, null) === "HEALTHY");
  assert.equal(verify({}), true);
  assert.equal(verify({ completedAtMs: now - 120_000 }), true);
  for (const data of [{ version: 2 }, { completedAtMs: now - 120_001 }, { completedAtMs: now + 1 },
    { sequence: 0 }, { sequence: Number.MAX_SAFE_INTEGER + 1 }, { extra: true }]) {
    assert.equal(verify(data), false);
  }
});
