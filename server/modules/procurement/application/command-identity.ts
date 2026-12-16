import { createHash } from "node:crypto";
import { canonicalJson } from "@shared/utils/canonical-json";
import type { WorkspaceIdentity } from "./workspace/authority";
import type { FinancialCommandIntent } from "../../../platform/commands/transactional-command.service";

export const commandDigest = (value: unknown): string =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");

/** Policy revisions affect review, never the identity used to recover a
 * committed result. A key belongs to one principal across purchase actions. */
export function commandIntent(
  { actorType, actorId, principalId, organizationId, delegationId }: WorkspaceIdentity, key: string,
): FinancialCommandIntent {
  return {
    operatorHash: commandDigest({ actorType, actorId, principalId, organizationId, delegationId }),
    scopeHash: commandDigest({ organizationId, principalId, key }),
  };
}
