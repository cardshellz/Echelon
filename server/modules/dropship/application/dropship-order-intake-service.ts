import { createHash } from "crypto";
import { z } from "zod";
import {
  CentsSchema,
  CurrencyCodeSchema,
} from "../../../../shared/validation/currency";
import type { DropshipSourcePlatform } from "../../../../shared/schema/dropship.schema";
import { DropshipError } from "../domain/errors";
import { vendorOrderAdmissionFor } from "../domain/vendor-standing";
import { requiresOrderRecoveryReview } from "../domain/order-recovery";
import { sendDropshipNotificationSafely } from "./dropship-notification-dispatch";
import type { DropshipClock, DropshipLogger, DropshipNotificationSender } from "./dropship-ports";
import { createDropshipPlatformLogger } from "./dropship-platform-logger";
import { vendorPlatformName } from "../domain/vendor-platform-name";

const positiveIdSchema = z.number().int().positive();
const idempotencyKeySchema = z.string().trim().min(8).max(200);
const platformSchema = z.enum(["ebay", "shopify"]);
const jsonObjectSchema = z.record(z.unknown());

const shopifyPlanSchema = z.object({ partnerDevelopment: z.boolean().optional() }).nullable();
const shopifyIntakeGrantSchema = z.object({
  shopDomain: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/),
  partnerDevelopment: z.boolean().optional(),
  accessTokenRef: z.string().regex(/\S/).nullable(),
  externalAccountId: z.string().regex(/\S/).nullable(),
}).strict();

/** Internal evidence from the webhook's store lookup, never part of the order payload. */
export type ShopifyIntakeGrant = z.infer<typeof shopifyIntakeGrantSchema>;

function grantChanged(storeConnectionId: number): DropshipError {
  return new DropshipError("DROPSHIP_SHOPIFY_INTAKE_GRANT_CHANGED",
    "Shopify order admission requires a fresh store lookup.", { storeConnectionId, retryable: true });
}

export function parseShopifyIntakePlan(tokenMetadata: unknown, storeConnectionId: number): boolean | undefined {
  const metadata = shopifyPlanSchema.safeParse(tokenMetadata);
  if (!metadata.success) throw grantChanged(storeConnectionId);
  return metadata.data?.partnerDevelopment;
}

function requireShopifyGrant(grant: unknown, storeConnectionId: number): ShopifyIntakeGrant {
  const parsed = shopifyIntakeGrantSchema.safeParse(grant);
  if (!parsed.success) throw grantChanged(storeConnectionId);
  return parsed.data;
}

const normalizedOrderLineSchema = z.object({
  externalLineItemId: z.string().trim().min(1).max(255).optional(),
  externalListingId: z.string().trim().min(1).max(255).optional(),
  externalOfferId: z.string().trim().min(1).max(255).optional(),
  /** The line was sold from a multi-variation listing, as the marketplace's mapper reads its own line (review ARCH-10). */
  marketplaceVariation: z.literal(true).optional(),
  sku: z.string().trim().min(1).max(120).optional(),
  productVariantId: positiveIdSchema.optional(),
  quantity: z.number().int().positive(),
  unitRetailPriceCents: CentsSchema.optional(),
  title: z.string().trim().min(1).max(500).optional(),
}).strict();

const normalizedShipToSchema = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  company: z.string().trim().min(1).max(255).optional(),
  address1: z.string().trim().min(1).max(255).optional(),
  address2: z.string().trim().min(1).max(255).optional(),
  city: z.string().trim().min(1).max(120).optional(),
  region: z.string().trim().min(1).max(100).optional(),
  postalCode: z.string().trim().min(1).max(30).optional(),
  country: z.string().trim().length(2).optional(),
  phone: z.string().trim().min(1).max(80).optional(),
  email: z.string().trim().email().max(255).optional(),
}).strict();

const normalizedTotalsSchema = z.object({
  retailSubtotalCents: CentsSchema.optional(),
  shippingPaidCents: CentsSchema.optional(),
  taxCents: CentsSchema.optional(),
  discountCents: CentsSchema.optional(),
  grandTotalCents: CentsSchema.optional(),
  currency: CurrencyCodeSchema.default("USD"),
}).strict();

export const recordDropshipOrderIntakeInputSchema = z.object({
  vendorId: positiveIdSchema,
  storeConnectionId: positiveIdSchema,
  platform: platformSchema,
  externalOrderId: z.string().trim().min(1).max(255),
  externalOrderNumber: z.string().trim().min(1).max(100).optional(),
  sourceOrderId: z.string().trim().min(1).max(255).optional(),
  rawPayload: jsonObjectSchema,
  normalizedPayload: z.object({
    lines: z.array(normalizedOrderLineSchema).min(1).max(500),
    shipTo: normalizedShipToSchema.optional(),
    totals: normalizedTotalsSchema.optional(),
    orderedAt: z.string().trim().datetime().optional(),
    marketplaceStatus: z.string().trim().min(1).max(120).optional(),
    /** Marketplace shipping service the buyer selected, verbatim (for example an eBay shippingServiceCode). */
    buyerShippingServiceCode: z.string().trim().min(1).max(120).optional(),
  }).strict(),
  idempotencyKey: idempotencyKeySchema,
}).strict();

export type RecordDropshipOrderIntakeInput = z.infer<typeof recordDropshipOrderIntakeInputSchema>;
export type NormalizedDropshipOrderPayload = RecordDropshipOrderIntakeInput["normalizedPayload"];

export type DropshipOrderIntakeStatus =
  | "received"
  | "processing"
  | "accepted"
  | "rejected"
  | "retrying"
  | "failed"
  | "payment_hold"
  | "cancelled"
  | "exception";

export interface DropshipOrderIntakeRecord {
  intakeId: number;
  channelId: number;
  vendorId: number;
  storeConnectionId: number;
  platform: DropshipSourcePlatform;
  externalOrderId: string;
  externalOrderNumber: string | null;
  sourceOrderId: string | null;
  status: DropshipOrderIntakeStatus;
  paymentHoldExpiresAt: Date | null;
  rejectionReason: string | null;
  cancellationStatus: string | null;
  rawPayload: Record<string, unknown>;
  normalizedPayload: NormalizedDropshipOrderPayload;
  payloadHash: string;
  omsOrderId: number | null;
  receivedAt: Date;
  acceptedAt: Date | null;
  updatedAt: Date;
}

export interface DropshipOrderIntakeStoreContext {
  vendorId: number;
  vendorStatus: string;
  /** Why the vendor is paused; null unless vendorStatus is `paused`. */
  vendorStandingReason: string | null;
  entitlementStatus: string;
  storeConnectionId: number;
  storeStatus: string;
  storeLaunchReady: boolean;
  platform: DropshipSourcePlatform;
  shopifyGrant?: ShopifyIntakeGrant;
}

type IntakeRejectionBasis = "vendor_status" | "entitlement" | "store_unavailable" | "eligibility_changed" | "order_recovery";

export interface DropshipOrderIntakeRepositoryInput extends RecordDropshipOrderIntakeInput {
  shopifyGrant?: ShopifyIntakeGrant;
  payloadHash: string;
  status: "received" | "rejected";
  rejectionBasis?: IntakeRejectionBasis | null;
  rejectionReason: string | null;
  cancellationStatus: string | null;
  receivedAt: Date;
}

export interface DropshipOrderIntakeRepositoryResult {
  intake: DropshipOrderIntakeRecord;
  action: "created" | "updated" | "replayed";
}

export interface DropshipOrderIntakeRepository {
  loadStoreContext(input: {
    vendorId: number;
    storeConnectionId: number;
  }): Promise<DropshipOrderIntakeStoreContext | null>;

  recordMarketplaceIntake(
    input: DropshipOrderIntakeRepositoryInput,
  ): Promise<DropshipOrderIntakeRepositoryResult>;
}

export class DropshipOrderIntakeService {
  constructor(
    private readonly deps: {
      repository: DropshipOrderIntakeRepository;
      notificationSender?: DropshipNotificationSender;
      clock: DropshipClock;
      logger: DropshipLogger;
    },
  ) {}

  async recordMarketplaceOrder(input: unknown, grant?: ShopifyIntakeGrant): Promise<DropshipOrderIntakeRepositoryResult> {
    const parsed = parseOrderIntakeInput(input);
    const shopifyGrant = parsed.platform === "shopify" ? requireShopifyGrant(grant, parsed.storeConnectionId) : undefined;
    // Include interruptions that commit while the initial eligibility read is in flight.
    const receivedAt = this.deps.clock.now();
    const context = await this.deps.repository.loadStoreContext({
      vendorId: parsed.vendorId,
      storeConnectionId: parsed.storeConnectionId,
    });
    if (!context) {
      throw new DropshipError(
        "DROPSHIP_ORDER_STORE_CONNECTION_REQUIRED",
        "Dropship store connection is required before recording marketplace order intake.",
        { vendorId: parsed.vendorId, storeConnectionId: parsed.storeConnectionId },
      );
    }
    if (context.platform !== parsed.platform) {
      throw new DropshipError(
        "DROPSHIP_ORDER_STORE_PLATFORM_MISMATCH",
        "Dropship order platform does not match the store connection platform.",
        {
          vendorId: parsed.vendorId,
          storeConnectionId: parsed.storeConnectionId,
          storePlatform: context.platform,
          orderPlatform: parsed.platform,
        },
      );
    }

    const eligibility = evaluateDropshipOrderIntakeEligibility(context);
    const payloadHash = hashDropshipOrderIntakePayload({
      rawPayload: parsed.rawPayload,
      normalizedPayload: parsed.normalizedPayload,
    });
    const result = await this.deps.repository.recordMarketplaceIntake({
      ...parsed,
      ...(shopifyGrant ? { shopifyGrant } : {}),
      payloadHash,
      status: eligibility.status,
      rejectionReason: eligibility.rejectionReason,
      rejectionBasis: eligibility.rejectionBasis,
      cancellationStatus: cancellationStatusForOrderIntakeEligibility(eligibility.status, eligibility.rejectionBasis),
      receivedAt,
    });

    this.deps.logger.info({
      code: "DROPSHIP_ORDER_INTAKE_RECORDED",
      message: "Dropship marketplace order intake was recorded.",
      context: {
        action: result.action,
        intakeId: result.intake.intakeId,
        vendorId: parsed.vendorId,
        storeConnectionId: parsed.storeConnectionId,
        platform: parsed.platform,
        externalOrderId: parsed.externalOrderId,
        status: result.intake.status,
      },
    });
    await this.notifyRecordedMarketplaceOrder(result);
    return result;
  }

  private async notifyRecordedMarketplaceOrder(
    result: DropshipOrderIntakeRepositoryResult,
  ): Promise<void> {
    if (result.action === "replayed") {
      return;
    }
    if (!["received", "rejected"].includes(result.intake.status)) {
      return;
    }

    const critical = result.intake.status === "rejected";
    await sendDropshipNotificationSafely(this.deps, {
      vendorId: result.intake.vendorId,
      eventType: critical ? "dropship_order_intake_rejected" : "dropship_order_received",
      critical,
      channels: ["email", "in_app"],
      title: critical ? "Order couldn't be taken" : "New order",
      message: critical
        ? `An order from ${vendorPlatformName(result.intake.platform)} couldn't be taken: ${result.intake.rejectionReason ?? "no reason was given"}.`
        : `You have a new ${vendorPlatformName(result.intake.platform)} order.`,
      payload: {
        intakeId: result.intake.intakeId,
        vendorId: result.intake.vendorId,
        storeConnectionId: result.intake.storeConnectionId,
        platform: result.intake.platform,
        externalOrderId: result.intake.externalOrderId,
        externalOrderNumber: result.intake.externalOrderNumber,
        status: result.intake.status,
        rejectionReason: result.intake.rejectionReason,
      },
      idempotencyKey: `order-intake:${result.intake.intakeId}:${result.intake.status}`,
    }, {
      code: "DROPSHIP_ORDER_INTAKE_NOTIFICATION_FAILED",
      message: "Dropship order intake notification failed after intake was recorded.",
      context: {
        intakeId: result.intake.intakeId,
        vendorId: result.intake.vendorId,
        storeConnectionId: result.intake.storeConnectionId,
        status: result.intake.status,
      },
    });
  }
}

export function evaluateDropshipOrderIntakeEligibility(
  context: DropshipOrderIntakeStoreContext,
): { status: "received" | "rejected"; rejectionReason: string | null; rejectionBasis: IntakeRejectionBasis | null } {
  // Connection loss never authorizes an outbound cancellation. Hold even if
  // another admission check would also fail during the outage.
  if (context.storeStatus !== "connected") {
    return {
      status: "rejected",
      rejectionBasis: "store_unavailable",
      rejectionReason: `Store connection status ${context.storeStatus} does not allow new dropship order intake.`,
    };
  }
  if (!context.storeLaunchReady) {
    return {
      status: "rejected",
      rejectionBasis: "store_unavailable",
      rejectionReason: "Store connection is not launch-ready for dropship order intake.",
    };
  }
  if (context.vendorStatus === "onboarding") {
    return {
      status: "rejected",
      rejectionBasis: "order_recovery",
      rejectionReason: "The vendor is still onboarding. Review the marketplace order before taking action.",
    };
  }
  // A vendor paused for a funding reason still receives the order: it is a
  // race against the zero-quantity hold and waits under the payment hold
  // rather than being refused (see vendorOrderAdmissionFor).
  if (vendorOrderAdmissionFor({ status: context.vendorStatus, standingReason: context.vendorStandingReason }) === "reject") {
    return {
      status: "rejected",
      rejectionBasis: "vendor_status",
      rejectionReason: `Vendor status ${context.vendorStatus} does not allow new dropship order intake.`,
    };
  }
  if (context.entitlementStatus !== "active") {
    return {
      status: "rejected",
      rejectionBasis: "entitlement",
      rejectionReason: `Entitlement status ${context.entitlementStatus} does not allow new dropship order intake.`,
    };
  }
  return { status: "received", rejectionReason: null, rejectionBasis: null };
}

export function cancellationStatusForOrderIntakeEligibility(
  status: "received" | "rejected",
  basis?: IntakeRejectionBasis | null,
): string | null {
  if (status === "received") return null;
  return basis === "vendor_status" || basis === "entitlement" ? "order_intake_rejected" : "store_recovery_review";
}

/**
 * Called under the store and vendor locks before an insert or edit. A change
 * between admission and persistence must not turn into permission to fulfill
 * or cancel an order. Keep the order visible for review in either direction.
 */
export function revalidateOrderIntakeEligibility(
  input: DropshipOrderIntakeRepositoryInput,
  context: DropshipOrderIntakeStoreContext | null,
): DropshipOrderIntakeRepositoryInput {
  if (!context || context.vendorId !== input.vendorId || context.storeConnectionId !== input.storeConnectionId
    || context.platform !== input.platform) {
    throw new DropshipError("DROPSHIP_ORDER_INTAKE_STORE_CHANGED",
      "Store identity changed during order intake. Verify the store before retrying.",
      { vendorId: input.vendorId, storeConnectionId: input.storeConnectionId });
  }
  if (input.platform === "shopify") {
    // A reconnect may replace the grant after webhook verification without changing launch readiness.
    const expected = requireShopifyGrant(input.shopifyGrant, input.storeConnectionId);
    const locked = context.shopifyGrant;
    // Development shops are admitted only through the isolated webhook. If
    // setup was lost during readback, roll back so the delivery can be retried.
    if (!locked || (expected.partnerDevelopment === true && !context.storeLaunchReady)
      || locked.shopDomain !== expected.shopDomain || locked.externalAccountId !== expected.externalAccountId
      || locked.accessTokenRef !== expected.accessTokenRef || locked.partnerDevelopment !== expected.partnerDevelopment) {
      throw grantChanged(input.storeConnectionId);
    }
  }
  const current = evaluateDropshipOrderIntakeEligibility(context);
  const cancellationStatus = cancellationStatusForOrderIntakeEligibility(current.status, current.rejectionBasis);
  if (input.status === current.status && input.rejectionReason === current.rejectionReason
    && (input.rejectionBasis ?? null) === current.rejectionBasis && input.cancellationStatus === cancellationStatus) {
    return input;
  }
  return {
    ...input,
    status: "rejected",
    rejectionBasis: "eligibility_changed",
    rejectionReason: "Store or vendor eligibility changed while receiving this order. Review it before taking action.",
    cancellationStatus: cancellationStatusForOrderIntakeEligibility("rejected", "eligibility_changed"),
  };
}

/** Apply only after checking the locked store identity and Shopify grant. */
export function protectRecoveredOrder(
  input: DropshipOrderIntakeRepositoryInput,
  vendorStatus: string,
  lastRecoveryAt: Date | null,
): DropshipOrderIntakeRepositoryInput {
  if (input.cancellationStatus === "store_recovery_review" || !requiresOrderRecoveryReview({
    vendorStatus, lastRecoveryAt, orderedAt: input.normalizedPayload.orderedAt, receivedAt: input.receivedAt,
    shopifyCreatedAt: input.platform === "shopify" ? input.rawPayload.created_at : undefined,
  })) return input;
  return {
    ...input,
    status: "rejected",
    rejectionBasis: "order_recovery",
    cancellationStatus: "store_recovery_review",
    rejectionReason: "The sale could not be verified as occurring after store reconnection and vendor activation. Review the order before taking action.",
  };
}

export function hashDropshipOrderIntakePayload(input: {
  rawPayload: Record<string, unknown>;
  normalizedPayload: NormalizedDropshipOrderPayload;
}): string {
  return createHash("sha256")
    .update(JSON.stringify(sortJsonValue(input)))
    .digest("hex");
}

export function makeDropshipOrderIntakeLogger(): DropshipLogger {
  return createDropshipPlatformLogger("dropship.order_intake");
}

export const systemDropshipOrderIntakeClock: DropshipClock = {
  now: () => new Date(),
};

function parseOrderIntakeInput(input: unknown): RecordDropshipOrderIntakeInput {
  const result = recordDropshipOrderIntakeInputSchema.safeParse(input);
  if (!result.success) {
    throw new DropshipError(
      "DROPSHIP_ORDER_INTAKE_INVALID_INPUT",
      "Dropship order intake input failed validation.",
      {
        issues: result.error.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.code,
          message: issue.message,
        })),
      },
    );
  }
  return result.data;
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, sortJsonValue(item)]),
    );
  }
  return value;
}

