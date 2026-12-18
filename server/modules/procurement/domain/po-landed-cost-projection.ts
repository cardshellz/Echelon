import { poLandedCostsResponseSchema, type PoLandedCostRecord, type PoLandedCostsResponse } from "@shared/procurement/po-landed-cost";
import { allocatePoLandedCostsAcrossLines, type PoLandedProductLineInput } from "./po-landed-cost-allocation";

/** A read-only projection shared by the direct-charge detail and order overview. */
export function projectDirectPoLandedCosts(
  purchaseOrderId: number,
  lines: readonly PoLandedProductLineInput[],
  charges: readonly PoLandedCostRecord[],
  hasActiveInboundShipment: boolean,
): PoLandedCostsResponse {
  const allocated = allocatePoLandedCostsAcrossLines(purchaseOrderId, lines, charges);
  return poLandedCostsResponseSchema.parse({
    purchaseOrderId,
    currency: "USD",
    hasActiveInboundShipment,
    totalCents: allocated.totalCents,
    freightCents: allocated.freightCents,
    dutyCents: allocated.dutyCents,
    otherCents: allocated.otherCents,
    charges,
    pendingChargeIds: allocated.pendingChargeIds,
    lineAllocations: allocated.lineAllocations,
  });
}
