import Stripe from "stripe";
import { DropshipStripeClient } from "../application/dropship-stripe-client";
import { formatFeeRate } from "../../../../shared/dropship/wallet-funding-fee";
import { readIntegerCents } from "../../../../shared/money-read";
import { DropshipError } from "../domain/errors";
import { requireDropshipSandbox } from "../domain/dropship-sandbox";
import { walletDepositAttemptSchema } from "../../../../shared/dropship/wallet-deposit";
import type { WalletCheckout } from "../domain/wallet-deposit";
import { isDuplicateSubscriptionRefundEvent } from "../domain/direct-subscription-refund";
import {
  FUNDING_METHOD_ACCOUNT_HOLDER_TYPE_KEY,
  FUNDING_METHOD_FINANCIAL_CONNECTIONS_ACCOUNT_KEY,
} from "../domain/funding-method";
import { STRIPE_BANK_BALANCE_PERMISSION_ENV, makeDropshipWalletLogger } from "../application/dropship-wallet-service";
import type { DropshipLogger } from "../application/dropship-ports";
import { logStripeCallFailure, toDropshipStripeError } from "./dropship-stripe-error";
import {
  DROPSHIP_DISPUTE_STATUSES,
  disputeOutcomeFor,
  disputeWithdrawsFunds,
  type DropshipDisputeStatus,
} from "../domain/funding-reversal";
import type {
  CreditDropshipWalletFundingInput,
  DropshipBankBalanceSnapshot,
  DropshipProviderDetachResult,
  DropshipStripeAutoReloadPaymentIntent,
  DropshipStripeFundingSetupRail,
  DropshipStripeRailAvailability,
  DropshipStripeWalletFundingSession,
  DropshipWalletFundingCardFee,
  DropshipWalletFundingCardFeeRate,
  DropshipWalletFundingProvider,
  HandleDropshipAutoReloadInput,
  RecordDropshipWalletDisputeOutcomeInput,
  RecordDropshipWalletFundingFailureInput,
  RecordDropshipWalletFundingReversalInput,
  RegisterDropshipFundingMethodInput,
} from "../application/dropship-wallet-service";

const STRIPE_FUNDING_SETUP_TYPE = "dropship_funding_setup";
const STRIPE_WALLET_FUNDING_TYPE = "dropship_wallet_funding";
// One bounded Stripe request per status check. Retrying belongs to the caller.
const CHECKOUT_READ_TIMEOUT_MS = 8_000;
/**
 * Fee breakdown carried on every card PaymentIntent. The webhook re-derives
 * the wallet credit from these rather than from the charged amount, so the
 * fee never lands in the wallet.
 */
const METADATA_WALLET_CREDIT_CENTS = "wallet_credit_cents";
const METADATA_CARD_FEE_CENTS = "card_fee_cents";
const METADATA_CARD_FEE_BPS = "card_fee_bps";

export interface DropshipStripePaymentIntentRefundInspection {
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
}

export interface DropshipAdminStripeBalanceSnapshot {
  availableUsdCents: number;
  pendingUsdCents: number;
}

export interface DropshipAdminStripeMandateAcceptance {
  ipAddress: string;
  userAgent: string;
}

export interface DropshipAdminStripeTopupResult {
  topupId: string;
  amountCents: number;
  status: string;
  failureCode?: string | null;
  failureMessage?: string | null;
  expectedAvailabilityAt: Date | null;
}

export type DropshipStripeFundingWebhookEvent =
  | {
      kind: "funding_method_setup_completed";
      providerEventId: string;
      eventType: string;
      fundingMethod: RegisterDropshipFundingMethodInput;
    }
  | {
      kind: "wallet_funding_recorded";
      providerEventId: string;
      eventType: string;
      fundingMethod: RegisterDropshipFundingMethodInput;
      fundingCredit: Omit<CreditDropshipWalletFundingInput, "fundingMethodId">;
    }
  | {
      kind: "wallet_funding_failed";
      providerEventId: string;
      eventType: string;
      failure: RecordDropshipWalletFundingFailureInput;
    }
  | {
      /** A dispute on a payment: a card chargeback or an ACH debit returned after it cleared. */
      kind: "wallet_funding_disputed";
      providerEventId: string;
      eventType: string;
      reversal: RecordDropshipWalletFundingReversalInput;
    }
  | {
      /** A dispute closed or its funds came back. */
      kind: "wallet_funding_dispute_closed";
      providerEventId: string;
      eventType: string;
      outcome: RecordDropshipWalletDisputeOutcomeInput;
    }
  | {
      /** Financial Connections reported a refreshed balance for a linked bank account. */
      kind: "bank_balance_refreshed";
      providerEventId: string;
      eventType: string;
      providerAccountId: string;
      snapshot: DropshipBankBalanceSnapshot;
    }
  | {
      /** Platform balance top-up changed state (`topup.succeeded`, `topup.failed`, `topup.canceled`, `topup.reversed`). */
      kind: "platform_topup_updated";
      providerEventId: string;
      eventType: string;
      topupId: string;
      status: Stripe.Topup.Status;
      amountCents: number;
      vendorId: number | null;
      failureCode: string | null;
      failureMessage: string | null;
    }
  | {
      kind: "subscription_refund_lifecycle";
      providerEventId: string;
      eventType: string;
      providerRefundId: string;
    }
  | {
      kind: "ignored";
      providerEventId: string;
      eventType: string;
      reason: string;
    };

export class StripeDropshipFundingProvider implements DropshipWalletFundingProvider {
  private readonly stripeClient: DropshipStripeClient;

  constructor(
    private readonly config: {
      secretKey?: string;
      webhookSecret?: string;
      stripeClient?: Stripe;
      /** Overrides the environment; see `shouldRequestBankBalances`. */
      requestBankBalances?: boolean;
    } = {},
    /** Injected so a test can assert what a Stripe refusal records. */
    private readonly logger: DropshipLogger = makeDropshipWalletLogger(),
  ) {
    this.stripeClient = new DropshipStripeClient(config, "funding");
  }

  /**
   * Which funding rails the Stripe account can actually run.
   *
   * A rail that is configured in our environment can still be refused by
   * Stripe because the account never enabled it, and Stripe explains that
   * only in prose on the failing request. Reading the account's capabilities
   * turns the same fact into something the readiness page can state before a
   * vendor ever meets it. Read-only: it retrieves the platform account and
   * changes nothing.
   */
  async readRailAvailability(): Promise<DropshipStripeRailAvailability> {
    const stripe = await this.stripeClient.get();
    const account = await this.callStripe("readRailAvailability", () => stripe.accounts.retrieve());
    return {
      outcome: "read",
      accountId: account.id ?? null,
      cardPayments: account.capabilities?.card_payments ?? null,
      achPayments: account.capabilities?.us_bank_account_ach_payments ?? null,
      reason: null,
    };
  }

  /**
   * Refund settled prepaid wallet cash back to the original Stripe PaymentIntent
   * during admin account closure / wallet settlement. Processing fees collected on
   * top of card deposits (`card_fee_cents`) are non-refundable and excluded by
   * capping refunds against the settled wallet credit (`amount_cents`).
   *
   * Because this method is strictly admin-only (never exposed to vendor portals),
   * Stripe rejections surface the exact Stripe error code, PaymentIntent ID, and
   * plain-English operational guidance instead of vendor-sanitized copy.
   */
  async refundWalletPaymentIntent(input: {
    paymentIntentId: string;
    amountCents: number;
    vendorId: number;
    reason: string;
    idempotencyKey: string;
  }): Promise<{ refundId: string; amountCents: number; status: string | null }> {
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
      throw new DropshipError(
        "DROPSHIP_INVALID_WALLET_REFUND_AMOUNT",
        "Wallet refund amount must be a positive integer number of cents.",
        { vendorId: input.vendorId, amountCents: input.amountCents, retryable: false },
      );
    }
    const stripe = await this.stripeClient.get();
    try {
      const refund = await stripe.refunds.create(
        {
          payment_intent: input.paymentIntentId,
          amount: input.amountCents,
          reason: "requested_by_customer",
          metadata: {
            type: "dropship_wallet_closure_refund",
            dropship_vendor_id: String(input.vendorId),
            audit_reason: input.reason.slice(0, 250),
          },
        },
        { idempotencyKey: input.idempotencyKey },
      );
      return {
        refundId: refund.id,
        amountCents: refund.amount,
        status: refund.status ?? null,
      };
    } catch (error) {
      logStripeCallFailure(this.logger, "refunds.create", error);
      if (error instanceof Stripe.errors.StripeError) {
        const stripeReason = error.message.trim() || "Stripe rejected refunds.create.";
        const codeTag = error.code ? ` (${error.code})` : "";
        const lowerMsg = stripeReason.toLowerCase();
        const isInsufficientBalance =
          error.code === "insufficient_funds"
          || lowerMsg.includes("insufficient funds")
          || lowerMsg.includes("available balance");
        const guidance = isInsufficientBalance
          ? " Card Shellz's settled Stripe balance is currently below this refund amount."
          : "";
        throw new DropshipError(
          "DROPSHIP_STRIPE_REFUND_REJECTED",
          `Stripe refused refund of $${(input.amountCents / 100).toFixed(2)} on ${input.paymentIntentId}${codeTag}: ${stripeReason}${guidance}`,
          {
            operation: "refunds.create",
            vendorId: input.vendorId,
            paymentIntentId: input.paymentIntentId,
            amountCents: input.amountCents,
            stripeType: error.type,
            stripeCode: error.code ?? null,
            stripeParam: error.param ?? null,
            stripeStatusCode: error.statusCode ?? null,
            stripeRequestId: error.requestId ?? null,
            retryable: false,
          },
        );
      }
      throw toDropshipStripeError("refunds.create", error);
    }
  }

  /**
   * Admin-only preflight inspection of a settled Stripe PaymentIntent before
   * executing wallet closure refunds. Checks live remaining unrefunded capacity,
   * rail (`stripe_ach` vs `stripe_card`), creation timestamp (for the 180-day
   * ACH refund cutoff), and test-vs-live mode mismatches.
   */
  async inspectWalletPaymentIntentForAdminRefund(input: {
    paymentIntentId: string;
  }): Promise<DropshipStripePaymentIntentRefundInspection> {
    let stripe: Stripe;
    try {
      stripe = await this.stripeClient.get();
    } catch (error) {
      return {
        paymentIntentId: input.paymentIntentId,
        status: "inspection_failed",
        rail: null,
        displayLabel: null,
        createdAt: null,
        capturedCents: 0,
        alreadyRefundedCents: 0,
        stripeRemainingCents: 0,
        detail: error instanceof Error ? error.message : "Stripe is not configured.",
      };
    }

    try {
      const pi = await stripe.paymentIntents.retrieve(input.paymentIntentId, {
        expand: ["latest_charge.balance_transaction", "payment_method"],
      });
      const pm =
        pi.payment_method && typeof pi.payment_method === "object" && !("deleted" in pi.payment_method)
          ? (pi.payment_method as Stripe.PaymentMethod)
          : null;
      const charge =
        pi.latest_charge && typeof pi.latest_charge === "object"
          ? (pi.latest_charge as Stripe.Charge)
          : null;
      const balanceTx =
        charge?.balance_transaction && typeof charge.balance_transaction === "object"
          ? (charge.balance_transaction as Stripe.BalanceTransaction)
          : null;
      const stripeProcessingFeeCents =
        balanceTx && Number.isSafeInteger(balanceTx.fee) && balanceTx.fee >= 0 ? balanceTx.fee : 0;
      const rawCardFeeOnTop = pi.metadata?.[METADATA_CARD_FEE_CENTS];
      const vendorPaidFeeOnTopCents =
        typeof rawCardFeeOnTop === "string" && /^\d+$/.test(rawCardFeeOnTop)
          ? readIntegerCents(rawCardFeeOnTop, "card_fee_cents", false)
          : 0;
      const unrecoveredDepositFeeCents = Math.max(0, stripeProcessingFeeCents - vendorPaidFeeOnTopCents);

      const pmRail = pm
        ? pm.type === "us_bank_account"
          ? "stripe_ach"
          : pm.type === "card"
            ? "stripe_card"
            : null
        : null;
      const rail: "stripe_ach" | "stripe_card" | null = pmRail
        ? pmRail
        : pi.payment_method_types?.includes("us_bank_account")
          ? "stripe_ach"
          : pi.payment_method_types?.includes("card")
            ? "stripe_card"
            : railFromMetadata(pi.metadata?.rail) === "stripe_ach"
              ? "stripe_ach"
              : railFromMetadata(pi.metadata?.rail) === "stripe_card"
                ? "stripe_card"
                : null;

      const displayLabel = pm ? displayLabelForPaymentMethod(pm) : null;
      const createdAt =
        Number.isSafeInteger(pi.created) && pi.created > 0 ? new Date(pi.created * 1000) : null;

      const capturedCents = charge
        ? Number.isSafeInteger(charge.amount_captured) && charge.amount_captured > 0
          ? charge.amount_captured
          : Number.isSafeInteger(charge.amount)
            ? charge.amount
            : 0
        : Number.isSafeInteger(pi.amount_received) && pi.amount_received > 0
          ? pi.amount_received
          : Number.isSafeInteger(pi.amount)
            ? pi.amount
            : 0;
      const alreadyRefundedCents =
        charge && Number.isSafeInteger(charge.amount_refunded) ? charge.amount_refunded : 0;

      if (pi.status !== "succeeded") {
        return {
          paymentIntentId: input.paymentIntentId,
          status: "not_succeeded",
          rail,
          displayLabel,
          createdAt,
          capturedCents,
          alreadyRefundedCents,
          stripeRemainingCents: 0,
          stripeProcessingFeeCents,
          unrecoveredDepositFeeCents,
          detail: `Stripe PaymentIntent status is '${pi.status}'.`,
        };
      }
      if (charge?.disputed) {
        return {
          paymentIntentId: input.paymentIntentId,
          status: "disputed",
          rail,
          displayLabel,
          createdAt,
          capturedCents,
          alreadyRefundedCents,
          stripeRemainingCents: 0,
          stripeProcessingFeeCents,
          unrecoveredDepositFeeCents,
          detail: "Charge is currently disputed in Stripe and cannot be refunded.",
        };
      }
      const stripeRemainingCents = Math.max(0, capturedCents - alreadyRefundedCents);
      if (stripeRemainingCents <= 0 || charge?.refunded) {
        return {
          paymentIntentId: input.paymentIntentId,
          status: "already_refunded",
          rail,
          displayLabel,
          createdAt,
          capturedCents,
          alreadyRefundedCents,
          stripeRemainingCents: 0,
          stripeProcessingFeeCents,
          unrecoveredDepositFeeCents,
          detail: "Already fully refunded in Stripe.",
        };
      }
      return {
        paymentIntentId: input.paymentIntentId,
        status: "eligible",
        rail,
        displayLabel,
        createdAt,
        capturedCents,
        alreadyRefundedCents,
        stripeRemainingCents,
        stripeProcessingFeeCents,
        unrecoveredDepositFeeCents,
        detail: null,
      };
    } catch (error) {
      logStripeCallFailure(this.logger, "paymentIntents.retrieve", error);
      if (error instanceof Stripe.errors.StripeError && error.code === "resource_missing") {
        return {
          paymentIntentId: input.paymentIntentId,
          status: "missing_in_stripe_mode",
          rail: null,
          displayLabel: null,
          createdAt: null,
          capturedCents: 0,
          alreadyRefundedCents: 0,
          stripeRemainingCents: 0,
          detail: error.message.trim() || "PaymentIntent was not found in the active Stripe mode.",
        };
      }
      return {
        paymentIntentId: input.paymentIntentId,
        status: "inspection_failed",
        rail: null,
        displayLabel: null,
        createdAt: null,
        capturedCents: 0,
        alreadyRefundedCents: 0,
        stripeRemainingCents: 0,
        detail: error instanceof Error ? error.message : "Could not inspect PaymentIntent on Stripe.",
      };
    }
  }

  /**
   * Read Card Shellz's live USD Stripe balance so the Admin Settle Wallet dialog
   * can detect when an ACH refund exceeds available Stripe funds before submission.
   */
  async getAdminStripeUsdBalanceSnapshot(): Promise<DropshipAdminStripeBalanceSnapshot | null> {
    try {
      const stripe = await this.stripeClient.get();
      const balance = await stripe.balance.retrieve();
      let availableUsdCents = 0;
      let pendingUsdCents = 0;
      for (const entry of balance.available ?? []) {
        if (entry.currency?.toLowerCase() === "usd" && Number.isSafeInteger(entry.amount)) {
          availableUsdCents += entry.amount;
        }
      }
      for (const entry of balance.pending ?? []) {
        if (entry.currency?.toLowerCase() === "usd" && Number.isSafeInteger(entry.amount)) {
          pendingUsdCents += entry.amount;
        }
      }
      return { availableUsdCents, pendingUsdCents };
    } catch (error) {
      logStripeCallFailure(this.logger, "balance.retrieve", error);
      return null;
    }
  }

  /**
   * Initiate an exact-shortfall USD balance Top-Up from Card Shellz's linked
   * Stripe bank account when an ACH refund exceeds the current Stripe balance
   * and negative-balance allowance.
   *
   * If Stripe reports that Card Shellz's default payout `BankAccount` (`ba_...`)
   * does not yet have an active ACH debit mandate, this automatically discovers
   * any existing account-attached inbound `us_bank_account` PaymentMethod or
   * records the online ACH debit mandate via `SetupIntents` (`attach_to_self: true`,
   * `flow_directions: ["inbound"]`) and retries the top-up in the same call.
   */
  async createAdminBalanceTopup(input: {
    amountCents: number;
    vendorId: number;
    reason: string;
    idempotencyKey: string;
    mandateAcceptance?: DropshipAdminStripeMandateAcceptance;
  }): Promise<DropshipAdminStripeTopupResult> {
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
      throw new DropshipError(
        "DROPSHIP_INVALID_STRIPE_TOPUP_AMOUNT",
        "Stripe top-up amount must be a positive integer number of cents.",
        { vendorId: input.vendorId, amountCents: input.amountCents, retryable: false },
      );
    }
    const stripe = await this.stripeClient.get();
    const configuredPmId = process.env.DROPSHIP_STRIPE_TOPUP_PAYMENT_METHOD_ID?.trim() || null;
    const configuredSourceId = process.env.DROPSHIP_STRIPE_TOPUP_SOURCE_ID?.trim() || null;
    const baseParams: Stripe.TopupCreateParams = {
      amount: input.amountCents,
      currency: "usd",
      description: `Dropship wallet settlement shortfall for Partner #${input.vendorId}: ${input.reason}`.slice(0, 250),
      metadata: {
        type: "dropship_wallet_settlement_shortfall_topup",
        dropship_vendor_id: String(input.vendorId),
      },
      ...(configuredSourceId ? { source: configuredSourceId } : {}),
    };

    try {
      const initialParams = configuredPmId
        ? ({ ...baseParams, payment_method: configuredPmId } as Stripe.TopupCreateParams)
        : baseParams;
      const topup = await stripe.topups.create(initialParams, {
        idempotencyKey: input.idempotencyKey,
      });
      return mapAdminTopupResult(topup);
    } catch (firstError) {
      if (firstError instanceof Stripe.errors.StripeError && isMissingBankAccountMandateError(firstError)) {
        const discoveredPmId = await this.discoverExistingInboundTopupPaymentMethod(stripe);
        if (discoveredPmId) {
          try {
            const topupViaExistingPm = await stripe.topups.create(
              { ...baseParams, payment_method: discoveredPmId } as Stripe.TopupCreateParams,
              { idempotencyKey: `${input.idempotencyKey}:existing-pm` },
            );
            return mapAdminTopupResult(topupViaExistingPm);
          } catch (pmErr) {
            logStripeCallFailure(this.logger, "topups.create.existing_pm", pmErr);
          }
        }

        if (input.mandateAcceptance) {
          const bankAccountId =
            extractBankAccountIdFromMessage(firstError.message)
            ?? (await this.resolveDefaultUsdPayoutBankAccountId(stripe));
          if (bankAccountId) {
            try {
              const mandatedPmId = await this.authorizePlatformBankAccountMandate(stripe, {
                bankAccountId,
                mandateAcceptance: input.mandateAcceptance,
                idempotencyKey: `${input.idempotencyKey}:mandate`,
              });
              try {
                const topupAfterMandate = await stripe.topups.create(baseParams, {
                  idempotencyKey: `${input.idempotencyKey}:after-mandate`,
                });
                return mapAdminTopupResult(topupAfterMandate);
              } catch (retryDefaultErr) {
                if (mandatedPmId && mandatedPmId.startsWith("pm_")) {
                  const topupWithMandatedPm = await stripe.topups.create(
                    { ...baseParams, payment_method: mandatedPmId } as Stripe.TopupCreateParams,
                    { idempotencyKey: `${input.idempotencyKey}:after-mandate-pm` },
                  );
                  return mapAdminTopupResult(topupWithMandatedPm);
                }
                throw retryDefaultErr;
              }
            } catch (mandateOrRetryErr) {
              logStripeCallFailure(this.logger, "topups.create.after_mandate", mandateOrRetryErr);
              return this.throwFormattedTopupError(input, mandateOrRetryErr);
            }
          }
        }
      }
      logStripeCallFailure(this.logger, "topups.create", firstError);
      return this.throwFormattedTopupError(input, firstError);
    }
  }

  async retrieveAdminBalanceTopup(input: {
    topupId: string;
  }): Promise<DropshipAdminStripeTopupResult> {
    try {
      const stripe = await this.stripeClient.get();
      const topup = await stripe.topups.retrieve(input.topupId);
      return mapAdminTopupResult(topup);
    } catch (error) {
      logStripeCallFailure(this.logger, "topups.retrieve", error);
      throw toDropshipStripeError("topups.retrieve", error);
    }
  }

  private throwFormattedTopupError(
    input: { amountCents: number; vendorId: number },
    error: unknown,
  ): never {
    if (error instanceof Stripe.errors.StripeError) {
      const codeTag = error.code ? ` (${error.code})` : "";
      throw new DropshipError(
        "DROPSHIP_STRIPE_TOPUP_REJECTED",
        `Stripe could not initiate a $${(input.amountCents / 100).toFixed(2)} bank transfer into Stripe${codeTag}: ${error.message.trim()}`,
        {
          operation: "topups.create",
          vendorId: input.vendorId,
          amountCents: input.amountCents,
          stripeType: error.type,
          stripeCode: error.code ?? null,
          retryable: false,
        },
      );
    }
    throw toDropshipStripeError("topups.create", error);
  }

  private async discoverExistingInboundTopupPaymentMethod(stripe: Stripe): Promise<string | null> {
    try {
      const recentTopups = await stripe.topups.list({ limit: 5 });
      for (const tu of recentTopups.data ?? []) {
        if (tu.status !== "pending" && tu.status !== "succeeded") continue;
        const rawPm = (tu as unknown as { payment_method?: unknown }).payment_method;
        const pmId =
          typeof rawPm === "string"
            ? rawPm
            : rawPm && typeof rawPm === "object" && "id" in rawPm && typeof (rawPm as { id?: unknown }).id === "string"
              ? (rawPm as { id: string }).id
              : null;
        if (pmId && pmId.startsWith("pm_")) {
          return pmId;
        }
      }
    } catch (error) {
      logStripeCallFailure(this.logger, "topups.list", error);
    }

    try {
      const recentSetupIntents = await stripe.setupIntents.list({ limit: 10 });
      for (const si of recentSetupIntents.data ?? []) {
        if (si.status !== "succeeded" || si.customer) continue;
        const isSelfInbound =
          si.attach_to_self === true || Boolean(si.flow_directions?.includes("inbound"));
        if (!isSelfInbound) continue;
        const pmId = idFromExpandable(si.payment_method);
        if (pmId && pmId.startsWith("pm_")) {
          return pmId;
        }
      }
    } catch (error) {
      logStripeCallFailure(this.logger, "setupIntents.list", error);
    }

    return null;
  }

  private async resolveDefaultUsdPayoutBankAccountId(stripe: Stripe): Promise<string | null> {
    try {
      const account = await stripe.accounts.retrieve({ expand: ["external_accounts"] });
      const externalAccounts = account.external_accounts?.data ?? [];
      const defaultUsdBank = externalAccounts.find(
        (ext) =>
          ext.object === "bank_account"
          && ext.currency?.toLowerCase() === "usd"
          && Boolean(ext.default_for_currency),
      );
      if (defaultUsdBank) return defaultUsdBank.id;
      const anyUsdBank = externalAccounts.find(
        (ext) => ext.object === "bank_account" && ext.currency?.toLowerCase() === "usd",
      );
      return anyUsdBank?.id ?? null;
    } catch (error) {
      logStripeCallFailure(this.logger, "accounts.retrieve", error);
      return null;
    }
  }

  private async authorizePlatformBankAccountMandate(
    stripe: Stripe,
    input: {
      bankAccountId: string;
      mandateAcceptance: DropshipAdminStripeMandateAcceptance;
      idempotencyKey: string;
    },
  ): Promise<string | null> {
    const mandateData: Stripe.SetupIntentCreateParams.MandateData = {
      customer_acceptance: {
        type: "online",
        online: {
          ip_address: input.mandateAcceptance.ipAddress,
          user_agent: input.mandateAcceptance.userAgent,
        },
      },
    };
    try {
      const si = await stripe.setupIntents.create(
        {
          confirm: true,
          payment_method: input.bankAccountId,
          payment_method_types: ["us_bank_account"],
          attach_to_self: true,
          flow_directions: ["inbound"],
          mandate_data: mandateData,
        },
        { idempotencyKey: `${input.idempotencyKey}:self` },
      );
      return idFromExpandable(si.payment_method);
    } catch (selfErr) {
      if (
        selfErr instanceof Stripe.errors.StripeError
        && /attach_to_self|flow_directions|customer/i.test(selfErr.message)
      ) {
        const siFallback = await stripe.setupIntents.create(
          {
            confirm: true,
            payment_method: input.bankAccountId,
            payment_method_types: ["us_bank_account"],
            mandate_data: mandateData,
          },
          { idempotencyKey: `${input.idempotencyKey}:direct` },
        );
        return idFromExpandable(siFallback.payment_method);
      }
      throw selfErr;
    }
  }

  /**
   * Detach a saved payment method from its Stripe customer. Called only after
   * the method is archived in our ledger: the ledger is what stops charges,
   * Stripe's side is hygiene. A payment method Stripe no longer has
   * (`resource_missing`) counts as already detached; every other refusal is
   * thrown classified for the caller to record against the archived method.
   */
  async detachPaymentMethod(input: { providerPaymentMethodId: string }): Promise<DropshipProviderDetachResult> {
    try {
      await this.callStripe(
        "paymentMethods.detach",
        async () => (await this.stripeClient.get()).paymentMethods.detach(input.providerPaymentMethodId),
      );
      return { outcome: "detached" };
    } catch (error) {
      if (error instanceof DropshipError && error.context?.stripeCode === "resource_missing") {
        return { outcome: "already_detached" };
      }
      throw error;
    }
  }

  async createStripeSetupSession(input: {
    vendorId: number;
    memberId: string;
    rail: DropshipStripeFundingSetupRail;
    customerEmail: string | null;
    customerName: string;
    existingProviderCustomerId: string | null;
    successUrl: string;
    cancelUrl: string;
    idempotencyKey?: string;
    now: Date;
  }) {
    const stripe = await this.stripeClient.get();
    const customerId = input.existingProviderCustomerId
      ?? await this.createCustomer({
        email: input.customerEmail,
        name: input.customerName,
        vendorId: input.vendorId,
        memberId: input.memberId,
      });
    const metadata = {
      type: STRIPE_FUNDING_SETUP_TYPE,
      dropship_vendor_id: String(input.vendorId),
      member_id: input.memberId,
      requested_rail: input.rail,
      requested_at: input.now.toISOString(),
    };
    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      mode: "setup",
      customer: customerId,
      payment_method_types: paymentMethodTypesForRail(input.rail),
      ...paymentMethodOptionsForRail(input.rail, this.shouldRequestBankBalances()),
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      metadata,
      setup_intent_data: {
        metadata,
      },
    };
    const session = await this.callStripe("createStripeSetupSession", () => (
      input.idempotencyKey
        ? stripe.checkout.sessions.create(sessionParams, { idempotencyKey: input.idempotencyKey })
        : stripe.checkout.sessions.create(sessionParams)
    ));

    if (!session.url) {
      throw new DropshipError(
        "DROPSHIP_STRIPE_SETUP_SESSION_URL_MISSING",
        "Stripe did not return a checkout URL for funding setup.",
        { vendorId: input.vendorId, rail: input.rail, providerSessionId: session.id },
      );
    }

    return {
      checkoutUrl: session.url,
      providerSessionId: session.id,
      providerCustomerId: customerId,
      expiresAt: typeof session.expires_at === "number" ? new Date(session.expires_at * 1000) : null,
    };
  }

  async readWalletCheckout(input: { memberId: string; providerSessionId: string }): Promise<WalletCheckout | null> {
    const session = await this.callStripe("checkout.sessions.retrieve", async () => {
      try {
        const stripe = await this.stripeClient.get();
        return await stripe.checkout.sessions.retrieve(input.providerSessionId, { expand: ["payment_intent"] }, {
          timeout: CHECKOUT_READ_TIMEOUT_MS, maxNetworkRetries: 0,
        });
      } catch (error) {
        // A missing session and another member's session are indistinguishable.
        if (error instanceof Stripe.errors.StripeError && error.code === "resource_missing") return null;
        throw error;
      }
    });
    const metadata = session?.metadata;
    if (!session || session.id !== input.providerSessionId || session.mode !== "payment"
      || metadata?.type !== STRIPE_WALLET_FUNDING_TYPE || metadata.member_id !== input.memberId) return null;

    const vendorId = parsePositiveInteger(metadata.dropship_vendor_id, "dropship_vendor_id");
    const rail = metadata.requested_rail;
    const chargedCents = readIntegerCents(session.amount_total, "checkout.amount_total");
    const providerPaymentIntentId = idFromExpandable(session.payment_intent);
    if ((rail !== "stripe_card" && rail !== "stripe_ach") || !session.status
      || (session.payment_intent !== null && !providerPaymentIntentId?.startsWith("pi_"))) {
      throw new DropshipError("DROPSHIP_DEPOSIT_INCONSISTENT", "Invalid checkout details.");
    }
    const fee = cardFeeFromMetadata({
      metadata, rail, paymentIntentId: providerPaymentIntentId ?? session.id, chargedCents,
    });
    const cardFeeCents = fee?.feeCents ?? 0;
    const attempt = walletDepositAttemptSchema.parse({
      providerSessionId: session.id, rail, amountCents: chargedCents - cardFeeCents,
      cardFeeCents, chargedCents, currency: session.currency?.toUpperCase(),
    });
    const intent = typeof session.payment_intent === "object" ? session.payment_intent : null;
    return {
      attempt, vendorId, providerPaymentIntentId, status: session.status,
      paid: session.payment_status === "paid" && (!intent || intent.status === "succeeded"),
      intentCancelled: intent?.status === "canceled" && session.payment_status === "unpaid",
    };
  }

  async createStripeWalletFundingSession(input: {
    vendorId: number;
    memberId: string;
    fundingMethodId: number;
    rail: DropshipStripeFundingSetupRail;
    amountCents: number;
    cardFee: DropshipWalletFundingCardFeeRate | null;
    currency: string;
    customerEmail: string | null;
    customerName: string;
    existingProviderCustomerId: string | null;
    providerPaymentMethodId: string | null;
    successUrl: string;
    cancelUrl: string;
    idempotencyKey?: string;
    now: Date;
  }): Promise<DropshipStripeWalletFundingSession> {
    const stripe = await this.stripeClient.get();
    const customerId = input.existingProviderCustomerId
      ?? await this.createCustomer({
        email: input.customerEmail,
        name: input.customerName,
        vendorId: input.vendorId,
        memberId: input.memberId,
      });
    const metadata = {
      type: STRIPE_WALLET_FUNDING_TYPE,
      dropship_vendor_id: String(input.vendorId),
      member_id: input.memberId,
      funding_method_id: String(input.fundingMethodId),
      requested_rail: input.rail,
      requested_provider_payment_method_id: input.providerPaymentMethodId ?? "",
      requested_at: input.now.toISOString(),
      ...cardFeeMetadata(input.amountCents, input.cardFee),
    };
    const currency = input.currency.toLowerCase();
    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [
      {
        price_data: {
          currency,
          product_data: {
            name: "Card Shellz dropship wallet funding",
          },
          unit_amount: input.amountCents,
        },
        quantity: 1,
      },
    ];
    // The fee is its own line so the hosted page and the receipt show it
    // apart from the amount that lands in the wallet.
    if (input.cardFee && input.cardFee.feeCents > 0) {
      lineItems.push({
        price_data: {
          currency,
          product_data: {
            name: `Card processing fee (${formatFeeRate(input.cardFee.feeBps)})`,
          },
          unit_amount: input.cardFee.feeCents,
        },
        quantity: 1,
      });
    }
    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      mode: "payment",
      customer: customerId,
      payment_method_types: paymentMethodTypesForRail(input.rail),
      ...paymentMethodOptionsForRail(input.rail, this.shouldRequestBankBalances()),
      line_items: lineItems,
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      metadata,
      payment_intent_data: {
        setup_future_usage: "off_session",
        metadata,
      },
    };
    const session = await this.callStripe("createStripeWalletFundingSession", () => (
      input.idempotencyKey
        ? stripe.checkout.sessions.create(sessionParams, { idempotencyKey: input.idempotencyKey })
        : stripe.checkout.sessions.create(sessionParams)
    ));

    if (!session.url) {
      throw new DropshipError(
        "DROPSHIP_STRIPE_FUNDING_SESSION_URL_MISSING",
        "Stripe did not return a checkout URL for wallet funding.",
        { vendorId: input.vendorId, rail: input.rail, providerSessionId: session.id },
      );
    }

    const cardFeeCents = input.cardFee?.feeCents ?? 0;
    return {
      checkoutUrl: session.url,
      providerSessionId: session.id,
      providerCustomerId: customerId,
      amountCents: input.amountCents,
      cardFeeCents,
      chargedCents: input.amountCents + cardFeeCents,
      currency: input.currency,
      expiresAt: typeof session.expires_at === "number" ? new Date(session.expires_at * 1000) : null,
    };
  }

  async createStripeAutoReloadPaymentIntent(input: {
    autoReloadAttemptId?: number;
    vendorId: number;
    fundingMethodId: number;
    rail: DropshipStripeFundingSetupRail;
    amountCents: number;
    cardFee: DropshipWalletFundingCardFeeRate | null;
    currency: string;
    providerCustomerId: string;
    providerPaymentMethodId: string;
    reason: HandleDropshipAutoReloadInput["reason"];
    intakeId: number | null;
    requiredBalanceCents: number | null;
    idempotencyKey: string;
    now: Date;
  }): Promise<DropshipStripeAutoReloadPaymentIntent> {
    const stripe = await this.stripeClient.get();
    const metadata = {
      type: STRIPE_WALLET_FUNDING_TYPE,
      dropship_vendor_id: String(input.vendorId),
      funding_method_id: String(input.fundingMethodId),
      requested_rail: input.rail,
      requested_provider_payment_method_id: input.providerPaymentMethodId,
      auto_reload: "true",
      ...(input.autoReloadAttemptId ? { auto_reload_attempt_id: String(input.autoReloadAttemptId) } : {}),
      auto_reload_reason: input.reason,
      intake_id: input.intakeId ? String(input.intakeId) : "",
      required_balance_cents: input.requiredBalanceCents ? String(input.requiredBalanceCents) : "",
      requested_at: input.now.toISOString(),
      ...cardFeeMetadata(input.amountCents, input.cardFee),
    };
    const paymentIntent = await this.callStripe("createStripeAutoReloadPaymentIntent", () => stripe.paymentIntents.create({
      amount: input.amountCents + (input.cardFee?.feeCents ?? 0),
      currency: input.currency.toLowerCase(),
      customer: input.providerCustomerId,
      payment_method: input.providerPaymentMethodId,
      payment_method_types: paymentMethodTypesForRail(input.rail),
      confirm: true,
      off_session: true,
      metadata,
    }, {
      idempotencyKey: input.idempotencyKey,
    }));
    const status = walletFundingStatusForPaymentIntent(paymentIntent);
    if (!status) {
      throw new DropshipError(
        "DROPSHIP_STRIPE_AUTO_RELOAD_PAYMENT_FAILED",
        "Stripe auto-reload payment did not enter a fundable state.",
        {
          vendorId: input.vendorId,
          fundingMethodId: input.fundingMethodId,
          providerPaymentIntentId: paymentIntent.id,
          paymentIntentStatus: paymentIntent.status,
          lastPaymentErrorCode: paymentIntent.last_payment_error?.code ?? null,
        },
      );
    }
    // A succeeded status without the quoted funds received is insufficient.
    // Compare all identity fields supplied by the SDK, including expanded ids.
    const expectedCharge = input.amountCents + (input.cardFee?.feeCents ?? 0);
    if (paymentIntent.amount !== expectedCharge
        || (status === "settled" && paymentIntent.amount_received !== expectedCharge)
        || paymentIntent.currency !== input.currency.toLowerCase()
        || (paymentIntent.customer !== undefined && idFromExpandable(paymentIntent.customer) !== input.providerCustomerId)
        || (paymentIntent.payment_method !== undefined
          && idFromExpandable(paymentIntent.payment_method) !== input.providerPaymentMethodId)
        || (paymentIntent.metadata !== undefined
          && Object.entries(metadata).some(([key, value]) => (paymentIntent.metadata?.[key] ?? "") !== value))) {
      throw new DropshipError("DROPSHIP_STRIPE_AUTO_RELOAD_RESPONSE_MISMATCH",
        "Stripe returned a payment that does not match the reserved request.",
        { vendorId: input.vendorId, providerPaymentIntentId: paymentIntent.id });
    }
    return {
      providerPaymentIntentId: paymentIntent.id,
      status,
      amountCents: amountForPaymentIntent(paymentIntent, status),
      currency: paymentIntent.currency.toUpperCase(),
      externalTransactionId: idFromExpandable(paymentIntent.latest_charge),
    };
  }

  async parseWebhookEvent(input: {
    rawBody: Buffer;
    signature: string;
  }): Promise<DropshipStripeFundingWebhookEvent> {
    const event = await this.stripeClient.parseWebhook(input);
    if (isDuplicateSubscriptionRefundEvent(event)) {
      return {
        kind: "subscription_refund_lifecycle",
        providerEventId: event.id,
        eventType: event.type,
        providerRefundId: event.data.object.id,
      };
    }

    if (event.type === "checkout.session.completed") {
      return this.parseCheckoutSessionCompleted(event);
    }
    if (event.type === "setup_intent.succeeded") {
      return this.parseSetupIntentSucceeded(event);
    }
    if (event.type === "payment_intent.processing" || event.type === "payment_intent.succeeded") {
      return this.parsePaymentIntentFundingEvent(event);
    }
    if (event.type === "payment_intent.payment_failed") {
      return this.parsePaymentIntentFundingFailureEvent(event);
    }
    if (
      event.type === "charge.dispute.created"
      || event.type === "charge.dispute.updated"
      || event.type === "charge.dispute.funds_withdrawn"
    ) {
      return this.parseDisputeEvent(event, "reversal");
    }
    if (event.type === "charge.dispute.closed" || event.type === "charge.dispute.funds_reinstated") {
      return this.parseDisputeEvent(event, "outcome");
    }
    if (event.type === "financial_connections.account.refreshed_balance") {
      const account = event.data.object as Stripe.FinancialConnections.Account;
      return {
        kind: "bank_balance_refreshed",
        providerEventId: event.id,
        eventType: event.type,
        providerAccountId: account.id,
        snapshot: bankBalanceSnapshotFromAccount(account),
      };
    }
    if (
      event.type === "topup.succeeded"
      || event.type === "topup.failed"
      || event.type === "topup.canceled"
      || event.type === "topup.reversed"
    ) {
      const topup = event.data.object as Stripe.Topup;
      const rawVendorId = topup.metadata?.dropship_vendor_id?.trim() ?? "";
      const parsedVendorId = /^\d+$/.test(rawVendorId) ? Number(rawVendorId) : null;
      return {
        kind: "platform_topup_updated",
        providerEventId: event.id,
        eventType: event.type,
        topupId: topup.id,
        status: topup.status,
        amountCents: Number.isSafeInteger(topup.amount) && topup.amount > 0 ? topup.amount : 0,
        vendorId: parsedVendorId && Number.isSafeInteger(parsedVendorId) && parsedVendorId > 0 ? parsedVendorId : null,
        failureCode: topup.failure_code ?? null,
        failureMessage: topup.failure_message ?? null,
      };
    }

    return {
      kind: "ignored",
      providerEventId: event.id,
      eventType: event.type,
      reason: "unsupported_event_type",
    };
  }

  /**
   * A dispute event, as the wallet needs it. Every dispute on the Stripe
   * account arrives here, so the wallet decides whether the payment is one of
   * its funding credits; the provider only says what Stripe said. A dispute
   * that names no payment intent cannot be matched and is ignored.
   */
  private parseDisputeEvent(event: Stripe.Event, kind: "reversal" | "outcome"): DropshipStripeFundingWebhookEvent {
    const dispute = event.data.object as Stripe.Dispute;
    const providerPaymentIntentId = idFromExpandable(dispute.payment_intent);
    if (!providerPaymentIntentId) {
      return { kind: "ignored", providerEventId: event.id, eventType: event.type, reason: "dispute_without_payment_intent" };
    }
    const status = parseDisputeStatus(dispute.status);
    if (!status) {
      return { kind: "ignored", providerEventId: event.id, eventType: event.type, reason: `unknown_dispute_status:${String(dispute.status)}` };
    }
    if (!Number.isSafeInteger(dispute.amount) || dispute.amount <= 0) {
      throw new DropshipError(
        "DROPSHIP_STRIPE_WEBHOOK_METADATA_INVALID",
        "Stripe dispute carries an amount that is not a positive integer.",
        { providerEventId: event.id, disputeId: dispute.id, amount: dispute.amount },
      );
    }
    const common = {
      provider: "stripe" as const,
      providerEventId: event.id,
      providerDisputeId: dispute.id,
      providerPaymentIntentId,
      amountCents: dispute.amount,
      currency: dispute.currency.toUpperCase(),
      status,
    };
    if (kind === "reversal") {
      return {
        kind: "wallet_funding_disputed",
        providerEventId: event.id,
        eventType: event.type,
        reversal: {
          ...common,
          reason: typeof dispute.reason === "string" && dispute.reason.trim() ? dispute.reason.trim().slice(0, 120) : null,
          fundsWithdrawn: event.type === "charge.dispute.funds_withdrawn" || disputeWithdrawsFunds(status),
        },
      };
    }
    return {
      kind: "wallet_funding_dispute_closed",
      providerEventId: event.id,
      eventType: event.type,
      outcome: {
        ...common,
        fundsReinstated: event.type === "charge.dispute.funds_reinstated" || disputeOutcomeFor(status) === "won",
      },
    };
  }

  /**
   * The balance behind a bank account linked through Financial Connections.
   * The account is read as it stands; when it carries no balance and no
   * refresh is in flight, one is requested, and the provider reports the
   * result through `financial_connections.account.refreshed_balance`.
   */
  async readBankBalance(input: { providerAccountId: string; now: Date }): Promise<DropshipBankBalanceSnapshot> {
    const stripe = await this.stripeClient.get();
    const account = await this.callStripe(
      "financialConnections.accounts.retrieve",
      () => stripe.financialConnections.accounts.retrieve(input.providerAccountId),
    );
    const snapshot = bankBalanceSnapshotFromAccount(account);
    if (snapshot.status !== "pending" || account.balance_refresh?.status === "pending") {
      return snapshot;
    }
    const refreshed = await this.callStripe(
      "financialConnections.accounts.refresh",
      () => stripe.financialConnections.accounts.refresh(input.providerAccountId, { features: ["balance"] }),
    );
    return bankBalanceSnapshotFromAccount(refreshed);
  }

  private parsePaymentIntentFundingFailureEvent(event: Stripe.Event): DropshipStripeFundingWebhookEvent {
    const paymentIntent = event.data.object as Stripe.PaymentIntent;
    if (paymentIntent.metadata?.type !== STRIPE_WALLET_FUNDING_TYPE) {
      return {
        kind: "ignored",
        providerEventId: event.id,
        eventType: event.type,
        reason: "not_dropship_wallet_funding",
      };
    }

    const metadata = paymentIntent.metadata ?? {};
    const vendorId = webhookVendorId(metadata);
    const fundingMethodId = parseOptionalPositiveInteger(metadata.funding_method_id, "funding_method_id");
    const rail = railFromMetadata(metadata.requested_rail);
    const autoReloadAttemptId = parseOptionalPositiveInteger(metadata.auto_reload_attempt_id, "auto_reload_attempt_id");
    if (autoReloadAttemptId !== null && (
      metadata.auto_reload !== "true" || !autoReloadReasonFromMetadata(metadata.auto_reload_reason)
      || !fundingMethodId || (rail !== "stripe_card" && rail !== "stripe_ach")
    )) {
      throw new DropshipError("DROPSHIP_STRIPE_WEBHOOK_METADATA_INVALID",
        "Auto-reload failure lacks its reservation identity.", { vendorId, autoReloadAttemptId });
    }
    return {
      kind: "wallet_funding_failed",
      providerEventId: event.id,
      eventType: event.type,
      failure: {
        vendorId,
        autoReloadAttemptId: autoReloadAttemptId ?? undefined,
        fundingMethodId,
        rail,
        amountCents: amountCentsForPaymentIntentFailure(paymentIntent),
        currency: paymentIntent.currency.toUpperCase(),
        provider: "stripe",
        providerEventId: event.id,
        providerPaymentIntentId: paymentIntent.id,
        providerStatus: paymentIntent.status,
        failureCode: paymentIntent.last_payment_error?.code ?? null,
        failureMessage: paymentIntent.last_payment_error?.message ?? null,
        autoReload: metadata.auto_reload === "true",
        autoReloadReason: autoReloadReasonFromMetadata(metadata.auto_reload_reason),
        intakeId: parseOptionalPositiveInteger(metadata.intake_id, "intake_id"),
        idempotencyKey: `stripe-funding-failed:${paymentIntent.id}`,
      },
    };
  }

  private async parseCheckoutSessionCompleted(event: Stripe.Event): Promise<DropshipStripeFundingWebhookEvent> {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.mode !== "setup" || session.metadata?.type !== STRIPE_FUNDING_SETUP_TYPE) {
      return {
        kind: "ignored",
        providerEventId: event.id,
        eventType: event.type,
        reason: "not_dropship_funding_setup",
      };
    }

    const setupIntentId = idFromExpandable(session.setup_intent);
    if (!setupIntentId) {
      throw new DropshipError(
        "DROPSHIP_STRIPE_SETUP_INTENT_MISSING",
        "Stripe setup checkout completed without a setup intent id.",
        { providerEventId: event.id, providerSessionId: session.id },
      );
    }

    const stripe = await this.stripeClient.get();
    const setupIntent = await this.callStripe("setupIntents.retrieve", () => stripe.setupIntents.retrieve(setupIntentId));
    const sessionCustomer = idFromExpandable(session.customer);
    // We set the same scope on checkout and setup_intent_data. A retrieved
    // intent must never override the signed session's vendor in a rehearsal.
    if (requireDropshipSandbox() && (setupIntent?.livemode !== false || setupIntent.id !== setupIntentId
      || !sessionCustomer || sessionCustomer !== idFromExpandable(setupIntent.customer)
      || setupIntent.metadata?.type !== STRIPE_FUNDING_SETUP_TYPE
      || setupIntent.metadata.member_id !== session.metadata.member_id
      || webhookVendorId(setupIntent.metadata) !== webhookVendorId(session.metadata))) {
      throw new DropshipError("DROPSHIP_STRIPE_SANDBOX_INVALID",
        "Stripe setup intent does not match the sandbox checkout.", { retryable: false });
    }
    return this.buildFundingMethodEvent({
      event,
      setupIntent,
      setupSessionId: session.id,
      fallbackCustomerId: sessionCustomer,
      fallbackMetadata: session.metadata ?? {},
    });
  }

  private async parseSetupIntentSucceeded(event: Stripe.Event): Promise<DropshipStripeFundingWebhookEvent> {
    const setupIntent = event.data.object as Stripe.SetupIntent;
    if (setupIntent.metadata?.type !== STRIPE_FUNDING_SETUP_TYPE) {
      return {
        kind: "ignored",
        providerEventId: event.id,
        eventType: event.type,
        reason: "not_dropship_funding_setup",
      };
    }

    return this.buildFundingMethodEvent({
      event,
      setupIntent,
      setupSessionId: null,
      fallbackCustomerId: null,
      fallbackMetadata: {},
    });
  }

  private async buildFundingMethodEvent(input: {
    event: Stripe.Event;
    setupIntent: Stripe.SetupIntent;
    setupSessionId: string | null;
    fallbackCustomerId: string | null;
    fallbackMetadata: Record<string, string>;
  }): Promise<DropshipStripeFundingWebhookEvent> {
    const metadata = {
      ...input.fallbackMetadata,
      ...(input.setupIntent.metadata ?? {}),
    };
    const vendorId = webhookVendorId(metadata);
    const paymentMethodId = idFromExpandable(input.setupIntent.payment_method);
    if (!paymentMethodId) {
      throw new DropshipError(
        "DROPSHIP_STRIPE_PAYMENT_METHOD_MISSING",
        "Stripe setup intent completed without a payment method id.",
        { providerEventId: input.event.id, setupIntentId: input.setupIntent.id, vendorId },
      );
    }

    const customerId = idFromExpandable(input.setupIntent.customer) ?? input.fallbackCustomerId;
    const paymentMethod = await this.retrieveWebhookMethod(paymentMethodId, customerId);
    const rail = railFromStripePaymentMethod(paymentMethod);
    if (!rail) {
      return {
        kind: "ignored",
        providerEventId: input.event.id,
        eventType: input.event.type,
        reason: `unsupported_payment_method:${paymentMethod.type}`,
      };
    }

    return {
      kind: "funding_method_setup_completed",
      providerEventId: input.event.id,
      eventType: input.event.type,
      fundingMethod: {
        vendorId,
        rail,
        status: "active",
        providerCustomerId: customerId,
        providerPaymentMethodId: paymentMethod.id,
        usdcWalletAddress: null,
        displayLabel: displayLabelForPaymentMethod(paymentMethod),
        isDefault: false,
        metadata: sanitizedPaymentMethodMetadata({
          paymentMethod,
          setupIntentId: input.setupIntent.id,
          setupSessionId: input.setupSessionId,
          providerEventId: input.event.id,
          requestedRail: metadata.requested_rail ?? null,
        }),
      },
    };
  }

  private async retrieveWebhookMethod(
    paymentMethodId: string,
    customerId: string | null,
  ): Promise<Stripe.PaymentMethod> {
    const stripe = await this.stripeClient.get();
    const method = await this.callStripe("paymentMethods.retrieve", () => stripe.paymentMethods.retrieve(paymentMethodId));
    // Even a pending credit registers an active method. Require evidence of
    // attachment before forwarding that method to the sandbox wallet.
    if (requireDropshipSandbox() && (method?.livemode !== false || method.id !== paymentMethodId
      || !customerId || idFromExpandable(method.customer) !== customerId)) {
      throw new DropshipError("DROPSHIP_STRIPE_SANDBOX_INVALID",
        "Stripe payment method does not match the sandbox intent.", { retryable: false });
    }
    return method;
  }

  private async parsePaymentIntentFundingEvent(event: Stripe.Event): Promise<DropshipStripeFundingWebhookEvent> {
    const paymentIntent = event.data.object as Stripe.PaymentIntent;
    if (paymentIntent.metadata?.type !== STRIPE_WALLET_FUNDING_TYPE) {
      return {
        kind: "ignored",
        providerEventId: event.id,
        eventType: event.type,
        reason: "not_dropship_wallet_funding",
      };
    }

    const metadata = paymentIntent.metadata ?? {};
    const vendorId = webhookVendorId(metadata);
    const fundingMethodId = parseOptionalPositiveInteger(metadata.funding_method_id, "funding_method_id");
    const paymentMethodId = idFromExpandable(paymentIntent.payment_method);
    if (!paymentMethodId) {
      throw new DropshipError(
        "DROPSHIP_STRIPE_PAYMENT_METHOD_MISSING",
        "Stripe wallet funding event did not include a payment method id.",
        { providerEventId: event.id, paymentIntentId: paymentIntent.id, vendorId },
      );
    }

    const customerId = idFromExpandable(paymentIntent.customer);
    const paymentMethod = await this.retrieveWebhookMethod(paymentMethodId, customerId);
    const rail = railFromStripePaymentMethod(paymentMethod);
    if (!rail) {
      return {
        kind: "ignored",
        providerEventId: event.id,
        eventType: event.type,
        reason: `unsupported_payment_method:${paymentMethod.type}`,
      };
    }

    const status = event.type === "payment_intent.succeeded" ? "settled" : "pending";
    const autoReloadAttemptId = parseOptionalPositiveInteger(metadata.auto_reload_attempt_id, "auto_reload_attempt_id");
    if (autoReloadAttemptId !== null && (
      metadata.auto_reload !== "true" || !autoReloadReasonFromMetadata(metadata.auto_reload_reason)
      || !fundingMethodId || metadata.requested_rail !== rail
      || metadata.requested_provider_payment_method_id !== paymentMethodId || paymentMethod.id !== paymentMethodId
      || (status === "settled" && paymentIntent.amount_received !== paymentIntent.amount)
    )) {
      throw new DropshipError("DROPSHIP_STRIPE_WEBHOOK_METADATA_INVALID",
        "Auto-reload webhook does not match the requested funding method or amount.",
        { vendorId, autoReloadAttemptId, providerPaymentIntentId: paymentIntent.id });
    }
    const chargedCents = amountForPaymentIntent(paymentIntent, status);
    const cardFee = cardFeeFromMetadata({ metadata, rail, paymentIntentId: paymentIntent.id, chargedCents });
    const amountCents = cardFee ? chargedCents - cardFee.feeCents : chargedCents;
    const currency = paymentIntent.currency.toUpperCase();
    const fundingMethod: RegisterDropshipFundingMethodInput = {
      vendorId,
      rail,
      status: "active",
      providerCustomerId: customerId,
      providerPaymentMethodId: paymentMethod.id,
      usdcWalletAddress: null,
      displayLabel: displayLabelForPaymentMethod(paymentMethod),
      isDefault: false,
      metadata: sanitizedPaymentMethodMetadata({
        paymentMethod,
        setupIntentId: "",
        setupSessionId: null,
        providerEventId: event.id,
        requestedRail: metadata.requested_rail ?? null,
      }),
    };
    return {
      kind: "wallet_funding_recorded",
      providerEventId: event.id,
      eventType: event.type,
      fundingMethod,
      fundingCredit: {
        vendorId,
        walletAccountId: undefined,
        autoReloadAttemptId: autoReloadAttemptId ?? undefined,
        rail,
        status,
        amountCents,
        cardFee: cardFee ?? undefined,
        currency,
        referenceType: "stripe_payment_intent",
        referenceId: paymentIntent.id,
        externalTransactionId: idFromExpandable(paymentIntent.latest_charge) ?? undefined,
        metadata: {
          provider: "stripe",
          providerEventId: event.id,
          eventType: event.type,
          paymentIntentStatus: paymentIntent.status,
          ...(metadata.auto_reload === "true" ? {
            autoReload: true,
            autoReloadReason: autoReloadReasonFromMetadata(metadata.auto_reload_reason),
            intakeId: parseOptionalPositiveInteger(metadata.intake_id, "intake_id"),
            requiredBalanceCents: parseOptionalPositiveInteger(metadata.required_balance_cents, "required_balance_cents"),
          } : {}),
          fundingMethodId,
          providerPaymentMethodId: paymentMethod.id,
        },
        idempotencyKey: `stripe-funding:${paymentIntent.id}`,
      },
    };
  }

  private async createCustomer(input: {
    email: string | null;
    name: string;
    vendorId: number;
    memberId: string;
  }): Promise<string> {
    const stripe = await this.stripeClient.get();
    const customer = await this.callStripe("customers.create", () => stripe.customers.create({
      email: input.email ?? undefined,
      name: input.name,
      metadata: {
        dropship_vendor_id: String(input.vendorId),
        member_id: input.memberId,
      },
    }));
    return customer.id;
  }

  /**
   * Single entry point for every Stripe SDK call.
   *
   * A Stripe failure that escapes unwrapped reaches the HTTP layer as an
   * unrecognized error, which the wallet routes can only report as an opaque
   * 500 with no code — the vendor learns nothing and the log carries no
   * classification. Routing calls through here guarantees the failure arrives
   * as a classified DropshipError. Errors that are not from Stripe pass
   * through untouched so a bug in our own code is not misreported as a
   * payment-provider fault.
   */
  private async callStripe<T>(operation: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      // The thrown error is sanitized for the vendor, so Stripe's own reason is
      // recorded here or it is lost: without it an operator sees only a status
      // code and cannot tell a misconfigured account from a malformed request.
      logStripeCallFailure(this.logger, operation, error);
      throw toDropshipStripeError(operation, error);
    }
  }

  /**
   * Whether to ask Financial Connections for the balance permission.
   *
   * Off unless explicitly turned on, because asking for it without the Stripe
   * registration makes Stripe refuse the whole bank link. Read per call rather
   * than cached so turning it on takes effect on the next request.
   */
  private shouldRequestBankBalances(): boolean {
    if (this.config.requestBankBalances !== undefined) return this.config.requestBankBalances;
    return process.env[STRIPE_BANK_BALANCE_PERMISSION_ENV] === "true";
  }
}

export function createStripeDropshipFundingProviderFromEnv(): StripeDropshipFundingProvider {
  return new StripeDropshipFundingProvider();
}

function paymentMethodTypesForRail(rail: DropshipStripeFundingSetupRail): Array<"card" | "us_bank_account"> {
  return rail === "stripe_card" ? ["card"] : ["us_bank_account"];
}

function railFromStripePaymentMethod(paymentMethod: Stripe.PaymentMethod): RegisterDropshipFundingMethodInput["rail"] | null {
  if (paymentMethod.type === "card") return "stripe_card";
  if (paymentMethod.type === "us_bank_account") return "stripe_ach";
  return null;
}

function displayLabelForPaymentMethod(paymentMethod: Stripe.PaymentMethod): string {
  if (paymentMethod.type === "card" && paymentMethod.card) {
    const brand = titleCase(paymentMethod.card.brand || "card");
    return `${brand} ending in ${paymentMethod.card.last4}`;
  }
  if (paymentMethod.type === "us_bank_account" && paymentMethod.us_bank_account) {
    const bankName = paymentMethod.us_bank_account.bank_name || "Bank account";
    return `${bankName} ending in ${paymentMethod.us_bank_account.last4}`;
  }
  return "Stripe funding method";
}

function amountForPaymentIntent(
  paymentIntent: Stripe.PaymentIntent,
  status: CreditDropshipWalletFundingInput["status"],
): number {
  if (status === "settled" && Number.isSafeInteger(paymentIntent.amount_received) && paymentIntent.amount_received > 0) {
    return paymentIntent.amount_received;
  }
  return paymentIntent.amount;
}

function walletFundingStatusForPaymentIntent(
  paymentIntent: Stripe.PaymentIntent,
): CreditDropshipWalletFundingInput["status"] | null {
  if (paymentIntent.status === "succeeded") return "settled";
  if (paymentIntent.status === "processing") return "pending";
  return null;
}

function amountCentsForPaymentIntentFailure(paymentIntent: Stripe.PaymentIntent): number {
  if (Number.isSafeInteger(paymentIntent.amount) && paymentIntent.amount > 0) {
    return paymentIntent.amount;
  }
  throw new DropshipError(
    "DROPSHIP_STRIPE_WALLET_FUNDING_AMOUNT_INVALID",
    "Stripe wallet funding failure event is missing a valid amount.",
    { providerPaymentIntentId: paymentIntent.id, amount: paymentIntent.amount },
  );
}

function cardFeeMetadata(
  creditCents: number,
  cardFee: DropshipWalletFundingCardFeeRate | null,
): Record<string, string> {
  if (!cardFee) return {};
  return {
    [METADATA_WALLET_CREDIT_CENTS]: String(creditCents),
    [METADATA_CARD_FEE_CENTS]: String(cardFee.feeCents),
    [METADATA_CARD_FEE_BPS]: String(cardFee.feeBps),
  };
}

/**
 * The fee breakdown a PaymentIntent was created with, or null when it carries
 * none: an ACH charge, or a card charge from before the fee existed, which
 * credits the full amount as it always did. A breakdown that does not
 * reconcile with the charged amount is refused rather than guessed at — the
 * credit would be wrong either way, and a human has to look.
 */
function cardFeeFromMetadata(input: {
  metadata: Record<string, string | undefined>;
  rail: RegisterDropshipFundingMethodInput["rail"];
  paymentIntentId: string;
  chargedCents: number;
}): DropshipWalletFundingCardFee | null {
  const keys = [METADATA_WALLET_CREDIT_CENTS, METADATA_CARD_FEE_CENTS, METADATA_CARD_FEE_BPS];
  if (keys.every((key) => input.metadata[key] === undefined || input.metadata[key] === "")) {
    return null;
  }
  const creditCents = parseNonNegativeInteger(input.metadata[METADATA_WALLET_CREDIT_CENTS], METADATA_WALLET_CREDIT_CENTS);
  const feeCents = parseNonNegativeInteger(input.metadata[METADATA_CARD_FEE_CENTS], METADATA_CARD_FEE_CENTS);
  const feeBps = parseNonNegativeInteger(input.metadata[METADATA_CARD_FEE_BPS], METADATA_CARD_FEE_BPS);
  if (input.rail !== "stripe_card" || creditCents + feeCents !== input.chargedCents) {
    throw new DropshipError(
      "DROPSHIP_STRIPE_WEBHOOK_METADATA_INVALID",
      "Stripe wallet funding fee breakdown does not reconcile with the charged amount.",
      {
        providerPaymentIntentId: input.paymentIntentId,
        rail: input.rail,
        creditCents,
        feeCents,
        feeBps,
        chargedCents: input.chargedCents,
      },
    );
  }
  return { feeCents, feeBps, chargedCents: input.chargedCents };
}

function railFromMetadata(value: unknown): RegisterDropshipFundingMethodInput["rail"] | null {
  if (value === "stripe_card" || value === "stripe_ach" || value === "usdc_base") {
    return value;
  }
  return null;
}

function autoReloadReasonFromMetadata(value: unknown): HandleDropshipAutoReloadInput["reason"] | null {
  if (value === "minimum_balance" || value === "payment_hold") {
    return value;
  }
  return null;
}

function sanitizedPaymentMethodMetadata(input: {
  paymentMethod: Stripe.PaymentMethod;
  setupIntentId: string;
  setupSessionId: string | null;
  providerEventId: string;
  requestedRail: string | null;
}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    provider: "stripe",
    paymentMethodType: input.paymentMethod.type,
    setupIntentId: input.setupIntentId || null,
    setupSessionId: input.setupSessionId,
    providerEventId: input.providerEventId,
    requestedRail: input.requestedRail,
  };
  if (input.paymentMethod.type === "card" && input.paymentMethod.card) {
    return {
      ...base,
      brand: input.paymentMethod.card.brand,
      last4: input.paymentMethod.card.last4,
      expMonth: input.paymentMethod.card.exp_month,
      expYear: input.paymentMethod.card.exp_year,
    };
  }
  if (input.paymentMethod.type === "us_bank_account" && input.paymentMethod.us_bank_account) {
    return {
      ...base,
      bankName: input.paymentMethod.us_bank_account.bank_name,
      last4: input.paymentMethod.us_bank_account.last4,
      accountType: input.paymentMethod.us_bank_account.account_type,
      // individual | company | null. A company account can return an ACH
      // debit as unauthorized for 2 banking days; a consumer account for about
      // 60. The pending-ACH advance is only offered against the former, so the
      // value is kept exactly as Stripe reports it and read back through
      // fundingMethodAccountHolderType, which treats anything else as unknown.
      [FUNDING_METHOD_ACCOUNT_HOLDER_TYPE_KEY]: input.paymentMethod.us_bank_account.account_holder_type ?? null,
      // The Financial Connections account behind the bank account, when it was
      // linked through the provider's connection flow (null for manual entry
      // and micro-deposits). Its balance is read for the pending-ACH advance.
      [FUNDING_METHOD_FINANCIAL_CONNECTIONS_ACCOUNT_KEY]:
        input.paymentMethod.us_bank_account.financial_connections_account ?? null,
    };
  }
  return base;
}

/**
 * The Financial Connections permissions a bank link asks for.
 *
 * `payment_method` is what makes the account chargeable and is always asked
 * for. `balances` is extra: a balance read is one of the three facts the
 * pending-ACH advance requires, and WITHOUT IT A BANK ACCOUNT STILL WORKS for
 * autopay, top-ups and every other debit — it simply never qualifies for the
 * advance (`bankBalanceSnapshotFromAccount` reports `balances_permission_missing`).
 *
 * Stripe refuses the whole request when an account asks for `balances` before
 * registering for the Financial Connections balances product, and it refuses
 * it with an uncatalogued invalid_request_error, so the vendor meets a bare
 * failure at "Add a bank account". Asking for it is therefore opt-in: the
 * default collects bank details only, and an operator turns it on once the
 * registration at Stripe is approved.
 */
function financialConnectionsPermissions(requestBalances: boolean): Array<"payment_method" | "balances"> {
  return requestBalances ? ["payment_method", "balances"] : ["payment_method"];
}

/**
 * Bank links carry the Financial Connections options; cards get none. The
 * verification method is left to Stripe's default so a bank the connection
 * flow does not support can still be added by micro-deposits.
 */
function paymentMethodOptionsForRail(
  rail: DropshipStripeFundingSetupRail,
  requestBalances: boolean,
): Pick<Stripe.Checkout.SessionCreateParams, "payment_method_options"> {
  if (rail !== "stripe_ach") return {};
  return {
    payment_method_options: {
      us_bank_account: {
        financial_connections: { permissions: financialConnectionsPermissions(requestBalances) },
      },
    },
  };
}


/**
 * What a Financial Connections account says about its balance, independent
 * of any wallet currency. Amounts are Stripe's integer minor units keyed by
 * lowercase ISO currency code, passed through as reported.
 */
export function bankBalanceSnapshotFromAccount(
  account: Pick<Stripe.FinancialConnections.Account, "status" | "permissions" | "balance" | "balance_refresh">,
): DropshipBankBalanceSnapshot {
  if (account.status !== "active") {
    return { status: "failed", reason: `account_${account.status}` };
  }
  if (!(account.permissions ?? []).includes("balances")) {
    return { status: "failed", reason: "balances_permission_missing" };
  }
  const balance = account.balance;
  if (balance) {
    if (balance.type !== "cash" || !balance.cash?.available) {
      return { status: "failed", reason: "balance_not_cash" };
    }
    const availableByCurrency: Record<string, number> = {};
    for (const [currency, amount] of Object.entries(balance.cash.available)) {
      if (Number.isSafeInteger(amount)) availableByCurrency[currency.toLowerCase()] = amount;
    }
    if (!Number.isSafeInteger(balance.as_of) || balance.as_of <= 0) {
      return { status: "failed", reason: "balance_as_of_invalid" };
    }
    return { status: "succeeded", availableByCurrency, asOf: new Date(balance.as_of * 1000) };
  }
  const refresh = account.balance_refresh;
  if (refresh?.status === "failed") {
    return { status: "failed", reason: "balance_refresh_failed" };
  }
  return {
    status: "pending",
    nextRefreshAvailableAt: typeof refresh?.next_refresh_available_at === "number"
      ? new Date(refresh.next_refresh_available_at * 1000)
      : null,
  };
}

function parseDisputeStatus(value: unknown): DropshipDisputeStatus | null {
  return typeof value === "string" && (DROPSHIP_DISPUTE_STATUSES as readonly string[]).includes(value)
    ? (value as DropshipDisputeStatus)
    : null;
}

function idFromExpandable(value: string | { id?: string } | null | undefined): string | null {
  if (typeof value === "string" && value.trim()) return value;
  if (value && typeof value === "object" && typeof value.id === "string" && value.id.trim()) {
    return value.id;
  }
  return null;
}

function webhookVendorId(metadata: Record<string, string>): number {
  const primary = metadata.dropship_vendor_id;
  const legacy = metadata.vendor_id;
  if (requireDropshipSandbox() && primary !== undefined && legacy !== undefined && primary !== legacy) {
    throw new DropshipError("DROPSHIP_STRIPE_SANDBOX_INVALID",
      "Stripe metadata identifies more than one sandbox vendor.", { retryable: false });
  }
  return parsePositiveInteger(primary ?? legacy, "dropship_vendor_id");
}

function parseOptionalPositiveInteger(value: unknown, field: string): number | null {
  if (value === undefined || value === null || value === "") return null;
  return parsePositiveInteger(value, field);
}

function parseNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new DropshipError(
      "DROPSHIP_STRIPE_WEBHOOK_METADATA_INVALID",
      "Stripe webhook metadata is missing a required amount.",
      { field },
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new DropshipError(
      "DROPSHIP_STRIPE_WEBHOOK_METADATA_INVALID",
      "Stripe webhook metadata contains an invalid amount.",
      { field, value },
    );
  }
  return parsed;
}

function parsePositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new DropshipError(
      "DROPSHIP_STRIPE_WEBHOOK_METADATA_INVALID",
      "Stripe webhook metadata is missing required dropship identifiers.",
      { field },
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new DropshipError(
      "DROPSHIP_STRIPE_WEBHOOK_METADATA_INVALID",
      "Stripe webhook metadata contains an invalid dropship identifier.",
      { field, value },
    );
  }
  return parsed;
}

function titleCase(value: string): string {
  return value
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function mapAdminTopupResult(topup: Stripe.Topup): DropshipAdminStripeTopupResult {
  return {
    topupId: topup.id,
    amountCents: topup.amount,
    status: topup.status,
    failureCode: topup.failure_code ?? null,
    failureMessage: topup.failure_message ?? null,
    expectedAvailabilityAt:
      typeof topup.expected_availability_date === "number" && topup.expected_availability_date > 0
        ? new Date(topup.expected_availability_date * 1000)
        : null,
  };
}

function isMissingBankAccountMandateError(error: Stripe.errors.StripeError): boolean {
  const msg = error.message || "";
  return (
    error.code === "mandate_invalid"
    || /must have an active mandate/i.test(msg)
    || /associate a mandate with this BankAccount/i.test(msg)
  );
}

function extractBankAccountIdFromMessage(message: string): string | null {
  const match = message.match(/\b(ba_[A-Za-z0-9]+)\b/);
  return match?.[1] ?? null;
}
