import { createHash } from "node:crypto";
import { canonicalJson } from "@shared/utils/canonical-json";
import type { FinancialCommandIntent } from "../../../platform/commands/transactional-command.service";
import type { WorkspaceIdentity } from "../application/workspace/authority";

export const legacyApprovalCommand = "procurement.purchase_order.approve";
export const approvalDigest = (value: unknown): string =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");

/** One principal cannot reuse a key through another operator, PO or adapter.
 * Policy revisions affect the review, never the identity used to recover it. */
export function approvalIntent(
  { actorType, actorId, principalId, organizationId, delegationId }: WorkspaceIdentity, key: string,
): FinancialCommandIntent {
  return {
    operatorHash: approvalDigest({ actorType, actorId, principalId, organizationId, delegationId }),
    scopeHash: approvalDigest({ organizationId, principalId, key }),
    legacyCommandName: legacyApprovalCommand,
  };
}
