import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { config } from "dotenv";
import express from "express";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DropshipWalletService,
  type DropshipWalletFundingProvider,
} from "../../application/dropship-wallet-service";
import { DropshipReturnService } from "../../application/dropship-return-service";
import type { DropshipNoInspectionReviewService } from "../../application/dropship-no-inspection-review-service";
import { DropshipReturnPolicyService } from "../../application/dropship-return-policy-service";
import type { DropshipVendorProvisioningService } from "../../application/dropship-vendor-provisioning-service";
import { PgDropshipWalletRepository } from "../../infrastructure/dropship-wallet.repository";
import { PgDropshipUsdcDepositRepository } from "../../infrastructure/dropship-usdc-deposit.repository";
import { PgDropshipNoInspectionReviewRepository } from "../../infrastructure/dropship-no-inspection-review.repository";
import { postMarketplaceCancelRefundWithClient } from "../../infrastructure/dropship-marketplace-order-cancel.repository";
import { PgDropshipReturnRepository } from "../../infrastructure/dropship-return.repository";
import { PgDropshipReturnPolicyRepository } from "../../infrastructure/dropship-return-policy.repository";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));
config({ path: resolve(process.cwd(), ".env.test") });

const TEST_DB_URL = process.env.ECHELON_TEST_DATABASE_URL;
const DISPOSABLE = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const describeWithDb = TEST_DB_URL && DISPOSABLE ? describe : describe.skip;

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

function silentLogger() {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function fakeProvisioning(vendorId: number, memberId: string): DropshipVendorProvisioningService {
  return {
    provisionForMember: async () => ({
      created: false,
      vendor: {
        vendorId,
        memberId,
        currentSubscriptionId: `sub-${memberId}`,
        currentPlanId: "ops",
        businessName: `Vendor ${vendorId}`,
        contactName: `Vendor ${vendorId}`,
        email: `vendor-${vendorId}@cardshellz.test`,
        phone: null,
        status: "active",
        entitlementStatus: "active",
        entitlementCheckedAt: NOW,
        membershipGraceEndsAt: null,
        includedStoreConnections: 1,
        standingReason: null,
        pausedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    }),
  } as unknown as DropshipVendorProvisioningService;
}

describeWithDb.sequential("Dropship Batch 1 Financial Fences (PostgreSQL 17)", () => {
  let pool: pg.Pool;
  let channelId: number;
  let variantId: number;

  beforeAll(async () => {
    if (!TEST_DB_URL || !DISPOSABLE || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(TEST_DB_URL)) {
      throw new Error("Batch 1 financial fence tests require an explicitly disposable PostgreSQL database.");
    }
    pool = new pg.Pool({
      connectionString: TEST_DB_URL,
      max: 8,
      ssl: /localhost|127\.0\.0\.1/.test(TEST_DB_URL) ? false : { rejectUnauthorized: false },
    });

    await pool.query(`
      CREATE SCHEMA IF NOT EXISTS membership;
      CREATE SCHEMA IF NOT EXISTS catalog;
      CREATE SCHEMA IF NOT EXISTS channels;
      CREATE SCHEMA IF NOT EXISTS warehouse;
      CREATE SCHEMA IF NOT EXISTS wms;
      CREATE SCHEMA IF NOT EXISTS oms;

      CREATE TABLE IF NOT EXISTS membership.members (
        id varchar PRIMARY KEY,
        email text
      );
      CREATE TABLE IF NOT EXISTS membership.plans (
        id varchar PRIMARY KEY,
        name text,
        includes_dropship boolean
      );
      CREATE TABLE IF NOT EXISTS membership.member_subscriptions (
        id varchar PRIMARY KEY,
        member_id varchar REFERENCES membership.members(id),
        plan_id varchar REFERENCES membership.plans(id),
        status text
      );
      CREATE TABLE IF NOT EXISTS catalog.product_lines (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        code varchar(50) UNIQUE NOT NULL,
        name varchar(100) NOT NULL
      );
      CREATE TABLE IF NOT EXISTS catalog.products (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        sku varchar(100),
        name text NOT NULL,
        category varchar(100),
        is_active boolean NOT NULL DEFAULT true,
        inventory_tracking_default boolean NOT NULL DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS catalog.product_variants (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        product_id integer NOT NULL REFERENCES catalog.products(id),
        sku varchar(100),
        name text NOT NULL,
        units_per_variant integer NOT NULL DEFAULT 1,
        is_active boolean NOT NULL DEFAULT true,
        inventory_tracking_override boolean
      );
      CREATE TABLE IF NOT EXISTS channels.channels (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        name varchar(100) NOT NULL,
        type varchar(20) NOT NULL DEFAULT 'internal',
        provider varchar(30) NOT NULL,
        status varchar(20) NOT NULL DEFAULT 'pending_setup',
        is_default integer NOT NULL DEFAULT 0,
        priority integer NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS warehouse.warehouses (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        code varchar(20) UNIQUE NOT NULL,
        name varchar(200) NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wms.orders (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        oms_fulfillment_order_id varchar(128),
        warehouse_status varchar(40) NOT NULL DEFAULT 'ready'
      );
      CREATE TABLE IF NOT EXISTS wms.outbound_shipments (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        order_id integer NOT NULL REFERENCES wms.orders(id),
        status varchar(40) NOT NULL DEFAULT 'planned',
        carrier varchar(100),
        tracking_number varchar(200),
        shipped_at timestamptz,
        carrier_cost_cents integer NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS wms.outbound_shipment_items (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        shipment_id integer NOT NULL REFERENCES wms.outbound_shipments(id),
        product_variant_id integer,
        qty integer NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS oms.oms_orders (
        id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        channel_id integer NOT NULL REFERENCES channels.channels(id),
        external_order_id varchar(100) NOT NULL,
        status varchar(30) NOT NULL DEFAULT 'pending'
      );
      CREATE TABLE IF NOT EXISTS oms.oms_order_lines (
        id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        order_id bigint NOT NULL REFERENCES oms.oms_orders(id),
        external_line_item_id varchar(128),
        product_variant_id integer
      );
      CREATE TABLE IF NOT EXISTS wms.order_items (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        order_id integer NOT NULL REFERENCES wms.orders(id),
        oms_order_line_id bigint,
        source_item_id varchar(128),
        requires_shipping integer NOT NULL DEFAULT 1
      );
      CREATE SCHEMA IF NOT EXISTS returns;
      CREATE TABLE IF NOT EXISTS returns.return_cases (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        oms_order_id bigint,
        case_status varchar(40) NOT NULL DEFAULT 'open',
        approval_status varchar(40) NOT NULL DEFAULT 'pending',
        source_provider varchar(40),
        source_event_type varchar(80),
        source_event_id varchar(255)
      );
      CREATE TABLE IF NOT EXISTS returns.return_case_items (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        return_case_id integer NOT NULL REFERENCES returns.return_cases(id),
        oms_order_line_id bigint,
        wms_order_item_id integer,
        external_line_item_id varchar(128),
        quantity integer NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS returns.customer_return_claimed_quantities (
        wms_order_item_id integer PRIMARY KEY,
        claimed_quantity integer NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS returns.return_case_vendor_settlements (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        return_case_id integer NOT NULL REFERENCES returns.return_cases(id),
        gross_credit_cents bigint NOT NULL DEFAULT 0
      );
    `);

    for (const file of MIGRATIONS) {
      await pool.query(readFileSync(resolve(process.cwd(), "migrations", file), "utf8"));
    }

    const ch = await pool.query<{ id: number }>(
      `INSERT INTO channels.channels (name, provider) VALUES ('Dropship eBay', 'ebay') RETURNING id`,
    );
    channelId = ch.rows[0]!.id;

    const prod = await pool.query<{ id: number }>(
      `INSERT INTO catalog.products (sku, name) VALUES ('TOP-35PT', '35pt Toploader') RETURNING id`,
    );
    const pv = await pool.query<{ id: number }>(
      `INSERT INTO catalog.product_variants (product_id, sku, name) VALUES ($1, 'TOP-35PT-PK', '35pt Toploader Pack') RETURNING id`,
      [prod.rows[0]!.id],
    );
    variantId = pv.rows[0]!.id;
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
  });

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

  async function reserveReload(tag: string) {
    const { vendorId, memberId } = await createSeededVendor(tag);
    const repository = new PgDropshipWalletRepository(pool);
    await repository.getOrCreateWalletAccount({ vendorId, currency: "USD", now: NOW });
    const providerCustomerId = `cus_${tag}`;
    const providerPaymentMethodId = `pm_${tag}`;
    const { fundingMethod } = await repository.upsertFundingMethod({
      vendorId, rail: "stripe_card", status: "active", providerCustomerId, providerPaymentMethodId,
      usdcWalletAddress: null, displayLabel: "Test card", isDefault: true, metadata: {}, updatedAt: NOW,
    });
    const fundingMethodId = fundingMethod.fundingMethodId;
    const service = new DropshipWalletService({
      repository, vendorProvisioning: fakeProvisioning(vendorId, memberId),
      clock: { now: () => NOW }, logger: silentLogger(),
    });
    await pool.query(`
      INSERT INTO dropship.dropship_auto_reload_settings
        (vendor_id, funding_method_id, enabled, minimum_balance_cents, max_single_reload_cents, acknowledged_card_fee_bps, acknowledged_at)
      VALUES ($1,$2,true,10000,12000,300,$3)
      ON CONFLICT (vendor_id) DO UPDATE SET funding_method_id = $2, enabled = true, minimum_balance_cents = 10000,
        max_single_reload_cents = 12000, acknowledged_card_fee_bps = 300, acknowledged_at = $3
    `, [vendorId, fundingMethodId, NOW]);
    const { autoReload: authorization } = await repository.getOverview({ vendorId, ledgerLimit: 1, now: NOW });
    if (!authorization) throw new Error("Missing authorization fixture");
    const request = {
      vendorId, authorization, fundingMethodId, rail: "stripe_card" as const, currency: "USD",
      providerCustomerId, providerPaymentMethodId, reason: "minimum_balance" as const,
      cardFeeBps: 300, intakeId: null, requiredBalanceCents: null,
      stripeIdempotencyKey: `original-${tag}`, now: NOW,
      decideReload: () => ({
        outcome: "reload" as const, creditAmountCents: 10000, cardFeeCents: 300, chargedAmountCents: 10300, refill: null,
      }),
    };
    const claim = await repository.claimAutoReloadAttempt(request);
    if (claim.outcome !== "claimed") throw new Error("Missing initial reload reservation");
    const intent = `pi_${tag}`;
    const credit = {
      vendorId, fundingMethodId, autoReloadAttemptId: claim.attemptId,
      rail: "stripe_card", currency: "USD", amountCents: 10000,
      cardFee: { feeCents: 300, feeBps: 300, chargedCents: 10300 },
      referenceType: "stripe_payment_intent", referenceId: intent,
      idempotencyKey: `stripe-funding:${intent}`, status: "settled",
    };
    const failure = {
      vendorId, attemptId: claim.attemptId, claimedAt: NOW, now: NOW, declined: false,
      failureCode: "DROPSHIP_STRIPE_UNREACHABLE", payment: null, providerPaymentIntentId: null,
    };
    return { request, repository, service, claim, credit, failure };
  }

  it("never reserves a stale decision after a vendor disables auto-reload", async () => {
    const { repository, request } = await reserveReload("changed");
    await pool.query("UPDATE dropship.dropship_auto_reload_settings SET enabled = false WHERE vendor_id = $1", [request.vendorId]);
    expect(await repository.claimAutoReloadAttempt({
      ...request, now: new Date(NOW.getTime() + 60 * 60_000),
    })).toEqual({ outcome: "skipped", skipReason: "auto_reload_authorization_changed" });
  });

  it("keeps a crashed reservation across restarts and reclaims it once under the same request", async () => {
    const { request, claim } = await reserveReload("reclaim");
    const restarted = new PgDropshipWalletRepository(pool);
    const retry = { ...request, now: new Date(NOW.getTime() + 60 * 60_000) };
    for (const changed of [
      { stripeIdempotencyKey: "other-order" }, { cardFeeBps: 301 }, { intakeId: 13 },
      { now: new Date(NOW.getTime() + 24 * 60 * 60_000) },
    ]) {
      await expect(restarted.claimAutoReloadAttempt({ ...retry, ...changed })).rejects.toMatchObject({
        code: "DROPSHIP_AUTO_RELOAD_RECONCILIATION_REQUIRED",
      });
    }
    const results = await Promise.all([restarted.claimAutoReloadAttempt(retry), restarted.claimAutoReloadAttempt(retry)]);
    expect(results.filter(result => result.outcome === "claimed")).toEqual([claim]);
    expect(results.filter(result => result.outcome === "skipped")).toHaveLength(1);
  });

  function reloadFailure(fixture: Awaited<ReturnType<typeof reserveReload>>) {
    const { request, credit, claim } = fixture;
    return {
      vendorId: credit.vendorId, fundingMethodId: credit.fundingMethodId, rail: credit.rail,
      provider: "stripe", providerEventId: `evt_failed_${credit.referenceId}`,
      providerPaymentIntentId: credit.referenceId, amountCents: credit.cardFee.chargedCents,
      currency: credit.currency, autoReload: true, autoReloadAttemptId: claim.attemptId,
      autoReloadReason: request.reason, idempotencyKey: `failed:${credit.referenceId}`,
    };
  }

  it("fences early auto-reload failures, duplicate events and stale workers without posting funds", async () => {
    const fixture = await reserveReload("failedfirst");
    const { service, repository, credit, failure, request, claim } = fixture;
    const event = reloadFailure(fixture);
    await expect(service.recordWalletFundingFailure({ ...event, amountCents: 1 })).rejects.toMatchObject({
      code: "DROPSHIP_AUTO_RELOAD_FAILURE_CONFLICT",
    });
    await Promise.all([service.recordWalletFundingFailure(event), service.recordWalletFundingFailure(event)]);
    await repository.failAutoReloadAttempt(failure);
    for (const status of ["pending", "settled"]) {
      await expect(service.creditFunding({ ...credit, status })).rejects.toMatchObject({
        code: "DROPSHIP_AUTO_RELOAD_FAILURE_RECORDED",
      });
    }
    const { rows } = await pool.query(
      `SELECT a.status, a.wallet_ledger_id, a.provider_payment_intent_id,
        w.available_balance_cents::int AS balance, w.pending_balance_cents::int AS pending,
        (SELECT count(*)::int FROM dropship.dropship_audit_events e
          WHERE e.entity_type = 'stripe_payment_intent' AND e.entity_id = a.provider_payment_intent_id
          AND e.event_type = 'wallet_auto_reload_provider_failed') AS markers
       FROM dropship.dropship_auto_reload_attempts a
       JOIN dropship.dropship_wallet_accounts w ON w.vendor_id = a.vendor_id WHERE a.id = $1`,
      [claim.attemptId],
    );
    expect(rows).toEqual([{
      status: "failed", wallet_ledger_id: null, provider_payment_intent_id: credit.referenceId,
      balance: 0, pending: 0, markers: 1,
    }]);
    const next = await repository.claimAutoReloadAttempt({ ...request, stripeIdempotencyKey: "independent-after-failure" });
    expect(next.outcome).toBe("claimed");
  });

  it("a racing payment failure or a failure after pending credit leaves no spendable balance", async () => {
    for (const race of [false, true]) {
      const fixture = await reserveReload(race ? "racingfailure" : "pendingfailure");
      const { service, credit } = fixture;
      const event = reloadFailure(fixture);
      const pending = service.creditFunding({ ...credit, status: "pending" });
      if (!race) await pending;
      const [posted, failure] = await Promise.allSettled([pending, service.recordWalletFundingFailure(event)]);
      expect(failure.status).toBe("fulfilled");
      if (posted.status === "rejected") expect(posted.reason).toMatchObject({ code: "DROPSHIP_AUTO_RELOAD_FAILURE_RECORDED" });
      await expect(service.creditFunding(credit)).rejects.toMatchObject({ code: "DROPSHIP_AUTO_RELOAD_FAILURE_RECORDED" });
      const { rows } = await pool.query(
        `SELECT available_balance_cents, pending_balance_cents FROM dropship.dropship_wallet_accounts WHERE vendor_id = $1`,
        [credit.vendorId],
      );
      expect(rows).toEqual([{ available_balance_cents: "0", pending_balance_cents: "0" }]);
    }
  });

  it("blocks a legacy auto-reload failure by intent even without an attempt ID", async () => {
    const fixture = await reserveReload("legacyfailed");
    await fixture.service.recordWalletFundingFailure({ ...reloadFailure(fixture), autoReloadAttemptId: undefined });
    await expect(fixture.service.creditFunding({ ...fixture.credit, autoReloadAttemptId: undefined }))
      .rejects.toMatchObject({ code: "DROPSHIP_AUTO_RELOAD_FAILURE_RECORDED" });
  });

  it("posts a delayed webhook once, rolls back a conflicting credit and ignores a late worker error", async () => {
    const { repository, service, credit, failure, claim } = await reserveReload("delayed");
    const mismatch = { ...credit, referenceId: "pi_wrong", idempotencyKey: "stripe-funding:pi_wrong" };
    await repository.failAutoReloadAttempt(failure);
    await expect(service.creditFunding({ ...credit, amountCents: 9900, cardFee: undefined })).rejects.toMatchObject({
      code: "DROPSHIP_AUTO_RELOAD_CREDIT_CONFLICT",
    });
    const results = await Promise.all([service.creditFunding(credit), service.creditFunding(credit)]);
    expect(results.filter(result => !result.idempotentReplay)).toHaveLength(1);
    await expect(service.creditFunding(mismatch)).rejects.toMatchObject({ code: "DROPSHIP_AUTO_RELOAD_CREDIT_CONFLICT" });
    await repository.failAutoReloadAttempt(failure);
    const { rows } = await pool.query(
      `SELECT a.status, a.failure_code, a.provider_payment_intent_id, w.available_balance_cents::int AS balance
       FROM dropship.dropship_auto_reload_attempts a
       JOIN dropship.dropship_wallet_accounts w ON w.vendor_id = a.vendor_id
       JOIN dropship.dropship_wallet_ledger l ON l.id = a.wallet_ledger_id
       WHERE a.id = $1`, [claim.attemptId],
    );
    expect(rows).toEqual([{
      status: "succeeded", failure_code: null, provider_payment_intent_id: credit.referenceId, balance: 10000,
    }]);
  });

  it("blocks replacement of a historical stale expiry and permits an independent charge after a decline", async () => {
    const { repository, request, claim } = await reserveReload("historical");
    const next = { ...request, stripeIdempotencyKey: "historical-next" };
    await pool.query(
      `UPDATE dropship.dropship_auto_reload_attempts SET status = 'failed', failure_code = 'STALE_IN_FLIGHT_EXPIRED'
       WHERE id = $1`, [claim.attemptId],
    );
    await expect(repository.claimAutoReloadAttempt(next)).rejects.toMatchObject({
      code: "DROPSHIP_AUTO_RELOAD_RECONCILIATION_REQUIRED",
    });
    await pool.query(
      `UPDATE dropship.dropship_auto_reload_attempts SET failure_code = 'DROPSHIP_STRIPE_CARD_DECLINED'
       WHERE id = $1`, [claim.attemptId],
    );
    expect(await repository.claimAutoReloadAttempt(request)).toMatchObject({ outcome: "skipped" });
    expect(await repository.claimAutoReloadAttempt(next)).toMatchObject({ outcome: "claimed" });
  });

  it("enforces single-flight off-session Stripe auto-reload under 3-way concurrent load (DRP-R06)", async () => {
    const { vendorId, memberId } = await createSeededVendor("autoreload");
    const walletRepo = new PgDropshipWalletRepository(pool);
    await walletRepo.getOrCreateWalletAccount({ vendorId, currency: "USD", now: NOW });
    const fm = await walletRepo.upsertFundingMethod({
      vendorId,
      rail: "stripe_ach",
      status: "active",
      providerCustomerId: "cus_reload_1",
      providerPaymentMethodId: "pm_ach_reload_1",
      usdcWalletAddress: null,
      displayLabel: "Chase •••• 1111",
      isDefault: true,
      metadata: { provider: "stripe" },
      updatedAt: NOW,
    });
    await pool.query(
      `INSERT INTO dropship.dropship_auto_reload_settings
        (vendor_id, funding_method_id, enabled, minimum_balance_cents, top_up_amount_cents,
         max_single_reload_cents, payment_hold_timeout_minutes, created_at, updated_at)
       VALUES ($1, $2, true, 10000, 15000, 20000, 1440, $3, $3)
       ON CONFLICT (vendor_id) DO UPDATE
       SET funding_method_id = EXCLUDED.funding_method_id,
           enabled = true,
           minimum_balance_cents = 10000,
           top_up_amount_cents = 15000,
           max_single_reload_cents = 20000`,
      [vendorId, fm.fundingMethod.fundingMethodId, NOW],
    );

    let stripeCalls = 0;
    const provider: DropshipWalletFundingProvider = {
      readRailAvailability: async () => ({ outcome: "read", accountId: "acct_1", cardPayments: "active", achPayments: "active", reason: null }),
      detachPaymentMethod: async () => ({ outcome: "detached" }),
      createStripeSetupSession: async () => { throw new Error("unused"); },
      createStripeWalletFundingSession: async () => { throw new Error("unused"); },
      readWalletCheckout: async () => { throw new Error("unused"); },
      readBankBalance: async () => ({ status: "failed", reason: "unused" }),
      createStripeAutoReloadPaymentIntent: async (req) => {
        stripeCalls += 1;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 60));
        return {
          providerPaymentIntentId: `pi_singleflight_${stripeCalls}`,
          status: "pending",
          amountCents: req.amountCents,
          currency: "USD",
          externalTransactionId: null,
        };
      },
    };

    const service = new DropshipWalletService({
      vendorProvisioning: fakeProvisioning(vendorId, memberId),
      repository: walletRepo,
      fundingProvider: provider,
      clock: { now: () => NOW },
      logger: silentLogger(),
    });

    const outcomes = await Promise.all([
      service.handleAutoReload({ vendorId, reason: "minimum_balance", idempotencyKey: "race-reload-1" }),
      service.handleAutoReload({ vendorId, reason: "minimum_balance", idempotencyKey: "race-reload-2" }),
      service.handleAutoReload({ vendorId, reason: "minimum_balance", idempotencyKey: "race-reload-3" }),
    ]);

    expect(stripeCalls).toBe(1);
    const created = outcomes.filter((o) => o.outcome === "funding_created");
    const skipped = outcomes.filter((o) => o.outcome === "skipped");
    expect(created).toHaveLength(1);
    expect(skipped).toHaveLength(2);
    for (const s of skipped) {
      expect(["auto_reload_already_in_flight", "balance_already_sufficient"]).toContain(s.skipReason);
    }

    const attempts = await pool.query<{ status: string; provider_payment_intent_id: string }>(
      `SELECT status, provider_payment_intent_id FROM dropship.dropship_auto_reload_attempts WHERE vendor_id = $1`,
      [vendorId],
    );
    expect(attempts.rows).toEqual([
      { status: "processing", provider_payment_intent_id: "pi_singleflight_1" },
    ]);
  });

  it("prevents admin + watcher USDC double-credit, links deposit_address_id for custody, and accrues 1% rewards (DRP-R06)", async () => {
    const { vendorId, memberId } = await createSeededVendor("usdc");
    const walletRepo = new PgDropshipWalletRepository(pool);
    const usdcDepositRepo = new PgDropshipUsdcDepositRepository(pool);
    const depositAddress = "0x1111111111111111111111111111111111111111";
    const assigned = await usdcDepositRepo.assignDepositAddress({
      vendorId,
      chainId: 8453,
      keyFingerprint: "deadbeef",
      derive: (derivationIndex) => ({
        derivationIndex,
        address: depositAddress,
        checksumAddress: "0x1111111111111111111111111111111111111111",
        keyFingerprint: "deadbeef",
      }),
      assignedAt: NOW,
    });

    const service = new DropshipWalletService({
      vendorProvisioning: fakeProvisioning(vendorId, memberId),
      repository: walletRepo,
      usdcDepositAddressLookup: async () => depositAddress,
      clock: { now: () => NOW },
      logger: silentLogger(),
    });

    const txHashUpper = "0xABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789";
    // $100.00 + 456 atomic dust = 100_000_456 atomic units
    const manualCredit = await service.creditConfirmedUsdcFunding({
      vendorId,
      amountCents: 10_000,
      currency: "USD",
      amountAtomicUnits: "100000456",
      chainId: 8453,
      transactionHash: txHashUpper,
      fromAddress: "0x2222222222222222222222222222222222222222",
      toAddress: depositAddress,
      confirmations: 12,
      idempotencyKey: "admin-usdc-1",
      actor: { actorType: "admin", actorId: "admin-1" },
    });

    expect(manualCredit.idempotentReplay).toBe(false);
    expect(manualCredit.account.availableBalanceCents).toBe(10_000);
    // 1% USDC rewards = 100 cents
    expect(manualCredit.account.rewardsBalanceCents).toBe(100);
    expect(manualCredit.usdcLedgerEntry.depositAddressId).toBe(assigned.address.depositAddressId);
    expect(manualCredit.usdcLedgerEntry.dustAtomicUnits).toBe("456");

    // Chain watcher later scans the same tx with logIndex = 0 -> idempotent replay, NO second credit!
    const watcherReplay = await walletRepo.observeUsdcDeposit({
      vendorId,
      depositAddressId: assigned.address.depositAddressId,
      transfer: {
        chainId: 8453,
        tokenAddress: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        transactionHash: txHashUpper.toLowerCase(),
        logIndex: 0,
        blockNumber: 1_000,
        blockHash: "0x3333333333333333333333333333333333333333333333333333333333333333",
        fromAddress: "0x2222222222222222222222222222222222222222",
        toAddress: depositAddress,
        amountAtomicUnits: "100000456",
      },
      amountCents: 10_000,
      dustAtomicUnits: "456",
      confirmations: 12,
      status: "settled",
      currency: "USD",
      requestHash: "watcher-hash-1",
      occurredAt: NOW,
    });

    expect(watcherReplay.idempotentReplay).toBe(true);
    expect(watcherReplay.account.availableBalanceCents).toBe(10_000);
    expect(watcherReplay.account.rewardsBalanceCents).toBe(100);

    // Custody expectation includes the manually confirmed deposit!
    const expectations = await usdcDepositRepo.listCustodyExpectations({ chainId: 8453 });
    const ourExpectation = expectations.find((e) => e.vendorId === vendorId);
    expect(ourExpectation).toMatchObject({
      expectedAtomicUnits: "100000456",
      creditedCents: 10_000,
      observationCount: 1,
    });

    // Reverse order: watcher observes a pending tx first -> manual credit without logIndex is rejected (409)
    const pendingTxHash = "0x9999999999999999999999999999999999999999999999999999999999999999";
    await walletRepo.observeUsdcDeposit({
      vendorId,
      depositAddressId: assigned.address.depositAddressId,
      transfer: {
        chainId: 8453,
        tokenAddress: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        transactionHash: pendingTxHash,
        logIndex: 2,
        blockNumber: 1_010,
        blockHash: "0x4444444444444444444444444444444444444444444444444444444444444444",
        fromAddress: "0x2222222222222222222222222222222222222222",
        toAddress: depositAddress,
        amountAtomicUnits: "50000000",
      },
      amountCents: 5_000,
      dustAtomicUnits: "0",
      confirmations: 6,
      status: "pending",
      currency: "USD",
      requestHash: "watcher-hash-2",
      occurredAt: NOW,
    });

    await expect(
      service.creditConfirmedUsdcFunding({
        vendorId,
        amountCents: 5_000,
        currency: "USD",
        amountAtomicUnits: "50000000",
        chainId: 8453,
        transactionHash: pendingTxHash,
        fromAddress: "0x2222222222222222222222222222222222222222",
        toAddress: depositAddress,
        confirmations: 6,
        idempotencyKey: "admin-usdc-duplicate-pending",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_USDC_TRANSACTION_CONFLICT" });
  });

  it("accrues ACH rewards under concurrent pending+settled webhooks, reverses late post-settled ACH failures, and deduplicates Stripe webhook inbox (DRP-R06, DRP-R08)", async () => {
    const { vendorId, memberId } = await createSeededVendor("ach-race");
    const walletRepo = new PgDropshipWalletRepository(pool);
    const fm = await walletRepo.upsertFundingMethod({
      vendorId,
      rail: "stripe_ach",
      status: "active",
      providerCustomerId: "cus_ach_race",
      providerPaymentMethodId: "pm_ach_race",
      usdcWalletAddress: null,
      displayLabel: "Bank •••• 2222",
      isDefault: true,
      metadata: { provider: "stripe" },
      updatedAt: NOW,
    });

    const service = new DropshipWalletService({
      vendorProvisioning: fakeProvisioning(vendorId, memberId),
      repository: walletRepo,
      clock: { now: () => NOW },
      logger: silentLogger(),
    });

    const baseCredit = {
      vendorId,
      fundingMethodId: fm.fundingMethod.fundingMethodId,
      rail: "stripe_ach" as const,
      amountCents: 10_000,
      currency: "USD",
      referenceType: "stripe_payment_intent",
      referenceId: "pi_ach_race_1",
      idempotencyKey: "stripe-funding:pi_ach_race_1",
    };

    await Promise.all([
      service.creditFunding({ ...baseCredit, status: "pending" }),
      service.creditFunding({ ...baseCredit, status: "settled" }),
    ]);

    const afterSettle = await walletRepo.getOverview({ vendorId, ledgerLimit: 10, now: NOW });
    expect(afterSettle.account.availableBalanceCents).toBe(10_000);
    expect(afterSettle.account.pendingBalanceCents).toBe(0);
    // 1% ACH rewards must ALWAYS accrue even when pending and settled webhooks race!
    expect(afterSettle.account.rewardsBalanceCents).toBe(100);

    // Late ACH return arriving AFTER status === 'settled': reverses $100 cash + claws back $1 rewards + pauses vendor!
    const lateFailure = await service.recordWalletFundingFailure({
      vendorId,
      fundingMethodId: fm.fundingMethod.fundingMethodId,
      rail: "stripe_ach",
      amountCents: 10_000,
      currency: "USD",
      provider: "stripe",
      providerEventId: "evt_late_ach_fail",
      providerPaymentIntentId: "pi_ach_race_1",
      providerStatus: "requires_payment_method",
      failureCode: "ach_return",
      failureMessage: "Insufficient funds (R01)",
      autoReload: false,
      idempotencyKey: "stripe-funding-failed:pi_ach_race_1",
    });

    expect(lateFailure.pendingCreditVoided).toBe(true);
    expect(lateFailure.vendorPaused).toBe(true);
    const afterReversal = await walletRepo.getOverview({ vendorId, ledgerLimit: 10, now: NOW });
    expect(afterReversal.account.availableBalanceCents).toBe(0);
    expect(afterReversal.account.rewardsBalanceCents).toBe(0);

    // Replaying the same late failure webhook is a pure no-op
    const replayFailure = await service.recordWalletFundingFailure({
      vendorId,
      fundingMethodId: fm.fundingMethod.fundingMethodId,
      rail: "stripe_ach",
      amountCents: 10_000,
      currency: "USD",
      provider: "stripe",
      providerEventId: "evt_late_ach_fail",
      providerPaymentIntentId: "pi_ach_race_1",
      providerStatus: "requires_payment_method",
      failureCode: "ach_return",
      failureMessage: "Insufficient funds (R01)",
      autoReload: false,
      idempotencyKey: "stripe-funding-failed:pi_ach_race_1",
    });
    expect(replayFailure.pendingCreditVoided).toBe(false);

    // Durable Stripe webhook inbox lifecycle
    const firstClaim = await service.recordStripeWebhookInbox({
      providerEventId: "evt_inbox_1",
      eventType: "payment_intent.succeeded",
      actionKind: "wallet_funding_recorded",
      payload: { id: "evt_inbox_1" },
    });
    expect(firstClaim).toMatchObject({ alreadyProcessed: false, attempts: 1 });
    await service.markStripeWebhookProcessed({ providerEventId: "evt_inbox_1" });
    const replayClaim = await service.recordStripeWebhookInbox({
      providerEventId: "evt_inbox_1",
      eventType: "payment_intent.succeeded",
      actionKind: "wallet_funding_recorded",
      payload: { id: "evt_inbox_1" },
    });
    expect(replayClaim).toMatchObject({ alreadyProcessed: true, attempts: 1 });
  });

  it.each(["inspection-first", "stop-first", "concurrent", "rollback", "pool-first"] as const)(
    "serializes a 500-cent inspection and a 1200-cent stop (%s)", async (mode) => {
      const { vendorId, memberId, storeId } = await createSeededVendor("order-cap-" + mode);
      const oms = await pool.query(
        `INSERT INTO oms.oms_orders (channel_id, external_order_id, status) VALUES ($1,$2,'cancelled') RETURNING id`,
        [channelId, mode],
      );
      const omsId = oms.rows[0].id;
      const intake = await pool.query(
        `INSERT INTO dropship.dropship_order_intake
           (channel_id,vendor_id,store_connection_id,platform,external_order_id,status,oms_order_id,accepted_at)
         VALUES ($1,$2,$3,'ebay',$4,'accepted',$5,$6) RETURNING id`,
        [channelId, vendorId, storeId, mode, omsId, NOW],
      );
      const intakeId = intake.rows[0].id;
      await pool.query(
        `INSERT INTO dropship.dropship_order_economics_snapshots
           (intake_id,vendor_id,store_connection_id,member_id,oms_order_id,currency,retail_subtotal_cents,
            wholesale_subtotal_cents,shipping_cents,insurance_pool_cents,fees_cents,total_debit_cents,pricing_snapshot)
         VALUES ($1,$2,$3,$4,$5,'USD',1500,1000,200,0,0,1200,$6)`,
        [intakeId, vendorId, storeId, memberId, omsId, JSON.stringify({
          wholesale: { lines: [{ productVariantId: variantId, wholesaleUnitCostCents: 500, quantity: 2 }] },
        })],
      );
      const account = await new PgDropshipWalletRepository(pool).getOrCreateWalletAccount({ vendorId, currency: "USD", now: NOW });
      await pool.query(
        `INSERT INTO dropship.dropship_wallet_ledger
           (wallet_account_id,vendor_id,type,status,amount_cents,reference_type,reference_id,settled_at)
         VALUES ($1,$2,'order_debit','settled',-1200,'order_intake',$3,$4)`,
        [account.walletAccountId, vendorId, String(intakeId), NOW],
      );
      const rma = await pool.query(
        `INSERT INTO dropship.dropship_rmas (vendor_id,store_connection_id,intake_id,oms_order_id,status,
          reason_code,fault_category,return_window_days,requested_at,received_at,updated_at,idempotency_key,request_hash)
         VALUES ($1,$2,$3,$4,'inspecting','damaged','vendor',30,$5,$5,$5,$6,$7) RETURNING id`,
        [vendorId, storeId, intakeId, omsId, NOW, "rma-" + mode, "a".repeat(64)],
      );
      const rmaId = rma.rows[0].id;
      const item = await pool.query(
        `INSERT INTO dropship.dropship_rma_items (rma_id,product_variant_id,source,order_line_index,
           external_line_item_id,quantity,status,created_at) VALUES ($1,$2,'order',0,'L1',1,'requested',$3) RETURNING id`,
        [rmaId, variantId, NOW],
      );
      const inspect = () => new PgDropshipReturnRepository(pool).processInspection({
        rmaId, outcome: "approved", faultCategory: "vendor", notes: "Fixture", photos: [],
        creditCents: 500, feeCents: 0, idempotencyKey: "inspect-" + mode, requestHash: "b".repeat(64),
        settlement: {
          creditLedgerType: "return_credit",
          breakdown: { originalShippingCreditCents: mode === "pool-first" ? 101 : 0 },
          computed: null, policyVersionId: null, overrideReason: "Fixture",
        },
        items: [{ rmaItemId: item.rows[0].id, status: "approved", finalCreditCents: 500, feeCents: 0 }],
        actor: { actorType: "admin", actorId: "tester" }, now: NOW,
      });
      const stop = async (rollback = false) => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const result = await postMarketplaceCancelRefundWithClient(client, { vendorId, intakeId, at: NOW });
          await client.query(rollback ? "ROLLBACK" : "COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      };
      const conflict = { code: "DROPSHIP_RETURN_CREDIT_EXCEEDS_ORDER_DEBIT" };
      if (mode === "pool-first") {
        const reviewRepo = new PgDropshipNoInspectionReviewRepository(pool);
        const review = await pool.query(
          `INSERT INTO dropship.dropship_rmas (vendor_id,store_connection_id,intake_id,oms_order_id,status,
             reason_code,fault_category,return_window_days,requested_at,received_at,updated_at,idempotency_key,request_hash)
           VALUES ($1,$2,$3,$4,'no_inspection_review','damaged','carrier',30,$5,$5,$5,'pool-first',$6) RETURNING id`,
          [vendorId, storeId, intakeId, omsId, NOW, "c".repeat(64)],
        );
        const reviewId = review.rows[0].id;
        await pool.query(
          `INSERT INTO dropship.dropship_rma_items (rma_id,product_variant_id,source,order_line_index,
             external_line_item_id,quantity,status,created_at) VALUES ($1,$2,'order',0,'L1',1,'requested',$3)`,
          [reviewId, variantId, NOW],
        );
        expect(await reviewRepo.getPoolCreditBasis({ rmaId: reviewId })).toMatchObject({
          wholesaleProductCents: 500, allocatedShippingCents: 100,
        });
        await reviewRepo.approveReview({
          rmaId: reviewId, vendorId, creditCents: 600, allocatedShippingCents: 100, currency: "USD",
          reason: "Fixture", policyVersionId: null, idempotencyKey: "approve-pool-first", requestHash: "d".repeat(64),
          actor: { actorType: "admin", actorId: "tester" }, now: NOW,
        });
        // 600 + 500 fits the gross limit. 100 + 101 exceeds the shipping limit alone.
        await expect(inspect()).rejects.toMatchObject(conflict);
        expect(await stop()).toMatchObject({ cashCents: 600 });
      } else if (mode === "concurrent") {
        const [credit, refund] = await Promise.allSettled([inspect(), stop()]);
        if (credit.status === "rejected") expect(credit.reason).toMatchObject(conflict);
        expect(refund).toMatchObject({ status: "fulfilled", value: { cashCents: credit.status === "fulfilled" ? 700 : 1200 } });
      } else if (mode === "stop-first") {
        expect(await stop()).toMatchObject({ cashCents: 1200 });
        await expect(inspect()).rejects.toMatchObject(conflict);
      } else {
        if (mode === "rollback") expect(await stop(true)).toMatchObject({ cashCents: 1200 });
        await inspect();
        expect(await stop()).toMatchObject({ cashCents: 700 });
        expect(await inspect()).toMatchObject({ idempotentReplay: true });
      }
      expect(await stop()).toMatchObject({ replayed: true });
      const totals = await pool.query(
        `SELECT available_balance_cents::int AS balance, SUM(amount_cents)::int AS net
         FROM dropship.dropship_wallet_accounts a JOIN dropship.dropship_wallet_ledger l ON l.wallet_account_id = a.id
         WHERE a.id = $1 GROUP BY a.id`, [account.walletAccountId],
      );
      expect(totals.rows).toEqual([{ balance: 1200, net: 0 }]);
    },
  );

  it("U07 persists only the selected repeated variant once across concurrent retries and redacts all vendor responses", async () => {
    const { vendorId, memberId, storeId } = await createSeededVendor("portal-return");
    let at = NOW;
    const clock = { now: () => at };
    const returnPolicyService = new DropshipReturnPolicyService({
      repository: new PgDropshipReturnPolicyRepository(pool), clock, logger: silentLogger(),
    });
    const service = new DropshipReturnService({
      vendorProvisioning: fakeProvisioning(vendorId, memberId),
      repository: new PgDropshipReturnRepository(pool),
      returnPolicyService,
      clock, logger: silentLogger(),
    });
    await pool.query(
      `INSERT INTO dropship.dropship_return_policies (vendor_id, store_connection_id, effective_from)
       VALUES ($1, $2, $3)`, [vendorId, storeId, NOW],
    );
    const oms = await pool.query<{ id: string }>(
      `INSERT INTO oms.oms_orders (channel_id, external_order_id, status)
       VALUES ($1, 'U07', 'shipped') RETURNING id`, [channelId],
    );
    const lines = [2, 3].map((quantity, index) => ({
      externalLineItemId: `U07-line-${index}`, productVariantId: variantId, quantity,
    }));
    const intake = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_order_intake
         (channel_id, vendor_id, store_connection_id, platform, external_order_id,
          status, oms_order_id, accepted_at, normalized_payload)
       VALUES ($1, $2, $3, 'ebay', 'U07', 'accepted', $4, $5, $6) RETURNING id`,
      [channelId, vendorId, storeId, oms.rows[0]!.id, NOW, JSON.stringify({ lines })],
    );
    const intakeId = intake.rows[0]!.id;
    const item = { orderLineIndex: 1, productVariantId: variantId, quantity: 2 };
    const request = { intakeId, items: [item], idempotencyKey: "portal-rma-u07" };
    await service.createRmaForMember(memberId, {
      intakeId, items: [{ ...item, quantity: 1 }], idempotencyKey: "prior-partial-u07",
    });

    const { registerDropshipReturnRoutes } = await import("../../interfaces/http/dropship-return.routes");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { session: { dropship: { memberId } } });
      next();
    });
    registerDropshipReturnRoutes(app, service, {} as DropshipNoInspectionReviewService);
    const server = createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test server address");
      const url = `http://127.0.0.1:${address.port}/api/dropship/returns`;
      const post = async (body: typeof request) => {
        const response = await fetch(url, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      };
      // Both attempts consume the last two units. A racing replay must find
      // the first commit even when no returnable quantity remains.
      const responses = await Promise.all([post(request), post(request)]);
      expect(responses.map((r) => r.status).sort()).toEqual([200, 201]);
      const created = responses.find((r) => r.status === 201)!.body;
      expect(created).toMatchObject({
        idempotentReplay: false,
        rma: { intakeId, items: [{ ...item, source: "order", externalLineItemId: "U07-line-1" }] },
      });
      expect(JSON.stringify(created)).not.toMatch(/idempotencyKey|requestHash|noInspectionEvidence/);
      expect(responses.find((r) => r.status === 200)!.body).toEqual({ ...created, idempotentReplay: true });
      const rmaId = created.rma.rmaId;
      await pool.query(
        `INSERT INTO dropship.dropship_rma_inspections
          (rma_id, outcome, photos, fee_breakdown, inspected_by, idempotency_key, request_hash, created_at)
         VALUES ($1, 'approved', $2, $3, 'staff-private', 'inspection-private', $4, $5)`,
        [rmaId, JSON.stringify([{ metadata: "photo-private" }]),
          JSON.stringify({ finalFeeCents: 0, overrideReason: "override-private" }), "a".repeat(64), NOW],
      );
      const replay = await post(request);
      const detail = await fetch(`${url}/${rmaId}`);
      expect(detail.status).toBe(200);
      expect(replay).toEqual({ status: 200, body: { ...await detail.json(), idempotentReplay: true } });
      expect(replay.body.rma.inspections).toMatchObject([{ photos: [{}], feeBreakdown: { finalFeeCents: 0 } }]);
      expect(JSON.stringify(replay.body)).not.toMatch(/-private|inspectedBy|idempotencyKey|requestHash|noInspectionEvidence/);
      expect(await post({ ...request, items: [{ ...item, orderLineIndex: 0 }] })).toMatchObject({
        status: 409, body: { error: { code: "DROPSHIP_RMA_IDEMPOTENCY_CONFLICT" } },
      });
      expect(await post({ ...request, idempotencyKey: "overclaim-u07", items: [{ ...item, quantity: 1 }] })).toMatchObject({
        status: 409, body: { error: { code: "DROPSHIP_RETURN_QUANTITY_EXCEEDED" } },
      });
      // The response to a committed request can arrive after a policy change
      // or after the window closes. Only that exact request may still replay.
      at = new Date("2026-12-29T15:00:00.001Z");
      expect(await post(request)).toEqual(replay);
      const firstLine = { ...request, items: [{ ...item, orderLineIndex: 0 }] };
      expect(await post(firstLine)).toMatchObject({
        status: 409, body: { error: { code: "DROPSHIP_RMA_IDEMPOTENCY_CONFLICT" } },
      });
      expect(await post({ ...firstLine, idempotencyKey: "expired-u07" })).toMatchObject({
        status: 409, body: { error: { code: "DROPSHIP_RETURN_WINDOW_EXPIRED" } },
      });
      await pool.query(
        `INSERT INTO dropship.dropship_return_policies
          (vendor_id, store_connection_id, effective_from, priority, return_window_days)
         VALUES ($1, $2, $3, 1, 45)`, [vendorId, storeId, at],
      );
      expect(await returnPolicyService.resolveReturnPolicy({ vendorId, storeConnectionId: storeId, at }))
        .toMatchObject({ returnWindowDays: 45 });
      expect(await post(request)).toEqual(replay);
      const persisted = await pool.query(
        `SELECT r.idempotency_key, ri.order_line_index, ri.quantity
         FROM dropship.dropship_rmas r JOIN dropship.dropship_rma_items ri ON ri.rma_id = r.id
         WHERE r.intake_id = $1 ORDER BY r.id`, [intakeId],
      );
      expect(persisted.rows).toEqual([
        { idempotency_key: "prior-partial-u07", order_line_index: 1, quantity: 1 },
        { idempotency_key: request.idempotencyKey, order_line_index: 1, quantity: 2 },
      ]);
      const events = await pool.query(
        `SELECT actor_id FROM dropship.dropship_audit_events
         WHERE vendor_id = $1 AND event_type = 'rma_created' AND entity_id = $2`, [vendorId, String(rmaId)],
      );
      expect(events.rows).toEqual([{ actor_id: memberId }]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("enforces member RMA entitlement, pro-rates partial shipping, records carrier pool payouts, and prevents points-to-cash laundering (DRP-R07)", async () => {
    const { vendorId, memberId, storeId } = await createSeededVendor("rma-fences");
    const returnRepo = new PgDropshipReturnRepository(pool);
    const walletRepo = new PgDropshipWalletRepository(pool);

    const returnPolicyRow = await pool.query<{ id: number }>(
      `SELECT id FROM dropship.dropship_return_policies ORDER BY id ASC LIMIT 1`,
    );
    const seededPolicyId = returnPolicyRow.rows[0]?.id ?? null;

    const policyService: DropshipReturnPolicyService = {
      resolveReturnPolicy: async () => ({
        policyId: seededPolicyId,
        name: "Default 30d",
        returnWindowDays: 30,
        noShipTimeoutDays: 14,
        noInspectionTimeoutDays: 10,
      }),
      resolveReturnFees: async () => ({
        restockingFee: null,
        processingFee: null,
        returnShippingFee: null,
      }),
      resolveDefaultReturnFees: async () => ({
        restockingFee: null,
        processingFee: null,
        returnShippingFee: null,
      }),
    } as unknown as DropshipReturnPolicyService;

    const returnService = new DropshipReturnService({
      vendorProvisioning: fakeProvisioning(vendorId, memberId),
      repository: returnRepo,
      returnPolicyService: policyService,
      clock: { now: () => NOW },
      logger: silentLogger(),
    });

    // Order #1: 2 units @ $10.00 ($20.00 wholesale) + $8.00 shipping = $28.00 total
    const oms1 = await pool.query<{ id: string }>(
      `INSERT INTO oms.oms_orders (channel_id, external_order_id, status) VALUES ($1, 'EBAY-ORD-1', 'shipped') RETURNING id`,
      [channelId],
    );
    const omsOrderId1 = Number(oms1.rows[0]!.id);
    const intake1 = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_order_intake
        (channel_id, vendor_id, store_connection_id, platform, external_order_id, status, oms_order_id, accepted_at, normalized_payload)
       VALUES ($1, $2, $3, 'ebay', 'EBAY-ORD-1', 'accepted', $4, $5, $6::jsonb)
       RETURNING id`,
      [
        channelId,
        vendorId,
        storeId,
        omsOrderId1,
        new Date("2026-11-20T12:00:00.000Z"),
        JSON.stringify({
          currency: "USD",
          lines: [
            {
              lineIndex: 0,
              externalLineItemId: "LINE-1",
              productVariantId: variantId,
              sku: "TOP-35PT-PK",
              title: "35pt Toploader Pack",
              quantity: 2,
              unitRetailPriceCents: 1500,
              lineRetailTotalCents: 3000,
            },
          ],
        }),
      ],
    );
    const intakeId1 = intake1.rows[0]!.id;
    await pool.query(
      `INSERT INTO dropship.dropship_order_economics_snapshots
        (intake_id, vendor_id, store_connection_id, member_id, oms_order_id, currency, retail_subtotal_cents, wholesale_subtotal_cents,
         shipping_cents, insurance_pool_cents, fees_cents, total_debit_cents, pricing_snapshot)
       VALUES ($1, $2, $3, $4, $5, 'USD', 3000, 2000, 800, 50, 0, 2800, $6::jsonb)`,
      [
        intakeId1,
        vendorId,
        storeId,
        memberId,
        omsOrderId1,
        JSON.stringify({
          wholesale: {
            lines: [{ productVariantId: variantId, quantity: 2, wholesaleUnitCostCents: 1000 }],
          },
        }),
      ],
    );

    const account = await walletRepo.getOrCreateWalletAccount({ vendorId, currency: "USD", now: NOW });
    await pool.query(
      `INSERT INTO dropship.dropship_wallet_ledger
         (wallet_account_id, vendor_id, type, status, amount_cents, reference_type, reference_id, settled_at)
       VALUES ($1, $2, 'order_debit', 'settled', -2800, 'order_intake', $3, $4)`,
      [account.walletAccountId, vendorId, String(intakeId1), NOW],
    );

    // Member RMA #1 omits `source` (previously defaulted to 'legacy' and bypassed entitlement!).
    const rma1 = await returnService.createRmaForMember(memberId, {
      intakeId: intakeId1,
      reasonCode: "damaged",
      faultCategory: "carrier",
      items: [{ productVariantId: variantId, quantity: 1 }],
      idempotencyKey: "member-rma-1",
    });
    expect(rma1.rma.items[0]?.source).toBe("order");
    expect(rma1.rma.items[0]?.orderLineIndex).toBe(0);

    // Member attempting to claim 2 more units on the same 2-unit order is now blocked!
    await expect(
      returnService.createRmaForMember(memberId, {
        intakeId: intakeId1,
        reasonCode: "damaged",
        faultCategory: "carrier",
        items: [{ productVariantId: variantId, quantity: 2 }],
        idempotencyKey: "member-rma-overclaim",
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_RETURN_QUANTITY_EXCEEDED" });

    // Member claiming the remaining 1 unit succeeds!
    const rma2 = await returnService.createRmaForMember(memberId, {
      intakeId: intakeId1,
      reasonCode: "damaged",
      faultCategory: "carrier",
      items: [{ productVariantId: variantId, quantity: 1 }],
      idempotencyKey: "member-rma-2",
    });

    // Move both RMAs to 'inspecting' and inspect both as carrier fault:
    // Each 50% RMA gets $10.00 product + $4.00 pro-rated shipping = $14.00 (1400 cents),
    // totaling $28.00 (never double-crediting $8.00 shipping!), and writes to dropship_insurance_pool_ledger!
    for (const rmaId of [rma1.rma.rmaId, rma2.rma.rmaId]) {
      await pool.query(`UPDATE dropship.dropship_rmas SET status = 'inspecting' WHERE id = $1`, [rmaId]);
    }

    const inspected1 = await returnService.processInspection({
      rmaId: rma1.rma.rmaId,
      outcome: "approved",
      faultCategory: "carrier",
      items: [{ rmaItemId: rma1.rma.items[0]!.rmaItemId }],
      photos: [],
      idempotencyKey: "inspect-carrier-1",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(inspected1.inspection.creditCents).toBe(1_400);

    // Manual override trying to credit $15.00 on RMA #2 (1400 + 1500 = 2900 > 2800 order debit) is rejected!
    await expect(
      returnService.processInspection({
        rmaId: rma2.rma.rmaId,
        outcome: "approved",
        faultCategory: "carrier",
        creditCents: 1_500,
        feeCents: 0,
        overrideReason: "Attempt overcredit past order debit",
        items: [{ rmaItemId: rma2.rma.items[0]!.rmaItemId, finalCreditCents: 1_500, feeCents: 0 }],
        photos: [],
        idempotencyKey: "inspect-carrier-2-overcredit",
        actor: { actorType: "admin", actorId: "admin-1" },
      }),
    ).rejects.toMatchObject({ code: "DROPSHIP_RETURN_CREDIT_EXCEEDS_ORDER_DEBIT" });

    const inspected2 = await returnService.processInspection({
      rmaId: rma2.rma.rmaId,
      outcome: "approved",
      faultCategory: "carrier",
      items: [{ rmaItemId: rma2.rma.items[0]!.rmaItemId }],
      photos: [],
      idempotencyKey: "inspect-carrier-2",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(inspected2.inspection.creditCents).toBe(1_400);

    const poolRows = await pool.query<{ amount_cents: string }>(
      `SELECT amount_cents::text FROM dropship.dropship_insurance_pool_ledger WHERE rma_id IN ($1, $2) ORDER BY id ASC`,
      [rma1.rma.rmaId, rma2.rma.rmaId],
    );
    expect(poolRows.rows.map((r) => Number(r.amount_cents))).toEqual([-1400, -1400]);

    // Order #2: Paid $15.00 in promotional rewards_spent + $5.00 in cash order_debit ($20.00 total).
    // Returning $20.00 must credit ONLY $5.00 cash and reinstate $15.00 rewards points ($0 cash laundering)!
    const { vendorId: pointsVendorId, memberId: pointsMemberId, storeId: pointsStoreId } = await createSeededVendor("points-waterfall");
    // Seed $5.00 cash + $15.00 earned rewards lot, then spend both on Order #2 ($20.00 total)!
    const pointsAccount = await walletRepo.getOrCreateWalletAccount({ vendorId: pointsVendorId, currency: "USD", now: NOW });
    const earnedLedger = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_wallet_ledger
        (wallet_account_id, vendor_id, type, status, amount_cents, currency,
         available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
         reference_type, reference_id, idempotency_key, metadata, created_at, settled_at)
       VALUES ($1, $2, 'rewards_earned', 'settled', 1500, 'USD', 500, 0, 1500,
               'wallet_funding_rewards', 'seed-1', 'seed-rewards-earned-1', '{}'::jsonb, $3, $3)
       RETURNING id`,
      [pointsAccount.walletAccountId, pointsVendorId, NOW],
    );
    const lotRow = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_wallet_rewards_lots
        (wallet_account_id, vendor_id, source, origin_ledger_entry_id, earned_cents, remaining_cents, earned_at, created_at, updated_at)
       VALUES ($1, $2, 'earned', $3, 1500, 0, $4, $4, $4)
       RETURNING id`,
      [pointsAccount.walletAccountId, pointsVendorId, earnedLedger.rows[0]!.id, NOW],
    );

    const oms2 = await pool.query<{ id: string }>(
      `INSERT INTO oms.oms_orders (channel_id, external_order_id, status) VALUES ($1, 'EBAY-ORD-POINTS', 'shipped') RETURNING id`,
      [channelId],
    );
    const omsOrderId2 = Number(oms2.rows[0]!.id);
    const intake2 = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_order_intake
        (channel_id, vendor_id, store_connection_id, platform, external_order_id, status, oms_order_id, accepted_at, normalized_payload)
       VALUES ($1, $2, $3, 'ebay', 'EBAY-ORD-POINTS', 'accepted', $4, $5, $6::jsonb)
       RETURNING id`,
      [
        channelId,
        pointsVendorId,
        pointsStoreId,
        omsOrderId2,
        new Date("2026-11-20T12:00:00.000Z"),
        JSON.stringify({
          currency: "USD",
          lines: [
            {
              lineIndex: 0,
              externalLineItemId: "LINE-P1",
              productVariantId: variantId,
              sku: "TOP-35PT-PK",
              title: "35pt Toploader Pack",
              quantity: 2,
              unitRetailPriceCents: 1500,
              lineRetailTotalCents: 3000,
            },
          ],
        }),
      ],
    );
    const intakeId2 = intake2.rows[0]!.id;
    await pool.query(
      `INSERT INTO dropship.dropship_order_economics_snapshots
        (intake_id, vendor_id, store_connection_id, member_id, oms_order_id, currency, retail_subtotal_cents, wholesale_subtotal_cents,
         shipping_cents, insurance_pool_cents, fees_cents, total_debit_cents, pricing_snapshot)
       VALUES ($1, $2, $3, $4, $5, 'USD', 3000, 2000, 0, 0, 0, 2000, $6::jsonb)`,
      [
        intakeId2,
        pointsVendorId,
        pointsStoreId,
        pointsMemberId,
        omsOrderId2,
        JSON.stringify({
          wholesale: {
            lines: [{ productVariantId: variantId, quantity: 2, wholesaleUnitCostCents: 1000 }],
          },
        }),
      ],
    );

    await pool.query(
      `UPDATE dropship.dropship_wallet_accounts SET available_balance_cents = 0, rewards_balance_cents = 0 WHERE id = $1`,
      [pointsAccount.walletAccountId],
    );
    await pool.query(
      `INSERT INTO dropship.dropship_wallet_ledger
        (wallet_account_id, vendor_id, type, status, amount_cents, currency,
         available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
         reference_type, reference_id, idempotency_key, metadata, created_at, settled_at)
       VALUES ($1, $2, 'order_debit', 'settled', -500, 'USD', 0, 0, 0,
               'order_intake', $3, $4, '{}'::jsonb, $5, $5)`,
      [pointsAccount.walletAccountId, pointsVendorId, String(intakeId2), `order-debit:${intakeId2}`, NOW],
    );
    const spentLedger = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_wallet_ledger
        (wallet_account_id, vendor_id, type, status, amount_cents, currency,
         available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
         reference_type, reference_id, idempotency_key, metadata, created_at, settled_at)
       VALUES ($1, $2, 'rewards_spent', 'settled', -1500, 'USD', 0, 0, 0,
               'order_intake_rewards', $3, $4, '{}'::jsonb, $5, $5)
       RETURNING id`,
      [pointsAccount.walletAccountId, pointsVendorId, String(intakeId2), `order-rewards:${intakeId2}`, NOW],
    );
    await pool.query(
      `INSERT INTO dropship.dropship_wallet_rewards_lot_movements
        (lot_id, ledger_entry_id, reason, amount_cents, created_at)
       VALUES ($1, $2, 'ledger', -1500, $3)`,
      [lotRow.rows[0]!.id, spentLedger.rows[0]!.id, NOW],
    );

    const pointsReturnService = new DropshipReturnService({
      vendorProvisioning: fakeProvisioning(pointsVendorId, pointsMemberId),
      repository: returnRepo,
      returnPolicyService: policyService,
      clock: { now: () => NOW },
      logger: silentLogger(),
    });
    const pointsRma = await pointsReturnService.createRmaForMember(pointsMemberId, {
      intakeId: intakeId2,
      reasonCode: "buyer_return",
      faultCategory: "card_shellz",
      items: [{ productVariantId: variantId, quantity: 2 }],
      idempotencyKey: "points-rma-1",
    });
    await pool.query(`UPDATE dropship.dropship_rmas SET status = 'inspecting' WHERE id = $1`, [pointsRma.rma.rmaId]);

    const pointsInspected = await pointsReturnService.processInspection({
      rmaId: pointsRma.rma.rmaId,
      outcome: "approved",
      faultCategory: "card_shellz",
      items: [{ rmaItemId: pointsRma.rma.items[0]!.rmaItemId }],
      photos: [],
      idempotencyKey: "inspect-points-rma-1",
      actor: { actorType: "admin", actorId: "admin-1" },
    });
    expect(pointsInspected.inspection.creditCents).toBe(2_000);

    const finalPointsOverview = await walletRepo.getOverview({ vendorId: pointsVendorId, ledgerLimit: 10, now: NOW });
    expect(finalPointsOverview.account.availableBalanceCents).toBe(500);
    expect(finalPointsOverview.account.rewardsBalanceCents).toBe(1_500);
  });
});
