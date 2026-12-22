import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import signature from "cookie-signature";

const origin = "https://echelon.fixture.test";
const oauth = "/api/dropship/store-connections/oauth";
const shop = "vendor-b.myshopify.com";
const email = "g02-b@example.test";

// Only the local login and recent step-up are fixtures. The running app must
// issue the signed state, consume it, exchange the code and seal its own token.
async function seedSession(client, sessionSecret, now) {
  const sid = randomBytes(32).toString("base64url");
  const ttl = 5 * 60 * 1000;
  const expiresAt = new Date(now.getTime() + ttl);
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
    const auth = await client.query(`
      INSERT INTO dropship.dropship_auth_identities (member_id, primary_email, last_card_shellz_proof_at)
      VALUES ($1, $2, $3) RETURNING id`, [vendor.member_id, email, now]);
    const session = {
      cookie: { originalMaxAge: ttl, expires: expiresAt, secure: true, httpOnly: true, path: "/", sameSite: "lax" },
      dropship: { memberId: vendor.member_id, authIdentityId: auth.rows[0].id, cardShellzEmail: email,
        hasPasskey: false, authMethod: "email_mfa", entitlementStatus: "active", authenticatedAt: now },
      dropshipSensitiveProofs: { connect_store: { method: "email_mfa", expiresAt } },
    };
    // Match connect-pg-simple's epoch conversion. The column has no timezone
    // and the test runner and database can have different local clocks.
    await client.query("INSERT INTO identity.session (sid, sess, expire) VALUES ($1, $2, to_timestamp($3))",
      [sid, session, Math.ceil(expiresAt.getTime() / 1000)]);
    const cookie = "connect.sid=" + encodeURIComponent("s:" + signature.sign(sid, sessionSecret));
    await client.query("COMMIT");
    return { vendor, cookie };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function grants(client) {
  const { rows } = await client.query(`
    SELECT c.id, c.vendor_id, c.xmin::text AS connection_version, t.id AS token_id, t.xmin::text AS token_version
    FROM dropship.dropship_store_connections c
    FULL JOIN dropship.dropship_store_connection_tokens t ON t.store_connection_id = c.id
    ORDER BY c.id, t.id`);
  return rows;
}

export async function checkShopifyConsent({ client, port, request, sessionSecret, apiSecret, now = () => new Date() }) {
  const { vendor, cookie } = await seedSession(client, sessionSecret, now());
  const before = await grants(client);
  assert.equal(before.length, 1);
  let probes = 0;
  async function start() {
    probes++;
    const reply = await request(port, oauth + "/start", { cookie, origin, "content-type": "application/json" },
      JSON.stringify({ platform: "shopify", shopDomain: shop, returnTo: "/settings" }));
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
  assert.equal(connected.length, 2);
  assert.deepEqual(connected[0], before[0]);
  const stores = await client.query(`
    SELECT c.id, c.vendor_id FROM dropship.dropship_store_connections c
    JOIN dropship.dropship_store_connection_tokens t ON t.store_connection_id = c.id
    WHERE c.vendor_id = $1 AND c.shop_domain = $2 AND c.external_account_id = '20'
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
    noSession: "refused", replay: "refused", consumedStates: 2, emptyWalletAccounts: 1 } };
}
