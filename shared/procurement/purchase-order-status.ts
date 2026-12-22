import type { PoPhysicalStatus, PoStatus } from "../schema/procurement.schema";

/** An already placed order is open for fulfillment without proving supplier
 * communication. Approval alone counts as supply, but cannot start receipt. */
export const RECEIVABLE_PO_STATUSES: readonly string[] = [
  "placed", "sent", "acknowledged", "partially_received",
] satisfies PoStatus[];
export const OPEN_COMMITTED_PO_STATUSES: readonly string[] = ["approved", ...RECEIVABLE_PO_STATUSES];

const RECOMMENDATION_METADATA_SOURCES = new Set([
  "accepted_recommendation_handoff",
  "automatic_recommendation_handoff",
]);

export type PurchaseOrderEditabilityMarker = {
  status?: unknown;
  source?: unknown;
  metadata?: unknown;
};

/** Legacy headers mark the recommendation owner. Writers also verify the handoff table. */
export function isImmutableRecommendationPurchaseOrder(po: PurchaseOrderEditabilityMarker | null | undefined): boolean {
  if (!po?.metadata || typeof po.metadata !== "object") return false;
  const source = (po.metadata as Record<string, unknown>).source;
  return typeof source === "string" && RECOMMENDATION_METADATA_SOURCES.has(source);
}

export interface PurchaseOrderStatusSource {
  readonly status?: string | null;
  readonly physicalStatus?: string | null;
}

const legacyPhysical: Readonly<Record<string, PoPhysicalStatus>> = {
  draft: "draft", pending_approval: "draft", approved: "draft", placed: "placed", sent: "sent",
  acknowledged: "acknowledged", partially_received: "receiving", received: "received",
  closed: "received", cancelled: "cancelled",
};

/** Old rows retained the default physical value while the legacy track advanced.
 * This is the same compatibility rule used to authorize lifecycle transitions. */
export function resolveCurrentPhysicalStatus(po: PurchaseOrderStatusSource): PoPhysicalStatus {
  const physical = (po.physicalStatus ?? "draft") as PoPhysicalStatus;
  return physical === "draft" ? legacyPhysical[po.status ?? ""] ?? physical : physical;
}

const labels: Readonly<Record<string, string>> = {
  draft: "Draft", pending_approval: "Pending approval", approved: "Approved", placed: "Placed", sent: "Sent",
  acknowledged: "Acknowledged", shipped: "Shipped", in_transit: "In transit", arrived: "Arrived",
  receiving: "Partially received", received: "Received", short_closed: "Closed short",
  closed: "Closed", cancelled: "Cancelled",
};

/** Closure and approval are decisions on the PO. Otherwise its physical track
 * owns the current label; the legacy field cannot represent transit or arrival. */
export function purchaseOrderStatus(po: PurchaseOrderStatusSource): { code: string; label: string } {
  const physical = resolveCurrentPhysicalStatus(po);
  const code = po.status === "cancelled" || physical === "cancelled" ? "cancelled"
    : physical === "short_closed" ? "short_closed"
    : po.status === "closed" ? "closed"
    : physical === "draft" && ["pending_approval", "approved"].includes(po.status ?? "") ? po.status!
    : physical;
  return { code, label: labels[code] ?? "Status needs review" };
}
