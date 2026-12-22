import { poReopenPreview, type PoReopenRequest } from "@shared/procurement/po-reopen";
import { costFingerprint } from "../../inventory/cost-evidence-values.api";
import { hasFulfilledLine } from "../domain/po-commitment.policy";
import { isImmutableRecommendationPurchaseOrder } from "@shared/procurement/purchase-order-status";
import { canSkipSupplierDispatch } from "../domain/po-dispatch";
import type { ReopenSource } from "../infrastructure/po-reopen.repository";
import { PurchasingError } from "../purchasing/purchasing.types";

export function reviewReopening(source: ReopenSource, request: PoReopenRequest, actorId: string, at: Date) {
  const { header, lines } = source;
  if (header.updatedAt.getTime() !== Date.parse(request.expectedUpdatedAt) || header.status !== "approved") {
    throw new PurchasingError("Reload the current approved order before reopening.", 409, { code: "PO_REOPEN_STALE" });
  }
  const active = lines.filter(line => line.status !== "cancelled");
  const undispatched = canSkipSupplierDispatch({
    status: header.status, physicalStatus: header.physicalStatus, sent: !!header.sentToVendorAt,
    supplierAcknowledged: !!header.vendorAckDate, sendingSkipped: source.supplierCommitted,
  }, source.attempts);
  if (source.recommendation || isImmutableRecommendationPurchaseOrder(header) || source.history.length || source.hasCosts ||
      !undispatched || header.financialStatus !== "unbilled" || hasFulfilledLine(lines) ||
      active.some(line => line.status !== "open" || (line.cancelledQty ?? 0) !== 0)) {
    throw new PurchasingError("This order has linked activity. Use the available line or delivery changes instead.", 409,
      { code: "PO_REOPEN_COMMITTED" });
  }
  if ([header, ...lines].some(row => Object.values(row).some(value => typeof value === "number" && !Number.isSafeInteger(value)))) {
    throw new PurchasingError("The approved amounts cannot be represented exactly.", 409, { code: "PO_REOPEN_UNSAFE_AMOUNT" });
  }
  const previewVersion = costFingerprint({ action: "return_to_draft", version: 1, source, request, actorId });
  const preview = poReopenPreview.parse({
    purchaseOrderId: header.id, poNumber: header.poNumber, expectedUpdatedAt: request.expectedUpdatedAt,
    previewVersion, revisionNumber: (header.revisionNumber ?? 0) + 1, lineCount: active.length,
    currency: header.currency, totalCents: header.totalCents,
  });
  const previous = lines.reduce((latest, line) => Math.max(latest, line.updatedAt.getTime()), header.updatedAt.getTime());
  const updatedAt = new Date(Math.max(at.getTime(), previous + 1));
  return { preview, change: { actorId, updatedAt, reason: request.reason, previewVersion, revisionNumber: preview.revisionNumber } };
}
