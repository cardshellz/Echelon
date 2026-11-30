import { DropshipError } from "../domain/errors";
import {
  DropshipWalletService,
  makeDropshipWalletLogger,
  systemDropshipWalletClock,
  type VerifiedDropshipUsdcReceiptTransfer,
} from "../application/dropship-wallet-service";
import type { DropshipUsdcChainReader } from "../application/dropship-usdc-deposit-service";
import { createBaseJsonRpcClientFromEnv } from "./base-json-rpc.client";
import { resolveDropshipUsdcWatcherConfigFromEnv } from "./dropship-usdc-deposit.factory";
import { createDropshipVendorProvisioningServiceFromEnv } from "./dropship-vendor-provisioning.factory";
import { createStripeDropshipFundingProviderFromEnv } from "./dropship-stripe-funding.provider";
import { PgDropshipWalletRepository } from "./dropship-wallet.repository";
import { createDropshipNotificationServiceFromEnv } from "./dropship-notification.factory";
import { createDropshipVendorStandingServiceFromEnv } from "./dropship-vendor-standing.factory";
import { createDropshipWalletPolicyServiceFromEnv } from "./dropship-wallet-policy.factory";
import { PgDropshipUsdcDepositRepository } from "./dropship-usdc-deposit.repository";
import {
  BASE_MAINNET_CHAIN_ID,
  ERC20_TRANSFER_TOPIC,
  decodeUsdcTransferLog,
} from "../domain/usdc-deposits";

export function createUsdcReceiptVerifier(input: {
  chain: DropshipUsdcChainReader;
  expectedChainId: number;
  tokenAddress: string;
  minConfirmations: number;
}): (req: {
  chainId: number;
  transactionHash: string;
  logIndex: number | null;
  toAddress: string;
  fromAddress: string | null;
  amountAtomicUnits: string;
}) => Promise<VerifiedDropshipUsdcReceiptTransfer> {
  return async (req) => {
    if (req.chainId !== input.expectedChainId) {
      throw new DropshipError(
        "DROPSHIP_USDC_CHAIN_MISMATCH",
        "USDC confirmation chain id does not match the configured Base network.",
        { chainId: req.chainId, expectedChainId: input.expectedChainId, classification: "permanent", retryable: false },
      );
    }
    const [receipt, headBlockNumber] = await Promise.all([
      input.chain.getTransactionReceipt(req.transactionHash),
      input.chain.blockNumber(),
    ]);
    if (!receipt || !receipt.succeeded) {
      throw new DropshipError(
        "DROPSHIP_USDC_RECEIPT_NOT_CONFIRMED",
        "USDC transaction receipt was not found or reverted on chain.",
        { transactionHash: req.transactionHash, classification: "permanent", retryable: false },
      );
    }
    const confirmations = headBlockNumber >= receipt.blockNumber
      ? headBlockNumber - receipt.blockNumber + 1
      : 0;
    if (confirmations < input.minConfirmations) {
      throw new DropshipError(
        "DROPSHIP_USDC_INSUFFICIENT_CONFIRMATIONS",
        "USDC transaction has not yet reached minimum on-chain confirmations.",
        { transactionHash: req.transactionHash, confirmations, minConfirmations: input.minConfirmations, classification: "permanent", retryable: false },
      );
    }
    const normalizedToken = input.tokenAddress.toLowerCase();
    const normalizedTo = req.toAddress.toLowerCase();
    const normalizedFrom = req.fromAddress?.toLowerCase() ?? null;
    const candidates = receipt.logs
      .filter((log) => !log.removed && log.address.toLowerCase() === normalizedToken && log.topics[0]?.toLowerCase() === ERC20_TRANSFER_TOPIC)
      .map((log) => decodeUsdcTransferLog(log, { chainId: input.expectedChainId, tokenAddress: normalizedToken }))
      .filter((obs) => (
        obs.toAddress === normalizedTo
        && obs.amountAtomicUnits === req.amountAtomicUnits
        && (normalizedFrom === null || obs.fromAddress === normalizedFrom)
        && (req.logIndex === null || obs.logIndex === req.logIndex)
      ));

    if (candidates.length === 0) {
      throw new DropshipError(
        "DROPSHIP_USDC_RECEIPT_TRANSFER_NOT_FOUND",
        "On-chain receipt does not contain a matching USDC Transfer event.",
        { transactionHash: req.transactionHash, logIndex: req.logIndex, toAddress: normalizedTo, amountAtomicUnits: req.amountAtomicUnits, classification: "permanent", retryable: false },
      );
    }
    if (candidates.length > 1) {
      throw new DropshipError(
        "DROPSHIP_USDC_LOG_INDEX_REQUIRED",
        "Transaction contains multiple matching USDC transfers; explicit logIndex is required.",
        { transactionHash: req.transactionHash, matchingLogIndices: candidates.map((c) => c.logIndex), classification: "permanent", retryable: false },
      );
    }
    const matched = candidates[0]!;
    return {
      logIndex: matched.logIndex,
      confirmations,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash.toLowerCase(),
      tokenAddress: matched.tokenAddress,
      fromAddress: matched.fromAddress,
    };
  };
}

export function createDropshipWalletServiceFromEnv(env: NodeJS.ProcessEnv = process.env): DropshipWalletService {
  const logger = makeDropshipWalletLogger();
  const usdcDepositRepository = new PgDropshipUsdcDepositRepository();
  const baseChain = createBaseJsonRpcClientFromEnv(env, globalThis.fetch, logger);
  const usdcWatcherConfig = baseChain ? resolveDropshipUsdcWatcherConfigFromEnv(env) : null;
  return new DropshipWalletService({
    vendorProvisioning: createDropshipVendorProvisioningServiceFromEnv(),
    repository: new PgDropshipWalletRepository(),
    fundingProvider: createStripeDropshipFundingProviderFromEnv(),
    notificationSender: createDropshipNotificationServiceFromEnv(),
    vendorStanding: createDropshipVendorStandingServiceFromEnv(),
    // Staff-managed limits (migration 0681). The service falls back to the
    // documented environment values when no policy row exists.
    walletPolicy: createDropshipWalletPolicyServiceFromEnv(),
    // A manual USDC credit must name the vendor's own deposit address
    // (funding design phase 6) or the shared one; the lookup is the address
    // book's, read-only.
    usdcDepositAddressLookup: async (vendorId) =>
      (await usdcDepositRepository.findDepositAddress({ vendorId, chainId: BASE_MAINNET_CHAIN_ID }))?.address ?? null,
    usdcReceiptVerifier: baseChain && usdcWatcherConfig
      ? createUsdcReceiptVerifier({
          chain: baseChain,
          expectedChainId: usdcWatcherConfig.chainId,
          tokenAddress: usdcWatcherConfig.tokenAddress,
          minConfirmations: usdcWatcherConfig.minConfirmations,
        })
      : undefined,
    clock: systemDropshipWalletClock,
    logger,
  });
}
