import type { PoolClient, QueryResultRow } from "pg";
import type { DropshipWalletLedgerRecord } from "../application/dropship-wallet-service";

export interface WalletLedgerQueryClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query<R extends QueryResultRow = any>(text: string, values?: any[]): Promise<{ rows: R[] }>;
}

export interface RawWalletLedgerRow extends QueryResultRow {
  id: number;
  wallet_account_id: number | null;
  vendor_id: number;
  type: DropshipWalletLedgerRecord["type"];
  status: DropshipWalletLedgerRecord["status"];
  amount_cents: string | number;
  currency: string;
  available_balance_after_cents: string | number | null;
  pending_balance_after_cents: string | number | null;
  rewards_balance_after_cents?: string | number | null;
  reference_type: string | null;
  reference_id: string | null;
  idempotency_key: string | null;
  funding_method_id: number | null;
  external_transaction_id: string | null;
  metadata: Record<string, unknown> | null;
  created_at: Date;
  settled_at: Date | null;
}

/**
 * Sole file-ratcheted writer for `dropship.dropship_wallet_ledger` (`DRP-R01`).
 *
 * Every insert or pending->settled/failed state transition on `dropship.dropship_wallet_ledger`
 * across wallet funding, order acceptance, marketplace cancellation refunds, RMA inspection,
 * return-case settlement, and no-inspection insurance payouts MUST route through this module.
 * Enforced mechanically by `dropship-batch4-isolation-and-ledger-guard.test.ts` and `writer-ratchet`.
 */
export async function insertWalletLedgerFullRowWithClient(
  client: WalletLedgerQueryClient,
  input: {
    walletAccountId: number;
    vendorId: number;
    type: DropshipWalletLedgerRecord["type"];
    status: DropshipWalletLedgerRecord["status"];
    amountCents: number;
    currency: string;
    availableBalanceAfterCents: number;
    pendingBalanceAfterCents: number;
    referenceType: string;
    referenceId: string;
    idempotencyKey: string;
    fundingMethodId: number | null;
    externalTransactionId: string | null;
    metadata: Record<string, unknown>;
    createdAt: Date;
    settledAt: Date | null;
    rewardsBalanceAfterCents: number;
  },
): Promise<RawWalletLedgerRow | undefined> {
  const result = await client.query<RawWalletLedgerRow>(
    `INSERT INTO dropship.dropship_wallet_ledger
      (wallet_account_id, vendor_id, type, status, amount_cents, currency,
       available_balance_after_cents, pending_balance_after_cents,
       reference_type, reference_id, idempotency_key, funding_method_id,
       external_transaction_id, metadata, created_at, settled_at,
       rewards_balance_after_cents)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
             $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17)
     RETURNING id, wallet_account_id, vendor_id, type, status, amount_cents, currency,
               available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
               reference_type, reference_id, idempotency_key, funding_method_id,
               external_transaction_id, metadata, created_at, settled_at`,
    [
      input.walletAccountId,
      input.vendorId,
      input.type,
      input.status,
      input.amountCents,
      input.currency,
      input.availableBalanceAfterCents,
      input.pendingBalanceAfterCents,
      input.referenceType,
      input.referenceId,
      input.idempotencyKey,
      input.fundingMethodId,
      input.externalTransactionId,
      JSON.stringify(input.metadata),
      input.createdAt,
      input.settledAt,
      input.rewardsBalanceAfterCents,
    ],
  );
  return result.rows[0];
}

export async function settlePendingFundingWalletLedgerWithClient(
  client: WalletLedgerQueryClient,
  input: {
    ledgerEntryId: number;
    vendorId: number;
    availableBalanceAfterCents: number;
    pendingBalanceAfterCents: number;
    fundingMethodId: number | null;
    externalTransactionId: string | null;
    metadata: Record<string, unknown>;
    settledAt: Date;
  },
): Promise<RawWalletLedgerRow | undefined> {
  const result = await client.query<RawWalletLedgerRow>(
    `UPDATE dropship.dropship_wallet_ledger
     SET status = 'settled',
        available_balance_after_cents = $3,
        pending_balance_after_cents = $4,
        funding_method_id = $5,
        external_transaction_id = $6,
        metadata = $7::jsonb,
        settled_at = $8
     WHERE id = $1
       AND vendor_id = $2
       AND type = 'funding'
       AND status = 'pending'
     RETURNING id, wallet_account_id, vendor_id, type, status, amount_cents, currency,
               available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
               reference_type, reference_id, idempotency_key, funding_method_id,
               external_transaction_id, metadata, created_at, settled_at`,
    [
      input.ledgerEntryId,
      input.vendorId,
      input.availableBalanceAfterCents,
      input.pendingBalanceAfterCents,
      input.fundingMethodId,
      input.externalTransactionId,
      JSON.stringify(input.metadata),
      input.settledAt,
    ],
  );
  return result.rows[0];
}

export async function failPendingFundingWalletLedgerWithClient(
  client: WalletLedgerQueryClient,
  input: {
    ledgerEntryId: number;
    vendorId: number;
    availableBalanceAfterCents: number;
    pendingBalanceAfterCents: number;
    metadata: Record<string, unknown>;
  },
): Promise<RawWalletLedgerRow | undefined> {
  const result = await client.query<RawWalletLedgerRow>(
    `UPDATE dropship.dropship_wallet_ledger
     SET status = 'failed',
         available_balance_after_cents = $3,
         pending_balance_after_cents = $4,
         metadata = $5::jsonb
     WHERE id = $1
       AND vendor_id = $2
       AND type = 'funding'
       AND status = 'pending'
     RETURNING id, wallet_account_id, vendor_id, type, status, amount_cents, currency,
               available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
               reference_type, reference_id, idempotency_key, funding_method_id,
               external_transaction_id, metadata, created_at, settled_at`,
    [
      input.ledgerEntryId,
      input.vendorId,
      input.availableBalanceAfterCents,
      input.pendingBalanceAfterCents,
      JSON.stringify(input.metadata),
    ],
  );
  return result.rows[0];
}

export async function insertOrderAcceptanceLedgerEntryWithClient(
  client: WalletLedgerQueryClient,
  input: {
    walletAccountId: number;
    vendorId: number;
    type: "order_debit" | "rewards_spent" | "advance_fee";
    referenceType: "order_intake" | "order_intake_rewards" | "order_intake_advance_fee";
    amountCents: number;
    currency: string;
    availableBalanceAfterCents: number;
    pendingBalanceAfterCents: number;
    referenceId: string;
    idempotencyKey: string;
    metadata: Record<string, unknown>;
    occurredAt: Date;
    rewardsBalanceAfterCents: number;
  },
): Promise<{ id: number } | undefined> {
  const result = await client.query<{ id: number }>(
    `INSERT INTO dropship.dropship_wallet_ledger
      (wallet_account_id, vendor_id, type, status, amount_cents, currency,
       available_balance_after_cents, pending_balance_after_cents,
       reference_type, reference_id, idempotency_key, metadata, created_at, settled_at,
       rewards_balance_after_cents)
     VALUES ($1, $2, '${input.type}', 'settled', $3, $4,
       $5, $6,
       '${input.referenceType}', $7, $8, $9::jsonb, $10, $10,
       $11)
     RETURNING id`,
    [
      input.walletAccountId,
      input.vendorId,
      input.amountCents,
      input.currency,
      input.availableBalanceAfterCents,
      input.pendingBalanceAfterCents,
      input.referenceId,
      input.idempotencyKey,
      JSON.stringify(input.metadata),
      input.occurredAt,
      input.rewardsBalanceAfterCents,
    ],
  );
  return result.rows[0];
}

export async function insertMarketplaceCancelRefundLedgerWithClient(
  client: WalletLedgerQueryClient,
  input: {
    walletAccountId: number;
    vendorId: number;
    type: "refund_credit" | "rewards_reinstated";
    amountCents: number;
    currency: string;
    availableAfter: number;
    pendingAfter: number;
    rewardsAfter: number;
    referenceType: string;
    referenceId: string;
    idempotencyKey: string;
    metadata: Record<string, unknown>;
    at: Date;
  },
): Promise<{ id: number } | undefined> {
  const result = await client.query<{ id: number }>(
    `INSERT INTO dropship.dropship_wallet_ledger
      (wallet_account_id, vendor_id, type, status, amount_cents, currency, available_balance_after_cents, pending_balance_after_cents,
       rewards_balance_after_cents, reference_type, reference_id, idempotency_key, metadata, created_at, settled_at)
    VALUES ($1, $2, $3, 'settled', $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $13) RETURNING id`,
    [
      input.walletAccountId,
      input.vendorId,
      input.type,
      input.amountCents,
      input.currency,
      input.availableAfter,
      input.pendingAfter,
      input.rewardsAfter,
      input.referenceType,
      input.referenceId,
      input.idempotencyKey,
      JSON.stringify(input.metadata),
      input.at,
    ],
  );
  return result.rows[0];
}

export async function insertNoInspectionPoolCreditLedgerWithClient(
  client: WalletLedgerQueryClient,
  input: {
    walletAccountId: number;
    vendorId: number;
    creditCents: number;
    currency: string;
    availableBalanceAfterCents: number;
    pendingBalanceAfterCents: number;
    referenceId: string;
    idempotencyKey: string;
    metadata: Record<string, unknown>;
    occurredAt: Date;
  },
): Promise<{ id: number } | undefined> {
  const result = await client.query<{ id: number }>(
    `INSERT INTO dropship.dropship_wallet_ledger
      (wallet_account_id, vendor_id, type, status, amount_cents, currency,
       available_balance_after_cents, pending_balance_after_cents,
       reference_type, reference_id, idempotency_key, metadata, created_at, settled_at)
     VALUES ($1, $2, 'insurance_pool_credit', 'settled', $3, $4, $5, $6,
             'dropship_rma_no_inspection', $7, $8, $9::jsonb, $10, $10)
     RETURNING id`,
    [
      input.walletAccountId,
      input.vendorId,
      input.creditCents,
      input.currency,
      input.availableBalanceAfterCents,
      input.pendingBalanceAfterCents,
      input.referenceId,
      input.idempotencyKey,
      JSON.stringify(input.metadata),
      input.occurredAt,
    ],
  );
  return result.rows[0];
}

export async function insertReturnCaseSettlementLedgerWithClient(
  client: WalletLedgerQueryClient,
  input: {
    walletAccountId: number;
    vendorId: number;
    type: "return_credit" | "insurance_pool_credit" | "return_fee";
    amountCents: number;
    currency: string;
    availableBalanceAfterCents: number;
    pendingBalanceAfterCents: number;
    referenceId: string;
    idempotencyKey: string;
    metadata: Record<string, unknown>;
    occurredAt: Date;
  },
): Promise<Array<{ id: number | string }>> {
  const result = await client.query<{ id: number | string }>(
    `INSERT INTO dropship.dropship_wallet_ledger
      (wallet_account_id, vendor_id, type, status, amount_cents, currency,
       available_balance_after_cents, pending_balance_after_cents,
       reference_type, reference_id, idempotency_key, metadata, created_at, settled_at)
     VALUES ($1, $2, $3, 'settled', $4, $5, $6, $7,
             'return_case_vendor_settlement', $8, $9, $10::jsonb, $11, $11)
     RETURNING id`,
    [
      input.walletAccountId,
      input.vendorId,
      input.type,
      input.amountCents,
      input.currency,
      input.availableBalanceAfterCents,
      input.pendingBalanceAfterCents,
      input.referenceId,
      input.idempotencyKey,
      JSON.stringify(input.metadata),
      input.occurredAt,
    ],
  );
  return result.rows;
}

export async function insertRmaSettlementLedgerWithClient(
  client: WalletLedgerQueryClient,
  input: {
    walletAccountId: number;
    vendorId: number;
    type: DropshipWalletLedgerRecord["type"];
    amountCents: number;
    availableBalanceAfterCents: number;
    pendingBalanceAfterCents: number;
    rewardsBalanceAfterCents: number | null;
    referenceId: string;
    idempotencyKey: string;
    metadata: Record<string, unknown>;
    createdAt: Date;
  },
): Promise<RawWalletLedgerRow | undefined> {
  const result = await client.query<RawWalletLedgerRow>(
    `INSERT INTO dropship.dropship_wallet_ledger
      (wallet_account_id, vendor_id, type, status, amount_cents, currency,
       available_balance_after_cents, pending_balance_after_cents,
       rewards_balance_after_cents,
       reference_type, reference_id, idempotency_key, metadata, created_at, settled_at)
     VALUES ($1, $2, $3, 'settled', $4, 'USD', $5, $6,
             $11,
             'dropship_rma', $7, $8, $9::jsonb, $10, $10)
     RETURNING id, wallet_account_id, vendor_id, type, status, amount_cents, currency,
               available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
               reference_type, reference_id, idempotency_key, funding_method_id,
               external_transaction_id, metadata, created_at, settled_at`,
    [
      input.walletAccountId,
      input.vendorId,
      input.type,
      input.amountCents,
      input.availableBalanceAfterCents,
      input.pendingBalanceAfterCents,
      input.referenceId,
      input.idempotencyKey,
      JSON.stringify(input.metadata),
      input.createdAt,
      input.rewardsBalanceAfterCents,
    ],
  );
  return result.rows[0];
}
