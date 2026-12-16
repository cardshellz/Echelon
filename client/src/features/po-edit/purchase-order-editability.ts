import { isImmutableRecommendationPurchaseOrder, type PurchaseOrderEditabilityMarker } from "@shared/procurement/purchase-order-status";
export { isImmutableRecommendationPurchaseOrder, type PurchaseOrderEditabilityMarker };

export function canUseFullPurchaseOrderEditor(
  po: PurchaseOrderEditabilityMarker | null | undefined,
): boolean {
  return po?.status === "draft" && !isImmutableRecommendationPurchaseOrder(po);
}
