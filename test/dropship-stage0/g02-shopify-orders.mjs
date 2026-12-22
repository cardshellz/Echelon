import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { tsImport } from "tsx/esm/api";
import { checkShopifyConsent } from "./g02-shopify-consent.mjs";

const shops = [
  { domain: "vendor-a.myshopify.com", shopId: "10", orderId: 101, token: "fixture-g02-shopify-a" },
  { domain: "vendor-b.myshopify.com", shopId: "20", orderId: 202 },
];

// Continue from the refused uninstall. Replace the stale fixture grant only
// after the caller verified that the webhook left it untouched.
async function provision(client, tokenKey, consentStore) {
  const { AesGcmDropshipStoreTokenCipher } = await tsImport(
    "../../server/modules/dropship/infrastructure/dropship-token-cipher.ts", import.meta.url,
  );
  const cipher = new AesGcmDropshipStoreTokenCipher(Buffer.from(tokenKey, "hex"), "dropship-token-key-v1");
  await client.query("BEGIN");
  try {
    const stale = await client.query(`
      SELECT id, vendor_id FROM dropship.dropship_store_connections
      WHERE platform = 'shopify' AND shop_domain = $1 AND external_account_id = '999'
        AND access_token_ref = 'synthetic-g02-nonsecret-reference' FOR UPDATE`, [shops[0].domain]);
    assert.equal(stale.rowCount, 1);
    const stores = [stale.rows[0], consentStore];
    assert.notEqual(stores[0].vendor_id, stores[1].vendor_id);
    const store = stores[0];
    const shop = shops[0];
    const sealed = cipher.seal({
      vendorId: store.vendor_id, platform: "shopify", tokenKind: "access", token: shop.token, expiresAt: null,
    });
    await client.query(`
      UPDATE dropship.dropship_vendors SET status = 'active', entitlement_status = 'active'
      WHERE id = $1`, [store.vendor_id]);
    await client.query(`
      UPDATE dropship.dropship_store_connections
      SET external_account_id = $2, setup_status = 'attention_required', access_token_ref = $3 WHERE id = $1`,
    [store.id, shop.shopId, sealed.tokenRef]);
    await client.query(`
      INSERT INTO dropship.dropship_store_connection_tokens
        (store_connection_id, token_kind, token_ref, key_id, ciphertext, iv, auth_tag)
      VALUES ($1, 'access', $2, $3, $4, $5, $6)
      ON CONFLICT (store_connection_id, token_kind) DO UPDATE SET
        token_ref = excluded.token_ref, key_id = excluded.key_id, ciphertext = excluded.ciphertext,
        iv = excluded.iv, auth_tag = excluded.auth_tag`,
    [store.id, sealed.tokenRef, sealed.keyId, sealed.ciphertext, sealed.iv, sealed.authTag]);
    for (const { vendor_id } of stores) {
      await client.query(`
        INSERT INTO dropship.dropship_notification_preferences (vendor_id, event_type, email_enabled, in_app_enabled)
        VALUES ($1, 'dropship_order_received', false, true)`, [vendor_id]);
    }
    await client.query("COMMIT");
    return stores;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

function paidOrder(orderId) {
  return JSON.stringify({
    id: orderId, test: true, financial_status: "paid", created_at: "2026-01-02T00:00:00Z",
    currency: "USD", subtotal_price: "24.50", total_price: "24.50",
    line_items: [{ id: orderId, quantity: 2, sku: "G02", price: "12.25" }],
  }, null, 2);
}

// Track row versions as well as counts so an UPDATE or replacement cannot
// disappear behind an unchanged total. Only the three expected tables vary.
async function unchangedTables(client) {
  const { rows } = await client.query(`
    SELECT format('SELECT %L AS relation, count(*)::int AS rows, array_agg(xmin::text ORDER BY ctid) AS versions FROM ONLY %I.%I',
                  schemaname || '.' || tablename, schemaname, tablename) AS statement
    FROM pg_catalog.pg_tables
    WHERE schemaname IN ('dropship','inventory','oms','orders','shipping','warehouse','wms')
      AND NOT (schemaname = 'dropship' AND tablename IN
        ('dropship_order_intake','dropship_audit_events','dropship_notification_events'))
    ORDER BY schemaname, tablename`);
  // Bound the depth of each query plan as the number of migrated tables grows.
  const batchSize = 32;
  const snapshot = {};
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    const result = await client.query(batch.map(row => row.statement).join(" UNION ALL "));
    for (const row of result.rows) snapshot[row.relation] = row;
  }
  return snapshot;
}

async function verifyEffects(client, expected, consentStore) {
  const intakes = await client.query(`
    SELECT id, vendor_id, store_connection_id, platform, external_order_id, status, oms_order_id,
           raw_payload, normalized_payload #> '{totals,grandTotalCents}' AS cents
    FROM dropship.dropship_order_intake ORDER BY id`);
  assert.deepEqual(intakes.rows, expected.map(({ store, intakeId, payload }) => ({
    id: intakeId, vendor_id: store.vendor_id, store_connection_id: store.id, platform: "shopify",
    external_order_id: "gid://shopify/Order/" + payload.id, status: "received", oms_order_id: null,
    raw_payload: payload, cents: 2450,
  })));
  const notices = await client.query(`
    SELECT vendor_id, event_type, channel, status, payload -> 'intakeId' AS intake
    FROM dropship.dropship_notification_events ORDER BY id`);
  assert.deepEqual(notices.rows, expected.map(({ store, intakeId }) => ({
    vendor_id: store.vendor_id, event_type: "dropship_order_received", channel: "in_app",
    status: "delivered", intake: intakeId,
  })));
  const audits = await client.query(`
    SELECT vendor_id, store_connection_id, entity_id, event_type FROM dropship.dropship_audit_events ORDER BY id`);
  const consentAudits = ["listing_config_created", "store_connection_connected", "store_post_connect_setup_completed"].map(event_type => ({
    vendor_id: consentStore.vendor_id, store_connection_id: consentStore.id, entity_id: String(consentStore.id), event_type,
  }));
  const orderAudits = expected.flatMap(({ store, intakeId, replayed }) => {
    const order = { vendor_id: store.vendor_id, store_connection_id: store.id, entity_id: String(intakeId) };
    return [
      { ...order, event_type: "order_intake_recorded" },
      { vendor_id: store.vendor_id, store_connection_id: null,
        entity_id: "order-intake:" + intakeId + ":received", event_type: "notification_recorded" },
      ...(replayed ? [{ ...order, event_type: "order_intake_replayed" }] : []),
    ];
  });
  assert.deepEqual(audits.rows, [...consentAudits, ...orderAudits]);
}

export async function checkShopifyOrders({ client, port, request, webhookSecret, tokenKey, nextVerificationCode, apiSecret }) {
  const consent = await checkShopifyConsent({ client, port, request, nextVerificationCode, apiSecret });
  const stores = await provision(client, tokenKey, consent.store);
  const blocked = await unchangedTables(client);
  for (const table of ["dropship.dropship_wallet_ledger",
    "wms.orders", "wms.outbound_shipments", "shipping.shipments"]) {
    assert.equal(blocked[table].rows, 0, table);
  }
  const expected = [];
  let probes = consent.receipt.probes;
  async function deliver(shop, payload, signedBody = payload) {
    probes++;
    return request(port, "/api/dropship/webhooks/shopify/orders/paid", {
      "content-type": "application/json", "x-shopify-topic": "orders/paid",
      "x-shopify-shop-domain": shop.domain, "x-shopify-shop-id": shop.shopId,
      "x-shopify-hmac-sha256": createHmac("sha256", webhookSecret).update(signedBody).digest("base64"),
    }, payload);
  }
  await verifyEffects(client, expected, consent.store);
  // Use the same signed order again below after restoring the fixture. A
  // setup outage must not create a permanent rejection or start cancellation.
  const deferred = await deliver(shops[0], paidOrder(shops[0].orderId));
  assert.equal(deferred.status, 503);
  assert.equal(JSON.parse(deferred.body).error.code, "DROPSHIP_SANDBOX_ORDER_CHECK_UNAVAILABLE");
  await verifyEffects(client, expected, consent.store);
  assert.deepEqual(await unchangedTables(client), blocked);
  const restored = await client.query(`
    UPDATE dropship.dropship_store_connections SET setup_status = 'ready'
    WHERE id = $1 AND vendor_id = $2 AND setup_status = 'attention_required'`, [stores[0].id, stores[0].vendor_id]);
  assert.equal(restored.rowCount, 1);
  const baseline = await unchangedTables(client);
  for (const shop of shops) {
    const body = paidOrder(shop.orderId);
    const bad = await deliver(shop, body, body + " ");
    assert.equal(bad.status, 401);
    assert.equal(JSON.parse(bad.body).error.code, "DROPSHIP_SHOPIFY_WEBHOOK_UNAUTHORIZED");
    await verifyEffects(client, expected, consent.store);
  }
  // The Shopify signature covers neither header. A's unchanged signed body
  // under B's matching domain and shop ID must fail the authenticated readback.
  const wrongStore = await deliver(shops[1], paidOrder(shops[0].orderId));
  assert.equal(wrongStore.status, 403);
  assert.equal(JSON.parse(wrongStore.body).error.code, "DROPSHIP_SANDBOX_ORDER_INVALID");
  await verifyEffects(client, expected, consent.store);
  assert.deepEqual(await unchangedTables(client), baseline);
  for (const [index, shop] of shops.entries()) {
    const payload = paidOrder(shop.orderId);
    const created = await deliver(shop, payload);
    assert.equal(created.status, 200, JSON.parse(created.body).error?.code);
    const { intakeId } = JSON.parse(created.body);
    assert.ok(Number.isSafeInteger(intakeId) && intakeId > 0);
    const receipt = { status: "recorded", intakeStatus: "received", intakeId };
    assert.deepEqual(JSON.parse(created.body), { ...receipt, action: "created" });
    expected.push({ store: stores[index], intakeId, payload: JSON.parse(payload), replayed: false });
    await verifyEffects(client, expected, consent.store);
    const replay = await deliver(shop, payload);
    assert.equal(replay.status, 200);
    assert.deepEqual(JSON.parse(replay.body), { ...receipt, action: "replayed" });
    expected[index].replayed = true;
    await verifyEffects(client, expected, consent.store);
    assert.deepEqual(await unchangedTables(client), baseline);
  }
  return { probes, consent: consent.receipt, setupOutage: "deferred", received: expected.length,
    replays: 2, badSignatures: 2, wrongStore: "refused",
    inAppNotices: 2, orderAudits: 6, consentAudits: 3, walletEntries: 0, warehouseOrders: 0 };
}
