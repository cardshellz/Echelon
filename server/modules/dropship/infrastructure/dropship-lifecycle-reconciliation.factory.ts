import { createDropshipPlatformLogger } from "../application/dropship-platform-logger";
import { DropshipLifecycleReconciliationService } from "../application/dropship-lifecycle-reconciliation-service";
import { PgDropshipStoreConnectionRepository } from "./dropship-store-connection.repository";
import { createDropshipVendorProvisioningServiceFromEnv } from "./dropship-vendor-provisioning.factory";
import { PgDropshipVendorProvisioningRepository } from "./dropship-vendor-provisioning.repository";

export function createDropshipLifecycleReconciliationServiceFromEnv(): DropshipLifecycleReconciliationService {
  const vendorRepository = new PgDropshipVendorProvisioningRepository();
  const storeRepository = new PgDropshipStoreConnectionRepository();
  return new DropshipLifecycleReconciliationService({
    vendorListing: vendorRepository,
    vendorProvisioning: createDropshipVendorProvisioningServiceFromEnv(),
    storeConnections: storeRepository,
    clock: { now: () => new Date() },
    logger: createDropshipPlatformLogger("dropship.lifecycle_reconciliation"),
  });
}
