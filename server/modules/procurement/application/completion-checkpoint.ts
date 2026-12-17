import { isAgentAccount } from "./workspace/authority/policy";
import { readCommandAuthorityActor } from "../../identity/command-authority.api";
import { PurchasingError } from "../purchasing/purchasing.types";
import { recordCompletionCheckpoint, type CompletionObservation } from "../infrastructure/completion-history.repository";
import { readWorkspaceWithCompletion, type VerifiedOrderCompletion } from "./order-completion";
import type { CloseMatch } from "./order-close-match";
import type { Transaction } from "./purchase-workspace-read";

/** Identity is checked after the graph lock and before the PO lock. The pilot
 * records its approving operator explicitly. It never impersonates a session. */
export async function authorizeCompletion(tx: Parameters<typeof readCommandAuthorityActor>[0], actorId: string | undefined, automatic: boolean) {
  // Neither the pilot nor the legacy route carries a delegated closure grant.
  // The underlying account's staff-role assignments cannot substitute for it.
  const staff = actorId && actorId === actorId.trim() && !isAgentAccount(actorId);
  const actor = staff ? await readCommandAuthorityActor(tx, actorId) : null;
  const required = automatic ? ["purchasing:view", "purchasing:approve"] : ["purchasing:create"];
  if (!actor?.active || required.some(permission => !actor.permissions.includes(permission))) {
    throw new PurchasingError("An active purchasing operator is required.", 403, { code: "PO_COMPLETION_AUTHORITY" });
  }
  return actor.userId;
}

export async function inspectCompletion(tx: Transaction, id: number, match?: CloseMatch) {
  const result = await readWorkspaceWithCompletion(tx, id, match);
  if (!result) throw new PurchasingError("Purchase order not found", 404, { code: "PO_COMPLETION_NOT_FOUND" });
  return result.decision;
}

export async function checkpointCompletion(
  tx: Transaction, observation: CompletionObservation, requireClosed: boolean, match?: CloseMatch,
) {
  const decision = await inspectCompletion(tx, observation.purchaseOrderId, match);
  if (requireClosed && decision.completion.state !== "closed") throwCompletionConflict(decision);
  return saveObservation(tx, observation, decision);
}

export function throwCompletionConflict(decision: VerifiedOrderCompletion): never {
  const { completion } = decision;
  throw new PurchasingError("Finish receiving, reconcile bills and approve final costs before closing.", 409, {
    code: "PO_COMPLETION_PENDING", purchaseOrderId: decision.purchaseOrderId,
    physical: completion.physical.state, financial: completion.financial.state, costing: completion.costing.state,
    reasons: decision.evidence.issueCodes,
  });
}

export async function saveObservation(tx: Transaction, observation: CompletionObservation, decision: VerifiedOrderCompletion) {
  const checkpointId = await recordCompletionCheckpoint(tx, observation, decision);
  return { checkpointId, state: decision.completion.state, version: decision.version };
}
