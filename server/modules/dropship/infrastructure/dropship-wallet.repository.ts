import type { Pool, PoolClient } from "pg";
import { isDeepStrictEqual } from "node:util";
import { linkVendorLedgerOrders } from "./dropship-wallet-orders.reader";
import { HISTORICAL_UNRESOLVED_AUTO_RELOAD_SQL } from "./dropship-auto-reload.sql";
import { decideAutoReloadRecovery } from "../domain/auto-reload-recovery";
import type { DropshipVendorStatus } from "../../../../shared/schema/dropship.schema";
import { roundHalfUp } from "../../../../shared/utils/money";
import { pool as defaultPool } from "../../../db";
import { DropshipError } from "../domain/errors";
import type { WalletDepositCredit } from "../domain/wallet-deposit";
import {
  FUNDING_METHOD_ARCHIVED_AT_KEY,
  FUNDING_METHOD_ARCHIVED_BY_MEMBER_KEY,
  FUNDING_METHOD_FINANCIAL_CONNECTIONS_ACCOUNT_KEY,
  FUNDING_METHOD_PROVIDER_DETACH_KEY,
} from "../domain/funding-method";
import { decideFundingMethodRemoval } from "../domain/funding-method-removal";
import type { DropshipAdvanceContext } from "../domain/acceptance-funding";
import { decideFundingReversal } from "../domain/funding-reversal";
import { decideRewardsAccrual, decideRewardsClawback, type DropshipRewardsRail } from "../domain/wallet-rewards";
import { isRewardsLotDue, orderRewardsLotsForUse, rewardsLotExpiresAt } from "../domain/wallet-rewards-expiry";
import { loadRewardsPolicyInForceWithClient } from "./dropship-wallet-rewards.reader";
import { WALLET_CLOSURE_REFUND_REFERENCE_TYPE } from "./dropship-finance-sql";
import {
  failPendingFundingWalletLedgerWithClient,
  insertWalletLedgerFullRowWithClient,
  settlePendingFundingWalletLedgerWithClient,
} from "./dropship-wallet-ledger.writer";
import {
  addEarnedRewardsLotWithClient,
  countRewardsLotExpiriesWithClient,
  loadRewardsNextExpiryWithClient,
  reconcileRewardsLotsWithClient,
  restoreRewardsToLotsWithClient,
  takeRewardsFromLotsWithClient,
} from "./dropship-wallet-rewards-lots";
import type {
  DropshipExpiredRewardsLot,
  DropshipRewardsExpiryAccountOutcome,
  DropshipRewardsExpiryAccountRef,
  DropshipRewardsExpiryRepository,
} from "../application/dropship-wallet-rewards-expiry-service";
import { pauseDropshipVendorWithClient } from "./dropship-vendor-standing.repository";
import { usdcTransactionReferenceId } from "../application/dropship-wallet-service";
import { loadAdvancePolicyWithClient, loadAdvanceSourcesWithClient } from "./dropship-advance.reader";
import type {
  SetDropshipRewardsSpendPreferenceRepositoryInput,
  ArchiveDropshipFundingMethodRepositoryInput,
  ConfigureDropshipAutoReloadRepositoryInput,
  CreateDropshipConfirmedUsdcFundingRepositoryInput,
  CreateDropshipWalletFundingLedgerInput,
  CreateDropshipWalletOrderDebitInput,
  DropshipAutoReloadSettingRecord,
  DropshipBankBalanceVerificationRecord,
  DropshipConfirmedUsdcFundingResult,
  DropshipFundingReinstatementRepositoryResult,
  DropshipFundingReversalRepositoryResult,
  DropshipFundingMethodMutationResult,
  DropshipFundingMethodRecord,
  DropshipUsdcLedgerEntryRecord,
  DropshipWalletAccountRecord,
  DropshipWalletLedgerRecord,
  DropshipWalletFundingFailureRepositoryResult,
  DropshipWalletMutationResult,
  DropshipWalletOverview,
  DropshipWalletRepository,
  FailDropshipPendingFundingRepositoryInput,
  RecordDropshipBankBalanceVerificationRepositoryInput,
  RecordDropshipFundingMethodDetachOutcomeRepositoryInput,
  ReinstateDropshipReversedFundingRepositoryInput,
  ReverseDropshipSettledFundingRepositoryInput,
  UpsertDropshipFundingMethodRepositoryInput,
  ClaimDropshipAutoReloadAttemptRepositoryInput,
  ClaimDropshipAutoReloadAttemptRepositoryResult,
  FailDropshipAutoReloadAttemptRepositoryInput,
  RecordDropshipStripeWebhookInboxRepositoryInput,
  DropshipStripeWebhookInboxClaimResult,
  DropshipUsdcDepositLedgerRepository,
  DropshipUsdcDepositLedgerResult,
  ObserveDropshipUsdcDepositRepositoryInput,
  RecordDropshipUsdcDepositMovedRepositoryInput,
  SettleDropshipUsdcDepositRepositoryInput,
  VoidDropshipUsdcDepositRepositoryInput,
} from "../application/dropship-wallet-service";

interface WalletAccountRow {
  id: number;
  vendor_id: number;
  available_balance_cents: string | number;
  pending_balance_cents: string | number;
  rewards_balance_cents: string | number;
  currency: string;
  status: string;
  created_at: Date;
  updated_at: Date;
}

interface FundingMethodRow {
  id: number;
  vendor_id: number;
  rail: DropshipFundingMethodRecord["rail"];
  status: string;
  provider_customer_id: string | null;
  provider_payment_method_id: string | null;
  usdc_wallet_address: string | null;
  display_label: string | null;
  is_default: boolean;
  metadata: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

interface FundingMethodMutationRow extends FundingMethodRow {
  inserted: boolean;
}

interface AutoReloadRow {
  id: number;
  vendor_id: number;
  funding_method_id: number | null;
  enabled: boolean;
  minimum_balance_cents: string | number;
  max_single_reload_cents: string | number | null;
  top_up_amount_cents: string | number | null;
  payment_hold_timeout_minutes: number;
  acknowledged_card_fee_bps: number | null;
  acknowledged_at: Date | null;
  spend_rewards_first: boolean;
  created_at: Date;
  updated_at: Date;
}

interface WalletLedgerRow {
  id: number;
  wallet_account_id: number | null;
  vendor_id: number;
  type: DropshipWalletLedgerRecord["type"];
  status: DropshipWalletLedgerRecord["status"];
  amount_cents: string | number;
  currency: string;
  available_balance_after_cents: string | number | null;
  pending_balance_after_cents: string | number | null;
  rewards_balance_after_cents: string | number | null;
  reference_type: string | null;
  reference_id: string | null;
  idempotency_key: string | null;
  funding_method_id: number | null;
  external_transaction_id: string | null;
  metadata: Record<string, unknown> | null;
  created_at: Date;
  settled_at: Date | null;
}

interface BalanceVerificationRow {
  id: number;
  vendor_id: number;
  funding_method_id: number;
  provider: string;
  provider_account_id: string;
  status: string;
  source: string;
  available_cents: string | number | null;
  currency: string | null;
  balance_as_of: Date | null;
  provider_event_id: string | null;
  created_at: Date;
}

interface UsdcLedgerRow {
  id: number;
  vendor_id: number;
  wallet_ledger_id: number | null;
  chain_id: number;
  transaction_hash: string;
  from_address: string | null;
  to_address: string | null;
  amount_atomic_units: string | number;
  confirmations: number;
  status: string;
  observed_at: Date;
  settled_at: Date | null;
  log_index: number | null;
  block_number: string | number | null;
  block_hash: string | null;
  token_address: string | null;
  deposit_address_id: number | null;
  dust_atomic_units: string | number | null;
  voided_at: Date | null;
}

/** Every column of a USDC observation, for SELECT and RETURNING alike. */
const USDC_LEDGER_COLUMNS = `id, vendor_id, wallet_ledger_id, chain_id, transaction_hash,
            from_address, to_address, amount_atomic_units, confirmations,
            status, observed_at, settled_at, log_index, block_number, block_hash,
            token_address, deposit_address_id, dust_atomic_units, voided_at`;

export class PgDropshipWalletRepository
  implements DropshipWalletRepository, DropshipUsdcDepositLedgerRepository, DropshipRewardsExpiryRepository {
  constructor(private readonly dbPool: Pool = defaultPool) {}

  async readDepositCredit(input: {
    memberId: string;
    vendorId: number;
    providerPaymentIntentId: string | null;
  }): Promise<{ credit: WalletDepositCredit | null } | null> {
    // One snapshot, independent of the visible statement page. The reference
    // pair is unique. A credit can have several disputes, each won separately.
    // A late payment failure is keyed by credit id. It is never reinstated by a dispute.
    const result = await this.dbPool.query<{
      reference_id: string | null;
      status: WalletDepositCredit["status"];
      amount_cents: string;
      currency: string;
      metadata: Record<string, unknown> | null;
      failed_reversal_id: number | null;
      reversal_id: number | null;
      reinstatement_id: number | null;
    }>(
      `SELECT c.reference_id, c.status, c.amount_cents, c.currency, c.metadata,
              f.id AS failed_reversal_id, r.id AS reversal_id, i.id AS reinstatement_id
       FROM dropship.dropship_vendors v
       LEFT JOIN dropship.dropship_wallet_ledger c
         ON c.vendor_id = v.id AND c.type = 'funding'
        AND c.reference_type = 'stripe_payment_intent' AND c.reference_id = $3
       LEFT JOIN dropship.dropship_wallet_ledger f
         ON f.vendor_id = v.id AND f.wallet_account_id = c.wallet_account_id
        AND f.type = 'funding_reversal' AND f.status = 'settled'
        AND f.reference_type = $6 AND f.reference_id = c.id::text
       LEFT JOIN dropship.dropship_wallet_ledger r
         ON r.vendor_id = v.id AND r.wallet_account_id = c.wallet_account_id
        AND r.type = 'funding_reversal' AND r.status = 'settled' AND r.reference_type = $4
        AND r.metadata->>'fundingLedgerEntryId' = c.id::text
       LEFT JOIN dropship.dropship_wallet_ledger i
         ON i.vendor_id = v.id AND i.wallet_account_id = c.wallet_account_id
        AND i.type = 'funding_reinstated' AND i.status = 'settled'
        AND i.reference_type = $5 AND i.reference_id = r.reference_id
        AND i.metadata->>'reversalLedgerEntryId' = r.id::text
       WHERE v.id = $1 AND v.member_id::text = $2`,
      [input.vendorId, input.memberId, input.providerPaymentIntentId,
        DISPUTE_REVERSAL_REFERENCE_TYPE, DISPUTE_REINSTATEMENT_REFERENCE_TYPE, PAYMENT_FAILED_REVERSAL_REFERENCE_TYPE],
    );
    const row = result.rows[0];
    if (!row) return null;
    if (row.reference_id === null) return { credit: null };
    const amountCents = toSafeInteger(row.amount_cents, "amount_cents");
    return {
      credit: {
        referenceId: row.reference_id,
        status: row.status,
        amountCents,
        currency: row.currency,
        rail: row.metadata?.rail,
        // A fee-free credit has no fee metadata at all.
        cardFeeCents: row.metadata?.cardFeeCents ?? 0,
        chargedCents: row.metadata?.chargedCents ?? amountCents,
        reversedAfterFailure: row.failed_reversal_id !== null,
        disputes: result.rows.filter((item) => item.reversal_id !== null)
          .map((item) => ({ reinstated: item.reinstatement_id !== null })),
      },
    };
  }

  async getOrCreateWalletAccount(input: {
    vendorId: number;
    currency: string;
    now: Date;
  }): Promise<DropshipWalletAccountRecord> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const account = await getOrCreateWalletAccountWithClient(client, input);
      await client.query("COMMIT");
      return account;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async getOverview(input: {
    vendorId: number;
    ledgerLimit: number;
    now: Date;
    includeOrderLinks?: boolean;
  }): Promise<DropshipWalletOverview> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const account = (await readWalletAccountLockFreeWithClient(client, input.vendorId))
        ?? await getOrCreateWalletAccountWithClient(client, {
          vendorId: input.vendorId,
          currency: "USD",
          now: input.now,
        });
      const fundingMethods = await listFundingMethodsWithClient(client, input.vendorId);
      const autoReload = await getAutoReloadSettingWithClient(client, input.vendorId);
      const ledger = await listLedgerWithClient(client, input.vendorId, input.ledgerLimit);
      const recentLedger = input.includeOrderLinks
        ? await linkVendorLedgerOrders(client, input.vendorId, ledger)
        : ledger;
      const rewardsNextExpiry = await loadRewardsNextExpiryWithClient(client, account.walletAccountId);
      await client.query("COMMIT");
      return {
        account,
        fundingMethods,
        autoReload,
        recentLedger,
        rewardsNextExpiry,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async creditFunding(input: CreateDropshipWalletFundingLedgerInput): Promise<DropshipWalletMutationResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const account = await loadWalletAccountForMutation(client, input);
      if (input.referenceType === "stripe_payment_intent" && await readAutoReloadFailure(client, input)) {
        // Webhooks can arrive out of order. A later claim of success after a
        // verified failure requires reconciliation, even for a legacy intent.
        throw new DropshipError("DROPSHIP_AUTO_RELOAD_FAILURE_RECORDED",
          "A failed automatic payment cannot be credited without reconciliation.",
          { vendorId: input.vendorId, providerPaymentIntentId: input.referenceId, retryable: false });
      }
      const fundingMethod = await assertFundingMethodCanBeUsed(client, {
        vendorId: input.vendorId,
        fundingMethodId: input.fundingMethodId ?? null,
      });
      if (fundingMethod && fundingMethod.rail !== input.rail) {
        throw new DropshipError(
          "DROPSHIP_FUNDING_METHOD_RAIL_MISMATCH",
          "Dropship funding method rail does not match the funding event rail.",
          {
            vendorId: input.vendorId,
            fundingMethodId: input.fundingMethodId,
            fundingMethodRail: fundingMethod.rail,
            eventRail: input.rail,
          },
        );
      }

      const replay = await findReplayLedgerWithClient(client, {
        vendorId: input.vendorId,
        idempotencyKey: input.idempotencyKey,
        referenceType: input.referenceType,
        referenceId: input.referenceId,
      });
      if (replay) {
        if (replay.status === "settled" && input.status === "pending") {
          assertLedgerReplayMatches(replay, {
            type: "funding",
            amountCents: input.amountCents,
            currency: input.currency,
            status: "settled",
            referenceType: input.referenceType,
            referenceId: input.referenceId,
            requestHash: input.requestHash,
          });
          await completeAutoReloadWithCredit(client, input, replay);
          await client.query("COMMIT");
          return {
            account,
            ledgerEntry: replay,
            idempotentReplay: true,
          };
        }
        if (replay.status === "pending" && input.status === "settled") {
          assertLedgerReplayMatches(replay, {
            type: "funding",
            amountCents: input.amountCents,
            currency: input.currency,
            status: "pending",
            referenceType: input.referenceType,
            referenceId: input.referenceId,
            requestHash: input.requestHash,
          });
          const settled = await settlePendingFundingWithClient(client, {
            account,
            ledgerEntry: replay,
            fundingMethodId: input.fundingMethodId ?? null,
            externalTransactionId: input.externalTransactionId ?? null,
            metadata: {
              ...fundingLedgerMetadata(input),
              settledFromPending: true,
            },
            settledAt: input.occurredAt,
          });
          await recordWalletAuditEvent(client, {
            vendorId: input.vendorId,
            entityType: "dropship_wallet_ledger",
            entityId: String(settled.ledgerEntry.ledgerEntryId),
            eventType: "wallet_funding_settled",
            payload: serializeLedgerForAudit(settled.ledgerEntry),
            createdAt: input.occurredAt,
          });
          const accrued = await accrueRewardsForSettledCreditWithClient(client, {
            account: settled.account,
            credit: settled.ledgerEntry,
            rail: input.rail,
            occurredAt: input.occurredAt,
          });
          await completeAutoReloadWithCredit(client, input, settled.ledgerEntry);
          await client.query("COMMIT");
          return {
            account: accrued?.account ?? settled.account,
            ledgerEntry: settled.ledgerEntry,
            idempotentReplay: false,
          };
        }
        assertLedgerReplayMatches(replay, {
          type: "funding",
          amountCents: input.amountCents,
          currency: input.currency,
          status: input.status,
          referenceType: input.referenceType,
          referenceId: input.referenceId,
          requestHash: input.requestHash,
        });
        await completeAutoReloadWithCredit(client, input, replay);
        await client.query("COMMIT");
        return {
          account,
          ledgerEntry: replay,
          idempotentReplay: true,
        };
      }

      const nextAvailable = input.status === "settled"
        ? account.availableBalanceCents + input.amountCents
        : account.availableBalanceCents;
      const nextPending = input.status === "pending"
        ? account.pendingBalanceCents + input.amountCents
        : account.pendingBalanceCents;
      const updatedAccount = await updateWalletBalancesWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: input.vendorId,
        availableBalanceCents: nextAvailable,
        pendingBalanceCents: nextPending,
        updatedAt: input.occurredAt,
      });
      const ledgerEntry = await insertLedgerEntryWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: input.vendorId,
        type: "funding",
        status: input.status,
        amountCents: input.amountCents,
        currency: input.currency,
        availableBalanceAfterCents: nextAvailable,
        pendingBalanceAfterCents: nextPending,
        rewardsBalanceAfterCents: account.rewardsBalanceCents,
        referenceType: input.referenceType,
        referenceId: input.referenceId,
        idempotencyKey: input.idempotencyKey,
        fundingMethodId: input.fundingMethodId ?? null,
        externalTransactionId: input.externalTransactionId ?? null,
        metadata: fundingLedgerMetadata(input),
        createdAt: input.occurredAt,
        settledAt: input.status === "settled" ? input.occurredAt : null,
      });
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_wallet_ledger",
        entityId: String(ledgerEntry.ledgerEntryId),
        eventType: input.status === "settled" ? "wallet_funding_settled" : "wallet_funding_pending",
        payload: serializeLedgerForAudit(ledgerEntry),
        createdAt: input.occurredAt,
      });
      // A settled credit earns its rewards here, in the same transaction; a
      // pending one earns them when it settles.
      const accrued = input.status === "settled"
        ? await accrueRewardsForSettledCreditWithClient(client, {
            account: updatedAccount,
            credit: ledgerEntry,
            rail: input.rail,
            occurredAt: input.occurredAt,
          })
        : null;
      await completeAutoReloadWithCredit(client, input, ledgerEntry);
      await client.query("COMMIT");
      return {
        account: accrued?.account ?? updatedAccount,
        ledgerEntry,
        idempotentReplay: false,
      };
    } catch (error) {
      await rollbackQuietly(client);
      if (!input.autoReloadAttemptId && isUniqueViolation(error)) {
        const replay = await this.findLedgerReplayAfterUniqueConflict(input);
        if (replay) return replay;
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async creditConfirmedUsdcFunding(
    input: CreateDropshipConfirmedUsdcFundingRepositoryInput,
  ): Promise<DropshipConfirmedUsdcFundingResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const normalizedTxHash = input.transactionHash.toLowerCase();
      const normalizedToAddress = input.toAddress.toLowerCase();
      const normalizedFromAddress = input.fromAddress ? input.fromAddress.toLowerCase() : null;
      const resolvedDustAtomicUnits = input.dustAtomicUnits ?? (BigInt(input.amountAtomicUnits) % BigInt(10_000)).toString();

      const existingUsdc = await findUsdcLedgerByTransactionWithClient(client, {
        chainId: input.chainId,
        transactionHash: normalizedTxHash,
        logIndex: input.logIndex,
      });
      if (existingUsdc) {
        const replay = await replayConfirmedUsdcFundingWithClient(client, {
          ...input,
          transactionHash: normalizedTxHash,
          toAddress: normalizedToAddress,
          fromAddress: normalizedFromAddress,
        }, existingUsdc);
        await client.query("COMMIT");
        return replay;
      }

      const depositAddressRow = await client.query<{ id: number }>(
        `SELECT id
         FROM dropship.dropship_usdc_deposit_addresses
         WHERE chain_id = $1
           AND address = $2
         LIMIT 1`,
        [input.chainId, normalizedToAddress],
      );
      const depositAddressId = depositAddressRow.rows[0]?.id ?? null;

      const account = await loadWalletAccountForMutation(client, {
        vendorId: input.vendorId,
        walletAccountId: null,
        currency: input.currency,
        occurredAt: input.occurredAt,
      });
      const fundingMethod = await assertFundingMethodCanBeUsed(client, {
        vendorId: input.vendorId,
        fundingMethodId: input.fundingMethodId,
      });
      if (fundingMethod && fundingMethod.rail !== "usdc_base") {
        throw new DropshipError(
          "DROPSHIP_FUNDING_METHOD_RAIL_MISMATCH",
          "Dropship funding method rail does not match the USDC funding event rail.",
          {
            vendorId: input.vendorId,
            fundingMethodId: input.fundingMethodId,
            fundingMethodRail: fundingMethod.rail,
            eventRail: "usdc_base",
          },
        );
      }

      const referenceType = "usdc_base_transaction";
      const referenceId = usdcTransactionReferenceId({
        chainId: input.chainId,
        transactionHash: normalizedTxHash,
        logIndex: input.logIndex,
      });
      const replay = await findReplayLedgerWithClient(client, {
        vendorId: input.vendorId,
        idempotencyKey: input.idempotencyKey,
        referenceType,
        referenceId,
      });
      if (replay) {
        assertLedgerReplayMatches(replay, {
          type: "funding",
          amountCents: input.amountCents,
          currency: input.currency,
          status: "settled",
          referenceType,
          referenceId,
          requestHash: input.requestHash,
        });
        const usdcLedgerEntry = await insertUsdcLedgerEntryWithClient(client, {
          vendorId: input.vendorId,
          walletLedgerId: replay.ledgerEntryId,
          chainId: input.chainId,
          transactionHash: normalizedTxHash,
          fromAddress: normalizedFromAddress,
          toAddress: normalizedToAddress,
          logIndex: input.logIndex,
          blockNumber: input.blockNumber ?? null,
          blockHash: input.blockHash ?? null,
          tokenAddress: input.tokenAddress ?? null,
          depositAddressId,
          dustAtomicUnits: resolvedDustAtomicUnits,
          amountAtomicUnits: input.amountAtomicUnits,
          confirmations: input.confirmations,
          status: "settled",
          observedAt: input.observedAt,
          settledAt: input.occurredAt,
        });
        await recordWalletAuditEvent(client, {
          vendorId: input.vendorId,
          entityType: "dropship_usdc_ledger_entries",
          entityId: String(usdcLedgerEntry.usdcLedgerEntryId),
          eventType: "wallet_usdc_funding_observed",
          payload: serializeUsdcLedgerForAudit(usdcLedgerEntry),
          createdAt: input.occurredAt,
        });
        await client.query("COMMIT");
        return {
          account,
          ledgerEntry: replay,
          usdcLedgerEntry,
          idempotentReplay: true,
        };
      }

      const nextAvailable = account.availableBalanceCents + input.amountCents;
      const updatedAccount = await updateWalletBalancesWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: input.vendorId,
        availableBalanceCents: nextAvailable,
        pendingBalanceCents: account.pendingBalanceCents,
        updatedAt: input.occurredAt,
      });
      const ledgerEntry = await insertLedgerEntryWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: input.vendorId,
        type: "funding",
        status: "settled",
        amountCents: input.amountCents,
        currency: input.currency,
        availableBalanceAfterCents: nextAvailable,
        pendingBalanceAfterCents: account.pendingBalanceCents,
        rewardsBalanceAfterCents: account.rewardsBalanceCents,
        referenceType,
        referenceId,
        idempotencyKey: input.idempotencyKey,
        fundingMethodId: input.fundingMethodId,
        externalTransactionId: normalizedTxHash,
        metadata: {
          amountAtomicUnits: input.amountAtomicUnits,
          dustAtomicUnits: resolvedDustAtomicUnits,
          chainId: input.chainId,
          transactionHash: normalizedTxHash,
          logIndex: input.logIndex,
          fromAddress: normalizedFromAddress,
          toAddress: normalizedToAddress,
          depositAddressId,
          confirmations: input.confirmations,
          actorType: input.actor.actorType,
          actorId: input.actor.actorId ?? null,
          rail: "usdc_base",
          requestHash: input.requestHash,
        },
        createdAt: input.occurredAt,
        settledAt: input.occurredAt,
      });
      const usdcLedgerEntry = await insertUsdcLedgerEntryWithClient(client, {
        vendorId: input.vendorId,
        walletLedgerId: ledgerEntry.ledgerEntryId,
        chainId: input.chainId,
        transactionHash: normalizedTxHash,
        fromAddress: normalizedFromAddress,
        toAddress: normalizedToAddress,
        logIndex: input.logIndex,
        blockNumber: input.blockNumber ?? null,
        blockHash: input.blockHash ?? null,
        tokenAddress: input.tokenAddress ?? null,
        depositAddressId,
        dustAtomicUnits: resolvedDustAtomicUnits,
        amountAtomicUnits: input.amountAtomicUnits,
        confirmations: input.confirmations,
        status: "settled",
        observedAt: input.observedAt,
        settledAt: input.occurredAt,
      });
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_wallet_ledger",
        entityId: String(ledgerEntry.ledgerEntryId),
        eventType: "wallet_funding_settled",
        payload: serializeLedgerForAudit(ledgerEntry),
        createdAt: input.occurredAt,
      });
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_usdc_ledger_entries",
        entityId: String(usdcLedgerEntry.usdcLedgerEntryId),
        eventType: "wallet_usdc_funding_observed",
        payload: serializeUsdcLedgerForAudit(usdcLedgerEntry),
        createdAt: input.occurredAt,
      });
      const accrued = await accrueRewardsForSettledCreditWithClient(client, {
        account: updatedAccount,
        credit: ledgerEntry,
        rail: "usdc_base",
        occurredAt: input.occurredAt,
      });
      await client.query("COMMIT");
      return {
        account: accrued?.account ?? updatedAccount,
        ledgerEntry,
        usdcLedgerEntry,
        idempotentReplay: false,
      };
    } catch (error) {
      await rollbackQuietly(client);
      if (isUniqueViolation(error)) {
        const replay = await this.findConfirmedUsdcFundingReplayAfterUniqueConflict(input);
        if (replay) return replay;
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async debitOrder(input: CreateDropshipWalletOrderDebitInput): Promise<DropshipWalletMutationResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const account = await loadWalletAccountForMutation(client, input);
      const referenceType = "order_intake";
      const referenceId = String(input.intakeId);

      const replay = await findReplayLedgerWithClient(client, {
        vendorId: input.vendorId,
        idempotencyKey: input.idempotencyKey,
        referenceType,
        referenceId,
      });
      if (replay) {
        assertLedgerReplayMatches(replay, {
          type: "order_debit",
          amountCents: -input.amountCents,
          currency: input.currency,
          status: "settled",
          referenceType,
          referenceId,
          requestHash: input.requestHash,
        });
        await client.query("COMMIT");
        return {
          account,
          ledgerEntry: replay,
          idempotentReplay: true,
        };
      }

      if (account.availableBalanceCents < input.amountCents) {
        throw new DropshipError(
          "DROPSHIP_WALLET_INSUFFICIENT_FUNDS",
          "Dropship wallet has insufficient available funds for order acceptance.",
          {
            vendorId: input.vendorId,
            walletAccountId: account.walletAccountId,
            intakeId: input.intakeId,
            availableBalanceCents: account.availableBalanceCents,
            requiredCents: input.amountCents,
          },
        );
      }

      const nextAvailable = account.availableBalanceCents - input.amountCents;
      const updatedAccount = await updateWalletBalancesWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: input.vendorId,
        availableBalanceCents: nextAvailable,
        pendingBalanceCents: account.pendingBalanceCents,
        updatedAt: input.occurredAt,
      });
      const ledgerEntry = await insertLedgerEntryWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: input.vendorId,
        type: "order_debit",
        status: "settled",
        amountCents: -input.amountCents,
        currency: input.currency,
        availableBalanceAfterCents: nextAvailable,
        pendingBalanceAfterCents: account.pendingBalanceCents,
        rewardsBalanceAfterCents: account.rewardsBalanceCents,
        referenceType,
        referenceId,
        idempotencyKey: input.idempotencyKey,
        fundingMethodId: null,
        externalTransactionId: null,
        metadata: {
          ...(input.metadata ?? {}),
          requestHash: input.requestHash,
        },
        createdAt: input.occurredAt,
        settledAt: input.occurredAt,
      });
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_wallet_ledger",
        entityId: String(ledgerEntry.ledgerEntryId),
        eventType: "wallet_order_debited",
        payload: serializeLedgerForAudit(ledgerEntry),
        createdAt: input.occurredAt,
      });
      await client.query("COMMIT");
      return {
        account: updatedAccount,
        ledgerEntry,
        idempotentReplay: false,
      };
    } catch (error) {
      await rollbackQuietly(client);
      if (isUniqueViolation(error)) {
        const replay = await this.findLedgerReplayAfterUniqueConflict({
          ...input,
          referenceType: "order_intake",
          referenceId: String(input.intakeId),
          amountCents: -input.amountCents,
          status: "settled",
          type: "order_debit",
        });
        if (replay) return replay;
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async configureAutoReload(
    input: ConfigureDropshipAutoReloadRepositoryInput,
  ): Promise<DropshipAutoReloadSettingRecord> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      await assertFundingMethodCanBeUsed(client, {
        vendorId: input.vendorId,
        fundingMethodId: input.fundingMethodId,
      });
      const result = await client.query<AutoReloadRow>(
        `INSERT INTO dropship.dropship_auto_reload_settings
          (vendor_id, funding_method_id, enabled, minimum_balance_cents,
           max_single_reload_cents, payment_hold_timeout_minutes, created_at, updated_at,
           top_up_amount_cents, acknowledged_card_fee_bps, acknowledged_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10)
         ON CONFLICT (vendor_id) DO UPDATE
           SET funding_method_id = EXCLUDED.funding_method_id,
               enabled = EXCLUDED.enabled,
               minimum_balance_cents = EXCLUDED.minimum_balance_cents,
               max_single_reload_cents = EXCLUDED.max_single_reload_cents,
               top_up_amount_cents = EXCLUDED.top_up_amount_cents,
               payment_hold_timeout_minutes = EXCLUDED.payment_hold_timeout_minutes,
               acknowledged_card_fee_bps = EXCLUDED.acknowledged_card_fee_bps,
               acknowledged_at = EXCLUDED.acknowledged_at,
               updated_at = EXCLUDED.updated_at
         RETURNING id, vendor_id, funding_method_id, enabled, minimum_balance_cents,
                   max_single_reload_cents, top_up_amount_cents, payment_hold_timeout_minutes,
                   acknowledged_card_fee_bps, acknowledged_at, spend_rewards_first, created_at, updated_at`,
        [
          input.vendorId,
          input.fundingMethodId,
          input.enabled,
          input.minimumBalanceCents,
          input.maxSingleReloadCents,
          input.paymentHoldTimeoutMinutes,
          input.updatedAt,
          input.topUpAmountCents,
          // The rate the vendor agreed to is stored with the row (migration
          // 0701), so an unattended charge can be held to it; a client that
          // sent none leaves it null and pays the live rate.
          input.acknowledgedCardFeeBps ?? null,
          input.acknowledgedCardFeeBps === undefined ? null : input.updatedAt,
        ],
      );
      const setting = mapAutoReloadRow(requiredRow(
        result.rows[0],
        "Dropship auto-reload upsert did not return a row.",
      ));
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_auto_reload_settings",
        entityId: String(setting.autoReloadSettingId),
        eventType: "wallet_auto_reload_configured",
        payload: {
          enabled: setting.enabled,
          fundingMethodId: setting.fundingMethodId,
          minimumBalanceCents: setting.minimumBalanceCents,
          topUpAmountCents: setting.topUpAmountCents,
          maxSingleReloadCents: setting.maxSingleReloadCents,
          paymentHoldTimeoutMinutes: setting.paymentHoldTimeoutMinutes,
          // The fee rate the vendor agreed to is part of the mandate: it is
          // recorded with the configuration, not looked up later.
          cardFundingFeeBps: input.cardFundingFeeBps,
          acknowledgedCardFeeBps: input.acknowledgedCardFeeBps ?? null,
        },
        createdAt: input.updatedAt,
      });
      await client.query("COMMIT");
      return setting;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  // ---- USDC deposits watched on chain (funding design phase 6) ----

  async findUsdcDepositByLog(input: { chainId: number; transactionHash: string; logIndex: number }): Promise<DropshipUsdcLedgerEntryRecord | null> {
    const result = await this.dbPool.query<UsdcLedgerRow>(
      `SELECT ${USDC_LEDGER_COLUMNS}
       FROM dropship.dropship_usdc_ledger_entries
       WHERE chain_id = $1
         AND transaction_hash = $2
         AND log_index = $3
       LIMIT 1`,
      [input.chainId, input.transactionHash, input.logIndex],
    );
    return result.rows[0] ? mapUsdcLedgerRow(result.rows[0]) : null;
  }

  async listPendingUsdcDeposits(input: { chainId: number; limit: number }): Promise<DropshipUsdcLedgerEntryRecord[]> {
    const result = await this.dbPool.query<UsdcLedgerRow>(
      `SELECT ${USDC_LEDGER_COLUMNS}
       FROM dropship.dropship_usdc_ledger_entries
       WHERE chain_id = $1
         AND status = 'pending'
         AND log_index IS NOT NULL
       ORDER BY block_number ASC NULLS FIRST, id ASC
       LIMIT $2`,
      [input.chainId, input.limit],
    );
    return result.rows.map(mapUsdcLedgerRow);
  }

  /**
   * Record a transfer the watcher found. Pending or settled, the wallet
   * balance and the chain observation are written in one transaction; dust
   * is recorded and moves nothing. A replayed scan (the cursor did not
   * advance after a failure) finds its own row and moves nothing twice.
   */
  async setRewardsSpendPreference(
    input: SetDropshipRewardsSpendPreferenceRepositoryInput,
  ): Promise<DropshipAutoReloadSettingRecord> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      // The settings row exists for every provisioned vendor; a vendor whose
      // scaffolding predates it gets the defaults first, then the choice.
      await ensureDropshipWalletScaffoldingForVendor(client, { vendorId: input.vendorId, now: input.updatedAt });
      const result = await client.query<AutoReloadRow>(
        `UPDATE dropship.dropship_auto_reload_settings
         SET spend_rewards_first = $2,
             updated_at = $3
         WHERE vendor_id = $1
         RETURNING id, vendor_id, funding_method_id, enabled, minimum_balance_cents,
                   max_single_reload_cents, top_up_amount_cents, payment_hold_timeout_minutes,
                   acknowledged_card_fee_bps, acknowledged_at, spend_rewards_first, created_at, updated_at`,
        [input.vendorId, input.spendRewardsFirst, input.updatedAt],
      );
      const setting = mapAutoReloadRow(requiredRow(
        result.rows[0],
        "Dropship rewards preference update did not return a row.",
      ));
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_auto_reload_settings",
        entityId: String(setting.autoReloadSettingId),
        eventType: "wallet_rewards_preference_saved",
        payload: { spendRewardsFirst: setting.spendRewardsFirst },
        createdAt: input.updatedAt,
        actor: { type: "member", id: input.actorMemberId },
      });
      await client.query("COMMIT");
      return setting;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async observeUsdcDeposit(input: ObserveDropshipUsdcDepositRepositoryInput): Promise<DropshipUsdcDepositLedgerResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const existing = await findUsdcLedgerByTransactionWithClient(client, {
        chainId: input.transfer.chainId,
        transactionHash: input.transfer.transactionHash,
        logIndex: input.transfer.logIndex,
      });
      if (existing) {
        assertUsdcObservationMatches(existing, input);
        const replay = await readUsdcDepositLedgerResultWithClient(client, {
          vendorId: input.vendorId,
          currency: input.currency,
          usdcLedgerEntry: existing,
          now: input.occurredAt,
        });
        await client.query("COMMIT");
        return replay;
      }

      const account = await loadWalletAccountForMutation(client, {
        vendorId: input.vendorId,
        walletAccountId: null,
        currency: input.currency,
        occurredAt: input.occurredAt,
      });
      const chainFacts = {
        vendorId: input.vendorId,
        chainId: input.transfer.chainId,
        transactionHash: input.transfer.transactionHash,
        fromAddress: input.transfer.fromAddress,
        toAddress: input.transfer.toAddress,
        amountAtomicUnits: input.transfer.amountAtomicUnits,
        confirmations: input.confirmations,
        observedAt: input.occurredAt,
        logIndex: input.transfer.logIndex,
        blockNumber: input.transfer.blockNumber,
        blockHash: input.transfer.blockHash,
        tokenAddress: input.transfer.tokenAddress,
        depositAddressId: input.depositAddressId,
        dustAtomicUnits: input.dustAtomicUnits,
      };

      if (input.status === "dust") {
        const usdcLedgerEntry = await insertUsdcLedgerEntryWithClient(client, {
          ...chainFacts,
          walletLedgerId: null,
          status: "dust",
          settledAt: null,
        });
        await recordWalletAuditEvent(client, {
          vendorId: input.vendorId,
          entityType: "dropship_usdc_ledger_entries",
          entityId: String(usdcLedgerEntry.usdcLedgerEntryId),
          eventType: "wallet_usdc_deposit_dust",
          payload: serializeUsdcLedgerForAudit(usdcLedgerEntry),
          createdAt: input.occurredAt,
        });
        await client.query("COMMIT");
        return { account, ledgerEntry: null, usdcLedgerEntry, idempotentReplay: false };
      }

      const referenceType = "usdc_base_transaction";
      const referenceId = usdcDepositReferenceId(input.transfer);
      const nextAvailable = input.status === "settled"
        ? account.availableBalanceCents + input.amountCents
        : account.availableBalanceCents;
      const nextPending = input.status === "pending"
        ? account.pendingBalanceCents + input.amountCents
        : account.pendingBalanceCents;
      const updatedAccount = await updateWalletBalancesWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: input.vendorId,
        availableBalanceCents: nextAvailable,
        pendingBalanceCents: nextPending,
        updatedAt: input.occurredAt,
      });
      const ledgerEntry = await insertLedgerEntryWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: input.vendorId,
        type: "funding",
        status: input.status,
        amountCents: input.amountCents,
        currency: input.currency,
        availableBalanceAfterCents: nextAvailable,
        pendingBalanceAfterCents: nextPending,
        rewardsBalanceAfterCents: account.rewardsBalanceCents,
        referenceType,
        referenceId,
        idempotencyKey: `usdc-deposit:${referenceId}`,
        fundingMethodId: null,
        externalTransactionId: input.transfer.transactionHash,
        metadata: {
          rail: "usdc_base",
          source: "chain_watcher",
          chainId: input.transfer.chainId,
          tokenAddress: input.transfer.tokenAddress,
          transactionHash: input.transfer.transactionHash,
          logIndex: input.transfer.logIndex,
          blockNumber: input.transfer.blockNumber,
          blockHash: input.transfer.blockHash,
          fromAddress: input.transfer.fromAddress,
          toAddress: input.transfer.toAddress,
          amountAtomicUnits: input.transfer.amountAtomicUnits,
          dustAtomicUnits: input.dustAtomicUnits,
          confirmations: input.confirmations,
          depositAddressId: input.depositAddressId,
          requestHash: input.requestHash,
        },
        createdAt: input.occurredAt,
        settledAt: input.status === "settled" ? input.occurredAt : null,
      });
      const usdcLedgerEntry = await insertUsdcLedgerEntryWithClient(client, {
        ...chainFacts,
        walletLedgerId: ledgerEntry.ledgerEntryId,
        status: input.status,
        settledAt: input.status === "settled" ? input.occurredAt : null,
      });
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_wallet_ledger",
        entityId: String(ledgerEntry.ledgerEntryId),
        eventType: input.status === "settled" ? "wallet_funding_settled" : "wallet_funding_pending",
        payload: serializeLedgerForAudit(ledgerEntry),
        createdAt: input.occurredAt,
      });
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_usdc_ledger_entries",
        entityId: String(usdcLedgerEntry.usdcLedgerEntryId),
        eventType: "wallet_usdc_deposit_observed",
        payload: serializeUsdcLedgerForAudit(usdcLedgerEntry),
        createdAt: input.occurredAt,
      });
      const accrued = input.status === "settled"
        ? await accrueRewardsForSettledCreditWithClient(client, {
            account: updatedAccount,
            credit: ledgerEntry,
            rail: "usdc_base",
            occurredAt: input.occurredAt,
          })
        : null;
      await client.query("COMMIT");
      return { account: accrued?.account ?? updatedAccount, ledgerEntry, usdcLedgerEntry, idempotentReplay: false };
    } catch (error) {
      await rollbackQuietly(client);
      if (isUniqueViolation(error)) {
        // Two watcher ticks raced on one transfer: read what the winner
        // wrote, without a transaction, and report it as a replay.
        const replay = await this.findUsdcDepositReplay(input);
        if (replay) return replay;
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /** Settle a pending deposit once its block is at or below the safe head: pending → available. */
  async settleUsdcDeposit(input: SettleDropshipUsdcDepositRepositoryInput): Promise<DropshipUsdcDepositLedgerResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const usdcLedgerEntry = await requireUsdcLedgerForUpdate(client, input);
      if (usdcLedgerEntry.status !== "pending") {
        const replay = await readUsdcDepositLedgerResultWithClient(client, {
          vendorId: input.vendorId,
          currency: null,
          usdcLedgerEntry,
          now: input.occurredAt,
        });
        await client.query("COMMIT");
        return replay;
      }
      const { account, ledgerEntry } = await loadPendingUsdcCreditForUpdate(client, { vendorId: input.vendorId, usdcLedgerEntry });
      const settled = await settlePendingFundingWithClient(client, {
        account,
        ledgerEntry,
        fundingMethodId: null,
        externalTransactionId: usdcLedgerEntry.transactionHash,
        metadata: {
          settledFromPending: true,
          settledBlockNumber: input.current.blockNumber,
          settledBlockHash: input.current.blockHash,
          confirmations: input.confirmations,
        },
        settledAt: input.occurredAt,
      });
      const updatedUsdc = await updateUsdcLedgerChainStateWithClient(client, {
        usdcLedgerEntryId: usdcLedgerEntry.usdcLedgerEntryId,
        vendorId: input.vendorId,
        status: "settled",
        confirmations: input.confirmations,
        blockNumber: input.current.blockNumber,
        blockHash: input.current.blockHash,
        settledAt: input.occurredAt,
        voidedAt: null,
      });
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_wallet_ledger",
        entityId: String(settled.ledgerEntry.ledgerEntryId),
        eventType: "wallet_funding_settled",
        payload: serializeLedgerForAudit(settled.ledgerEntry),
        createdAt: input.occurredAt,
      });
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_usdc_ledger_entries",
        entityId: String(updatedUsdc.usdcLedgerEntryId),
        eventType: "wallet_usdc_deposit_settled",
        payload: serializeUsdcLedgerForAudit(updatedUsdc),
        createdAt: input.occurredAt,
      });
      const accrued = await accrueRewardsForSettledCreditWithClient(client, {
        account: settled.account,
        credit: settled.ledgerEntry,
        rail: "usdc_base",
        occurredAt: input.occurredAt,
      });
      await client.query("COMMIT");
      return { account: accrued?.account ?? settled.account, ledgerEntry: settled.ledgerEntry, usdcLedgerEntry: updatedUsdc, idempotentReplay: false };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Void a pending deposit a reorg removed: the amount leaves the pending balance, nothing else moves. */
  async voidUsdcDeposit(input: VoidDropshipUsdcDepositRepositoryInput): Promise<DropshipUsdcDepositLedgerResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const usdcLedgerEntry = await requireUsdcLedgerForUpdate(client, input);
      if (usdcLedgerEntry.status !== "pending") {
        const replay = await readUsdcDepositLedgerResultWithClient(client, {
          vendorId: input.vendorId,
          currency: null,
          usdcLedgerEntry,
          now: input.occurredAt,
        });
        await client.query("COMMIT");
        return replay;
      }
      if (usdcLedgerEntry.blockNumber === null || usdcLedgerEntry.blockHash === null) {
        // Only a watched deposit (one with a block on record) is ever voided
        // automatically; a manual staff credit is reversed by hand.
        throw new DropshipError(
          "DROPSHIP_USDC_DEPOSIT_CHAIN_FACTS_MISSING",
          "A USDC deposit without a block on record cannot be voided automatically.",
          { vendorId: input.vendorId, usdcLedgerEntryId: usdcLedgerEntry.usdcLedgerEntryId, classification: "permanent" },
        );
      }
      const { ledgerEntry } = await loadPendingUsdcCreditForUpdate(client, { vendorId: input.vendorId, usdcLedgerEntry });
      const voided = await voidPendingFundingWithClient(client, {
        vendorId: input.vendorId,
        ledgerEntry,
        failure: {
          code: input.reasonCode,
          message: input.reasonMessage,
          providerStatus: "reorged",
          providerEventId: `usdc-deposit-void:${usdcDepositReferenceId(usdcLedgerEntry)}`,
        },
        occurredAt: input.occurredAt,
      });
      const updatedUsdc = await updateUsdcLedgerChainStateWithClient(client, {
        usdcLedgerEntryId: usdcLedgerEntry.usdcLedgerEntryId,
        vendorId: input.vendorId,
        status: "voided",
        confirmations: 0,
        blockNumber: usdcLedgerEntry.blockNumber,
        blockHash: usdcLedgerEntry.blockHash,
        settledAt: null,
        voidedAt: input.occurredAt,
      });
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_usdc_ledger_entries",
        entityId: String(updatedUsdc.usdcLedgerEntryId),
        eventType: "wallet_usdc_deposit_voided",
        payload: { ...serializeUsdcLedgerForAudit(updatedUsdc), reasonCode: input.reasonCode, reasonMessage: input.reasonMessage },
        createdAt: input.occurredAt,
      });
      await client.query("COMMIT");
      return { account: voided.account, ledgerEntry: voided.ledgerEntry, usdcLedgerEntry: updatedUsdc, idempotentReplay: false };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  /** A pending deposit re-included in another block: record where it sits now; no money moves. */
  async recordUsdcDepositMoved(input: RecordDropshipUsdcDepositMovedRepositoryInput): Promise<DropshipUsdcLedgerEntryRecord> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const usdcLedgerEntry = await requireUsdcLedgerForUpdate(client, input);
      if (usdcLedgerEntry.status !== "pending") {
        await client.query("COMMIT");
        return usdcLedgerEntry;
      }
      const moved = await updateUsdcLedgerChainStateWithClient(client, {
        usdcLedgerEntryId: usdcLedgerEntry.usdcLedgerEntryId,
        vendorId: input.vendorId,
        status: "pending",
        confirmations: input.confirmations,
        blockNumber: input.current.blockNumber,
        blockHash: input.current.blockHash,
        settledAt: null,
        voidedAt: null,
      });
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_usdc_ledger_entries",
        entityId: String(moved.usdcLedgerEntryId),
        eventType: "wallet_usdc_deposit_moved",
        payload: {
          ...serializeUsdcLedgerForAudit(moved),
          previousBlockNumber: usdcLedgerEntry.blockNumber,
          previousBlockHash: usdcLedgerEntry.blockHash,
        },
        createdAt: input.occurredAt,
      });
      await client.query("COMMIT");
      return moved;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Read-only: what a racing tick (or a prior log_index IS NULL manual confirmation) already wrote for this transfer. */
  private async findUsdcDepositReplay(input: ObserveDropshipUsdcDepositRepositoryInput): Promise<DropshipUsdcDepositLedgerResult | null> {
    const client = await this.dbPool.connect();
    try {
      const normalizedHash = input.transfer.transactionHash.toLowerCase();
      const result = await client.query<UsdcLedgerRow>(
        `SELECT ${USDC_LEDGER_COLUMNS}
         FROM dropship.dropship_usdc_ledger_entries
         WHERE chain_id = $1
           AND transaction_hash = $2
           AND (log_index = $3 OR log_index IS NULL)
         ORDER BY (log_index = $3) DESC NULLS LAST, id ASC
         LIMIT 1`,
        [input.transfer.chainId, normalizedHash, input.transfer.logIndex],
      );
      if (!result.rows[0]) return null;
      const usdcLedgerEntry = mapUsdcLedgerRow(result.rows[0]);
      assertUsdcObservationMatches(usdcLedgerEntry, input);
      return readUsdcDepositLedgerResultWithClient(client, {
        vendorId: input.vendorId,
        currency: input.currency,
        usdcLedgerEntry,
        now: input.occurredAt,
      });
    } finally {
      client.release();
    }
  }

  async failPendingFunding(input: FailDropshipPendingFundingRepositoryInput): Promise<DropshipWalletFundingFailureRepositoryResult | null> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      // Match creditFunding's lock order. Read the ledger in a separate
      // statement after any concurrent posting has released the account.
      if (input.autoReload) {
        const locked = await client.query(
          "SELECT id FROM dropship.dropship_wallet_accounts WHERE vendor_id = $1 FOR UPDATE", [input.vendorId],
        );
        if (locked.rowCount !== 1) {
          throw new DropshipError("DROPSHIP_WALLET_ACCOUNT_NOT_FOUND",
            "No wallet for failed automatic payment.", { vendorId: input.vendorId });
        }
      }
      const ledgerEntry = await findFundingLedgerByReferenceWithClient(client, input);
      if (input.autoReload) await recordAutoReloadFailure(client, input, ledgerEntry);
      if (!ledgerEntry) {
        // Nothing was recorded for this payment (a card declined at charge
        // time never reaches the ledger): nothing to void.
        await client.query("COMMIT");
        return null;
      }
      if (ledgerEntry.walletAccountId === null) {
        throw new DropshipError(
          "DROPSHIP_WALLET_LEDGER_ACCOUNT_MISSING",
          "Dropship wallet funding ledger entry is not attached to a wallet account.",
          { vendorId: input.vendorId, ledgerEntryId: ledgerEntry.ledgerEntryId, retryable: false },
        );
      }
      if (ledgerEntry.status === "settled") {
        const reversed = await reverseFailedSettledFundingWithClient(client, {
          vendorId: input.vendorId,
          credit: ledgerEntry,
          failureCode: input.failureCode,
          failureMessage: input.failureMessage,
          providerStatus: input.providerStatus,
          providerEventId: input.providerEventId,
          occurredAt: input.occurredAt,
          pauseVendor: input.pauseVendor,
        });
        await client.query("COMMIT");
        return reversed;
      }
      if (ledgerEntry.status !== "pending") {
        // Already failed or voided: a replayed webhook. Report the
        // entry as it stands and move no money.
        const account = await loadWalletAccountByIdWithClient(client, {
          vendorId: input.vendorId,
          walletAccountId: ledgerEntry.walletAccountId,
        });
        await client.query("COMMIT");
        return {
          account: requiredRow(account ?? undefined, "Dropship wallet account for a funding ledger entry was not found."),
          ledgerEntry,
          idempotentReplay: true,
          vendorPaused: null,
        };
      }

      const { account: updatedAccount, ledgerEntry: failedEntry } = await voidPendingFundingWithClient(client, {
        vendorId: input.vendorId,
        ledgerEntry,
        failure: {
          code: input.failureCode,
          message: input.failureMessage,
          providerStatus: input.providerStatus,
          providerEventId: input.providerEventId,
        },
        occurredAt: input.occurredAt,
      });
      // Same transaction as the void: the vendor is paused because this
      // credit failed, and the two facts commit or roll back together.
      const pause = input.pauseVendor
        ? await pauseDropshipVendorWithClient(client, {
            vendorId: input.vendorId,
            reason: input.pauseVendor.reason,
            evidence: { ...input.pauseVendor.evidence, ledgerEntryId: failedEntry.ledgerEntryId },
            now: input.occurredAt,
          })
        : null;
      await client.query("COMMIT");
      return {
        account: updatedAccount,
        ledgerEntry: failedEntry,
        idempotentReplay: false,
        vendorPaused: pause?.changed ? pause.standing : null,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async readAdvanceContext(input: { vendorId: number; now: Date }): Promise<DropshipAdvanceContext | null> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const account = await getOrCreateWalletAccountWithClient(client, {
        vendorId: input.vendorId,
        currency: "USD",
        now: input.now,
      });
      const policy = await loadAdvancePolicyWithClient(client, input.vendorId);
      const sources = policy
        ? await loadAdvanceSourcesWithClient(client, { vendorId: input.vendorId, walletAccountId: account.walletAccountId })
        : [];
      await client.query("COMMIT");
      return policy ? { policy, sources } : null;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async recordBankBalanceVerification(
    input: RecordDropshipBankBalanceVerificationRepositoryInput,
  ): Promise<{ record: DropshipBankBalanceVerificationRecord; idempotentReplay: boolean }> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const method = await client.query<{ id: number }>(
        `SELECT id
         FROM dropship.dropship_funding_methods
         WHERE id = $1
           AND vendor_id = $2
         LIMIT 1`,
        [input.fundingMethodId, input.vendorId],
      );
      if (!method.rows[0]) {
        throw new DropshipError(
          "DROPSHIP_FUNDING_METHOD_NOT_FOUND",
          "Dropship funding method was not found for this vendor.",
          { vendorId: input.vendorId, fundingMethodId: input.fundingMethodId, retryable: false },
        );
      }
      const reading = input.reading;
      const inserted = await client.query<BalanceVerificationRow>(
        `INSERT INTO dropship.dropship_funding_method_balance_verifications
          (vendor_id, funding_method_id, provider, provider_account_id, status, source,
           available_cents, currency, balance_as_of, provider_event_id, detail, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
         ON CONFLICT (provider, provider_event_id) WHERE provider_event_id IS NOT NULL DO NOTHING
         RETURNING id, vendor_id, funding_method_id, provider, provider_account_id, status, source,
                   available_cents, currency, balance_as_of, provider_event_id, created_at`,
        [
          input.vendorId,
          input.fundingMethodId,
          input.provider,
          reading.providerAccountId,
          reading.status,
          input.source,
          reading.status === "succeeded" ? reading.availableCents : null,
          reading.status === "succeeded" ? reading.currency : null,
          reading.status === "succeeded" ? reading.asOf : null,
          input.providerEventId,
          JSON.stringify(
            reading.status === "failed"
              ? { reason: reading.reason }
              : reading.status === "pending"
                ? { nextRefreshAvailableAt: reading.nextRefreshAvailableAt?.toISOString() ?? null }
                : {},
          ),
          input.occurredAt,
        ],
      );
      let row = inserted.rows[0];
      let idempotentReplay = false;
      if (!row) {
        // Only a provider event id can conflict: the same event was recorded before.
        const existing = await client.query<BalanceVerificationRow>(
          `SELECT id, vendor_id, funding_method_id, provider, provider_account_id, status, source,
                  available_cents, currency, balance_as_of, provider_event_id, created_at
           FROM dropship.dropship_funding_method_balance_verifications
           WHERE provider = $1
             AND provider_event_id = $2
           LIMIT 1`,
          [input.provider, input.providerEventId],
        );
        row = requiredRow(existing.rows[0], "Dropship bank balance verification conflict did not resolve to a row.");
        idempotentReplay = true;
      } else {
        await recordWalletAuditEvent(client, {
          vendorId: input.vendorId,
          entityType: "dropship_funding_method_balance_verification",
          entityId: String(row.id),
          eventType: `wallet_bank_balance_${reading.status}`,
          payload: {
            fundingMethodId: input.fundingMethodId,
            provider: input.provider,
            providerAccountId: reading.providerAccountId,
            source: input.source,
            providerEventId: input.providerEventId,
            status: reading.status,
            availableCents: reading.status === "succeeded" ? reading.availableCents : null,
            currency: reading.status === "succeeded" ? reading.currency : null,
            balanceAsOf: reading.status === "succeeded" ? reading.asOf.toISOString() : null,
            reason: reading.status === "failed" ? reading.reason : null,
          },
          createdAt: input.occurredAt,
        });
      }
      await client.query("COMMIT");
      return { record: mapBalanceVerificationRow(row), idempotentReplay };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async findFundingMethodByProviderAccount(input: {
    provider: "stripe";
    providerAccountId: string;
  }): Promise<DropshipFundingMethodRecord | null> {
    const result = await this.dbPool.query<FundingMethodRow>(
      `SELECT id, vendor_id, rail, status, provider_customer_id,
              provider_payment_method_id, usdc_wallet_address, display_label,
              is_default, metadata, created_at, updated_at
       FROM dropship.dropship_funding_methods
       WHERE rail = 'stripe_ach'
         AND metadata->>'provider' = $1
         AND metadata->>$2 = $3
       ORDER BY (status = 'active') DESC, id DESC
       LIMIT 1`,
      [input.provider, FUNDING_METHOD_FINANCIAL_CONNECTIONS_ACCOUNT_KEY, input.providerAccountId],
    );
    return result.rows[0] ? mapFundingMethodRow(result.rows[0]) : null;
  }

  async reverseSettledFunding(
    input: ReverseDropshipSettledFundingRepositoryInput,
  ): Promise<DropshipFundingReversalRepositoryResult | null> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      // The dispute names the provider's payment; the wallet's credit for it
      // is the only thing that says which vendor this is.
      const credit = await findLedgerByReferenceWithClient(client, {
        referenceType: "stripe_payment_intent",
        referenceId: input.providerPaymentIntentId,
        type: "funding",
        forUpdate: true,
      });
      if (!credit) {
        await client.query("COMMIT");
        return null;
      }
      if (credit.walletAccountId === null) {
        throw new DropshipError(
          "DROPSHIP_WALLET_LEDGER_ACCOUNT_MISSING",
          "Dropship wallet funding ledger entry is not attached to a wallet account.",
          { vendorId: credit.vendorId, ledgerEntryId: credit.ledgerEntryId, retryable: false },
        );
      }
      const existing = await findLedgerByReferenceWithClient(client, {
        referenceType: DISPUTE_REVERSAL_REFERENCE_TYPE,
        referenceId: input.providerDisputeId,
        type: "funding_reversal",
        forUpdate: false,
      });
      if (existing) {
        const account = await loadWalletAccountByIdWithClient(client, {
          vendorId: credit.vendorId,
          walletAccountId: credit.walletAccountId,
        });
        await client.query("COMMIT");
        return {
          outcome: "reversed",
          vendorId: credit.vendorId,
          account: requiredRow(account ?? undefined, "Dropship wallet account for a reversed credit was not found."),
          credit,
          reversal: existing,
          idempotentReplay: true,
          vendorPaused: null,
        };
      }
      const decision = decideFundingReversal({
        credit: { amountCents: credit.amountCents, currency: credit.currency, status: credit.status },
        dispute: { amountCents: input.disputeAmountCents, currency: input.currency },
      });
      if (decision.outcome === "ignore") {
        await client.query("COMMIT");
        return { outcome: "ignored", vendorId: credit.vendorId, credit, reason: decision.reason };
      }
      const account = await loadWalletAccountByIdWithClient(client, {
        vendorId: credit.vendorId,
        walletAccountId: credit.walletAccountId,
        forUpdate: true,
      });
      if (!account) {
        throw new DropshipError(
          "DROPSHIP_WALLET_ACCOUNT_NOT_FOUND",
          "Dropship wallet account was not found.",
          { vendorId: credit.vendorId, walletAccountId: credit.walletAccountId, retryable: false },
        );
      }
      // The rewards the credit earned go back too (funding design phase 7):
      // what is still in the rewards balance leaves it, and the part already
      // spent comes out of cash through this same reversal.
      const earned = await findLedgerByReferenceWithClient(client, {
        referenceType: REWARDS_EARNED_REFERENCE_TYPE,
        referenceId: String(credit.ledgerEntryId),
        type: "rewards_earned",
        forUpdate: false,
      });
      const clawback = decideRewardsClawback({
        earnedCents: earned?.amountCents ?? 0,
        creditAmountCents: credit.amountCents,
        reversalCents: decision.reversalCents,
        rewardsBalanceCents: account.rewardsBalanceCents,
      });
      const cashReversalCents = decision.reversalCents + clawback.fromCashCents;
      // The balance may go negative: the money left with the bank, and the
      // negative is the receivable the daily wallet run collects.
      const nextAvailable = account.availableBalanceCents - cashReversalCents;
      const nextRewards = account.rewardsBalanceCents - clawback.fromRewardsCents;
      const updatedAccount = await updateWalletBalancesWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: credit.vendorId,
        availableBalanceCents: nextAvailable,
        pendingBalanceCents: account.pendingBalanceCents,
        rewardsBalanceCents: nextRewards,
        updatedAt: input.occurredAt,
      });
      const reversal = await insertLedgerEntryWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: credit.vendorId,
        type: "funding_reversal",
        status: "settled",
        amountCents: -cashReversalCents,
        currency: credit.currency,
        availableBalanceAfterCents: nextAvailable,
        pendingBalanceAfterCents: account.pendingBalanceCents,
        rewardsBalanceAfterCents: nextRewards,
        referenceType: DISPUTE_REVERSAL_REFERENCE_TYPE,
        referenceId: input.providerDisputeId,
        idempotencyKey: `stripe-dispute:${input.providerDisputeId}`,
        fundingMethodId: credit.fundingMethodId,
        externalTransactionId: null,
        metadata: {
          provider: input.provider,
          providerEventId: input.providerEventId,
          providerDisputeId: input.providerDisputeId,
          providerPaymentIntentId: input.providerPaymentIntentId,
          fundingLedgerEntryId: credit.ledgerEntryId,
          creditAmountCents: credit.amountCents,
          disputeAmountCents: input.disputeAmountCents,
          disputeStatus: input.disputeStatus,
          disputeReason: input.disputeReason,
          rail: credit.metadata.rail ?? null,
          // The credit's rewards: how much this reversal takes back, and how
          // much of that came out of cash because it was already spent.
          rewardsClawback: {
            rewardsLedgerEntryId: earned?.ledgerEntryId ?? null,
            earnedCents: earned?.amountCents ?? 0,
            clawbackCents: clawback.clawbackCents,
            fromRewardsCents: clawback.fromRewardsCents,
            fromCashCents: clawback.fromCashCents,
          },
        },
        createdAt: input.occurredAt,
        settledAt: input.occurredAt,
      });
      await recordWalletAuditEvent(client, {
        vendorId: credit.vendorId,
        entityType: "dropship_wallet_ledger",
        entityId: String(reversal.ledgerEntryId),
        eventType: "wallet_funding_reversed",
        payload: {
          ...serializeLedgerForAudit(reversal),
          before: { availableBalanceCents: account.availableBalanceCents, rewardsBalanceCents: account.rewardsBalanceCents },
          after: { availableBalanceCents: nextAvailable, rewardsBalanceCents: nextRewards },
        },
        createdAt: input.occurredAt,
      });
      if (clawback.fromRewardsCents > 0) {
        // The points leave the credit's own lot first (migration 0705), then
        // the others in use order: they are the points this credit earned.
        const lots = await reconcileRewardsLotsWithClient(client, {
          account,
          cause: "rewards_reversed",
          now: input.occurredAt,
        });
        const earnedLot = earned
          ? lots.find((lot) => lot.source === "earned" && lot.originLedgerEntryId === earned.ledgerEntryId) ?? null
          : null;
        const rewardsReversal = await insertLedgerEntryWithClient(client, {
          walletAccountId: account.walletAccountId,
          vendorId: credit.vendorId,
          type: "rewards_reversed",
          status: "settled",
          amountCents: -clawback.fromRewardsCents,
          currency: credit.currency,
          availableBalanceAfterCents: nextAvailable,
          pendingBalanceAfterCents: account.pendingBalanceCents,
          rewardsBalanceAfterCents: nextRewards,
          referenceType: DISPUTE_REWARDS_REVERSAL_REFERENCE_TYPE,
          referenceId: input.providerDisputeId,
          idempotencyKey: `stripe-dispute-rewards:${input.providerDisputeId}`,
          fundingMethodId: credit.fundingMethodId,
          externalTransactionId: null,
          metadata: {
            provider: input.provider,
            providerDisputeId: input.providerDisputeId,
            reversalLedgerEntryId: reversal.ledgerEntryId,
            fundingLedgerEntryId: credit.ledgerEntryId,
            rewardsLedgerEntryId: earned?.ledgerEntryId ?? null,
            clawbackCents: clawback.clawbackCents,
            fromCashCents: clawback.fromCashCents,
          },
          createdAt: input.occurredAt,
          settledAt: input.occurredAt,
        });
        const lotTakes = await takeRewardsFromLotsWithClient(client, {
          walletAccountId: account.walletAccountId,
          lots,
          amountCents: clawback.fromRewardsCents,
          ledgerEntryId: rewardsReversal.ledgerEntryId,
          preferredLotId: earnedLot?.lotId ?? null,
          now: input.occurredAt,
        });
        await recordWalletAuditEvent(client, {
          vendorId: credit.vendorId,
          entityType: "dropship_wallet_ledger",
          entityId: String(rewardsReversal.ledgerEntryId),
          eventType: "wallet_rewards_reversed",
          payload: {
            ...serializeLedgerForAudit(rewardsReversal),
            rewardsLotTakes: lotTakes,
            before: { rewardsBalanceCents: account.rewardsBalanceCents },
            after: { rewardsBalanceCents: nextRewards },
          },
          createdAt: input.occurredAt,
        });
      }
      // Same transaction as the reversal: the vendor is paused because this
      // credit was taken back, and the two facts commit or roll back together.
      const pause = input.pauseVendor
        ? await pauseDropshipVendorWithClient(client, {
            vendorId: credit.vendorId,
            reason: input.pauseVendor.reason,
            evidence: { ...input.pauseVendor.evidence, ledgerEntryId: reversal.ledgerEntryId },
            now: input.occurredAt,
          })
        : null;
      await client.query("COMMIT");
      return {
        outcome: "reversed",
        vendorId: credit.vendorId,
        account: updatedAccount,
        credit,
        reversal,
        idempotentReplay: false,
        vendorPaused: pause?.changed ? pause.standing : null,
      };
    } catch (error) {
      await rollbackQuietly(client);
      if (isUniqueViolation(error)) {
        const replay = await this.findFundingReversalReplay(input);
        if (replay) return replay;
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * After a unique violation while posting a reversal: two deliveries of the
   * same dispute raced, and the loser reads the winner's row. Read-only, so a
   * violation raised anywhere else can never turn into a reversal posted
   * without its pause.
   */
  private async findFundingReversalReplay(
    input: Pick<ReverseDropshipSettledFundingRepositoryInput, "providerPaymentIntentId" | "providerDisputeId">,
  ): Promise<DropshipFundingReversalRepositoryResult | null> {
    const client = await this.dbPool.connect();
    try {
      const credit = await findLedgerByReferenceWithClient(client, {
        referenceType: "stripe_payment_intent",
        referenceId: input.providerPaymentIntentId,
        type: "funding",
        forUpdate: false,
      });
      const reversal = await findLedgerByReferenceWithClient(client, {
        referenceType: DISPUTE_REVERSAL_REFERENCE_TYPE,
        referenceId: input.providerDisputeId,
        type: "funding_reversal",
        forUpdate: false,
      });
      if (!credit || !reversal || credit.walletAccountId === null) return null;
      const account = await loadWalletAccountByIdWithClient(client, {
        vendorId: credit.vendorId,
        walletAccountId: credit.walletAccountId,
      });
      if (!account) return null;
      return { outcome: "reversed", vendorId: credit.vendorId, account, credit, reversal, idempotentReplay: true, vendorPaused: null };
    } finally {
      client.release();
    }
  }

  async reinstateReversedFunding(
    input: ReinstateDropshipReversedFundingRepositoryInput,
  ): Promise<DropshipFundingReinstatementRepositoryResult | null> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const reversal = await findLedgerByReferenceWithClient(client, {
        referenceType: DISPUTE_REVERSAL_REFERENCE_TYPE,
        referenceId: input.providerDisputeId,
        type: "funding_reversal",
        forUpdate: true,
      });
      if (!reversal || reversal.walletAccountId === null) {
        await client.query("COMMIT");
        return null;
      }
      const existing = await findLedgerByReferenceWithClient(client, {
        referenceType: DISPUTE_REINSTATEMENT_REFERENCE_TYPE,
        referenceId: input.providerDisputeId,
        type: "funding_reinstated",
        forUpdate: false,
      });
      if (existing) {
        const account = await loadWalletAccountByIdWithClient(client, {
          vendorId: reversal.vendorId,
          walletAccountId: reversal.walletAccountId,
        });
        await client.query("COMMIT");
        return {
          vendorId: reversal.vendorId,
          account: requiredRow(account ?? undefined, "Dropship wallet account for a reinstated credit was not found."),
          reversal,
          reinstatement: existing,
          idempotentReplay: true,
        };
      }
      const account = await loadWalletAccountByIdWithClient(client, {
        vendorId: reversal.vendorId,
        walletAccountId: reversal.walletAccountId,
        forUpdate: true,
      });
      if (!account) {
        throw new DropshipError(
          "DROPSHIP_WALLET_ACCOUNT_NOT_FOUND",
          "Dropship wallet account was not found.",
          { vendorId: reversal.vendorId, walletAccountId: reversal.walletAccountId, retryable: false },
        );
      }
      // The reversal's amount already includes any spent rewards it took from
      // cash; the rewards it took from the rewards balance come back to it.
      const rewardsReversal = await findLedgerByReferenceWithClient(client, {
        referenceType: DISPUTE_REWARDS_REVERSAL_REFERENCE_TYPE,
        referenceId: input.providerDisputeId,
        type: "rewards_reversed",
        forUpdate: false,
      });
      const rewardsBackCents = rewardsReversal ? -rewardsReversal.amountCents : 0;
      const amountCents = -reversal.amountCents;
      const nextAvailable = account.availableBalanceCents + amountCents;
      const nextRewards = account.rewardsBalanceCents + rewardsBackCents;
      const updatedAccount = await updateWalletBalancesWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: reversal.vendorId,
        availableBalanceCents: nextAvailable,
        pendingBalanceCents: account.pendingBalanceCents,
        rewardsBalanceCents: nextRewards,
        updatedAt: input.occurredAt,
      });
      const reinstatement = await insertLedgerEntryWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: reversal.vendorId,
        type: "funding_reinstated",
        status: "settled",
        amountCents,
        currency: reversal.currency,
        availableBalanceAfterCents: nextAvailable,
        pendingBalanceAfterCents: account.pendingBalanceCents,
        rewardsBalanceAfterCents: nextRewards,
        referenceType: DISPUTE_REINSTATEMENT_REFERENCE_TYPE,
        referenceId: input.providerDisputeId,
        idempotencyKey: `stripe-dispute-reinstated:${input.providerDisputeId}`,
        fundingMethodId: reversal.fundingMethodId,
        externalTransactionId: null,
        metadata: {
          provider: input.provider,
          providerEventId: input.providerEventId,
          providerDisputeId: input.providerDisputeId,
          reversalLedgerEntryId: reversal.ledgerEntryId,
          fundingLedgerEntryId: reversal.metadata.fundingLedgerEntryId ?? null,
        },
        createdAt: input.occurredAt,
        settledAt: input.occurredAt,
      });
      await recordWalletAuditEvent(client, {
        vendorId: reversal.vendorId,
        entityType: "dropship_wallet_ledger",
        entityId: String(reinstatement.ledgerEntryId),
        eventType: "wallet_funding_reinstated",
        payload: {
          ...serializeLedgerForAudit(reinstatement),
          before: { availableBalanceCents: account.availableBalanceCents, rewardsBalanceCents: account.rewardsBalanceCents },
          after: { availableBalanceCents: nextAvailable, rewardsBalanceCents: nextRewards },
        },
        createdAt: input.occurredAt,
      });
      if (rewardsReversal && rewardsBackCents > 0) {
        await reconcileRewardsLotsWithClient(client, {
          account,
          cause: "rewards_reinstated",
          now: input.occurredAt,
        });
        const rewardsReinstatement = await insertLedgerEntryWithClient(client, {
          walletAccountId: account.walletAccountId,
          vendorId: reversal.vendorId,
          type: "rewards_reinstated",
          status: "settled",
          amountCents: rewardsBackCents,
          currency: reversal.currency,
          availableBalanceAfterCents: nextAvailable,
          pendingBalanceAfterCents: account.pendingBalanceCents,
          rewardsBalanceAfterCents: nextRewards,
          referenceType: DISPUTE_REWARDS_REINSTATEMENT_REFERENCE_TYPE,
          referenceId: input.providerDisputeId,
          idempotencyKey: `stripe-dispute-rewards-reinstated:${input.providerDisputeId}`,
          fundingMethodId: reversal.fundingMethodId,
          externalTransactionId: null,
          metadata: {
            provider: input.provider,
            providerEventId: input.providerEventId,
            providerDisputeId: input.providerDisputeId,
            rewardsReversalLedgerEntryId: rewardsReversal.ledgerEntryId,
            reinstatementLedgerEntryId: reinstatement.ledgerEntryId,
          },
          createdAt: input.occurredAt,
          settledAt: input.occurredAt,
        });
        // Back to the lots the clawback took them from, each keeping its own
        // expiry date (migration 0705).
        const restored = await restoreRewardsToLotsWithClient(client, {
          account,
          takenByLedgerEntryId: rewardsReversal.ledgerEntryId,
          ledgerEntryId: rewardsReinstatement.ledgerEntryId,
          amountCents: rewardsBackCents,
          now: input.occurredAt,
        });
        await recordWalletAuditEvent(client, {
          vendorId: reversal.vendorId,
          entityType: "dropship_wallet_ledger",
          entityId: String(rewardsReinstatement.ledgerEntryId),
          eventType: "wallet_rewards_reinstated",
          payload: {
            ...serializeLedgerForAudit(rewardsReinstatement),
            rewardsLotRestores: restored.restores,
            rewardsRestoredLotId: restored.restoredLot?.lotId ?? null,
            before: { rewardsBalanceCents: account.rewardsBalanceCents },
            after: { rewardsBalanceCents: nextRewards },
          },
          createdAt: input.occurredAt,
        });
      }
      await client.query("COMMIT");
      return {
        vendorId: reversal.vendorId,
        account: updatedAccount,
        reversal,
        reinstatement,
        idempotentReplay: false,
      };
    } catch (error) {
      await rollbackQuietly(client);
      if (isUniqueViolation(error)) {
        const replay = await this.findFundingReinstatementReplay(input);
        if (replay) return replay;
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async claimAutoReloadAttempt(
    input: ClaimDropshipAutoReloadAttemptRepositoryInput,
  ): Promise<ClaimDropshipAutoReloadAttemptRepositoryResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const lockedAccount = await loadWalletAccountForMutation(client, {
        vendorId: input.vendorId,
        walletAccountId: null,
        currency: input.currency,
        occurredAt: input.now,
      });

      const decision = input.decideReload(lockedAccount);
      if (decision.outcome === "skipped") {
        await client.query("COMMIT");
        return decision;
      }
      const method = await assertFundingMethodCanBeUsed(client, input);
      if (!method || method.rail !== input.rail || method.provider_customer_id !== input.providerCustomerId
          || method.provider_payment_method_id !== input.providerPaymentMethodId) {
        throw new DropshipError("DROPSHIP_AUTO_RELOAD_METHOD_CHANGED",
          "The funding method changed before the auto-reload could be reserved.", { vendorId: input.vendorId });
      }
      // Match the configure path's method -> settings lock order. An edit made
      // after the initial overview must invalidate the old charge decision.
      const actual = await getAutoReloadSettingWithClient(client, input.vendorId, true);
      const expected = input.authorization;
      if (!actual?.enabled || !expected.enabled || actual.vendorId !== expected.vendorId
          || actual.autoReloadSettingId !== expected.autoReloadSettingId
          || actual.fundingMethodId !== expected.fundingMethodId
          || actual.minimumBalanceCents !== expected.minimumBalanceCents
          || actual.topUpAmountCents !== expected.topUpAmountCents
          || actual.maxSingleReloadCents !== expected.maxSingleReloadCents
          || actual.acknowledgedCardFeeBps !== expected.acknowledgedCardFeeBps
          || actual.acknowledgedAt?.getTime() !== expected.acknowledgedAt?.getTime()
          || actual.updatedAt.getTime() !== expected.updatedAt.getTime()) {
        await client.query("COMMIT");
        return { outcome: "skipped", skipReason: "auto_reload_authorization_changed" };
      }

      const request = {
        version: 1,
        vendorId: input.vendorId,
        fundingMethodId: input.fundingMethodId,
        providerCustomerId: input.providerCustomerId,
        providerPaymentMethodId: input.providerPaymentMethodId,
        rail: input.rail,
        currency: input.currency,
        reason: input.reason,
        intakeId: input.intakeId,
        requiredBalanceCents: input.requiredBalanceCents,
        cardFeeBps: input.cardFeeBps,
        creditAmountCents: decision.creditAmountCents,
        cardFeeCents: decision.cardFeeCents,
        chargedAmountCents: decision.chargedAmountCents,
        stripeIdempotencyKey: input.stripeIdempotencyKey,
      };
      const { rows: [active] } = await client.query<{
        id: string;
        created_at: Date;
        updated_at: Date;
        provider_payment_intent_id: string | null;
        stripe_idempotency_key: string;
        request: unknown;
        payment: unknown;
      }>(
        `SELECT a.id, a.created_at, a.updated_at, a.provider_payment_intent_id, a.stripe_idempotency_key,
                (SELECT e.payload FROM dropship.dropship_audit_events e
                 WHERE e.vendor_id = a.vendor_id AND e.entity_type = 'dropship_auto_reload_attempts'
                   AND e.entity_id = a.id::text AND e.event_type = 'wallet_auto_reload_reserved') AS request,
                (SELECT e.payload->'payment' FROM dropship.dropship_audit_events e
                 WHERE e.vendor_id = a.vendor_id AND e.entity_type = 'dropship_auto_reload_attempts'
                   AND e.entity_id = a.id::text AND e.event_type = 'wallet_auto_reload_unresolved'
                   AND e.payload->'payment'->>'providerPaymentIntentId' = a.provider_payment_intent_id
                 ORDER BY e.id DESC LIMIT 1) AS payment
         FROM dropship.dropship_auto_reload_attempts a
         WHERE a.vendor_id = $1 AND a.status = 'in_flight'
         FOR UPDATE OF a`,
        [input.vendorId],
      );
      if (active) {
        const recovery = decideAutoReloadRecovery({
          now: input.now,
          createdAt: active.created_at,
          lastClaimAt: active.updated_at,
          sameRequest: active.stripe_idempotency_key === input.stripeIdempotencyKey
            && isDeepStrictEqual(active.request, request),
          knownIntent: active.provider_payment_intent_id !== null,
          hasReceipt: active.payment !== null,
        });
        if (recovery === "busy") {
          await client.query("COMMIT");
          return { outcome: "skipped", skipReason: "auto_reload_already_in_flight" };
        }
        if (recovery === "review") {
          throw new DropshipError("DROPSHIP_AUTO_RELOAD_RECONCILIATION_REQUIRED",
            "Reconcile the unresolved payment before another auto-reload.",
            { vendorId: input.vendorId, attemptId: active.id, classification: "permanent" });
        }
        const attemptId = parseAutoReloadAttemptId(active.id);
        await client.query(
          `UPDATE dropship.dropship_auto_reload_attempts SET updated_at = $2 WHERE id = $1`,
          [attemptId, input.now],
        );
        await recordWalletAuditEvent(client, {
          vendorId: input.vendorId, entityType: "dropship_auto_reload_attempts", entityId: active.id,
          eventType: "wallet_auto_reload_reclaimed", payload: { recovery }, createdAt: input.now,
        });
        await client.query("COMMIT");
        return {
          ...decision, outcome: "claimed", attemptId, requestedAt: active.created_at,
          stripeIdempotencyKey: active.stripe_idempotency_key, recordedPayment: active.payment,
        };
      }

      const historical = await client.query<{ id: string }>(
        `SELECT a.id FROM dropship.dropship_auto_reload_attempts a
         WHERE a.vendor_id = $1 AND (${HISTORICAL_UNRESOLVED_AUTO_RELOAD_SQL})
         ORDER BY a.id LIMIT 1`,
        [input.vendorId],
      );
      if (historical.rows[0]) {
        throw new DropshipError("DROPSHIP_AUTO_RELOAD_RECONCILIATION_REQUIRED",
          "Reconcile the historical payment before another auto-reload.",
          { vendorId: input.vendorId, attemptId: historical.rows[0].id, classification: "permanent" });
      }

      const inserted = await client.query<{ id: string | number }>(
        `INSERT INTO dropship.dropship_auto_reload_attempts
          (vendor_id, funding_method_id, rail, reason, credit_amount_cents, card_fee_cents,
           charged_amount_cents, currency, status, stripe_idempotency_key, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'in_flight', $9, $10, $10)
         ON CONFLICT (stripe_idempotency_key) DO NOTHING
         RETURNING id`,
        [
          input.vendorId,
          input.fundingMethodId,
          input.rail,
          input.reason,
          decision.creditAmountCents,
          decision.cardFeeCents,
          decision.chargedAmountCents,
          input.currency,
          input.stripeIdempotencyKey,
          input.now,
        ],
      );
      if (!inserted.rows[0]) {
        // A completed or historically failed key is never replaced with a new key.
        await client.query("COMMIT");
        return { outcome: "skipped", skipReason: "auto_reload_already_in_flight" };
      }
      const attemptId = parseAutoReloadAttemptId(inserted.rows[0].id);
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId, entityType: "dropship_auto_reload_attempts", entityId: String(attemptId),
        eventType: "wallet_auto_reload_reserved", payload: request, createdAt: input.now,
      });
      await client.query("COMMIT");
      return {
        ...decision, outcome: "claimed", attemptId, requestedAt: input.now,
        stripeIdempotencyKey: input.stripeIdempotencyKey, recordedPayment: null,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async failAutoReloadAttempt(input: FailDropshipAutoReloadAttemptRepositoryInput): Promise<void> {
    // Only the current owner can report failure. A concurrent webhook or
    // newer claim wins over a late timeout. The audit and status write are atomic.
    await this.dbPool.query(
      `WITH changed AS (
         UPDATE dropship.dropship_auto_reload_attempts
         SET status = $4, provider_payment_intent_id = COALESCE(provider_payment_intent_id, $5),
             failure_code = $6, failure_message = $7, updated_at = $8
         WHERE id = $1 AND vendor_id = $2 AND updated_at = $3 AND status = 'in_flight'
           AND (provider_payment_intent_id IS NULL OR provider_payment_intent_id = $5)
         RETURNING vendor_id, id, updated_at
       )
       INSERT INTO dropship.dropship_audit_events
         (vendor_id, entity_type, entity_id, event_type, actor_type, severity, payload, created_at)
       SELECT vendor_id, 'dropship_auto_reload_attempts', id::text, $9, 'system', 'warning', $10::jsonb, updated_at
       FROM changed`,
      [
        input.attemptId, input.vendorId, input.claimedAt, input.declined ? "failed" : "in_flight",
        input.providerPaymentIntentId, input.failureCode,
        input.declined ? "Provider declined the charge." : "Payment requires reconciliation.",
        input.now, input.declined ? "wallet_auto_reload_declined" : "wallet_auto_reload_unresolved",
        JSON.stringify({ failureCode: input.failureCode, payment: input.payment }),
      ],
    );
  }

  async recordStripeWebhookInbox(
    input: RecordDropshipStripeWebhookInboxRepositoryInput,
  ): Promise<DropshipStripeWebhookInboxClaimResult> {
    const result = await this.dbPool.query<{
      id: string | number;
      status: string;
      attempts: number;
    }>(
      `INSERT INTO dropship.dropship_stripe_webhook_inbox
        (provider_event_id, event_type, action_kind, payload, status, attempts, received_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, 'processing', 1, $5, $5)
       ON CONFLICT (provider_event_id) DO UPDATE
       SET status = CASE
             WHEN dropship.dropship_stripe_webhook_inbox.status = 'processed' THEN 'processed'
             ELSE 'processing'
           END,
           attempts = CASE
             WHEN dropship.dropship_stripe_webhook_inbox.status = 'processed' THEN dropship.dropship_stripe_webhook_inbox.attempts
             ELSE dropship.dropship_stripe_webhook_inbox.attempts + 1
           END,
           updated_at = $5
       RETURNING id, status, attempts`,
      [
        input.providerEventId,
        input.eventType,
        input.actionKind,
        JSON.stringify(input.payload),
        input.receivedAt,
      ],
    );
    const row = requiredRow(result.rows[0], "Stripe webhook inbox upsert did not return a row.");
    return {
      inboxId: Number(row.id),
      alreadyProcessed: row.status === "processed",
      attempts: Number(row.attempts),
    };
  }

  async markStripeWebhookProcessed(input: { providerEventId: string; processedAt: Date }): Promise<void> {
    await this.dbPool.query(
      `UPDATE dropship.dropship_stripe_webhook_inbox
       SET status = 'processed',
           processed_at = $2,
           updated_at = $2
       WHERE provider_event_id = $1`,
      [input.providerEventId, input.processedAt],
    );
  }

  async markStripeWebhookFailed(input: {
    providerEventId: string;
    status: "failed" | "requires_review";
    errorCode: string;
    errorMessage: string;
    updatedAt: Date;
  }): Promise<void> {
    await this.dbPool.query(
      `UPDATE dropship.dropship_stripe_webhook_inbox
       SET status = $2,
           last_error_code = $3,
           last_error_message = $4,
           updated_at = $5
       WHERE provider_event_id = $1
         AND status <> 'processed'`,
      [
        input.providerEventId,
        input.status,
        input.errorCode,
        input.errorMessage,
        input.updatedAt,
      ],
    );
  }

  /** The read-only counterpart of findFundingReversalReplay for a reinstatement that lost a race. */
  private async findFundingReinstatementReplay(
    input: Pick<ReinstateDropshipReversedFundingRepositoryInput, "providerDisputeId">,
  ): Promise<DropshipFundingReinstatementRepositoryResult | null> {
    const client = await this.dbPool.connect();
    try {
      const reversal = await findLedgerByReferenceWithClient(client, {
        referenceType: DISPUTE_REVERSAL_REFERENCE_TYPE,
        referenceId: input.providerDisputeId,
        type: "funding_reversal",
        forUpdate: false,
      });
      const reinstatement = await findLedgerByReferenceWithClient(client, {
        referenceType: DISPUTE_REINSTATEMENT_REFERENCE_TYPE,
        referenceId: input.providerDisputeId,
        type: "funding_reinstated",
        forUpdate: false,
      });
      if (!reversal || !reinstatement || reversal.walletAccountId === null) return null;
      const account = await loadWalletAccountByIdWithClient(client, {
        vendorId: reversal.vendorId,
        walletAccountId: reversal.walletAccountId,
      });
      if (!account) return null;
      return { vendorId: reversal.vendorId, account, reversal, reinstatement, idempotentReplay: true };
    } finally {
      client.release();
    }
  }

  async listWalletAccountsWithDueRewards(input: { now: Date; limit: number }): Promise<DropshipRewardsExpiryAccountRef[]> {
    const result = await this.dbPool.query<{ wallet_account_id: number; vendor_id: number }>(
      `SELECT wallet_account_id, vendor_id
       FROM dropship.dropship_wallet_rewards_lots
       WHERE remaining_cents > 0
         AND expires_at IS NOT NULL
         AND expires_at <= $1
       GROUP BY wallet_account_id, vendor_id
       ORDER BY MIN(expires_at) ASC, wallet_account_id ASC
       LIMIT $2`,
      [input.now, input.limit],
    );
    return result.rows.map((row) => ({ walletAccountId: row.wallet_account_id, vendorId: row.vendor_id }));
  }

  /**
   * Expires what is left of each of the wallet's lots past its date (funding
   * design phase 7, migration 0705): one `rewards_expired` row per lot, its
   * lot movement and audit row, and the rewards balance lowered by the total,
   * in one transaction under the wallet account row lock. The row's reference
   * is the lot and how many times it has expired: a lot a won dispute refilled
   * after it expired can expire again, and each time is its own row.
   *
   * Points expire whatever the account's status: their life was fixed when
   * they were earned.
   */
  async expireDueRewardsForAccount(
    input: DropshipRewardsExpiryAccountRef & { now: Date },
  ): Promise<DropshipRewardsExpiryAccountOutcome> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const account = await loadWalletAccountByIdWithClient(client, {
        vendorId: input.vendorId,
        walletAccountId: input.walletAccountId,
        forUpdate: true,
      });
      if (!account) {
        throw new DropshipError(
          "DROPSHIP_WALLET_ACCOUNT_NOT_FOUND",
          "Dropship wallet account was not found.",
          { vendorId: input.vendorId, walletAccountId: input.walletAccountId, classification: "fatal" },
        );
      }
      const lots = await reconcileRewardsLotsWithClient(client, {
        account,
        cause: "rewards_expired",
        now: input.now,
      });
      const due = orderRewardsLotsForUse(lots.filter((lot) => isRewardsLotDue(lot, input.now)));
      const expiredLots: DropshipExpiredRewardsLot[] = [];
      let rewardsBalanceCents = account.rewardsBalanceCents;
      for (const lot of due) {
        const sequence = (await countRewardsLotExpiriesWithClient(client, lot.lotId)) + 1;
        const referenceId = `${lot.lotId}:${sequence}`;
        const nextRewards = rewardsBalanceCents - lot.remainingCents;
        const ledgerEntry = await insertLedgerEntryWithClient(client, {
          walletAccountId: account.walletAccountId,
          vendorId: account.vendorId,
          type: "rewards_expired",
          status: "settled",
          amountCents: -lot.remainingCents,
          currency: account.currency,
          availableBalanceAfterCents: account.availableBalanceCents,
          pendingBalanceAfterCents: account.pendingBalanceCents,
          rewardsBalanceAfterCents: nextRewards,
          referenceType: REWARDS_EXPIRY_REFERENCE_TYPE,
          referenceId,
          idempotencyKey: `rewards-expired:${referenceId}`,
          fundingMethodId: null,
          externalTransactionId: null,
          metadata: {
            rewardsLotId: lot.lotId,
            lotSource: lot.source,
            originLedgerEntryId: lot.originLedgerEntryId,
            earnedCents: lot.earnedCents,
            earnedAt: lot.earnedAt.toISOString(),
            expiryDays: lot.expiryDays,
            expiresAt: lot.expiresAt?.toISOString() ?? null,
            expiredCents: lot.remainingCents,
            sequence,
          },
          createdAt: input.now,
          settledAt: input.now,
        });
        await takeRewardsFromLotsWithClient(client, {
          walletAccountId: account.walletAccountId,
          lots: [lot],
          amountCents: lot.remainingCents,
          ledgerEntryId: ledgerEntry.ledgerEntryId,
          now: input.now,
        });
        await recordWalletAuditEvent(client, {
          vendorId: account.vendorId,
          entityType: "dropship_wallet_ledger",
          entityId: String(ledgerEntry.ledgerEntryId),
          eventType: "wallet_rewards_expired",
          payload: {
            ...serializeLedgerForAudit(ledgerEntry),
            rewardsLotId: lot.lotId,
            before: { rewardsBalanceCents },
            after: { rewardsBalanceCents: nextRewards },
          },
          createdAt: input.now,
        });
        expiredLots.push({
          lotId: lot.lotId,
          cents: lot.remainingCents,
          ledgerEntryId: ledgerEntry.ledgerEntryId,
          expiresAt: lot.expiresAt,
        });
        rewardsBalanceCents = nextRewards;
      }
      if (expiredLots.length > 0) {
        await updateWalletBalancesWithClient(client, {
          walletAccountId: account.walletAccountId,
          vendorId: account.vendorId,
          availableBalanceCents: account.availableBalanceCents,
          pendingBalanceCents: account.pendingBalanceCents,
          rewardsBalanceCents,
          updatedAt: input.now,
        });
      }
      await client.query("COMMIT");
      return {
        walletAccountId: account.walletAccountId,
        vendorId: account.vendorId,
        expiredLots,
        rewardsBalanceBeforeCents: account.rewardsBalanceCents,
        rewardsBalanceAfterCents: rewardsBalanceCents,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async archiveFundingMethod(
    input: ArchiveDropshipFundingMethodRepositoryInput,
  ): Promise<DropshipFundingMethodMutationResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      // The row lock holds every fact below still while the decision is applied:
      // a concurrent autopay change or a top-up landing on this method waits.
      const row = await selectFundingMethodForUpdateWithClient(client, input);
      const autoReload = await getAutoReloadSettingWithClient(client, input.vendorId);
      const decision = decideFundingMethodRemoval({
        method: {
          fundingMethodId: row.id,
          rail: row.rail,
          status: row.status,
          providerCustomerId: row.provider_customer_id,
          providerPaymentMethodId: row.provider_payment_method_id,
        },
        autoReload: autoReload ? { enabled: autoReload.enabled, fundingMethodId: autoReload.fundingMethodId } : null,
        pendingFundingCount: await countPendingFundingOnMethodWithClient(client, input),
        otherChargeableCardCount: await countOtherChargeableCardsWithClient(client, input),
        vendorStatus: await getVendorLifecycleStatusWithClient(client, input.vendorId),
      });
      if (decision.outcome === "refuse") {
        throw new DropshipError(decision.code, decision.message, { vendorId: input.vendorId, ...decision.context });
      }
      if (decision.outcome === "replay") {
        await client.query("COMMIT");
        return { fundingMethod: mapFundingMethodRow(row), idempotentReplay: true };
      }
      const updated = await client.query<FundingMethodRow>(
        `UPDATE dropship.dropship_funding_methods
         SET status = 'archived',
             is_default = false,
             metadata = COALESCE(metadata, '{}'::jsonb) || $3::jsonb,
             updated_at = $4
         WHERE id = $1
           AND vendor_id = $2
           AND status <> 'archived'
         RETURNING id, vendor_id, rail, status, provider_customer_id,
                   provider_payment_method_id, usdc_wallet_address, display_label,
                   is_default, metadata, created_at, updated_at`,
        [
          input.fundingMethodId,
          input.vendorId,
          JSON.stringify({
            [FUNDING_METHOD_ARCHIVED_AT_KEY]: input.archivedAt.toISOString(),
            [FUNDING_METHOD_ARCHIVED_BY_MEMBER_KEY]: input.actorMemberId,
          }),
          input.archivedAt,
        ],
      );
      const fundingMethod = mapFundingMethodRow(requiredRow(
        updated.rows[0],
        "Dropship funding method archive did not return a row.",
      ));
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_funding_methods",
        entityId: String(fundingMethod.fundingMethodId),
        eventType: "funding_method_archived",
        actor: { type: "member", id: input.actorMemberId },
        payload: {
          rail: row.rail,
          previousStatus: row.status,
          wasDefault: row.is_default,
          providerPaymentMethodId: row.provider_payment_method_id,
        },
        createdAt: input.archivedAt,
      });
      await client.query("COMMIT");
      return { fundingMethod, idempotentReplay: false };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async recordFundingMethodDetachOutcome(
    input: RecordDropshipFundingMethodDetachOutcomeRepositoryInput,
  ): Promise<DropshipFundingMethodRecord> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<FundingMethodRow>(
        `UPDATE dropship.dropship_funding_methods
         SET metadata = COALESCE(metadata, '{}'::jsonb) || $3::jsonb,
             updated_at = $4
         WHERE id = $1
           AND vendor_id = $2
           AND status = 'archived'
         RETURNING id, vendor_id, rail, status, provider_customer_id,
                   provider_payment_method_id, usdc_wallet_address, display_label,
                   is_default, metadata, created_at, updated_at`,
        [
          input.fundingMethodId,
          input.vendorId,
          JSON.stringify({
            [FUNDING_METHOD_PROVIDER_DETACH_KEY]: {
              outcome: input.outcome,
              errorCode: input.errorCode,
              recordedAt: input.recordedAt.toISOString(),
            },
          }),
          input.recordedAt,
        ],
      );
      const row = result.rows[0];
      if (!row) {
        throw new DropshipError(
          "DROPSHIP_FUNDING_METHOD_NOT_ARCHIVED",
          "Dropship funding method is not archived, so no provider detach outcome can be recorded on it.",
          { vendorId: input.vendorId, fundingMethodId: input.fundingMethodId, classification: "permanent" },
        );
      }
      const fundingMethod = mapFundingMethodRow(row);
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_funding_methods",
        entityId: String(fundingMethod.fundingMethodId),
        eventType: "funding_method_provider_detach_recorded",
        payload: { outcome: input.outcome, errorCode: input.errorCode },
        createdAt: input.recordedAt,
      });
      await client.query("COMMIT");
      return fundingMethod;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async getVendorLifecycleStatus(vendorId: number): Promise<DropshipVendorStatus | null> {
    const result = await this.dbPool.query<{ status: DropshipVendorStatus }>(VENDOR_LIFECYCLE_STATUS_SQL, [vendorId]);
    return result.rows[0]?.status ?? null;
  }

  async getReusableFundingProviderCustomerId(input: {
    vendorId: number;
    provider: "stripe";
  }): Promise<string | null> {
    const rails = input.provider === "stripe"
      ? ["stripe_card", "stripe_ach"]
      : [];
    if (rails.length === 0) return null;

    const result = await this.dbPool.query<{ provider_customer_id: string | null }>(
      `SELECT provider_customer_id
       FROM dropship.dropship_funding_methods
       WHERE vendor_id = $1
         AND rail = ANY($2::text[])
         AND provider_customer_id IS NOT NULL
       ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END,
                updated_at DESC,
                id DESC
       LIMIT 1`,
      [input.vendorId, rails],
    );
    return result.rows[0]?.provider_customer_id ?? null;
  }

  async upsertFundingMethod(
    input: UpsertDropshipFundingMethodRepositoryInput,
  ): Promise<DropshipFundingMethodMutationResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const hasActiveFundingMethod = await vendorHasActiveFundingMethodWithClient(client, input.vendorId);
      const shouldBeDefault = input.isDefault || !hasActiveFundingMethod;

      if (input.rail === "usdc_base" && !input.usdcWalletAddress) {
        throw new DropshipError(
          "DROPSHIP_USDC_WALLET_ADDRESS_REQUIRED",
          "USDC Base funding methods require a wallet address.",
          { vendorId: input.vendorId },
        );
      }

      if (shouldBeDefault) {
        await client.query(
          `UPDATE dropship.dropship_funding_methods
           SET is_default = false,
               updated_at = $2
           WHERE vendor_id = $1
             AND status = 'active'
             AND is_default = true
             AND NOT EXISTS (
               SELECT 1
               FROM dropship.dropship_funding_methods AS archived_fm
               WHERE archived_fm.vendor_id = $1
                 AND archived_fm.rail = $3
                 AND archived_fm.status = 'archived'
                 AND (
                   ($3 = 'usdc_base' AND archived_fm.usdc_wallet_address = $4)
                   OR ($3 <> 'usdc_base' AND archived_fm.provider_payment_method_id = $5)
                 )
             )`,
          [
            input.vendorId,
            input.updatedAt,
            input.rail,
            input.usdcWalletAddress ?? null,
            input.providerPaymentMethodId ?? null,
          ],
        );
      }

      const result = input.rail === "usdc_base"
        ? await client.query<FundingMethodMutationRow>(
            `INSERT INTO dropship.dropship_funding_methods AS fm
              (vendor_id, rail, status, provider_customer_id, provider_payment_method_id,
               usdc_wallet_address, display_label, is_default, metadata, created_at, updated_at)
             VALUES ($1, $2, $3, NULL, NULL, $4, $5, $6, $7::jsonb, $8, $8)
             ON CONFLICT (vendor_id, rail, usdc_wallet_address)
               WHERE usdc_wallet_address IS NOT NULL
             DO UPDATE
               SET status = CASE WHEN fm.status = 'archived' THEN fm.status ELSE EXCLUDED.status END,
                   display_label = CASE WHEN fm.status = 'archived' THEN fm.display_label ELSE EXCLUDED.display_label END,
                   is_default = CASE WHEN fm.status = 'archived' THEN false ELSE (fm.is_default OR EXCLUDED.is_default) END,
                   metadata = CASE WHEN fm.status = 'archived' THEN fm.metadata ELSE EXCLUDED.metadata END,
                   updated_at = CASE WHEN fm.status = 'archived' THEN fm.updated_at ELSE EXCLUDED.updated_at END
             RETURNING id, vendor_id, rail, status, provider_customer_id,
                       provider_payment_method_id, usdc_wallet_address, display_label,
                       is_default, metadata, created_at, updated_at,
                       (xmax = 0) AS inserted`,
            [
              input.vendorId,
              input.rail,
              input.status,
              input.usdcWalletAddress,
              input.displayLabel,
              shouldBeDefault,
              JSON.stringify(input.metadata ?? {}),
              input.updatedAt,
            ],
          )
        : await client.query<FundingMethodMutationRow>(
            `INSERT INTO dropship.dropship_funding_methods AS fm
              (vendor_id, rail, status, provider_customer_id, provider_payment_method_id,
               usdc_wallet_address, display_label, is_default, metadata, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $10)
             ON CONFLICT (vendor_id, rail, provider_payment_method_id)
               WHERE provider_payment_method_id IS NOT NULL
             DO UPDATE
               SET status = CASE WHEN fm.status = 'archived' THEN fm.status ELSE EXCLUDED.status END,
                   provider_customer_id = CASE WHEN fm.status = 'archived' THEN fm.provider_customer_id ELSE EXCLUDED.provider_customer_id END,
                   usdc_wallet_address = CASE WHEN fm.status = 'archived' THEN fm.usdc_wallet_address ELSE EXCLUDED.usdc_wallet_address END,
                   display_label = CASE WHEN fm.status = 'archived' THEN fm.display_label ELSE EXCLUDED.display_label END,
                   is_default = CASE WHEN fm.status = 'archived' THEN false ELSE (fm.is_default OR EXCLUDED.is_default) END,
                   metadata = CASE WHEN fm.status = 'archived' THEN fm.metadata ELSE EXCLUDED.metadata END,
                   updated_at = CASE WHEN fm.status = 'archived' THEN fm.updated_at ELSE EXCLUDED.updated_at END
             RETURNING id, vendor_id, rail, status, provider_customer_id,
                       provider_payment_method_id, usdc_wallet_address, display_label,
                       is_default, metadata, created_at, updated_at,
                       (xmax = 0) AS inserted`,
            [
              input.vendorId,
              input.rail,
              input.status,
              input.providerCustomerId,
              input.providerPaymentMethodId,
              input.usdcWalletAddress,
              input.displayLabel,
              shouldBeDefault,
              JSON.stringify(input.metadata ?? {}),
              input.updatedAt,
            ],
          );
      const row = requiredRow(result.rows[0], "Dropship funding method upsert did not return a row.");
      const fundingMethod = mapFundingMethodRow(row);
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_funding_methods",
        entityId: String(fundingMethod.fundingMethodId),
        eventType: row.inserted ? "funding_method_registered" : "funding_method_refreshed",
        payload: {
          fundingMethodId: fundingMethod.fundingMethodId,
          rail: fundingMethod.rail,
          status: fundingMethod.status,
          displayLabel: fundingMethod.displayLabel,
          isDefault: fundingMethod.isDefault,
        },
        createdAt: input.updatedAt,
      });
      await client.query("COMMIT");
      return {
        fundingMethod,
        idempotentReplay: !row.inserted,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  private async findLedgerReplayAfterUniqueConflict(
    input: {
      vendorId: number;
      idempotencyKey: string;
      referenceType: string;
      referenceId: string;
      type?: DropshipWalletLedgerRecord["type"];
      status?: DropshipWalletLedgerRecord["status"];
      amountCents: number;
      currency: string;
      fundingMethodId?: number | null;
      externalTransactionId?: string | null;
      metadata?: Record<string, unknown>;
      rail?: CreateDropshipWalletFundingLedgerInput["rail"];
      requestHash: string;
      occurredAt: Date;
    },
  ): Promise<DropshipWalletMutationResult | null> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const account = await loadWalletAccountForMutation(client, {
        vendorId: input.vendorId,
        walletAccountId: null,
        currency: input.currency,
        occurredAt: input.occurredAt,
      });
      const ledgerEntry = await findReplayLedgerWithClient(client, input);
      if (!ledgerEntry) {
        await client.query("COMMIT");
        return null;
      }
      if ((input.type ?? "funding") === "funding" && ledgerEntry.status === "settled" && input.status === "pending") {
        assertLedgerReplayMatches(ledgerEntry, {
          type: "funding",
          amountCents: input.amountCents,
          currency: input.currency,
          status: "settled",
          referenceType: input.referenceType,
          referenceId: input.referenceId,
          requestHash: input.requestHash,
        });
        await client.query("COMMIT");
        return {
          account,
          ledgerEntry,
          idempotentReplay: true,
        };
      }
      if ((input.type ?? "funding") === "funding" && ledgerEntry.status === "pending" && input.status === "settled") {
        assertLedgerReplayMatches(ledgerEntry, {
          type: "funding",
          amountCents: input.amountCents,
          currency: input.currency,
          status: "pending",
          referenceType: input.referenceType,
          referenceId: input.referenceId,
          requestHash: input.requestHash,
        });
        const settled = await settlePendingFundingWithClient(client, {
          account,
          ledgerEntry,
          fundingMethodId: input.fundingMethodId ?? ledgerEntry.fundingMethodId,
          externalTransactionId: input.externalTransactionId ?? ledgerEntry.externalTransactionId,
          metadata: {
            ...(input.metadata ?? {}),
            ...(input.rail ? { rail: input.rail } : {}),
            requestHash: input.requestHash,
            settledFromPending: true,
          },
          settledAt: input.occurredAt,
        });
        await recordWalletAuditEvent(client, {
          vendorId: input.vendorId,
          entityType: "dropship_wallet_ledger",
          entityId: String(settled.ledgerEntry.ledgerEntryId),
          eventType: "wallet_funding_settled",
          payload: serializeLedgerForAudit(settled.ledgerEntry),
          createdAt: input.occurredAt,
        });
        const effectiveRail = input.rail
          ?? (typeof ledgerEntry.metadata?.rail === "string"
            ? ledgerEntry.metadata.rail as CreateDropshipWalletFundingLedgerInput["rail"]
            : undefined);
        const accrued = effectiveRail
          ? await accrueRewardsForSettledCreditWithClient(client, {
              account: settled.account,
              credit: settled.ledgerEntry,
              rail: effectiveRail,
              occurredAt: input.occurredAt,
            })
          : null;
        await client.query("COMMIT");
        return {
          account: accrued?.account ?? settled.account,
          ledgerEntry: settled.ledgerEntry,
          idempotentReplay: false,
        };
      }
      assertLedgerReplayMatches(ledgerEntry, {
        type: input.type ?? "funding",
        amountCents: input.amountCents,
        currency: input.currency,
        status: input.status ?? ledgerEntry.status,
        referenceType: input.referenceType,
        referenceId: input.referenceId,
        requestHash: input.requestHash,
      });
      await client.query("COMMIT");
      return {
        account,
        ledgerEntry,
        idempotentReplay: true,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  private async findConfirmedUsdcFundingReplayAfterUniqueConflict(
    input: CreateDropshipConfirmedUsdcFundingRepositoryInput,
  ): Promise<DropshipConfirmedUsdcFundingResult | null> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const normalizedTxHash = input.transactionHash.toLowerCase();
      const normalizedToAddress = input.toAddress.toLowerCase();
      const normalizedFromAddress = input.fromAddress ? input.fromAddress.toLowerCase() : null;
      const normalizedInput = {
        ...input,
        transactionHash: normalizedTxHash,
        toAddress: normalizedToAddress,
        fromAddress: normalizedFromAddress,
      };
      const usdcLedgerEntry = await findUsdcLedgerByTransactionWithClient(client, {
        chainId: input.chainId,
        transactionHash: normalizedTxHash,
        logIndex: input.logIndex,
      });
      if (usdcLedgerEntry) {
        const replay = await replayConfirmedUsdcFundingWithClient(client, normalizedInput, usdcLedgerEntry);
        await client.query("COMMIT");
        return replay;
      }

      // Cross-null log_index collision (trg_dropship_usdc_tx_log_collision):
      // e.g. chain watcher already recorded log_index=0 and operator sent logIndex=null.
      const anyTxEntries = await client.query<UsdcLedgerRow>(
        `SELECT ${USDC_LEDGER_COLUMNS}
         FROM dropship.dropship_usdc_ledger_entries
         WHERE chain_id = $1
           AND transaction_hash = $2
         ORDER BY id ASC`,
        [input.chainId, normalizedTxHash],
      );
      if (anyTxEntries.rows.length > 0) {
        if (anyTxEntries.rows.length === 1) {
          const single = mapUsdcLedgerRow(anyTxEntries.rows[0]!);
          if (
            single.vendorId === normalizedInput.vendorId
            && single.amountAtomicUnits === normalizedInput.amountAtomicUnits
            && single.toAddress === normalizedInput.toAddress
            && single.status === "settled"
            && single.walletLedgerId !== null
          ) {
            const replay = await replayConfirmedUsdcFundingWithClient(client, normalizedInput, single);
            await client.query("COMMIT");
            return replay;
          }
        }
        throw new DropshipError(
          "DROPSHIP_USDC_TRANSACTION_CONFLICT",
          "USDC transaction is already recorded on chain; duplicate or conflicting manual confirmation blocked.",
          {
            vendorId: input.vendorId,
            chainId: input.chainId,
            transactionHash: normalizedTxHash,
            recordedCount: anyTxEntries.rows.length,
            retryable: false,
          },
        );
      }

      const ledgerEntry = await findReplayLedgerWithClient(client, {
        vendorId: input.vendorId,
        idempotencyKey: input.idempotencyKey,
        referenceType: "usdc_base_transaction",
        referenceId: usdcTransactionReferenceId(input),
      });
      if (!ledgerEntry) {
        await client.query("COMMIT");
        return null;
      }
      assertLedgerReplayMatches(ledgerEntry, {
        type: "funding",
        amountCents: input.amountCents,
        currency: input.currency,
        status: "settled",
        referenceType: "usdc_base_transaction",
        referenceId: usdcTransactionReferenceId(input),
        requestHash: input.requestHash,
      });
      const account = await getOrCreateWalletAccountWithClient(client, {
        vendorId: input.vendorId,
        currency: input.currency,
        now: input.occurredAt,
      });
      const insertedUsdcLedgerEntry = await insertUsdcLedgerEntryWithClient(client, {
        vendorId: input.vendorId,
        walletLedgerId: ledgerEntry.ledgerEntryId,
        chainId: input.chainId,
        transactionHash: input.transactionHash,
        fromAddress: input.fromAddress ?? null,
        toAddress: input.toAddress,
        logIndex: input.logIndex,
        amountAtomicUnits: input.amountAtomicUnits,
        confirmations: input.confirmations,
        status: "settled",
        observedAt: input.observedAt,
        settledAt: input.occurredAt,
      });
      await recordWalletAuditEvent(client, {
        vendorId: input.vendorId,
        entityType: "dropship_usdc_ledger_entries",
        entityId: String(insertedUsdcLedgerEntry.usdcLedgerEntryId),
        eventType: "wallet_usdc_funding_observed",
        payload: serializeUsdcLedgerForAudit(insertedUsdcLedgerEntry),
        createdAt: input.occurredAt,
      });
      await client.query("COMMIT");
      return {
        account,
        ledgerEntry,
        usdcLedgerEntry: insertedUsdcLedgerEntry,
        idempotentReplay: true,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }
}

export async function ensureDropshipWalletScaffoldingForVendor(
  client: PoolClient,
  input: {
    vendorId: number;
    now: Date;
  },
): Promise<void> {
  await getOrCreateWalletAccountWithClient(client, {
    vendorId: input.vendorId,
    currency: "USD",
    now: input.now,
  });
  await client.query(
    `INSERT INTO dropship.dropship_auto_reload_settings
      (vendor_id, enabled, minimum_balance_cents, payment_hold_timeout_minutes, created_at, updated_at)
     VALUES ($1, true, 5000, 2880, $2, $2)
     ON CONFLICT (vendor_id) DO NOTHING`,
    [input.vendorId, input.now],
  );
}

async function replayConfirmedUsdcFundingWithClient(
  client: PoolClient,
  input: CreateDropshipConfirmedUsdcFundingRepositoryInput,
  usdcLedgerEntry: DropshipUsdcLedgerEntryRecord,
): Promise<DropshipConfirmedUsdcFundingResult> {
  if (usdcLedgerEntry.vendorId !== input.vendorId) {
    throw new DropshipError(
      "DROPSHIP_USDC_TRANSACTION_CONFLICT",
      "USDC transaction hash is already recorded for a different dropship vendor.",
      {
        vendorId: input.vendorId,
        recordedVendorId: usdcLedgerEntry.vendorId,
        chainId: input.chainId,
        transactionHash: input.transactionHash,
      },
    );
  }
  if (!usdcLedgerEntry.walletLedgerId) {
    throw new DropshipError(
      "DROPSHIP_USDC_WALLET_LEDGER_MISSING",
      "USDC transaction is not linked to a wallet ledger entry.",
      {
        vendorId: input.vendorId,
        usdcLedgerEntryId: usdcLedgerEntry.usdcLedgerEntryId,
      },
    );
  }
  const ledgerEntry = await loadWalletLedgerByIdWithClient(client, {
    vendorId: input.vendorId,
    ledgerEntryId: usdcLedgerEntry.walletLedgerId,
  });
  if (ledgerEntry.metadata.source === "chain_watcher") {
    if (usdcLedgerEntry.status !== "settled" || ledgerEntry.status !== "settled") {
      throw new DropshipError(
        "DROPSHIP_USDC_TRANSACTION_CONFLICT",
        "USDC transfer is already observed as pending by the chain watcher; wait for safe-head settlement.",
        {
          vendorId: input.vendorId,
          usdcLedgerEntryId: usdcLedgerEntry.usdcLedgerEntryId,
          chainId: input.chainId,
          transactionHash: input.transactionHash,
          status: usdcLedgerEntry.status,
          retryable: false,
        },
      );
    }
    if (
      usdcLedgerEntry.amountAtomicUnits !== input.amountAtomicUnits
      || (input.fromAddress !== null && input.fromAddress !== undefined && usdcLedgerEntry.fromAddress !== input.fromAddress)
      || usdcLedgerEntry.toAddress !== input.toAddress
      || ledgerEntry.amountCents !== input.amountCents
      || ledgerEntry.currency !== input.currency
    ) {
      throw new DropshipError(
        "DROPSHIP_USDC_TRANSACTION_CONFLICT",
        "USDC transaction hash was reused with different transfer details.",
        {
          vendorId: input.vendorId,
          usdcLedgerEntryId: usdcLedgerEntry.usdcLedgerEntryId,
          chainId: input.chainId,
          transactionHash: input.transactionHash,
          retryable: false,
        },
      );
    }
    const account = await getOrCreateWalletAccountWithClient(client, {
      vendorId: input.vendorId,
      currency: input.currency,
      now: input.occurredAt,
    });
    return {
      account,
      ledgerEntry,
      usdcLedgerEntry,
      idempotentReplay: true,
    };
  }
  assertLedgerReplayMatches(ledgerEntry, {
    type: "funding",
    amountCents: input.amountCents,
    currency: input.currency,
    status: "settled",
    referenceType: "usdc_base_transaction",
    referenceId: usdcTransactionReferenceId(input),
    requestHash: input.requestHash,
  });
  if (
    usdcLedgerEntry.amountAtomicUnits !== input.amountAtomicUnits
    || usdcLedgerEntry.fromAddress !== (input.fromAddress ?? null)
    || usdcLedgerEntry.toAddress !== input.toAddress
  ) {
    throw new DropshipError(
      "DROPSHIP_USDC_TRANSACTION_CONFLICT",
      "USDC transaction hash was reused with different transfer details.",
      {
        vendorId: input.vendorId,
        usdcLedgerEntryId: usdcLedgerEntry.usdcLedgerEntryId,
        chainId: input.chainId,
        transactionHash: input.transactionHash,
      },
    );
  }
  const account = await getOrCreateWalletAccountWithClient(client, {
    vendorId: input.vendorId,
    currency: input.currency,
    now: input.occurredAt,
  });
  return {
    account,
    ledgerEntry,
    usdcLedgerEntry,
    idempotentReplay: true,
  };
}

/**
 * Void a pending funding credit: the amount leaves the pending balance, the
 * ledger row is marked failed with the reason, and the audit row is written.
 * Shared by a returned bank transfer and a USDC deposit a reorg removed.
 */
async function voidPendingFundingWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    ledgerEntry: DropshipWalletLedgerRecord;
    failure: {
      code: string | null;
      message: string | null;
      providerStatus: string | null;
      providerEventId: string;
    };
    occurredAt: Date;
  },
): Promise<{ account: DropshipWalletAccountRecord; ledgerEntry: DropshipWalletLedgerRecord }> {
  const { ledgerEntry } = input;
  if (ledgerEntry.walletAccountId === null) {
    throw new DropshipError(
      "DROPSHIP_WALLET_LEDGER_ACCOUNT_MISSING",
      "Dropship wallet funding ledger entry is not attached to a wallet account.",
      { vendorId: input.vendorId, ledgerEntryId: ledgerEntry.ledgerEntryId, retryable: false },
    );
  }
  if (ledgerEntry.status !== "pending" || ledgerEntry.type !== "funding") {
    throw new DropshipError(
      "DROPSHIP_WALLET_SETTLEMENT_STATE_INVALID",
      "Only pending funding ledger entries can be voided.",
      { ledgerEntryId: ledgerEntry.ledgerEntryId, status: ledgerEntry.status },
    );
  }
  const account = await loadWalletAccountByIdWithClient(client, {
    vendorId: input.vendorId,
    walletAccountId: ledgerEntry.walletAccountId,
    forUpdate: true,
  });
  if (!account) {
    throw new DropshipError(
      "DROPSHIP_WALLET_ACCOUNT_NOT_FOUND",
      "Dropship wallet account was not found.",
      { vendorId: input.vendorId, walletAccountId: ledgerEntry.walletAccountId, retryable: false },
    );
  }
  const nextPending = account.pendingBalanceCents - ledgerEntry.amountCents;
  if (nextPending < 0) {
    // The pending balance no longer contains this credit. That is a
    // bookkeeping fault, not something to paper over with a clamp: fail
    // closed so the caller retries and a human sees the code.
    throw new DropshipError(
      "DROPSHIP_WALLET_PENDING_BALANCE_INCONSISTENT",
      "Dropship wallet pending balance is smaller than the pending credit being voided.",
      {
        vendorId: input.vendorId,
        walletAccountId: account.walletAccountId,
        ledgerEntryId: ledgerEntry.ledgerEntryId,
        pendingBalanceCents: account.pendingBalanceCents,
        amountCents: ledgerEntry.amountCents,
        retryable: false,
      },
    );
  }
  const updatedAccount = await updateWalletBalancesWithClient(client, {
    walletAccountId: account.walletAccountId,
    vendorId: input.vendorId,
    availableBalanceCents: account.availableBalanceCents,
    pendingBalanceCents: nextPending,
    updatedAt: input.occurredAt,
  });
  const failedEntry = await updateLedgerFailureWithClient(client, {
    ledgerEntryId: ledgerEntry.ledgerEntryId,
    vendorId: input.vendorId,
    availableBalanceAfterCents: account.availableBalanceCents,
    pendingBalanceAfterCents: nextPending,
    metadata: {
      ...ledgerEntry.metadata,
      failure: {
        code: input.failure.code,
        message: input.failure.message,
        providerStatus: input.failure.providerStatus,
        providerEventId: input.failure.providerEventId,
        failedAt: input.occurredAt.toISOString(),
      },
    },
  });
  await recordWalletAuditEvent(client, {
    vendorId: input.vendorId,
    entityType: "dropship_wallet_ledger",
    entityId: String(failedEntry.ledgerEntryId),
    eventType: "wallet_funding_failed",
    payload: serializeLedgerForAudit(failedEntry),
    createdAt: input.occurredAt,
  });
  return { account: updatedAccount, ledgerEntry: failedEntry };
}

/**
 * Rewards on a funding credit that just settled (funding design phase 7):
 * the amount credited times the rail's rate in force, read on this client so
 * the accrual is decided in the transaction that settles the credit. One
 * `rewards_earned` row per credit, referenced by the credit's ledger id, so a
 * replayed settlement finds the row and moves nothing. A zero rate or an
 * amount too small to earn a cent writes nothing: the ledger refuses a zero
 * amount, and the credit's own row already records the settlement.
 *
 * The points become a lot of their own (migration 0705), dated from the
 * expiry setting in force now, so a later change to the setting leaves them
 * as they were earned.
 */
async function accrueRewardsForSettledCreditWithClient(
  client: PoolClient,
  input: {
    account: DropshipWalletAccountRecord;
    credit: DropshipWalletLedgerRecord;
    rail: DropshipRewardsRail;
    occurredAt: Date;
  },
): Promise<{ account: DropshipWalletAccountRecord; ledgerEntry: DropshipWalletLedgerRecord } | null> {
  const policy = await loadRewardsPolicyInForceWithClient(client);
  const decision = decideRewardsAccrual({
    rail: input.rail,
    creditAmountCents: input.credit.amountCents,
    rates: policy.rates,
  });
  if (decision.rewardsCents === 0) {
    return null;
  }
  const referenceId = String(input.credit.ledgerEntryId);
  const existing = await findLedgerByReferenceWithClient(client, {
    referenceType: REWARDS_EARNED_REFERENCE_TYPE,
    referenceId,
    type: "rewards_earned",
    forUpdate: false,
  });
  if (existing) {
    return { account: input.account, ledgerEntry: existing };
  }
  await reconcileRewardsLotsWithClient(client, {
    account: input.account,
    cause: "rewards_earned",
    now: input.occurredAt,
  });
  const expiresAt = rewardsLotExpiresAt({ earnedAt: input.occurredAt, expiryDays: policy.expiryDays });
  const nextRewards = input.account.rewardsBalanceCents + decision.rewardsCents;
  const updatedAccount = await updateWalletBalancesWithClient(client, {
    walletAccountId: input.account.walletAccountId,
    vendorId: input.account.vendorId,
    availableBalanceCents: input.account.availableBalanceCents,
    pendingBalanceCents: input.account.pendingBalanceCents,
    rewardsBalanceCents: nextRewards,
    updatedAt: input.occurredAt,
  });
  const ledgerEntry = await insertLedgerEntryWithClient(client, {
    walletAccountId: input.account.walletAccountId,
    vendorId: input.account.vendorId,
    type: "rewards_earned",
    status: "settled",
    amountCents: decision.rewardsCents,
    currency: input.credit.currency,
    availableBalanceAfterCents: input.account.availableBalanceCents,
    pendingBalanceAfterCents: input.account.pendingBalanceCents,
    rewardsBalanceAfterCents: nextRewards,
    referenceType: REWARDS_EARNED_REFERENCE_TYPE,
    referenceId,
    idempotencyKey: `rewards-earned:${referenceId}`,
    fundingMethodId: input.credit.fundingMethodId,
    externalTransactionId: null,
    metadata: {
      fundingLedgerEntryId: input.credit.ledgerEntryId,
      creditAmountCents: input.credit.amountCents,
      rateBps: decision.rateBps,
      rail: input.rail,
      // When these points expire, fixed now: null is never.
      expiryDays: policy.expiryDays,
      expiresAt: expiresAt?.toISOString() ?? null,
    },
    createdAt: input.occurredAt,
    settledAt: input.occurredAt,
  });
  const lot = await addEarnedRewardsLotWithClient(client, {
    account: input.account,
    ledgerEntryId: ledgerEntry.ledgerEntryId,
    cents: decision.rewardsCents,
    earnedAt: input.occurredAt,
    expiryDays: policy.expiryDays,
    now: input.occurredAt,
  });
  await recordWalletAuditEvent(client, {
    vendorId: input.account.vendorId,
    entityType: "dropship_wallet_ledger",
    entityId: String(ledgerEntry.ledgerEntryId),
    eventType: "wallet_rewards_earned",
    payload: {
      ...serializeLedgerForAudit(ledgerEntry),
      rewardsLotId: lot.lotId,
      before: { rewardsBalanceCents: input.account.rewardsBalanceCents },
      after: { rewardsBalanceCents: nextRewards },
    },
    createdAt: input.occurredAt,
  });
  return { account: updatedAccount, ledgerEntry };
}

async function settlePendingFundingWithClient(
  client: PoolClient,
  input: {
    account: DropshipWalletAccountRecord;
    ledgerEntry: DropshipWalletLedgerRecord;
    fundingMethodId: number | null;
    externalTransactionId: string | null;
    metadata: Record<string, unknown>;
    settledAt: Date;
  },
): Promise<DropshipWalletMutationResult> {
  if (input.ledgerEntry.status !== "pending" || input.ledgerEntry.type !== "funding") {
    throw new DropshipError(
      "DROPSHIP_WALLET_SETTLEMENT_STATE_INVALID",
      "Only pending funding ledger entries can be settled.",
      { ledgerEntryId: input.ledgerEntry.ledgerEntryId, status: input.ledgerEntry.status },
    );
  }
  if (input.account.pendingBalanceCents < input.ledgerEntry.amountCents) {
    throw new DropshipError(
      "DROPSHIP_WALLET_PENDING_BALANCE_INVARIANT_FAILED",
      "Dropship wallet pending balance is lower than the settlement amount.",
      {
        walletAccountId: input.account.walletAccountId,
        ledgerEntryId: input.ledgerEntry.ledgerEntryId,
        pendingBalanceCents: input.account.pendingBalanceCents,
        amountCents: input.ledgerEntry.amountCents,
      },
    );
  }

  const nextAvailable = input.account.availableBalanceCents + input.ledgerEntry.amountCents;
  const nextPending = input.account.pendingBalanceCents - input.ledgerEntry.amountCents;
  const updatedAccount = await updateWalletBalancesWithClient(client, {
    walletAccountId: input.account.walletAccountId,
    vendorId: input.account.vendorId,
    availableBalanceCents: nextAvailable,
    pendingBalanceCents: nextPending,
    updatedAt: input.settledAt,
  });
  const updatedLedger = await updateLedgerSettlementWithClient(client, {
    ledgerEntryId: input.ledgerEntry.ledgerEntryId,
    vendorId: input.ledgerEntry.vendorId,
    availableBalanceAfterCents: nextAvailable,
    pendingBalanceAfterCents: nextPending,
    fundingMethodId: input.fundingMethodId ?? input.ledgerEntry.fundingMethodId,
    externalTransactionId: input.externalTransactionId ?? input.ledgerEntry.externalTransactionId,
    metadata: {
      ...input.ledgerEntry.metadata,
      ...input.metadata,
    },
    settledAt: input.settledAt,
  });
  return {
    account: updatedAccount,
    ledgerEntry: updatedLedger,
    idempotentReplay: false,
  };
}

async function updateLedgerSettlementWithClient(
  client: PoolClient,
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
): Promise<DropshipWalletLedgerRecord> {
  const row = await settlePendingFundingWalletLedgerWithClient(client, input);
  return mapLedgerRow(requiredRow(row as WalletLedgerRow | undefined, "Dropship wallet pending funding settlement did not return a row."));
}

/** Reference types of the two rows a dispute can add to the ledger (funding design phase 4). */
const DISPUTE_REVERSAL_REFERENCE_TYPE = "stripe_dispute";
const DISPUTE_REINSTATEMENT_REFERENCE_TYPE = "stripe_dispute_reinstated";
const PAYMENT_FAILED_REVERSAL_REFERENCE_TYPE = "stripe_payment_failed";
const PAYMENT_FAILED_REWARDS_REVERSAL_REFERENCE_TYPE = "stripe_payment_failed_rewards";
/**
 * Reference types of the rewards rows (funding design phase 7). Each names a
 * distinct row for one funding credit or one dispute, under the ledger's
 * unique (reference_type, reference_id) index.
 */
const REWARDS_EARNED_REFERENCE_TYPE = "wallet_funding_rewards";
const DISPUTE_REWARDS_REVERSAL_REFERENCE_TYPE = "stripe_dispute_rewards";
const DISPUTE_REWARDS_REINSTATEMENT_REFERENCE_TYPE = "stripe_dispute_rewards_reinstated";
/** One `rewards_expired` row per lot and expiry, referenced `${lotId}:${sequence}` (migration 0705). */
const REWARDS_EXPIRY_REFERENCE_TYPE = "wallet_rewards_lot_expiry";

async function reverseFailedSettledFundingWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    credit: DropshipWalletLedgerRecord;
    failureCode: string | null;
    failureMessage: string | null;
    providerStatus: string | null;
    providerEventId: string;
    occurredAt: Date;
    pauseVendor: FailDropshipPendingFundingRepositoryInput["pauseVendor"];
  },
): Promise<DropshipWalletFundingFailureRepositoryResult> {
  const { credit } = input;
  if (credit.walletAccountId === null) {
    throw new DropshipError(
      "DROPSHIP_WALLET_LEDGER_ACCOUNT_MISSING",
      "Dropship wallet funding ledger entry is not attached to a wallet account.",
      { vendorId: input.vendorId, ledgerEntryId: credit.ledgerEntryId, retryable: false },
    );
  }
  const existingReversal = await findLedgerByReferenceWithClient(client, {
    referenceType: PAYMENT_FAILED_REVERSAL_REFERENCE_TYPE,
    referenceId: String(credit.ledgerEntryId),
    type: "funding_reversal",
    forUpdate: false,
  });
  if (existingReversal) {
    const account = await loadWalletAccountByIdWithClient(client, {
      vendorId: input.vendorId,
      walletAccountId: credit.walletAccountId,
    });
    return {
      account: requiredRow(account ?? undefined, "Dropship wallet account for a reversed failed credit was not found."),
      ledgerEntry: existingReversal,
      idempotentReplay: true,
      vendorPaused: null,
    };
  }

  const account = await loadWalletAccountByIdWithClient(client, {
    vendorId: input.vendorId,
    walletAccountId: credit.walletAccountId,
    forUpdate: true,
  });
  if (!account) {
    throw new DropshipError(
      "DROPSHIP_WALLET_ACCOUNT_NOT_FOUND",
      "Dropship wallet account was not found.",
      { vendorId: input.vendorId, walletAccountId: credit.walletAccountId, retryable: false },
    );
  }

  const earned = await findLedgerByReferenceWithClient(client, {
    referenceType: REWARDS_EARNED_REFERENCE_TYPE,
    referenceId: String(credit.ledgerEntryId),
    type: "rewards_earned",
    forUpdate: false,
  });
  const clawback = decideRewardsClawback({
    earnedCents: earned?.amountCents ?? 0,
    creditAmountCents: credit.amountCents,
    reversalCents: credit.amountCents,
    rewardsBalanceCents: account.rewardsBalanceCents,
  });
  const cashReversalCents = credit.amountCents + clawback.fromCashCents;
  const nextAvailable = account.availableBalanceCents - cashReversalCents;
  const nextRewards = account.rewardsBalanceCents - clawback.fromRewardsCents;

  const updatedAccount = await updateWalletBalancesWithClient(client, {
    walletAccountId: account.walletAccountId,
    vendorId: input.vendorId,
    availableBalanceCents: nextAvailable,
    pendingBalanceCents: account.pendingBalanceCents,
    rewardsBalanceCents: nextRewards,
    updatedAt: input.occurredAt,
  });

  const reversal = await insertLedgerEntryWithClient(client, {
    walletAccountId: account.walletAccountId,
    vendorId: input.vendorId,
    type: "funding_reversal",
    status: "settled",
    amountCents: -cashReversalCents,
    currency: credit.currency,
    availableBalanceAfterCents: nextAvailable,
    pendingBalanceAfterCents: account.pendingBalanceCents,
    rewardsBalanceAfterCents: nextRewards,
    referenceType: PAYMENT_FAILED_REVERSAL_REFERENCE_TYPE,
    referenceId: String(credit.ledgerEntryId),
    idempotencyKey: `stripe-payment-failed:${credit.ledgerEntryId}`,
    fundingMethodId: credit.fundingMethodId,
    externalTransactionId: null,
    metadata: {
      provider: "stripe",
      providerEventId: input.providerEventId,
      providerPaymentIntentId: credit.referenceId,
      fundingLedgerEntryId: credit.ledgerEntryId,
      creditAmountCents: credit.amountCents,
      failureCode: input.failureCode,
      failureMessage: input.failureMessage,
      providerStatus: input.providerStatus,
      rail: credit.metadata.rail ?? null,
      lateSettlementFailure: true,
      rewardsClawback: {
        rewardsLedgerEntryId: earned?.ledgerEntryId ?? null,
        earnedCents: earned?.amountCents ?? 0,
        clawbackCents: clawback.clawbackCents,
        fromRewardsCents: clawback.fromRewardsCents,
        fromCashCents: clawback.fromCashCents,
      },
    },
    createdAt: input.occurredAt,
    settledAt: input.occurredAt,
  });

  await recordWalletAuditEvent(client, {
    vendorId: input.vendorId,
    entityType: "dropship_wallet_ledger",
    entityId: String(reversal.ledgerEntryId),
    eventType: "wallet_funding_reversed",
    payload: {
      ...serializeLedgerForAudit(reversal),
      before: { availableBalanceCents: account.availableBalanceCents, rewardsBalanceCents: account.rewardsBalanceCents },
      after: { availableBalanceCents: nextAvailable, rewardsBalanceCents: nextRewards },
    },
    createdAt: input.occurredAt,
  });

  if (clawback.fromRewardsCents > 0) {
    const lots = await reconcileRewardsLotsWithClient(client, {
      account,
      cause: "rewards_reversed",
      now: input.occurredAt,
    });
    const earnedLot = earned
      ? lots.find((lot) => lot.source === "earned" && lot.originLedgerEntryId === earned.ledgerEntryId) ?? null
      : null;
    const rewardsReversal = await insertLedgerEntryWithClient(client, {
      walletAccountId: account.walletAccountId,
      vendorId: input.vendorId,
      type: "rewards_reversed",
      status: "settled",
      amountCents: -clawback.fromRewardsCents,
      currency: credit.currency,
      availableBalanceAfterCents: nextAvailable,
      pendingBalanceAfterCents: account.pendingBalanceCents,
      rewardsBalanceAfterCents: nextRewards,
      referenceType: PAYMENT_FAILED_REWARDS_REVERSAL_REFERENCE_TYPE,
      referenceId: String(credit.ledgerEntryId),
      idempotencyKey: `stripe-payment-failed-rewards:${credit.ledgerEntryId}`,
      fundingMethodId: credit.fundingMethodId,
      externalTransactionId: null,
      metadata: {
        provider: "stripe",
        providerEventId: input.providerEventId,
        reversalLedgerEntryId: reversal.ledgerEntryId,
        fundingLedgerEntryId: credit.ledgerEntryId,
        rewardsLedgerEntryId: earned?.ledgerEntryId ?? null,
        clawbackCents: clawback.clawbackCents,
        fromCashCents: clawback.fromCashCents,
      },
      createdAt: input.occurredAt,
      settledAt: input.occurredAt,
    });
    const lotTakes = await takeRewardsFromLotsWithClient(client, {
      walletAccountId: account.walletAccountId,
      lots,
      amountCents: clawback.fromRewardsCents,
      ledgerEntryId: rewardsReversal.ledgerEntryId,
      preferredLotId: earnedLot?.lotId ?? null,
      now: input.occurredAt,
    });
    await recordWalletAuditEvent(client, {
      vendorId: input.vendorId,
      entityType: "dropship_wallet_ledger",
      entityId: String(rewardsReversal.ledgerEntryId),
      eventType: "wallet_rewards_reversed",
      payload: {
        ...serializeLedgerForAudit(rewardsReversal),
        rewardsLotTakes: lotTakes,
        before: { rewardsBalanceCents: account.rewardsBalanceCents },
        after: { rewardsBalanceCents: nextRewards },
      },
      createdAt: input.occurredAt,
    });
  }

  const pause = input.pauseVendor
    ? await pauseDropshipVendorWithClient(client, {
        vendorId: input.vendorId,
        reason: input.pauseVendor.reason,
        evidence: { ...input.pauseVendor.evidence, ledgerEntryId: reversal.ledgerEntryId },
        now: input.occurredAt,
      })
    : null;

  return {
    account: updatedAccount,
    ledgerEntry: reversal,
    idempotentReplay: false,
    vendorPaused: pause?.changed ? pause.standing : null,
  };
}

/**
 * A ledger row by its provider reference, across vendors: a dispute names
 * the provider's payment, and the credit for it is what says whose wallet it
 * is. The reference index is unique, so at most one row matches.
 */
async function findLedgerByReferenceWithClient(
  client: PoolClient,
  input: {
    referenceType: string;
    referenceId: string;
    type: DropshipWalletLedgerRecord["type"];
    forUpdate: boolean;
  },
): Promise<DropshipWalletLedgerRecord | null> {
  const result = await client.query<WalletLedgerRow>(
    `SELECT id, wallet_account_id, vendor_id, type, status, amount_cents, currency,
            available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
            reference_type, reference_id, idempotency_key, funding_method_id,
            external_transaction_id, metadata, created_at, settled_at
     FROM dropship.dropship_wallet_ledger
     WHERE reference_type = $1
       AND reference_id = $2
       AND type = $3
     ORDER BY id ASC
     LIMIT 1${input.forUpdate ? "\n     FOR UPDATE" : ""}`,
    [input.referenceType, input.referenceId, input.type],
  );
  return result.rows[0] ? mapLedgerRow(result.rows[0]) : null;
}

/** The funding entry a provider payment reference points at, locked for the transaction. */
async function findFundingLedgerByReferenceWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    referenceType: string;
    referenceId: string;
  },
): Promise<DropshipWalletLedgerRecord | null> {
  const result = await client.query<WalletLedgerRow>(
    `SELECT id, wallet_account_id, vendor_id, type, status, amount_cents, currency,
            available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
            reference_type, reference_id, idempotency_key, funding_method_id,
            external_transaction_id, metadata, created_at, settled_at
     FROM dropship.dropship_wallet_ledger
     WHERE vendor_id = $1
       AND type = 'funding'
       AND reference_type = $2
       AND reference_id = $3
     ORDER BY id ASC
     LIMIT 1
     FOR UPDATE`,
    [input.vendorId, input.referenceType, input.referenceId],
  );
  return result.rows[0] ? mapLedgerRow(result.rows[0]) : null;
}

async function updateLedgerFailureWithClient(
  client: PoolClient,
  input: {
    ledgerEntryId: number;
    vendorId: number;
    availableBalanceAfterCents: number;
    pendingBalanceAfterCents: number;
    metadata: Record<string, unknown>;
  },
): Promise<DropshipWalletLedgerRecord> {
  const row = await failPendingFundingWalletLedgerWithClient(client, input);
  return mapLedgerRow(requiredRow(row as WalletLedgerRow | undefined, "Dropship wallet pending funding failure did not return a row."));
}

async function loadWalletAccountForMutation(
  client: PoolClient,
  input: {
    vendorId: number;
    walletAccountId: number | null;
    currency: string;
    occurredAt: Date;
  },
): Promise<DropshipWalletAccountRecord> {
  const account = input.walletAccountId
    ? await loadWalletAccountByIdWithClient(client, {
        vendorId: input.vendorId,
        walletAccountId: input.walletAccountId,
        forUpdate: true,
      })
    : await getOrCreateWalletAccountWithClient(client, {
        vendorId: input.vendorId,
        currency: input.currency,
        now: input.occurredAt,
      });
  if (!account) {
    throw new DropshipError(
      "DROPSHIP_WALLET_ACCOUNT_NOT_FOUND",
      "Dropship wallet account was not found.",
      { vendorId: input.vendorId, walletAccountId: input.walletAccountId, retryable: false },
    );
  }
  if (account.status !== "active") {
    throw new DropshipError(
      "DROPSHIP_WALLET_ACCOUNT_NOT_ACTIVE",
      "Dropship wallet account is not active.",
      { vendorId: input.vendorId, walletAccountId: account.walletAccountId, status: account.status },
    );
  }
  if (account.currency !== input.currency) {
    throw new DropshipError(
      "DROPSHIP_WALLET_CURRENCY_MISMATCH",
      "Dropship wallet currency does not match the requested transaction currency.",
      {
        vendorId: input.vendorId,
        walletAccountId: account.walletAccountId,
        walletCurrency: account.currency,
        transactionCurrency: input.currency,
      },
    );
  }
  return account;
}

async function readWalletAccountLockFreeWithClient(
  client: PoolClient,
  vendorId: number,
): Promise<DropshipWalletAccountRecord | null> {
  const result = await client.query<WalletAccountRow>(
    `SELECT id, vendor_id, available_balance_cents, pending_balance_cents, rewards_balance_cents,
            currency, status, created_at, updated_at
     FROM dropship.dropship_wallet_accounts
     WHERE vendor_id = $1
     LIMIT 1`,
    [vendorId],
  );
  return result.rows[0] ? mapWalletAccountRow(result.rows[0]) : null;
}

async function getOrCreateWalletAccountWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    currency: string;
    now: Date;
  },
): Promise<DropshipWalletAccountRecord> {
  await client.query(
    `INSERT INTO dropship.dropship_wallet_accounts
      (vendor_id, available_balance_cents, pending_balance_cents, currency, status, created_at, updated_at)
     VALUES ($1, 0, 0, $2, 'active', $3, $3)
     ON CONFLICT (vendor_id) DO NOTHING`,
    [input.vendorId, input.currency, input.now],
  );
  const result = await client.query<WalletAccountRow>(
    `SELECT id, vendor_id, available_balance_cents, pending_balance_cents, rewards_balance_cents,
            currency, status, created_at, updated_at
     FROM dropship.dropship_wallet_accounts
     WHERE vendor_id = $1
     LIMIT 1
     FOR UPDATE`,
    [input.vendorId],
  );
  return mapWalletAccountRow(requiredRow(
    result.rows[0],
    "Dropship wallet account create/load did not return a row.",
  ));
}

async function loadWalletAccountByIdWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    walletAccountId: number;
    forUpdate?: boolean;
  },
): Promise<DropshipWalletAccountRecord | null> {
  const result = await client.query<WalletAccountRow>(
    `SELECT id, vendor_id, available_balance_cents, pending_balance_cents, rewards_balance_cents,
            currency, status, created_at, updated_at
     FROM dropship.dropship_wallet_accounts
     WHERE id = $1
       AND vendor_id = $2
     LIMIT 1
     ${input.forUpdate ? "FOR UPDATE" : ""}`,
    [input.walletAccountId, input.vendorId],
  );
  return result.rows[0] ? mapWalletAccountRow(result.rows[0]) : null;
}

async function updateWalletBalancesWithClient(
  client: PoolClient,
  input: {
    walletAccountId: number;
    vendorId: number;
    availableBalanceCents: number;
    pendingBalanceCents: number;
    /** The rewards balance to store; left as it is when absent (most cash moves never touch it). */
    rewardsBalanceCents?: number;
    updatedAt: Date;
  },
): Promise<DropshipWalletAccountRecord> {
  const result = await client.query<WalletAccountRow>(
    `UPDATE dropship.dropship_wallet_accounts
     SET available_balance_cents = $3,
         pending_balance_cents = $4,
         updated_at = $5,
         rewards_balance_cents = COALESCE($6, rewards_balance_cents)
     WHERE id = $1
       AND vendor_id = $2
     RETURNING id, vendor_id, available_balance_cents, pending_balance_cents, rewards_balance_cents,
               currency, status, created_at, updated_at`,
    [
      input.walletAccountId,
      input.vendorId,
      input.availableBalanceCents,
      input.pendingBalanceCents,
      input.updatedAt,
      input.rewardsBalanceCents ?? null,
    ],
  );
  return mapWalletAccountRow(requiredRow(
    result.rows[0],
    "Dropship wallet balance update did not return a row.",
  ));
}

const VENDOR_LIFECYCLE_STATUS_SQL = `SELECT status FROM dropship.dropship_vendors WHERE id = $1`;

async function getVendorLifecycleStatusWithClient(
  client: PoolClient,
  vendorId: number,
): Promise<DropshipVendorStatus | null> {
  const result = await client.query<{ status: DropshipVendorStatus }>(VENDOR_LIFECYCLE_STATUS_SQL, [vendorId]);
  return result.rows[0]?.status ?? null;
}

/** The vendor's funding method, locked for the rest of the transaction; absent is a not-found error. */
async function selectFundingMethodForUpdateWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    fundingMethodId: number;
  },
): Promise<FundingMethodRow> {
  const result = await client.query<FundingMethodRow>(
    `SELECT id, vendor_id, rail, status, provider_customer_id,
            provider_payment_method_id, usdc_wallet_address, display_label,
            is_default, metadata, created_at, updated_at
     FROM dropship.dropship_funding_methods
     WHERE id = $1
       AND vendor_id = $2
     LIMIT 1
     FOR UPDATE`,
    [input.fundingMethodId, input.vendorId],
  );
  const method = result.rows[0];
  if (!method) {
    throw new DropshipError(
      "DROPSHIP_FUNDING_METHOD_NOT_FOUND",
      "Dropship funding method was not found.",
      { vendorId: input.vendorId, fundingMethodId: input.fundingMethodId },
    );
  }
  return method;
}

/** Ledger entries still pending on the method: a bank debit that has neither landed nor failed. */
async function countPendingFundingOnMethodWithClient(
  client: PoolClient,
  input: { vendorId: number; fundingMethodId: number },
): Promise<number> {
  const result = await client.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
     FROM dropship.dropship_wallet_ledger
     WHERE vendor_id = $1
       AND funding_method_id = $2
       AND status = 'pending'`,
    [input.vendorId, input.fundingMethodId],
  );
  return result.rows[0]?.count ?? 0;
}

/** Other cards of the vendor a held order could be charged to (the wallet service's `isChargeableCard`). */
async function countOtherChargeableCardsWithClient(
  client: PoolClient,
  input: { vendorId: number; fundingMethodId: number },
): Promise<number> {
  const result = await client.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
     FROM dropship.dropship_funding_methods
     WHERE vendor_id = $1
       AND id <> $2
       AND rail = 'stripe_card'
       AND status = 'active'
       AND provider_customer_id IS NOT NULL
       AND provider_payment_method_id IS NOT NULL`,
    [input.vendorId, input.fundingMethodId],
  );
  return result.rows[0]?.count ?? 0;
}

async function assertFundingMethodCanBeUsed(
  client: PoolClient,
  input: {
    vendorId: number;
    fundingMethodId: number | null;
  },
): Promise<FundingMethodRow | null> {
  if (!input.fundingMethodId) return null;
  const method = await selectFundingMethodForUpdateWithClient(client, {
    vendorId: input.vendorId,
    fundingMethodId: input.fundingMethodId,
  });
  if (method.status !== "active") {
    throw new DropshipError(
      "DROPSHIP_FUNDING_METHOD_NOT_ACTIVE",
      "Dropship funding method is not active.",
      { vendorId: input.vendorId, fundingMethodId: input.fundingMethodId, status: method.status },
    );
  }
  return method;
}

async function findReplayLedgerWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    idempotencyKey: string;
    referenceType: string;
    referenceId: string;
  },
): Promise<DropshipWalletLedgerRecord | null> {
  const result = await client.query<WalletLedgerRow>(
    `SELECT id, wallet_account_id, vendor_id, type, status, amount_cents, currency,
            available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
            reference_type, reference_id, idempotency_key, funding_method_id,
            external_transaction_id, metadata, created_at, settled_at
     FROM dropship.dropship_wallet_ledger
     WHERE vendor_id = $1
       AND (
         idempotency_key = $2
         OR (reference_type = $3 AND reference_id = $4)
       )
     ORDER BY CASE WHEN idempotency_key = $2 THEN 0 ELSE 1 END, id ASC
     LIMIT 1
     FOR UPDATE`,
    [input.vendorId, input.idempotencyKey, input.referenceType, input.referenceId],
  );
  return result.rows[0] ? mapLedgerRow(result.rows[0]) : null;
}

async function insertLedgerEntryWithClient(
  client: PoolClient,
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
    /** The rewards balance after this line (migration 0702); every writer here states it. */
    rewardsBalanceAfterCents: number;
  },
): Promise<DropshipWalletLedgerRecord> {
  const row = await insertWalletLedgerFullRowWithClient(client, input);
  return mapLedgerRow(requiredRow(
    row as WalletLedgerRow | undefined,
    "Dropship wallet ledger insert did not return a row.",
  ));
}

async function loadWalletLedgerByIdWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    ledgerEntryId: number;
  },
): Promise<DropshipWalletLedgerRecord> {
  const result = await client.query<WalletLedgerRow>(
    `SELECT id, wallet_account_id, vendor_id, type, status, amount_cents, currency,
            available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
            reference_type, reference_id, idempotency_key, funding_method_id,
            external_transaction_id, metadata, created_at, settled_at
     FROM dropship.dropship_wallet_ledger
     WHERE id = $1
       AND vendor_id = $2
     LIMIT 1
     FOR UPDATE`,
    [input.ledgerEntryId, input.vendorId],
  );
  return mapLedgerRow(requiredRow(result.rows[0], "Dropship wallet ledger replay did not return a row."));
}

/**
 * One observation per (chain, transaction, log). A manual staff credit has
 * no log index and is keyed as -1, the same rule as the unique index.
 */
async function findUsdcLedgerByTransactionWithClient(
  client: PoolClient,
  input: {
    chainId: number;
    transactionHash: string;
    logIndex: number | null;
  },
): Promise<DropshipUsdcLedgerEntryRecord | null> {
  const result = await client.query<UsdcLedgerRow>(
    `SELECT ${USDC_LEDGER_COLUMNS}
     FROM dropship.dropship_usdc_ledger_entries
     WHERE chain_id = $1
       AND transaction_hash = $2
       AND COALESCE(log_index, -1) = $3
     LIMIT 1
     FOR UPDATE`,
    [input.chainId, input.transactionHash, input.logIndex ?? -1],
  );
  return result.rows[0] ? mapUsdcLedgerRow(result.rows[0]) : null;
}

async function loadUsdcLedgerByIdWithClient(
  client: PoolClient,
  input: { usdcLedgerEntryId: number; vendorId: number; forUpdate: boolean },
): Promise<DropshipUsdcLedgerEntryRecord | null> {
  const result = await client.query<UsdcLedgerRow>(
    `SELECT ${USDC_LEDGER_COLUMNS}
     FROM dropship.dropship_usdc_ledger_entries
     WHERE id = $1
       AND vendor_id = $2
     LIMIT 1${input.forUpdate ? "\n     FOR UPDATE" : ""}`,
    [input.usdcLedgerEntryId, input.vendorId],
  );
  return result.rows[0] ? mapUsdcLedgerRow(result.rows[0]) : null;
}

async function updateUsdcLedgerChainStateWithClient(
  client: PoolClient,
  input: {
    usdcLedgerEntryId: number;
    vendorId: number;
    status: "pending" | "settled" | "voided";
    confirmations: number;
    blockNumber: number;
    blockHash: string;
    settledAt: Date | null;
    voidedAt: Date | null;
  },
): Promise<DropshipUsdcLedgerEntryRecord> {
  const result = await client.query<UsdcLedgerRow>(
    `UPDATE dropship.dropship_usdc_ledger_entries
     SET status = $3,
         confirmations = $4,
         block_number = $5,
         block_hash = $6,
         settled_at = $7,
         voided_at = $8
     WHERE id = $1
       AND vendor_id = $2
     RETURNING ${USDC_LEDGER_COLUMNS}`,
    [
      input.usdcLedgerEntryId,
      input.vendorId,
      input.status,
      input.confirmations,
      input.blockNumber,
      input.blockHash,
      input.settledAt,
      input.voidedAt,
    ],
  );
  return mapUsdcLedgerRow(requiredRow(result.rows[0], "Dropship USDC ledger update did not return a row."));
}

async function insertUsdcLedgerEntryWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    walletLedgerId: number | null;
    chainId: number;
    transactionHash: string;
    fromAddress: string | null;
    toAddress: string;
    amountAtomicUnits: string;
    confirmations: number;
    status: string;
    observedAt: Date;
    settledAt: Date | null;
    /** Chain facts the watcher records; a manual staff credit leaves them null. */
    logIndex?: number | null;
    blockNumber?: number | null;
    blockHash?: string | null;
    tokenAddress?: string | null;
    depositAddressId?: number | null;
    dustAtomicUnits?: string;
  },
): Promise<DropshipUsdcLedgerEntryRecord> {
  const result = await client.query<UsdcLedgerRow>(
    `INSERT INTO dropship.dropship_usdc_ledger_entries
      (vendor_id, wallet_ledger_id, chain_id, transaction_hash, from_address,
       to_address, amount_atomic_units, confirmations, status, observed_at, settled_at,
       log_index, block_number, block_hash, token_address, deposit_address_id, dust_atomic_units)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     RETURNING ${USDC_LEDGER_COLUMNS}`,
    [
      input.vendorId,
      input.walletLedgerId,
      input.chainId,
      input.transactionHash,
      input.fromAddress,
      input.toAddress,
      input.amountAtomicUnits,
      input.confirmations,
      input.status,
      input.observedAt,
      input.settledAt,
      input.logIndex ?? null,
      input.blockNumber ?? null,
      input.blockHash ?? null,
      input.tokenAddress ?? null,
      input.depositAddressId ?? null,
      input.dustAtomicUnits ?? "0",
    ],
  );
  return mapUsdcLedgerRow(requiredRow(result.rows[0], "Dropship USDC ledger insert did not return a row."));
}

async function listFundingMethodsWithClient(
  client: PoolClient,
  vendorId: number,
): Promise<DropshipFundingMethodRecord[]> {
  const result = await client.query<FundingMethodRow>(
    `SELECT id, vendor_id, rail, status, provider_customer_id,
            provider_payment_method_id, usdc_wallet_address, display_label,
            is_default, metadata, created_at, updated_at
     FROM dropship.dropship_funding_methods
     WHERE vendor_id = $1
     ORDER BY is_default DESC, created_at DESC, id DESC`,
    [vendorId],
  );
  return result.rows.map(mapFundingMethodRow);
}

async function getAutoReloadSettingWithClient(
  client: PoolClient,
  vendorId: number,
  lockAuthorization = false,
): Promise<DropshipAutoReloadSettingRecord | null> {
  const result = await client.query<AutoReloadRow>(
    `SELECT id, vendor_id, funding_method_id, enabled, minimum_balance_cents,
            max_single_reload_cents, top_up_amount_cents, payment_hold_timeout_minutes,
            acknowledged_card_fee_bps, acknowledged_at, spend_rewards_first, created_at, updated_at
     FROM dropship.dropship_auto_reload_settings
     WHERE vendor_id = $1
     LIMIT 1 ${lockAuthorization ? "FOR UPDATE" : ""}`,
    [vendorId],
  );
  return result.rows[0] ? mapAutoReloadRow(result.rows[0]) : null;
}

async function vendorHasActiveFundingMethodWithClient(
  client: PoolClient,
  vendorId: number,
): Promise<boolean> {
  const result = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM dropship.dropship_funding_methods
       WHERE vendor_id = $1
         AND status = 'active'
       LIMIT 1
     ) AS exists`,
    [vendorId],
  );
  return result.rows[0]?.exists === true;
}

async function listLedgerWithClient(
  client: PoolClient,
  vendorId: number,
  limit: number,
): Promise<DropshipWalletLedgerRecord[]> {
  const result = await client.query<WalletLedgerRow>(
    `SELECT id, wallet_account_id, vendor_id, type, status, amount_cents, currency,
            available_balance_after_cents, pending_balance_after_cents, rewards_balance_after_cents,
            reference_type, reference_id, idempotency_key, funding_method_id,
            external_transaction_id, metadata, created_at, settled_at
     FROM dropship.dropship_wallet_ledger
     WHERE vendor_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT $2`,
    [vendorId, limit],
  );
  return result.rows.map(mapLedgerRow);
}

// Both sides hold the vendor's wallet lock. The indexed intent marker also
// covers older Stripe payments that predate auto_reload_attempt_id metadata.
async function readAutoReloadFailure(
  client: PoolClient,
  input: { vendorId: number; referenceId: string },
): Promise<{ attempt_id: string | null } | undefined> {
  const result = await client.query<{ attempt_id: string | null }>(
    `SELECT payload->>'attemptId' AS attempt_id FROM dropship.dropship_audit_events
     WHERE entity_type = 'stripe_payment_intent' AND entity_id = $1
       AND event_type = 'wallet_auto_reload_provider_failed' AND vendor_id = $2
     LIMIT 1`,
    [input.referenceId, input.vendorId],
  );
  return result.rows[0];
}

async function recordAutoReloadFailure(
  client: PoolClient,
  input: FailDropshipPendingFundingRepositoryInput,
  ledger: DropshipWalletLedgerRecord | null,
): Promise<void> {
  const reload = input.autoReload;
  if (!reload) return;
  const { attemptId } = reload;
  const prior = await readAutoReloadFailure(client, input);
  const conflict = () => new DropshipError("DROPSHIP_AUTO_RELOAD_FAILURE_CONFLICT",
    "Payment failure does not match the automatic payment reservation.",
    { vendorId: input.vendorId, attemptId, providerPaymentIntentId: input.referenceId, retryable: false });
  if (prior) {
    if (prior.attempt_id !== (attemptId === null ? null : String(attemptId))) throw conflict();
    return;
  }
  if (attemptId !== null) {
    const changed = await client.query(
      `UPDATE dropship.dropship_auto_reload_attempts
       SET status = 'failed', provider_payment_intent_id = $2,
           failure_code = 'DROPSHIP_AUTO_RELOAD_PROVIDER_FAILED',
           failure_message = 'Automatic payment failed at provider.', updated_at = $3
       WHERE id = $1 AND vendor_id = $4 AND funding_method_id = $5 AND rail = $6
         AND charged_amount_cents = $7 AND currency = $8 AND reason = $9
         AND (provider_payment_intent_id IS NULL OR provider_payment_intent_id = $2)
         AND wallet_ledger_id IS NOT DISTINCT FROM $10::integer`,
      [attemptId, input.referenceId, input.occurredAt, input.vendorId, reload.fundingMethodId,
        reload.rail, reload.chargedCents, reload.currency, reload.reason, ledger?.ledgerEntryId ?? null],
    );
    if (changed.rowCount !== 1) throw conflict();
  }
  await recordWalletAuditEvent(client, {
    vendorId: input.vendorId, entityType: "stripe_payment_intent", entityId: input.referenceId,
    eventType: "wallet_auto_reload_provider_failed",
    payload: { ...reload, providerEventId: input.providerEventId, failureCode: input.failureCode,
      ledgerEntryId: ledger?.ledgerEntryId ?? null, priorLedgerStatus: ledger?.status ?? null },
    createdAt: input.occurredAt,
  });
}

function parseAutoReloadAttemptId(raw: string | number): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new DropshipError("DROPSHIP_AUTO_RELOAD_INVALID_ID", "Invalid auto-reload reservation id.");
  }
  return id;
}

/** Both the synchronous response and a verified webhook enter this same ledger transaction. */
async function completeAutoReloadWithCredit(
  client: PoolClient,
  input: CreateDropshipWalletFundingLedgerInput,
  ledger: DropshipWalletLedgerRecord,
): Promise<void> {
  if (input.autoReloadAttemptId === undefined) return;
  const result = await client.query(
    `UPDATE dropship.dropship_auto_reload_attempts
     SET status = $8, provider_payment_intent_id = $9, wallet_ledger_id = $10,
         failure_code = NULL, failure_message = NULL, updated_at = $11
     WHERE id = $1 AND vendor_id = $2 AND funding_method_id = $3 AND rail = $4
       AND currency = $5 AND credit_amount_cents = $6 AND card_fee_cents = $7
       AND status IN ('in_flight', 'processing', 'succeeded')
       AND (provider_payment_intent_id IS NULL OR provider_payment_intent_id = $9)
       AND (wallet_ledger_id IS NULL OR wallet_ledger_id = $10)
       AND $12::text = 'stripe_payment_intent'`,
    [
      input.autoReloadAttemptId, input.vendorId, input.fundingMethodId, input.rail,
      input.currency, input.amountCents, input.cardFee?.feeCents ?? 0,
      ledger.status === "settled" ? "succeeded" : "processing", input.referenceId,
      ledger.ledgerEntryId, input.occurredAt, input.referenceType,
    ],
  );
  if (result.rowCount !== 1) {
    throw new DropshipError("DROPSHIP_AUTO_RELOAD_CREDIT_CONFLICT",
      "Funding credit does not match its auto-reload reservation.",
      { vendorId: input.vendorId, attemptId: input.autoReloadAttemptId });
  }
}

async function recordWalletAuditEvent(
  client: PoolClient,
  input: {
    vendorId: number;
    entityType: string;
    entityId: string;
    eventType: string;
    payload: Record<string, unknown>;
    createdAt: Date;
    /** Who acted; the system when absent (a webhook, a worker, a reconciler). */
    actor?: { type: string; id: string | null };
  },
): Promise<void> {
  await client.query(
    `INSERT INTO dropship.dropship_audit_events
      (vendor_id, entity_type, entity_id, event_type,
       actor_type, actor_id, severity, payload, created_at)
     VALUES ($1, $2, $3, $4,
             $7, $8, 'info', $5::jsonb, $6)`,
    [
      input.vendorId,
      input.entityType,
      input.entityId,
      input.eventType,
      JSON.stringify(input.payload),
      input.createdAt,
      input.actor?.type ?? "system",
      input.actor?.id ?? null,
    ],
  );
}

/**
 * Ledger metadata for a funding credit. The card fee breakdown rides along
 * when present: the entry's amount is the net wallet credit, and the charge
 * the vendor's card actually saw is reconstructable from the entry alone.
 */
function fundingLedgerMetadata(input: CreateDropshipWalletFundingLedgerInput): Record<string, unknown> {
  return {
    ...(input.metadata ?? {}),
    rail: input.rail,
    requestHash: input.requestHash,
    ...(input.cardFee
      ? {
        cardFeeCents: input.cardFee.feeCents,
        cardFeeBps: input.cardFee.feeBps,
        chargedCents: input.cardFee.chargedCents,
      }
      : {}),
  };
}

function assertLedgerReplayMatches(
  ledgerEntry: DropshipWalletLedgerRecord,
  expected: {
    type: DropshipWalletLedgerRecord["type"];
    amountCents: number;
    currency: string;
    status: DropshipWalletLedgerRecord["status"];
    referenceType: string;
    referenceId: string;
    requestHash: string;
  },
): void {
  const requestHash = typeof ledgerEntry.metadata.requestHash === "string"
    ? ledgerEntry.metadata.requestHash
    : null;
  const matches = ledgerEntry.type === expected.type
    && ledgerEntry.amountCents === expected.amountCents
    && ledgerEntry.currency === expected.currency
    && ledgerEntry.status === expected.status
    && ledgerEntry.referenceType === expected.referenceType
    && ledgerEntry.referenceId === expected.referenceId
    && requestHash === expected.requestHash;
  if (!matches) {
    throw new DropshipError(
      "DROPSHIP_WALLET_IDEMPOTENCY_CONFLICT",
      "Dropship wallet ledger idempotency key or reference was reused with a different transaction.",
      {
        ledgerEntryId: ledgerEntry.ledgerEntryId,
        expectedType: expected.type,
        actualType: ledgerEntry.type,
      },
    );
  }
}

function serializeLedgerForAudit(ledgerEntry: DropshipWalletLedgerRecord): Record<string, unknown> {
  return {
    ledgerEntryId: ledgerEntry.ledgerEntryId,
    walletAccountId: ledgerEntry.walletAccountId,
    vendorId: ledgerEntry.vendorId,
    type: ledgerEntry.type,
    status: ledgerEntry.status,
    amountCents: ledgerEntry.amountCents,
    currency: ledgerEntry.currency,
    availableBalanceAfterCents: ledgerEntry.availableBalanceAfterCents,
    pendingBalanceAfterCents: ledgerEntry.pendingBalanceAfterCents,
    rewardsBalanceAfterCents: ledgerEntry.rewardsBalanceAfterCents,
    referenceType: ledgerEntry.referenceType,
    referenceId: ledgerEntry.referenceId,
    idempotencyKey: ledgerEntry.idempotencyKey,
  };
}

function serializeUsdcLedgerForAudit(usdcLedgerEntry: DropshipUsdcLedgerEntryRecord): Record<string, unknown> {
  return {
    usdcLedgerEntryId: usdcLedgerEntry.usdcLedgerEntryId,
    vendorId: usdcLedgerEntry.vendorId,
    walletLedgerId: usdcLedgerEntry.walletLedgerId,
    chainId: usdcLedgerEntry.chainId,
    transactionHash: usdcLedgerEntry.transactionHash,
    fromAddress: usdcLedgerEntry.fromAddress,
    toAddress: usdcLedgerEntry.toAddress,
    amountAtomicUnits: usdcLedgerEntry.amountAtomicUnits,
    confirmations: usdcLedgerEntry.confirmations,
    status: usdcLedgerEntry.status,
    logIndex: usdcLedgerEntry.logIndex,
    blockNumber: usdcLedgerEntry.blockNumber,
    blockHash: usdcLedgerEntry.blockHash,
    tokenAddress: usdcLedgerEntry.tokenAddress,
    depositAddressId: usdcLedgerEntry.depositAddressId,
    dustAtomicUnits: usdcLedgerEntry.dustAtomicUnits,
    voidedAt: usdcLedgerEntry.voidedAt ? usdcLedgerEntry.voidedAt.toISOString() : null,
  };
}

function mapWalletAccountRow(row: WalletAccountRow): DropshipWalletAccountRecord {
  return {
    walletAccountId: row.id,
    vendorId: row.vendor_id,
    availableBalanceCents: toSafeInteger(row.available_balance_cents, "available_balance_cents"),
    pendingBalanceCents: toSafeInteger(row.pending_balance_cents, "pending_balance_cents"),
    rewardsBalanceCents: toSafeInteger(row.rewards_balance_cents, "rewards_balance_cents"),
    currency: row.currency,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapFundingMethodRow(row: FundingMethodRow): DropshipFundingMethodRecord {
  return {
    fundingMethodId: row.id,
    vendorId: row.vendor_id,
    rail: row.rail,
    status: row.status,
    providerCustomerId: row.provider_customer_id,
    providerPaymentMethodId: row.provider_payment_method_id,
    usdcWalletAddress: row.usdc_wallet_address,
    displayLabel: row.display_label,
    isDefault: row.is_default,
    metadata: row.metadata ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapBalanceVerificationRow(row: BalanceVerificationRow): DropshipBankBalanceVerificationRecord {
  if (row.status !== "succeeded" && row.status !== "pending" && row.status !== "failed") {
    throw new DropshipError(
      "DROPSHIP_BANK_BALANCE_VERIFICATION_INVALID_STORED_VALUE",
      "Dropship bank balance verification has an unknown status.",
      { verificationId: row.id, status: row.status, classification: "fatal" },
    );
  }
  if (row.source !== "link" && row.source !== "refresh" && row.source !== "webhook") {
    throw new DropshipError(
      "DROPSHIP_BANK_BALANCE_VERIFICATION_INVALID_STORED_VALUE",
      "Dropship bank balance verification has an unknown source.",
      { verificationId: row.id, source: row.source, classification: "fatal" },
    );
  }
  return {
    verificationId: row.id,
    vendorId: row.vendor_id,
    fundingMethodId: row.funding_method_id,
    provider: row.provider,
    providerAccountId: row.provider_account_id,
    status: row.status,
    source: row.source,
    availableCents: row.available_cents === null ? null : toSafeInteger(row.available_cents, "available_cents"),
    currency: row.currency,
    balanceAsOf: row.balance_as_of,
    providerEventId: row.provider_event_id,
    createdAt: row.created_at,
  };
}

function mapAutoReloadRow(row: AutoReloadRow): DropshipAutoReloadSettingRecord {
  return {
    autoReloadSettingId: row.id,
    vendorId: row.vendor_id,
    fundingMethodId: row.funding_method_id,
    enabled: row.enabled,
    minimumBalanceCents: toSafeInteger(row.minimum_balance_cents, "minimum_balance_cents"),
    maxSingleReloadCents: row.max_single_reload_cents === null
      ? null
      : toSafeInteger(row.max_single_reload_cents, "max_single_reload_cents"),
    topUpAmountCents: row.top_up_amount_cents === null || row.top_up_amount_cents === undefined
      ? null
      : toSafeInteger(row.top_up_amount_cents, "top_up_amount_cents"),
    paymentHoldTimeoutMinutes: row.payment_hold_timeout_minutes,
    acknowledgedCardFeeBps: row.acknowledged_card_fee_bps ?? null,
    acknowledgedAt: row.acknowledged_at ?? null,
    // The vendor's choice, or null while they have not made one (migration 0704).
    spendRewardsFirst: typeof row.spend_rewards_first === "boolean" ? row.spend_rewards_first : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapLedgerRow(row: WalletLedgerRow): DropshipWalletLedgerRecord {
  return {
    ledgerEntryId: row.id,
    walletAccountId: row.wallet_account_id,
    vendorId: row.vendor_id,
    type: row.type,
    status: row.status,
    amountCents: toSafeInteger(row.amount_cents, "amount_cents"),
    currency: row.currency,
    availableBalanceAfterCents: row.available_balance_after_cents === null
      ? null
      : toSafeInteger(row.available_balance_after_cents, "available_balance_after_cents"),
    pendingBalanceAfterCents: row.pending_balance_after_cents === null
      ? null
      : toSafeInteger(row.pending_balance_after_cents, "pending_balance_after_cents"),
    rewardsBalanceAfterCents: row.rewards_balance_after_cents === null || row.rewards_balance_after_cents === undefined
      ? null
      : toSafeInteger(row.rewards_balance_after_cents, "rewards_balance_after_cents"),
    referenceType: row.reference_type,
    referenceId: row.reference_id,
    idempotencyKey: row.idempotency_key,
    fundingMethodId: row.funding_method_id,
    externalTransactionId: row.external_transaction_id,
    metadata: row.metadata ?? {},
    createdAt: row.created_at,
    settledAt: row.settled_at,
  };
}

function mapUsdcLedgerRow(row: UsdcLedgerRow): DropshipUsdcLedgerEntryRecord {
  return {
    usdcLedgerEntryId: row.id,
    vendorId: row.vendor_id,
    walletLedgerId: row.wallet_ledger_id,
    chainId: row.chain_id,
    transactionHash: row.transaction_hash,
    fromAddress: row.from_address,
    toAddress: row.to_address,
    amountAtomicUnits: String(row.amount_atomic_units),
    confirmations: row.confirmations,
    status: row.status,
    observedAt: row.observed_at,
    settledAt: row.settled_at,
    logIndex: row.log_index ?? null,
    blockNumber: row.block_number === null || row.block_number === undefined
      ? null
      : toSafeInteger(row.block_number, "block_number"),
    blockHash: row.block_hash ?? null,
    tokenAddress: row.token_address ?? null,
    depositAddressId: row.deposit_address_id ?? null,
    dustAtomicUnits: row.dust_atomic_units === null || row.dust_atomic_units === undefined
      ? "0"
      : String(row.dust_atomic_units),
    voidedAt: row.voided_at ?? null,
  };
}

function toSafeInteger(value: string | number, field: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new DropshipError(
      "DROPSHIP_WALLET_INTEGER_RANGE_ERROR",
      "Dropship wallet integer value is outside the safe runtime range.",
      { field, value: String(value) },
    );
  }
  return parsed;
}

function requiredRow<T>(row: T | undefined, message: string): T {
  if (!row) {
    throw new Error(message);
  }
  return row;
}

function usdcDepositReferenceId(transfer: { chainId: number; transactionHash: string; logIndex: number | null }): string {
  return `${transfer.chainId}:${transfer.transactionHash}:${transfer.logIndex ?? -1}`;
}

/** The same (chain, transaction, log) must always mean the same transfer to the same vendor. */
function assertUsdcObservationMatches(
  existing: DropshipUsdcLedgerEntryRecord,
  input: ObserveDropshipUsdcDepositRepositoryInput,
): void {
  if (
    existing.vendorId !== input.vendorId
    || existing.amountAtomicUnits !== input.transfer.amountAtomicUnits
    || existing.toAddress !== input.transfer.toAddress
  ) {
    throw new DropshipError(
      "DROPSHIP_USDC_TRANSACTION_CONFLICT",
      "USDC transfer log is already recorded with different details.",
      {
        usdcLedgerEntryId: existing.usdcLedgerEntryId,
        recordedVendorId: existing.vendorId,
        vendorId: input.vendorId,
        transactionHash: input.transfer.transactionHash,
        logIndex: input.transfer.logIndex,
        retryable: false,
      },
    );
  }
}

async function requireUsdcLedgerForUpdate(
  client: PoolClient,
  input: { vendorId: number; usdcLedgerEntryId: number },
): Promise<DropshipUsdcLedgerEntryRecord> {
  const usdcLedgerEntry = await loadUsdcLedgerByIdWithClient(client, {
    usdcLedgerEntryId: input.usdcLedgerEntryId,
    vendorId: input.vendorId,
    forUpdate: true,
  });
  if (!usdcLedgerEntry) {
    throw new DropshipError(
      "DROPSHIP_USDC_LEDGER_ENTRY_NOT_FOUND",
      "USDC deposit observation was not found for this vendor.",
      { vendorId: input.vendorId, usdcLedgerEntryId: input.usdcLedgerEntryId, retryable: false },
    );
  }
  return usdcLedgerEntry;
}

/** The pending wallet credit behind a pending observation, with its account row locked. */
async function loadPendingUsdcCreditForUpdate(
  client: PoolClient,
  input: { vendorId: number; usdcLedgerEntry: DropshipUsdcLedgerEntryRecord },
): Promise<{ account: DropshipWalletAccountRecord; ledgerEntry: DropshipWalletLedgerRecord }> {
  if (input.usdcLedgerEntry.walletLedgerId === null) {
    throw new DropshipError(
      "DROPSHIP_USDC_WALLET_LEDGER_MISSING",
      "USDC transaction is not linked to a wallet ledger entry.",
      { vendorId: input.vendorId, usdcLedgerEntryId: input.usdcLedgerEntry.usdcLedgerEntryId, retryable: false },
    );
  }
  const ledgerEntry = await loadWalletLedgerByIdWithClient(client, {
    vendorId: input.vendorId,
    ledgerEntryId: input.usdcLedgerEntry.walletLedgerId,
  });
  if (ledgerEntry.walletAccountId === null) {
    throw new DropshipError(
      "DROPSHIP_WALLET_LEDGER_ACCOUNT_MISSING",
      "Dropship wallet funding ledger entry is not attached to a wallet account.",
      { vendorId: input.vendorId, ledgerEntryId: ledgerEntry.ledgerEntryId, retryable: false },
    );
  }
  const account = await loadWalletAccountByIdWithClient(client, {
    vendorId: input.vendorId,
    walletAccountId: ledgerEntry.walletAccountId,
    forUpdate: true,
  });
  if (!account) {
    throw new DropshipError(
      "DROPSHIP_WALLET_ACCOUNT_NOT_FOUND",
      "Dropship wallet account was not found.",
      { vendorId: input.vendorId, walletAccountId: ledgerEntry.walletAccountId, retryable: false },
    );
  }
  return { account, ledgerEntry };
}

/** The observation as it stands, with its wallet credit and account: what a replay reports. */
async function readUsdcDepositLedgerResultWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    /** Needed only when the account may not exist yet (a dust replay). */
    currency: string | null;
    usdcLedgerEntry: DropshipUsdcLedgerEntryRecord;
    now: Date;
  },
): Promise<DropshipUsdcDepositLedgerResult> {
  const ledgerEntry = input.usdcLedgerEntry.walletLedgerId === null
    ? null
    : await loadWalletLedgerByIdWithClient(client, {
        vendorId: input.vendorId,
        ledgerEntryId: input.usdcLedgerEntry.walletLedgerId,
      });
  const account = ledgerEntry?.walletAccountId
    ? await loadWalletAccountByIdWithClient(client, { vendorId: input.vendorId, walletAccountId: ledgerEntry.walletAccountId })
    : await getOrCreateWalletAccountWithClient(client, { vendorId: input.vendorId, currency: input.currency ?? "USD", now: input.now });
  return {
    account: requiredRow(account ?? undefined, "Dropship wallet account for a USDC deposit was not found."),
    ledgerEntry,
    usdcLedgerEntry: input.usdcLedgerEntry,
    idempotentReplay: true,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "23505");
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original error.
  }
}

export const DROPSHIP_STRIPE_ACH_REFUND_WINDOW_DAYS = 180;
export const DROPSHIP_FRESH_ACH_SETTLEMENT_HOLD_DAYS = 14;
const WALLET_SETTLEMENT_DAY_MS = 24 * 60 * 60 * 1000;

export type WalletClosureSettlementMethod =
  | "stripe_refund"
  | "external_payout"
  | "split_stripe_and_external";

export interface WalletClosureStripeRefundSlice {
  paymentIntentId: string;
  fundingLedgerEntryId: number;
  /** Net cash sent back to the vendor over Stripe (`grossBalanceSettledCents - deductedProcessingFeeCents`). */
  amountCents: number;
  /** Gross wallet balance settled against this deposit (`amountCents + deductedProcessingFeeCents`). */
  grossBalanceSettledCents: number;
  /** Unrecovered Stripe deposit processing fee deducted from the vendor's refund payout. */
  deductedProcessingFeeCents: number;
  refundId: string | null;
  status: string | null;
}

export type InspectStripePaymentIntentForSettlementFn = (input: {
  paymentIntentId: string;
}) => Promise<{
  paymentIntentId: string;
  status:
    | "eligible"
    | "already_refunded"
    | "disputed"
    | "not_succeeded"
    | "missing_in_stripe_mode"
    | "inspection_failed";
  rail: "stripe_ach" | "stripe_card" | null;
  displayLabel: string | null;
  createdAt: Date | null;
  capturedCents: number;
  alreadyRefundedCents: number;
  stripeRemainingCents: number;
  stripeProcessingFeeCents?: number;
  unrecoveredDepositFeeCents?: number;
  detail: string | null;
}>;

export type GetStripeUsdBalanceForSettlementFn = () => Promise<{
  availableUsdCents: number;
  pendingUsdCents: number;
} | null>;

export interface WalletClosureDepositPreflightSlice {
  fundingLedgerEntryId: number;
  referenceType: string;
  paymentIntentId: string | null;
  rail: string | null;
  displayLabel: string | null;
  createdAt: string | null;
  settledAt: string | null;
  ageDays: number | null;
  creditedCents: number;
  ledgerCapacityCents: number;
  stripeEligibleCents: number;
  unrecoveredDepositFeeCents: number;
  plannedStripeRefundCents: number;
  plannedDeductedFeeCents: number;
  plannedNetStripeRefundCents: number;
  eligibility:
    | "eligible"
    | "expired_ach_180d"
    | "already_refunded_in_stripe"
    | "disputed_in_stripe"
    | "missing_in_stripe_mode"
    | "non_stripe_funding"
    | "inspection_failed";
  detail: string | null;
}

export interface WalletClosureSettlementPreflightPlan {
  vendorId: number;
  availableBalanceCents: number;
  pendingBalanceCents: number;
  rewardsBalanceCents: number;
  stripeEligibleCashCents: number;
  externalRequiredCashCents: number;
  totalDeductedFeeCents: number;
  netPayoutToVendorCents: number;
  stripeDeductedFeeCents: number;
  netStripeRefundCents: number;
  externalDeductedFeeCents: number;
  netExternalPayoutCents: number;
  plannedAchRefundCents: number;
  plannedCardRefundCents: number;
  stripeAvailableUsdCents: number | null;
  stripePendingUsdCents: number | null;
  achBalanceShortfallCents: number;
  achCoolingHoldDaysRemaining: number;
  achCoolingHoldEndsAt: Date | null;
  recommendedMethod: WalletClosureSettlementMethod;
  slices: WalletClosureDepositPreflightSlice[];
}

export interface SettleVendorWalletForClosureInput {
  vendorId: number;
  method: WalletClosureSettlementMethod;
  externalReference?: string | null;
  allowPartialStripeOnly?: boolean;
  waiveProcessingFee?: boolean;
  waiveAchCoolingHold?: boolean;
  reason: string;
  idempotencyKey: string;
  now: Date;
  refundStripePaymentIntent?: (input: {
    paymentIntentId: string;
    amountCents: number;
    vendorId: number;
    reason: string;
    idempotencyKey: string;
  }) => Promise<{ refundId: string; amountCents: number; status: string | null }>;
  inspectStripePaymentIntent?: InspectStripePaymentIntentForSettlementFn;
  getStripeUsdBalance?: GetStripeUsdBalanceForSettlementFn;
}

export interface SettleVendorWalletForClosureOutcome {
  refundedCashCents: number;
  netPayoutToVendorCents: number;
  deductedProcessingFeeCents: number;
  refundedViaStripeCents: number;
  netStripeRefundCents: number;
  refundedViaExternalCents: number;
  netExternalPayoutCents: number;
  remainingCashBalanceCents: number;
  forfeitedRewardsCents: number;
  cashRefundLedgerEntryId: number | null;
  externalCashRefundLedgerEntryId: number | null;
  stripeRefunds: WalletClosureStripeRefundSlice[];
  partialStripeFailureMessage: string | null;
}

async function lockVendorWalletAccountWithClient(
  client: PoolClient,
  vendorId: number,
): Promise<DropshipWalletAccountRecord | null> {
  const result = await client.query<WalletAccountRow>(
    `SELECT id, vendor_id, available_balance_cents, pending_balance_cents, rewards_balance_cents,
            currency, status, created_at, updated_at
     FROM dropship.dropship_wallet_accounts
     WHERE vendor_id = $1
     LIMIT 1
     FOR UPDATE`,
    [vendorId],
  );
  return result.rows[0] ? mapWalletAccountRow(result.rows[0]) : null;
}

/**
 * Forfeits any remaining non-cash promotional/loyalty rewards points on a vendor
 * wallet during wallet settlement or permanent account closure. Records each lot
 * expiry via `rewards_expired` + `takeRewardsFromLotsWithClient` so reconciliation
 * checks W3 and N3 remain at 0 exceptions.
 */
export async function forfeitRemainingWalletRewardsWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    reason: string;
    now: Date;
  },
): Promise<{ forfeitedRewardsCents: number }> {
  const account = await lockVendorWalletAccountWithClient(client, input.vendorId);
  if (!account || account.rewardsBalanceCents <= 0) {
    return { forfeitedRewardsCents: 0 };
  }

  const lots = await reconcileRewardsLotsWithClient(client, {
    account,
    cause: "rewards_expired",
    now: input.now,
  });
  const remainingLots = orderRewardsLotsForUse(lots.filter((lot) => lot.remainingCents > 0));
  let rewardsBalanceCents = account.rewardsBalanceCents;
  let forfeitedRewardsCents = 0;

  for (const lot of remainingLots) {
    const sequence = (await countRewardsLotExpiriesWithClient(client, lot.lotId)) + 1;
    const referenceId = `${lot.lotId}:${sequence}`;
    const nextRewards = rewardsBalanceCents - lot.remainingCents;
    const ledgerEntry = await insertLedgerEntryWithClient(client, {
      walletAccountId: account.walletAccountId,
      vendorId: account.vendorId,
      type: "rewards_expired",
      status: "settled",
      amountCents: -lot.remainingCents,
      currency: account.currency,
      availableBalanceAfterCents: account.availableBalanceCents,
      pendingBalanceAfterCents: account.pendingBalanceCents,
      rewardsBalanceAfterCents: nextRewards,
      referenceType: REWARDS_EXPIRY_REFERENCE_TYPE,
      referenceId,
      idempotencyKey: `rewards-expired:${referenceId}`,
      fundingMethodId: null,
      externalTransactionId: null,
      metadata: {
        rewardsLotId: lot.lotId,
        lotSource: lot.source,
        originLedgerEntryId: lot.originLedgerEntryId,
        earnedCents: lot.earnedCents,
        earnedAt: lot.earnedAt.toISOString(),
        expiryDays: lot.expiryDays,
        expiresAt: lot.expiresAt?.toISOString() ?? null,
        expiredCents: lot.remainingCents,
        sequence,
        closureForfeiture: true,
        reason: input.reason,
      },
      createdAt: input.now,
      settledAt: input.now,
    });
    await takeRewardsFromLotsWithClient(client, {
      walletAccountId: account.walletAccountId,
      lots: [lot],
      amountCents: lot.remainingCents,
      ledgerEntryId: ledgerEntry.ledgerEntryId,
      now: input.now,
    });
    await recordWalletAuditEvent(client, {
      vendorId: account.vendorId,
      entityType: "dropship_wallet_ledger",
      entityId: String(ledgerEntry.ledgerEntryId),
      eventType: "wallet_rewards_expired",
      payload: {
        ...serializeLedgerForAudit(ledgerEntry),
        rewardsLotId: lot.lotId,
        closureForfeiture: true,
        reason: input.reason,
        before: { rewardsBalanceCents },
        after: { rewardsBalanceCents: nextRewards },
      },
      createdAt: input.now,
    });
    forfeitedRewardsCents += lot.remainingCents;
    rewardsBalanceCents = nextRewards;
  }

  if (forfeitedRewardsCents > 0) {
    await updateWalletBalancesWithClient(client, {
      walletAccountId: account.walletAccountId,
      vendorId: account.vendorId,
      availableBalanceCents: account.availableBalanceCents,
      pendingBalanceCents: account.pendingBalanceCents,
      rewardsBalanceCents,
      updatedAt: input.now,
    });
  }

  return { forfeitedRewardsCents };
}

interface WalletFundingSettlementRow {
  funding_ledger_id: number;
  reference_type?: string | null;
  payment_intent_id: string | null;
  rail?: string | null;
  created_at?: Date | string | null;
  settled_at?: Date | string | null;
  credited_cents: string | number;
  reversed_cents: string | number;
  previously_refunded_cents: string | number;
}

function parseOptionalDate(raw: Date | string | null | undefined): Date | null {
  if (!raw) return null;
  const parsed = raw instanceof Date ? raw : new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function prorateUnrecoveredDepositFeeCents(input: {
  unrecoveredDepositFeeCents: number;
  grossRefundSliceCents: number;
  creditedCents: number;
  waiveProcessingFee?: boolean;
}): number {
  if (
    input.waiveProcessingFee
    || input.unrecoveredDepositFeeCents <= 0
    || input.grossRefundSliceCents <= 0
    || input.creditedCents <= 0
  ) {
    return 0;
  }
  const scaled = input.unrecoveredDepositFeeCents * input.grossRefundSliceCents;
  if (!Number.isSafeInteger(scaled)) {
    throw new DropshipError(
      "DROPSHIP_WALLET_INTEGER_RANGE_ERROR",
      "Refund fee proration overflowed safe integer range.",
      { retryable: false },
    );
  }
  const prorated = roundHalfUp(scaled, input.creditedCents);
  return Math.min(input.grossRefundSliceCents, Math.max(0, prorated));
}

/**
 * Preflights all settled wallet funding deposits LIFO against live Stripe state,
 * the 180-day NACHA/Stripe ACH refund cutoff, unrecovered Stripe deposit
 * processing fees, Card Shellz's current Stripe USD available balance, and the
 * 14-day newly-settled ACH cooling window.
 */
export async function planVendorWalletClosureSettlementWithClient(
  client: PoolClient,
  input: {
    vendorId: number;
    now: Date;
    lockAccount?: boolean;
    waiveProcessingFee?: boolean;
    inspectStripePaymentIntent?: InspectStripePaymentIntentForSettlementFn;
    getStripeUsdBalance?: GetStripeUsdBalanceForSettlementFn;
  },
): Promise<{
  account: DropshipWalletAccountRecord | null;
  plan: WalletClosureSettlementPreflightPlan;
}> {
  const account = input.lockAccount
    ? await lockVendorWalletAccountWithClient(client, input.vendorId)
    : await loadVendorWalletAccountSnapshotWithClient(client, input.vendorId);

  if (!account) {
    return {
      account: null,
      plan: {
        vendorId: input.vendorId,
        availableBalanceCents: 0,
        pendingBalanceCents: 0,
        rewardsBalanceCents: 0,
        stripeEligibleCashCents: 0,
        externalRequiredCashCents: 0,
        totalDeductedFeeCents: 0,
        netPayoutToVendorCents: 0,
        stripeDeductedFeeCents: 0,
        netStripeRefundCents: 0,
        externalDeductedFeeCents: 0,
        netExternalPayoutCents: 0,
        plannedAchRefundCents: 0,
        plannedCardRefundCents: 0,
        stripeAvailableUsdCents: null,
        stripePendingUsdCents: null,
        achBalanceShortfallCents: 0,
        achCoolingHoldDaysRemaining: 0,
        achCoolingHoldEndsAt: null,
        recommendedMethod: "stripe_refund",
        slices: [],
      },
    };
  }

  const cashToSettleCents = Math.max(0, account.availableBalanceCents);
  const fundingRows = await client.query<WalletFundingSettlementRow>(
    `SELECT
       l.id AS funding_ledger_id,
       l.reference_type,
       l.reference_id AS payment_intent_id,
       l.metadata->>'rail' AS rail,
       l.created_at,
       l.settled_at,
       l.amount_cents AS credited_cents,
       COALESCE(rev.reversed_cents, 0) AS reversed_cents,
       COALESCE(prev_ref.refunded_cents, 0) AS previously_refunded_cents
     FROM dropship.dropship_wallet_ledger l
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(ABS(r.amount_cents)), 0) AS reversed_cents
       FROM dropship.dropship_wallet_ledger r
       WHERE r.vendor_id = l.vendor_id
         AND r.type = 'funding_reversal'
         AND r.status = 'settled'
         AND (r.reference_id = l.id::text OR r.metadata->>'providerPaymentIntentId' = l.reference_id)
     ) rev ON true
     LEFT JOIN LATERAL (
       SELECT COALESCE(
                SUM(COALESCE((elem->>'grossBalanceSettledCents')::bigint, (elem->>'amountCents')::bigint)),
                0
              ) AS refunded_cents
       FROM dropship.dropship_wallet_ledger cr,
            jsonb_array_elements(COALESCE(cr.metadata->'stripeRefunds', '[]'::jsonb)) elem
       WHERE cr.vendor_id = l.vendor_id
         AND cr.type = 'refund_credit'
         AND cr.reference_type = $2
         AND elem->>'paymentIntentId' = l.reference_id
     ) prev_ref ON true
     WHERE l.vendor_id = $1
       AND l.type = 'funding'
       AND l.status = 'settled'
       AND (l.reference_type = 'stripe_payment_intent' OR l.reference_type IS DISTINCT FROM 'stripe_payment_intent')
     ORDER BY l.settled_at DESC NULLS LAST, l.id DESC`,
    [input.vendorId, WALLET_CLOSURE_REFUND_REFERENCE_TYPE],
  );

  let remainingToAllocate = cashToSettleCents;
  let remainingExternalToMatch = 0;
  let stripeEligibleCashCents = 0;
  let stripeDeductedFeeCents = 0;
  let netStripeRefundCents = 0;
  let externalDeductedFeeCents = 0;
  let plannedAchRefundCents = 0;
  let plannedCardRefundCents = 0;
  let achCoolingHoldDaysRemaining = 0;
  let achCoolingHoldEndsAt: Date | null = null;
  const slices: WalletClosureDepositPreflightSlice[] = [];

  for (const row of fundingRows.rows) {
    const credited = toSafeInteger(row.credited_cents, "credited_cents");
    const reversed = toSafeInteger(row.reversed_cents, "reversed_cents");
    const previouslyRefunded = toSafeInteger(row.previously_refunded_cents, "previously_refunded_cents");
    const ledgerCapacityCents = Math.max(0, credited - reversed - previouslyRefunded);
    if (ledgerCapacityCents <= 0) continue;

    const referenceType = row.reference_type ?? "stripe_payment_intent";
    const paymentIntentId = row.payment_intent_id?.trim() || null;
    const ledgerCreatedAt = parseOptionalDate(row.created_at);
    const ledgerSettledAt = parseOptionalDate(row.settled_at);
    let rail = row.rail ?? null;
    let displayLabel: string | null = null;
    let effectiveCreatedAt = ledgerCreatedAt;
    let eligibility: WalletClosureDepositPreflightSlice["eligibility"] = "eligible";
    let stripeEligibleCents = 0;
    let unrecoveredDepositFeeCents = 0;
    let detail: string | null = null;

    if (referenceType !== "stripe_payment_intent" || !paymentIntentId) {
      eligibility = "non_stripe_funding";
      detail = `Non-Stripe funding (${referenceType}) requires External Payout.`;
    } else if (input.inspectStripePaymentIntent) {
      const inspected = await input.inspectStripePaymentIntent({ paymentIntentId });
      rail = inspected.rail ?? rail;
      displayLabel = inspected.displayLabel;
      effectiveCreatedAt = inspected.createdAt ?? ledgerCreatedAt;
      unrecoveredDepositFeeCents = Math.max(
        0,
        inspected.unrecoveredDepositFeeCents ?? inspected.stripeProcessingFeeCents ?? 0,
      );
      if (inspected.status === "already_refunded") {
        eligibility = "already_refunded_in_stripe";
        detail = inspected.detail ?? "Already refunded in Stripe Dashboard.";
      } else if (inspected.status === "disputed") {
        eligibility = "disputed_in_stripe";
        detail = inspected.detail ?? "Charge is disputed in Stripe.";
      } else if (inspected.status === "missing_in_stripe_mode") {
        eligibility = "missing_in_stripe_mode";
        detail = inspected.detail ?? "PaymentIntent not found in active Stripe mode.";
      } else if (inspected.status !== "eligible") {
        eligibility = "inspection_failed";
        detail = inspected.detail ?? "Could not verify refundable charge on Stripe.";
      } else {
        stripeEligibleCents = Math.min(ledgerCapacityCents, inspected.stripeRemainingCents);
        if (stripeEligibleCents < ledgerCapacityCents) {
          detail = `Stripe reports $${(inspected.stripeRemainingCents / 100).toFixed(2)} remaining unrefunded on this charge.`;
        }
      }
    } else {
      stripeEligibleCents = ledgerCapacityCents;
    }

    const ageDays = effectiveCreatedAt
      ? Math.max(0, Math.floor((input.now.getTime() - effectiveCreatedAt.getTime()) / WALLET_SETTLEMENT_DAY_MS))
      : null;

    if (
      eligibility === "eligible"
      && rail === "stripe_ach"
      && ageDays !== null
      && ageDays >= DROPSHIP_STRIPE_ACH_REFUND_WINDOW_DAYS
    ) {
      eligibility = "expired_ach_180d";
      stripeEligibleCents = 0;
      detail = `ACH deposit is ${ageDays} days old (past Stripe/NACHA ${DROPSHIP_STRIPE_ACH_REFUND_WINDOW_DAYS}-day refund window); send via External Payout.`;
    }

    if (rail === "stripe_ach" && ledgerSettledAt) {
      const holdEndsMs = ledgerSettledAt.getTime() + DROPSHIP_FRESH_ACH_SETTLEMENT_HOLD_DAYS * WALLET_SETTLEMENT_DAY_MS;
      const remMs = holdEndsMs - input.now.getTime();
      if (remMs > 0) {
        const remDays = Math.ceil(remMs / WALLET_SETTLEMENT_DAY_MS);
        if (remDays > achCoolingHoldDaysRemaining) {
          achCoolingHoldDaysRemaining = remDays;
          achCoolingHoldEndsAt = new Date(holdEndsMs);
        }
      }
    }

    const plannedStripeRefundCents =
      eligibility === "eligible" && remainingToAllocate > 0
        ? Math.min(remainingToAllocate, stripeEligibleCents)
        : 0;
    remainingToAllocate -= plannedStripeRefundCents;
    stripeEligibleCashCents += plannedStripeRefundCents;

    const plannedDeductedFeeCents = prorateUnrecoveredDepositFeeCents({
      unrecoveredDepositFeeCents,
      grossRefundSliceCents: plannedStripeRefundCents,
      creditedCents: credited,
      waiveProcessingFee: input.waiveProcessingFee,
    });
    const plannedNetStripeRefundCents = plannedStripeRefundCents - plannedDeductedFeeCents;
    stripeDeductedFeeCents += plannedDeductedFeeCents;
    netStripeRefundCents += plannedNetStripeRefundCents;

    if (plannedNetStripeRefundCents > 0) {
      if (rail === "stripe_ach") {
        plannedAchRefundCents += plannedNetStripeRefundCents;
      } else {
        plannedCardRefundCents += plannedNetStripeRefundCents;
      }
    }

    slices.push({
      fundingLedgerEntryId: row.funding_ledger_id,
      referenceType,
      paymentIntentId,
      rail,
      displayLabel,
      createdAt: effectiveCreatedAt ? effectiveCreatedAt.toISOString() : null,
      settledAt: ledgerSettledAt ? ledgerSettledAt.toISOString() : null,
      ageDays,
      creditedCents: credited,
      ledgerCapacityCents,
      stripeEligibleCents,
      unrecoveredDepositFeeCents,
      plannedStripeRefundCents,
      plannedDeductedFeeCents,
      plannedNetStripeRefundCents,
      eligibility,
      detail,
    });
  }

  const externalRequiredCashCents = Math.max(0, cashToSettleCents - stripeEligibleCashCents);
  remainingExternalToMatch = externalRequiredCashCents;
  for (const slice of slices) {
    if (remainingExternalToMatch <= 0) break;
    const unusedOnSlice = Math.max(0, slice.ledgerCapacityCents - slice.plannedStripeRefundCents);
    if (unusedOnSlice <= 0) continue;
    const externalMatched = Math.min(remainingExternalToMatch, unusedOnSlice);
    remainingExternalToMatch -= externalMatched;
    if (slice.referenceType === "stripe_payment_intent" && slice.eligibility !== "already_refunded_in_stripe") {
      externalDeductedFeeCents += prorateUnrecoveredDepositFeeCents({
        unrecoveredDepositFeeCents: slice.unrecoveredDepositFeeCents,
        grossRefundSliceCents: externalMatched,
        creditedCents: slice.creditedCents,
        waiveProcessingFee: input.waiveProcessingFee,
      });
    }
  }

  const netExternalPayoutCents = Math.max(0, externalRequiredCashCents - externalDeductedFeeCents);
  const totalDeductedFeeCents = stripeDeductedFeeCents + externalDeductedFeeCents;
  const netPayoutToVendorCents = netStripeRefundCents + netExternalPayoutCents;

  const stripeBalance =
    plannedAchRefundCents > 0 && input.getStripeUsdBalance
      ? await input.getStripeUsdBalance()
      : null;
  const achBalanceShortfallCents =
    stripeBalance !== null && plannedAchRefundCents > 0
      ? Math.max(0, plannedAchRefundCents - Math.max(0, stripeBalance.availableUsdCents))
      : 0;

  const recommendedMethod: WalletClosureSettlementMethod =
    cashToSettleCents === 0 || externalRequiredCashCents === 0
      ? "stripe_refund"
      : stripeEligibleCashCents > 0
        ? "split_stripe_and_external"
        : "external_payout";

  return {
    account,
    plan: {
      vendorId: input.vendorId,
      availableBalanceCents: account.availableBalanceCents,
      pendingBalanceCents: account.pendingBalanceCents,
      rewardsBalanceCents: account.rewardsBalanceCents,
      stripeEligibleCashCents,
      externalRequiredCashCents,
      totalDeductedFeeCents,
      netPayoutToVendorCents,
      stripeDeductedFeeCents,
      netStripeRefundCents,
      externalDeductedFeeCents,
      netExternalPayoutCents,
      plannedAchRefundCents,
      plannedCardRefundCents,
      stripeAvailableUsdCents: stripeBalance?.availableUsdCents ?? null,
      stripePendingUsdCents: stripeBalance?.pendingUsdCents ?? null,
      achBalanceShortfallCents,
      achCoolingHoldDaysRemaining,
      achCoolingHoldEndsAt,
      recommendedMethod,
      slices,
    },
  };
}

async function loadVendorWalletAccountSnapshotWithClient(
  client: PoolClient,
  vendorId: number,
): Promise<DropshipWalletAccountRecord | null> {
  const result = await client.query<WalletAccountRow>(
    `SELECT id, vendor_id, available_balance_cents, pending_balance_cents, rewards_balance_cents,
            currency, status, created_at, updated_at
     FROM dropship.dropship_wallet_accounts
     WHERE vendor_id = $1
     LIMIT 1`,
    [vendorId],
  );
  return result.rows[0] ? mapWalletAccountRow(result.rows[0]) : null;
}

/**
 * Settles a vendor's prepaid `.ops` wallet for offboarding/closure:
 * - Preflights every deposit slice (live Stripe remaining capacity, 180-day ACH
 *   refund window, and 14-day newly-settled ACH cooling hold).
 * - Supports full LIFO Stripe refunds (`stripe_refund`), partial Stripe-only
 *   refunds (`allowPartialStripeOnly`), simultaneous split settlement
 *   (`split_stripe_and_external`), and 100% external payout (`external_payout`).
 * - Prevents Postgres/Stripe split-brain on multi-slice refunds: if an earlier
 *   Stripe slice succeeds and a subsequent slice throws, the succeeded slice(s)
 *   are committed to `dropship_wallet_ledger` so W1 never diverges from Stripe.
 * - Forfeits remaining non-cash `rewards_balance_cents` lots once cash reaches $0.
 */
export async function settleVendorWalletForClosureWithClient(
  client: PoolClient,
  input: SettleVendorWalletForClosureInput,
): Promise<SettleVendorWalletForClosureOutcome> {
  const { account, plan } = await planVendorWalletClosureSettlementWithClient(client, {
    vendorId: input.vendorId,
    now: input.now,
    lockAccount: true,
    waiveProcessingFee: input.waiveProcessingFee,
    inspectStripePaymentIntent: input.inspectStripePaymentIntent,
    getStripeUsdBalance: input.getStripeUsdBalance,
  });

  if (!account) {
    return {
      refundedCashCents: 0,
      netPayoutToVendorCents: 0,
      deductedProcessingFeeCents: 0,
      refundedViaStripeCents: 0,
      netStripeRefundCents: 0,
      refundedViaExternalCents: 0,
      netExternalPayoutCents: 0,
      remainingCashBalanceCents: 0,
      forfeitedRewardsCents: 0,
      cashRefundLedgerEntryId: null,
      externalCashRefundLedgerEntryId: null,
      stripeRefunds: [],
      partialStripeFailureMessage: null,
    };
  }

  if (account.pendingBalanceCents !== 0) {
    throw new DropshipError(
      "DROPSHIP_WALLET_SETTLEMENT_PENDING_FUNDS_BLOCKED",
      `Cannot settle wallet while $${(account.pendingBalanceCents / 100).toFixed(2)} in pending deposits is still clearing.`,
      {
        vendorId: input.vendorId,
        pendingBalanceCents: account.pendingBalanceCents,
        retryable: false,
      },
    );
  }

  if (account.availableBalanceCents < 0) {
    throw new DropshipError(
      "DROPSHIP_WALLET_NEGATIVE_BALANCE_BLOCKED",
      `Wallet has a negative cash balance ($${(account.availableBalanceCents / 100).toFixed(2)}) that must be collected or resolved before settlement.`,
      {
        vendorId: input.vendorId,
        availableBalanceCents: account.availableBalanceCents,
        retryable: false,
      },
    );
  }

  const cashToRefundCents = account.availableBalanceCents;
  const stripeRefunds: WalletClosureStripeRefundSlice[] = [];
  let cashRefundLedgerEntryId: number | null = null;
  let externalCashRefundLedgerEntryId: number | null = null;
  let refundedViaStripeCents = 0;
  let netStripeRefundCents = 0;
  let stripeFeeDeductedCents = 0;
  let refundedViaExternalCents = 0;
  let netExternalPayoutCents = 0;
  let externalFeeDeductedCents = 0;
  let partialStripeFailureMessage: string | null = null;
  let currentAvailableBalanceCents = account.availableBalanceCents;

  if (cashToRefundCents > 0) {
    if (plan.achCoolingHoldDaysRemaining > 0 && !input.waiveAchCoolingHold) {
      throw new DropshipError(
        "DROPSHIP_VENDOR_FRESH_ACH_HOLD_ACTIVE",
        `${DROPSHIP_FRESH_ACH_SETTLEMENT_HOLD_DAYS}-day newly-settled ACH deposit return hold is still active (${plan.achCoolingHoldDaysRemaining} day(s) remaining until ${plan.achCoolingHoldEndsAt?.toISOString().slice(0, 10) ?? "expiry"}) to prevent double-crediting an in-flight bank ACH return. Wait for the hold to clear or explicitly check 'Waive ${DROPSHIP_FRESH_ACH_SETTLEMENT_HOLD_DAYS}-day fresh ACH deposit hold'.`,
        {
          vendorId: input.vendorId,
          achCoolingHoldDaysRemaining: plan.achCoolingHoldDaysRemaining,
          achCoolingHoldEndsAt: plan.achCoolingHoldEndsAt?.toISOString() ?? null,
          retryable: false,
        },
      );
    }

    const trimmedExternalRef = input.externalReference?.trim() || null;

    if (input.method === "external_payout") {
      if (!trimmedExternalRef) {
        throw new DropshipError(
          "DROPSHIP_WALLET_EXTERNAL_PAYOUT_REFERENCE_REQUIRED",
          "External payout settlement requires a wire, ACH, check, or USDC transaction reference.",
          { vendorId: input.vendorId, retryable: false },
        );
      }
      externalFeeDeductedCents = plan.totalDeductedFeeCents;
      netExternalPayoutCents = Math.max(0, cashToRefundCents - externalFeeDeductedCents);
      const nextAvailable = 0;
      const payoutEntry = await insertLedgerEntryWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: account.vendorId,
        type: "refund_credit",
        status: "settled",
        amountCents: -cashToRefundCents,
        currency: account.currency,
        availableBalanceAfterCents: nextAvailable,
        pendingBalanceAfterCents: account.pendingBalanceCents,
        rewardsBalanceAfterCents: account.rewardsBalanceCents,
        referenceType: WALLET_CLOSURE_REFUND_REFERENCE_TYPE,
        referenceId: `${account.vendorId}:${input.idempotencyKey}`,
        idempotencyKey: `wallet-closure-refund:${input.idempotencyKey}`,
        fundingMethodId: null,
        externalTransactionId: trimmedExternalRef,
        metadata: {
          method: "external_payout",
          externalReference: trimmedExternalRef,
          grossBalanceSettledCents: cashToRefundCents,
          deductedProcessingFeeCents: externalFeeDeductedCents,
          netPayoutToVendorCents: netExternalPayoutCents,
          waivedProcessingFee: Boolean(input.waiveProcessingFee),
          stripeRefunds: [],
          reason: input.reason,
        },
        createdAt: input.now,
        settledAt: input.now,
      });
      cashRefundLedgerEntryId = payoutEntry.ledgerEntryId;
      externalCashRefundLedgerEntryId = payoutEntry.ledgerEntryId;
      refundedViaExternalCents = cashToRefundCents;
      currentAvailableBalanceCents = nextAvailable;

      await updateWalletBalancesWithClient(client, {
        walletAccountId: account.walletAccountId,
        vendorId: account.vendorId,
        availableBalanceCents: nextAvailable,
        pendingBalanceCents: account.pendingBalanceCents,
        rewardsBalanceCents: account.rewardsBalanceCents,
        updatedAt: input.now,
      });

      await recordWalletAuditEvent(client, {
        vendorId: account.vendorId,
        entityType: "dropship_wallet_ledger",
        entityId: String(payoutEntry.ledgerEntryId),
        eventType: "wallet_closure_cash_refunded",
        payload: {
          ...serializeLedgerForAudit(payoutEntry),
          method: "external_payout",
          externalReference: trimmedExternalRef,
          grossBalanceSettledCents: cashToRefundCents,
          deductedProcessingFeeCents: externalFeeDeductedCents,
          netPayoutToVendorCents: netExternalPayoutCents,
          stripeRefunds: [],
          reason: input.reason,
          before: { availableBalanceCents: account.availableBalanceCents },
          after: { availableBalanceCents: nextAvailable },
        },
        createdAt: input.now,
      });
    } else {
      if (!input.refundStripePaymentIntent) {
        throw new DropshipError(
          "DROPSHIP_STRIPE_REFUND_PROVIDER_UNAVAILABLE",
          "Stripe refund provider is not configured in this environment.",
          { vendorId: input.vendorId, retryable: false },
        );
      }

      if (input.method === "split_stripe_and_external") {
        if (!trimmedExternalRef && plan.externalRequiredCashCents > 0) {
          throw new DropshipError(
            "DROPSHIP_WALLET_EXTERNAL_PAYOUT_REFERENCE_REQUIRED",
            `Split settlement requires an external payout reference for the $${(plan.externalRequiredCashCents / 100).toFixed(2)} non-Stripe / >180-day portion.`,
            {
              vendorId: input.vendorId,
              stripeEligibleCashCents: plan.stripeEligibleCashCents,
              externalRequiredCashCents: plan.externalRequiredCashCents,
              retryable: false,
            },
          );
        }
        if (plan.stripeEligibleCashCents <= 0) {
          throw new DropshipError(
            "DROPSHIP_WALLET_STRIPE_REFUND_CAPACITY_INSUFFICIENT",
            `None of the $${(cashToRefundCents / 100).toFixed(2)} cash balance is currently refundable via Stripe (${summarizeIneligibleSlices(plan.slices)}). Select 'Record external payout' instead.`,
            {
              vendorId: input.vendorId,
              cashToRefundCents,
              refundableViaStripeCents: 0,
              unmatchedCents: cashToRefundCents,
              retryable: false,
            },
          );
        }
      } else if (plan.externalRequiredCashCents > 0) {
        if (!input.allowPartialStripeOnly || plan.stripeEligibleCashCents <= 0) {
          const reasonDetail = summarizeIneligibleSlices(plan.slices);
          const actionHint =
            plan.stripeEligibleCashCents > 0
              ? `Choose 'Split (Stripe + External Payout)' or check 'Refund eligible $${(plan.stripeEligibleCashCents / 100).toFixed(2)} Stripe portion first'.`
              : "Use 'Record external payout' to settle this wallet.";
          throw new DropshipError(
            "DROPSHIP_WALLET_STRIPE_REFUND_CAPACITY_INSUFFICIENT",
            `Only $${(plan.stripeEligibleCashCents / 100).toFixed(2)} of the $${(cashToRefundCents / 100).toFixed(2)} cash balance is eligible for automatic Stripe refund (${reasonDetail}). ${actionHint}`,
            {
              vendorId: input.vendorId,
              cashToRefundCents,
              refundableViaStripeCents: plan.stripeEligibleCashCents,
              unmatchedCents: plan.externalRequiredCashCents,
              retryable: false,
            },
          );
        }
      }

      const plannedSlices = plan.slices.filter(
        (s): s is WalletClosureDepositPreflightSlice & { paymentIntentId: string } =>
          s.plannedStripeRefundCents > 0 && Boolean(s.paymentIntentId),
      );

      for (const slice of plannedSlices) {
        try {
          if (slice.plannedNetStripeRefundCents > 0) {
            const refunded = await input.refundStripePaymentIntent({
              paymentIntentId: slice.paymentIntentId,
              amountCents: slice.plannedNetStripeRefundCents,
              vendorId: input.vendorId,
              reason: input.reason,
              idempotencyKey: `wallet-closure:${input.idempotencyKey}:pi:${slice.paymentIntentId}`,
            });
            stripeRefunds.push({
              paymentIntentId: slice.paymentIntentId,
              fundingLedgerEntryId: slice.fundingLedgerEntryId,
              amountCents: slice.plannedNetStripeRefundCents,
              grossBalanceSettledCents: slice.plannedStripeRefundCents,
              deductedProcessingFeeCents: slice.plannedDeductedFeeCents,
              refundId: refunded.refundId,
              status: refunded.status,
            });
          } else {
            stripeRefunds.push({
              paymentIntentId: slice.paymentIntentId,
              fundingLedgerEntryId: slice.fundingLedgerEntryId,
              amountCents: 0,
              grossBalanceSettledCents: slice.plannedStripeRefundCents,
              deductedProcessingFeeCents: slice.plannedDeductedFeeCents,
              refundId: null,
              status: "fee_retained_only",
            });
          }
          refundedViaStripeCents += slice.plannedStripeRefundCents;
          netStripeRefundCents += slice.plannedNetStripeRefundCents;
          stripeFeeDeductedCents += slice.plannedDeductedFeeCents;
        } catch (error) {
          if (stripeRefunds.length === 0) {
            throw error;
          }
          partialStripeFailureMessage =
            error instanceof Error
              ? error.message
              : "Subsequent Stripe refund slice failed after earlier slice(s) succeeded.";
          break;
        }
      }

      if (refundedViaStripeCents > 0) {
        const balanceBeforeStripe = currentAvailableBalanceCents;
        const balanceAfterStripe = balanceBeforeStripe - refundedViaStripeCents;
        const stripeIdempSuffix =
          input.method === "split_stripe_and_external" ? `${input.idempotencyKey}:stripe` : input.idempotencyKey;
        const stripeEntry = await insertLedgerEntryWithClient(client, {
          walletAccountId: account.walletAccountId,
          vendorId: account.vendorId,
          type: "refund_credit",
          status: "settled",
          amountCents: -refundedViaStripeCents,
          currency: account.currency,
          availableBalanceAfterCents: balanceAfterStripe,
          pendingBalanceAfterCents: account.pendingBalanceCents,
          rewardsBalanceAfterCents: account.rewardsBalanceCents,
          referenceType: WALLET_CLOSURE_REFUND_REFERENCE_TYPE,
          referenceId: `${account.vendorId}:${stripeIdempSuffix}`,
          idempotencyKey: `wallet-closure-refund:${stripeIdempSuffix}`,
          fundingMethodId: null,
          externalTransactionId: stripeRefunds.find((s) => s.refundId)?.refundId ?? null,
          metadata: {
            method: "stripe_refund",
            splitSettlement: input.method === "split_stripe_and_external" || Boolean(input.allowPartialStripeOnly),
            partialStripeFailureMessage,
            externalReference: null,
            grossBalanceSettledCents: refundedViaStripeCents,
            deductedProcessingFeeCents: stripeFeeDeductedCents,
            netPayoutToVendorCents: netStripeRefundCents,
            waivedProcessingFee: Boolean(input.waiveProcessingFee),
            stripeRefunds,
            reason: input.reason,
          },
          createdAt: input.now,
          settledAt: input.now,
        });
        cashRefundLedgerEntryId = stripeEntry.ledgerEntryId;
        currentAvailableBalanceCents = balanceAfterStripe;

        await updateWalletBalancesWithClient(client, {
          walletAccountId: account.walletAccountId,
          vendorId: account.vendorId,
          availableBalanceCents: balanceAfterStripe,
          pendingBalanceCents: account.pendingBalanceCents,
          rewardsBalanceCents: account.rewardsBalanceCents,
          updatedAt: input.now,
        });

        await recordWalletAuditEvent(client, {
          vendorId: account.vendorId,
          entityType: "dropship_wallet_ledger",
          entityId: String(stripeEntry.ledgerEntryId),
          eventType: "wallet_closure_cash_refunded",
          payload: {
            ...serializeLedgerForAudit(stripeEntry),
            method: "stripe_refund",
            grossBalanceSettledCents: refundedViaStripeCents,
            deductedProcessingFeeCents: stripeFeeDeductedCents,
            netPayoutToVendorCents: netStripeRefundCents,
            stripeRefunds,
            partialStripeFailureMessage,
            reason: input.reason,
            before: { availableBalanceCents: balanceBeforeStripe },
            after: { availableBalanceCents: balanceAfterStripe },
          },
          createdAt: input.now,
        });
      }

      if (
        input.method === "split_stripe_and_external"
        && partialStripeFailureMessage === null
        && currentAvailableBalanceCents > 0
        && trimmedExternalRef
      ) {
        const balanceBeforeExternal = currentAvailableBalanceCents;
        externalFeeDeductedCents = plan.externalDeductedFeeCents;
        netExternalPayoutCents = Math.max(0, balanceBeforeExternal - externalFeeDeductedCents);
        const extSuffix = `${input.idempotencyKey}:external`;
        const externalEntry = await insertLedgerEntryWithClient(client, {
          walletAccountId: account.walletAccountId,
          vendorId: account.vendorId,
          type: "refund_credit",
          status: "settled",
          amountCents: -balanceBeforeExternal,
          currency: account.currency,
          availableBalanceAfterCents: 0,
          pendingBalanceAfterCents: account.pendingBalanceCents,
          rewardsBalanceAfterCents: account.rewardsBalanceCents,
          referenceType: WALLET_CLOSURE_REFUND_REFERENCE_TYPE,
          referenceId: `${account.vendorId}:${extSuffix}`,
          idempotencyKey: `wallet-closure-refund:${extSuffix}`,
          fundingMethodId: null,
          externalTransactionId: trimmedExternalRef,
          metadata: {
            method: "external_payout",
            splitSettlement: true,
            externalReference: trimmedExternalRef,
            grossBalanceSettledCents: balanceBeforeExternal,
            deductedProcessingFeeCents: externalFeeDeductedCents,
            netPayoutToVendorCents: netExternalPayoutCents,
            waivedProcessingFee: Boolean(input.waiveProcessingFee),
            stripeRefunds: [],
            reason: input.reason,
          },
          createdAt: input.now,
          settledAt: input.now,
        });
        externalCashRefundLedgerEntryId = externalEntry.ledgerEntryId;
        refundedViaExternalCents = balanceBeforeExternal;
        currentAvailableBalanceCents = 0;

        await updateWalletBalancesWithClient(client, {
          walletAccountId: account.walletAccountId,
          vendorId: account.vendorId,
          availableBalanceCents: 0,
          pendingBalanceCents: account.pendingBalanceCents,
          rewardsBalanceCents: account.rewardsBalanceCents,
          updatedAt: input.now,
        });

        await recordWalletAuditEvent(client, {
          vendorId: account.vendorId,
          entityType: "dropship_wallet_ledger",
          entityId: String(externalEntry.ledgerEntryId),
          eventType: "wallet_closure_cash_refunded",
          payload: {
            ...serializeLedgerForAudit(externalEntry),
            method: "external_payout",
            splitSettlement: true,
            externalReference: trimmedExternalRef,
            grossBalanceSettledCents: balanceBeforeExternal,
            deductedProcessingFeeCents: externalFeeDeductedCents,
            netPayoutToVendorCents: netExternalPayoutCents,
            stripeRefunds: [],
            reason: input.reason,
            before: { availableBalanceCents: balanceBeforeExternal },
            after: { availableBalanceCents: 0 },
          },
          createdAt: input.now,
        });
      }
    }
  }

  const forfeited =
    currentAvailableBalanceCents === 0
      ? await forfeitRemainingWalletRewardsWithClient(client, {
          vendorId: input.vendorId,
          reason: input.reason,
          now: input.now,
        })
      : { forfeitedRewardsCents: 0 };

  const totalDeductedFee = stripeFeeDeductedCents + externalFeeDeductedCents;
  const totalNetPayout = netStripeRefundCents + netExternalPayoutCents;

  return {
    refundedCashCents: refundedViaStripeCents + refundedViaExternalCents,
    netPayoutToVendorCents: totalNetPayout,
    deductedProcessingFeeCents: totalDeductedFee,
    refundedViaStripeCents,
    netStripeRefundCents,
    refundedViaExternalCents,
    netExternalPayoutCents,
    remainingCashBalanceCents: currentAvailableBalanceCents,
    forfeitedRewardsCents: forfeited.forfeitedRewardsCents,
    cashRefundLedgerEntryId,
    externalCashRefundLedgerEntryId,
    stripeRefunds,
    partialStripeFailureMessage,
  };
}

function summarizeIneligibleSlices(slices: WalletClosureDepositPreflightSlice[]): string {
  const reasons: string[] = [];
  const expiredAch = slices.filter((s) => s.eligibility === "expired_ach_180d");
  if (expiredAch.length > 0) {
    const sum = expiredAch.reduce((acc, s) => acc + s.ledgerCapacityCents, 0);
    reasons.push(`$${(sum / 100).toFixed(2)} is from ACH deposit(s) >= ${DROPSHIP_STRIPE_ACH_REFUND_WINDOW_DAYS} days old`);
  }
  const alreadyRefunded = slices.filter((s) => s.eligibility === "already_refunded_in_stripe");
  if (alreadyRefunded.length > 0) {
    reasons.push(`${alreadyRefunded.length} deposit(s) already refunded in Stripe Dashboard`);
  }
  const missingMode = slices.filter((s) => s.eligibility === "missing_in_stripe_mode");
  if (missingMode.length > 0) {
    reasons.push(`${missingMode.length} PaymentIntent(s) not found in active Stripe mode`);
  }
  const disputed = slices.filter((s) => s.eligibility === "disputed_in_stripe");
  if (disputed.length > 0) {
    reasons.push(`${disputed.length} deposit(s) disputed in Stripe`);
  }
  const nonStripe = slices.filter((s) => s.eligibility === "non_stripe_funding");
  if (nonStripe.length > 0) {
    const sum = nonStripe.reduce((acc, s) => acc + s.ledgerCapacityCents, 0);
    reasons.push(`$${(sum / 100).toFixed(2)} came from USDC / non-Stripe funding`);
  }
  if (reasons.length === 0) {
    return "remainder came from USDC, return credits, or non-Stripe credits";
  }
  return reasons.join("; ");
}
