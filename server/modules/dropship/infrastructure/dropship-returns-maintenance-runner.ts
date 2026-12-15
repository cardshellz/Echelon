import { buildSchedulerFailureContext } from "../../../infrastructure/scheduler-failure-context";
import { startDropshipWorkerSchedule } from "./dropship-worker-schedule";
import { withAdvisoryLock } from "../../../infrastructure/scheduler-lock";
import { createDropshipWalletMaintenanceServiceFromEnv } from "./dropship-wallet-maintenance.factory";
import { createDropshipNoInspectionWatcherServiceFromEnv } from "./dropship-no-inspection-watcher.factory";
import { createDropshipVendorStandingServiceFromEnv } from "./dropship-vendor-standing.factory";
import { createDropshipListingTierServiceFromEnv } from "./dropship-listing-tier.factory";
import { createDropshipRewardsExpiryServiceFromEnv } from "./dropship-wallet-rewards-expiry.factory";
import { createDropshipLifecycleReconciliationServiceFromEnv } from "./dropship-lifecycle-reconciliation.factory";
import { createDropshipAdminVendorLifecycleServiceFromEnv } from "../interfaces/http/dropship-admin-vendor-lifecycle.routes";
import type { DropshipQueuedWalletSettlementReconcileResult } from "../application/dropship-admin-vendor-lifecycle-service";
import type {
  DropshipLifecycleReconciliationResult,
  ReconcileDropshipLifecycleInput,
} from "../application/dropship-lifecycle-reconciliation-service";
import type {
  DropshipListingTierReconcileResult,
  ReconcileDropshipListingTiersInput,
} from "../application/dropship-listing-tier-service";
import type {
  DropshipWalletMaintenanceResult,
  RunDropshipWalletMaintenanceInput,
} from "../application/dropship-wallet-maintenance-service";
import type {
  DropshipVendorStandingReconcileResult,
  ReconcileDropshipVendorStandingInput,
} from "../application/dropship-vendor-standing-service";
import type { DropshipNoInspectionWatcherResult } from "../application/dropship-no-inspection-watcher-service";
import type {
  DropshipRewardsExpiryResult,
  RunDropshipRewardsExpiryInput,
} from "../application/dropship-wallet-rewards-expiry-service";
import { logger } from "../../../platform/observability/logger";

/**
 * Dropship maintenance runner: an hourly tick covering the jobs that share a
 * schedule.
 *
 *  1. Wallet maintenance: once per vendor per UTC day, top every active
 *     vendor's wallet up to its minimum through the routine auto-reload.
 *     Transient provider failures retry on the next tick. Replaces the
 *     weekly collection sweep (D5), which only collected the negative amount.
 *  2. Vendor standing reconcile: resume any vendor paused for funding whose
 *     wallet is funded again, and retry listing holds or releases that were
 *     deferred when the standing changed. Runs after wallet maintenance so a
 *     top-up that just settled resumes the vendor on the same tick.
 *  3. No-inspection watcher (D3): queue lost-in-transit RMAs for human
 *     review. Idempotent per RMA.
 *  4. Rewards points expiry (funding design phase 7): what is left of each
 *     rewards lot past its date leaves the rewards balance as a ledger row.
 *     Last, so a failure here never holds up the jobs above; nothing above
 *     reads the rewards balance.
 *
 * The worker keeps its historical name and environment variables
 * (`DROPSHIP_RETURNS_MAINTENANCE_*`) so existing deployments do not silently
 * lose the schedule. All jobs follow the existing worker patterns
 * (payment-hold expiration / order-processing): advisory-locked, env-gated,
 * structured logging.
 */

interface WalletMaintenanceRunnerService {
  runMaintenance(input: RunDropshipWalletMaintenanceInput): Promise<DropshipWalletMaintenanceResult>;
}

interface VendorStandingRunnerService {
  reconcileStanding(input: ReconcileDropshipVendorStandingInput): Promise<DropshipVendorStandingReconcileResult>;
}

interface NoInspectionWatcherRunnerService {
  runWatcher(input: { workerId: string; limit?: number }): Promise<DropshipNoInspectionWatcherResult>;
}

interface ListingTierRunnerService {
  reconcileListingTiers(input: ReconcileDropshipListingTiersInput): Promise<DropshipListingTierReconcileResult>;
}

interface RewardsExpiryRunnerService {
  runExpiry(input: RunDropshipRewardsExpiryInput): Promise<DropshipRewardsExpiryResult>;
}

interface LifecycleReconciliationRunnerService {
  reconcileLifecycle(input: ReconcileDropshipLifecycleInput): Promise<DropshipLifecycleReconciliationResult>;
}

interface QueuedWalletSettlementRunnerService {
  reconcileQueuedWalletSettlements(input: unknown): Promise<DropshipQueuedWalletSettlementReconcileResult>;
}

const DROPSHIP_RETURNS_MAINTENANCE_LOCK_ID = 736211;
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // hourly tick; wallet maintenance is once-per-day per vendor, retries ride the tick
const DEFAULT_BATCH_SIZE = 100;

export async function runDropshipReturnsMaintenanceSweep(input: {
  lifecycleReconciliationService?: LifecycleReconciliationRunnerService;
  queuedWalletSettlementService?: QueuedWalletSettlementRunnerService;
  walletMaintenanceService?: WalletMaintenanceRunnerService;
  vendorStandingService?: VendorStandingRunnerService;
  listingTierService?: ListingTierRunnerService;
  noInspectionWatcherService?: NoInspectionWatcherRunnerService;
  rewardsExpiryService?: RewardsExpiryRunnerService;
  batchSize?: number;
  workerId?: string;
} = {}): Promise<{
  lifecycleReconciliation?: DropshipLifecycleReconciliationResult;
  queuedWalletSettlements?: DropshipQueuedWalletSettlementReconcileResult;
  walletMaintenance: DropshipWalletMaintenanceResult;
  vendorStanding: DropshipVendorStandingReconcileResult;
  listingTiers: DropshipListingTierReconcileResult;
  noInspection: DropshipNoInspectionWatcherResult;
  rewardsExpiry: DropshipRewardsExpiryResult;
}> {
  const workerId = input.workerId ?? defaultWorkerId();
  const batchSize = input.batchSize
    ?? envPositiveInteger("DROPSHIP_RETURNS_MAINTENANCE_BATCH_SIZE", DEFAULT_BATCH_SIZE);
  const usesEnvDefaults =
    !input.walletMaintenanceService
    && !input.vendorStandingService
    && !input.listingTierService
    && !input.noInspectionWatcherService
    && !input.rewardsExpiryService;
  const lifecycleReconciliationService = input.lifecycleReconciliationService
    ?? (usesEnvDefaults ? createDropshipLifecycleReconciliationServiceFromEnv() : undefined);
  const queuedWalletSettlementService = input.queuedWalletSettlementService
    ?? (usesEnvDefaults ? createDropshipAdminVendorLifecycleServiceFromEnv() : undefined);
  const walletMaintenanceService = input.walletMaintenanceService
    ?? createDropshipWalletMaintenanceServiceFromEnv();
  const vendorStandingService = input.vendorStandingService
    ?? createDropshipVendorStandingServiceFromEnv();
  const listingTierService = input.listingTierService
    ?? createDropshipListingTierServiceFromEnv();
  const noInspectionWatcherService = input.noInspectionWatcherService
    ?? createDropshipNoInspectionWatcherServiceFromEnv();
  const rewardsExpiryService = input.rewardsExpiryService
    ?? createDropshipRewardsExpiryServiceFromEnv();

  const lifecycleReconciliation = lifecycleReconciliationService
    ? await lifecycleReconciliationService.reconcileLifecycle({
        workerId,
        limit: batchSize,
      })
    : undefined;

  const walletMaintenance = await walletMaintenanceService.runMaintenance({
    workerId,
    limit: batchSize,
  });
  const vendorStanding = await vendorStandingService.reconcileStanding({
    workerId,
    limit: batchSize,
  });
  // After the wallet and standing passes, so a top-up that settled or a resume
  // on this tick is reflected in which tiers are on sale.
  const listingTiers = await listingTierService.reconcileListingTiers({
    workerId,
    limit: batchSize,
  });
  const noInspection = await noInspectionWatcherService.runWatcher({
    workerId,
    limit: batchSize,
  });
  const rewardsExpiry = await rewardsExpiryService.runExpiry({
    workerId,
    limit: batchSize,
  });
  const queuedWalletSettlements = queuedWalletSettlementService
    ? await queuedWalletSettlementService.reconcileQueuedWalletSettlements({
        limit: batchSize,
        includePreExpiryInactiveAchSweep: true,
        actor: { actorType: "system", actorId: workerId },
      })
    : undefined;
  return {
    ...(lifecycleReconciliation ? { lifecycleReconciliation } : {}),
    ...(queuedWalletSettlements ? { queuedWalletSettlements } : {}),
    walletMaintenance,
    vendorStanding,
    listingTiers,
    noInspection,
    rewardsExpiry,
  };
}

export function isDropshipReturnsMaintenanceWorkerEnabled(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  if (environment.DISABLE_SCHEDULERS === "true") return false;
  if (environment.DROPSHIP_RETURNS_MAINTENANCE_WORKER_DISABLED === "true") return false;
  const configured = environment.DROPSHIP_RETURNS_MAINTENANCE_WORKER_ENABLED;
  if (configured === "false") return false;
  if (configured === "true") return true;
  return environment.NODE_ENV === "production" && configured === undefined;
}

export function startDropshipReturnsMaintenanceWorker(): void {
  if (!isDropshipReturnsMaintenanceWorkerEnabled(process.env)) {
    return;
  }

  const intervalMs = envPositiveInteger(
    "DROPSHIP_RETURNS_MAINTENANCE_WORKER_INTERVAL_MS",
    DEFAULT_INTERVAL_MS,
  );
  const runLockedSweep = async () => {
    try {
      await withAdvisoryLock(DROPSHIP_RETURNS_MAINTENANCE_LOCK_ID, async () => {
        const result = await runDropshipReturnsMaintenanceSweep();
        const wallet = result.walletMaintenance;
        const standing = result.vendorStanding;
        if (
          wallet.reloadedCount > 0
          || wallet.retryPendingCount > 0
          || wallet.attentionCount > 0
          || wallet.declinedCount > 0
          || wallet.failedCount > 0
          || standing.restore.scannedCount > 0
          || standing.listingHolds.scannedCount > 0
          || result.listingTiers.changedCount > 0
          || result.listingTiers.deferredCount > 0
          || result.listingTiers.failedCount > 0
          || result.noInspection.queuedCount > 0
          || result.rewardsExpiry.expiredLotCount > 0
          || result.rewardsExpiry.failedCount > 0
        ) {
          logger.info("DROPSHIP_RETURNS_MAINTENANCE_SWEEP_COMPLETED", { code: "DROPSHIP_RETURNS_MAINTENANCE_SWEEP_COMPLETED", message: "Dropship maintenance sweep completed.", context: {
              walletMaintenance: {
                runDate: wallet.runDate,
                scannedCount: wallet.scannedCount,
                reloadedCount: wallet.reloadedCount,
                notNeededCount: wallet.notNeededCount,
                retryPendingCount: wallet.retryPendingCount,
                attentionCount: wallet.attentionCount,
                declinedCount: wallet.declinedCount,
                failedCount: wallet.failedCount,
                replayedCount: wallet.replayedCount,
              },
              vendorStanding: standing,
              listingTiers: result.listingTiers,
              noInspection: {
                scannedCount: result.noInspection.scannedCount,
                queuedCount: result.noInspection.queuedCount,
                skippedCount: result.noInspection.skippedCount,
              },
              rewardsExpiry: result.rewardsExpiry,
            } });
        }
      });
    } catch (error) {
      logger.error("DROPSHIP_RETURNS_MAINTENANCE_SWEEP_FAILED", { code: "DROPSHIP_RETURNS_MAINTENANCE_SWEEP_FAILED", message: "Dropship maintenance sweep failed.", context: buildSchedulerFailureContext(error) });
    }
  };

  const { initialDelayMs } = startDropshipWorkerSchedule({
    name: "returnsMaintenance",
    intervalMs,
    run: runLockedSweep,
  });
  logger.info("DROPSHIP_RETURNS_MAINTENANCE_WORKER_STARTED", { code: "DROPSHIP_RETURNS_MAINTENANCE_WORKER_STARTED", message: "Dropship maintenance worker started.", context: { intervalMs, initialDelayMs, schedulingMode: "completion_delayed_non_overlapping" } });
}

function defaultWorkerId(): string {
  return `dropship-returns-maintenance-${process.pid}`;
}

function envPositiveInteger(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
