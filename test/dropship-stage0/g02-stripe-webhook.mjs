import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

const amountCents = 1250;
const account = "acct_G02Fixture";
const intentId = "pi_G02Fixture";
const eventType = "payment_intent.succeeded";
const eventId = "evt_G02Fixture";
const invalidSandbox = "DROPSHIP_STRIPE_SANDBOX_INVALID";

// Preserve the other vendors' pre-existing account and audit history, including
// row versions. Counts for the intended wallet alone cannot exclude side effects.
async function otherVendors(client, vendorId) {
  const { rows } = await client.query(`
    SELECT 'account' AS kind, id, xmin::text AS version FROM dropship.dropship_wallet_accounts
      WHERE vendor_id IS DISTINCT FROM $1
    UNION ALL SELECT 'method', id, xmin::text FROM dropship.dropship_funding_methods
      WHERE vendor_id IS DISTINCT FROM $1
    UNION ALL SELECT 'entry', id, xmin::text FROM dropship.dropship_wallet_ledger
      WHERE vendor_id IS DISTINCT FROM $1
    UNION ALL SELECT 'audit', id, xmin::text FROM dropship.dropship_audit_events
      WHERE vendor_id IS DISTINCT FROM $1
    ORDER BY kind, id`, [vendorId]);
  return rows;
}

async function checkWrites(client, vendorId, expected) {
  const { rows } = await client.query(`
    SELECT
      (SELECT count(*)::int FROM dropship.dropship_stripe_webhook_inbox) AS inbox,
      (SELECT count(*)::int FROM dropship.dropship_funding_methods WHERE vendor_id = $1) AS methods,
      (SELECT count(*)::int FROM dropship.dropship_wallet_accounts WHERE vendor_id = $1) AS wallets,
      (SELECT count(*)::int FROM dropship.dropship_wallet_ledger WHERE vendor_id = $1) AS entries,
      (SELECT count(*)::int FROM dropship.dropship_audit_events WHERE vendor_id = $1
        AND entity_type IN ('dropship_wallet_ledger', 'dropship_funding_methods')) AS audits
  `, [vendorId]);
  assert.deepEqual(rows, [expected]);
}

async function checkCredit(client, vendorId) {
  await checkWrites(client, vendorId, { inbox: 1, methods: 1, wallets: 1, entries: 1, audits: 2 });
  const inbox = await client.query(`
    SELECT provider_event_id, event_type, action_kind, status, attempts, processed_at IS NOT NULL AS complete
    FROM dropship.dropship_stripe_webhook_inbox
  `);
  assert.deepEqual(inbox.rows, [{
    provider_event_id: eventId, event_type: eventType, action_kind: "wallet_funding_recorded",
    status: "processed", attempts: 1, complete: true,
  }]);

  const credit = await client.query(`
    SELECT w.available_balance_cents::int AS available, w.pending_balance_cents::int AS pending,
           l.amount_cents::int AS amount, l.currency, l.type, l.status, l.reference_type, l.reference_id,
           l.idempotency_key, f.rail, f.provider_payment_method_id, a.event_type
    FROM dropship.dropship_wallet_accounts w
    JOIN dropship.dropship_wallet_ledger l ON l.wallet_account_id = w.id AND l.vendor_id = w.vendor_id
    JOIN dropship.dropship_funding_methods f ON f.id = l.funding_method_id AND f.vendor_id = w.vendor_id
    JOIN dropship.dropship_audit_events a ON a.vendor_id = w.vendor_id
      AND a.entity_type = 'dropship_wallet_ledger' AND a.entity_id = l.id::text
    WHERE w.vendor_id = $1
  `, [vendorId]);
  assert.deepEqual(credit.rows, [{
    available: amountCents, pending: 0, amount: amountCents, currency: "USD", type: "funding",
    status: "settled", reference_type: "stripe_payment_intent", reference_id: intentId,
    idempotency_key: `stripe-funding:${intentId}`, rail: "stripe_card",
    provider_payment_method_id: "pm_G02Fixture", event_type: "wallet_funding_settled",
  }]);
}

export async function checkStripeWebhook({ request, port, client, secret, now = Date.now }) {
  const vendor = await client.query(`
    WITH member AS (
      INSERT INTO membership.members (shopify_customer_id, email, email_is_synthetic)
      VALUES ('g02-stripe', 'g02-stripe@example.test', true) RETURNING id
    )
    INSERT INTO dropship.dropship_vendors (member_id) SELECT id FROM member RETURNING id
  `);
  const vendorId = vendor.rows[0].id;
  const baseline = await otherVendors(client, vendorId);
  assert.equal(baseline.filter(row => row.kind === "account").length, 1);
  const event = {
    id: eventId, object: "event", account, livemode: false, type: eventType,
    data: { object: {
      id: intentId, object: "payment_intent", livemode: false, status: "succeeded", currency: "usd",
      amount: amountCents, amount_received: amountCents, customer: "cus_G02Fixture",
      payment_method: "pm_G02Fixture", latest_charge: "ch_G02Fixture",
      metadata: { type: "dropship_wallet_funding", dropship_vendor_id: String(vendorId) },
    } },
  };

  const primary = "/api/webhooks/dropship/stripe";
  const alias = "/api/webhooks/stripe-dropship";
  async function deliver(payload, signingSecret = secret, path = primary) {
    // Stripe's real verifier checks freshness against the child process clock.
    const timestamp = Math.floor(now() / 1000);
    const body = JSON.stringify(payload);
    const mac = createHmac("sha256", signingSecret).update(`${timestamp}.${body}`).digest("hex");
    const reply = await request(port, path, {
      "content-type": "application/json", "stripe-signature": `t=${timestamp},v1=${mac}`,
    }, body);
    assert.deepEqual(await otherVendors(client, vendorId), baseline);
    return reply;
  }

  const refusals = [
    [{ ...event, id: "evt_BadSignature" }, "DROPSHIP_STRIPE_WEBHOOK_SIGNATURE_INVALID", "whsec_Unrelated"],
    [{ ...event, id: "evt_UnknownMode", livemode: undefined }, invalidSandbox],
    [{ ...event, id: "evt_LiveMode", livemode: true }, invalidSandbox],
    [{ ...event, id: "evt_WrongAccount", account: "acct_Other" }, invalidSandbox],
    [{ ...event, id: "evt_LiveIntent", data: { object: { ...event.data.object, livemode: true } } }, invalidSandbox],
    // The receiver returns a different account on its first account read.
    // Retry this exact event below after the failed verification.
    [event, invalidSandbox],
    [{ ...event, id: "evt_OtherVendor", data: { object: { ...event.data.object,
      metadata: { ...event.data.object.metadata, vendor_id: String(vendorId + 1) },
    } } }, invalidSandbox],
    [{ ...event, id: "evt_OtherCustomer", data: { object: { ...event.data.object, customer: "cus_Other" } } }, invalidSandbox],
  ];
  for (const [payload, code, key] of refusals) {
    const reply = await deliver(payload, key);
    assert.equal(reply.status, 400, payload.id);
    assert.equal(JSON.parse(reply.body).error.code, code, payload.id);
    await checkWrites(client, vendorId, { inbox: 0, methods: 0, wallets: 0, entries: 0, audits: 0 });
  }

  function checkReply(reply) {
    assert.equal(reply.status, 200);
    assert.deepEqual(JSON.parse(reply.body), { received: true, eventType, action: "wallet_funding_recorded" });
  }
  checkReply(await deliver(event));
  await checkCredit(client, vendorId);
  // Both callback paths should observe the same processed inbox row even if
  // the retries arrive together. Fail on an extra ledger entry, audit or claim.
  const replays = await Promise.all([primary, alias].map(path => deliver(event, secret, path)));
  replays.forEach(checkReply);
  await checkCredit(client, vendorId);
  return {
    probes: refusals.length + 1 + replays.length, refused: refusals.length,
    processed: 1, replays: replays.length, settledCredits: 1,
  };
}
