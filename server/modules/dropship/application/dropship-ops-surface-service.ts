import { z } from "zod";
import { DropshipError } from "../domain/errors";
import { isDropshipShopifyLaunchEnabled } from "../domain/store-connection";
import { resolveShopifyVendorOAuthConfig } from "../domain/shopify-oauth-config";
import type { DropshipClock, DropshipLogger } from "./dropship-ports";
import { createDropshipPlatformLogger } from "./dropship-platform-logger";
import type { DropshipVendorProvisioningService } from "./dropship-vendor-provisioning-service";
import { STRIPE_BANK_BALANCE_PERMISSION_ENV } from "./dropship-wallet-service";
import type {
  DropshipStripeRailAvailability,
  DropshipStripeRailState,
} from "./dropship-wallet-service";

const positiveIdSchema = z.number().int().positive();
const pageSchema = z.number().int().positive().default(1);
const limitSchema = z.number().int().positive().max(100).default(50);
const optionalStringSchema = z.string().trim().min(1).max(255).optional();
const severitySchema = z.enum(["info", "warning", "error"]);
export const DEFAULT_DOGFOOD_SMOKE_STALE_AFTER_HOURS = 72;
export const MAX_DOGFOOD_SMOKE_STALE_AFTER_HOURS = 720;
const DOGFOOD_LAUNCH_STATUS_QUERY_LIMIT = 100;

const searchAuditEventsInputSchema = z.object({
  vendorId: positiveIdSchema.optional(),
  storeConnectionId: positiveIdSchema.optional(),
  entityType: optionalStringSchema,
  entityId: optionalStringSchema,
  eventType: optionalStringSchema,
  severity: severitySchema.optional(),
  search: optionalStringSchema,
  createdFrom: z.date().optional(),
  createdTo: z.date().optional(),
  page: pageSchema,
  limit: limitSchema,
}).strict();

const adminOpsOverviewInputSchema = z.object({
  vendorId: positiveIdSchema.optional(),
  storeConnectionId: positiveIdSchema.optional(),
}).strict();

const dogfoodReadinessStatusSchema = z.enum(["ready", "warning", "blocked"]);
const dogfoodReadinessInputSchema = z.object({
  status: dogfoodReadinessStatusSchema.optional(),
  platform: z.enum(["ebay", "shopify"]).optional(),
  search: optionalStringSchema,
  page: pageSchema,
  limit: limitSchema,
}).strict();
const dogfoodSmokeInputSchema = z.object({
  vendorId: positiveIdSchema.optional(),
  storeConnectionId: positiveIdSchema.optional(),
  platform: z.enum(["ebay", "shopify"]).optional(),
  search: optionalStringSchema,
  limit: z.number().int().positive().max(25).default(10),
  staleAfterHours: z.number().int().positive().max(MAX_DOGFOOD_SMOKE_STALE_AFTER_HOURS).optional(),
}).strict();
const dogfoodLaunchStatusInputSchema = z.object({
  platform: z.enum(["ebay", "shopify"]).optional(),
  search: optionalStringSchema,
  staleAfterHours: z.number().int().positive().max(MAX_DOGFOOD_SMOKE_STALE_AFTER_HOURS).optional(),
}).strict();

export type SearchDropshipAuditEventsInput = z.infer<typeof searchAuditEventsInputSchema>;
export type GetDropshipAdminOpsOverviewInput = z.infer<typeof adminOpsOverviewInputSchema>;
export type DropshipDogfoodReadinessStatus = z.infer<typeof dogfoodReadinessStatusSchema>;
export type DropshipSystemReadinessStatus = DropshipDogfoodReadinessStatus | "not_applicable";
export type ListDropshipDogfoodReadinessInput = z.infer<typeof dogfoodReadinessInputSchema>;
export type ListDropshipDogfoodSmokeInput = z.infer<typeof dogfoodSmokeInputSchema>;
export type GetDropshipDogfoodLaunchStatusInput = z.infer<typeof dogfoodLaunchStatusInputSchema>;

export interface DropshipOpsSettingsSection {
  key: "account" | "store_connection" | "wallet_payment" | "notifications" | "api_keys" | "webhooks" | "return_contact";
  label: string;
  status: "ready" | "attention_required" | "coming_soon";
  comingSoon: boolean;
  summary: string;
  blockers: string[];
}

export interface DropshipVendorSettingsOverview {
  vendor: {
    vendorId: number;
    memberId: string;
    businessName: string | null;
    email: string | null;
    status: string;
    entitlementStatus: string;
    includedStoreConnections: number;
  };
  account: {
    hasContactEmail: boolean;
    hasBusinessName: boolean;
  };
  storeConnections: Array<{
    storeConnectionId: number;
    platform: string;
    status: string;
    setupStatus: string;
    externalDisplayName: string | null;
    shopDomain: string | null;
    hasAccessToken: boolean;
    hasRefreshToken: boolean;
    launchReady: boolean;
    updatedAt: Date;
  }>;
  wallet: {
    availableBalanceCents: number;
    pendingBalanceCents: number;
    autoReloadEnabled: boolean;
    fundingMethodCount: number;
    activeStripeFundingMethodCount: number;
    activeUsdcBaseFundingMethodCount: number;
    autoReloadFundingMethodReady: boolean;
  };
  notificationPreferences: {
    configuredCount: number;
  };
  sections: DropshipOpsSettingsSection[];
  generatedAt: Date;
}

export interface DropshipOpsCount {
  key: string;
  count: number;
}

export interface DropshipOpsRiskBucket {
  key: string;
  label: string;
  severity: "info" | "warning" | "error";
  count: number;
}

export interface DropshipAuditEventRecord {
  auditEventId: number;
  vendorId: number | null;
  vendorBusinessName: string | null;
  vendorEmail: string | null;
  storeConnectionId: number | null;
  storePlatform: string | null;
  storeDisplayName: string | null;
  entityType: string;
  entityId: string | null;
  eventType: string;
  actorType: string;
  actorId: string | null;
  severity: "info" | "warning" | "error";
  payload: Record<string, unknown>;
  createdAt: Date;
}

export interface DropshipAuditEventSearchResult {
  items: DropshipAuditEventRecord[];
  total: number;
  page: number;
  limit: number;
}

export interface DropshipAdminOpsOverview {
  generatedAt: Date;
  riskBuckets: DropshipOpsRiskBucket[];
  vendorStatusCounts: DropshipOpsCount[];
  storeConnectionStatusCounts: DropshipOpsCount[];
  orderIntakeStatusCounts: DropshipOpsCount[];
  orderCancellationStatusCounts: DropshipOpsCount[];
  listingPushJobStatusCounts: DropshipOpsCount[];
  trackingPushStatusCounts: DropshipOpsCount[];
  wmsSyncRetryStatusCounts: DropshipOpsCount[];
  rmaStatusCounts: DropshipOpsCount[];
  notificationStatusCounts: DropshipOpsCount[];
  recentAuditEvents: DropshipAuditEventRecord[];
}

export interface DropshipDogfoodReadinessCheck {
  key: string;
  label: string;
  status: "ready" | "warning" | "blocked";
  message: string;
}

export interface DropshipSystemReadinessCheck {
  key: string;
  label: string;
  status: DropshipSystemReadinessStatus;
  message: string;
  requiredEnv: string[];
}

export interface DropshipDogfoodReadinessItem {
  vendor: {
    vendorId: number;
    memberId: string;
    businessName: string | null;
    email: string | null;
    status: string;
    entitlementStatus: string;
  };
  storeConnection: {
    storeConnectionId: number | null;
    platform: string | null;
    status: string | null;
    setupStatus: string | null;
    externalDisplayName: string | null;
    shopDomain: string | null;
    updatedAt: Date | null;
  };
  readinessStatus: DropshipDogfoodReadinessStatus;
  blockerCount: number;
  warningCount: number;
  checks: DropshipDogfoodReadinessCheck[];
  metrics: {
    dropshipOmsChannelId: number | null;
    dropshipOmsChannelCount: number;
    defaultWarehouseId: number | null;
    adminCatalogIncludeRuleCount: number;
    /** How many sizes the vendor picked (PLAN-B v4.1 V17). */
    vendorSelectedItemCount: number;
    /** @deprecated One release only: the same value as `vendorSelectedItemCount`, for an older admin page. */
    vendorSelectionIncludeRuleCount: number;
    activeShippingBoxCount: number;
    activeShippingZoneRuleCount: number;
    activeShippingRateTableCount: number;
    activeShippingRateRowCount: number;
    selectedVariantCount: number;
    selectedPackageProfileCount: number;
    selectedVariantMissingPackageProfileCount: number;
    activeShippingMarkupPolicyCount: number;
    activeShippingInsurancePolicyCount: number;
    activeReturnPolicyCount: number;
    listingConfigActive: boolean;
    setupOpenBlockerCount: number;
    walletAvailableBalanceCents: number;
    activeFundingMethodCount: number;
    activeStripeFundingMethodCount: number;
    activeUsdcBaseFundingMethodCount: number;
    autoReloadEnabled: boolean;
    autoReloadFundingMethodReady: boolean;
    notificationPreferenceCount: number;
  };
}

export interface DropshipDogfoodReadinessSummary {
  status: DropshipDogfoodReadinessStatus;
  count: number;
}

export interface DropshipDogfoodLaunchGateBlocker {
  scope: "system" | "vendor_store";
  key: string;
  label: string;
  message: string;
  vendorId?: number;
  storeConnectionId?: number | null;
}

export interface DropshipDogfoodLaunchRunbookStep {
  key: string;
  label: string;
  status: DropshipDogfoodReadinessStatus;
  message: string;
  action: string;
  scope: "system" | "vendor_store" | "ops";
  evidence: string[];
}

export interface DropshipDogfoodLaunchGate {
  status: DropshipDogfoodReadinessStatus;
  readyVendorStoreCount: number;
  warningVendorStoreCount: number;
  blockedVendorStoreCount: number;
  systemBlockedCount: number;
  systemWarningCount: number;
  blockerCount: number;
  warningCount: number;
  message: string;
  firstBlockers: DropshipDogfoodLaunchGateBlocker[];
  runbookSteps: DropshipDogfoodLaunchRunbookStep[];
}

export interface DropshipDogfoodReadinessResult {
  generatedAt: Date;
  items: DropshipDogfoodReadinessItem[];
  launchGateItems?: DropshipDogfoodReadinessItem[];
  total: number;
  page: number;
  limit: number;
  summary: DropshipDogfoodReadinessSummary[];
  systemChecks: DropshipSystemReadinessCheck[];
  launchGate?: DropshipDogfoodLaunchGate;
}

export type DropshipDogfoodSmokeStageKey = "listing" | "order_intake" | "fulfillment" | "tracking";

export interface DropshipDogfoodSmokeStage {
  key: DropshipDogfoodSmokeStageKey;
  label: string;
  status: DropshipDogfoodReadinessStatus;
  message: string;
  evidence: string[];
  latestAt: Date | null;
  freshness: {
    status: "fresh" | "stale" | "missing";
    staleAfterHours: number;
  };
}

export interface DropshipDogfoodSmokeCandidate {
  vendor: DropshipDogfoodReadinessItem["vendor"];
  storeConnection: NonNullable<DropshipDogfoodReadinessItem["storeConnection"]> & {
    storeConnectionId: number;
    platform: string;
    status: string;
    setupStatus: string;
  };
  status: DropshipDogfoodReadinessStatus;
  message: string;
  stages: DropshipDogfoodSmokeStage[];
  references: {
    latestListingId: number | null;
    latestListingJobId: number | null;
    latestIntakeId: number | null;
    latestOmsOrderId: number | null;
    latestWmsShipmentId: number | null;
    latestTrackingPushId: number | null;
  };
  lastActivityAt: Date | null;
}

export interface DropshipDogfoodSmokeResult {
  generatedAt: Date;
  staleAfterHours: number;
  candidates: DropshipDogfoodSmokeCandidate[];
  total: number;
  readyCandidateCount: number;
  warningCandidateCount: number;
  blockedCandidateCount: number;
  message: string;
}

export interface DropshipDogfoodLaunchCandidate {
  vendor: DropshipDogfoodReadinessItem["vendor"];
  storeConnection: DropshipDogfoodSmokeCandidate["storeConnection"];
  readinessStatus: DropshipDogfoodReadinessStatus;
  smokeStatus: DropshipDogfoodReadinessStatus;
  lastSmokeActivityAt: Date | null;
  smokeReferences: DropshipDogfoodSmokeCandidate["references"];
}

export interface DropshipDogfoodLaunchStatusResult {
  generatedAt: Date;
  status: DropshipDogfoodReadinessStatus;
  message: string;
  launchCandidates: DropshipDogfoodLaunchCandidate[];
  launchGate: DropshipDogfoodLaunchGate;
  readiness: DropshipDogfoodReadinessResult;
  smoke: DropshipDogfoodSmokeResult;
  runbookSteps: DropshipDogfoodLaunchRunbookStep[];
}

export interface DropshipOpsSurfaceRepository {
  getVendorSettingsOverview(vendorId: number, generatedAt: Date): Promise<DropshipVendorSettingsOverview>;
  getAdminOpsOverview(
    input: GetDropshipAdminOpsOverviewInput & { generatedAt: Date },
  ): Promise<DropshipAdminOpsOverview>;
  searchAuditEvents(input: SearchDropshipAuditEventsInput): Promise<DropshipAuditEventSearchResult>;
  listDogfoodReadiness(
    input: ListDropshipDogfoodReadinessInput & { generatedAt: Date },
  ): Promise<DropshipDogfoodReadinessResult>;
  listDogfoodSmokeCandidates(
    input: ListDropshipDogfoodSmokeInput & { generatedAt: Date },
  ): Promise<DropshipDogfoodSmokeResult>;
}

export class DropshipOpsSurfaceService {
  constructor(
    private readonly deps: {
      vendorProvisioning: DropshipVendorProvisioningService;
      repository: DropshipOpsSurfaceRepository;
      clock: DropshipClock;
      logger: DropshipLogger;
      env?: NodeJS.ProcessEnv;
      /**
       * What the Stripe account reports it can run. Omitted, the Stripe check
       * reports configuration only, exactly as it did before this existed.
       */
      stripeRails?: () => Promise<DropshipStripeRailAvailability>;
    },
  ) {}

  /** Never throws: a readiness page must render even when Stripe cannot be reached. */
  private async readStripeRails(): Promise<DropshipStripeRailAvailability | null> {
    const read = this.deps.stripeRails;
    if (!read) return null;
    try {
      return await read();
    } catch (error) {
      this.deps.logger.warn({
        code: "DROPSHIP_STRIPE_RAILS_UNREADABLE",
        message: "Stripe rail availability could not be read for the readiness page.",
        context: { error: error instanceof DropshipError ? error.code : "unknown_error" },
      });
      return null;
    }
  }

  async getVendorSettingsForMember(memberId: string): Promise<DropshipVendorSettingsOverview> {
    const vendor = await this.deps.vendorProvisioning.provisionForMember(memberId);
    return this.deps.repository.getVendorSettingsOverview(vendor.vendor.vendorId, this.deps.clock.now());
  }

  async getAdminOpsOverview(input: unknown = {}): Promise<DropshipAdminOpsOverview> {
    const parsed = parseOpsSurfaceInput(
      adminOpsOverviewInputSchema,
      input,
      "DROPSHIP_OPS_OVERVIEW_INVALID_INPUT",
    );
    const overview = await this.deps.repository.getAdminOpsOverview({
      ...parsed,
      generatedAt: this.deps.clock.now(),
    });
    this.deps.logger.info({
      code: "DROPSHIP_OPS_OVERVIEW_VIEWED",
      message: "Dropship admin ops overview was loaded.",
      context: {
        vendorId: parsed.vendorId ?? null,
        storeConnectionId: parsed.storeConnectionId ?? null,
        riskBucketCount: overview.riskBuckets.length,
      },
    });
    return overview;
  }

  async searchAuditEvents(input: unknown = {}): Promise<DropshipAuditEventSearchResult> {
    const parsed = parseOpsSurfaceInput(
      searchAuditEventsInputSchema,
      input,
      "DROPSHIP_AUDIT_SEARCH_INVALID_INPUT",
    );
    return this.deps.repository.searchAuditEvents(parsed);
  }

  async listDogfoodReadiness(input: unknown = {}): Promise<DropshipDogfoodReadinessResult> {
    const parsed = parseOpsSurfaceInput(
      dogfoodReadinessInputSchema,
      input,
      "DROPSHIP_DOGFOOD_READINESS_INVALID_INPUT",
    );
    const result = await this.deps.repository.listDogfoodReadiness({
      ...parsed,
      generatedAt: this.deps.clock.now(),
    });
    const { launchGateItems, ...publicResult } = result;
    const systemChecks = buildDropshipSystemReadinessChecks(this.deps.env ?? process.env, await this.readStripeRails());
    this.deps.logger.info({
      code: "DROPSHIP_DOGFOOD_READINESS_VIEWED",
      message: "Dropship dogfood readiness was loaded.",
      context: {
        total: result.total,
        page: result.page,
        limit: result.limit,
        status: parsed.status ?? null,
        platform: parsed.platform ?? null,
      },
    });
    return {
      ...publicResult,
      systemChecks,
      launchGate: buildDropshipDogfoodLaunchGate({
        summary: publicResult.summary,
        items: launchGateItems ?? publicResult.items,
        systemChecks,
      }),
    };
  }

  async listDogfoodSmokeCandidates(input: unknown = {}): Promise<DropshipDogfoodSmokeResult> {
    const parsed = parseOpsSurfaceInput(
      dogfoodSmokeInputSchema,
      input,
      "DROPSHIP_DOGFOOD_SMOKE_INVALID_INPUT",
    );
    const staleAfterHours = resolveDogfoodSmokeStaleAfterHours(parsed.staleAfterHours, this.deps.env ?? process.env);
    const result = await this.deps.repository.listDogfoodSmokeCandidates({
      ...parsed,
      staleAfterHours,
      generatedAt: this.deps.clock.now(),
    });
    this.deps.logger.info({
      code: "DROPSHIP_DOGFOOD_SMOKE_VIEWED",
      message: "Dropship dogfood smoke evidence was loaded.",
      context: {
        total: result.total,
        limit: parsed.limit,
        vendorId: parsed.vendorId ?? null,
        storeConnectionId: parsed.storeConnectionId ?? null,
        platform: parsed.platform ?? null,
        staleAfterHours,
      },
    });
    return result;
  }

  async getDogfoodLaunchStatus(input: unknown = {}): Promise<DropshipDogfoodLaunchStatusResult> {
    const parsed = parseOpsSurfaceInput(
      dogfoodLaunchStatusInputSchema,
      input,
      "DROPSHIP_DOGFOOD_LAUNCH_STATUS_INVALID_INPUT",
    );
    const generatedAt = this.deps.clock.now();
    const staleAfterHours = resolveDogfoodSmokeStaleAfterHours(parsed.staleAfterHours, this.deps.env ?? process.env);
    const [readinessResult, smoke] = await Promise.all([
      this.deps.repository.listDogfoodReadiness({
        platform: parsed.platform,
        search: parsed.search,
        page: 1,
        limit: DOGFOOD_LAUNCH_STATUS_QUERY_LIMIT,
        generatedAt,
      }),
      this.deps.repository.listDogfoodSmokeCandidates({
        platform: parsed.platform,
        search: parsed.search,
        limit: DOGFOOD_LAUNCH_STATUS_QUERY_LIMIT,
        staleAfterHours,
        generatedAt,
      }),
    ]);
    const { launchGateItems, ...publicReadiness } = readinessResult;
    const systemChecks = buildDropshipSystemReadinessChecks(this.deps.env ?? process.env, await this.readStripeRails());
    const launchGateReadinessItems = isDogfoodLaunchStatusScoped(parsed)
      ? publicReadiness.items
      : launchGateItems ?? publicReadiness.items;
    const launchGate = buildDropshipDogfoodLaunchGate({
      summary: publicReadiness.summary,
      items: launchGateReadinessItems,
      systemChecks,
    });
    const readiness: DropshipDogfoodReadinessResult = {
      ...publicReadiness,
      systemChecks,
      launchGate,
    };
    const result = buildDogfoodLaunchStatusResult({
      generatedAt,
      launchGate,
      readiness,
      smoke,
      launchCandidates: buildDogfoodLaunchCandidates(readiness.items, smoke.candidates),
    });
    this.deps.logger.info({
      code: "DROPSHIP_DOGFOOD_LAUNCH_STATUS_VIEWED",
      message: "Dropship dogfood launch status was loaded.",
      context: {
        status: result.status,
        platform: parsed.platform ?? null,
        staleAfterHours,
        readinessTotal: readiness.total,
        smokeTotal: smoke.total,
      },
    });
    return result;
  }
}

function isDogfoodLaunchStatusScoped(input: GetDropshipDogfoodLaunchStatusInput): boolean {
  return input.platform !== undefined || input.search !== undefined;
}

export function buildDropshipDogfoodLaunchGate(input: {
  summary: readonly DropshipDogfoodReadinessSummary[];
  items: readonly DropshipDogfoodReadinessItem[];
  systemChecks: readonly DropshipSystemReadinessCheck[];
}): DropshipDogfoodLaunchGate {
  const readyVendorStoreCount = input.items.filter((item) => item.readinessStatus === "ready").length;
  const warningVendorStoreCount = input.items.filter((item) => item.readinessStatus === "warning").length;
  const blockedVendorStoreCount = input.items.filter((item) => item.readinessStatus === "blocked").length;
  const systemBlocked = input.systemChecks.filter((check) => check.status === "blocked");
  const systemWarnings = input.systemChecks.filter((check) => check.status === "warning");
  const vendorBlockers = input.items.flatMap((item) =>
    item.checks
      .filter((check) => check.status === "blocked")
      .map((check) => ({
        scope: "vendor_store" as const,
        key: check.key,
        label: check.label,
        message: check.message,
        vendorId: item.vendor.vendorId,
        storeConnectionId: item.storeConnection.storeConnectionId,
      })),
  );
  const vendorWarnings = input.items.flatMap((item) =>
    item.checks
      .filter((check) => check.status === "warning")
      .map((check) => ({
        scope: "vendor_store" as const,
        key: check.key,
        label: check.label,
        message: check.message,
        vendorId: item.vendor.vendorId,
        storeConnectionId: item.storeConnection.storeConnectionId,
      })),
  );
  const firstBlockers: DropshipDogfoodLaunchGateBlocker[] = [
    ...systemBlocked.map((check) => ({
      scope: "system" as const,
      key: check.key,
      label: check.label,
      message: check.message,
    })),
    ...vendorBlockers,
  ].slice(0, 10);

  const blockerCount = systemBlocked.length + vendorBlockers.length;
  const warningCount = systemWarnings.length + vendorWarnings.length;
  const status: DropshipDogfoodReadinessStatus = systemBlocked.length > 0 || readyVendorStoreCount === 0
    ? "blocked"
    : warningCount > 0 || blockedVendorStoreCount > 0
      ? "warning"
      : "ready";

  const runbookSteps = buildDogfoodLaunchRunbookSteps({
    readyVendorStoreCount,
    systemBlocked,
    systemWarnings,
    vendorBlockers,
    vendorWarnings,
  });

  return {
    status,
    readyVendorStoreCount,
    warningVendorStoreCount,
    blockedVendorStoreCount,
    systemBlockedCount: systemBlocked.length,
    systemWarningCount: systemWarnings.length,
    blockerCount,
    warningCount,
    message: buildDogfoodLaunchGateMessage({
      status,
      readyVendorStoreCount,
      systemBlockedCount: systemBlocked.length,
      blockedVendorStoreCount,
      warningCount,
    }),
    firstBlockers,
    runbookSteps,
  };
}

function buildDogfoodLaunchStatusResult(input: {
  generatedAt: Date;
  launchGate: DropshipDogfoodLaunchGate;
  readiness: DropshipDogfoodReadinessResult;
  smoke: DropshipDogfoodSmokeResult;
  launchCandidates: DropshipDogfoodLaunchCandidate[];
}): DropshipDogfoodLaunchStatusResult {
  const smokeStatus = summarizeSmokeLaunchStatus(input.smoke);
  const status = summarizeLaunchStatus(input.launchGate.status, smokeStatus, input.launchCandidates);
  const smokeStep = buildDogfoodLaunchSmokeRunbookStep(input.smoke, input.launchCandidates);
  const runbookSteps = smokeStep
    ? [...input.launchGate.runbookSteps, smokeStep]
    : input.launchGate.runbookSteps;

  return {
    generatedAt: input.generatedAt,
    status,
    message: buildDogfoodLaunchStatusMessage({
      status,
      launchGate: input.launchGate,
      smoke: input.smoke,
      launchCandidates: input.launchCandidates,
    }),
    launchCandidates: input.launchCandidates,
    launchGate: input.launchGate,
    readiness: input.readiness,
    smoke: input.smoke,
    runbookSteps,
  };
}

function summarizeSmokeLaunchStatus(smoke: DropshipDogfoodSmokeResult): DropshipDogfoodReadinessStatus {
  if (smoke.readyCandidateCount > 0 && smoke.blockedCandidateCount === 0 && smoke.warningCandidateCount === 0) {
    return "ready";
  }
  if (smoke.blockedCandidateCount > 0) {
    return "blocked";
  }
  return "warning";
}

function summarizeLaunchStatus(
  readinessStatus: DropshipDogfoodReadinessStatus,
  smokeStatus: DropshipDogfoodReadinessStatus,
  launchCandidates: readonly DropshipDogfoodLaunchCandidate[],
): DropshipDogfoodReadinessStatus {
  if (readinessStatus === "blocked") return "blocked";
  if (launchCandidates.length === 0) return "warning";
  if (readinessStatus === "warning" || smokeStatus !== "ready") return "warning";
  return "ready";
}

function buildDogfoodLaunchStatusMessage(input: {
  status: DropshipDogfoodReadinessStatus;
  launchGate: DropshipDogfoodLaunchGate;
  smoke: DropshipDogfoodSmokeResult;
  launchCandidates: readonly DropshipDogfoodLaunchCandidate[];
}): string {
  if (input.launchGate.status === "blocked") {
    return input.launchGate.message;
  }
  if (input.launchCandidates.length === 0) {
    return "No vendor/store row is both readiness-ready and fresh smoke-ready yet.";
  }
  if (input.status === "warning") {
    return `${input.launchCandidates.length} vendor/store row(s) are dogfood-ready; remaining readiness or smoke warnings need review.`;
  }
  return `${input.launchCandidates.length} vendor/store row(s) are dogfood-ready with fresh complete smoke evidence.`;
}

function buildDogfoodLaunchSmokeRunbookStep(
  smoke: DropshipDogfoodSmokeResult,
  launchCandidates: readonly DropshipDogfoodLaunchCandidate[],
): DropshipDogfoodLaunchRunbookStep | null {
  if (launchCandidates.length > 0 && smoke.blockedCandidateCount === 0 && smoke.warningCandidateCount === 0) {
    return {
      key: "confirm_fresh_smoke",
      label: "Confirm fresh smoke evidence",
      status: "ready",
      scope: "ops",
      message: `${launchCandidates.length} vendor/store row(s) have matching readiness and fresh smoke evidence.`,
      action: "Use a ready smoke candidate for internal dogfood and continue monitoring order intake, WMS shipment, and tracking push health.",
      evidence: launchCandidates
        .slice(0, 3)
        .map(formatLaunchCandidateRunbookEvidence),
    };
  }

  const firstCandidate = smoke.candidates[0];
  if (smoke.blockedCandidateCount > 0) {
    return {
      key: "resolve_smoke_handoffs",
      label: "Resolve smoke handoffs",
      status: "warning",
      scope: "ops",
      message: `${smoke.blockedCandidateCount} smoke candidate(s) have blocking handoff evidence.`,
      action: "Fix the blocked smoke stage before treating dogfood as internally launch-ready.",
      evidence: firstCandidate ? formatSmokeStageIssues(firstCandidate) : [smoke.message],
    };
  }

  return {
    key: "complete_fresh_smoke",
    label: "Complete fresh smoke evidence",
    status: "warning",
    scope: "ops",
    message: launchCandidates.length === 0 && smoke.readyCandidateCount > 0
      ? "Fresh smoke evidence exists, but not for a readiness-ready vendor/store row."
      : "No readiness-ready store has fresh complete listing, intake, fulfillment, and tracking proof yet.",
    action: "Use the same readiness-ready vendor/store row for listing, order intake, WMS/ShipStation shipment, and marketplace tracking within the configured freshness window.",
    evidence: firstCandidate ? formatSmokeStageIssues(firstCandidate) : [smoke.message],
  };
}

function buildDogfoodLaunchCandidates(
  readinessItems: readonly DropshipDogfoodReadinessItem[],
  smokeCandidates: readonly DropshipDogfoodSmokeCandidate[],
): DropshipDogfoodLaunchCandidate[] {
  const readyReadinessByStore = new Map<string, DropshipDogfoodReadinessItem>();
  readinessItems.forEach((item) => {
    const key = dogfoodVendorStoreKey(item.vendor.vendorId, item.storeConnection.storeConnectionId);
    if (key && item.readinessStatus === "ready") {
      readyReadinessByStore.set(key, item);
    }
  });

  return smokeCandidates
    .filter((candidate) => candidate.status === "ready")
    .flatMap((candidate) => {
      const key = dogfoodVendorStoreKey(candidate.vendor.vendorId, candidate.storeConnection.storeConnectionId);
      const readiness = key ? readyReadinessByStore.get(key) : undefined;
      if (!readiness) return [];
      return [{
        vendor: readiness.vendor,
        storeConnection: candidate.storeConnection,
        readinessStatus: readiness.readinessStatus,
        smokeStatus: candidate.status,
        lastSmokeActivityAt: candidate.lastActivityAt,
        smokeReferences: candidate.references,
      }];
    });
}

function dogfoodVendorStoreKey(vendorId: number, storeConnectionId: number | null): string | null {
  return storeConnectionId === null ? null : `${vendorId}:${storeConnectionId}`;
}

function formatLaunchCandidateRunbookEvidence(candidate: DropshipDogfoodLaunchCandidate): string {
  const storeLabel = `${candidate.storeConnection.platform} store ${candidate.storeConnection.storeConnectionId}`;
  return `vendor ${candidate.vendor.vendorId}, ${storeLabel}: readiness ${candidate.readinessStatus}; smoke ${candidate.smokeStatus}.`;
}

function formatSmokeStageIssues(candidate: DropshipDogfoodSmokeCandidate): string[] {
  const storeLabel = `${candidate.storeConnection.platform} store ${candidate.storeConnection.storeConnectionId}`;
  const issues = candidate.stages.filter((stage) => stage.status !== "ready");
  if (issues.length === 0) {
    return [`vendor ${candidate.vendor.vendorId}, ${storeLabel}: ${candidate.message}`];
  }
  return issues.slice(0, 4).map((stage) =>
    `vendor ${candidate.vendor.vendorId}, ${storeLabel}: ${stage.label} - ${stage.message}`,
  );
}

function buildDogfoodLaunchRunbookSteps(input: {
  readyVendorStoreCount: number;
  systemBlocked: readonly DropshipSystemReadinessCheck[];
  systemWarnings: readonly DropshipSystemReadinessCheck[];
  vendorBlockers: readonly DropshipDogfoodLaunchGateBlocker[];
  vendorWarnings: readonly DropshipDogfoodLaunchGateBlocker[];
}): DropshipDogfoodLaunchRunbookStep[] {
  const steps: DropshipDogfoodLaunchRunbookStep[] = [];

  if (input.systemBlocked.length > 0) {
    const requiredEnv = Array.from(new Set(input.systemBlocked.flatMap((check) => check.requiredEnv))).slice(0, 8);
    steps.push({
      key: "resolve_system_blockers",
      label: "Resolve system blockers",
      status: "blocked",
      scope: "system",
      message: `${input.systemBlocked.length} system prerequisite(s) must be ready before dogfood.`,
      action: requiredEnv.length > 0
        ? `Set or repair: ${requiredEnv.join(", ")}.`
        : "Repair the blocking system prerequisite(s), then refresh readiness.",
      evidence: input.systemBlocked.slice(0, 5).map(formatSystemRunbookEvidence),
    });
  }

  if (input.readyVendorStoreCount === 0) {
    steps.push({
      key: "prepare_vendor_store",
      label: "Prepare one vendor/store row",
      status: "blocked",
      scope: "vendor_store",
      message: "At least one vendor/store row must be ready before dogfood.",
      action: "Clear the highest-priority readiness blockers in the table, then refresh readiness.",
      evidence: input.vendorBlockers.length > 0
        ? input.vendorBlockers.slice(0, 5).map(formatVendorRunbookEvidence)
        : ["No ready vendor/store row was returned by the readiness query."],
    });
  }

  if (input.systemBlocked.length === 0 && input.readyVendorStoreCount > 0) {
    const remainingIssues = [
      ...input.systemWarnings.map(formatSystemRunbookEvidence),
      ...input.vendorBlockers.map(formatVendorRunbookEvidence),
      ...input.vendorWarnings.map(formatVendorRunbookEvidence),
    ];
    if (remainingIssues.length > 0) {
      steps.push({
        key: "review_remaining_readiness_issues",
        label: "Review remaining readiness issues",
        status: "warning",
        scope: "ops",
        message: `${remainingIssues.length} non-blocking dogfood issue(s) remain outside the ready path.`,
        action: "Proceed only with a ready vendor/store row; keep blocked rows out of dogfood until fixed.",
        evidence: remainingIssues.slice(0, 5),
      });
    }

    steps.push({
      key: "run_live_smoke",
      label: "Run live dogfood smoke",
      status: "ready",
      scope: "ops",
      message: `${input.readyVendorStoreCount} vendor/store row(s) are eligible for dogfood.`,
      action: "Run one selected SKU through listing, order intake, funding, WMS/ShipStation shipment, and marketplace tracking.",
      evidence: [`${input.readyVendorStoreCount} ready vendor/store row(s) found.`],
    });
  }

  return steps;
}

function formatSystemRunbookEvidence(check: DropshipSystemReadinessCheck): string {
  return `${check.label}: ${check.message}`;
}

function formatVendorRunbookEvidence(blocker: DropshipDogfoodLaunchGateBlocker): string {
  const storeLabel = blocker.storeConnectionId === null || blocker.storeConnectionId === undefined
    ? "no store"
    : `store ${blocker.storeConnectionId}`;
  const vendorLabel = blocker.vendorId === undefined ? "unknown vendor" : `vendor ${blocker.vendorId}`;
  return `${vendorLabel}, ${storeLabel}: ${blocker.label} - ${blocker.message}`;
}

function buildDogfoodLaunchGateMessage(input: {
  status: DropshipDogfoodReadinessStatus;
  readyVendorStoreCount: number;
  systemBlockedCount: number;
  blockedVendorStoreCount: number;
  warningCount: number;
}): string {
  if (input.systemBlockedCount > 0) {
    return `${input.systemBlockedCount} system prerequisite(s) block dogfood.`;
  }
  if (input.readyVendorStoreCount === 0) {
    return "No vendor/store row is ready for dogfood.";
  }
  if (input.status === "warning") {
    return `${input.readyVendorStoreCount} vendor/store row(s) ready; ${input.blockedVendorStoreCount} blocked row(s) and ${input.warningCount} warning(s) remain.`;
  }
  return `${input.readyVendorStoreCount} vendor/store row(s) ready for dogfood.`;
}

export function buildDropshipSystemReadinessChecks(
  env: NodeJS.ProcessEnv,
  /** What the Stripe account itself reports; null when it was not read at all. */
  stripeRails: DropshipStripeRailAvailability | null = null,
): DropshipSystemReadinessCheck[] {
  return [
    buildSchedulerCheck(env),
    buildListingPushWorkerCheck(env),
    buildOrderProcessingWorkerCheck(env),
    buildEbayOrderIntakeWorkerCheck(env),
    buildTokenVaultCheck(env),
    buildOAuthStateCheck(env),
    buildEbayOAuthCheck(env),
    buildShopifyOAuthCheck(env),
    buildShopifyWebhookSubscriptionCheck(env),
    buildEmailNotificationCheck(env),
    buildShipStationCredentialsCheck(env),
    buildShipStationWebhookSecurityCheck(env),
    buildWhiteLabelPackagingPolicyCheck(env),
    buildSplitShipmentHandoffCheck(env),
    buildDogfoodSmokeFreshnessCheck(env),
    buildStripeFundingCheck(env, stripeRails),
    buildUsdcBaseFundingCheck(env),
  ];
}

function buildSchedulerCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  if (env.DISABLE_SCHEDULERS === "true") {
    return {
      key: "scheduler_runtime",
      label: "Scheduler runtime",
      status: "blocked",
      message: "DISABLE_SCHEDULERS=true disables dropship background workers.",
      requiredEnv: ["DISABLE_SCHEDULERS must not be true"],
    };
  }

  return {
    key: "scheduler_runtime",
    label: "Scheduler runtime",
    status: "ready",
    message: "Background scheduler runtime is allowed to start dropship workers.",
    requiredEnv: ["DISABLE_SCHEDULERS must not be true"],
  };
}

function buildListingPushWorkerCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  if (env.DISABLE_SCHEDULERS === "true" || env.DROPSHIP_LISTING_PUSH_WORKER_DISABLED === "true") {
    return {
      key: "listing_push_worker",
      label: "Listing push worker",
      status: "blocked",
      message: "Dropship listing pushes will remain queued while the listing push worker is disabled.",
      requiredEnv: ["DROPSHIP_LISTING_PUSH_WORKER_DISABLED must not be true"],
    };
  }

  return {
    key: "listing_push_worker",
    label: "Listing push worker",
    status: "ready",
    message: "Dropship listing push worker is enabled by default.",
    requiredEnv: ["DROPSHIP_LISTING_PUSH_WORKER_DISABLED must not be true"],
  };
}

function buildOrderProcessingWorkerCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  if (env.DISABLE_SCHEDULERS === "true" || env.DROPSHIP_ORDER_PROCESSING_WORKER_DISABLED === "true") {
    return {
      key: "order_processing_worker",
      label: "Order processing worker",
      status: "blocked",
      message: "Dropship order intake will not automatically quote, debit, reserve, or create OMS orders while the order processor is disabled.",
      requiredEnv: ["DROPSHIP_ORDER_PROCESSING_WORKER_ENABLED=true"],
    };
  }
  if (env.DROPSHIP_ORDER_PROCESSING_WORKER_ENABLED !== "true") {
    return {
      key: "order_processing_worker",
      label: "Order processing worker",
      status: "blocked",
      message: "DROPSHIP_ORDER_PROCESSING_WORKER_ENABLED=true is required before dropship order intake is processed automatically.",
      requiredEnv: ["DROPSHIP_ORDER_PROCESSING_WORKER_ENABLED=true"],
    };
  }

  return {
    key: "order_processing_worker",
    label: "Order processing worker",
    status: "ready",
    message: "Dropship order processing worker is enabled.",
    requiredEnv: ["DROPSHIP_ORDER_PROCESSING_WORKER_ENABLED=true"],
  };
}

function buildEbayOrderIntakeWorkerCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  if (env.DISABLE_SCHEDULERS === "true" || env.DROPSHIP_EBAY_ORDER_INTAKE_WORKER_DISABLED === "true") {
    return {
      key: "ebay_order_intake_worker",
      label: "eBay order intake worker",
      status: "blocked",
      message: "Dropship eBay connected stores will not be polled for new paid orders while the eBay intake worker is disabled.",
      requiredEnv: ["DROPSHIP_EBAY_ORDER_INTAKE_WORKER_DISABLED must not be true"],
    };
  }

  return {
    key: "ebay_order_intake_worker",
    label: "eBay order intake worker",
    status: "ready",
    message: "Dropship eBay order intake worker is enabled by default.",
    requiredEnv: ["DROPSHIP_EBAY_ORDER_INTAKE_WORKER_DISABLED must not be true"],
  };
}

function buildTokenVaultCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  const key = env.DROPSHIP_TOKEN_ENCRYPTION_KEY?.trim();
  if (!key) {
    return {
      key: "token_vault",
      label: "Token vault",
      status: "blocked",
      message: "DROPSHIP_TOKEN_ENCRYPTION_KEY is required before vendor store OAuth can persist tokens.",
      requiredEnv: ["DROPSHIP_TOKEN_ENCRYPTION_KEY"],
    };
  }

  if (!isValidTokenEncryptionKey(key)) {
    return {
      key: "token_vault",
      label: "Token vault",
      status: "blocked",
      message: "DROPSHIP_TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes as base64 or hex.",
      requiredEnv: ["DROPSHIP_TOKEN_ENCRYPTION_KEY"],
    };
  }

  return {
    key: "token_vault",
    label: "Token vault",
    status: "ready",
    message: `Store token encryption is configured with key id ${env.DROPSHIP_TOKEN_KEY_ID || "dropship-token-key-v1"}.`,
    requiredEnv: ["DROPSHIP_TOKEN_ENCRYPTION_KEY"],
  };
}

function buildOAuthStateCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  const configured = firstConfiguredEnv(env, [
    "DROPSHIP_STORE_OAUTH_STATE_SECRET",
    "DROPSHIP_AUTH_CHALLENGE_SECRET",
    "SESSION_SECRET",
  ]);
  if (!configured) {
    return {
      key: "oauth_state_signing",
      label: "OAuth state signing",
      status: "blocked",
      message: "Store OAuth state signing requires a secret of at least 32 characters.",
      requiredEnv: ["DROPSHIP_STORE_OAUTH_STATE_SECRET", "DROPSHIP_AUTH_CHALLENGE_SECRET", "SESSION_SECRET"],
    };
  }

  if ((env[configured]?.trim().length ?? 0) < 32) {
    return {
      key: "oauth_state_signing",
      label: "OAuth state signing",
      status: "blocked",
      message: `${configured} is configured but shorter than the 32 character minimum.`,
      requiredEnv: ["DROPSHIP_STORE_OAUTH_STATE_SECRET", "DROPSHIP_AUTH_CHALLENGE_SECRET", "SESSION_SECRET"],
    };
  }

  return {
    key: "oauth_state_signing",
    label: "OAuth state signing",
    status: "ready",
    message: `Store OAuth state signing is configured through ${configured}.`,
    requiredEnv: ["DROPSHIP_STORE_OAUTH_STATE_SECRET", "DROPSHIP_AUTH_CHALLENGE_SECRET", "SESSION_SECRET"],
  };
}

function buildEbayOAuthCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  const requiredEnv = [
    ["DROPSHIP_EBAY_CLIENT_ID", "EBAY_CLIENT_ID"],
    ["DROPSHIP_EBAY_CLIENT_SECRET", "EBAY_CLIENT_SECRET"],
    ["EBAY_VENDOR_RUNAME", "EBAY_RUNAME"],
  ];
  const missing = missingEnvGroups(env, requiredEnv);
  if (missing.length > 0) {
    return {
      key: "ebay_oauth",
      label: "eBay OAuth",
      status: "blocked",
      message: `eBay vendor store OAuth is missing ${missing.join(", ")}.`,
      requiredEnv: formatEnvGroups(requiredEnv),
    };
  }

  return {
    key: "ebay_oauth",
    label: "eBay OAuth",
    status: "ready",
    message: `eBay vendor OAuth is configured for ${env.EBAY_ENVIRONMENT === "sandbox" ? "sandbox" : "production"}.`,
    requiredEnv: formatEnvGroups(requiredEnv),
  };
}

function buildShopifyOAuthCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  const requiredEnv = [
    ["DROPSHIP_SHOPIFY_API_KEY", "SHOPIFY_API_KEY"],
    ["DROPSHIP_SHOPIFY_API_SECRET", "SHOPIFY_API_SECRET"],
  ];
  if (!isDropshipShopifyLaunchEnabled(env)) {
    return {
      key: "shopify_oauth",
      label: "Shopify OAuth",
      status: "not_applicable",
      message: "Shopify store connections are disabled (DROPSHIP_SHOPIFY_ENABLED is not true).",
      requiredEnv: formatEnvGroups(requiredEnv),
    };
  }
  try {
    resolveShopifyVendorOAuthConfig(env);
  } catch (error) {
    if (!(error instanceof DropshipError)) throw error;
    return {
      key: "shopify_oauth",
      label: "Shopify OAuth",
      status: "blocked",
      message: error.message,
      requiredEnv: formatEnvGroups(requiredEnv),
    };
  }

  return {
    key: "shopify_oauth",
    label: "Shopify OAuth",
    status: "ready",
    message: "Shopify vendor OAuth is configured locally. Verify the vendor callback in Shopify before connecting.",
    requiredEnv: formatEnvGroups(requiredEnv),
  };
}

function buildShopifyWebhookSubscriptionCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  const baseUrlConfigured = firstConfiguredEnv(env, [
    "DROPSHIP_SHOPIFY_WEBHOOK_BASE_URL",
    "DROPSHIP_PUBLIC_BASE_URL",
    "DROPSHIP_API_BASE_URL",
    "APP_BASE_URL",
    "PUBLIC_APP_URL",
  ]);
  const requiredEnv = [
    "DROPSHIP_SHOPIFY_WEBHOOK_BASE_URL or DROPSHIP_PUBLIC_BASE_URL or DROPSHIP_API_BASE_URL or APP_BASE_URL or PUBLIC_APP_URL",
    "DROPSHIP_SHOPIFY_WEBHOOK_SECRET or SHOPIFY_WEBHOOK_SECRET or DROPSHIP_SHOPIFY_API_SECRET or SHOPIFY_API_SECRET",
  ];
  if (!isDropshipShopifyLaunchEnabled(env)) {
    return {
      key: "shopify_webhook_subscriptions",
      label: "Shopify webhook subscriptions",
      status: "not_applicable",
      message: "Shopify order intake webhooks are gated off while DROPSHIP_SHOPIFY_ENABLED is not true.",
      requiredEnv,
    };
  }
  if (!baseUrlConfigured) {
    return {
      key: "shopify_webhook_subscriptions",
      label: "Shopify webhook subscriptions",
      status: "blocked",
      message: "Shopify order intake webhook subscriptions require a public HTTPS API base URL.",
      requiredEnv,
    };
  }

  const value = env[baseUrlConfigured]?.trim() ?? "";
  if (!isValidHttpsUrl(value)) {
    return {
      key: "shopify_webhook_subscriptions",
      label: "Shopify webhook subscriptions",
      status: "blocked",
      message: `${baseUrlConfigured} must be a valid HTTPS URL.`,
      requiredEnv,
    };
  }

  const secretConfigured = firstConfiguredEnv(env, [
    "DROPSHIP_SHOPIFY_WEBHOOK_SECRET",
    "SHOPIFY_WEBHOOK_SECRET",
    "DROPSHIP_SHOPIFY_API_SECRET",
    "SHOPIFY_API_SECRET",
  ]);
  if (!secretConfigured) {
    return {
      key: "shopify_webhook_subscriptions",
      label: "Shopify webhook subscriptions",
      status: "blocked",
      message: "Shopify order intake webhooks require an HMAC verification secret.",
      requiredEnv,
    };
  }

  return {
    key: "shopify_webhook_subscriptions",
    label: "Shopify webhook subscriptions",
    status: "ready",
    message: `Shopify order intake webhooks will be registered against ${baseUrlConfigured}; HMAC verification is configured through ${secretConfigured}.`,
    requiredEnv,
  };
}

function buildEmailNotificationCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  const requiredEnv = ["SMTP_HOST", "SMTP_USER", "SMTP_PASS"];
  const missing = missingEnv(env, requiredEnv);
  if (missing.length > 0) {
    return {
      key: "email_notifications",
      label: "Email notifications",
      status: "blocked",
      message: `Dropship email notifications are missing ${missing.join(", ")}.`,
      requiredEnv,
    };
  }

  if (!hasEnv(env, "SMTP_FROM")) {
    return {
      key: "email_notifications",
      label: "Email notifications",
      status: "warning",
      message: "SMTP_FROM is not configured; dropship email notifications will use SMTP_USER as the sender.",
      requiredEnv: [...requiredEnv, "SMTP_FROM recommended"],
    };
  }

  return {
    key: "email_notifications",
    label: "Email notifications",
    status: "ready",
    message: "SMTP email notifications are configured for dropship notifications.",
    requiredEnv: [...requiredEnv, "SMTP_FROM"],
  };
}

function buildShipStationCredentialsCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  const missing = missingEnv(env, ["SHIPSTATION_API_KEY", "SHIPSTATION_API_SECRET"]);
  if (missing.length > 0) {
    return {
      key: "shipstation_credentials",
      label: "ShipStation credentials",
      status: "blocked",
      message: `ShipStation fulfillment handoff is missing ${missing.join(", ")}.`,
      requiredEnv: ["SHIPSTATION_API_KEY", "SHIPSTATION_API_SECRET"],
    };
  }

  return {
    key: "shipstation_credentials",
    label: "ShipStation credentials",
    status: "ready",
    message: "ShipStation API credentials are configured.",
    requiredEnv: ["SHIPSTATION_API_KEY", "SHIPSTATION_API_SECRET"],
  };
}

function buildShipStationWebhookSecurityCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  if (!hasEnv(env, "SHIPSTATION_WEBHOOK_SECRET")) {
    return {
      key: "shipstation_webhook_security",
      label: "ShipStation webhook security",
      status: "blocked",
      message: "SHIPSTATION_WEBHOOK_SECRET is required before ShipStation shipment webhooks can be accepted safely.",
      requiredEnv: ["SHIPSTATION_WEBHOOK_SECRET"],
    };
  }

  return {
    key: "shipstation_webhook_security",
    label: "ShipStation webhook security",
    status: "ready",
    message: "ShipStation webhook verification secret is configured.",
    requiredEnv: ["SHIPSTATION_WEBHOOK_SECRET"],
  };
}

function buildWhiteLabelPackagingPolicyCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  if (env.SHIPPING_PACKAGING_POLICY_REQUIRED?.trim().toLowerCase() === "true") {
    return {
      key: "white_label_packaging_policy",
      label: "Dropship packaging policy",
      status: "ready",
      message: "SHIPPING_PACKAGING_POLICY_REQUIRED=true enforces explicit channel-scoped box suites.",
      requiredEnv: [],
    };
  }

  return {
    key: "white_label_packaging_policy",
    label: "Dropship packaging policy",
    status: "ready",
    message: "Using standard Echelon box selection by default; custom box suites can be configured in Dropship Shipping setup.",
    requiredEnv: [],
  };
}

function buildSplitShipmentHandoffCheck(_env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  return {
    key: "split_shipment_handoff",
    label: "Split-shipment handoff",
    status: "ready",
    message: "WMS shipment creation, WMS-originated ShipStation push, and ShipStation V2 webhook rollups are enabled.",
    requiredEnv: [],
  };
}

function buildDogfoodSmokeFreshnessCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  const rawValue = env.DROPSHIP_DOGFOOD_SMOKE_STALE_AFTER_HOURS?.trim();
  const requiredEnv = [`DROPSHIP_DOGFOOD_SMOKE_STALE_AFTER_HOURS optional 1-${MAX_DOGFOOD_SMOKE_STALE_AFTER_HOURS}`];
  if (!rawValue) {
    return {
      key: "dogfood_smoke_freshness",
      label: "Dogfood smoke freshness",
      status: "ready",
      message: `Dogfood smoke evidence expires after the default ${DEFAULT_DOGFOOD_SMOKE_STALE_AFTER_HOURS} hour window.`,
      requiredEnv,
    };
  }

  const parsed = Number(rawValue);
  if (!isValidDogfoodSmokeStaleAfterHours(parsed)) {
    return {
      key: "dogfood_smoke_freshness",
      label: "Dogfood smoke freshness",
      status: "blocked",
      message: `DROPSHIP_DOGFOOD_SMOKE_STALE_AFTER_HOURS must be a whole number from 1 to ${MAX_DOGFOOD_SMOKE_STALE_AFTER_HOURS}.`,
      requiredEnv,
    };
  }

  return {
    key: "dogfood_smoke_freshness",
    label: "Dogfood smoke freshness",
    status: "ready",
    message: `Dogfood smoke evidence expires after ${parsed} hour(s).`,
    requiredEnv,
  };
}

/**
 * Stripe funding readiness: the environment first, then what the Stripe
 * account will actually accept.
 *
 * Configuration alone was never the whole story. A vendor adding a bank
 * account meets a bare refusal when the account has not enabled ACH, and that
 * fact belongs here rather than in a failed request. Cards are the backstop
 * the whole shortfall waterfall depends on, so a card capability that is not
 * active blocks; ACH only warns, because a card vendor can still trade.
 */
function buildStripeFundingCheck(
  env: NodeJS.ProcessEnv,
  rails: DropshipStripeRailAvailability | null,
): DropshipSystemReadinessCheck {
  const missing = missingEnv(env, ["STRIPE_SECRET_KEY"]);
  const hasWebhookSecret = hasEnv(env, "DROPSHIP_STRIPE_WEBHOOK_SECRET")
    || hasEnv(env, "STRIPE_DROPSHIP_WEBHOOK_SECRET")
    || hasEnv(env, "STRIPE_WEBHOOK_SECRET");
  if (!hasWebhookSecret) {
    missing.push("DROPSHIP_STRIPE_WEBHOOK_SECRET or STRIPE_DROPSHIP_WEBHOOK_SECRET or STRIPE_WEBHOOK_SECRET");
  }
  if (missing.length > 0) {
    return {
      key: "stripe_funding",
      label: "Stripe funding",
      status: "blocked",
      message: `Stripe wallet funding is missing ${missing.join(", ")}.`,
      requiredEnv: ["STRIPE_SECRET_KEY", "DROPSHIP_STRIPE_WEBHOOK_SECRET or STRIPE_DROPSHIP_WEBHOOK_SECRET or STRIPE_WEBHOOK_SECRET"],
    };
  }

  const base = {
    key: "stripe_funding",
    label: "Stripe funding",
    requiredEnv: ["STRIPE_SECRET_KEY", "DROPSHIP_STRIPE_WEBHOOK_SECRET or STRIPE_DROPSHIP_WEBHOOK_SECRET or STRIPE_WEBHOOK_SECRET"],
  };

  // Not read, or not readable: report what this check has always asserted —
  // the configuration — and say the rails are unconfirmed. Deliberately not a
  // warning: a brief Stripe outage must not turn launch readiness amber.
  if (rails === null || rails.outcome !== "read") {
    const reason = rails?.reason ? ` (${rails.reason})` : "";
    return {
      ...base,
      status: "ready",
      message: `Stripe wallet funding and webhook verification are configured. The account's enabled rails could not be confirmed${reason}.`,
    };
  }

  if (rails.cardPayments !== "active") {
    return {
      ...base,
      status: "blocked",
      message: `Card payments are ${describeRailState(rails.cardPayments)} on the Stripe account, so no vendor can add the backup card activation requires. Enable card payments in Stripe.`,
    };
  }

  if (rails.achPayments !== "active") {
    return {
      ...base,
      status: "warning",
      message: `Vendors cannot add a bank account: US bank account ACH payments is ${describeRailState(rails.achPayments)} on the Stripe account. Enable it in Stripe, or vendors must fund by card and pay the card fee.`,
    };
  }

  return {
    ...base,
    status: "ready",
    message: `Stripe wallet funding is configured, and the account has card payments and bank transfers (ACH) enabled.${describeBankBalancePermission(env)}`,
  };
}

/**
 * What asking, or not asking, for the Financial Connections balance permission
 * costs. Not a status of its own: a bank account works either way, and only
 * the pending-bank advance depends on the balance read. Stripe refuses the
 * whole bank link when the permission is requested before the product is
 * registered, which is why it is off unless deliberately turned on.
 */
function describeBankBalancePermission(env: NodeJS.ProcessEnv): string {
  if (env[STRIPE_BANK_BALANCE_PERMISSION_ENV] === "true") {
    return " Bank balances are read at link time, so bank accounts can qualify for the pending-bank advance.";
  }
  return ` Bank balances are not read, so no bank account qualifies for the pending-bank advance. Register for Stripe Financial Connections balances, then set ${STRIPE_BANK_BALANCE_PERMISSION_ENV}=true.`;
}

/** Stripe's capability states, said plainly; an absent capability was never requested. */
function describeRailState(state: DropshipStripeRailState | null): string {
  if (state === null) return "not enabled";
  if (state === "pending") return "pending Stripe review";
  return state;
}

/**
 * USDC deposits (funding design phase 6) are optional and never gate launch.
 * The check reports how far the rail is configured: the watch-only key hands
 * vendors addresses, the node lets the watcher credit deposits, the worker
 * flag runs it. The key's index-0 address for the operator's one-time
 * verification is on the admin custody report, not here.
 */
function buildUsdcBaseFundingCheck(env: NodeJS.ProcessEnv): DropshipSystemReadinessCheck {
  const requiredEnv = ["DROPSHIP_USDC_BASE_XPUB", "DROPSHIP_USDC_BASE_RPC_URL", "DROPSHIP_USDC_WATCHER_ENABLED"];
  const keyConfigured = Boolean(env.DROPSHIP_USDC_BASE_XPUB?.trim());
  const nodeConfigured = Boolean(env.DROPSHIP_USDC_BASE_RPC_URL?.trim());
  const watcherEnabled = env.DROPSHIP_USDC_WATCHER_ENABLED === "true" && env.DROPSHIP_USDC_WATCHER_DISABLED !== "true";
  const base = { key: "usdc_base_funding", label: "USDC on Base (optional)", requiredEnv };
  if (!keyConfigured) {
    return {
      ...base,
      status: "not_applicable",
      message: "USDC deposits are not offered: no account extended public key is configured. Optional; launch readiness is unaffected.",
    };
  }
  if (!nodeConfigured) {
    return {
      ...base,
      status: "warning",
      message: "Vendors are handed USDC deposit addresses, but no Base node is configured: deposits are not credited automatically and must be credited by staff.",
    };
  }
  if (!watcherEnabled) {
    return {
      ...base,
      status: "warning",
      message: "The USDC key and node are configured, but the watcher worker is not enabled: deposits are not credited until DROPSHIP_USDC_WATCHER_ENABLED=true.",
    };
  }
  return {
    ...base,
    status: "ready",
    message: "USDC deposit addresses are handed out and the chain watcher credits deposits automatically.",
  };
}

function resolveDogfoodSmokeStaleAfterHours(inputValue: number | undefined, env: NodeJS.ProcessEnv): number {
  if (inputValue !== undefined) {
    return inputValue;
  }

  const rawValue = env.DROPSHIP_DOGFOOD_SMOKE_STALE_AFTER_HOURS?.trim();
  if (!rawValue) {
    return DEFAULT_DOGFOOD_SMOKE_STALE_AFTER_HOURS;
  }

  const parsed = Number(rawValue);
  if (!isValidDogfoodSmokeStaleAfterHours(parsed)) {
    throw new DropshipError(
      "DROPSHIP_DOGFOOD_SMOKE_INVALID_INPUT",
      "Dogfood smoke freshness configuration is invalid.",
      {
        env: "DROPSHIP_DOGFOOD_SMOKE_STALE_AFTER_HOURS",
        value: rawValue,
        min: 1,
        max: MAX_DOGFOOD_SMOKE_STALE_AFTER_HOURS,
      },
    );
  }

  return parsed;
}

function isValidDogfoodSmokeStaleAfterHours(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= MAX_DOGFOOD_SMOKE_STALE_AFTER_HOURS;
}

function isValidTokenEncryptionKey(rawKey: string): boolean {
  if (/^[0-9a-fA-F]{64}$/.test(rawKey)) {
    return Buffer.from(rawKey, "hex").length === 32;
  }
  try {
    return Buffer.from(rawKey, "base64").length === 32;
  } catch {
    return false;
  }
}

function firstConfiguredEnv(env: NodeJS.ProcessEnv, keys: string[]): string | null {
  return keys.find((key) => hasEnv(env, key)) ?? null;
}

function missingEnv(env: NodeJS.ProcessEnv, keys: string[]): string[] {
  return keys.filter((key) => !hasEnv(env, key));
}

function missingEnvGroups(env: NodeJS.ProcessEnv, groups: string[][]): string[] {
  return groups
    .filter((keys) => !keys.some((key) => hasEnv(env, key)))
    .map(formatEnvGroup);
}

function formatEnvGroups(groups: string[][]): string[] {
  return groups.map(formatEnvGroup);
}

function formatEnvGroup(keys: string[]): string {
  return keys.join(" or ");
}

function hasEnv(env: NodeJS.ProcessEnv, key: string): boolean {
  return Boolean(env[key]?.trim());
}

function isValidHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export function buildDropshipSettingsSections(input: {
  vendorStatus: string;
  entitlementStatus: string;
  storeConnections: DropshipVendorSettingsOverview["storeConnections"];
  wallet: DropshipVendorSettingsOverview["wallet"];
  notificationPreferenceCount: number;
  hasContactEmail: boolean;
}): DropshipOpsSettingsSection[] {
  const storeBlockers = input.storeConnections.length === 0
    ? ["store_connection_required"]
    : input.storeConnections.flatMap((connection) => {
      const blockers: string[] = [];
      if (connection.status !== "connected") blockers.push(`store_${connection.status}`);
      if (connection.setupStatus !== "ready") blockers.push(`setup_${connection.setupStatus}`);
      if (!isLaunchSupportedStorePlatform(connection.platform)) blockers.push(`store_platform_${connection.platform}`);
      if (!connection.hasAccessToken) blockers.push("store_access_token_required");
      if (requiresStoreRefreshTokenForLaunch(connection.platform) && !connection.hasRefreshToken) {
        blockers.push("store_refresh_token_required");
      }
      return blockers;
    });
  const launchReadyStoreCount = input.storeConnections.filter((connection) => connection.launchReady).length;
  const walletBlockers = [
    input.wallet.autoReloadEnabled ? null : "auto_reload_required",
    input.wallet.autoReloadEnabled && !input.wallet.autoReloadFundingMethodReady
      ? "auto_reload_funding_method_required"
      : null,
    input.wallet.availableBalanceCents > 0 || input.wallet.activeStripeFundingMethodCount > 0
      ? null
      : "stripe_funding_method_required",
  ].filter((value): value is string => value !== null);
  const walletReady = walletBlockers.length === 0;
  // Vendor-facing words (the portal's Settings page is the only reader of these sections).
  const walletAttentionSummary = !input.wallet.autoReloadEnabled
    ? "Turn on autopay in Wallet."
    : !input.wallet.autoReloadFundingMethodReady
      ? "Choose a card or bank account for autopay in Wallet."
      : "Add money or a payment method in Wallet.";

  return [
    {
      key: "account",
      label: "Account",
      status: input.vendorStatus === "active" && input.entitlementStatus === "active" ? "ready" : "attention_required",
      comingSoon: false,
      summary: input.vendorStatus === "paused"
        ? "Selling is paused until the wallet is funded."
        : input.entitlementStatus === "active"
          ? "Your .ops membership is active."
          : "Your .ops membership needs attention.",
      blockers: [
        input.vendorStatus === "paused" ? "vendor_paused" : null,
        input.entitlementStatus === "active" ? null : `entitlement_${input.entitlementStatus}`,
      ].filter((value): value is string => value !== null),
    },
    {
      key: "store_connection",
      label: "Store connection",
      status: storeBlockers.length === 0 && launchReadyStoreCount > 0 ? "ready" : "attention_required",
      comingSoon: false,
      summary: buildStoreConnectionSettingsSummary(input.storeConnections, launchReadyStoreCount),
      blockers: storeBlockers,
    },
    {
      key: "wallet_payment",
      label: "Wallet and payment",
      status: walletReady ? "ready" : "attention_required",
      comingSoon: false,
      summary: walletReady
        ? "Your wallet and autopay are set up."
        : walletAttentionSummary,
      blockers: walletBlockers,
    },
    {
      key: "notifications",
      label: "Notifications",
      status: "ready",
      comingSoon: false,
      summary: input.notificationPreferenceCount === 0
        ? "You get our standard alerts. Change them on the Alerts page."
        : `You've changed ${input.notificationPreferenceCount} alert setting${input.notificationPreferenceCount === 1 ? "" : "s"}. Manage them on the Alerts page.`,
      blockers: [],
    },
    {
      key: "api_keys",
      label: "API keys",
      status: "coming_soon",
      comingSoon: true,
      summary: "Coming soon in Phase 2.",
      blockers: [],
    },
    {
      key: "webhooks",
      label: "Webhooks",
      status: "coming_soon",
      comingSoon: true,
      summary: "Coming soon in Phase 2.",
      blockers: [],
    },
    {
      key: "return_contact",
      label: "Return contact",
      status: input.hasContactEmail ? "ready" : "attention_required",
      comingSoon: false,
      summary: input.hasContactEmail ? "Your contact email is set." : "Add a contact email.",
      blockers: input.hasContactEmail ? [] : ["contact_email_required"],
    },
  ];
}

function buildStoreConnectionSettingsSummary(
  storeConnections: DropshipVendorSettingsOverview["storeConnections"],
  launchReadyStoreCount: number,
): string {
  if (storeConnections.length === 0) {
    return "No store connected yet.";
  }
  if (launchReadyStoreCount > 0) {
    return "Your store is connected and ready for orders.";
  }
  return "Reconnect your store so it can take orders.";
}

function requiresStoreRefreshTokenForLaunch(platform: string): boolean {
  return platform === "ebay";
}

function isLaunchSupportedStorePlatform(platform: string): boolean {
  return platform === "ebay" || platform === "shopify";
}

export function makeDropshipOpsSurfaceLogger(): DropshipLogger {
  return createDropshipPlatformLogger("dropship.ops_surface");
}

export const systemDropshipOpsSurfaceClock: DropshipClock = {
  now: () => new Date(),
};

function parseOpsSurfaceInput<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, input: unknown, code: string): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new DropshipError(code, "Dropship ops surface input failed validation.", {
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join("."),
        code: issue.code,
        message: issue.message,
      })),
    });
  }
  return result.data;
}

