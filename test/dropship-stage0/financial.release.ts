import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { DropshipReturnService } from "../../server/modules/dropship/application/dropship-return-service";
import type { DropshipReturnPolicyService } from "../../server/modules/dropship/application/dropship-return-policy-service";
import type { DropshipVendorProvisioningService } from "../../server/modules/dropship/application/dropship-vendor-provisioning-service";
import { PgDropshipReturnRepository } from "../../server/modules/dropship/infrastructure/dropship-return.repository";
import { PgDropshipMarketplaceOrderCancelRepository } from "../../server/modules/dropship/infrastructure/dropship-marketplace-order-cancel.repository";
import { decideAcceptedCancelOutcome } from "../../server/modules/dropship/domain/marketplace-order-cancel";
import { PgDropshipPaymentHoldExpirationRepository } from "../../server/modules/dropship/infrastructure/dropship-payment-hold-expiration.repository";
import { PgDropshipOrderCancellationRepository } from "../../server/modules/dropship/infrastructure/dropship-order-cancellation.repository";
import { DropshipPaymentHoldExpirationService } from "../../server/modules/dropship/application/dropship-payment-hold-expiration-service";
import { DropshipOrderCancellationService } from "../../server/modules/dropship/application/dropship-order-cancellation-service";
import { ShopifyDropshipOrderCancellationProvider } from "../../server/modules/dropship/infrastructure/dropship-shopify-order-cancellation.provider";
import Stripe from "stripe";
import { DropshipWalletMaintenanceService } from "../../server/modules/dropship/application/dropship-wallet-maintenance-service";
import { DropshipWalletService } from "../../server/modules/dropship/application/dropship-wallet-service";
import { PgDropshipWalletMaintenanceRepository } from "../../server/modules/dropship/infrastructure/dropship-wallet-maintenance.repository";
import { PgDropshipWalletRepository } from "../../server/modules/dropship/infrastructure/dropship-wallet.repository";
import { StripeDropshipFundingProvider } from "../../server/modules/dropship/infrastructure/dropship-stripe-funding.provider";
import { resolveDropshipWalletPolicyLimitsFromEnv } from "../../server/modules/dropship/domain/wallet-policy";

import { migration, releasePool } from "./database";

vi.mock("../../server/db", () => ({ pool: {}, db: {} }));
vi.mock("../../server/modules/oms/dropship-order-authority.api", () => ({ cancelStagedDropshipOrderInTransaction: vi.fn() }));
const pool = releasePool("stage0");
const NOW = new Date("2026-11-29T15:00:00.000Z");

const MIGRATIONS = [
  "0086_dropship_v2_foundation.sql",
  "0087_dropship_auth_identity.sql",
  "0097_dropship_returns_notifications.sql",
  "0099_dropship_funding_method_identity.sql",
  "0100_dropship_rma_status_updates.sql",
  "0103_dropship_usdc_funding_method_identity.sql",
  "0105_dropship_return_policy_config.sql",
  "186_dropship_return_policy_foundation.sql",
  "190_dropship_rma_state_fees.sql",
  "191_dropship_collection_sweep_noinspection.sql",
  "192_dropship_return_channel_intake.sql",
  "193_dropship_rma_order_line_items.sql",
  "194_dropship_system_rma_numbers.sql",
  "0611_dropship_rma_per_fee_responsibility.sql",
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
] as const;


const channelId = 1;
const variantId = 1;

beforeAll(async () => {
  // Small stand-ins for surrounding modules. Dropship tables, checks and indexes come from migrations.
  await pool.query(`
    CREATE SCHEMA membership;
    CREATE SCHEMA catalog;
    CREATE SCHEMA channels;
    CREATE SCHEMA warehouse;
    CREATE SCHEMA wms;
    CREATE SCHEMA oms;
    CREATE SCHEMA returns;
    CREATE TABLE membership.members (id varchar PRIMARY KEY, email text);
    CREATE TABLE membership.plans (id varchar PRIMARY KEY, name text, includes_dropship boolean);
    CREATE TABLE membership.member_subscriptions (id varchar PRIMARY KEY, member_id varchar, plan_id varchar, status text);
    CREATE TABLE catalog.product_lines (id integer PRIMARY KEY);
    CREATE TABLE catalog.products (id integer PRIMARY KEY);
    CREATE TABLE catalog.product_variants (id integer PRIMARY KEY, product_id int, sku text);
    CREATE TABLE channels.channels (id integer PRIMARY KEY, name text, provider text);
    CREATE TABLE warehouse.warehouses (id integer PRIMARY KEY);
    CREATE TABLE wms.orders (id integer PRIMARY KEY, oms_fulfillment_order_id text, warehouse_status text);
    CREATE TABLE wms.outbound_shipments (id integer PRIMARY KEY, order_id int, status text, carrier text,
      tracking_number text, shipped_at timestamptz, carrier_cost_cents int);
    CREATE TABLE wms.outbound_shipment_items (id integer PRIMARY KEY, shipment_id int, product_variant_id int, qty int);
    CREATE TABLE oms.oms_orders (id bigserial PRIMARY KEY, channel_id int, external_order_id text, status text);
    CREATE TABLE oms.oms_order_lines (id bigserial PRIMARY KEY, order_id bigint, external_line_item_id text, product_variant_id int);
    CREATE TABLE wms.order_items (id int PRIMARY KEY, order_id int, oms_order_line_id bigint, source_item_id text, requires_shipping int);
    CREATE TABLE returns.return_cases (id int PRIMARY KEY, oms_order_id bigint, case_status text, approval_status text,
      source_provider text, source_event_type text, source_event_id text);
    CREATE TABLE returns.return_case_items (id int PRIMARY KEY, return_case_id int, oms_order_line_id bigint,
      wms_order_item_id int, external_line_item_id text, quantity int);
    CREATE TABLE returns.customer_return_claimed_quantities (wms_order_item_id int PRIMARY KEY, claimed_quantity int);
    CREATE TABLE returns.return_case_vendor_settlements (id int PRIMARY KEY, return_case_id int, gross_credit_cents bigint);
    INSERT INTO channels.channels VALUES (1,'Dropship eBay','ebay');
    INSERT INTO catalog.products VALUES (1);
    INSERT INTO catalog.product_variants VALUES (1,1,'TOP-35PT-PK');
  `);
  for (const file of MIGRATIONS) await pool.query(migration(file));
  await pool.query(migration("0657_dropship_listing_price_settings.sql", undefined, "CREATE TABLE"));
  await pool.query(migration("0667_dropship_canonical_acceptance_stages.sql", undefined,
    "CREATE TABLE IF NOT EXISTS dropship.dropship_order_acceptance_claim_attempts"));
  await pool.query(migration("900000027000019000001_dropship_ebay_sync_back.sql",
    "CREATE TABLE dropship.dropship_marketplace_sync_notices"));
  await pool.query(migration("900000076000021750002_dropship_batch2_order_fulfillment_fences.sql"));
});
afterAll(() => pool.end());

async function createSeededVendor(tag: string): Promise<{ vendorId: number; memberId: string; storeId: number }> {
  const memberId = `member-${tag}`;
  const planId = `plan-${tag}`;
  const subId = `sub-${tag}`;
  await pool.query(`INSERT INTO membership.members (id, email) VALUES ($1, $2)`, [memberId, `${tag}@cardshellz.test`]);
  await pool.query(`INSERT INTO membership.plans (id, name, includes_dropship) VALUES ($1, '.ops', true)`, [planId]);
  await pool.query(
    `INSERT INTO membership.member_subscriptions (id, member_id, plan_id, status) VALUES ($1, $2, $3, 'active')`,
    [subId, memberId, planId],
  );
  const v = await pool.query<{ id: number }>(
    `INSERT INTO dropship.dropship_vendors
      (member_id, current_subscription_id, current_plan_id, email, status, entitlement_status)
     VALUES ($1, $2, $3, $4, 'active', 'active')
     RETURNING id`,
    [memberId, subId, planId, `${tag}@cardshellz.test`],
  );
  const vendorId = v.rows[0]!.id;
  const sc = await pool.query<{ id: number }>(
    `INSERT INTO dropship.dropship_store_connections
      (vendor_id, platform, external_account_id, external_display_name, status)
     VALUES ($1, 'ebay', $2, $3, 'connected')
     RETURNING id`,
    [vendorId, `ebay-${tag}`, `eBay ${tag}`],
  );
  return { vendorId, memberId, storeId: sc.rows[0]!.id };
}

function fakeProvisioning(vendorId: number, memberId: string): DropshipVendorProvisioningService {
  return {
    provisionForMember: async () => ({
      created: false,
      vendor: { vendorId, memberId, status: "active", entitlementStatus: "active", currentPlanId: "ops" },
    }),
  } as unknown as DropshipVendorProvisioningService;
}

it.each(["ebay-no-variant", "resolved"])("O01.%s a full stop refund exhausts the order credit", async mode => {
  const { vendorId, memberId, storeId } = await createSeededVendor(mode);
  const returnRepo = new PgDropshipReturnRepository(pool);
  const returnPolicyRow = await pool.query<{ id: number }>(
    `SELECT id FROM dropship.dropship_return_policies ORDER BY id ASC LIMIT 1`,
  );
  const seededPolicyId = returnPolicyRow.rows[0]?.id;
  if (!seededPolicyId) throw new Error('Missing seeded return policy');

  const zeroFees = async () => ({ restockingFee: null, processingFee: null, returnShippingFee: null });
  const policyService = {
    resolveReturnPolicy: async () => ({
      policyId: seededPolicyId,
      name: "Default 30d",
      returnWindowDays: 30,
      noShipTimeoutDays: 14,
      noInspectionTimeoutDays: 10,
    }),
    resolveReturnFees: zeroFees,
    resolveDefaultReturnFees: zeroFees,
  } as unknown as DropshipReturnPolicyService;

  const returnService = new DropshipReturnService({
    vendorProvisioning: fakeProvisioning(vendorId, memberId),
    repository: returnRepo,
    returnPolicyService: policyService,
    clock: { now: () => NOW },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });

  // Seed the exact stop-pending boundary. OMS's verdict is supplied, as in the eBay sync-back tests.
  const externalOrderId = 'EBAY-' + mode;
  const omsOrderId = Number((await pool.query(
    "INSERT INTO oms.oms_orders (channel_id, external_order_id, status) VALUES ($1,$2,'cancelled') RETURNING id",
    [channelId, externalOrderId],
  )).rows[0].id);
  await pool.query("INSERT INTO oms.oms_order_lines (order_id, external_line_item_id, product_variant_id) VALUES ($1,'L1',$2)",
    [omsOrderId, variantId]);
  const normalized = {
    totals: { currency: 'USD' },
    lines: [{
      externalLineItemId: 'L1', externalListingId: 'listing-1', sku: 'TOP-35PT-PK',
      title: '35pt Toploader Pack', quantity: 2, unitRetailPriceCents: 750,
      ...(mode === 'resolved' ? { productVariantId: variantId } : {})
    }],
  };
  const intakeId = (await pool.query(`
    INSERT INTO dropship.dropship_order_intake (channel_id,vendor_id,store_connection_id,platform,external_order_id,
      status,cancellation_status,marketplace_cancelled_at,oms_order_id,accepted_at,normalized_payload)
    VALUES ($1,$2,$3,'ebay',$4,'accepted','marketplace_cancel_stop_pending',$5,$6,$7,$8::jsonb) RETURNING id`,
    [channelId, vendorId, storeId, externalOrderId, new Date(NOW.getTime() - 60_000), omsOrderId,
      new Date(NOW.getTime() - 3600_000), JSON.stringify(normalized)])).rows[0].id;
  await pool.query(`
    INSERT INTO dropship.dropship_order_economics_snapshots
      (intake_id, vendor_id, store_connection_id, member_id, oms_order_id, currency, retail_subtotal_cents,
       wholesale_subtotal_cents, shipping_cents, insurance_pool_cents, fees_cents, total_debit_cents, pricing_snapshot)
    VALUES ($1,$2,$3,$4,$5,'USD',1500,1000,200,0,0,1200,$6::jsonb)`,
    [intakeId, vendorId, storeId, memberId, omsOrderId, JSON.stringify({
      wholesale: {
        lines: [{ productVariantId: variantId, quantity: 2, wholesaleUnitCostCents: 500 }]
      }
    })]);
  const accountId = (await pool.query(
    'INSERT INTO dropship.dropship_wallet_accounts (vendor_id,available_balance_cents) VALUES ($1,0) RETURNING id',
    [vendorId])).rows[0].id;
  await pool.query(`
    INSERT INTO dropship.dropship_wallet_ledger (wallet_account_id,vendor_id,type,status,amount_cents,reference_type,
      reference_id,available_balance_after_cents,pending_balance_after_cents,rewards_balance_after_cents,created_at,settled_at)
    VALUES ($1,$2,'funding','settled',1200,'funding',$3,1200,0,0,$4,$4),
           ($1,$2,'order_debit','settled',-1200,'order_intake',$3,0,0,0,$5,$5)`,
    [accountId, vendorId, String(intakeId), new Date(NOW.getTime() - 7200_000), new Date(NOW.getTime() - 3600_000)]);

  const cancels = new PgDropshipMarketplaceOrderCancelRepository(pool);
  const candidate = (await cancels.listDueStops({ now: NOW, limit: 10 })).find(row => row.intakeId === intakeId);
  if (!candidate) throw new Error("Stop not due");
  const verdict = {
    candidate, kind: 'stopped' as const, outcome: decideAcceptedCancelOutcome('stopped'),
    shipments: [], at: NOW, workerId: 'review'
  };
  const stop = await cancels.recordStopOutcome(verdict);
  expect(stop).toMatchObject({ applied: true, refund: { cashCents: 1200, replayed: false } });
  expect(await cancels.recordStopOutcome(verdict)).toEqual({ applied: false });
  const intake = (await pool.query("SELECT status,cancellation_status FROM dropship.dropship_order_intake WHERE id=$1", [intakeId])).rows[0];
  expect(intake.cancellation_status).toBe('marketplace_cancel_stopped');
  const balance = async () => (await pool.query(
    'SELECT available_balance_cents::int AS balance FROM dropship.dropship_wallet_accounts WHERE id=$1', [accountId])).rows[0].balance;
  expect(await balance()).toBe(1200);

  // Rejecting an already-refunded order earlier in the workflow is also safe.
  try {
    const { rma } = await returnService.createRmaForMember(memberId, {
      intakeId, reasonCode: 'buyer_return', faultCategory: 'vendor', idempotencyKey: 'return-for-' + mode,
      items: [{ source: 'order', orderLineIndex: 0, externalLineItemId: 'L1', quantity: 1 }],
    });
    expect(rma.items[0].productVariantId).toBe(mode === 'resolved' ? variantId : null);
    const actor = { actorType: 'admin', actorId: 'review-admin' };
    for (const status of ['in_transit', 'received', 'inspecting']) {
      await returnService.updateStatus({ rmaId: rma.rmaId, status, actor, idempotencyKey: mode + '-transition-' + status });
    }
    const base = { rmaId: rma.rmaId, outcome: 'approved', actor, faultCategory: 'vendor', photos: [] };
    const manual = (creditCents: number) => {
      return {
        ...base, creditCents, feeCents: 0, overrideReason: 'Synthetic inspection adjustment',
        idempotencyKey: mode + '-manual-credit-' + creditCents,
        items: [{ rmaItemId: rma.items[0].rmaItemId, finalCreditCents: creditCents, feeCents: 0 }]
      };
    };
    const approval = mode === 'resolved' ? {
      ...base, idempotencyKey: 'resolved-computed-approval',
      items: [{ rmaItemId: rma.items[0].rmaItemId }]
    } : manual(500);

    await returnService.processInspection(approval);
  } catch (error) {
    expect(error).toMatchObject({ code: "DROPSHIP_RETURN_CREDIT_EXCEEDS_ORDER_DEBIT" });
  }
  const ledger = await pool.query(
    "SELECT type,amount_cents::int AS cents FROM dropship.dropship_wallet_ledger WHERE vendor_id=$1 ORDER BY id",
    [vendorId],
  );
  expect.soft(ledger.rows).toEqual([
    { type: "funding", cents: 1200 },
    { type: "order_debit", cents: -1200 },
    { type: "refund_credit", cents: 1200 },
  ]);
  expect(await balance()).toBe(1200);
});

it.each(["response", "write", "restored"])("F03.%s one daily refill must not charge twice", async fault => {
  const { vendorId, memberId } = await createSeededVendor(fault);
  const start = new Date("2026-10-05T11:00:00.000Z");
  let now = start;
  const clock = { now: () => now };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  await pool.query("INSERT INTO dropship.dropship_wallet_accounts (vendor_id) VALUES ($1)", [vendorId]);
  const funding = await pool.query<{ id: number }>(`
    INSERT INTO dropship.dropship_funding_methods
      (vendor_id, rail, provider_customer_id, provider_payment_method_id, is_default)
    VALUES ($1, 'stripe_card', 'cus_synthetic', 'pm_synthetic', true) RETURNING id`, [vendorId]);
  await pool.query(`
    INSERT INTO dropship.dropship_auto_reload_settings
      (vendor_id, funding_method_id, minimum_balance_cents, top_up_amount_cents,
       max_single_reload_cents, acknowledged_card_fee_bps, acknowledged_at)
    VALUES ($1,$2,10000,10000,10000,0,$3)`, [vendorId, funding.rows[0].id, start]);
  const repository = new PgDropshipWalletRepository(pool);
  if (fault === "write") {
    vi.spyOn(repository, "creditFunding").mockRejectedValueOnce(new Error("simulated ledger write failure"));
  }
  const sdkCalls: { key: string; amount: number; requestedAt: string }[] = [];
  const mockIntents = new Map<string, string>();
  async function create(input: Stripe.PaymentIntentCreateParams, options: Stripe.RequestOptions) {
    if (!options.idempotencyKey || input.confirm !== true || input.off_session !== true) throw new Error("unexpected create");
    const key = options.idempotencyKey;
    sdkCalls.push({ key, amount: input.amount, requestedAt: String(input.metadata?.requested_at) });
    if (!mockIntents.has(key)) mockIntents.set(key, "pi_synthetic_" + vendorId + "_" + (mockIntents.size + 1));
    if (sdkCalls.length === 1 && fault !== "write") {
      throw new Stripe.errors.StripeConnectionError({ type: "api_error", message: "simulated reply loss after acceptance" });
    }
    return {
      id: mockIntents.get(key), amount: input.amount, amount_received: input.amount,
      currency: input.currency, status: "succeeded", latest_charge: null
    };
  }
  const sdk = { paymentIntents: { create } };
  const reloader = new DropshipWalletService({
    repository, clock, logger, vendorProvisioning: fakeProvisioning(vendorId, memberId),
    fundingProvider: new StripeDropshipFundingProvider({ stripeClient: sdk as unknown as Stripe }, logger),
    walletPolicy: { resolveWalletLimits: async () => resolveDropshipWalletPolicyLimitsFromEnv({}) },
    cardFundingFeeBps: 0,
  });
  const runs = new PgDropshipWalletMaintenanceRepository(pool);
  // Scope each run to its own synthetic vendor without overriding the real due-state predicate.
  const due = runs.listVendorsDue.bind(runs);
  vi.spyOn(runs, "listVendorsDue").mockImplementation(async input =>
    (await due(input)).filter(row => row.vendorId === vendorId));
  const claims = vi.spyOn(runs, "claimRun");
  const maintenance = new DropshipWalletMaintenanceService({ clock, logger, reloader, repository: runs });
  const tick = () => maintenance.runMaintenance({ workerId: "isolated-wallet-review" });

  const first = await tick();
  expect(sdkCalls.map(call => call.amount)).toEqual([10000]);
  expect(first.runs[0].status).not.toBe("reloaded");
  if (fault === "restored") {
    // Control case simulates the balance already reconciled before the next maintenance tick.
    await pool.query("UPDATE dropship.dropship_wallet_accounts SET available_balance_cents=10000 WHERE vendor_id=$1", [vendorId]);
  }
  now = new Date("2026-10-05T12:00:00.000Z");
  const second = await tick();
  const maintenanceKeys = claims.mock.calls.map(([input]) => input.idempotencyKey);
  console.log(JSON.stringify({
    check: "F03." + fault, sdkCalls, maintenanceKeys,
    initial: first.runs[0].outcomeCode, retry: second.runs[0]?.outcomeCode
  }));
  expect(new Set(maintenanceKeys).size).toBe(1);
  expect.soft(mockIntents.size).toBe(1);
  for (const retry of sdkCalls.slice(1)) expect.soft(retry).toEqual(sdkCalls[0]);
  if (fault === "restored") {
    expect(sdkCalls).toHaveLength(1);
    expect(second.runs[0].status).toBe("not_needed");
  } else {
    const credits = await pool.query(
      "SELECT reference_id, amount_cents::int AS cents FROM dropship.dropship_wallet_ledger WHERE vendor_id=$1",
      [vendorId],
    );
    expect(credits.rows).toEqual([{ reference_id: "pi_synthetic_" + vendorId + "_1", cents: 10000 }]);
  }
});

function shopifyCancellation(vendorId: number, storeConnectionId: number) {
  const credentials = {
    async loadForStoreConnection() {
      return {
        vendorId, storeConnectionId, platform: "shopify" as const, status: "connected",
        shopDomain: "seller.invalid", externalAccountId: "seller.invalid", externalDisplayName: "Fixture",
        providerEnvironment: null, externalAccountIdentityScheme: null, externalAccountVerifiedAt: null,
        accessToken: "synthetic", accessTokenRef: "fixture", accessTokenExpiresAt: null,
        refreshToken: null, refreshTokenRef: null, refreshTokenExpiresAt: null, config: {},
      };
    },
    async replaceTokens(): Promise<never> { throw new Error("Unexpected refresh"); },
  };
  // An accepted background job has no final outcome yet. Never contact a store.
  const transport = vi.fn(async () => Response.json({
    data: { orderCancel: { job: { id: "gid://shopify/Job/42", done: false }, userErrors: [] } },
  }));
  const provider = new ShopifyDropshipOrderCancellationProvider(credentials, transport, { now: () => NOW });
  return { provider, transport };
}

it("C05.shopify never treats an unfinished Shopify job as cancellation confirmation", async () => {
  const { provider, transport } = shopifyCancellation(1, 2);
  const confirmClaim = vi.fn(async () => undefined);
  const result = await provider.cancelOrder({
    vendorId: 1, storeConnectionId: 2, intakeId: 3, platform: "shopify", externalOrderId: "4567",
    externalOrderNumber: null, sourceOrderId: null, orderedAt: null,
    reason: "payment_hold_expired", idempotencyKey: "fixture-background-job",
  }, confirmClaim);
  expect(confirmClaim).toHaveBeenCalledTimes(1);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(confirmClaim.mock.invocationCallOrder[0]).toBeLessThan(transport.mock.invocationCallOrder[0]);
  expect(["pending", "unconfirmed", "unknown"]).toContain(result.status);
});

// Expire an isolated synthetic hold and run the same cancellation sweep twice.
// The raw order contains a second item with no listing for this seller.
it.each(["ebay", "shopify"] as const)("C02.%s never sends a mixed order to the provider", async platform => {
  const { vendorId, storeId } = await createSeededVendor("mixed-" + platform);
  const orderId = platform === "shopify" ? "9876" : "44-44444-44444";
  const raw = platform === "ebay"
    ? { lineItems: [{ lineItemId: "1", legacyItemId: "1234", quantity: 1 },
                    { lineItemId: "2", legacyItemId: "9999", quantity: 1 }] }
    : { line_items: [{ id: 1, product_id: 1234, quantity: 1 }, { id: 2, product_id: 9999, quantity: 1 }] };
  await pool.query(`
    UPDATE dropship.dropship_store_connections
    SET platform = $2, setup_status = 'ready', access_token_ref = 'fixture', refresh_token_ref = 'fixture'
    WHERE id = $1`, [storeId, platform]);
  await pool.query(`
    INSERT INTO dropship.dropship_vendor_listings
      (vendor_id, store_connection_id, product_variant_id, platform, external_listing_id, status)
    VALUES ($1, $2, $3, $4, '1234', 'active')`, [vendorId, storeId, variantId, platform]);
  const held = await pool.query<{ id: number }>(`
    INSERT INTO dropship.dropship_order_intake
      (channel_id, vendor_id, store_connection_id, platform, external_order_id, status,
       payment_hold_expires_at, raw_payload, normalized_payload, updated_at)
    VALUES ($1, $2, $3, $4, $5, 'payment_hold', $6, $7::jsonb, '{"lines":[]}'::jsonb, $6)
    RETURNING id`, [channelId, vendorId, storeId, platform, orderId, NOW, JSON.stringify(raw)]);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const clock = { now: () => NOW };
  const expiry = new DropshipPaymentHoldExpirationService({
    repository: new PgDropshipPaymentHoldExpirationRepository(pool), logger, clock,
  });
  const cancelOrder = vi.fn(async () => ({
    status: "cancelled" as const, externalCancellationId: "synthetic", rawResult: {},
  }));
  const shopify = shopifyCancellation(vendorId, storeId);
  const sweep = new DropshipOrderCancellationService({
    repository: new PgDropshipOrderCancellationRepository(pool), logger, clock,
    marketplaceCancellation: platform === "shopify" ? shopify.provider : { cancelOrder },
  });
  const input = { workerId: "mixed-fixture" };
  const expired = await expiry.expireExpiredPaymentHolds(input);
  expect(expired.expired.map(entry => entry.intakeId)).toContain(held.rows[0].id);
  await sweep.processPendingCancellations(input);
  await sweep.processPendingCancellations(input);
  expect.soft(cancelOrder).not.toHaveBeenCalled();
  expect.soft(shopify.transport).not.toHaveBeenCalled();
  const intake = await pool.query("SELECT status FROM dropship.dropship_order_intake WHERE id = $1", [held.rows[0].id]);
  expect(intake.rows).toEqual([{ status: "exception" }]);
});
