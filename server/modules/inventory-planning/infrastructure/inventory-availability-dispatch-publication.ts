import { createHash } from "node:crypto";
import { canonicalJson } from "@shared/utils/canonical-json";
import { logger } from "../../../platform/observability/logger";
import type { CanonicalClaimDispatchBeforeCommit } from "../application/inventory-availability-dispatch.port";
import { InventoryShipmentRuntimeError } from "../application/inventory-availability-runtime-shipment.service";
import { createTransactionScopedInventoryPublicationService, PostgresTransactionScopedInventoryPublicationExecutor } from "./inventory-availability-runtime-publication.repository";
import { AuthorityAwareInventoryPublicationService } from "../application/inventory-availability-runtime-publication.service";
import type { InventoryChannelExposureRuntimePlan } from "@shared/types/inventory-channel-exposure";
import type { OperationalShipmentBeforeCommit } from "../../inventory/operational-shipment-dispatch.port.api";
import type { InventoryAvailabilityTransactionQueryClient } from "../application/inventory-availability-transaction-query.port";
import { markPublicationProductChanged } from "./publication-product-change";

/** Durable desired quantities are committed with custody, never sent to a provider here. */
export const publishCanonicalDispatchInsideTransaction: CanonicalClaimDispatchBeforeCommit = async ({ client, receipt }) => {
  await publishShipmentProduct(client, receipt.plan.command.productVariantId, "canonical_claim_dispatch");
};

// Historical cleanup is not authorization to change the provider's inventory.
// Use the ordinary planner and its per-target locks, then refuse the complete
// owning transaction if it would create publication or selection work.
export const publishReviewedHistoricalDispatchInsideTransaction: CanonicalClaimDispatchBeforeCommit = async ({ client, receipt }) => {
  await publishShipmentProduct(client, receipt.plan.command.productVariantId, "canonical_claim_dispatch", true);
};

/**
 * Explicit historical custody-only policy. The ordinary publication owner
 * independently projects every current target before and after the inventory
 * transition in the SAME SERIALIZABLE transaction. This is not authorization
 * to ignore a changed quantity, listing, or blocked target. A pre-existing
 * publication defect is unchanged here and remains that owner's obligation.
 * No enqueue callback or mark-selection-work path is used in either dry run.
 */
export async function prepareHistoricalCustodyPublicationFence(
  client: InventoryAvailabilityTransactionQueryClient,
  productVariantId: number,
  sourceShipmentItemId?: number,
  operation: "picked_custody" | "shipment_projection" = "picked_custody",
): Promise<() => Promise<void>> {
  const variants = await client.query("SELECT product_id FROM catalog.product_variants WHERE id=$1", [productVariantId]);
  const productId: unknown = variants.rows[0]?.product_id;
  if (variants.rows.length !== 1 || typeof productId !== "number" || !Number.isSafeInteger(productId) || productId <= 0) {
    throw new InventoryShipmentRuntimeError("CLAIM_DISPATCH_PUBLICATION_PRODUCT_INVALID",
      "Historical custody requires the exact catalog product identity.");
  }
  async function readProjection() {
    // Capture the planner's complete target/row evidence, not just the
    // filtered publishable intents. A blocked row's ATP must not disappear
    // from the equality proof. Forbid enqueue even inside this dry-run path.
    let fullPlan: InventoryChannelExposureRuntimePlan | undefined;
    const executor = new PostgresTransactionScopedInventoryPublicationExecutor(client);
    const service = new AuthorityAwareInventoryPublicationService({
      execute: work => executor.execute(context => work({
        ...context,
        planProduct: async (...args) => {
          const plan = await context.planProduct(...args);
          fullPlan = plan;
          return plan;
        },
        enqueueFullPublications: async () => {
          throw new InventoryShipmentRuntimeError("HISTORICAL_DISPATCH_PUBLICATION_WORK_REQUIRED",
            "Custody-only projection cannot enqueue publication.");
        },
      })),
    });
    const routed = await service.publishProduct({
      productId: productId as number, dryRun: true, triggeredBy: "reviewed_historical_custody_only", blockedTargets: "isolate",
    }, async () => {
      throw new InventoryShipmentRuntimeError("CLAIM_DISPATCH_PUBLICATION_AUTHORITY_INVALID",
        "Historical custody cannot use legacy publication authority.");
    });
    if (routed.authority !== "canonical") {
      throw new InventoryShipmentRuntimeError("CLAIM_DISPATCH_PUBLICATION_AUTHORITY_INVALID",
        "Historical custody requires canonical publication authority.");
    }
    const { authorityRevision, activationRunId, rows, blockedTargets, enqueuedRows } = routed.publication;
    if (enqueuedRows !== 0) {
      throw new InventoryShipmentRuntimeError("HISTORICAL_DISPATCH_PUBLICATION_WORK_REQUIRED",
        "A historical custody-only dry run must not enqueue publication.");
    }
    // Complete semantic projection: all desired row identities, quantities,
    // destinations and blockers, and all withheld target/variant scopes.
    // Canonical JSON preserves array ordering, so any unstable ordering fails
    // closed rather than silently treating a different plan as equivalent.
    const planned = fullPlan as InventoryChannelExposureRuntimePlan | undefined;
    if (!planned || planned.authority !== "canonical" || planned.activationRunId !== activationRunId
      || planned.productId !== productId || planned.providerWriteAttempted || planned.outboxEnqueued) {
      throw new InventoryShipmentRuntimeError("HISTORICAL_DISPATCH_PUBLICATION_WORK_REQUIRED",
        "Complete canonical exposure evidence is required.");
    }
    const projection = canonicalJson({ authorityRevision, activationRunId,
      // Snapshot fingerprints/times can legitimately change with picked
      // custody. Compare every target's semantic ATP/policy/mapping evidence
      // and every selected/blocked outgoing row instead.
      fullTargets: planned.targets, rows, blockedTargets: blockedTargets ?? [] });
    // Independently prove no outbox or selection work was created/changed by
    // the custody owner, including triggers. Hash only scoped product rows.
    const durable = await client.query(`SELECT
      (SELECT md5(COALESCE(string_agg(md5(to_jsonb(o)::text),',' ORDER BY o.id),''))
       FROM inventory.inventory_publication_outbox o JOIN catalog.product_variants v ON v.id=o.product_variant_id
       WHERE v.product_id=$1) AS outbox_hash,
      (SELECT md5(to_jsonb(w)::text) FROM inventory.publication_selection_work w WHERE w.product_id=$1) AS selection_hash`, [productId]);
    return { projection, durable: canonicalJson(durable.rows), rowCount: rows.length, blockedCount: blockedTargets?.length ?? 0 };
  }
  const before = await readProjection();
  return async () => {
    const after = await readProjection();
    if (before.projection !== after.projection || before.durable !== after.durable) {
      throw new InventoryShipmentRuntimeError("HISTORICAL_DISPATCH_EXPOSURE_CHANGED",
        "Historical custody is not publication-neutral; the complete transaction must roll back.");
    }
    logger.info(operation === "shipment_projection" ? "historical_shipment_projection_publication_unchanged" : "historical_dispatch_custody_publication_unchanged", {
      productId, productVariantId, sourceShipmentItemId: sourceShipmentItemId ?? null,
      plannedRows: after.rowCount, blockedTargets: after.blockedCount,
      projectionHash: createHash("sha256").update(after.projection).digest("hex"),
      durableWorkHash: createHash("sha256").update(after.durable).digest("hex"),
      enqueuedRows: 0, transactionState: "pending_commit",
    });
  };
}
export const publishOperationalShipmentInsideTransaction: OperationalShipmentBeforeCommit = async ({ client, request }) => {
  await publishShipmentProduct(client, request.productVariantId, "canonical_operational_dispatch");
};

async function publishShipmentProduct(client: InventoryAvailabilityTransactionQueryClient, productVariantId: number, triggeredBy: string, requireNoNewProviderWork = false): Promise<void> {
  const variants = await client.query(
    "SELECT product_id FROM catalog.product_variants WHERE id = $1",
    [productVariantId],
  );
  const productId: unknown = variants.rows[0]?.product_id;
  if (variants.rows.length !== 1 || typeof productId !== "number" || !Number.isSafeInteger(productId) || productId <= 0) {
    throw new InventoryShipmentRuntimeError("CLAIM_DISPATCH_PUBLICATION_PRODUCT_INVALID",
      "Dispatch publication requires the exact catalog product identity.");
  }
  // Shipment custody must never fail because one channel listing is broken.
  // Safe destinations still commit their desired quantity with custody; an
  // unsafe one is skipped and handed to the durable publication work row, which
  // records it for review and replans when its listing data changes.
  const routed = await createTransactionScopedInventoryPublicationService(client).publishProduct({
    productId, dryRun: false, triggeredBy, blockedTargets: "isolate",
  }, async () => {
    throw new InventoryShipmentRuntimeError("CLAIM_DISPATCH_PUBLICATION_AUTHORITY_INVALID",
      "Canonical dispatch cannot publish through legacy authority.");
  });
  if (requireNoNewProviderWork && routed.authority === "canonical" &&
      (routed.publication.enqueuedRows > 0 || (routed.publication.blockedTargets?.length ?? 0) > 0)) {
    throw new InventoryShipmentRuntimeError("HISTORICAL_DISPATCH_PUBLICATION_WORK_REQUIRED",
      "Historical settlement would create or supersede provider publication work or require selection review. Reconcile publication separately before retrying this settlement.");
  }
  if (routed.authority === "canonical" && (routed.publication.blockedTargets?.length ?? 0) > 0) {
    await markPublicationProductChanged(client, productId);
  }
}
