import { valuationPreviewSchema, type ValuationPreview } from "@shared/procurement/valuation-approval";
import { costFingerprint } from "../../inventory/cost-fingerprint.api";

const reasons = {
  VALUATION_SOURCE_MISSING: "Verify the order and its product lines.",
  VALUATION_RECEIPT_PENDING: "Finish receiving and retry any pending cost work.",
  VALUATION_APPROVAL_REQUIRED: "Review and approve final costs.",
  VALUATION_APPROVAL_UNVERIFIED: "Verify the saved approval and its cost evidence.",
  VALUATION_SOURCE_CHANGED: "Costs or receipts changed. Review the current valuation.",
  VALUATION_PROVISIONAL: "Resolve provisional inventory and cost applications.",
} as const;

export interface ValuationCompletion {
  purchaseOrderId: number;
  complete: boolean;
  notApplicable: boolean;
  approvalId: number | null;
  sourceVersion: string | null;
  reason: keyof typeof reasons | null;
  detail?: string;
}

export interface ValuationHead {
  id: number;
  actorId: string;
  sourceVersion: string;
  previewVersion: string;
  confirmation: string;
  preview: unknown;
  revisionIds: number[];
}

export interface ValuationScope {
  purchaseOrderId: number;
  currency: string;
  lineCount: number;
  allProductsClosedWithoutReceipt: boolean;
  hasReceiptHistory: boolean;
  pendingReceipt: boolean;
  hasCharges: boolean;
  hasValuedInventory: boolean;
  head: ValuationHead | null;
}

export interface CurrentValuation {
  current: boolean;
  posted: boolean;
  revisionIds: number[];
  sources: ValuationPreview["sources"];
  origins: Record<string, unknown>[];
}

function sameMembers(head: ValuationHead, measured: ValuationPreview["sources"], proof: CurrentValuation) {
  const members = new Set(head.revisionIds);
  if (members.size !== head.revisionIds.length || members.size !== measured.length
    || members.size !== proof.revisionIds.length || proof.revisionIds.some(id => !members.delete(id)))
    return false;
  // Approval order follows the command's posting sequence, while the reader
  // groups by line. Match every immutable source exactly once, in any order.
  const approved = new Set(measured.map(row => costFingerprint(row)));
  return approved.size === measured.length && approved.size === proof.sources.length
    && proof.sources.every(source => approved.delete(costFingerprint(source)));
}

/** A final approval is a snapshot. Every member and its live source must
 * still be present. Costing never infers approval from PO or shipment status. */
export function evaluateValuationCompletion(scope: ValuationScope, proof?: CurrentValuation): ValuationCompletion {
  const { purchaseOrderId, head } = scope;
  const outcome = (reason: ValuationCompletion["reason"], notApplicable = false): ValuationCompletion => ({
    purchaseOrderId, approvalId: head?.id ?? null, sourceVersion: head?.sourceVersion ?? null,
    complete: reason === null, notApplicable, reason, ...(reason ? { detail: reasons[reason] } : {}),
  });
  if (!scope.lineCount || scope.currency !== "USD") return outcome("VALUATION_SOURCE_MISSING");
  if (scope.pendingReceipt) return outcome("VALUATION_RECEIPT_PENDING");
  if (!head) {
    if (scope.allProductsClosedWithoutReceipt && !scope.hasReceiptHistory && !scope.hasCharges && !scope.hasValuedInventory)
      return outcome(null, true);
    return outcome("VALUATION_APPROVAL_REQUIRED");
  }
  const parsed = valuationPreviewSchema.safeParse(head.preview);
  if (!parsed.success || parsed.data.purchaseOrderId !== purchaseOrderId || parsed.data.sourceVersion !== head.sourceVersion
    || parsed.data.previewVersion !== head.previewVersion || parsed.data.state !== "ready" || !head.actorId.trim()
    || head.confirmation !== (parsed.data.charges.length ? "all_confirmed" : "no_charges")) {
    return outcome("VALUATION_APPROVAL_UNVERIFIED");
  }
  const { previewVersion, ...measured } = parsed.data;
  if (costFingerprint({ contract: 1, actorId: head.actorId, measured }) !== previewVersion)
    return outcome("VALUATION_APPROVAL_UNVERIFIED");
  if (!proof?.current || !sameMembers(head, measured.sources, proof))
    return outcome("VALUATION_SOURCE_CHANGED");
  // This is the exact evidence contract of prepareValuationSources. Source
  // membership binds the approved prices and charge inputs. Effective receipt
  // origins are checked separately because an amendment can move pieces
  // without changing the invoice price or the number of cost revisions.
  const identity = costFingerprint({ contract: 1, orderId: purchaseOrderId,
    sources: measured.sources, charges: measured.charges, origins: proof.origins });
  if (identity !== head.sourceVersion) return outcome("VALUATION_SOURCE_CHANGED");
  if (!proof.posted) return outcome("VALUATION_PROVISIONAL");
  return outcome(null);
}
