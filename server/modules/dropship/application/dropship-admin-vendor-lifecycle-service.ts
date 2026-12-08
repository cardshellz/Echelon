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

const positiveIntSchema = z.number().int().positive();
const idempotencyKeySchema = z.string().trim().min(8).max(200);
const reasonSchema = z.string().trim().min(3).max(500);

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

export const adminResetTestVendorInputSchema = z.object({
  vendorId: positiveIntSchema,
  confirmation: z.literal("RESET"),
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
  actor: dropshipAdminVendorLifecycleActorSchema,
}).strict();

export type ListDropshipAdminVendorsInput = z.infer<typeof listDropshipAdminVendorsInputSchema>;
export type AdminVendorLifecycleMutationInput = z.infer<typeof adminVendorLifecycleMutationInputSchema>;
export type AdminResetTestVendorInput = z.infer<typeof adminResetTestVendorInputSchema>;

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
  connectedStoreCount: number;
  totalStoreCount: number;
  activeListingCount: number;
  selectedVariantCount: number;
  inFlightOrderCount: number;
  openRmaCount: number;
  availableBalanceCents: number;
  pendingBalanceCents: number;
  rewardsBalanceCents: number;
  refundableCashBalanceCents: number;
  autoReloadEnabled: boolean;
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

export interface DropshipAdminVendorLifecycleMutationResult {
  vendor: DropshipAdminVendorSummaryItem;
  idempotentReplay: boolean;
  action: "pause" | "resume" | "suspend" | "close" | "reset_test";
  summary: string;
}

export interface DropshipAdminVendorLifecycleRepository {
  listVendors(input: ListDropshipAdminVendorsInput): Promise<DropshipAdminVendorListResult>;
  pauseVendor(input: AdminVendorLifecycleMutationInput & { now: Date }): Promise<DropshipAdminVendorLifecycleMutationResult>;
  resumeVendor(input: AdminVendorLifecycleMutationInput & { now: Date }): Promise<DropshipAdminVendorLifecycleMutationResult>;
  suspendVendor(input: AdminVendorLifecycleMutationInput & { now: Date }): Promise<DropshipAdminVendorLifecycleMutationResult>;
  closeVendor(input: AdminVendorLifecycleMutationInput & { now: Date }): Promise<DropshipAdminVendorLifecycleMutationResult>;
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
    return this.deps.repository.listVendors(parsed);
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

  async closeVendor(input: unknown): Promise<DropshipAdminVendorLifecycleMutationResult> {
    const parsed = parseOrThrow(adminVendorLifecycleMutationInputSchema, input);
    const result = await this.deps.repository.closeVendor({ ...parsed, now: this.deps.clock.now() });
    this.logMutation(result, parsed.actor.actorId);
    return result;
  }

  async resetTestVendor(input: unknown): Promise<DropshipAdminVendorLifecycleMutationResult> {
    const parsed = parseOrThrow(adminResetTestVendorInputSchema, input);
    const result = await this.deps.repository.resetTestVendor({ ...parsed, now: this.deps.clock.now() });
    this.logMutation(result, parsed.actor.actorId);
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
