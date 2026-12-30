import type { CanonicalClaimDispatchBeforeCommit } from "../application/inventory-availability-dispatch.port";
import { InventoryShipmentRuntimeError } from "../application/inventory-availability-runtime-shipment.service";
import { createTransactionScopedInventoryPublicationService } from "./inventory-availability-runtime-publication.repository";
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
