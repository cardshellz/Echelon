import type { WorkspaceSnapshot } from "@shared/procurement/workspace";
import { readPurchaseApprovalActor } from "../../identity/purchase-approval-authority.api";
import type { Transaction } from "../application/purchase-workspace-read";
import { buildPurchaseApprovalSnapshot, PurchaseApprovalAuthorityError } from "../domain/purchase-order-approval.policy";
import { readProcurementSettings } from "../infrastructure/procurement-settings.repository";
import { readMatchingApprovalTier } from "./approval-policy-reader";

/** The identical tier decision applies to actor and principal. View callers
 * hold a repeatable snapshot. The command uses transaction-held policy locks. */
export async function approvalPreview(
  tx: Transaction, order: WorkspaceSnapshot["order"],
  actors: { actorId: string; principalId: string }, lock: boolean,
) {
  if (order.totalCents === null || order.currency !== "USD" || order.physicalStatus !== "draft"
      || !["draft", "pending_approval"].includes(order.status)) return null;
  const { settings } = await readProcurementSettings(tx, lock ? "share" : undefined);
  const tier = settings.requireApproval ? await readMatchingApprovalTier(tx, order.totalCents, lock) : null;
  const evidence = [];
  try {
    for (const userId of [...new Set([actors.actorId, actors.principalId])].sort()) {
      const actor = await readPurchaseApprovalActor(tx, userId, { lock });
      evidence.push(buildPurchaseApprovalSnapshot({
        actor, tier, totalCents: order.totalCents, requireApproval: settings.requireApproval,
      }));
    }
  } catch (error) {
    if (!lock && error instanceof PurchaseApprovalAuthorityError && error.statusCode === 403) return null;
    throw error;
  }
  return { revision: settings.revision, evidence };
}
