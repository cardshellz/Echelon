import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "dotenv";
import { migration } from "../../../../../test/dropship-stage0/database";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ShellzClubEntitlementAdapter } from "../../infrastructure/shellz-club-entitlement.adapter";
import { PgShellzClubProductCostAdapter } from "../../infrastructure/shellz-club-product-cost.adapter";
import { PgDropshipAuthIdentityRepository } from "../../infrastructure/dropship-auth.repository";
import {
  HmacDropshipSsoHandoffVerifier,
  signDropshipSsoHandoffToken,
} from "../../infrastructure/dropship-sso-handoff";
import { DropshipAuthService } from "../../application/dropship-auth-service";
import { PgDropshipVendorProvisioningRepository } from "../../infrastructure/dropship-vendor-provisioning.repository";
import { DropshipVendorProvisioningService } from "../../application/dropship-vendor-provisioning-service";
import { PgDropshipVendorStandingRepository } from "../../infrastructure/dropship-vendor-standing.repository";
import { PgDropshipStoreConnectionRepository } from "../../infrastructure/dropship-store-connection.repository";
import { PgDropshipMarketplaceCredentialRepository } from "../../infrastructure/dropship-marketplace-credentials";
import { AesGcmDropshipStoreTokenCipher } from "../../infrastructure/dropship-token-cipher";
import { DropshipLifecycleReconciliationService } from "../../application/dropship-lifecycle-reconciliation-service";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));
config({ path: resolve(process.cwd(), ".env.test") });

const TEST_DB_URL = process.env.ECHELON_TEST_DATABASE_URL;
const DISPOSABLE = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const describeWithDb = TEST_DB_URL && DISPOSABLE ? describe : describe.skip;

const T0 = new Date("2026-11-29T16:00:00.000Z");
const SSO_SECRET = "batch3-sso-handoff-secret-key-at-least-32-bytes!!";
const TOKEN_CIPHER_KEY = Buffer.alloc(32, 9).toString("base64");

const MIGRATIONS = [
  "0086_dropship_v2_foundation.sql",
  "0087_dropship_auth_identity.sql",
  "0092_dropship_store_connection_token_vault.sql",
  "0094_dropship_listing_connection_config.sql",
  "0096_dropship_marketplace_tracking_pushes.sql",
  "0097_dropship_returns_notifications.sql",
  "0099_dropship_funding_method_identity.sql",
  "0103_dropship_usdc_funding_method_identity.sql",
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
  "900000077000021750003_dropship_batch3_sso_and_entitlement.sql",
] as const;

function silentLogger() {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

describeWithDb.sequential("Dropship Batch 3 SSO, Canonical Membership & Grace Lifecycle (PostgreSQL 17)", () => {
  let pool: pg.Pool;
  let dropshipChannelId: number;
  let variantId: number;

  beforeAll(async () => {
    if (!TEST_DB_URL || !DISPOSABLE || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(TEST_DB_URL)) {
      throw new Error("Batch 3 integration tests require an explicitly disposable PostgreSQL database.");
    }
    pool = new pg.Pool({
      connectionString: TEST_DB_URL,
      max: 10,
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
        email text NOT NULL,
        status text DEFAULT 'active'
      );
      CREATE TABLE IF NOT EXISTS membership.plans (
        id varchar PRIMARY KEY,
        name text NOT NULL,
        includes_dropship boolean DEFAULT false,
        is_active boolean DEFAULT true,
        flat_discount_bp integer,
        flat_discount_percent numeric(6, 2)
      );
      CREATE TABLE IF NOT EXISTS membership.member_subscriptions (
        id varchar PRIMARY KEY,
        member_id varchar REFERENCES membership.members(id),
        plan_id varchar REFERENCES membership.plans(id),
        status text DEFAULT 'active',
        billing_status text DEFAULT 'current',
        cycle_ends_at timestamptz,
        created_at timestamptz DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS channels.channels (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        name text NOT NULL,
        type text NOT NULL DEFAULT 'dropship',
        provider text NOT NULL DEFAULT 'dropship',
        status text NOT NULL DEFAULT 'active'
      );
      CREATE TABLE IF NOT EXISTS membership.plan_channel_access (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        plan_id varchar NOT NULL REFERENCES membership.plans(id),
        channel_id integer NOT NULL REFERENCES channels.channels(id),
        enabled boolean NOT NULL DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS public.app_settings (
        id integer PRIMARY KEY DEFAULT 1,
        dropship_channel_id integer,
        dropship_channel_gate_legacy_fallback boolean DEFAULT false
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
        shopify_product_id text,
        is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS catalog.product_variants (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        product_id integer NOT NULL REFERENCES catalog.products(id),
        sku varchar(100),
        name text NOT NULL,
        shopify_variant_id text,
        units_per_variant integer NOT NULL DEFAULT 1,
        is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS public.shopify_variants (
        id text PRIMARY KEY,
        product_id text NOT NULL,
        price numeric(12, 2) NOT NULL
      );
      CREATE TABLE IF NOT EXISTS membership.plan_variant_overrides (
        id text PRIMARY KEY,
        plan_id varchar NOT NULL,
        variant_id text NOT NULL,
        product_id text NOT NULL,
        override_type text NOT NULL,
        fixed_price numeric(12, 2),
        discount_percent numeric(6, 2),
        is_active boolean NOT NULL DEFAULT true,
        shipping_group_id text
      );
      CREATE TABLE IF NOT EXISTS membership.plan_collection_exclusions (
        plan_id varchar NOT NULL,
        collection_id text NOT NULL
      );
      CREATE TABLE IF NOT EXISTS membership.product_collections (
        product_id text NOT NULL,
        collection_id text NOT NULL
      );
      CREATE TABLE IF NOT EXISTS membership.plan_benefits (
        id text PRIMARY KEY,
        kind text NOT NULL
      );
      CREATE TABLE IF NOT EXISTS membership.plan_benefit_assignments (
        id text PRIMARY KEY,
        plan_id varchar NOT NULL,
        benefit_id text NOT NULL,
        enabled boolean NOT NULL DEFAULT true,
        percentage_bp integer,
        shipping_group_id text
      );
      CREATE TABLE IF NOT EXISTS membership.plan_benefit_channel_policies (
        id text PRIMARY KEY,
        plan_benefit_assignment_id text NOT NULL,
        channel_id integer NOT NULL,
        mode text NOT NULL,
        enabled boolean NOT NULL DEFAULT true,
        percentage_bp_override integer
      );
      CREATE TABLE IF NOT EXISTS warehouse.warehouses (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        code varchar(50) UNIQUE NOT NULL,
        name text NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oms.oms_orders (
        id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        channel_id integer NOT NULL REFERENCES channels.channels(id),
        external_order_id varchar(128) NOT NULL,
        status varchar(32) NOT NULL DEFAULT 'pending',
        fulfillment_status varchar(32)
      );
      CREATE TABLE IF NOT EXISTS wms.orders (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        order_number varchar(100) NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wms.outbound_shipments (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        order_id integer REFERENCES wms.orders(id)
      );
    `);

    for (const file of MIGRATIONS) {
      const sql = readFileSync(resolve(process.cwd(), "migrations", file), "utf8");
      await pool.query(sql);
    }

    await pool.query(`
      ALTER TABLE dropship.dropship_store_connections
        ADD COLUMN IF NOT EXISTS provider_environment varchar(30),
        ADD COLUMN IF NOT EXISTS external_account_identity_scheme varchar(40),
        ADD COLUMN IF NOT EXISTS external_account_verified_at timestamptz;
      CREATE UNIQUE INDEX IF NOT EXISTS dropship_store_conn_owner_identity_idx
        ON dropship.dropship_store_connections (id, vendor_id);
    `);
    // The no-listings path also checks the import backlog. This membership
    // fixture omits the publication invalidation triggers required by the full
    // sync-back migration. Keep the real unmatched-order constraints.
    await pool.query(migration(
      "900000027000019000001_dropship_ebay_sync_back.sql",
      "CREATE TABLE dropship.dropship_unmatched_marketplace_orders (",
      "CREATE INDEX dropship_unmatched_open_item_idx",
    ));
    for (const file of [
      "0728_dropship_listing_config_revision.sql",
      "900000092000022380001_dropship_store_withdrawal.sql",
    ]) {
      await pool.query(readFileSync(resolve(process.cwd(), "migrations", file), "utf8"));
    }

    const chRes = await pool.query<{ id: number }>(
      `INSERT INTO channels.channels (name, type, provider, status)
       VALUES ('Dropship OMS', 'dropship', 'dropship', 'active')
       RETURNING id`,
    );
    dropshipChannelId = chRes.rows[0].id;
    await pool.query(
      `INSERT INTO public.app_settings (id, dropship_channel_id, dropship_channel_gate_legacy_fallback)
       VALUES (1, $1, false)
       ON CONFLICT (id) DO UPDATE
         SET dropship_channel_id = EXCLUDED.dropship_channel_id,
             dropship_channel_gate_legacy_fallback = EXCLUDED.dropship_channel_gate_legacy_fallback`,
      [dropshipChannelId],
    );

    const prodRes = await pool.query<{ id: number }>(
      `INSERT INTO catalog.products (sku, name, shopify_product_id, is_active)
       VALUES ('B3-PROD-1', 'Top Loader Case', '99100', true)
       RETURNING id`,
    );
    const varRes = await pool.query<{ id: number }>(
      `INSERT INTO catalog.product_variants (product_id, sku, name, shopify_variant_id, units_per_variant, is_active)
       VALUES ($1, 'B3-VAR-1', 'Case of 1000', '99101', 1, true)
       RETURNING id`,
      [prodRes.rows[0].id],
    );
    variantId = varRes.rows[0].id;
    await pool.query(
      `INSERT INTO public.shopify_variants (id, product_id, price) VALUES ('99101', '99100', 55.00)
       ON CONFLICT (id) DO NOTHING`,
    );
  });

  afterAll(async () => {
    if (pool) await pool.end();
  });

  it("atomically consumes a single-use SSO handoff nonce under concurrent PostgreSQL replay", async () => {
    await pool.query(
      `INSERT INTO membership.members (id, email, status) VALUES ('mem-b3-sso', 'sso-seller@cardshellz.test', 'active')`,
    );
    await pool.query(
      `INSERT INTO membership.plans (id, name, includes_dropship, is_active) VALUES ('plan-b3-sso', '.ops Pro', false, true)`,
    );
    await pool.query(
      `INSERT INTO membership.plan_channel_access (plan_id, channel_id, enabled) VALUES ('plan-b3-sso', $1, true)`,
      [dropshipChannelId],
    );
    await pool.query(
      `INSERT INTO membership.member_subscriptions (id, member_id, plan_id, status, billing_status, cycle_ends_at)
       VALUES ('sub-b3-sso', 'mem-b3-sso', 'plan-b3-sso', 'active', 'current', $1)`,
      [new Date(T0.getTime() + 30 * 86_400_000)],
    );

    const entitlementAdapter = new ShellzClubEntitlementAdapter(pool, { now: () => T0 });
    const authService = new DropshipAuthService({
      identity: entitlementAdapter,
      entitlement: entitlementAdapter,
      authIdentities: new PgDropshipAuthIdentityRepository(pool),
      passwordHasher: { algorithm: "test", hash: async (v) => v, verify: async () => false },
      emailSender: { sendVerificationCode: async () => undefined },
      codeGenerator: { generateCode: () => "123456" },
      clock: { now: () => T0 },
      logger: silentLogger(),
      challengeSecret: "c".repeat(32),
      ssoHandoffVerifier: new HmacDropshipSsoHandoffVerifier(SSO_SECRET),
    });

    const iat = Math.floor(T0.getTime() / 1000);
    const token = signDropshipSsoHandoffToken({
      iss: "shellz-club-app",
      aud: "cardshellz-ops",
      memberId: "mem-b3-sso",
      email: "sso-seller@cardshellz.test",
      jti: "b3_race_nonce_00000001",
      iat,
      exp: iat + 60,
    }, SSO_SECRET);

    const outcomes = await Promise.allSettled([
      authService.exchangeSsoHandoff({ token }),
      authService.exchangeSsoHandoff({ token }),
      authService.exchangeSsoHandoff({ token }),
      authService.exchangeSsoHandoff({ token }),
    ]);

    const fulfilled = outcomes.filter((item): item is PromiseFulfilledResult<Awaited<ReturnType<typeof authService.exchangeSsoHandoff>>> => item.status === "fulfilled");
    const rejected = outcomes.filter((item): item is PromiseRejectedResult => item.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0].value).toMatchObject({
      memberId: "mem-b3-sso",
      cardShellzEmail: "sso-seller@cardshellz.test",
      authMethod: "sso_handoff",
      entitlementStatus: "active",
    });
    expect(rejected).toHaveLength(3);
    for (const item of rejected) {
      expect(item.reason).toMatchObject({ code: "DROPSHIP_SSO_TOKEN_REPLAYED" });
    }
  });

  it("selects the dropship-eligible subscription for multi-subscription members and blocks product cost reads as soon as cycle_ends_at expires", async () => {
    await pool.query(
      `INSERT INTO membership.members (id, email, status) VALUES ('mem-b3-multi', 'multi@cardshellz.test', 'active')`,
    );
    await pool.query(
      `INSERT INTO membership.plans (id, name, includes_dropship, is_active) VALUES
         ('plan-b3-club', 'Shellz Club Retail', false, true),
         ('plan-b3-ops', '.ops Wholesale', false, true)`,
    );
    await pool.query(
      `INSERT INTO membership.plan_channel_access (plan_id, channel_id, enabled)
       VALUES ('plan-b3-ops', $1, true)`,
      [dropshipChannelId],
    );
    await pool.query(
      `INSERT INTO membership.plan_variant_overrides
         (id, plan_id, variant_id, product_id, override_type, fixed_price, is_active)
       VALUES ('ovr-b3-1', 'plan-b3-ops', '99101', '99100', 'fixed_price', 42.50, true)`,
    );

    // Newer non-dropship subscription + older active pending_cancellation .ops subscription still in paid cycle:
    const cycleEndsAt = new Date(T0.getTime() + 2 * 3_600_000);
    await pool.query(
      `INSERT INTO membership.member_subscriptions (id, member_id, plan_id, status, billing_status, cycle_ends_at, created_at)
       VALUES
         ('sub-b3-ops', 'mem-b3-multi', 'plan-b3-ops', 'pending_cancellation', 'current', $1, $2),
         ('sub-b3-club', 'mem-b3-multi', 'plan-b3-club', 'active', 'current', NULL, $3)`,
      [cycleEndsAt, new Date(T0.getTime() - 86_400_000), T0],
    );

    let currentNow = T0;
    const entitlementAdapter = new ShellzClubEntitlementAdapter(pool, { now: () => currentNow });
    const provisioningRepo = new PgDropshipVendorProvisioningRepository(pool);
    const provisioningService = new DropshipVendorProvisioningService({
      entitlement: entitlementAdapter,
      repository: provisioningRepo,
      clock: { now: () => currentNow },
      logger: silentLogger(),
    });

    const provisioned = await provisioningService.provisionForMember("mem-b3-multi");
    expect(provisioned.vendor).toMatchObject({
      currentSubscriptionId: "sub-b3-ops",
      currentPlanId: "plan-b3-ops",
      entitlementStatus: "active",
    });

    const costAdapter = new PgShellzClubProductCostAdapter(pool, undefined, true, { now: () => currentNow });
    const activeCost = await costAdapter.loadProductCosts({
      vendorId: provisioned.vendor.vendorId,
      productVariantIds: [variantId],
    });
    expect(activeCost.get(variantId)).toMatchObject({
      status: "available",
      unitCostCents: 4250,
    });

    // Once cycle_ends_at passes — even BEFORE dropship_vendors.entitlement_status is synced —
    // live product-cost evaluation fails closed immediately!
    currentNow = new Date(cycleEndsAt.getTime() + 1_000);
    const expiredCost = await costAdapter.loadProductCosts({
      vendorId: provisioned.vendor.vendorId,
      productVariantIds: [variantId],
    });
    expect(expiredCost.get(variantId)).toMatchObject({
      status: "unavailable",
      issue: "plan_unavailable",
    });
  });

  it("reconciles 72h membership grace -> lapsed standing and retains store tokens during 72h disconnect wind-down before purging", async () => {
    await pool.query(
      `INSERT INTO membership.members (id, email, status) VALUES ('mem-b3-grace', 'grace@cardshellz.test', 'active')`,
    );
    await pool.query(
      `INSERT INTO membership.plans (id, name, includes_dropship, is_active) VALUES ('plan-b3-grace', '.ops', false, true)`,
    );
    await pool.query(
      `INSERT INTO membership.plan_channel_access (plan_id, channel_id, enabled) VALUES ('plan-b3-grace', $1, true)`,
      [dropshipChannelId],
    );
    await pool.query(
      `INSERT INTO membership.member_subscriptions (id, member_id, plan_id, status, billing_status, cycle_ends_at)
       VALUES ('sub-b3-grace', 'mem-b3-grace', 'plan-b3-grace', 'active', 'current', $1)`,
      [new Date(T0.getTime() + 30 * 86_400_000)],
    );

    let currentNow = T0;
    const entitlementAdapter = new ShellzClubEntitlementAdapter(pool, { now: () => currentNow });
    const provisioningRepo = new PgDropshipVendorProvisioningRepository(pool);
    const provisioningService = new DropshipVendorProvisioningService({
      entitlement: entitlementAdapter,
      repository: provisioningRepo,
      clock: { now: () => currentNow },
      logger: silentLogger(),
    });
    const standingRepo = new PgDropshipVendorStandingRepository(pool);
    const storeRepo = new PgDropshipStoreConnectionRepository(pool);
    const tokenCipher = new AesGcmDropshipStoreTokenCipher(Buffer.from(TOKEN_CIPHER_KEY, "base64"), "k1");
    const credentialRepo = new PgDropshipMarketplaceCredentialRepository(pool, {
      tokenCipher,
      logger: silentLogger(),
    });

    const created = await provisioningService.provisionForMember("mem-b3-grace");
    const activeVendor = await provisioningRepo.activateVendor({
      vendorId: created.vendor.vendorId,
      activatedAt: currentNow,
    });
    expect(activeVendor.status).toBe("active");

    // Connect an eBay store with encrypted access + refresh tokens:
    const accessTokenRec = tokenCipher.seal({
      tokenKind: "access",
      token: "ebay-access-secret-1",
      vendorId: activeVendor.vendorId,
      platform: "ebay",
      expiresAt: new Date(T0.getTime() + 7_200_000),
    });
    const refreshTokenRec = tokenCipher.seal({
      tokenKind: "refresh",
      token: "ebay-refresh-secret-1",
      vendorId: activeVendor.vendorId,
      platform: "ebay",
      expiresAt: null,
    });
    const store = await storeRepo.connectStore({
      vendorId: activeVendor.vendorId,
      platform: "ebay",
      externalAccountId: "ebay-seller-b3",
      providerEnvironment: "production",
      externalAccountIdentityScheme: "provider_user_id",
      externalAccountVerifiedAt: currentNow,
      externalDisplayName: "B3 Seller Store",
      shopDomain: null,
      accessTokenRef: accessTokenRec.tokenRef,
      refreshTokenRef: refreshTokenRec.tokenRef,
      tokenExpiresAt: accessTokenRec.expiresAt,
      tokenRecords: [accessTokenRec, refreshTokenRec],
      config: {},
      oauthIntent: "connect",
      targetStoreConnectionId: null,
      expectedTargetConnectionUpdatedAt: null,
      connectedAt: currentNow,
    });

    const lifecycleService = new DropshipLifecycleReconciliationService({
      vendorListing: provisioningRepo,
      vendorProvisioning: provisioningService,
      storeConnections: storeRepo,
      clock: { now: () => currentNow },
      logger: silentLogger(),
    });

    // Subscription enters billing_status = 'past_due' -> hourly sweep puts vendor into 72h membership_grace pause!
    await pool.query(
      `UPDATE membership.member_subscriptions SET billing_status = 'past_due' WHERE id = 'sub-b3-grace'`,
    );
    const sweep1 = await lifecycleService.reconcileLifecycle({ workerId: "w-b3", limit: 50 });
    expect(sweep1.entitlements.graceEnteredCount).toBeGreaterThanOrEqual(1);

    const graceStanding = await standingRepo.getStanding(activeVendor.vendorId);
    expect(graceStanding).toMatchObject({
      status: "paused",
      standingReason: "membership_grace",
    });
    const mismatchesDuringGrace = await standingRepo.listListingHoldMismatches({ limit: 50 });
    expect(mismatchesDuringGrace.some((row) => row.vendorId === activeVendor.vendorId)).toBe(true);

    // Start store disconnect -> enters 72h grace_period while keeping tokens readable for tracking push!
    const graceEndsAt = new Date(currentNow.getTime() + 72 * 3_600_000);
    const disconnectedInGrace = await storeRepo.disconnectStore({
      vendorId: activeVendor.vendorId,
      storeConnectionId: store.storeConnectionId,
      reason: "Wind down store",
      disconnectedAt: currentNow,
      graceEndsAt,
      idempotencyKey: "b3-disc-1",
    });
    expect(disconnectedInGrace.status).toBe("grace_period");
    expect(disconnectedInGrace.launchReady).toBe(false);
    expect(disconnectedInGrace.graceEndsAt).toEqual(graceEndsAt);
    expect(disconnectedInGrace.withdrawal).toBeUndefined();

    const loadedDuringGrace = await credentialRepo.loadForStoreConnection({
      vendorId: activeVendor.vendorId,
      storeConnectionId: store.storeConnectionId,
      platform: "ebay",
    });
    expect(loadedDuringGrace.accessToken).toBe("ebay-access-secret-1");

    // Advance clock 72 hours -> vendor transitions to 'lapsed' (standing_reason = NULL) AND store tokens are purged!
    currentNow = new Date(T0.getTime() + 72 * 3_600_000);
    const sweep2 = await lifecycleService.reconcileLifecycle({ workerId: "w-b3", limit: 50 });
    expect(sweep2.entitlements.lapsedOrSuspendedCount).toBeGreaterThanOrEqual(1);
    expect(sweep2.storeDisconnectGraceExpiredCount).toBe(1);

    const lapsedStanding = await standingRepo.getStanding(activeVendor.vendorId);
    expect(lapsedStanding).toMatchObject({
      status: "lapsed",
      standingReason: null,
      pausedAt: null,
    });
    // Lapsed vendors ALSO remain in listListingHoldMismatches until listing_hold_state = 'held'!
    const mismatchesWhenLapsed = await standingRepo.listListingHoldMismatches({ limit: 50 });
    expect(mismatchesWhenLapsed.some((row) => row.vendorId === activeVendor.vendorId)).toBe(true);

    const tokenCountAfterExpiry = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM dropship.dropship_store_connection_tokens WHERE store_connection_id = $1`,
      [store.storeConnectionId],
    );
    expect(Number(tokenCountAfterExpiry.rows[0].count)).toBe(0);

    const storeRowAfterExpiry = await pool.query<{ status: string; access_token_ref: string | null }>(
      `SELECT status, access_token_ref FROM dropship.dropship_store_connections WHERE id = $1`,
      [store.storeConnectionId],
    );
    expect(storeRowAfterExpiry.rows[0]).toEqual({
      status: "disconnected",
      access_token_ref: null,
    });
  });
});
