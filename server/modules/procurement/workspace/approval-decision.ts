import type { Transaction } from "../application/purchase-workspace-read";
import { PurchasingError } from "../purchasing/purchasing.types";
import type { ApprovalContext } from "../purchasing/workspace-approval";
import {
  WorkspaceAuthorityError, authorizeLegacyApproval, authorizeWorkspaceApproval, canRecordApproval, workspaceIdentity,
} from "./authority";
import { composeOrderView } from "./order-view";
import { readWorkspaceSnapshot } from "./snapshot";

export function requireLegacyApprovalIdentity(userId: string) {
  try {
    const identity = workspaceIdentity(userId);
    if (identity.actorType !== "user") throw new WorkspaceAuthorityError(403, "WORKSPACE_AGENT_ROUTE_REQUIRED", "Use the authorized order workspace.");
    if (!canRecordApproval(identity)) throw new WorkspaceAuthorityError(403, "WORKSPACE_APPROVAL_ID_INVALID", "Approval identity cannot be recorded.");
    return identity;
  } catch (error) {
    if (error instanceof WorkspaceAuthorityError) throw new PurchasingError(error.message, error.statusCode, error.details);
    throw error;
  }
}

export function legacyApprovalDecision(
  userId: string | undefined, createdBy: string | null, totalCents: number, effectiveAt: Date, automatic = false,
) {
  if (!userId) throw new PurchasingError("An authenticated approver is required.", 403, { code: "PO_APPROVAL_ACTOR_REQUIRED" });
  try {
    const authority = authorizeLegacyApproval(userId, { totalCents, createdBy });
    if (automatic && authority.independentApprovalRequired) {
      throw new PurchasingError("An independent approver must explicitly approve this order before sending.", 403, {
        code: "WORKSPACE_EXPLICIT_APPROVAL_REQUIRED",
      });
    }
    return { ...authority, effectiveAt: effectiveAt.toISOString() };
  } catch (error) {
    if (error instanceof WorkspaceAuthorityError) throw new PurchasingError(error.message, error.statusCode, error.details);
    throw error;
  }
}

/** Called only after Purchasing locks the order, lines and matching tier.
 * Never reuse the browser's balances, capabilities or principal. */
export async function confirmWorkspaceReview(
  tx: Transaction, context: ApprovalContext, orderId: number, actorId: string,
  createdBy: string | null, totalCents: number,
) {
  const { identity, version, key } = context;
  if (identity.actorId !== actorId) throw new WorkspaceAuthorityError(403, "WORKSPACE_ACTOR_CHANGED", "Sign in again.");
  const authority = await authorizeWorkspaceApproval(tx, identity, { totalCents, createdBy });
  const snapshot = await readWorkspaceSnapshot(tx, orderId);
  const view = snapshot && await composeOrderView(tx, snapshot, authority, true);
  if (!view?.approvalReview || view.version !== version) {
    throw new PurchasingError("The reviewed order changed. Reload the order.", 412, { code: "WORKSPACE_REVIEW_CHANGED" });
  }
  return {
    actorId, actorType: authority.actorType, principalId: authority.principalId, organizationId: authority.organizationId,
    delegationId: authority.delegationId, policyVersion: authority.policyVersion, effectiveAt: authority.effectiveAt,
    approvedLimitCents: authority.approvedLimitCents, independentApprovalFromCents: authority.independentApprovalFromCents,
    reviewedVersion: version, commandKey: key,
  };
}
