import { z } from "zod";
import type {
  DropshipListingHoldState,
  DropshipVendorStandingReason,
  DropshipVendorStatus,
} from "../../../../shared/schema/dropship.schema";
import type { DropshipEntitlementStatus } from "../domain/auth";
import { DropshipError } from "../domain/errors";
import type { DropshipClock, DropshipLogger } from "./dropship-ports";
import { createDropshipPlatformLogger } from "./dropship-platform-logger";

export const DROPSHIP_POST_SHIPMENT_SETTLEMENT_HOLD_DAYS = 30;
export const DROPSHIP_FRESH_ACH_SETTLEMENT_HOLD_DAYS = 14;
export const DROPSHIP_STRIPE_ACH_REFUND_WINDOW_DAYS = 180;
export const DROPSHIP_PRE_EXPIRY_ACH_AUTO_SETTLEMENT_DAYS = 150;

const positiveIntSchema = z.number().int().positive();
const idempotencyKeySchema = z.string().trim().min(8).max(200);
const reasonSchema = z.string().trim().min(3).max(500);

export const adminMandateAcceptanceSchema = z.object({
  ipAddress: z.string().trim().min(1).max(120),
  userAgent: z.string().trim().min(1).max(512),
}).strict();

export const dropshipAdminVendorLifecycleActorSchema = z.object({
  actorType: z.enum(["admin", "system"]),
  actorId: z.string().trim().min(1).max(255).optional(),
}).strict();

export const listDropshipAdminVendorsInputSchema = z.object({
  status: z.enum(["all", "onboarding", "active", "paused", "lapsed", "suspended", "closed"]).default("all"),
  search: z.string().trim().min(1).max(200).optional(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(200).default(50),
}).strict();

export const adminVendorLifecycleMutationInputSchema = z.object({
  vendorId: positiveIntSchema,
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
  actor: dropshipAdminVendorLifecycleActorSchema,
}).strict();

export const adminCloseVendorInputSchema = z.object({
  vendorId: positiveIntSchema,
  waiveReturnWindowHold: z.boolean().default(false),
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
  actor: dropshipAdminVendorLifecycleActorSchema,
}).strict();

export const adminSettleVendorWalletInputSchema = z.object({
  vendorId: positiveIntSchema,
  method: z.enum(["stripe_refund", "external_payout", "split_stripe_and_external"]).default("stripe_refund"),
  externalReference: z.string().trim().min(1).max(200).optional(),
  allowPartialStripeOnly: z.boolean().default(false),
  waiveProcessingFee: z.boolean().default(false),
  waiveReturnWindowHold: z.boolean().default(false),
  waiveAchCoolingHold: z.boolean().default(false),
  authorizeBankMandate: z.boolean().default(true),
  mandateAcceptance: adminMandateAcceptanceSchema.optional(),
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
  actor: dropshipAdminVendorLifecycleActorSchema,
}).strict();

export const adminPreviewVendorWalletSettlementInputSchema = z.object({
  vendorId: positiveIntSchema,
  waiveProcessingFee: z.boolean().default(false),
}).strict();

export const adminTopupStripeShortfallInputSchema = z.object({
  vendorId: positiveIntSchema,
  amountCents: positiveIntSchema,
  mandateAcceptance: adminMandateAcceptanceSchema.optional(),
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
  actor: dropshipAdminVendorLifecycleActorSchema,
}).strict();

export const adminSetQaTestModeInputSchema = z.object({
  vendorId: positiveIntSchema,
  enabled: z.boolean(),
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
  actor: dropshipAdminVendorLifecycleActorSchema,
}).strict();

export const adminResetTestVendorInputSchema = z.object({
  vendorId: positiveIntSchema,
  confirmation: z.literal("RESET"),
  cancelOpenTestOrdersAndRmas: z.boolean().default(false),
  wipeTestWalletBalance: z.boolean().default(false),
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
  actor: dropshipAdminVendorLifecycleActorSchema,
}).strict();

export const adminReconcileQueuedWalletSettlementsInputSchema = z.object({
  vendorId: positiveIntSchema.optional(),
  topupId: z.string().trim().min(3).max(200).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  includePreExpiryInactiveAchSweep: z.boolean().default(false),
  actor: dropshipAdminVendorLifecycleActorSchema.default({ actorType: "system" }),
}).strict();

export type ListDropshipAdminVendorsInput = z.infer<typeof listDropshipAdminVendorsInputSchema>;
export type AdminVendorLifecycleMutationInput = z.infer<typeof adminVendorLifecycleMutationInputSchema>;
export type AdminCloseVendorInput = z.infer<typeof adminCloseVendorInputSchema>;
export type AdminSettleVendorWalletInput = z.infer<typeof adminSettleVendorWalletInputSchema>;
export type AdminPreviewVendorWalletSettlementInput = z.infer<typeof adminPreviewVendorWalletSettlementInputSchema>;
export type AdminTopupStripeShortfallInput = z.infer<typeof adminTopupStripeShortfallInputSchema>;
export type AdminSetQaTestModeInput = z.infer<typeof adminSetQaTestModeInputSchema>;
export type AdminResetTestVendorInput = z.infer<typeof adminResetTestVendorInputSchema>;
export type AdminReconcileQueuedWalletSettlementsInput = z.infer<
  typeof adminReconcileQueuedWalletSettlementsInputSchema
>;

export interface DropshipAdminPendingWalletSettlement {
  status: "awaiting_topup" | "topup_failed";
  topupId: string;
  topupAmountCents: number;
  grossBalanceCents: number;
  deductedFeeCents: number;
  netRefundCents: number;
  waiveProcessingFee: boolean;
  waiveReturnWindowHold: boolean;
  waiveAchCoolingHold: boolean;
  reason: string;
  idempotencyKey: string;
  expectedAvailabilityAt: string | null;
  queuedAt: string;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface DropshipAdminVendorSummaryItem {
  vendorId: number;
  memberId: string;
  businessName: string | null;
  contactName: string | null;
  email: string | null;
  status: DropshipVendorStatus;
  standingReason: DropshipVendorStandingReason | null;
  pausedAt: Date | null;
  entitlementStatus: DropshipEntitlementStatus | string;
  listingHoldState: DropshipListingHoldState;
  isQaTestAccount: boolean;
  connectedStoreCount: number;
  totalStoreCount: number;
  activeListingCount: number;
  selectedVariantCount: number;
  inFlightOrderCount: number;
  unfundedHoldOrderCount: number;
  openRmaCount: number;
  lastShippedOrderAt: Date | null;
  settlementHoldEndsAt: Date | null;
  settlementHoldDaysRemaining: number;
  availableBalanceCents: number;
  pendingBalanceCents: number;
  rewardsBalanceCents: number;
  refundableCashBalanceCents: number;
  autoReloadEnabled: boolean;
  pendingWalletSettlement?: DropshipAdminPendingWalletSettlement | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DropshipAdminVendorListResult {
  items: DropshipAdminVendorSummaryItem[];
  total: number;
  page: number;
  limit: number;
  counts: {
    total: number;
    active: number;
    onboarding: number;
    paused: number;
    lapsed: number;
    suspended: number;
    closed: number;
  };
}

export type DropshipAdminVendorLifecycleAction =
  | "pause"
  | "resume"
  | "suspend"
  | "close"
  | "settle_wallet"
  | "topup_stripe_shortfall"
  | "reconcile_queued_settlement"
  | "set_qa_test_mode"
  | "reset_test";

export interface DropshipAdminWalletSettlementPreviewSlice {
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

export interface DropshipAdminWalletSettlementPreviewResult {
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
  achCoolingHoldEndsAt: string | null;
  recommendedMethod: "stripe_refund" | "external_payout" | "split_stripe_and_external";
  slices: DropshipAdminWalletSettlementPreviewSlice[];
}

export interface DropshipAdminVendorLifecycleMutationResult {
  vendor: DropshipAdminVendorSummaryItem;
  idempotentReplay: boolean;
  action: DropshipAdminVendorLifecycleAction;
  summary: string;
  partialWarning?: string | null;
  settlementQueued?: boolean;
}

export interface DropshipQueuedWalletSettlementReconcileResult {
  scannedQueuedCount: number;
  settledQueuedCount: number;
  stillPendingCount: number;
  failedTopupCount: number;
  preExpiryAutoSettledCount: number;
  preExpiryAutoQueuedCount: number;
  errorCount: number;
}

export interface DropshipAdminVendorLifecycleRepository {
  listVendors(input: ListDropshipAdminVendorsInput & { now?: Date }): Promise<DropshipAdminVendorListResult>;
  previewVendorWalletSettlement?(
    input: AdminPreviewVendorWalletSettlementInput & { now: Date },
  ): Promise<DropshipAdminWalletSettlementPreviewResult>;
  pauseVendor(input: AdminVendorLifecycleMutationInput & { now: Date }): Promise<DropshipAdminVendorLifecycleMutationResult>;
  resumeVendor(input: AdminVendorLifecycleMutationInput & { now: Date }): Promise<DropshipAdminVendorLifecycleMutationResult>;
  suspendVendor(input: AdminVendorLifecycleMutationInput & { now: Date }): Promise<DropshipAdminVendorLifecycleMutationResult>;
  settleVendorWallet(input: AdminSettleVendorWalletInput & { now: Date }): Promise<DropshipAdminVendorLifecycleMutationResult>;
  topupStripeShortfall?(
    input: AdminTopupStripeShortfallInput & { now: Date },
  ): Promise<DropshipAdminVendorLifecycleMutationResult>;
  reconcileQueuedWalletSettlements?(
    input: AdminReconcileQueuedWalletSettlementsInput & { now: Date },
  ): Promise<DropshipQueuedWalletSettlementReconcileResult>;
  closeVendor(input: AdminCloseVendorInput & { now: Date }): Promise<DropshipAdminVendorLifecycleMutationResult>;
  setQaTestMode(input: AdminSetQaTestModeInput & { now: Date }): Promise<DropshipAdminVendorLifecycleMutationResult>;
  resetTestVendor(input: AdminResetTestVendorInput & { now: Date }): Promise<DropshipAdminVendorLifecycleMutationResult>;
}

export interface DropshipAdminVendorLifecycleServiceDependencies {
  repository: DropshipAdminVendorLifecycleRepository;
  clock: DropshipClock;
  logger: DropshipLogger;
}

export class DropshipAdminVendorLifecycleService {
  constructor(private readonly deps: DropshipAdminVendorLifecycleServiceDependencies) {}

  async listVendors(input: unknown = {}): Promise<DropshipAdminVendorListResult> {
    const parsed = listDropshipAdminVendorsInputSchema.parse(input);
    return this.deps.repository.listVendors({ ...parsed, now: this.deps.clock.now() });
  }

  async pauseVendor(input: unknown): Promise<DropshipAdminVendorLifecycleMutationResult> {
    const parsed = parseOrThrow(adminVendorLifecycleMutationInputSchema, input);
    const result = await this.deps.repository.pauseVendor({ ...parsed, now: this.deps.clock.now() });
    this.logMutation(result, parsed.actor.actorId);
    return result;
  }

  async resumeVendor(input: unknown): Promise<DropshipAdminVendorLifecycleMutationResult> {
    const parsed = parseOrThrow(adminVendorLifecycleMutationInputSchema, input);
    const result = await this.deps.repository.resumeVendor({ ...parsed, now: this.deps.clock.now() });
    this.logMutation(result, parsed.actor.actorId);
    return result;
  }

  async suspendVendor(input: unknown): Promise<DropshipAdminVendorLifecycleMutationResult> {
    const parsed = parseOrThrow(adminVendorLifecycleMutationInputSchema, input);
    const result = await this.deps.repository.suspendVendor({ ...parsed, now: this.deps.clock.now() });
    this.logMutation(result, parsed.actor.actorId);
    return result;
  }

  async previewVendorWalletSettlement(input: unknown): Promise<DropshipAdminWalletSettlementPreviewResult> {
    const parsed = parseOrThrow(adminPreviewVendorWalletSettlementInputSchema, input);
    if (!this.deps.repository.previewVendorWalletSettlement) {
      throw new DropshipError(
        "DROPSHIP_WALLET_PREVIEW_UNSUPPORTED",
        "Wallet settlement preview is not available.",
        { vendorId: parsed.vendorId, retryable: false },
      );
    }
    return this.deps.repository.previewVendorWalletSettlement({ ...parsed, now: this.deps.clock.now() });
  }

  async settleVendorWallet(input: unknown): Promise<DropshipAdminVendorLifecycleMutationResult> {
    const parsed = parseOrThrow(adminSettleVendorWalletInputSchema, input);
    const result = await this.deps.repository.settleVendorWallet({ ...parsed, now: this.deps.clock.now() });
    this.logMutation(result, parsed.actor.actorId);
    return result;
  }

  async topupStripeShortfall(input: unknown): Promise<DropshipAdminVendorLifecycleMutationResult> {
    const parsed = parseOrThrow(adminTopupStripeShortfallInputSchema, input);
    if (!this.deps.repository.topupStripeShortfall) {
      throw new DropshipError(
        "DROPSHIP_STRIPE_TOPUP_UNSUPPORTED",
        "Stripe balance top-up is not configured in this repository.",
        { vendorId: parsed.vendorId, retryable: false },
      );
    }
    const result = await this.deps.repository.topupStripeShortfall({ ...parsed, now: this.deps.clock.now() });
    this.logMutation(result, parsed.actor.actorId);
    return result;
  }

  async closeVendor(input: unknown): Promise<DropshipAdminVendorLifecycleMutationResult> {
    const parsed = parseOrThrow(adminCloseVendorInputSchema, input);
    const result = await this.deps.repository.closeVendor({ ...parsed, now: this.deps.clock.now() });
    this.logMutation(result, parsed.actor.actorId);
    return result;
  }

  async setQaTestMode(input: unknown): Promise<DropshipAdminVendorLifecycleMutationResult> {
    const parsed = parseOrThrow(adminSetQaTestModeInputSchema, input);
    const result = await this.deps.repository.setQaTestMode({ ...parsed, now: this.deps.clock.now() });
    this.logMutation(result, parsed.actor.actorId);
    return result;
  }

  async resetTestVendor(input: unknown): Promise<DropshipAdminVendorLifecycleMutationResult> {
    const parsed = parseOrThrow(adminResetTestVendorInputSchema, input);
    const result = await this.deps.repository.resetTestVendor({ ...parsed, now: this.deps.clock.now() });
    this.logMutation(result, parsed.actor.actorId);
    return result;
  }

  async reconcileQueuedWalletSettlements(
    input: unknown = {},
  ): Promise<DropshipQueuedWalletSettlementReconcileResult> {
    const parsed = parseOrThrow(adminReconcileQueuedWalletSettlementsInputSchema, input);
    if (!this.deps.repository.reconcileQueuedWalletSettlements) {
      return {
        scannedQueuedCount: 0,
        settledQueuedCount: 0,
        stillPendingCount: 0,
        failedTopupCount: 0,
        preExpiryAutoSettledCount: 0,
        preExpiryAutoQueuedCount: 0,
        errorCount: 0,
      };
    }
    const result = await this.deps.repository.reconcileQueuedWalletSettlements({
      ...parsed,
      now: this.deps.clock.now(),
    });
    if (
      result.settledQueuedCount > 0
      || result.failedTopupCount > 0
      || result.preExpiryAutoSettledCount > 0
      || result.preExpiryAutoQueuedCount > 0
      || result.errorCount > 0
    ) {
      this.deps.logger.info({
        code: "DROPSHIP_QUEUED_WALLET_SETTLEMENTS_RECONCILED",
        message: "Dropship queued wallet settlements reconciled.",
        context: { ...result, vendorId: parsed.vendorId ?? null, topupId: parsed.topupId ?? null },
      });
    }
    return result;
  }

  private logMutation(result: DropshipAdminVendorLifecycleMutationResult, actorId?: string): void {
    this.deps.logger.info({
      code: `DROPSHIP_ADMIN_VENDOR_${result.action.toUpperCase()}`,
      message: result.summary,
      context: {
        vendorId: result.vendor.vendorId,
        memberId: result.vendor.memberId,
        status: result.vendor.status,
        standingReason: result.vendor.standingReason,
        idempotentReplay: result.idempotentReplay,
        actorId: actorId ?? null,
      },
    });
  }
}

export const systemDropshipAdminVendorLifecycleClock: DropshipClock = {
  now: () => new Date(),
};

export function makeDropshipAdminVendorLifecycleLogger(): DropshipLogger {
  return createDropshipPlatformLogger("dropship.admin_vendor_lifecycle");
}

function parseOrThrow<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new DropshipError(
      "DROPSHIP_INVALID_VENDOR_LIFECYCLE_REQUEST",
      "Vendor lifecycle request failed validation.",
      {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.code,
          message: issue.message,
        })),
        retryable: false,
      },
    );
  }
  return parsed.data;
}
