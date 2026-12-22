import type { WorkspaceCostComponents } from "@shared/procurement/workspace";
import { purchaseTotalCents } from "@/features/purchasing/purchase-workspace-format";

export const componentLabels = {
  productCents: "Product",
  packagingCents: "Packaging",
  adjustmentCents: "Adjustments",
  inboundCents: "Inbound shipping",
  landedCents: "Landed cost",
} as const;
export type ComponentKey = keyof typeof componentLabels;
const keys = Object.keys(componentLabels) as ComponentKey[];

/** Reconcile whole amounts across live products. Never back-calculate cents from a
 * displayed unit price, or show a partial sum as an order total. */
export function summarizeComponents(lines: readonly (WorkspaceCostComponents | undefined)[]) {
  const live = lines.filter(line => line?.status !== "cancelled");
  const showAdjustments = live.some(line => line?.adjustmentCents != null && line.adjustmentCents !== 0);
  const columns = keys.filter(key => key !== "adjustmentCents" || showAdjustments);
  const totals = columns.map(key => {
    const amounts = live.map(line => line?.[key]);
    if (!amounts.length || amounts.some(value => value == null)) return null;
    return purchaseTotalCents(amounts);
  });
  const overflow = columns.some((key, index) => totals[index] === null && live.length > 0 &&
    live.every(line => line?.[key] != null));
  const included = live.length > 0 && live.every(line => line?.packagingIncluded);
  const review = overflow || live.some(line => !line || line.status === "review_required");
  const pending = live.some(line => line?.status === "shipping_pending");
  return { columns, totals, review, pending, included, showAdjustments, hasLiveLines: live.length > 0 };
}
