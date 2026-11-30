import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "dotenv";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PgDropshipWalletRepository } from "../../infrastructure/dropship-wallet.repository";
import {
  failPendingFundingWalletLedgerWithClient,
  insertWalletLedgerFullRowWithClient,
  settlePendingFundingWalletLedgerWithClient,
} from "../../infrastructure/dropship-wallet-ledger.writer";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));
config({ path: resolve(process.cwd(), ".env.test") });

const TEST_DB_URL = process.env.ECHELON_TEST_DATABASE_URL;
const DISPOSABLE = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const describeWithDb = TEST_DB_URL && DISPOSABLE ? describe : describe.skip;

const T0 = new Date("2026-11-29T16:30:00.000Z");

const MIGRATIONS = [
  "0086_dropship_v2_foundation.sql",
  "0087_dropship_auth_identity.sql",
  "0092_dropship_store_connection_token_vault.sql",
  "0094_dropship_listing_connection_config.sql",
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
  "900000076000021750002_dropship_batch2_order_fulfillment_fences.sql",
  "900000077000021750003_dropship_batch3_sso_and_entitlement.sql",
  "900000078000021750004_dropship_batch4_immutability_and_ledger_fences.sql",
] as const;

describeWithDb.sequential("Dropship Batch 4 Financial Immutability, Restrict FKs & Lock-Free Wallet Reads (PostgreSQL 17)", () => {
  let pool: pg.Pool;
  let vendorId: number;
  let walletAccountId: number;

  beforeAll(async () => {
    if (!TEST_DB_URL || !DISPOSABLE || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(TEST_DB_URL)) {
      throw new Error("Batch 4 integration tests require an explicitly disposable PostgreSQL database.");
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
        is_active boolean DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS membership.member_subscriptions (
        id varchar PRIMARY KEY,
        member_id varchar NOT NULL REFERENCES membership.members(id),
        plan_id varchar NOT NULL REFERENCES membership.plans(id),
        status text NOT NULL DEFAULT 'active',
        billing_status text DEFAULT 'current',
        cycle_ends_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS channels.channels (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        name text NOT NULL,
        provider text NOT NULL
      );
      CREATE TABLE IF NOT EXISTS catalog.product_lines (id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY, code text NOT NULL, name text NOT NULL);
      CREATE TABLE IF NOT EXISTS catalog.product_categories (id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY, slug text NOT NULL, name text NOT NULL);
      CREATE TABLE IF NOT EXISTS catalog.products (id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY, sku text, name text NOT NULL, is_active boolean NOT NULL DEFAULT true);
      CREATE TABLE IF NOT EXISTS catalog.product_variants (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        product_id integer NOT NULL REFERENCES catalog.products(id),
        sku text NOT NULL,
        name text NOT NULL,
        units_per_variant integer NOT NULL DEFAULT 1,
        hierarchy_level integer NOT NULL DEFAULT 1,
        is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS warehouse.warehouses (
        id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        code text NOT NULL,
        name text NOT NULL,
        warehouse_type text NOT NULL DEFAULT 'operations',
        is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS oms.oms_orders (id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY, channel_id integer, external_order_id text);
      CREATE TABLE IF NOT EXISTS wms.orders (id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY, order_number text);
      CREATE TABLE IF NOT EXISTS wms.outbound_shipments (id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY, order_id integer);
    `);

    for (const file of MIGRATIONS) {
      const sql = readFileSync(resolve(process.cwd(), "migrations", file), "utf8");
      await pool.query(sql);
    }

    await pool.query(`INSERT INTO membership.members (id, email, status) VALUES ('mem_b4', 'b4@example.com', 'active')`);
    const vendorRes = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_vendors (member_id, business_name, email, status, entitlement_status)
       VALUES ('mem_b4', 'Batch 4 Seller', 'b4@example.com', 'active', 'active')
       RETURNING id`,
    );
    vendorId = vendorRes.rows[0]!.id;

    const repo = new PgDropshipWalletRepository(pool);
    const account = await repo.getOrCreateWalletAccount({
      vendorId,
      currency: "USD",
      now: T0,
    });
    walletAccountId = account.walletAccountId;
  });

  afterAll(async () => {
    if (pool) {
      await pool.end();
    }
  });

  it("blocks UPDATE/DELETE on settled wallet ledger rows while permitting valid pending -> settled/failed transitions via DropshipWalletLedgerWriter (DRP-R01, DRP-R13)", async () => {
    const client = await pool.connect();
    let settledId: number;
    let pendingToSettleId: number;
    let pendingToFailId: number;
    try {
      await client.query("BEGIN");
      const settled = await insertWalletLedgerFullRowWithClient(client, {
        walletAccountId,
        vendorId,
        type: "funding",
        status: "settled",
        amountCents: 15_000,
        currency: "USD",
        availableBalanceAfterCents: 15_000,
        pendingBalanceAfterCents: 0,
        rewardsBalanceAfterCents: 0,
        referenceType: "stripe_checkout_session",
        referenceId: "cs_b4_settled",
        idempotencyKey: "idem_b4_settled",
        fundingMethodId: null,
        externalTransactionId: "pi_b4_settled",
        metadata: { autoReload: false },
        createdAt: T0,
        settledAt: T0,
      });
      settledId = settled!.id;

      const pending1 = await insertWalletLedgerFullRowWithClient(client, {
        walletAccountId,
        vendorId,
        type: "funding",
        status: "pending",
        amountCents: 20_000,
        currency: "USD",
        availableBalanceAfterCents: 15_000,
        pendingBalanceAfterCents: 20_000,
        rewardsBalanceAfterCents: 0,
        referenceType: "stripe_payment_intent",
        referenceId: "pi_b4_pending_1",
        idempotencyKey: "idem_b4_pending_1",
        fundingMethodId: null,
        externalTransactionId: "pi_b4_pending_1",
        metadata: { autoReload: true, trigger: "daily" },
        createdAt: T0,
        settledAt: null,
      });
      pendingToSettleId = pending1!.id;

      const pending2 = await insertWalletLedgerFullRowWithClient(client, {
        walletAccountId,
        vendorId,
        type: "funding",
        status: "pending",
        amountCents: 10_000,
        currency: "USD",
        availableBalanceAfterCents: 15_000,
        pendingBalanceAfterCents: 30_000,
        rewardsBalanceAfterCents: 0,
        referenceType: "stripe_payment_intent",
        referenceId: "pi_b4_pending_2",
        idempotencyKey: "idem_b4_pending_2",
        fundingMethodId: null,
        externalTransactionId: "pi_b4_pending_2",
        metadata: { autoReload: true, trigger: "daily" },
        createdAt: T0,
        settledAt: null,
      });
      pendingToFailId = pending2!.id;
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    // 1. DELETE on dropship_wallet_ledger is rejected with SQLSTATE 55000.
    await expect(
      pool.query(`DELETE FROM dropship.dropship_wallet_ledger WHERE id = $1`, [settledId!]),
    ).rejects.toMatchObject({ code: "55000" });

    // 2. UPDATE on settled dropship_wallet_ledger row is rejected with SQLSTATE 55000.
    await expect(
      pool.query(`UPDATE dropship.dropship_wallet_ledger SET amount_cents = 99999 WHERE id = $1`, [settledId!]),
    ).rejects.toMatchObject({ code: "55000" });

    // 3. Tampering with amount_cents during pending -> settled transition is rejected with SQLSTATE 55000.
    await expect(
      pool.query(
        `UPDATE dropship.dropship_wallet_ledger SET status = 'settled', amount_cents = 25000 WHERE id = $1`,
        [pendingToSettleId!],
      ),
    ).rejects.toMatchObject({ code: "55000" });

    // 4. Legal pending -> settled and pending -> failed transitions via DropshipWalletLedgerWriter succeed once, then lock!
    const txClient = await pool.connect();
    try {
      await txClient.query("BEGIN");
      const settledRow = await settlePendingFundingWalletLedgerWithClient(txClient, {
        ledgerEntryId: pendingToSettleId!,
        vendorId,
        availableBalanceAfterCents: 35_000,
        pendingBalanceAfterCents: 10_000,
        fundingMethodId: null,
        externalTransactionId: "pi_b4_pending_1",
        metadata: { settledViaWebhook: true },
        settledAt: new Date(T0.getTime() + 5_000),
      });
      expect(settledRow?.status).toBe("settled");

      const failedRow = await failPendingFundingWalletLedgerWithClient(txClient, {
        ledgerEntryId: pendingToFailId!,
        vendorId,
        availableBalanceAfterCents: 35_000,
        pendingBalanceAfterCents: 0,
        metadata: { failureCode: "insufficient_funds" },
      });
      expect(failedRow?.status).toBe("failed");
      await txClient.query("COMMIT");
    } finally {
      txClient.release();
    }

    await expect(
      pool.query(`UPDATE dropship.dropship_wallet_ledger SET metadata = '{}'::jsonb WHERE id = $1`, [pendingToSettleId!]),
    ).rejects.toMatchObject({ code: "55000" });
  });

  it("enforces append-only immutability on USDC ledger, audit events, insurance pool ledger, and RMA inspections + ON DELETE RESTRICT on vendor history (DRP-R13)", async () => {
    // 1. USDC ledger: pending can settle without changing amount/tx; once settled, UPDATE and DELETE fail with 55000; invalid CHECK still fails with 23514.
    const usdcRes = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_usdc_ledger_entries
         (vendor_id, chain_id, transaction_hash, log_index, amount_atomic_units, confirmations, status, observed_at)
       VALUES ($1, 8453, '0x' || repeat('a', 64), 0, 50000000, 2, 'pending', $2)
       RETURNING id`,
      [vendorId, T0],
    );
    const usdcId = usdcRes.rows[0]!.id;

    await expect(
      pool.query(`UPDATE dropship.dropship_usdc_ledger_entries SET status = 'bogus_status' WHERE id = $1`, [usdcId]),
    ).rejects.toMatchObject({ code: "23514" });

    await pool.query(
      `UPDATE dropship.dropship_usdc_ledger_entries SET status = 'settled', confirmations = 12, settled_at = $2 WHERE id = $1`,
      [usdcId, T0],
    );

    await expect(
      pool.query(`UPDATE dropship.dropship_usdc_ledger_entries SET confirmations = 99 WHERE id = $1`, [usdcId]),
    ).rejects.toMatchObject({ code: "55000" });

    await expect(
      pool.query(`DELETE FROM dropship.dropship_usdc_ledger_entries WHERE id = $1`, [usdcId]),
    ).rejects.toMatchObject({ code: "55000" });

    // 2. Audit events: UPDATE and DELETE fail with 55000.
    const auditRes = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_audit_events (vendor_id, entity_type, entity_id, event_type, actor_type, severity, payload)
       VALUES ($1, 'wallet', '1', 'wallet_funded', 'system', 'info', '{"ok":true}'::jsonb)
       RETURNING id`,
      [vendorId],
    );
    const auditId = auditRes.rows[0]!.id;

    await expect(
      pool.query(`UPDATE dropship.dropship_audit_events SET severity = 'error' WHERE id = $1`, [auditId]),
    ).rejects.toMatchObject({ code: "55000" });
    await expect(
      pool.query(`DELETE FROM dropship.dropship_audit_events WHERE id = $1`, [auditId]),
    ).rejects.toMatchObject({ code: "55000" });

    // 3. RMA + RMA inspection + Insurance pool ledger: UPDATE and DELETE fail with 55000, and parent DELETE restricts with 23503.
    const rmaRes = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_rmas (rma_number, vendor_id, status, return_window_days)
       VALUES ('RMA-B4-0001', $1, 'inspecting', 30)
       RETURNING id`,
      [vendorId],
    );
    const rmaId = rmaRes.rows[0]!.id;

    const inspRes = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_rma_inspections (rma_id, outcome, fault_category, credit_cents, fee_cents)
       VALUES ($1, 'approved', 'carrier', 1500, 0)
       RETURNING id`,
      [rmaId],
    );
    const inspId = inspRes.rows[0]!.id;

    await expect(
      pool.query(`UPDATE dropship.dropship_rma_inspections SET credit_cents = 9999 WHERE id = $1`, [inspId]),
    ).rejects.toMatchObject({ code: "55000" });
    await expect(
      pool.query(`DELETE FROM dropship.dropship_rma_inspections WHERE id = $1`, [inspId]),
    ).rejects.toMatchObject({ code: "55000" });
    await expect(
      pool.query(`DELETE FROM dropship.dropship_rmas WHERE id = $1`, [rmaId]),
    ).rejects.toMatchObject({ code: "23503" });

    const poolRes = await pool.query<{ id: number }>(
      `INSERT INTO dropship.dropship_insurance_pool_ledger (entry_type, amount_cents, currency, rma_id, idempotency_key)
       VALUES ('no_inspection_payout', -1500, 'USD', $1, 'pool_idem_b4_1')
       RETURNING id`,
      [rmaId],
    );
    const poolLedgerId = poolRes.rows[0]!.id;

    await expect(
      pool.query(`UPDATE dropship.dropship_insurance_pool_ledger SET amount_cents = -1 WHERE id = $1`, [poolLedgerId]),
    ).rejects.toMatchObject({ code: "55000" });
    await expect(
      pool.query(`DELETE FROM dropship.dropship_insurance_pool_ledger WHERE id = $1`, [poolLedgerId]),
    ).rejects.toMatchObject({ code: "55000" });

    // 4. Deleting a vendor with financial/audit/RMA history is blocked by ON DELETE RESTRICT (23503).
    await expect(
      pool.query(`DELETE FROM dropship.dropship_vendors WHERE id = $1`, [vendorId]),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("reads wallet overview lock-free while a concurrent transaction holds FOR UPDATE on dropship_wallet_accounts (DRP-R16)", async () => {
    const locker = await pool.connect();
    const reader = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query(
        `SELECT id FROM dropship.dropship_wallet_accounts WHERE vendor_id = $1 FOR UPDATE`,
        [vendorId],
      );

      // Prove that a competing FOR UPDATE lock would time out immediately...
      await reader.query("BEGIN");
      await reader.query(`SET LOCAL lock_timeout = '100ms'`);
      await expect(
        reader.query(
          `SELECT id FROM dropship.dropship_wallet_accounts WHERE vendor_id = $1 FOR UPDATE`,
          [vendorId],
        ),
      ).rejects.toMatchObject({ code: "55P03" });
      await reader.query("ROLLBACK");

      // ...whereas PgDropshipWalletRepository.getOverview completes immediately without blocking!
      const repo = new PgDropshipWalletRepository(pool);
      const overview = await repo.getOverview({
        vendorId,
        ledgerLimit: 10,
        now: T0,
      });
      expect(overview.account.walletAccountId).toBe(walletAccountId);
      expect(overview.recentLedger.length).toBeGreaterThanOrEqual(3);
    } finally {
      await locker.query("ROLLBACK").catch(() => undefined);
      locker.release();
      reader.release();
    }
  });
});
