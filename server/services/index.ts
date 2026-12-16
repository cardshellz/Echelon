import { randomUUID as newShippingStatusToken } from "node:crypto";
import { createSavedLabelStatusSource } from "../modules/shipping/package-history-and-delivery.api";
import { PostgresSalesChannelDeliveryEvidenceStore } from "../modules/shipping/package-history-and-delivery.api";
import { ShopifyCustomerReturnSnapshotReader } from "../modules/returns/shopify-snapshot-reader.api";
import { PostgresSavedLabelStatusStore } from "../modules/shipping/package-history-and-delivery.api";
import { SavedLabelStatusWorker } from "../modules/shipping/package-history-and-delivery.api";
import { createReservedInventoryTransferOwner } from "../modules/inventory-planning/infrastructure/reserved-inventory-transfer.repository";
import { createPackageReconciliationService } from "./package-reconciliation";
/**
 * Service wiring module for Echelon WMS.
 *
 * Creates all service instances with their dependencies injected and
 * exports them as a single object.  Import this module once in your
 * server entry point to get a fully-wired service container.
 *
 * ```ts
 * import { db } from "./db";
 * import { createServices } from "./services";
 *
 * const services = createServices(db);
 * await services.inventoryCore.receiveInventory({ ... });
 * await services.atp.getAtpPerVariant(productId);
 * ```
 *
 * Dependency graph:
 *   inventory-core (foundation — no deps)
 *     ├── inventory-atp   (read-only, depends on core indirectly via DB)
 *     ├── channel-sync     (depends on atp)
 *     ├── break-assembly   (depends on core)
 *     ├── reservation      (depends on core + channelSync)
 *     ├── replenishment    (depends on core)
 *     ├── picking           (depends on core + replenishment + storage)
 *     └── returns          (depends on core)
 */

import { createListingPublicationService } from "../listing-publication.composition";
import { VerifiedListingStockService } from "../modules/inventory-planning/application/verified-listing-stock.service";
import { WalmartStockConnectionService } from "../modules/channels/adapters/walmart/walmart-stock-connection.service";
import { createWalmartStockLinkAdapter } from "../modules/channels/adapters/walmart/walmart-stock-link.adapter";
import { createWalmartStockLinkSource, createWalmartStockLinkWriter } from "../modules/channels/infrastructure/walmart-stock-link-source";
import { createChannelEbayStockLinkAdapter } from "../modules/channels/adapters/ebay/ebay-stock-link.adapter";
import { createChannelEbayStockLinkSource, createChannelEbayStockLinkWriter } from "../modules/channels/infrastructure/ebay-stock-link-source";
import { requestStockLinkChecks } from "../modules/inventory-planning/quantity-publication.api";
import { createListingUpdateService } from "../listing-update.composition";
import { InventoryPublicationInitialScopeService } from "../modules/inventory-planning/application/inventory-publication-initial-scope.service";
import { PostgresInitialPublicationScopeStore } from "../modules/inventory-planning/infrastructure/inventory-publication-initial-scope.repository";
import { PostgresVerifiedListingStockStore } from "../modules/inventory-planning/infrastructure/verified-listing-stock.repository";
import {
  InventoryUseCases,
  createInventoryLotService,
  createCOGSService,
  createRecipeCapacityService,
  createBreakAssemblyService,
  createBuildUseCases,
  createReplenishmentService,
  createCycleCountService,
  createInventoryAlertService,
  type InventoryCore,
  type InventorySourceContract,
} from "../modules/inventory";
import type { DrizzleDb } from "../db";
import {
  createRecipeBuildPromiseService,
  type RecipeBuildPromiseService,
} from "../modules/wms/assembly-and-packing.api";
import { createChannelSyncService } from "../modules/channels/application/sync.service";
import { createReturnsService } from "../modules/orders/runtime-services.api";
import { createFulfillmentRouterService } from "../modules/orders/runtime-services.api";
import { createSLAMonitorService } from "../modules/orders/runtime-services.api";
import { ManualInventoryTransferService } from "../modules/inventory/application/manual-inventory-transfer.service";
import { InterwarehouseTransferService } from "../modules/inventory/application/interwarehouse-transfer.service";
import { SupplierReturnFollowupService } from "../modules/inventory/application/supplier-return-followup.service";
import { createPickingService } from "../modules/orders/runtime-services.api";
import { createPickCorrectionService } from "../modules/orders/runtime-services.api";
import { AssemblyExecutionService } from "../modules/warehouse/work/application/assembly-execution.service";
import { AssemblyPackingService } from "../modules/warehouse/work/application/assembly-packing.service";
import { AssemblyPackageReviewService } from "../modules/warehouse/work/application/assembly-package-review.service";
import { AssemblyPackingRepository } from "../modules/warehouse/work/infrastructure/assembly-packing.repository";
import { createOrderCombiningService } from "../modules/orders/runtime-services.api";
import { createOperationsDashboardService } from "../modules/orders/runtime-services.api";
import {
  createPutawayService,
  createReceiptReversalService,
  createReceiveValidationService,
  createReceivingService,
} from "../modules/procurement/runtime-services.api";
import { createProductImportService } from "../modules/catalog/application/product-import.service";
import { createChannelProductPushService } from "../modules/channels/application/product-push.service";
import { createSyncSettingsService } from "../modules/channels/application/sync-settings.service";
import { InventoryPublicationWorkCoordinator } from "../modules/inventory-planning/application/inventory-publication-work-coordinator.service";
import { createBinAssignmentService } from "../modules/warehouse/bin-assignment.api";
import {
  CostReportingRepository,
  createCostReportingService,
  createPurchasingService,
  createShipmentTrackingService,
  createVendorService,
  reconcileApprovedInvoiceVarianceForPurchaseOrderLineInTransaction,
  recordReceivingReconciliationFailure,
  recordReceiveValidationWarnings,
} from "../modules/procurement/runtime-services.api";
import {
  createDrizzleRecommendationPoHandoffRepository,
  createRecommendationPoHandoffService,
} from "../modules/procurement/planning-and-pipeline-jobs.api";
import {
  createOmsService,
  WmsSyncService,
  PostgresChannelOrderObservationWriter,
} from "../modules/oms/channel-order-intake.api";
import {
  createFulfillmentPushService,
  createShopifyLabelLifecycleRepository,
  createShopifyLabelLifecycleService,
  createChannelFulfillmentAuthorityRepository,
  createChannelFulfillmentReviewRetryRepository,
  createChannelFulfillmentReviewRetryService,
  createChannelFulfillmentReceiptRetryRepository,
  createChannelFulfillmentReceiptRetryService,
  createChannelFulfillmentProjector,
  createChannelFulfillmentAuthorityService,
  createCompatibilityChannelFulfillmentProviderExecutor,
  createChannelFulfillmentIngressRepository,
  createChannelFulfillmentIngressService,
} from "../modules/oms/channel-fulfillment-authority.api";
import { markShipmentCancelled } from "../modules/orders/shipment-rollup-and-context.api";
import { withAdvisoryLock } from "../infrastructure/scheduler-lock";
import { envFlagEnabled, getSchedulerDisableReason } from "../infrastructure/scheduler-config";
import type { Pool } from "pg";
import {
  createShipStationService,
  createShipStationLabelReconciliationService,
  createShipStationLabelReconciliationRepository,
  createShipStationPhysicalRecoveryService,
} from "../modules/oms/shipstation-execution.api";
import { createShipStationRelatedLabelReader } from "../modules/shipping/shipstation-provider-reconciliation.api";
import { createShipStationEngine } from "../modules/shipping";
import { createDrizzleCarrierTrackingRepository } from "../modules/shipping/carrier-tracking-and-dispatch.api";
import {
  CarrierTrackingService,
  makeCarrierTrackingLogger,
  systemCarrierTrackingClock,
} from "../modules/shipping/carrier-tracking-and-dispatch.api";
import { createPackageAllocationLabelCommercialWorkflow } from "./package-allocation-label-commercial-workflow";
import {
  PackageAllocationLabelCommercialFulfillmentService,
} from "../modules/shipping/package-allocation-authority.api";
import {
  createPackageAllocationLabelCommercialReviewRepository,
} from "../modules/shipping/package-allocation-authority.api";
import {
  CarrierDispatchAuthorityError,
  type CarrierDispatchAuthority,
} from "../modules/shipping/carrier-tracking-and-dispatch.api";
import { createShipStationTrackingEventsClient } from "../modules/shipping/shipstation-tracking-transport.api";
import { createShipStationPhysicalRecoveryClient } from "../modules/shipping/shipstation-provider-reconciliation.api";
import { createDefaultShopifyAdminClient } from "../modules/shopify/admin-gql-client.api";
import { ChannelIdentityService } from "../modules/channels/application/channel-identity.service";
import { createShopifyStockLinkAdapter, createShopifyStockLinkSource } from "../modules/channels/shopify-stock-link-source.api";
import { createStockLinkService } from "../modules/inventory-planning/infrastructure/stock-link.factory";
import { randomUUID } from "node:crypto";
import { ProductSyncWorkflowService } from "../modules/inventory-planning/application/product-sync-workflow.service";
import { PostgresProductSyncWorkflowStore } from "../modules/inventory-planning/infrastructure/product-sync-workflow.repository";
import { InventoryProductSyncService } from "../modules/inventory-planning/application/inventory-product-sync.service";
import { PostgresInventoryProductSyncStore } from "../modules/inventory-planning/infrastructure/inventory-product-sync.repository";
import { stockLinkRunnerDisableReason } from "../modules/inventory-planning/infrastructure/stock-link-runner-switch";
import { createChannelFulfillmentProviderClients, createFulfillmentEbayAuth } from "../modules/channels/application/channel-fulfillment-provider-clients.service";
import { SyncRecoveryService } from "../modules/sync/sync-recovery.api";
import { catalogStorage } from "../modules/catalog";
import { warehouseStorage } from "../modules/warehouse";
import { inventoryStorage } from "../modules/inventory";
import { ordersStorage } from "../modules/orders";
import { channelsStorage } from "../modules/channels";
import { procurementStorage } from "../modules/procurement";
import { identityStorage } from "../modules/identity";
import { createAllocationEngine } from "../modules/channels/application/allocation-engine.service";
import { describeAllocationFailure } from "../modules/channels/domain/allocation-engine.errors";
import { logger as platformLogger } from "../platform/observability/logger";
import { createSourceLockService } from "../modules/channels/application/source-lock.service";
import { createShopifyAdapter } from "../modules/channels/adapters/shopify.adapter";
import { WalmartChannelService } from "../modules/channels/adapters/walmart/walmart-channel.service";
import { PostgresListingLifecycleRepository } from "../modules/marketplace-listings/infrastructure/pg-listing-lifecycle.repository";
import { createListingLifecycleService } from "../listing-lifecycle.composition";
import { assertArchivedMemberPublicationAllowed } from "../modules/marketplace-listings/infrastructure/pg-listing-member-lifecycle.repository";
import { WalmartCatalogAdapter } from "../modules/channels/adapters/walmart/walmart-catalog.adapter";
import { ChannelCatalogService } from "../modules/channels/application/channel-catalog.service";
import { PostgresChannelCatalogRepository } from "../modules/channels/infrastructure/channel-catalog.repository";
import { ChannelIdentityError } from "../modules/channels/domain/channel-identity.domain";
import { WalmartConnectionRepository } from "../modules/channels/adapters/walmart/walmart-connection.repository";
import { WalmartAdapter } from "../modules/channels/adapters/walmart/walmart.adapter";
import { WalmartOrderPollService } from "../modules/channels/adapters/walmart/walmart-order-poll.service";
import { PostgresInventoryPublicationSupplyReader } from "../modules/inventory-planning/infrastructure/inventory-publication-supply-read.repository";
import { createWalmartFulfillmentExecutor } from "../modules/channels/adapters/walmart/walmart-fulfillment";
import { AesGcmFulfillmentProviderCredentialCipher } from "../modules/shipping-engine/fulfillment-routing-and-connections.api";
import { createEbayAdapter } from "../modules/channels/adapters/ebay.adapter";
import { ChannelEbayListingPhotoResolver } from "../modules/channels/application/ebay-listing-photos.service";
import { createCatalogPublicImageUrl } from "../modules/catalog/domain/catalog-public-image";
import { ChannelAdapterRegistry } from "../modules/channels/domain/channel-adapter.interface";
import { ChannelInventoryPublicationTransportAdapter } from "../modules/channels/infrastructure/channel-inventory-publication-transport.adapter";
import {
  ChannelShippingCapabilityRegistry,
  MANUAL_CHANNEL_SHIPPING_CAPABILITY_DECLARATION,
} from "../modules/channels/application/channel-shipping-capability.registry";
import { createEchelonSyncOrchestrator } from "../modules/channels/application/echelon-sync-orchestrator.service";
import { PostgresChannelQuantityPublicationCatchupRepository } from "../modules/channels/infrastructure/channel-quantity-publication-catchup.repository";
import { createVariantAvailabilitySyncService } from "../modules/channels/application/variant-availability-sync.service";
import { InventoryPublicationOutboxService } from "../modules/inventory-planning/application/inventory-publication-outbox.service";
import { PostgresInventoryPublicationOutboxRepository } from "../modules/inventory-planning/infrastructure/inventory-publication-outbox.repository";
import { PostgresPublicationSelectionWork } from "../modules/inventory-planning/infrastructure/publication-selection-work.repository";
import { markPublicationProductsChanged } from "../modules/inventory-planning/infrastructure/publication-product-change";
import { withChannelQuantityUpdates } from "../modules/inventory-planning/application/order-claim-channel-quantity";
import { PostgresOrderClaimVariantReader } from "../modules/inventory-planning/infrastructure/order-claim-variant.reader";
import { quantityPublicationAdmission, createQuantityPublicationCatchupService } from "../modules/inventory-planning/infrastructure/quantity-publication-runtime";
import { EbayPublicationReconciliationService, ebayPublicationReconciliationRepository } from "../modules/inventory-planning/quantity-publication.api";
import { refreshRecoveredEbayListing } from "../modules/channels/ebay-listing-sync.api";
import { InventoryPublicationReadbackService } from "../modules/inventory-planning/application/inventory-publication-readback.service";
import { PostgresInventoryPublicationReadbackRepository } from "../modules/inventory-planning/infrastructure/inventory-publication-readback.repository";
import { InventoryPublicationTransportRegistry } from "../modules/inventory-planning/application/inventory-publication-transport";
import {
  PgDropshipInventoryPublicationDestinationReader,
  createDropshipEbayStockLinkAdapter,
  createDropshipEbayStockLinkSource,
  createEbayDropshipInventoryPublicationTransportAdapterFromEnv,
} from "../modules/dropship/ebay-inventory-publication.api";
import { createDropshipEbayRegistrationCredentialProviderFromEnv } from "../modules/dropship/ebay-registration-credentials.api";
import { createDropshipOmsChannelResolver } from "../modules/dropship/oms-channel-resolver.api";
import { createMemberResolver } from "../modules/membership";
import { InventoryAvailabilityClaimService } from "../modules/inventory-planning/application/inventory-availability-claim.service";
import { PostgresInventoryAvailabilityClaimRepository } from "../modules/inventory-planning/infrastructure/inventory-availability-claim.repository";
import { AssemblyWorkOwner } from "../modules/warehouse/work/application/assembly-work-owner";
import { AssemblyWorkService } from "../modules/warehouse/work/application/assembly-work.service";
import { AssemblyWorkRepository } from "../modules/warehouse/work/infrastructure/assembly-work.repository";
import { WorkConfigurationRepository } from "../modules/warehouse/work/infrastructure/work-configuration.repository";
import { PostgresCanonicalClaimInventoryRepository } from "../modules/inventory/infrastructure/canonical-claim-inventory.repository";
import { PostgresCanonicalClaimBuildRepository } from "../modules/inventory/infrastructure/canonical-claim-build.repository";
import { PostgresCanonicalClaimPickerObservationReviewRepository } from "../modules/orders/runtime-services.api";
import { createAuthorityAwareInventoryAtpService, PostgresInventoryAvailabilityRuntimeAtpExecutor } from "../modules/inventory-planning/infrastructure/inventory-availability-runtime-atp.repository";
import { PostgresInventorySupplyDependencyReader } from "../modules/inventory-planning/infrastructure/inventory-supply-dependency-read.repository";
import { createAuthorityAwareReservationRuntime } from "../modules/inventory-planning/infrastructure/inventory-availability-runtime-claim.repository";
import { PostgresCanonicalClaimDispatchRepository } from "../modules/inventory-planning/infrastructure/inventory-availability-dispatch.repository";
import { PostgresCanonicalClaimDispatchSourceCommandResolver } from "../modules/inventory-planning/infrastructure/inventory-availability-dispatch-source-command.repository";
import { WmsCanonicalClaimDispatchSourceOwner } from "../modules/wms/cutover-and-dispatch.api";
import { createAuthorityAwareInventoryShipmentRecorder } from "../modules/inventory-planning/infrastructure/inventory-availability-runtime-shipment.repository";
import { publishCanonicalDispatchInsideTransaction, publishOperationalShipmentInsideTransaction } from "../modules/inventory-planning/infrastructure/inventory-availability-dispatch-publication";
import { PostgresOperationalShipmentDispatchRepository } from "../modules/inventory/infrastructure/operational-shipment-dispatch.repository";
import { WmsOperationalShipmentSourceOwner } from "../modules/wms/cutover-and-dispatch.api";
import { createAuthorityAwareInventoryPublicationService } from "../modules/inventory-planning/infrastructure/inventory-availability-runtime-publication.repository";
import { createTransformationExecutionAuthorityRepository } from "../modules/inventory-planning/infrastructure/transformation-execution-authority.repository";
import { PostgresInventoryConversionReader } from "../modules/inventory-planning/infrastructure/inventory-conversion-read.repository";

const systemCanonicalClaimClock = (): Date => new Date();

export function createServices(
  db: DrizzleDb,
  databasePool: Pick<Pool, "connect" | "query">,
) {
  // Foundation
  const inventoryLots = createInventoryLotService(db);
  const cogs = createCOGSService(db);
  const inventoryCore = new InventoryUseCases(db, inventoryStorage, inventoryLots, cogs,systemCanonicalClaimClock,createReservedInventoryTransferOwner());
  const inventoryUseCases = inventoryCore;
  const recipeCapacity = createRecipeCapacityService(db);
  const transformationExecutionAuthority = createTransformationExecutionAuthorityRepository(db);
  const atp = createAuthorityAwareInventoryAtpService(databasePool);
  const inventoryConversions = new PostgresInventoryConversionReader(databasePool);
  const inventorySupplyDependencies = new PostgresInventorySupplyDependencyReader(
    new PostgresInventoryAvailabilityRuntimeAtpExecutor(databasePool),
  );
  const canonicalClaimInventory = new PostgresCanonicalClaimInventoryRepository();
  const dispatchSourceOwner = new WmsCanonicalClaimDispatchSourceOwner();
  const canonicalDispatch = new PostgresCanonicalClaimDispatchRepository(
    databasePool,
    dispatchSourceOwner,
    canonicalClaimInventory,
    publishCanonicalDispatchInsideTransaction,
    systemCanonicalClaimClock,
  );
  const shipmentInventory = createAuthorityAwareInventoryShipmentRecorder({
    connectionPool: databasePool,
    legacyOwner: inventoryCore,
    dispatcher: canonicalDispatch,
    sourceCommands: new PostgresCanonicalClaimDispatchSourceCommandResolver(dispatchSourceOwner),
    operationalDispatcher: new PostgresOperationalShipmentDispatchRepository(
      databasePool, new WmsOperationalShipmentSourceOwner(), publishOperationalShipmentInsideTransaction, systemCanonicalClaimClock,
    ),
  });
  const canonicalClaimBuild = new PostgresCanonicalClaimBuildRepository(canonicalClaimInventory);
  const canonicalClaimObservationReview = new PostgresCanonicalClaimPickerObservationReviewRepository();
  const assemblyWorkOwner = new AssemblyWorkOwner(new WorkConfigurationRepository(databasePool), new AssemblyWorkRepository());
  const inventoryAvailabilityClaims = new InventoryAvailabilityClaimService(
    // An order claiming or releasing stock changes what the channels may sell.
    // Only the channel quantity is marked: a claim moves no stock, so it does
    // not re-evaluate replenishment the way a warehouse stock change does.
    // inventoryPublicationWork is wired further down; the closure is only
    // called at runtime, after this synchronous composition has finished.
    withChannelQuantityUpdates(
      new PostgresInventoryAvailabilityClaimRepository(
        canonicalClaimInventory,
        databasePool,
        systemCanonicalClaimClock,
        canonicalClaimBuild,
        canonicalClaimObservationReview,
        assemblyWorkOwner,
      ),
      {
        variants: new PostgresOrderClaimVariantReader(databasePool),
        announce: async (variantId, triggeredBy) => {
          const productIds = await inventorySupplyDependencies.getAffectedProductIds(variantId);
          await inventoryPublicationWork.recordInventoryChange(productIds, `inventory_change:${triggeredBy}`);
          if (triggeredBy === "claim_order" || triggeredBy === "replace_order_claim") {
            void replenishment
              .syncQueuedClaimConversionTasks({ pickProductVariantId: variantId })
              .catch((error) => {
                platformLogger.error("canonical_claim_replen_sync", {
                  product_variant_id: variantId,
                  triggered_by: triggeredBy,
                  error: error instanceof Error ? error.message : String(error),
                });
              });
          }
        },
      },
    ),
  );

  // Channel sync depends on ATP and must precede reservation wiring.
  const assemblyWork = new AssemblyWorkService(assemblyWorkOwner, systemCanonicalClaimClock, inventoryAvailabilityClaims);
  const assemblyExecution = new AssemblyExecutionService(assemblyWorkOwner, assemblyWork, inventoryAvailabilityClaims);
  const assemblyPacking = new AssemblyPackingService(assemblyWorkOwner, new AssemblyPackingRepository(), systemCanonicalClaimClock);
  const assemblyPackageReview = new AssemblyPackageReviewService(assemblyWork, databasePool);
  const channelSync = createChannelSyncService(db, atp);

  // Build completion calls back from inside the inventory-posting transaction.
  // The closure runs only after this synchronous service wiring is complete.
  let recipeBuildPromise: RecipeBuildPromiseService;
  const builds = createBuildUseCases(db, {
    onBuildOrderCompleted: (tx, context) => recipeBuildPromise.reconcileBuildCompletion(tx, context),
    transformationAuthority: transformationExecutionAuthority,
  });
  recipeBuildPromise = createRecipeBuildPromiseService(
    db,
    recipeCapacity,
    builds,
    inventoryCore,
  );

  // Depends on inventoryCore (+ channelSync for reservation).
  const breakAssembly = createBreakAssemblyService(db, inventoryCore, transformationExecutionAuthority);
  const reservationRuntime = createAuthorityAwareReservationRuntime({
    db,
    inventoryCore,
    channelSync,
    recipeBuildPromise,
    canonical: inventoryAvailabilityClaims,
  }, databasePool);
  const reservation = reservationRuntime.reservation;
  const dropshipInventoryRuntimeAuthority = {
    execute: <T>(work: (authority: "legacy" | "canonical") => Promise<T>): Promise<T> =>
      reservationRuntime.executor.execute((context) => work(context.authority)),
  };
  const replenishment = createReplenishmentService(
    db,
    inventoryCore,
    systemCanonicalClaimClock,
    transformationExecutionAuthority,
    inventoryAvailabilityClaims,
  );
  const returns = createReturnsService(db, inventoryCore);

  // Depends on inventoryCore + replenishment + multi-module storage
  const picking = createPickingService(db, inventoryCore, replenishment, {
    ...ordersStorage,
    ...catalogStorage,
    ...warehouseStorage,
    ...inventoryStorage,
    ...channelsStorage,
    ...identityStorage,
  }, channelSync, undefined, undefined, reservationRuntime.executor, assemblyExecution, reservation);
  const pickCorrections = createPickCorrectionService(db, { ...ordersStorage, ...warehouseStorage }, picking);

  // Standalone
  const inventoryAlerts = createInventoryAlertService(db);
  const fulfillmentRouter = createFulfillmentRouterService(db);
  const inventorySource: InventorySourceContract = inventoryCore;
  const slaMonitor = createSLAMonitorService(db);
  const orderCombining = createOrderCombiningService(db);

  // Depends on inventoryCore + channelSync + replenishment + multi-module storage + reservation
  const cycleCount = createCycleCountService(db, inventoryCore, channelSync, replenishment, {
    ...inventoryStorage,
    ...warehouseStorage,
    ...catalogStorage,
  }, reservation);

  // Standalone (read-only analytics)
  const operationsDashboard = createOperationsDashboardService(db);

  // Purchasing (depends on procurement + catalog + warehouse storage) — must precede receiving
  const purchasing = createPurchasingService(db, {
    ...procurementStorage,
    ...catalogStorage,
    ...warehouseStorage,
  }, {
    reconcileApprovedInvoiceCost: (
      purchaseOrderLineId,
      tx,
      actorId,
    ) => reconcileApprovedInvoiceVarianceForPurchaseOrderLineInTransaction(
      purchaseOrderLineId,
      tx,
      actorId,
    ),
  });
  const vendor = createVendorService(db, procurementStorage);
  const costReporting = createCostReportingService(new CostReportingRepository(databasePool));
  const recommendationPoHandoff = createRecommendationPoHandoffService(
    createDrizzleRecommendationPoHandoffRepository(db),
  );

  // Shipment tracking (depends on procurement + catalog storage)
  const shipmentTracking = createShipmentTrackingService(db, {
    ...procurementStorage,
    ...catalogStorage,
  }, cogs);

  // Receive-time validation warnings (Spec D, Part 2) — pure detectors fed by
  // live variant/PO-line facts; threshold from echelon_settings. Created
  // before `receiving` so the close path can evaluate + persist warnings.
  const receiveValidation = createReceiveValidationService(db, (key) =>
    warehouseStorage.getSetting(key),
  );

  // Depends on inventoryCore + channelSync + multi-module storage + purchasing + shipmentTracking
  const receiving = createReceivingService(db, inventoryCore, channelSync, {
    ...procurementStorage,
    ...catalogStorage,
    ...warehouseStorage,
  }, purchasing, shipmentTracking, async (input) => {
    await recordReceivingReconciliationFailure({
      poId: input.purchaseOrderId,
      receivingOrderId: input.receivingOrderId,
      userId: input.userId,
      message: input.message,
      details: input.details,
    });
  }, {
    syncShipment: (tx, shipmentId, actorId, at) =>
      shipmentTracking.syncReceivedShipmentLandedCostsInTransaction(tx, shipmentId, actorId, at, { advanceToCosting: true }),
    reconcilePurchaseOrderLine: (
      purchaseOrderLineId,
      tx,
      actorId,
    ) => reconcileApprovedInvoiceVarianceForPurchaseOrderLineInTransaction(
      purchaseOrderLineId,
      tx,
      actorId,
    ),
  }, receiveValidation, async (input) => {
    await recordReceiveValidationWarnings(input);
  });

  // Receipt reversal (Spec D) — compensating transactions for posted receipts.
  // Inventory writes go through the inventory module's public API (P2.1).
  const receiptReversal = createReceiptReversalService(db, inventoryCore);

  // Standalone (imports from Shopify)
  const productImport = createProductImportService();

  // Channel product push (depends on storage only)
  const channelProductPush = createChannelProductPushService(db);

  // Sync settings (sync control plane)
  const syncSettings = createSyncSettingsService(db);

  // Echelon sync orchestrator — the REAL sync engine (allocation + per-channel push)

  const allocationEngine = createAllocationEngine(db, atp);
  const sourceLockService = createSourceLockService(db);
  const shopifyAdapter = createShopifyAdapter(db, quantityPublicationAdmission);
  const ebayAdapter = createEbayAdapter(db, new ChannelEbayListingPhotoResolver(databasePool, createCatalogPublicImageUrl(process.env)));
  const listingLifecycleStore = new PostgresListingLifecycleRepository(databasePool, assertArchivedMemberPublicationAllowed);
  const walmart = new WalmartChannelService(new WalmartConnectionRepository(databasePool),
    AesGcmFulfillmentProviderCredentialCipher.fromEnvOrNull({
      SHIPPING_PROVIDER_CREDENTIAL_ENCRYPTION_KEY: process.env.WALMART_CREDENTIAL_ENCRYPTION_KEY,
      SHIPPING_PROVIDER_CREDENTIAL_KEY_ID: process.env.WALMART_CREDENTIAL_KEY_ID,
    }), { liveEnabled: process.env.WALMART_LIVE_ENABLED !== "false", productionServer: process.env.NODE_ENV === "production",
      listingWrites: listingLifecycleStore,
      pollingDisabledReason: process.env.WALMART_ORDER_POLLING_ENABLED === "false" ? "WALMART_ORDER_POLLING_ENABLED=false"
        : getSchedulerDisableReason("WALMART_ORDER_POLLING_DISABLED") });
  const channelCatalogRepository = new PostgresChannelCatalogRepository(databasePool);
  const walmartCatalog = new ChannelCatalogService(channelCatalogRepository, new WalmartCatalogAdapter(walmart));
  const catalogProviders = new Map<string, ChannelCatalogService>([["walmart", walmartCatalog]]);
  const channelCatalog = { async forChannel(channelId: number) {
    const service = catalogProviders.get(await channelCatalogRepository.providerKey(channelId));
    if (!service) throw new ChannelIdentityError("CHANNEL_CATALOG_UNSUPPORTED", "This channel uses its provider configuration page for catalog management");
    return service;
  } };
  const walmartAdapter = new WalmartAdapter(walmart, new PostgresInventoryPublicationSupplyReader(databasePool));
  const walmartVerifiedStock = new VerifiedListingStockService(new PostgresVerifiedListingStockStore(databasePool));
  const listingPublication = createListingPublicationService({pool: databasePool, walmart, channelCatalog, quantityAdmission: quantityPublicationAdmission, verifiedStock: walmartVerifiedStock});
  const listingUpdates = createListingUpdateService(databasePool, walmart);
  const listingLifecycle = createListingLifecycleService(databasePool, walmart, listingLifecycleStore, db);
  // Channels PR4: the 60 s Walmart scan keeps presence and PUBLISHED detection; it nudges the stock-link engine, which links.
  const walmartStockConnection = new WalmartStockConnectionService(walmart, walmartVerifiedStock,
    input => requestStockLinkChecks(databasePool, input, new Date()));
  const inventoryPublicationInitialScope = new InventoryPublicationInitialScopeService(new PostgresInitialPublicationScopeStore(databasePool));
  const adapterRegistry = new ChannelAdapterRegistry();
  adapterRegistry.register(shopifyAdapter);
  adapterRegistry.register(ebayAdapter);
  adapterRegistry.register(walmartAdapter);
  const inventoryPublicationTransports = new InventoryPublicationTransportRegistry();
  inventoryPublicationTransports.register(
    new ChannelInventoryPublicationTransportAdapter(shopifyAdapter),
  );
  inventoryPublicationTransports.register(
    new ChannelInventoryPublicationTransportAdapter(ebayAdapter),
  );
  inventoryPublicationTransports.register(
    createEbayDropshipInventoryPublicationTransportAdapterFromEnv(),
  );
  inventoryPublicationTransports.register(new ChannelInventoryPublicationTransportAdapter(walmartAdapter));
  // Channels PR2 (PLAN-CH2 v4.1 §7.1): the stock-link engine's tick (started by server/index.ts). Each binding is the
  // owner module's read-only provider adapter and SQL source for one destination kind and provider; today Card Shellz's
  // own Shopify stores, each read with its own login. Real time and jitter are chosen here and injected.
  const stockLink = createStockLinkService({
    pool: databasePool,
    bindings: [{
      adapter: createShopifyStockLinkAdapter({ connections: new ChannelIdentityService(db), clock: () => new Date() }),
      source: createShopifyStockLinkSource(),
    }, {
      // Channels PR3: Dropship eBay listings that were live before stock links existed, linked by SKU through the
      // existing Dropship writer (origin live_listing_enrollment). Read-only eBay offer lookups with the store's login.
      kind: "listing_enrollment",
      adapter: createDropshipEbayStockLinkAdapter({ destinations: new PgDropshipInventoryPublicationDestinationReader(databasePool),
        credentials: createDropshipEbayRegistrationCredentialProviderFromEnv(), clock: () => new Date() }),
      source: createDropshipEbayStockLinkSource(),
    }, {
      // Channels PR4: Walmart sizes link by SKU once Walmart reports the item ACTIVE + PUBLISHED, through the verified
      // Walmart link writer under the listing-write guard; a Card Shellz SKU change moves the link (PLAN-CH-v3 §3.5).
      kind: "listing_enrollment",
      adapter: createWalmartStockLinkAdapter({ channels: walmart, clock: () => new Date() }),
      source: createWalmartStockLinkSource(),
      writer: createWalmartStockLinkWriter({ channels: walmart, verifiedStock: walmartVerifiedStock, monotonicNow: () => performance.now() }),
      followsSkuChange: true,
    }, {
      // Channels PR4: Card Shellz eBay listings that are already live link by SKU through the eBay readiness owner.
      kind: "listing_enrollment",
      adapter: createChannelEbayStockLinkAdapter({ ebay: ebayAdapter, clock: () => new Date() }),
      source: createChannelEbayStockLinkSource(),
      writer: createChannelEbayStockLinkWriter({ pool: databasePool, clock: () => new Date(), monotonicNow: () => performance.now() }),
    }],
    clock: () => new Date(),
    monotonicNow: () => performance.now(),
    random: Math.random,
  });
  const productInventorySync = new ProductSyncWorkflowService({
    store: new PostgresProductSyncWorkflowStore(databasePool),
    publication: new InventoryProductSyncService(new PostgresInventoryProductSyncStore(databasePool)),
    links: stockLink, clock: () => new Date(), newLeaseToken: randomUUID,
    enabled: () => stockLinkRunnerDisableReason(process.env) === null, logger: platformLogger,
  });
  const channelShippingCapabilities = new ChannelShippingCapabilityRegistry();
  channelShippingCapabilities.register(shopifyAdapter);
  channelShippingCapabilities.register(ebayAdapter);
  channelShippingCapabilities.register(walmartAdapter);
  channelShippingCapabilities.register(
    MANUAL_CHANNEL_SHIPPING_CAPABILITY_DECLARATION,
  );
  const inventoryPublicationRuntime = createAuthorityAwareInventoryPublicationService(databasePool);
  const echelonOrchestrator = createEchelonSyncOrchestrator(
    db,
    allocationEngine,
    sourceLockService,
    adapterRegistry,
    channelProductPush,
    atp,
    inventoryPublicationRuntime,
  );
  const inventoryPublicationWork = new InventoryPublicationWorkCoordinator(
    inventoryPublicationRuntime,
    syncSettings,
    echelonOrchestrator,
    { markProductsChanged: productIds => markPublicationProductsChanged(databasePool, productIds) },
  );
  const variantAvailabilitySync = createVariantAvailabilitySyncService({
    allocationEngine,
    adapterRegistry,
    inventoryPublication: inventoryPublicationRuntime,
  });
  const inventoryPublicationSelectionWork = new PostgresPublicationSelectionWork(databasePool);
  const inventoryPublicationOutbox = new InventoryPublicationOutboxService(
    new PostgresInventoryPublicationOutboxRepository(),
    inventoryPublicationTransports,
    undefined,
    undefined,
    quantityPublicationAdmission,
  );
  const channelQuantityCatchupTargets = new PostgresChannelQuantityPublicationCatchupRepository(databasePool);
  const quantityPublicationCatchup = createQuantityPublicationCatchupService({
    refreshLegacyChannelScope: async scope => {
      const target = await channelQuantityCatchupTargets.resolve(scope);
      await echelonOrchestrator.syncInventoryForPublicationTarget(target);
    },
  });
  const ebayPublicationReconciliation = new EbayPublicationReconciliationService(
    ebayPublicationReconciliationRepository, inventoryPublicationTransports, refreshRecoveredEbayListing, () => new Date(),
  );
  const inventoryPublicationReadback = new InventoryPublicationReadbackService(
    new PostgresInventoryPublicationReadbackRepository(),
    inventoryPublicationTransports,
  );
  // Retain the orchestrator only for legacy ChannelSyncService compatibility
  // methods. Inventory-change work uses inventoryPublicationWork below.
  channelSync.setOrchestrator(echelonOrchestrator);

  // Warehouse operations only mark affected products changed (canonical); the
  // publication worker publishes. A failed mark still throws so the warehouse
  // command outboxes retain it; the scheduled sweep is the final backstop.
  const pendingReplenChecks = new Set<number>();
  const pendingWakeupVariants = new Set<number>();
  const queueVariantInventorySync = async (productVariantId: number, triggeredBy: string): Promise<void> => {
    const productIds = await inventorySupplyDependencies.getAffectedProductIds(productVariantId);
    const recorded = await inventoryPublicationWork.recordInventoryChange(productIds, `inventory_change:${triggeredBy}`);
    if (recorded.mode === "published") {
      const failed = recorded.results.findIndex(result => result.inventory.some(work => work.variantsErrored > 0));
      if (failed >= 0) throw new Error(`Inventory publication work failed for product ${recorded.productIds[failed]}`);
    }
    if (!pendingWakeupVariants.has(productVariantId)) {
      pendingWakeupVariants.add(productVariantId);
      setTimeout(() => {
        pendingWakeupVariants.delete(productVariantId);
        void picking.wakeShortedExceptionOrdersForVariant(productVariantId, triggeredBy).catch(error => {
          platformLogger.error("stock_arrival_exception_wakeup", {
            product_variant_id: productVariantId,
            triggered_by: triggeredBy,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }, 1000);
    }
    for (const productId of productIds) {
      // Preserve the existing debounce for general product re-evaluation. Exact
      // transfer source checks and task dependencies have durable owners below.
      if (pendingReplenChecks.has(productId)) continue;
      pendingReplenChecks.add(productId);
      setTimeout(() => {
        pendingReplenChecks.delete(productId);
        void replenishment.reevaluateReplenForProduct(productId).catch(error => {
          platformLogger.error("inventory_replen_evaluation", { product_id: productId,
            error: error instanceof Error ? error.message : String(error) });
        });
      }, 2000);
    }
  };
  channelSync.setInventoryChangePublisher(queueVariantInventorySync);
  inventoryCore.onInventoryChange(queueVariantInventorySync);
  const supplierReturnFollowups = new SupplierReturnFollowupService(db,
    (variantId, trigger) => inventoryCore.publishInventoryChange(variantId, trigger), () => new Date());
  const inventoryTransfers = new ManualInventoryTransferService(db, inventoryCore, {
    deliver: async transfer => {
      await replenishment.completeMatchingTransferTask(transfer.transferId, transfer.actor);
      await replenishment.checkReplenForLocation(transfer.fromLocationId, `transfer:${transfer.transferId}`);
      await inventoryCore.publishInventoryChange(transfer.productVariantId, "transfer");
    },
  }, () => new Date());
  const putaway = createPutawayService(
    db,
    inventoryCore,
    inventoryTransfers,
  );
  const interwarehouseTransfers = new InterwarehouseTransferService(db, inventoryCore, {
    deliver: async event => {
      await inventoryCore.publishInventoryChange(event.productVariantId, `interwarehouse-transfer:${event.eventType}`);
      if (event.eventType === "dispatched") {
        await replenishment.checkReplenForLocation(event.sourceLocationId, `interwarehouse-transfer:${event.transferId}`);
      }
      if (event.eventType === "received") {
        await replenishment.checkReplenForLocation(event.destinationLocationId, `interwarehouse-transfer:${event.transferId}`);
      }
    },
  }, () => new Date());

  builds.onInventoryChange((variantId, trigger) => {
    inventoryCore.triggerNotifyChange(variantId, trigger);
  });

  // Bin assignment & single-owner slotting (depends on catalog + warehouse storage + inventoryCore for atomic slot+stock moves)
  const binAssignment = createBinAssignmentService(db, {
    ...catalogStorage,
    ...warehouseStorage,
  }, inventoryCore);

  // OMS — Unified Order Management (wired to WMS reservation service for proper ATP-gated reserves)
  const oms = createOmsService(db, reservation);

  // Fulfillment Push. eBay is injected later when polling starts; Shopify is
  // wired here so ShipStation webhooks and retry workers can create Shopify
  // fulfillments without relying on route-local setup.
  const fulfillmentProviderClients = createChannelFulfillmentProviderClients({
      channels: channelsStorage,
      identities: new ChannelIdentityService(db),
      ebayAuth: () => createFulfillmentEbayAuth(db),
  });
  const shopifyLabelLifecycle = createShopifyLabelLifecycleService({
    repository: createShopifyLabelLifecycleRepository(db), providerClients: fulfillmentProviderClients,
    runExclusive: withAdvisoryLock, clock: { now: () => new Date() },
    logger: { info: event => platformLogger.info("services.index", { detail: JSON.stringify(event) }), error: event => platformLogger.error("services.index", { error: JSON.stringify(event) }) },
  });
  const fulfillmentPush = createFulfillmentPushService(db, null, {
    runExclusive: withAdvisoryLock,
    providerClients: fulfillmentProviderClients,
  });
  fulfillmentPush.setShopifyClient(createDefaultShopifyAdminClient());
  const packageReconciliation=createPackageReconciliationService({database:db,channels:fulfillmentProviderClients,runExclusive:withAdvisoryLock});
  const channelFulfillmentAuthority = createChannelFulfillmentAuthorityService({
    labelReplacementEnabled: !envFlagEnabled("PACKAGE_ALLOCATION_COMMERCIAL_FULFILLMENT_DISABLED"),
    repository: createChannelFulfillmentAuthorityRepository(db),
    projector: createChannelFulfillmentProjector(db),
    providerExecutor: createWalmartFulfillmentExecutor(walmart, fulfillmentPush.prepareWalmartFulfillmentCommand,
      createCompatibilityChannelFulfillmentProviderExecutor(fulfillmentPush)),
    shopifyLabelLifecycle,
    packageReconciliation,
  });
  const channelFulfillmentReviewRetry = createChannelFulfillmentReviewRetryService({
    repository: createChannelFulfillmentReviewRetryRepository(db),
    clock: { now: () => new Date() },
  });
  const channelFulfillmentReceiptRetry = createChannelFulfillmentReceiptRetryService({
    repository: createChannelFulfillmentReceiptRetryRepository(db),
    clock: { now: () => new Date() },
  });

  // ShipStation — order push + webhook integration
  const carrierTrackingLogger = makeCarrierTrackingLogger();
  let providerDispatchAuthority: CarrierDispatchAuthority | null = null;
  const dispatchAuthorityProxy: CarrierDispatchAuthority = {
    async confirmDispatch(input) {
      if (!providerDispatchAuthority) {
        throw new CarrierDispatchAuthorityError(
          "CARRIER_DISPATCH_AUTHORITY_UNAVAILABLE",
          "Shipping-provider dispatch authority is not initialized",
          {
            retryable: true,
            context: {
              provider: input.provider,
              providerLabelId: input.providerLabelId,
              commandId: input.commandId,
            },
          },
        );
      }
      return providerDispatchAuthority.confirmDispatch(input);
    },
  };
  const carrierTracking: CarrierTrackingService = new CarrierTrackingService({
    repository: createDrizzleCarrierTrackingRepository(db),
    clock: systemCarrierTrackingClock,
    logger: carrierTrackingLogger,
    trackingEventsClient: createShipStationTrackingEventsClient(),
    dispatchAuthority: dispatchAuthorityProxy,
    labelVoidObserver: shopifyLabelLifecycle,
    captureSavedLabels: (): Promise<{ errors: number }> => savedLabelStatus.run(),
  });
  const savedLabelStatus: SavedLabelStatusWorker = new SavedLabelStatusWorker({
    store: new PostgresSavedLabelStatusStore(databasePool),
    channelEvidence: new PostgresSalesChannelDeliveryEvidenceStore(databasePool),
    source: createSavedLabelStatusSource({ pool: databasePool, now: () => systemCarrierTrackingClock.now(),
      shopify: new ShopifyCustomerReturnSnapshotReader({ resolveConnection: channelId => new ChannelIdentityService(db).shopifyConnection(channelId), request: fetch, now: () => systemCarrierTrackingClock.now() }),
      v1Key: process.env.SHIPSTATION_API_KEY, v1Secret: process.env.SHIPSTATION_API_SECRET,
      v2Key: process.env.SHIPSTATION_V2_API_KEY }),
    tracking: carrierTracking, now: () => systemCarrierTrackingClock.now(), newToken: newShippingStatusToken,
    report: event => carrierTrackingLogger.warn({ code: event.code, message: "Saved-label status capture needs retry or review.", context: { jobId: event.jobId, attempt: event.attempt } }),
  });
  const labelCommercialFulfillment =
    new PackageAllocationLabelCommercialFulfillmentService({
      enabled: !envFlagEnabled("PACKAGE_ALLOCATION_COMMERCIAL_FULFILLMENT_DISABLED"),
      labelLinker: carrierTracking,
      workflow: createPackageAllocationLabelCommercialWorkflow({
        pool: databasePool,
        clock: systemCarrierTrackingClock,
        logger: {
          info: (event) => platformLogger.info("services.index", { detail: JSON.stringify(event) }),
          warn: (event) => platformLogger.warn("services.index", { detail: JSON.stringify(event) }),
          error: (event) => platformLogger.error("services.index", { error: JSON.stringify(event) }),
        },
      }),
      reviewRepository: createPackageAllocationLabelCommercialReviewRepository(db),
    });
  const shipStation = createShipStationService(db, {
    recordShipment: (input) => shipmentInventory.recordShipment(input),
    recordReplacementShipmentFromAvailableInventory: (input) =>
      shipmentInventory.recordReplacementShipmentFromAvailableInventory(input),
  }, {
    providerLabelObserver: carrierTracking,
    relatedLabelReader: createShipStationRelatedLabelReader(databasePool),
    fulfillmentAuthority: channelFulfillmentAuthority,
    labelCommercialFulfillment,
  });
  providerDispatchAuthority = shipStation;
  const shipStationLabelReconciliation = createShipStationLabelReconciliationService({
    repository: createShipStationLabelReconciliationRepository(db),
    source: shipStation.labelReconciliationSource,
    processLabels: shipStation.processProviderLabelSnapshots,
    clock: systemCarrierTrackingClock,
  });
  const shipStationPhysicalRecovery = createShipStationPhysicalRecoveryService(db, {
    client: createShipStationPhysicalRecoveryClient(),
    carrierTracking,
  });

  // C9 ShippingEngine — engine-agnostic port over ShipStation (adapter #1)
  const shippingEngine = createShipStationEngine(shipStation);
  const channelFulfillmentIngress = createChannelFulfillmentIngressService({
    repository: createChannelFulfillmentIngressRepository(db),
    authority: channelFulfillmentAuthority,
    inventory: shipmentInventory,
    cancelEngineShipment: async (candidate, occurredAt) => {
      if (candidate.engine !== shippingEngine.engineName) {
        throw Object.assign(
          new Error(`No shipping-engine adapter is registered for ${candidate.engine}`),
          { code: "SHIPPING_ENGINE_NOT_REGISTERED" },
        );
      }
      const cancelResult = await shippingEngine.cancel({
        engine: candidate.engine,
        engineOrderRef: candidate.engineOrderRef,
        ...(candidate.engineShipmentRef
          ? { engineShipmentRef: candidate.engineShipmentRef }
          : {}),
      });
      if (cancelResult.state === "already_shipped" || cancelResult.state === "not_found") {
        return cancelResult;
      }
      const cancelled = await markShipmentCancelled(
        db,
        candidate.wmsShipmentId,
        "superseded_external_fulfillment",
        { now: occurredAt, skipEngineCancel: true },
      );
      if (
        cancelled.localOutcome === "refused_already_shipped" ||
        cancelled.localOutcome === "refused_terminal"
      ) {
        return { state: "already_shipped", alreadyInState: true };
      }
      return cancelResult;
    },
  });

  // WMS Sync — bridges OMS → WMS for fulfillment
  const wmsSync = new WmsSyncService({
    resolveChannelWarehouse: channelId => walmart.repository.resolveWarehouse(channelId),
    inventoryCore,
    reservation,
    fulfillmentRouter,
    // Dropship orders ship from the warehouse acceptance pinned, never the router.
    dropshipOmsChannel: createDropshipOmsChannelResolver(databasePool),
    // Shared member resolver; a dry run beside the pick score for now.
    memberResolver: createMemberResolver(databasePool),
    shippingEngine,
    shipStation,
    omsService: oms,
  });

  // SyncRecovery — unified order-pipeline gap recovery (Shopify → shopify_orders
  // → OMS → WMS). Runs on a schedule and is exposed via /api/sync/recover-orders.
  const walmartOrderPoll = new WalmartOrderPollService(walmart, oms, id => wmsSync.syncOmsOrderToWms(id),
    new PostgresChannelOrderObservationWriter(databasePool), () => new Date(),
    (channelId, skus) => walmartCatalog.linkExactSkus(channelId, skus, "walmart-order-intake"));
  const syncRecovery = new SyncRecoveryService(db, { oms, wmsSync, shippingEngine, shipStation });

  return {
    inventoryCore,
    inventoryLots,
    atp,
    cogs,
    inventoryConversions,
    breakAssembly,
    builds,
    reservation,
    dropshipInventoryRuntimeAuthority,
    replenishment,
    inventoryTransfers,
    interwarehouseTransfers,
    supplierReturnFollowups,
    picking,
    pickCorrections,
    channelSync,
    returns,
    inventoryAlerts,
    fulfillmentRouter,
    inventorySource,
    slaMonitor,
    orderCombining,
    cycleCount,
    operationsDashboard,
    receiving,
    putaway,
    receiptReversal,
    receiveValidation,
    productImport,
    channelProductPush,
    binAssignment,
    purchasing,
    costReporting,
    vendor,
    recommendationPoHandoff,
    shipmentTracking,
    syncSettings,
    channelShippingCapabilities,
    echelonOrchestrator,
    inventoryPublicationWork,
    variantAvailabilitySync,
    inventoryPublicationOutbox,
    inventoryPublicationSelectionWork,
    quantityPublicationCatchup,
    ebayPublicationReconciliation,
    inventoryPublicationReadback,
    stockLink,
    productInventorySync,
    inventoryAvailabilityClaims,
    assemblyWork,
    assemblyExecution,
    assemblyPacking,
    assemblyPackageReview,
    oms,
    fulfillmentPush,
    channelFulfillmentAuthority,
    channelFulfillmentReviewRetry,
    channelFulfillmentReceiptRetry,
    channelFulfillmentIngress,
    shipStation,
    shipStationPhysicalRecovery,
    shippingEngine,
    shipStationLabelReconciliation,
    carrierTracking,
    carrierTrackingLogger,
    wmsSync,
    syncRecovery,
    walmart,
    channelCatalog,
    walmartOrderPoll,
    listingPublication,
    walmartStockConnection,
    listingUpdates,
    listingLifecycle,
    inventoryPublicationInitialScope,
  };
}

/** Typed service container — use instead of `as any` on `req.app.locals.services` */
export type ServiceRegistry = ReturnType<typeof createServices>;

// Re-export factory functions for individual service creation
export { createBreakAssemblyService, createReplenishmentService, createCycleCountService, createInventoryAlertService } from "../modules/inventory";
export { createReservationService } from "../modules/channels/application/reservation.service";
export { createChannelSyncService } from "../modules/channels/application/sync.service";
export { createReturnsService } from "../modules/orders/runtime-services.api";
export { createFulfillmentRouterService } from "../modules/orders/runtime-services.api";
export { createSLAMonitorService } from "../modules/orders/runtime-services.api";
export { createPickingService } from "../modules/orders/runtime-services.api";
export { createOrderCombiningService } from "../modules/orders/runtime-services.api";
export { createOperationsDashboardService } from "../modules/orders/runtime-services.api";
export { createReceivingService } from "../modules/procurement/runtime-services.api";
export { createProductImportService } from "../modules/catalog/application/product-import.service";
export { createChannelProductPushService } from "../modules/channels/application/product-push.service";

// Re-export service types
export type { BaseUnitTotals, VariantAtp, ChannelVariantAtp, ProductAtpSummary, BreakResult, AssembleResult, ConversionPreview } from "../modules/inventory";
export type { SyncResult } from "../modules/channels/application/sync.service";
export type { ReservationResult } from "../modules/channels/application/reservation.service";
export type { ReturnResult, ReturnItemParams, ProcessReturnParams } from "../modules/orders/runtime-services.api";
export type { OrderRoutingContext, RoutingResult } from "../modules/orders/runtime-services.api";
export type { SLAAlert, SLASummary } from "../modules/orders/runtime-services.api";
export type { PickingService, PickItemResult, PickInventoryContext, BinCountResult } from "../modules/orders/runtime-services.api";
export type { OrderCombiningService, CombinableGroup, CombineResult, UncombineResult, GroupForShipping } from "../modules/orders/runtime-services.api";
export type { CycleCountUseCases as CycleCountService, CycleCountError, ApproveResult, ReconciliationPreview, TransferSuggestion, ReconciliationItem } from "../modules/inventory";
export type { OperationsDashboardService, BinInventoryParams, ActionQueueParams } from "../modules/orders/runtime-services.api";
export type { ReceivingService, ReceivingError } from "../modules/procurement/runtime-services.api";
export type { ProductImportService, ContentSyncResult, ProductSyncResult } from "../modules/catalog/application/product-import.service";
export type { ChannelProductPushService, ResolvedChannelProduct, ProductPushResult, BulkPushResult } from "../modules/channels/application/product-push.service";
export { createSyncSettingsService } from "../modules/channels/application/sync-settings.service";
export type { SyncSettingsService, SyncLogWriteParams } from "../modules/channels/application/sync-settings.service";
export { createBinAssignmentService } from "../modules/warehouse/bin-assignment.api";
export type { BinAssignmentService, BinAssignmentRow, AssignmentFilters, ImportResult } from "../modules/warehouse/bin-assignment.api";
export { createPurchasingService } from "../modules/procurement/runtime-services.api";
export type { PurchasingService, PurchasingError } from "../modules/procurement/runtime-services.api";
export { createVendorService } from "../modules/procurement/runtime-services.api";
export type { VendorService, VendorServiceError } from "../modules/procurement/runtime-services.api";
export { createRecommendationPoHandoffService } from "../modules/procurement/planning-and-pipeline-jobs.api";
export type { RecommendationPoHandoffService, RecommendationPoHandoffError } from "../modules/procurement/planning-and-pipeline-jobs.api";
export { createShipmentTrackingService } from "../modules/procurement/runtime-services.api";
export type { ShipmentTrackingService, ShipmentTrackingError } from "../modules/procurement/runtime-services.api";
export { createInventoryLotService } from "../modules/inventory/application/lots.service";
export type { InventoryLotService } from "../modules/inventory/application/lots.service";
export { createCOGSService } from "../modules/inventory/application/cogs.service";
export type { COGSService, OrderCOGSResult, InventoryValuationResult, CostAdjustmentLog } from "../modules/inventory/application/cogs.service";
export { createShipStationService } from "../modules/oms/shipstation-execution.api";
export type { ShipStationService } from "../modules/oms/shipstation-execution.api";
export type { DrizzleDb } from "../db";
export type { InventoryCore, InventorySourceContract } from "../modules/inventory";
export type { WmsApi } from "../modules/wms";
export type { OmsApi } from "../modules/oms";
export type { ChannelsApi } from "../modules/channels";
