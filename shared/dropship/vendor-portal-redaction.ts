import { z } from "zod";
import { pickVendorOrderAuditPayload } from "./vendor-order-detail";
import { directWalletOrderId, returnOrderSource, walletOrderLinkSchema } from "./wallet-order-link";

const integerSchema = z.number().int().safe();
const signedCentsSchema = z.number().int().safe();
const nonNegativeCentsSchema = z.number().int().nonnegative().safe();

const instantSchema = z
  .union([z.date(), z.string().min(1)])
  .transform((value) => (value instanceof Date ? value.toISOString() : value));

// ---------------------------------------------------------------------------
// 1. Vendor Order List Projector (`GET /api/dropship/orders`, DRP-R10)
// ---------------------------------------------------------------------------

const vendorOrderListItemSchema = z.object({
  intakeId: integerSchema,
  vendor: z.object({
    vendorId: integerSchema,
    memberId: z.string(),
    businessName: z.string().nullable(),
    email: z.string().nullable(),
    status: z.string(),
    entitlementStatus: z.string(),
  }),
  storeConnection: z.object({
    storeConnectionId: integerSchema,
    platform: z.string(),
    status: z.string(),
    setupStatus: z.string(),
    launchReady: z.boolean(),
    externalDisplayName: z.string().nullable(),
    shopDomain: z.string().nullable(),
  }),
  platform: z.string(),
  externalOrderId: z.string(),
  externalOrderNumber: z.string().nullable(),
  status: z.string(),
  paymentHoldExpiresAt: instantSchema.nullable(),
  paymentHold: z
    .object({
      totalDebitCents: signedCentsSchema,
      rewardsCents: signedCentsSchema.nullable(),
      currency: z.string(),
      expiresAt: instantSchema.nullable(),
    })
    .nullable(),
  rejectionReason: z.string().nullable(),
  cancellationStatus: z.string().nullable(),
  omsOrderId: integerSchema.nullable(),
  receivedAt: instantSchema,
  acceptedAt: instantSchema.nullable(),
  updatedAt: instantSchema,
  lineCount: integerSchema,
  totalQuantity: integerSchema,
  shipTo: z
    .object({
      name: z.string().optional(),
      company: z.string().optional(),
      address1: z.string().optional(),
      address2: z.string().optional(),
      city: z.string().optional(),
      region: z.string().optional(),
      postalCode: z.string().optional(),
      country: z.string().optional(),
      phone: z.string().optional(),
      email: z.string().optional(),
    })
    .nullable(),
  latestAuditEvent: z
    .object({
      eventType: z.string(),
      severity: z.string(),
      createdAt: instantSchema,
      payload: z.unknown().transform(pickVendorOrderAuditPayload),
    })
    .nullable(),
});

export const dropshipVendorOrderListResponseSchema = z.object({
  items: z.array(vendorOrderListItemSchema),
  total: integerSchema,
  page: integerSchema,
  limit: integerSchema,
});

// ---------------------------------------------------------------------------
// 2. Vendor Wallet Ledger & Overview Projector (`GET /api/dropship/wallet`, DRP-R10)
// ---------------------------------------------------------------------------

/**
 * Only the plain metadata keys the vendor Wallet UI (`dropship-wallet-view-adapter.ts`)
 * reads to derive display labels — never `requestHash`, `costEvidenceHash`,
 * `pricingSnapshot`, `settlementBreakdown`, `approvedBy`, or Stripe internals.
 */
export const VENDOR_WALLET_LEDGER_METADATA_KEYS = Object.freeze([
  "autoReload",
  "autoReloadReason",
  "trigger",
  "intakeId",
  "rail",
] as const);

export function pickVendorWalletLedgerMetadata(
  metadata: unknown,
): Record<string, string | number | boolean | null> | null {
  if (metadata === null || metadata === undefined || typeof metadata !== "object" || Array.isArray(metadata)) {
    return null;
  }
  const source = metadata as Record<string, unknown>;
  const kept: Record<string, string | number | boolean | null> = {};
  for (const key of VENDOR_WALLET_LEDGER_METADATA_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const value = source[key];
    if (
      value === null
      || typeof value === "string"
      || typeof value === "boolean"
      || (typeof value === "number" && Number.isFinite(value))
    ) {
      kept[key] = value;
    }
  }
  return kept;
}

export const vendorRedactedWalletLedgerEntrySchema = z.object({
  ledgerEntryId: integerSchema,
  referenceId: z.unknown().optional(),
  orderLink: walletOrderLinkSchema.nullable().optional(),
  type: z.string(),
  status: z.string(),
  amountCents: signedCentsSchema,
  currency: z.string(),
  availableBalanceAfterCents: signedCentsSchema.nullable(),
  pendingBalanceAfterCents: signedCentsSchema.nullable(),
  rewardsBalanceAfterCents: nonNegativeCentsSchema.nullable().optional(),
  referenceType: z.string().nullable().optional(),
  reason: z.string().optional(),
  fundingMethodId: integerSchema.nullable().optional(),
  cardFee: z
    .object({
      feeCents: nonNegativeCentsSchema,
      feeBps: integerSchema,
      chargedCents: nonNegativeCentsSchema,
    })
    .nullable()
    .optional(),
  failure: z
    .object({
      code: z.string().nullable(),
      message: z.string().nullable(),
    })
    .nullable()
    .optional(),
  metadata: z.unknown().transform(pickVendorWalletLedgerMetadata),
  createdAt: instantSchema,
  settledAt: instantSchema.nullable(),
}).transform(({ referenceId, orderLink, ...row }) => {
  // The member read supplies an explicit null for an unresolved link. Never
  // fall back to a reference in that case. Older direct rows may lack the
  // enrichment, but their canonical intake reference is already a public ID.
  const reference = { ...row, referenceId };
  const intakeId = directWalletOrderId(reference);
  if (intakeId !== null) {
    const resolved = orderLink === undefined ? { intakeId, orderNumber: null } : orderLink;
    return { ...row, orderLink: resolved?.intakeId === intakeId ? resolved : null };
  }
  return { ...row, orderLink: returnOrderSource(reference) ? orderLink ?? null : null };
});

const vendorFundingMethodSchema = z.object({
  fundingMethodId: integerSchema,
  rail: z.string(),
  status: z.string(),
  displayLabel: z.string().nullable(),
  isDefault: z.boolean().optional(),
  usdcWalletAddress: z.string().nullable(),
  accountHolderType: z.string().nullable().optional(),
  card: z
    .object({
      brand: z.string(),
      last4: z.string(),
      expMonth: integerSchema.nullable().optional(),
      expYear: integerSchema.nullable().optional(),
    })
    .nullable()
    .optional(),
  bankAccount: z
    .object({
      bankName: z.string().nullable(),
      last4: z.string(),
      accountType: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  roles: z
    .object({
      isAutoReloadSource: z.boolean(),
      isBackupCard: z.boolean(),
      chargeable: z.boolean(),
    })
    .optional(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
});

export const dropshipVendorWalletResponseSchema = z.object({
  wallet: z.object({
    account: z.object({
      walletAccountId: integerSchema.optional(),
      vendorId: integerSchema.optional(),
      availableBalanceCents: signedCentsSchema,
      pendingBalanceCents: signedCentsSchema,
      rewardsBalanceCents: nonNegativeCentsSchema.optional(),
      currency: z.string(),
      status: z.string(),
      createdAt: instantSchema.optional(),
      updatedAt: instantSchema.optional(),
    }),
    autoReload: z
      .object({
        autoReloadSettingId: integerSchema,
        vendorId: integerSchema.optional(),
        fundingMethodId: integerSchema.nullable(),
        backstopFundingMethodId: integerSchema.nullable().optional(),
        enabled: z.boolean(),
        minimumBalanceCents: nonNegativeCentsSchema,
        maxSingleReloadCents: nonNegativeCentsSchema.nullable(),
        topUpAmountCents: nonNegativeCentsSchema.nullable().optional(),
        paymentHoldTimeoutMinutes: integerSchema,
        acknowledgedCardFeeBps: integerSchema.nullable().optional(),
        acknowledgedAt: instantSchema.nullable().optional(),
        spendRewardsFirst: z.boolean().nullable().optional(),
        createdAt: instantSchema.optional(),
        updatedAt: instantSchema,
      })
      .nullable(),
    fundingMethods: z.array(vendorFundingMethodSchema),
    recentLedger: z.array(vendorRedactedWalletLedgerEntrySchema),
    cardFundingFeeBps: integerSchema,
    usdcBaseDepositAddress: z.string().nullable(),
    advance: z
      .object({
        policy: z.object({
          feeBps: integerSchema,
          capCents: nonNegativeCentsSchema,
          capSource: z.string(),
        }),
        sources: z.array(
          z.object({
            fundingMethodId: integerSchema,
            pendingCents: nonNegativeCentsSchema,
            accountHolderType: z.string().nullable(),
            balanceVerified: z.boolean(),
            priorPullSettled: z.boolean(),
            eligible: z.boolean(),
            reasons: z.array(z.string()),
          }),
        ),
        eligiblePendingCents: nonNegativeCentsSchema,
        allowanceCents: nonNegativeCentsSchema,
        exposureCents: nonNegativeCentsSchema,
        headroomCents: nonNegativeCentsSchema,
        reasons: z.array(z.string()),
      })
      .nullable()
      .optional(),
    listingTiers: z.unknown(),
    usdcDeposit: z.unknown(),
    rewardsNextExpiry: z
      .object({
        expiresAt: instantSchema,
        cents: integerSchema,
      })
      .nullable(),
    limits: z.record(z.union([z.number(), z.boolean(), z.null(), z.undefined()])),
  }),
});

// ---------------------------------------------------------------------------
// 3. Vendor Returns List & Detail Projectors (`GET /api/dropship/returns*`, DRP-R10)
// ---------------------------------------------------------------------------

const vendorRmaListItemSchema = z.object({
  rmaId: integerSchema,
  rmaNumber: z.string(),
  vendorId: integerSchema,
  vendorName: z.string().nullable(),
  vendorEmail: z.string().nullable(),
  storeConnectionId: integerSchema.nullable(),
  platform: z.string().nullable(),
  intakeId: integerSchema.nullable(),
  omsOrderId: integerSchema.nullable(),
  status: z.string(),
  reasonCode: z.string().nullable(),
  faultCategory: z.string().nullable(),
  returnWindowDays: integerSchema,
  returnTrackingNumber: z.string().nullable(),
  requestedAt: instantSchema,
  receivedAt: instantSchema.nullable(),
  inspectedAt: instantSchema.nullable(),
  creditedAt: instantSchema.nullable(),
  updatedAt: instantSchema,
  itemCount: integerSchema,
  totalQuantity: integerSchema,
});

export const dropshipVendorReturnListResponseSchema = z.object({
  items: z.array(vendorRmaListItemSchema),
  total: integerSchema,
  page: integerSchema,
  limit: integerSchema,
});

const vendorRmaItemSchema = z.object({
  rmaItemId: integerSchema,
  rmaId: integerSchema,
  productVariantId: integerSchema.nullable(),
  source: z.string(),
  orderLineIndex: integerSchema.nullable(),
  externalLineItemId: z.string().nullable(),
  manualDescription: z.string().nullable(),
  exceptionReason: z.string().nullable(),
  quantity: integerSchema,
  status: z.string(),
  requestedCreditCents: nonNegativeCentsSchema.nullable(),
  finalCreditCents: nonNegativeCentsSchema.nullable(),
  feeCents: nonNegativeCentsSchema.nullable(),
  createdAt: instantSchema,
});

/**
 * The portal counts photos. Keep the array shape without exposing private
 * attachment metadata. Only public totals belong in the fee breakdown,
 * which can also hold staff override reasons and per-line cost evidence.
 */
const vendorRmaInspectionSchema = z.object({
  rmaInspectionId: integerSchema,
  rmaId: integerSchema,
  outcome: z.string(),
  faultCategory: z.string().nullable(),
  notes: z.string().nullable(),
  photos: z.array(z.object({})),
  creditCents: nonNegativeCentsSchema,
  feeCents: nonNegativeCentsSchema,
  feeBreakdown: z.object({
    productCreditCents: nonNegativeCentsSchema.optional(),
    originalShippingCreditCents: nonNegativeCentsSchema.optional(),
    grossCreditCents: nonNegativeCentsSchema.optional(),
    totalFeeCents: nonNegativeCentsSchema.optional(),
    netSettlementCents: signedCentsSchema.optional(),
    finalCreditCents: nonNegativeCentsSchema.optional(),
    finalFeeCents: nonNegativeCentsSchema.optional(),
  }),
  createdAt: instantSchema,
});

/**
 * Strips `idempotencyKey`, `requestHash`, `noInspectionEvidence`, staff `inspectedBy`,
 * and unredacted wallet ledger internals (`externalTransactionId`, raw `metadata`)
 * from vendor return detail, creation and replay.
 */
export const dropshipVendorReturnDetailResponseSchema = z.object({
  rma: vendorRmaListItemSchema.extend({
    labelSource: z.string().nullable(),
    vendorNotes: z.string().nullable(),
    policyVersionId: integerSchema.nullable(),
    items: z.array(vendorRmaItemSchema),
    inspections: z.array(vendorRmaInspectionSchema),
    walletLedger: z.array(vendorRedactedWalletLedgerEntrySchema),
  }),
});

export const dropshipVendorReturnCreateResponseSchema = dropshipVendorReturnDetailResponseSchema.extend({
  idempotentReplay: z.boolean(),
});

export type DropshipVendorReturnCreateResponse = z.infer<typeof dropshipVendorReturnCreateResponseSchema>;
export type DropshipVendorReturnDetailResponse = z.infer<typeof dropshipVendorReturnDetailResponseSchema>;
