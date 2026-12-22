import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";

const origin = "https://echelon.fixture.test";
const oauth = "/api/dropship/store-connections/oauth";
const shop = "vendor-b.myshopify.com";
const email = "vendor-b@stage0.invalid";
const auth = "/api/dropship/auth";
const challenge = auth + "/sensitive-actions/challenge";
const connect = { platform: "shopify", shopDomain: shop, returnTo: "/settings" };

// Seed the entitlement only. All identity, challenge, session and proof
// writes must come from the same compiled routes that serve the portal.
async function seedVendor(client) {
  await client.query("BEGIN");
  try {
    const { rows: [vendor] } = await client.query(`
      WITH plan AS (
        INSERT INTO membership.plans (name, billing_interval, includes_dropship)
        VALUES ('G02 Shopify', 'monthly', true) RETURNING id
      ), member AS (
        INSERT INTO membership.members (shopify_customer_id, email, email_is_synthetic, plan_id)
        SELECT 'g02-b', $1, true, id FROM plan RETURNING id, plan_id
      ), subscription AS (
        INSERT INTO membership.member_subscriptions (member_id, plan_id, billing_interval, amount_paid_cents)
        SELECT id, plan_id, 'monthly', 0 FROM member RETURNING id, member_id, plan_id
      )
      INSERT INTO dropship.dropship_vendors
        (member_id, current_subscription_id, current_plan_id, email, status, entitlement_status, included_store_connections)
      SELECT member_id, id, plan_id, $1, 'active', 'active', 2 FROM subscription
      RETURNING id, member_id, current_plan_id`, [email]);
    // Keep one spare slot after connection so a duplicate callback reaches
    // the nonce check instead of being refused by the vendor's store limit.
    const access = await client.query(`
      INSERT INTO membership.plan_channel_access (plan_id, channel_id)
      SELECT $1, id FROM channels.channels WHERE name = 'Dropship OMS' AND status = 'active'`, [vendor.current_plan_id]);
    assert.equal(access.rowCount, 1);
    await client.query("COMMIT");
    return vendor;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

function readCode(nextVerificationCode) {
  const code = nextVerificationCode();
  assert.ok(typeof code === "string" && /^[0-9]{6}$/.test(code), "Missing captured verification code");
  return code;
}

function incorrectCode(code) {
  return (code[0] === "0" ? "1" : "0") + code.slice(1);
}

async function authenticate({ client, vendor, port, request, nextVerificationCode }) {
  let probes = 0;
  let cookie;
  async function post(path, input, status, expectedError) {
    probes++;
    const headers = { origin, "content-type": "application/json" };
    if (cookie) headers.cookie = cookie;
    const reply = await request(port, path, headers, JSON.stringify(input));
    assert.equal(reply.status, status, path);
    const body = JSON.parse(reply.body);
    if (expectedError) assert.equal(body.error?.code, expectedError);
    if (reply.cookie) cookie = reply.cookie;
    return body;
  }

  const invalidCode = "DROPSHIP_INVALID_EMAIL_CHALLENGE";
  const password = "Aa1-" + randomBytes(24).toString("base64url");
  const started = await post(auth + "/bootstrap/start", { email, idempotencyKey: "g02-vendor-b-bootstrap" }, 202);
  assert.equal(started.accepted, true);
  const bootstrapCode = readCode(nextVerificationCode);
  await post(auth + "/bootstrap/complete", {
    email, verificationCode: incorrectCode(bootstrapCode), password,
  }, 401, invalidCode);
  const enrolled = await post(auth + "/bootstrap/complete", { email, verificationCode: bootstrapCode, password }, 201);
  assert.equal(enrolled.principal.memberId, vendor.member_id);
  assert.equal(enrolled.sensitiveProofs.connect_store.method, "email_mfa");
  assert.ok(cookie, "Bootstrap session cookie missing");

  // Bootstrap already grants connect_store. Sign out and back in to test
  // the separate challenge required for a returning password user.
  const bootstrapCookie = cookie;
  const logout = await post(auth + "/logout", {}, 200);
  assert.equal(logout.success, true);
  const login = await post(auth + "/login/password", { email, password }, 200);
  assert.equal(login.principal.memberId, vendor.member_id);
  assert.equal(login.sensitiveActionStepUp, "email_mfa");
  assert.ok(cookie && cookie !== bootstrapCookie, "Password login did not rotate the session");
  await post(oauth + "/start", connect, 403, "DROPSHIP_STEP_UP_REQUIRED");

  const action = "connect_store";
  const stepUp = await post(challenge + "/start", { action, idempotencyKey: "g02-vendor-b-connect" }, 202);
  assert.equal(stepUp.method, "email_mfa");
  const verificationCode = readCode(nextVerificationCode);
  await post(challenge + "/verify", { action, verificationCode: incorrectCode(verificationCode) }, 401, invalidCode);
  await post(oauth + "/start", connect, 403, "DROPSHIP_STEP_UP_REQUIRED");
  const proof = await post(challenge + "/verify", { action, verificationCode }, 200);
  assert.equal(proof.action, action);
  assert.equal(proof.method, "email_mfa");
  await post(challenge + "/verify", { action, verificationCode }, 401, invalidCode);

  const challenges = await client.query(`
    SELECT action, method, attempts, consumed_at IS NOT NULL AS consumed
    FROM dropship.dropship_sensitive_action_challenges WHERE member_id = $1 ORDER BY id`, [vendor.member_id]);
  assert.deepEqual(challenges.rows, ["account_bootstrap", action].map(name => ({
    action: name, method: "email_mfa", attempts: 1, consumed: true,
  })));
  return { probes, cookie };
}

async function grants(client) {
  const { rows } = await client.query(`
    SELECT c.id, c.vendor_id, c.xmin::text AS connection_version, t.id AS token_id, t.xmin::text AS token_version
    FROM dropship.dropship_store_connections c
    FULL JOIN dropship.dropship_store_connection_tokens t ON t.store_connection_id = c.id
    ORDER BY c.id, t.id`);
  return rows;
}

export async function checkShopifyConsent({ client, port, request, nextVerificationCode, apiSecret }) {
  const vendor = await seedVendor(client);
  const before = await grants(client);
  assert.equal(before.length, 1);
  const session = await authenticate({ client, vendor, port, request, nextVerificationCode });
  assert.deepEqual(await grants(client), before);
  const { cookie } = session;
  let probes = session.probes;
  async function start() {
    probes++;
    const reply = await request(port, oauth + "/start", { cookie, origin, "content-type": "application/json" },
      JSON.stringify(connect));
    assert.equal(reply.status, 202, JSON.parse(reply.body).error?.code);
    const url = new URL(JSON.parse(reply.body).authorizationUrl);
    assert.equal(url.origin + url.pathname, "https://" + shop + "/admin/oauth/authorize");
    assert.equal(url.searchParams.get("client_id"), "g02-client");
    assert.equal(url.searchParams.get("redirect_uri"), origin + oauth + "/callback");
    const state = url.searchParams.get("state");
    assert.ok(state);
    const params = new URLSearchParams({ code: "g02-code", shop, state });
    const hmac = createHmac("sha256", apiSecret).update(params.toString()).digest("hex");
    params.set("hmac", hmac);
    return params;
  }
  async function callback(params, errorCode, authenticated = true) {
    probes++;
    const reply = await request(port, oauth + "/callback?" + params, authenticated ? { cookie } : {});
    assert.equal(reply.status, 302);
    const suffix = errorCode ? "error&error=" + errorCode : "connected";
    assert.equal(reply.location, origin + "/dropship-portal/settings?storeConnection=" + suffix);
  }
  async function assertClaims(count) {
    const claims = await client.query(`
      SELECT count(*)::int AS count FROM public.idempotency_keys
      WHERE starts_with(key, $1) AND response_body = '{"consumed":true}'::jsonb`,
    ["dropship:oauth_state_nonce:" + vendor.id + ":shopify:"]);
    assert.equal(claims.rows[0].count, count);
  }

  const invalid = await start();
  invalid.set("code", "g02-tampered");
  await callback(invalid, "DROPSHIP_SHOPIFY_HMAC_INVALID");
  await assertClaims(1);
  assert.deepEqual(await grants(client), before);
  const valid = await start();
  await callback(valid, "DROPSHIP_AUTH_REQUIRED", false);
  await assertClaims(1);
  assert.deepEqual(await grants(client), before);
  await callback(valid);
  await assertClaims(2);
  const connected = await grants(client);
  assert.equal(connected.length, 3); // One seeded token and the new expiring access/refresh pair.
  assert.deepEqual(connected[0], before[0]);
  const stores = await client.query(`
    SELECT c.id, c.vendor_id FROM dropship.dropship_store_connections c
    JOIN dropship.dropship_store_connection_tokens t ON t.store_connection_id = c.id
    JOIN dropship.dropship_store_connection_tokens r ON r.store_connection_id = c.id
      AND r.token_kind = 'refresh' AND r.token_ref = c.refresh_token_ref
    WHERE t.expires_at = c.token_expires_at AND r.expires_at > t.expires_at
      AND c.config #>> '{tokenMetadata,clientId}' = 'g02-client'
      AND c.vendor_id = $1 AND c.shop_domain = $2 AND c.external_account_id = '20'
      AND c.platform = 'shopify' AND c.status = 'connected' AND c.setup_status = 'ready'
      AND c.provider_environment = 'production' AND c.external_account_identity_scheme = 'provider_user_id'
      AND c.external_account_verified_at IS NOT NULL AND c.config #> '{tokenMetadata,partnerDevelopment}' = 'true'::jsonb
      AND c.config ->> 'connectedByMemberId' = $3 AND t.token_kind = 'access' AND t.token_ref = c.access_token_ref`,
  [vendor.id, shop, vendor.member_id]);
  assert.equal(stores.rowCount, 1);
  await callback(valid, "DROPSHIP_OAUTH_STATE_REPLAYED");
  await assertClaims(2);
  assert.deepEqual(await grants(client), connected);
  const wallet = await client.query(`
    SELECT vendor_id, available_balance_cents::int AS available, pending_balance_cents::int AS pending,
           rewards_balance_cents::int AS rewards FROM dropship.dropship_wallet_accounts`);
  assert.deepEqual(wallet.rows, [{ vendor_id: vendor.id, available: 0, pending: 0, rewards: 0 }]);
  return { store: stores.rows[0], receipt: { probes, connected: 1, invalidHmac: "refused",
    auth: { probes: session.probes, consumedCodes: 2, incorrectCodes: 2, missingProof: "refused", codeReplay: "refused" },
    noSession: "refused", replay: "refused", consumedStates: 2, emptyWalletAccounts: 1 } };
}
