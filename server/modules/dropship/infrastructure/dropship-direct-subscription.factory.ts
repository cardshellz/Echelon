import { PgDirectPlanSubscriptionRepository } from "../../subscriptions/direct-plan-subscription.api";
import { DropshipDirectSubscriptionService } from "../application/dropship-direct-subscription-service";
import { createDropshipVendorProvisioningServiceFromEnv } from "./dropship-vendor-provisioning.factory";

export function createDropshipDirectSubscriptionServiceFromEnv(): DropshipDirectSubscriptionService {
  const vendorProvisioning = createDropshipVendorProvisioningServiceFromEnv();
  return new DropshipDirectSubscriptionService({
    repository: new PgDirectPlanSubscriptionRepository(),
    onEntitlementChanged: async (memberId: string) => {
      await vendorProvisioning.provisionForMember(memberId);
    },
  });
}
