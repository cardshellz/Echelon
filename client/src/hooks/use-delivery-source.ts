import { useAuth } from "@/lib/auth";
import { startDelivery, type DeliverySource } from "@/lib/delivery-source";

export function useDeliverySource() {
  const { user, hasPermission } = useAuth();
  const allowed = !!user?.id && hasPermission("inventory", "receive") && hasPermission("inventory", "adjust");
  return {
    allowed,
    start(request: DeliverySource) {
      if (!allowed || !user?.id) throw new Error("Receiving and inventory adjustment access are required to start a PO receipt.");
      return startDelivery(request, user.id, () => window.sessionStorage, () => "delivery-" + crypto.randomUUID());
    },
  };
}
