import type { Request } from "express";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { readCommandAuthorityActor, type CommandAuthorityActor } from "../../../../identity/command-authority.api";
import type { PurchaseApprovalIdentityTransaction } from "../../../../identity/purchase-approval-authority.api";
import {
  assertIndependentApprover, authorityUnavailable, canRecordApproval, fingerprint, parseDeploymentPolicy,
  permissionDenied, resolveIdentity, workspaceScopes, WorkspaceAuthorityError,
  type WorkspaceApprovalInput, type WorkspaceAuthority, type WorkspaceIdentity,
} from "./policy";
import { staffPrincipalId } from "./session";

export { WorkspaceAuthorityError, canRecordApproval, isAgentAccount } from "./policy";
export type { WorkspaceApprovalInput, WorkspaceAuthority, WorkspaceIdentity, WorkspaceScope } from "./policy";
export { restrictProcurementAgents } from "./session";

type AuthorityTx = PurchaseApprovalIdentityTransaction;

async function effectiveTime(tx: AuthorityTx, injected?: Date): Promise<string> {
  if (injected !== undefined) {
    if (!(injected instanceof Date) || !Number.isFinite(injected.getTime())) throw authorityUnavailable();
    return injected.toISOString();
  }
  // A transaction may have waited for a grant lock. Evaluate expiry at the
  // authorization statement after that wait, not when the transaction began.
  const result = await tx.execute(sql`
    SELECT to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "effectiveAt"
  `);
  return z.object({ effectiveAt: z.string().datetime() }).parse(result.rows[0]).effectiveAt;
}

function requireVersion(current: string, expected?: string): void {
  if (expected !== undefined && expected !== current) {
    throw new WorkspaceAuthorityError(412, "WORKSPACE_POLICY_CHANGED", "Your authority changed. Reload the order and review it again.");
  }
}

/** Use the same resolver for the workspace, approval owner and recovery paths.
 * The factory allows isolated policies in tests. Production uses one process snapshot. */
export function createWorkspaceAuthority(configuration: string | undefined) {
  const deployment = parseDeploymentPolicy(configuration);
  function policy() {
    if (!deployment) throw authorityUnavailable();
    return deployment;
  }

  function workspaceIdentity(userId: string): WorkspaceIdentity {
    return resolveIdentity(policy(), userId);
  }

  function workspaceSession(req: Request): WorkspaceIdentity {
    return workspaceIdentity(staffPrincipalId(req));
  }

  async function currentAuthority(
    tx: AuthorityTx, supplied: WorkspaceIdentity, lock: boolean, at?: Date,
  ): Promise<WorkspaceAuthority> {
    const actor = workspaceIdentity(supplied.actorId);
    if (actor.actorType !== supplied.actorType || actor.principalId !== supplied.principalId
      || actor.organizationId !== supplied.organizationId || actor.delegationId !== supplied.delegationId) {
      throw permissionDenied();
    }
    requireVersion(actor.policyVersion, supplied.policyVersion);
    const binding = policy().bindingFor(actor.actorId);
    const grants: CommandAuthorityActor[] = [];
    try {
      for (const userId of [...new Set([actor.actorId, actor.principalId])].sort()) {
        const evidence = await readCommandAuthorityActor(tx, userId, { lock });
        if (!evidence.active || evidence.userId !== userId) throw permissionDenied();
        grants.push(evidence);
      }
      const effectiveAt = await effectiveTime(tx, at);
      const now = Date.parse(effectiveAt);
      if (binding && (now < Date.parse(binding.validFrom) || now >= Date.parse(binding.expiresAt))) {
        throw new WorkspaceAuthorityError(403, "WORKSPACE_DELEGATION_INACTIVE", "The delegation is outside its authorized time window.");
      }
      // No scoped grant is interpreted as global. Apply the same allowlist to
      // the principal and operator so delegation cannot amplify authority.
      const permissions = workspaceScopes.filter(scope =>
        (scope !== "purchasing:approve" || canRecordApproval(actor)) &&
        (!binding || binding.scopes.some(granted => granted === scope)) && grants.every(row => row.permissions.includes(scope)));
      if (!permissions.includes("purchasing:view")) throw permissionDenied();
      return Object.freeze({
        ...actor, permissions: Object.freeze(permissions),
        policyVersion: fingerprint({ deployment: actor.policyVersion, grants }),
        canApprove: permissions.includes("purchasing:approve"),
        approvedLimitCents: binding?.approvalLimitCents ?? null,
        independentApprovalFromCents: policy().independentApprovalFromCents,
        effectiveAt,
      });
    } catch (error) {
      if (error instanceof WorkspaceAuthorityError) throw error;
      throw authorityUnavailable();
    }
  }

  function authorizeWorkspaceRead(tx: AuthorityTx, actor: WorkspaceIdentity, options: { effectiveAt?: Date } = {}) {
    return currentAuthority(tx, actor, false, options.effectiveAt);
  }

  function assertCanApprove(authority: WorkspaceAuthority, input: WorkspaceApprovalInput): void {
    if (!authority.canApprove) throw permissionDenied();
    if (authority.approvedLimitCents !== null && input.totalCents > authority.approvedLimitCents) {
      throw new WorkspaceAuthorityError(403, "WORKSPACE_APPROVAL_LIMIT", "The order exceeds the delegated approval limit.");
    }
    assertIndependentApprover(policy(), authority, input);
  }

  /** Presentation only. The approval owner re-evaluates its tier and the current
   * delegation against locked terms even after a successful preview. */
  function canApproveWorkspaceOrder(authority: WorkspaceAuthority, input: WorkspaceApprovalInput): boolean {
    try {
      assertCanApprove(authority, input);
      return true;
    } catch (error) {
      if (error instanceof WorkspaceAuthorityError && error.statusCode === 403) return false;
      throw error;
    }
  }

  async function authorizeWorkspaceApproval(
    tx: AuthorityTx, actor: WorkspaceIdentity, input: WorkspaceApprovalInput, options: { lock?: boolean } = {},
  ): Promise<WorkspaceAuthority> {
    const authority = await currentAuthority(tx, actor, options.lock !== false, input.effectiveAt);
    requireVersion(authority.policyVersion, input.expectedPolicyVersion);
    assertCanApprove(authority, input);
    return authority;
  }

  /** Only the human compatibility adapter. Purchasing also checks its locked
   * role, explicit approval grant and amount tier in the same transaction. */
  function authorizeLegacyApproval(userId: string, input: WorkspaceApprovalInput): WorkspaceIdentity & Readonly<{ independentApprovalRequired: boolean }> {
    const actor = workspaceIdentity(userId);
    if (actor.actorType !== "user" || !canRecordApproval(actor)) throw permissionDenied();
    requireVersion(actor.policyVersion, input.expectedPolicyVersion);
    const independentApprovalRequired = assertIndependentApprover(policy(), actor, input);
    return Object.freeze({ ...actor, independentApprovalRequired });
  }

  return Object.freeze({
    workspaceIdentity, workspaceSession, authorizeWorkspaceRead, authorizeWorkspaceApproval,
    canApproveWorkspaceOrder, authorizeLegacyApproval,
  });
}

export const {
  workspaceIdentity, workspaceSession, authorizeWorkspaceRead, authorizeWorkspaceApproval,
  canApproveWorkspaceOrder, authorizeLegacyApproval,
} = createWorkspaceAuthority(process.env.ECHELON_PROCUREMENT_POLICY);
