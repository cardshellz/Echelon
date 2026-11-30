import { z } from "zod";
import { DropshipError } from "../domain/errors";
import type { DropshipClock, DropshipLogger } from "./dropship-ports";
import type { DropshipProvisionVendorRepositoryResult } from "./dropship-vendor-provisioning-service";

const reconcileLifecycleInputSchema = z.object({
  workerId: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(1000).optional(),
}).strict();

const DEFAULT_RECONCILE_LIMIT = 100;

export interface ReconcileDropshipLifecycleInput {
  workerId: string;
  limit?: number;
}

export interface DropshipLifecycleReconciliationResult {
  entitlements: {
    scannedCount: number;
    updatedCount: number;
    graceEnteredCount: number;
    lapsedOrSuspendedCount: number;
    resumedCount: number;
    failedCount: number;
  };
  storeDisconnectGraceExpiredCount: number;
}

export interface DropshipLifecycleVendorListingRepository {
  listMemberIdsForEntitlementReconciliation(input: { limit: number }): Promise<string[]>;
}

export interface DropshipLifecycleVendorProvisioningPort {
  provisionForMember(memberId: string): Promise<DropshipProvisionVendorRepositoryResult>;
}

export interface DropshipLifecycleStoreGraceRepository {
  expireGracePeriodConnections(input: { now: Date; limit: number }): Promise<number>;
}

export interface DropshipLifecycleReconciliationServiceDependencies {
  vendorListing: DropshipLifecycleVendorListingRepository;
  vendorProvisioning: DropshipLifecycleVendorProvisioningPort;
  storeConnections: DropshipLifecycleStoreGraceRepository;
  clock: DropshipClock;
  logger: DropshipLogger;
}

/**
 * Hourly membership-entitlement and store-disconnect-grace reconciliation (`DRP-R03`, `F-08`).
 *
 * Runs before wallet maintenance and standing reconciliation so:
 *  1. Vendors whose `.ops` subscription entered `grace`, `lapsed`, or `suspended`
 *     transition immediately without waiting for a portal login, preventing
 *     auto-reload charges on lapsed accounts and triggering zero-quantity holds
 *     on the same tick.
 *  2. Store connections whose 72h disconnect wind-down (`grace_ends_at <= now`)
 *     has elapsed transition to `disconnected` and purge stored OAuth tokens.
 */
export class DropshipLifecycleReconciliationService {
  constructor(private readonly deps: DropshipLifecycleReconciliationServiceDependencies) {}

  async reconcileLifecycle(input: unknown): Promise<DropshipLifecycleReconciliationResult> {
    const parsed = reconcileLifecycleInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new DropshipError(
        "DROPSHIP_LIFECYCLE_RECONCILE_INVALID_INPUT",
        "Dropship lifecycle reconciliation input is invalid.",
      );
    }

    const limit = parsed.data.limit ?? DEFAULT_RECONCILE_LIMIT;
    const result: DropshipLifecycleReconciliationResult = {
      entitlements: {
        scannedCount: 0,
        updatedCount: 0,
        graceEnteredCount: 0,
        lapsedOrSuspendedCount: 0,
        resumedCount: 0,
        failedCount: 0,
      },
      storeDisconnectGraceExpiredCount: 0,
    };

    const memberIds = await this.deps.vendorListing.listMemberIdsForEntitlementReconciliation({ limit });
    result.entitlements.scannedCount = memberIds.length;

    for (const memberId of memberIds) {
      try {
        const synced = await this.deps.vendorProvisioning.provisionForMember(memberId);
        if (synced.changedFields.length > 0) {
          result.entitlements.updatedCount += 1;
          if (synced.changedFields.includes("status")) {
            if (synced.vendor.status === "paused" && synced.vendor.standingReason === "membership_grace") {
              result.entitlements.graceEnteredCount += 1;
            } else if (synced.vendor.status === "lapsed" || synced.vendor.status === "suspended") {
              result.entitlements.lapsedOrSuspendedCount += 1;
            } else if (synced.vendor.status === "active") {
              result.entitlements.resumedCount += 1;
            }
          }
        }
      } catch (error) {
        result.entitlements.failedCount += 1;
        this.deps.logger.error({
          code: "DROPSHIP_LIFECYCLE_ENTITLEMENT_SYNC_FAILED",
          message: "Hourly .ops membership entitlement reconciliation failed for a vendor.",
          context: {
            workerId: parsed.data.workerId,
            memberId,
            error: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }

    result.storeDisconnectGraceExpiredCount = await this.deps.storeConnections.expireGracePeriodConnections({
      now: this.deps.clock.now(),
      limit,
    });

    if (
      result.entitlements.updatedCount > 0
      || result.entitlements.failedCount > 0
      || result.storeDisconnectGraceExpiredCount > 0
    ) {
      this.deps.logger.info({
        code: "DROPSHIP_LIFECYCLE_RECONCILE_COMPLETED",
        message: "Hourly .ops membership and store disconnect grace reconciliation completed.",
        context: {
          workerId: parsed.data.workerId,
          ...result,
        },
      });
    }

    return result;
  }
}
