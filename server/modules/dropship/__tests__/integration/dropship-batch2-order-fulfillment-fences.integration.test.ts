import { releasePool } from "../../../../../test/dropship-stage0/database";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "dotenv";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDropshipOrderInTransaction,
} from "../../../oms/dropship-order-authority.api";
import { PgDropshipPaymentHoldExpirationRepository } from "../../infrastructure/dropship-payment-hold-expiration.repository";
import {
  MAX_MARKETPLACE_CANCELLATION_ATTEMPTS,
  PgDropshipOrderCancellationRepository,
} from "../../infrastructure/dropship-order-cancellation.repository";
import { PgDropshipOrderRejectionRepository } from "../../infrastructure/dropship-order-rejection.repository";
import { DropshipOrderCancellationService } from "../../application/dropship-order-cancellation-service";
import {
  DEFAULT_EBAY_ORDER_CANCEL_REASON,
  EbayDropshipOrderCancellationProvider,
} from "../../infrastructure/dropship-ebay-order-cancellation.provider";
import type {
  DropshipMarketplaceCredentialRepository,
  DropshipMarketplaceStoreCredentials,
} from "../../infrastructure/dropship-marketplace-credentials";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));
config({ path: resolve(process.cwd(), ".env.test") });

const TEST_DB_URL = process.env.ECHELON_TEST_DATABASE_URL;
const DISPOSABLE = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const describeWithDb = TEST_DB_URL && DISPOSABLE ? describe : describe.skip;

const NOW = new Date("2026-11-29T16:00:00.000Z");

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
  "0667_dropship_canonical_acceptance_stages.sql",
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
  "900000076000021750002_dropship_batch2_order_fulfillment_fences.sql",
] as const;

function silentLogger() {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

describeWithDb.sequential("Dropship Batch 2 Order & Fulfillment Fences (PostgreSQL 17)", () => {
  let pool: pg.Pool;
  let channelId: number;
  let warehouseId: number;
  let productId: number;
  let variantId: number;

  beforeAll(async () => {
    if (!TEST_DB_URL || !DISPOSABLE || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(TEST_DB_URL)) {
      throw new Error("Batch 2 fulfillment fence tests require an explicitly disposable PostgreSQL database.");
    }
    pool = "stage0Guard" in globalThis ? releasePool("stage0_fulfillment") : new pg.Pool({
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
      CREATE SCHEMA IF NOT EXISTS inventory;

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
        is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS catalog.product_variants (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        product_id integer NOT NULL REFERENCES catalog.products(id),
        sku varchar(100),
        name text NOT NULL,
        units_per_variant integer NOT NULL DEFAULT 1,
        is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS channels.channels (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        name varchar(100) NOT NULL,
        type varchar(20) NOT NULL DEFAULT 'internal',
        provider varchar(30) NOT NULL,
        status varchar(20) NOT NULL DEFAULT 'active'
      );
      CREATE TABLE IF NOT EXISTS warehouse.warehouses (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        code varchar(20) UNIQUE NOT NULL,
        name varchar(200) NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wms.orders (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        oms_fulfillment_order_id varchar(128),
        warehouse_status varchar(40) NOT NULL DEFAULT 'cancelled'
      );
      CREATE TABLE IF NOT EXISTS wms.outbound_shipments (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        order_id integer NOT NULL REFERENCES wms.orders(id),
        status varchar(40) NOT NULL DEFAULT 'cancelled'
      );
      CREATE TABLE IF NOT EXISTS inventory.availability_claims (
        id bigint PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY,
        order_id integer NOT NULL REFERENCES wms.orders(id),
        status varchar(30) NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oms.oms_orders (
        id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        channel_id integer NOT NULL REFERENCES channels.channels(id),
        external_order_id varchar(128) NOT NULL,
        external_order_number varchar(64),
        status varchar(30) NOT NULL DEFAULT 'pending',
        financial_status varchar(30) NOT NULL DEFAULT 'pending',
        fulfillment_status varchar(30) NOT NULL DEFAULT 'unfulfilled',
        customer_name varchar(200),
        customer_email varchar(255),
        customer_phone varchar(50),
        ship_to_name varchar(200),
        ship_to_address1 varchar(255),
        ship_to_address2 varchar(255),
        ship_to_city varchar(100),
        ship_to_state varchar(100),
        ship_to_zip varchar(40),
        ship_to_country varchar(10),
        subtotal_cents integer NOT NULL DEFAULT 0,
        shipping_cents integer NOT NULL DEFAULT 0,
        tax_cents integer NOT NULL DEFAULT 0,
        discount_cents integer NOT NULL DEFAULT 0,
        total_cents integer NOT NULL DEFAULT 0,
        currency varchar(3) NOT NULL DEFAULT 'USD',
        warehouse_id integer REFERENCES warehouse.warehouses(id),
        raw_payload jsonb,
        notes text,
        tags text,
        ordered_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (channel_id, external_order_id)
      );
      CREATE TABLE IF NOT EXISTS oms.oms_order_lines (
        id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        order_id bigint NOT NULL REFERENCES oms.oms_orders(id) ON DELETE CASCADE,
        product_variant_id integer REFERENCES catalog.product_variants(id),
        external_line_item_id varchar(128),
        external_product_id varchar(128),
        sku varchar(100),
        title text,
        variant_title text,
        quantity integer NOT NULL,
        paid_price_cents integer NOT NULL DEFAULT 0,
        total_price_cents integer NOT NULL DEFAULT 0,
        total_discount_cents integer NOT NULL DEFAULT 0,
        taxable boolean NOT NULL DEFAULT true,
        requires_shipping boolean NOT NULL DEFAULT true,
        fulfillable_quantity integer NOT NULL DEFAULT 0,
        fulfillment_provider varchar(40),
        fulfillment_status varchar(30) NOT NULL DEFAULT 'unfulfilled',
        order_number varchar(64),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS oms.oms_order_events (
        id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        order_id bigint NOT NULL REFERENCES oms.oms_orders(id) ON DELETE CASCADE,
        event_type varchar(60) NOT NULL,
        details jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    for (const file of MIGRATIONS) {
      const sql = readFileSync(resolve(process.cwd(), "migrations", file), "utf8");
      await pool.query(sql);
    }

    // Add the sync-back columns that dropship_order_intake carries in production.
    await pool.query(`
      ALTER TABLE dropship.dropship_order_intake
        ADD COLUMN IF NOT EXISTS processing_attempt_count integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS next_processing_attempt_at timestamptz,
        ADD COLUMN IF NOT EXISTS marketplace_cancelled_at timestamptz,
        ADD COLUMN IF NOT EXISTS marketplace_status_checked_at timestamptz;
    `);

    await pool.query(`INSERT INTO membership.plans (id, name, includes_dropship) VALUES ('ops', 'Shellz .ops', true) ON CONFLICT DO NOTHING`);
    const chRes = await pool.query<{ id: number }>(
      `INSERT INTO channels.channels (name, type, provider, status) VALUES ('Dropship OMS', 'internal', 'manual', 'active') RETURNING id`,
    );
    channelId = chRes.rows[0].id;
    const whRes = await pool.query<{ id: number }>(
      `INSERT INTO warehouse.warehouses (code, name) VALUES ('WH-EAST', 'East Coast WH') RETURNING id`,
    );
    warehouseId = whRes.rows[0].id;
    const prodRes = await pool.query<{ id: number }>(
      `INSERT INTO catalog.products (sku, name, category) VALUES ('SLV-100', 'Card Sleeves', 'Sleeves') RETURNING id`,
    );
    productId = prodRes.rows[0].id;
    const varRes = await pool.query<{ id: number }>(
      `INSERT INTO catalog.product_variants (product_id, sku, name, units_per_variant)
       VALUES ($1, 'SLV-100-PK', 'Pack of 100', 1) RETURNING id`,
      [productId],
    );
    variantId = varRes.rows[0].id;
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function seedVendorAndStore(tag: string) {
    const memberId = `mem-b2-${tag}`;
    await pool.query(`INSERT INTO membership.members (id, email) VALUES ($1, $2)`, [
      memberId,
      `${memberId}@cardshellz.test`,
    ]);
    const vendorRes = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_vendors
        (member_id, current_plan_id, business_name, email, status, entitlement_status, created_at, updated_at)
       VALUES ($1, 'ops', $2, $3, 'active', 'active', $4, $4)
       RETURNING id`,
      [memberId, `Vendor ${tag}`, `${memberId}@cardshellz.test`, NOW],
    );
    const vendorId = vendorRes.rows[0].id;
    const walletRes = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_wallet_accounts
        (vendor_id, available_balance_cents, pending_balance_cents, rewards_balance_cents, currency, status, created_at, updated_at)
       VALUES ($1, 0, 0, 0, 'USD', 'active', $2, $2)
       RETURNING id`,
      [vendorId, NOW],
    );
    const walletAccountId = walletRes.rows[0].id;
    const storeRes = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_store_connections
        (vendor_id, platform, external_account_id, external_display_name, access_token_ref, refresh_token_ref,
         status, setup_status, config, created_at, updated_at)
       VALUES ($1, 'ebay', $2, $3, 'vault:access', 'vault:refresh', 'connected', 'ready', '{}'::jsonb, $4, $4)
       RETURNING id`,
      [vendorId, `ebay-acct-${tag}`, `eBay Store ${tag}`, NOW],
    );
    const storeId = storeRes.rows[0].id;
    await pool.query(
      `INSERT INTO dropship.dropship_vendor_listings
        (vendor_id, store_connection_id, product_variant_id, platform, external_listing_id, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'ebay', $4, 'active', $5, $5)`,
      [vendorId, storeId, variantId, `ITEM-${tag}`, NOW],
    );
    const quoteRes = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_shipping_quote_snapshots
        (vendor_id, store_connection_id, warehouse_id, destination_country, destination_postal_code,
         package_count, base_rate_cents, insurance_pool_cents, total_shipping_cents, quote_payload, created_at)
       VALUES ($1, $2, $3, 'US', '16046', 1, 475, 25, 500, '{}'::jsonb, $4)
       RETURNING id`,
      [vendorId, storeId, warehouseId, NOW],
    );
    return { memberId, vendorId, walletAccountId, storeId, quoteId: quoteRes.rows[0].id, listingItemId: `ITEM-${tag}` };
  }

  async function seedReleasedCanonicalPaymentHold(
    seeded: Awaited<ReturnType<typeof seedVendorAndStore>>,
    externalOrderId: string,
    expiresAt: Date,
  ) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const intakeRes = await client.query<{ id: number }>(
        `INSERT INTO dropship.dropship_order_intake
          (channel_id, vendor_id, store_connection_id, platform, external_order_id, external_order_number,
           status, payment_hold_expires_at, raw_payload, normalized_payload, received_at, updated_at)
         VALUES ($1, $2, $3, 'ebay', $4, $4, 'payment_hold', $5, $6::jsonb, $7::jsonb, $8, $8)
         RETURNING id`,
        [
          channelId,
          seeded.vendorId,
          seeded.storeId,
          externalOrderId,
          expiresAt,
          JSON.stringify({ lineItems: [{ legacyItemId: seeded.listingItemId }] }),
          JSON.stringify({ orderedAt: "2026-11-29T15:00:00.000Z", lines: [{ productVariantId: variantId, quantity: 1 }] }),
          new Date("2026-11-29T15:00:00.000Z"),
        ],
      );
      const intakeId = intakeRes.rows[0].id;
      const createdOms = await createDropshipOrderInTransaction(client, {
        channelId,
        omsExternalOrderId: `dropship:${intakeId}`,
        externalOrderNumber: externalOrderId,
        externalOrderId,
        intakeId,
        vendorId: seeded.vendorId,
        storeConnectionId: seeded.storeId,
        vendorMembershipPlanId: "ops",
        buyerShippingServiceCode: "USPSPriority",
        marketplaceRawPayload: { lineItems: [{ legacyItemId: seeded.listingItemId }] },
        shipTo: {
          name: "Buyer",
          address1: "1 Main St",
          city: "Mars",
          region: "PA",
          postalCode: "16046",
          country: "US",
        },
        wholesaleSubtotalCents: 1000,
        shippingCents: 500,
        totalDebitCents: 1500,
        currency: "USD",
        warehouseId,
        orderedAt: new Date("2026-11-29T15:00:00.000Z"),
        acceptedAt: new Date("2026-11-29T15:01:00.000Z"),
        stagedForCanonicalAcceptance: true,
        lines: [{
          productVariantId: variantId,
          productId,
          externalLineItemId: "li-1",
          sku: "SLV-100-PK",
          title: "Card Sleeves",
          quantity: 1,
          wholesaleUnitCostCents: 1000,
          wholesaleLineTotalCents: 1000,
        }],
      });
      await client.query(
        `UPDATE dropship.dropship_order_intake SET oms_order_id = $2 WHERE id = $1`,
        [intakeId, createdOms.omsOrderId],
      );
      const wmsRes = await client.query<{ id: number }>(
        `INSERT INTO wms.orders (oms_fulfillment_order_id, warehouse_status) VALUES ($1, 'cancelled') RETURNING id`,
        [String(createdOms.omsOrderId)],
      );
      const wmsOrderId = wmsRes.rows[0].id;
      const claimRes = await client.query<{ id: string }>(
        `INSERT INTO inventory.availability_claims (order_id, status) VALUES ($1, 'active') RETURNING id::text`,
        [wmsOrderId],
      );
      const claimId = Number(claimRes.rows[0].id);

      const tPrep = "2026-11-29T15:01:00.000Z";
      const tClaim = "2026-11-29T15:02:00.000Z";
      const tReq = "2026-11-29T15:03:00.000Z";
      const tRel = "2026-11-29T15:04:00.000Z";
      await client.query(
        `INSERT INTO dropship.dropship_order_acceptance_stages
          (intake_id, oms_order_id, vendor_id, store_connection_id, shipping_quote_snapshot_id,
           warehouse_id, wallet_account_id, state, request_hash, submitted_idempotency_key,
           actor_type, actor_id, member_id, membership_plan_id, currency,
           retail_subtotal_cents, wholesale_subtotal_cents, shipping_cents, insurance_pool_cents,
           fees_cents, total_debit_cents, cost_evidence_hash, pricing_snapshot, prepared_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'prepared', $8, 'idem-1', 'system', NULL, $9, 'ops', 'USD',
                 2000, 1000, 500, 25, 0, 1500, $10, '{}'::jsonb, $11, $11)`,
        [
          intakeId,
          createdOms.omsOrderId,
          seeded.vendorId,
          seeded.storeId,
          seeded.quoteId,
          warehouseId,
          seeded.walletAccountId,
          "a".repeat(64),
          seeded.memberId,
          "b".repeat(64),
          tPrep,
        ],
      );
      await client.query(
        `INSERT INTO dropship.dropship_order_acceptance_claim_attempts
          (intake_id, attempt_number, oms_order_id, wms_order_id, warehouse_id,
           claim_outcome, availability_claim_id, state, claimed_at, updated_at)
         VALUES ($1, 1, $2, $3, $4, 'claimed', $5, 'claimed', $6, $6)`,
        [intakeId, createdOms.omsOrderId, wmsOrderId, warehouseId, claimId, tClaim],
      );
      await client.query(
        `UPDATE dropship.dropship_order_acceptance_stages
         SET state = 'inventory_claimed', claim_attempt_number = 1, wms_order_id = $2,
             inventory_claimed_at = $3, updated_at = $3
         WHERE intake_id = $1`,
        [intakeId, wmsOrderId, tClaim],
      );
      await client.query(
        `UPDATE dropship.dropship_order_acceptance_claim_attempts
         SET state = 'compensation_pending', release_requested_at = $2,
             release_reason = 'wallet_balance_changed_before_finalization', updated_at = $2
         WHERE intake_id = $1 AND attempt_number = 1`,
        [intakeId, tReq],
      );
      await client.query(
        `UPDATE dropship.dropship_order_acceptance_stages
         SET state = 'compensation_pending', inventory_release_requested_at = $2,
             inventory_release_reason = 'wallet_balance_changed_before_finalization', updated_at = $2
         WHERE intake_id = $1`,
        [intakeId, tReq],
      );
      await client.query(`UPDATE inventory.availability_claims SET status = 'released' WHERE id = $1`, [claimId]);
      await client.query(
        `UPDATE dropship.dropship_order_acceptance_claim_attempts
         SET state = 'released', released_at = $2, updated_at = $2
         WHERE intake_id = $1 AND attempt_number = 1`,
        [intakeId, tRel],
      );
      await client.query(
        `UPDATE dropship.dropship_order_acceptance_stages
         SET state = 'inventory_released', inventory_released_at = $2, updated_at = $2
         WHERE intake_id = $1`,
        [intakeId, tRel],
      );
      await client.query("COMMIT");
      return { intakeId, omsOrderId: createdOms.omsOrderId, wmsOrderId, claimId };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  it("DRP-R07 & DRP-R12: expires the hold, stops the staged OMS order and keeps an unconfirmed eBay cancellation for review", async () => {
    const seeded = await seedVendorAndStore("hold-exp");
    const staged = await seedReleasedCanonicalPaymentHold(
      seeded,
      "05-EBAY-HOLD-EXP-1",
      new Date("2026-11-29T15:30:00.000Z"),
    );

    const holdRepo = new PgDropshipPaymentHoldExpirationRepository(pool);
    const expired = await holdRepo.expirePaymentHolds({
      now: NOW,
      limit: 10,
      workerId: "hold-worker-1",
    });

    expect(expired).toHaveLength(1);
    expect(expired[0].intakeId).toBe(staged.intakeId);

    const omsRow = await pool.query<{ status: string; financial_status: string }>(
      `SELECT status, financial_status FROM oms.oms_orders WHERE id = $1`,
      [staged.omsOrderId],
    );
    expect(omsRow.rows[0]).toEqual({ status: "cancelled", financial_status: "voided" });

    const stageRow = await pool.query<{ state: string }>(
      `SELECT state FROM dropship.dropship_order_acceptance_stages WHERE intake_id = $1`,
      [staged.intakeId],
    );
    expect(stageRow.rows[0]?.state).toBe("expired");

    const ebayPayloads: Array<Record<string, unknown>> = [];
    const credentialRepo: DropshipMarketplaceCredentialRepository = {
      loadForStoreConnection: async (): Promise<DropshipMarketplaceStoreCredentials> => ({
        vendorId: seeded.vendorId,
        storeConnectionId: seeded.storeId,
        platform: "ebay",
        status: "connected",
        shopDomain: null,
        externalAccountId: "ebay-acct-hold-exp",
        providerEnvironment: "production",
        externalAccountIdentityScheme: "provider_user_id",
        externalAccountVerifiedAt: NOW,
        externalDisplayName: "eBay Store",
        config: {}, // Default OAuth store config has NO cancellation.cancelReason!
        accessToken: "ebay-access-token",
        accessTokenRef: "vault:access",
        accessTokenExpiresAt: new Date("2026-11-29T18:00:00.000Z"),
        refreshToken: "ebay-refresh-token",
        refreshTokenRef: "vault:refresh",
        refreshTokenExpiresAt: null,
      }),
      replaceTokens: async () => {
        throw new Error("Unexpected token refresh");
      },
      recordAuthFailure: async () => ({
        vendorId: seeded.vendorId,
        storeConnectionId: seeded.storeId,
        platform: "ebay",
        previousStatus: "connected",
        status: "needs_reauth",
        transitioned: true,
      }),
    };
    const ebayProvider = new EbayDropshipOrderCancellationProvider(
      credentialRepo,
      (async (_url, init) => {
        ebayPayloads.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ cancelId: "EBAY-CANCEL-901" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
      { now: () => NOW },
    );

    const cancelRepo = new PgDropshipOrderCancellationRepository(pool);
    const cancelService = new DropshipOrderCancellationService({
      repository: cancelRepo,
      marketplaceCancellation: ebayProvider,
      clock: { now: () => NOW },
      logger: silentLogger(),
    });

    const summary = await cancelService.processPendingCancellations({ limit: 10, workerId: "cancel-worker-1" });
    expect(summary).toEqual({
      claimed: 1,
      attempted: 1,
      succeeded: 0,
      retrying: 0,
      failed: 1,
    });
    expect(ebayPayloads).toEqual([{
      legacyOrderId: "05-EBAY-HOLD-EXP-1",
      cancelReason: DEFAULT_EBAY_ORDER_CANCEL_REASON,
    }]);

    // The local stop is final. A remote request receipt alone cannot prove
    // cancellation, authorize a buyer refund or justify another submission.
    const finalIntake = await pool.query<{
      status: string; cancellation_status: string; marketplace_cancelled_at: Date | null;
    }>(
      `SELECT status, cancellation_status, marketplace_cancelled_at FROM dropship.dropship_order_intake WHERE id = $1`,
      [staged.intakeId],
    );
    expect(finalIntake.rows[0]).toEqual({
      status: "exception",
      cancellation_status: "marketplace_cancellation_failed",
      marketplace_cancelled_at: null,
    });
    const audit = await pool.query<{ severity: string; payload: Record<string, unknown> }>(
      `SELECT severity, payload FROM dropship.dropship_audit_events
       WHERE entity_type = 'dropship_order_intake' AND entity_id = $1
         AND event_type = 'order_marketplace_cancellation_failed'`,
      [String(staged.intakeId)],
    );
    expect(audit.rows).toEqual([{
      severity: "error",
      payload: expect.objectContaining({
        errorCode: "DROPSHIP_MARKETPLACE_CANCELLATION_UNCONFIRMED",
        externalCancellationId: "EBAY-CANCEL-901",
        retryable: false,
        nextCancellationAttemptAt: null,
      }),
    }]);
    expect(await cancelService.processPendingCancellations({ limit: 10, workerId: "cancel-worker-2" }))
      .toMatchObject({ claimed: 0, attempted: 0 });
    expect(ebayPayloads).toHaveLength(1);
  });

  it("DRP-R07: never claims an order with a finalized stage or settled wallet debit for outbound cancellation", async () => {
    const seeded = await seedVendorAndStore("paid-guard");
    const intakeRes = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_order_intake
        (channel_id, vendor_id, store_connection_id, platform, external_order_id, external_order_number,
         status, cancellation_status, raw_payload, normalized_payload, received_at, updated_at)
       VALUES ($1, $2, $3, 'ebay', '05-PAID-1', '05-PAID-1', 'cancelled', 'payment_hold_expired',
               $4::jsonb, '{}'::jsonb, $5, $5)
       RETURNING id`,
      [channelId, seeded.vendorId, seeded.storeId, JSON.stringify({ lineItems: [{ legacyItemId: seeded.listingItemId }] }), NOW],
    );
    const intakeId = intakeRes.rows[0].id;

    await pool.query(
      `INSERT INTO dropship.dropship_wallet_ledger
        (wallet_account_id, vendor_id, type, status, amount_cents, available_balance_after_cents,
         currency, reference_type, reference_id, idempotency_key, created_at, settled_at)
       VALUES ($1, $2, 'order_debit', 'settled', -1500, 0, 'USD', 'order_intake', $3, $4, $5, $5)`,
      [seeded.walletAccountId, seeded.vendorId, String(intakeId), `debit-guard-${intakeId}`, NOW],
    );

    const cancelRepo = new PgDropshipOrderCancellationRepository(pool);
    const claimed = await cancelRepo.claimPendingCancellations({
      now: NOW,
      limit: 10,
      workerId: "cancel-worker-guard",
    });
    expect(claimed.find((c) => c.intakeId === intakeId)).toBeUndefined();
  });

  it("DRP-R12: enforces exponential backoff and transitions to exception after MAX_MARKETPLACE_CANCELLATION_ATTEMPTS", async () => {
    const seeded = await seedVendorAndStore("backoff");
    const intakeRes = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_order_intake
        (channel_id, vendor_id, store_connection_id, platform, external_order_id, external_order_number,
         status, cancellation_status, rejection_reason, raw_payload, normalized_payload, received_at, updated_at)
       VALUES ($1, $2, $3, 'ebay', '05-BACKOFF-1', '05-BACKOFF-1', 'rejected', 'order_intake_rejected',
               'Insufficient stock', $4::jsonb, '{}'::jsonb, $5, $5)
       RETURNING id`,
      [channelId, seeded.vendorId, seeded.storeId, JSON.stringify({ lineItems: [{ legacyItemId: seeded.listingItemId }] }), NOW],
    );
    const intakeId = intakeRes.rows[0].id;
    const cancelRepo = new PgDropshipOrderCancellationRepository(pool);

    // Attempt 1: claimed at T0, fails transiently -> schedules T0 + 60s
    const claim1 = await cancelRepo.claimPendingCancellations({ now: NOW, limit: 10, workerId: "w-1" });
    const candidate1 = claim1.find((c) => c.intakeId === intakeId)!;
    expect(candidate1).toBeDefined();

    await cancelRepo.recordMarketplaceCancellationFailure({
      candidate: candidate1,
      errorCode: "DROPSHIP_EBAY_ORDER_CANCELLATION_HTTP_ERROR",
      errorMessage: "HTTP 503",
      retryable: true,
      workerId: "w-1",
      now: NOW,
    });

    // Polling 10s later MUST NOT re-claim (exponential backoff respected!)
    const prematureClaim = await cancelRepo.claimPendingCancellations({
      now: new Date(NOW.getTime() + 10_000),
      limit: 10,
      workerId: "w-1",
    });
    expect(prematureClaim.find((c) => c.intakeId === intakeId)).toBeUndefined();

    // Fast-forward attempt counter to MAX - 1 (11), claim Attempt 12 after 61s, and verify retryable failure caps into exception
    await pool.query(
      `UPDATE dropship.dropship_order_intake SET cancellation_attempt_count = $2 WHERE id = $1`,
      [intakeId, MAX_MARKETPLACE_CANCELLATION_ATTEMPTS - 1],
    );
    const tRetryDue = new Date(NOW.getTime() + 61_000);
    const claim12 = await cancelRepo.claimPendingCancellations({ now: tRetryDue, limit: 10, workerId: "w-1" });
    const candidate12 = claim12.find((c) => c.intakeId === intakeId)!;
    expect(candidate12).toBeDefined();

    await cancelRepo.recordMarketplaceCancellationFailure({
      candidate: candidate12,
      errorCode: "DROPSHIP_EBAY_ORDER_CANCELLATION_HTTP_ERROR",
      errorMessage: "HTTP 503 persisted",
      retryable: true,
      workerId: "w-1",
      now: tRetryDue,
    });

    const cappedRow = await pool.query<{
      status: string;
      cancellation_status: string;
      cancellation_attempt_count: number;
      next_cancellation_attempt_at: Date | null;
    }>(
      `SELECT status, cancellation_status, cancellation_attempt_count, next_cancellation_attempt_at
       FROM dropship.dropship_order_intake WHERE id = $1`,
      [intakeId],
    );
    expect(cappedRow.rows[0]).toEqual({
      status: "exception",
      cancellation_status: "marketplace_cancellation_failed",
      cancellation_attempt_count: MAX_MARKETPLACE_CANCELLATION_ATTEMPTS,
      next_cancellation_attempt_at: null,
    });
  });

  it("DRP-R07: allows vendor rejection of an unfinalized staged payment_hold order and cancels its staged OMS order", async () => {
    const seeded = await seedVendorAndStore("vendor-rej");
    const staged = await seedReleasedCanonicalPaymentHold(
      seeded,
      "05-VENDOR-REJ-1",
      new Date("2026-11-30T16:00:00.000Z"),
    );

    const rejectionRepo = new PgDropshipOrderRejectionRepository(pool);
    const rejected = await rejectionRepo.rejectOrder({
      intakeId: staged.intakeId,
      vendorId: seeded.vendorId,
      reason: "Vendor cancelled unfunded order",
      idempotencyKey: "vendor-rej-1",
      actor: { actorType: "vendor", actorId: seeded.memberId },
      rejectedAt: NOW,
    });

    expect(rejected).toMatchObject({
      intakeId: staged.intakeId,
      status: "rejected",
      cancellationStatus: "order_intake_rejected",
    });

    const omsRow = await pool.query<{ status: string; financial_status: string }>(
      `SELECT status, financial_status FROM oms.oms_orders WHERE id = $1`,
      [staged.omsOrderId],
    );
    expect(omsRow.rows[0]).toEqual({ status: "cancelled", financial_status: "voided" });
  });
});
