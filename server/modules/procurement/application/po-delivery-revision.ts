import { asc, eq, sql } from "drizzle-orm";
import type { DeliveryScheduleCommand } from "@shared/procurement/po-delivery-schedule";
import { readIntegerCents } from "@shared/money-read";
import { poApprovalTiers, purchaseOrderLines, purchaseOrders, warehouseSettings } from "@shared/schema";
import { buildPurchaseApprovalSnapshot, PurchaseApprovalAuthorityError } from "../domain/purchase-order-approval.policy";
import type { AmendmentTransaction } from "../infrastructure/po-quantity-amendment.repository";
import { readMatchingApprovalTier } from "../purchasing/approval-policy-reader";
import { PG_INTEGER_MAX, PurchasingError, type PurchasingBaseContext } from "../purchasing/purchasing.types";
import { requireApprovedSupplierCopy } from "./po-dispatch.service";
import { purchaseApprovalLinesFingerprint } from "./purchase-approval-review";
import { legacyApprovalDecision } from "./workspace/approval-decision";

/** A requested date is part of the supplier document. Only a reviewed,
 * current approval can replace its pinned copy. The vendor's confirmation
 * is operational evidence and does not rewrite the requested date. */
export async function approveRequestedDeliveryChange(
  ctx: PurchasingBaseContext, tx: AmendmentTransaction, po: typeof purchaseOrders.$inferSelect,
  actorId: string, input: Pick<DeliveryScheduleCommand, "approval" | "notes">,
) {
  const totalCents = readIntegerCents(po.totalCents, "purchase total", true);
  const revisionNumber = (po.revisionNumber ?? 0) + 1;
  if (!input.approval?.approveRequestedDate || !input.notes?.trim()) {
    throw new PurchasingError("Approve the requested date and give a reason for changing the supplier copy.", 409,
      { code: "PO_DELIVERY_APPROVAL_REQUIRED" });
  }
  if (input.approval.expectedTotalCents !== totalCents || revisionNumber < 1 || revisionNumber > PG_INTEGER_MAX) {
    throw new PurchasingError("Review the current purchase amount and revision before approving the new date.", 409,
      { code: "PO_DELIVERY_SCHEDULE_CONFLICT" });
  }
  const actor = await ctx.readApprovalActor(tx, actorId);
  const lines = await tx.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, po.id))
    .orderBy(asc(purchaseOrderLines.id)).for("update");
  // Match amendment policy locks, including newly inserted approval tiers.
  await tx.execute(sql`LOCK TABLE ${warehouseSettings}, ${poApprovalTiers} IN SHARE MODE`);
  const { requireApproval } = await ctx.getProcurementSettingsTx(tx);
  const tier = requireApproval ? await readMatchingApprovalTier(tx, totalCents) : null;
  try {
    const approval = buildPurchaseApprovalSnapshot({ actor, totalCents, requireApproval, tier });
    const decision = legacyApprovalDecision(actorId, po.createdBy, totalCents, ctx.now());
    const previousCopyId = await requireApprovedSupplierCopy(tx, po.id, po.status !== "approved");
    return {
      revisionNumber, approval, decision, previousCopyId,
      reviewedLinesFingerprint: purchaseApprovalLinesFingerprint(lines),
    };
  } catch (error) {
    if (error instanceof PurchaseApprovalAuthorityError) throw new PurchasingError(error.message, error.statusCode, error.details);
    throw error;
  }
}
