import type { WorkspaceIdentity } from "../application/workspace/authority";
import { commandIntent } from "../application/command-identity";

export { commandDigest as approvalDigest } from "../application/command-identity";
export const legacyApprovalCommand = "procurement.purchase_order.approve";

export function approvalIntent(identity: WorkspaceIdentity, key: string) {
  return { ...commandIntent(identity, key), legacyCommandName: legacyApprovalCommand };
}
