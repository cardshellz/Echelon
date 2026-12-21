import Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DropshipAdminVendorLifecycleService } from "../../../server/modules/dropship/application/dropship-admin-vendor-lifecycle-service";
import { DropshipWalletMaintenanceService } from "../../../server/modules/dropship/application/dropship-wallet-maintenance-service";
import { DropshipWalletService } from "../../../server/modules/dropship/application/dropship-wallet-service";
import { resolveDropshipWalletPolicyLimitsFromEnv } from "../../../server/modules/dropship/domain/wallet-policy";
import { PgDropshipAdminVendorLifecycleRepository } from "../../../server/modules/dropship/infrastructure/dropship-admin-vendor-lifecycle.repository";
import { StripeDropshipFundingProvider } from "../../../server/modules/dropship/infrastructure/dropship-stripe-funding.provider";
import { PgDropshipWalletMaintenanceRepository } from "../../../server/modules/dropship/infrastructure/dropship-wallet-maintenance.repository";
import { PgDropshipWalletRepository } from "../../../server/modules/dropship/infrastructure/dropship-wallet.repository";
import { migration, releasePool } from "../database";
import { trackedSink } from "./scripted-sink.mjs";

vi.mock("../../../server/db", () => ({ pool: {}, db: {} }));
vi.mock("../../../server/modules/oms/dropship-order-authority.api", () => ({
  cancelStagedDropshipOrderInTransaction: vi.fn(),
}));

const START = new Date("2026-10-01T08:00:00Z");
const HOST = "funding.stage0.invalid";
const WRONG_HOST = "other.stage0.invalid";
const KEY = "sk_test_stage0_fixture";
const AUTH = { authorization: "Bearer " + KEY };
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function provider(fetch, host = HOST) {
  // One request per caller attempt. Recovery must be driven by the next maintenance tick.
  const stripeClient = new Stripe(KEY, {
    host, telemetry: false, maxNetworkRetries: 0, httpClient: Stripe.createFetchHttpClient(fetch),
  });
  return new StripeDropshipFundingProvider({ stripeClient }, logger);
}

async function prepareWalletDatabase(pool) {
  // Minimal surrounding modules for foreign keys and the staff vendor summary.
  await pool.query(`
    CREATE SCHEMA membership;
    CREATE TABLE membership.members (id varchar PRIMARY KEY);
    CREATE TABLE membership.plans (id varchar PRIMARY KEY);
    CREATE TABLE membership.member_subscriptions (id varchar PRIMARY KEY);
    CREATE SCHEMA catalog;
    CREATE TABLE catalog.product_lines (id integer PRIMARY KEY);
    CREATE TABLE catalog.products (id integer PRIMARY KEY);
    CREATE TABLE catalog.product_variants (id integer PRIMARY KEY);
    CREATE SCHEMA warehouse;
    CREATE TABLE warehouse.warehouses (id integer PRIMARY KEY);
    CREATE SCHEMA channels;
    CREATE TABLE channels.channels (id integer PRIMARY KEY);
    CREATE SCHEMA oms;
    CREATE TABLE oms.oms_orders (id bigint PRIMARY KEY, status text, shipped_at timestamptz, updated_at timestamptz);
    CREATE SCHEMA wms;
    CREATE TABLE wms.orders (id integer PRIMARY KEY, source text, oms_fulfillment_order_id text);
    CREATE TABLE wms.outbound_shipments (order_id integer, status text, shipped_at timestamptz);
  `);
  for (const file of [
    "0086_dropship_v2_foundation.sql",
    "0099_dropship_funding_method_identity.sql",
    "0101_dropship_shipping_admin_config.sql",
    "0103_dropship_usdc_funding_method_identity.sql",
    "0676_dropship_wallet_maintenance_runs.sql",
    "0678_dropship_vendor_standing.sql",
    "0682_dropship_wallet_policy.sql",
    "0683_dropship_wallet_funding_tiers.sql",
    "0688_dropship_wallet_advance.sql",
    "0689_dropship_wallet_funding_reversal.sql",
    "0690_dropship_wallet_top_up_amount.sql",
    "0691_dropship_usdc_deposit_addresses.sql",
    "0701_dropship_wallet_card_fee_policy.sql",
    "0702_dropship_wallet_rewards.sql",
    "0704_dropship_wallet_rewards_choice.sql",
    "0705_dropship_wallet_rewards_expiry.sql",
    "900000075000021750001_dropship_batch1_financial_fences.sql",
  ]) await pool.query(migration(file));
  await pool.query(migration("900000030000019100001_dropship_vendor_selected_variants.sql",
    "CREATE TABLE dropship.dropship_vendor_selected_variants", "CREATE TABLE dropship.dropship_selection_conversions"));
  await pool.query(`
    INSERT INTO membership.members VALUES ('scheduled'), ('staff');
    INSERT INTO dropship.dropship_vendors (member_id, status, entitlement_status)
      VALUES ('scheduled', 'active', 'active'), ('staff', 'suspended', 'active');
    INSERT INTO dropship.dropship_wallet_accounts (vendor_id, available_balance_cents)
      SELECT id, CASE WHEN member_id = 'staff' THEN 2500 ELSE 0 END FROM dropship.dropship_vendors;
    INSERT INTO dropship.dropship_funding_methods
      (vendor_id, rail, provider_customer_id, provider_payment_method_id, is_default)
      SELECT id, 'stripe_card', 'cus_scheduled', 'pm_scheduled', true
      FROM dropship.dropship_vendors WHERE member_id = 'scheduled';
    INSERT INTO dropship.dropship_auto_reload_settings
      (vendor_id, funding_method_id, minimum_balance_cents, top_up_amount_cents,
       max_single_reload_cents, acknowledged_card_fee_bps, acknowledged_at)
      SELECT vendor_id, id, 10000, 10000, 10000, 0, '2026-09-30T00:00:00Z'
      FROM dropship.dropship_funding_methods;
    INSERT INTO dropship.dropship_wallet_ledger
      (wallet_account_id, vendor_id, type, status, amount_cents, available_balance_after_cents,
       reference_type, reference_id, created_at, settled_at)
      SELECT a.id, a.vendor_id, 'funding', 'settled', 2500, 2500, 'stripe_payment_intent', 'pi_staff',
             '2026-09-30T00:00:00Z', '2026-09-30T00:00:00Z'
      FROM dropship.dropship_wallet_accounts a JOIN dropship.dropship_vendors v ON v.id = a.vendor_id
      WHERE v.member_id = 'staff';
  `);
}

async function ledger(pool, vendorId) {
  const { rows } = await pool.query(`
    SELECT type, status, amount_cents::int AS cents, reference_id, external_transaction_id
    FROM dropship.dropship_wallet_ledger WHERE vendor_id = $1 ORDER BY id`, [vendorId]);
  return rows;
}

async function balance(pool, vendorId) {
  const { rows } = await pool.query(`
    SELECT available_balance_cents::int AS cash, pending_balance_cents::int AS pending
    FROM dropship.dropship_wallet_accounts WHERE vendor_id = $1`, [vendorId]);
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function scheduledReload(pool) {
  const { rows: [method] } = await pool.query("SELECT id, vendor_id FROM dropship.dropship_funding_methods");
  const vendorId = method.vendor_id;
  const key = `dropship-auto-reload:wallet-maintenance:${vendorId}:2026-10-01`;
  const bodies = [];
  const step = {
    url: `https://${HOST}/v1/payment_intents`, method: "POST",
    headers: { ...AUTH, "idempotency-key": key },
    async reply(request) {
      bodies.push(await request.text());
      return Response.json({
        id: "pi_scheduled", customer: "cus_scheduled", payment_method: "pm_scheduled", status: "succeeded",
        currency: "usd", amount: 10000, amount_received: 10000, latest_charge: "ch_scheduled", livemode: false,
      });
    },
  };
  const wrong = trackedSink("scheduled-payment", step);
  const accepted = trackedSink("scheduled-payment", step, step);
  const tick = (now, fundingProvider) => {
    const clock = { now: () => now };
    const reloader = new DropshipWalletService({
      clock, logger, repository: new PgDropshipWalletRepository(pool), fundingProvider,
      walletPolicy: { resolveWalletLimits: async () => resolveDropshipWalletPolicyLimitsFromEnv({}) },
      cardFundingFeeBps: 0,
    });
    const worker = new DropshipWalletMaintenanceService({
      clock, logger, reloader, repository: new PgDropshipWalletMaintenanceRepository(pool),
    });
    return worker.runMaintenance({ workerId: "stage0-scheduled" });
  };
  const retry = { vendorId, status: "retry_pending", outcomeCode: "DROPSHIP_STRIPE_UNREACHABLE" };
  await expect(tick(START, provider(wrong.fetch, WRONG_HOST))).resolves.toMatchObject({ runs: [retry] });
  wrong.verify("wrong_target");
  expect(bodies).toHaveLength(0);
  expect(await ledger(pool, vendorId)).toEqual([]);
  expect(await balance(pool, vendorId)).toEqual({ cash: 0, pending: 0 });
  const { rows: attempts } = await pool.query(`
    SELECT id, status, stripe_idempotency_key, provider_payment_intent_id, wallet_ledger_id
    FROM dropship.dropship_auto_reload_attempts WHERE vendor_id = $1`, [vendorId]);
  expect(attempts).toEqual([{
    id: expect.any(String), status: "in_flight", stripe_idempotency_key: key,
    provider_payment_intent_id: null, wallet_ledger_id: null,
  }]);

  // The sink receives the confirmation. Only the return path to the SDK fails.
  const lostReply = provider(async (url, init) => {
    await accepted.fetch(url, init);
    throw new DOMException("Synthetic timeout after capture", "AbortError");
  });
  await expect(tick(new Date("2026-10-01T09:00:00Z"), lostReply)).resolves.toMatchObject({ runs: [retry] });
  expect(bodies).toHaveLength(1);
  expect(Object.fromEntries(new URLSearchParams(bodies[0]))).toMatchObject({
    amount: "10000", currency: "usd", customer: "cus_scheduled", payment_method: "pm_scheduled",
    confirm: "true", off_session: "true", "metadata[dropship_vendor_id]": String(vendorId),
    "metadata[funding_method_id]": String(method.id), "metadata[auto_reload_attempt_id]": attempts[0].id,
    "metadata[auto_reload_reason]": "minimum_balance", "metadata[requested_at]": START.toISOString(),
  });
  expect(await ledger(pool, vendorId)).toEqual([]);
  expect(await balance(pool, vendorId)).toEqual({ cash: 0, pending: 0 });

  const healthy = provider(accepted.fetch);
  await expect(tick(new Date("2026-10-01T09:01:00Z"), healthy)).resolves.toMatchObject({
    runs: [{ vendorId, status: "retry_pending", outcomeCode: "DROPSHIP_AUTO_RELOAD_IN_FLIGHT" }],
  });
  expect(bodies).toHaveLength(1);
  await expect(tick(new Date("2026-10-01T10:00:00Z"), healthy)).resolves.toMatchObject({
    runs: [{ vendorId, status: "reloaded", amountCents: 10000, chargedCents: 10000 }],
  });
  await expect(tick(new Date("2026-10-01T11:00:00Z"), healthy)).resolves.toMatchObject({ scannedCount: 0 });
  accepted.verify("captured", "captured");
  expect(bodies).toEqual([bodies[0], bodies[0]]);
  expect(await ledger(pool, vendorId)).toEqual([{
    type: "funding", status: "settled", cents: 10000, reference_id: "pi_scheduled", external_transaction_id: "ch_scheduled",
  }]);
  expect(await balance(pool, vendorId)).toEqual({ cash: 10000, pending: 0 });
  const { rows } = await pool.query(`
    SELECT a.id, a.status, a.stripe_idempotency_key, a.provider_payment_intent_id, l.reference_id
    FROM dropship.dropship_auto_reload_attempts a
    LEFT JOIN dropship.dropship_wallet_ledger l ON l.id = a.wallet_ledger_id AND l.vendor_id = a.vendor_id
    WHERE a.vendor_id = $1`, [vendorId]);
  expect(rows).toEqual([{
    id: attempts[0].id, status: "succeeded", stripe_idempotency_key: key,
    provider_payment_intent_id: "pi_scheduled", reference_id: "pi_scheduled",
  }]);
}

async function staffRefund(pool) {
  const { rows: [vendor] } = await pool.query("SELECT id FROM dropship.dropship_vendors WHERE member_id = 'staff'");
  const vendorId = vendor.id;
  const command = {
    vendorId, actor: { actorType: "admin", actorId: "staff-fixture" }, reason: "Stage zero closure",
    method: "stripe_refund", idempotencyKey: "stage0-closure",
  };
  const read = {
    url: `https://${HOST}/v1/payment_intents/pi_staff?expand[0]=latest_charge.balance_transaction&expand[1]=payment_method`,
    method: "GET", headers: AUTH,
    reply: () => Response.json({
      id: "pi_staff", status: "succeeded", amount_received: 2500, payment_method_types: ["card"], livemode: false,
    }),
  };
  const refund = {
    url: `https://${HOST}/v1/refunds`, method: "POST",
    headers: { ...AUTH, "idempotency-key": "wallet-closure:stage0-closure:pi:pi_staff" },
    reply: vi.fn(async request => {
      expect(Object.fromEntries(new URLSearchParams(await request.text()))).toMatchObject({
        payment_intent: "pi_staff", amount: "2500", reason: "requested_by_customer",
        "metadata[dropship_vendor_id]": String(vendorId), "metadata[audit_reason]": command.reason,
      });
      return Response.json({ id: "re_staff", amount: 2500, status: "succeeded" });
    }),
  };
  // Both planning and execution inspect the original deposit. Misroute only the mutation.
  const reads = trackedSink("staff-refund", read, read, read, read);
  const inspector = provider(reads.fetch);
  const settle = writer => {
    const repository = new PgDropshipAdminVendorLifecycleRepository(pool, {
      stripeWalletSettlementEnabled: true, autoStripeTopupsEnabled: false,
      inspectStripePaymentIntent: input => inspector.inspectWalletPaymentIntentForAdminRefund(input),
      refundStripePaymentIntent: input => writer.refundWalletPaymentIntent(input),
    });
    return new DropshipAdminVendorLifecycleService({ repository, logger, clock: { now: () => START } })
      .settleVendorWallet(command);
  };
  const commands = async () => (await pool.query(`
    SELECT idempotency_key, actor_type, actor_id, completed_at FROM dropship.dropship_admin_config_commands
    WHERE command_type = 'vendor_lifecycle_settle_wallet'`)).rows;
  const initial = await ledger(pool, vendorId);
  expect(initial).toHaveLength(1);
  const wrong = trackedSink("staff-refund", refund);
  await expect(settle(provider(wrong.fetch, WRONG_HOST))).rejects.toMatchObject({ code: "DROPSHIP_STRIPE_REFUND_REJECTED" });
  wrong.verify("wrong_target");
  expect(refund.reply).not.toHaveBeenCalled();
  expect(await ledger(pool, vendorId)).toEqual(initial);
  expect(await balance(pool, vendorId)).toEqual({ cash: 2500, pending: 0 });
  expect(await commands()).toEqual([]);

  const correct = trackedSink("staff-refund", refund);
  const writer = provider(correct.fetch);
  await expect(settle(writer)).resolves.toMatchObject({ idempotentReplay: false });
  await expect(settle(writer)).resolves.toMatchObject({ idempotentReplay: true });
  reads.verify("captured", "captured", "captured", "captured");
  correct.verify("captured");
  expect(refund.reply).toHaveBeenCalledTimes(1);
  expect(await commands()).toEqual([{
    idempotency_key: command.idempotencyKey, actor_type: "admin", actor_id: "staff-fixture", completed_at: START,
  }]);
  expect(await ledger(pool, vendorId)).toEqual([...initial, {
    type: "refund_credit", status: "settled", cents: -2500, reference_id: `${vendorId}:stage0-closure`,
    external_transaction_id: "re_staff",
  }]);
  expect(await balance(pool, vendorId)).toEqual({ cash: 0, pending: 0 });
}

export function registerFundingDispatchTests() {
  describe("isolated Stripe dispatch through PostgreSQL", () => {
    const pool = releasePool("stage0_funding");
    beforeAll(() => prepareWalletDatabase(pool));
    afterAll(() => pool.end());

    it("fences a misrouted scheduled refill and reuses one reservation after a lost reply", () => scheduledReload(pool));
    it("rolls back a misrouted staff refund and dispatches once across command replay", () => staffRefund(pool));
  });
}
