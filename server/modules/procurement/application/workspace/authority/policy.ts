import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "@shared/utils/canonical-json";

// Unlisted actions (in particular corrections, overrides and financial
// adjustments) are never implied by either of these permissions.
const delegatedScopes = ["purchasing:view", "purchasing:approve"] as const;
// Staff links into existing owner tools use their own live permissions.
// Agent sessions cannot access those tools, even with broad underlying roles.
export const workspaceScopes = [...delegatedScopes, "purchasing:edit", "purchasing:create", "inventory:receive", "inventory:adjust"] as const;
export type WorkspaceScope = typeof workspaceScopes[number];
const cents = z.number().int().safe().nonnegative();
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._-]{0,254}$/);
const identity = z.string().min(1).max(255).refine(value => value.trim() === value);
const instant = z.string().datetime().refine(value => Number.isFinite(Date.parse(value)));

export function isAgentAccount(id: string): boolean {
  // A withdrawn or omitted binding must not turn a machine account into staff.
  return /^agent:/i.test(id);
}

// po_events.actor_id and po_status_history.changed_by are varchar(100).
// financial_command_results.actor_id records the principal in varchar(200).
// PostgreSQL counts characters, not UTF-16 code units. Never truncate identity.
const PO_AUDIT_ACTOR_LIMIT = 100;
const COMMAND_PRINCIPAL_LIMIT = 200;
export function canRecordApproval({ actorId, principalId }: Pick<WorkspaceIdentity, "actorId" | "principalId">): boolean {
  return Array.from(actorId).length <= PO_AUDIT_ACTOR_LIMIT && Array.from(principalId).length <= COMMAND_PRINCIPAL_LIMIT;
}

const delegationSchema = z.object({
  actorId: identifier.refine(value => value.startsWith("agent:") && value.length > "agent:".length),
  principalId: identity.refine(value => !isAgentAccount(value)),
  delegationId: identifier,
  enabled: z.boolean(),
  scopes: z.array(z.enum(delegatedScopes)).max(delegatedScopes.length),
  approvalLimitCents: cents.nullable(),
  validFrom: instant,
  expiresAt: instant,
}).strict().refine(row =>
  new Set(row.scopes).size === row.scopes.length &&
  (!row.enabled || row.scopes.includes("purchasing:view")) &&
  (!row.scopes.includes("purchasing:approve") || (row.approvalLimitCents !== null && canRecordApproval(row))) &&
  Date.parse(row.validFrom) < Date.parse(row.expiresAt),
);

const policySchema = z.object({
  version: z.number().positive().int().safe(),
  organizationId: identifier,
  independentApprovalFromCents: cents.nullable(),
  agents: z.array(delegationSchema),
}).strict().refine(policy =>
  new Set(policy.agents.map(row => row.actorId)).size === policy.agents.length &&
  new Set(policy.agents.map(row => row.delegationId)).size === policy.agents.length,
);

export type WorkspaceIdentity = Readonly<{
  actorType: "user" | "agent";
  actorId: string;
  principalId: string;
  delegationId: string | null;
  organizationId: string;
  policyVersion: string;
}>;

export type WorkspaceAuthority = WorkspaceIdentity & Readonly<{
  permissions: readonly WorkspaceScope[];
  canApprove: boolean;
  approvedLimitCents: number | null;
  independentApprovalFromCents: number | null;
  effectiveAt: string;
}>;

export type WorkspaceApprovalInput = {
  totalCents: number;
  createdBy: string | null;
  expectedPolicyVersion?: string;
  effectiveAt?: Date;
};

export class WorkspaceAuthorityError extends Error {
  readonly details: Readonly<{ code: string }>;
  constructor(readonly statusCode: 401 | 403 | 412 | 503, readonly code: string, message: string) {
    super(message);
    this.name = "WorkspaceAuthorityError";
    this.details = { code };
  }
}

export function authorityUnavailable(): WorkspaceAuthorityError {
  return new WorkspaceAuthorityError(503, "WORKSPACE_AUTHORITY_UNAVAILABLE", "Current procurement authority could not be verified.");
}

export function permissionDenied(): WorkspaceAuthorityError {
  return new WorkspaceAuthorityError(403, "WORKSPACE_PERMISSION_REQUIRED", "Current authority does not permit this action.");
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function parseDeploymentPolicy(raw: string | undefined) {
  // One deployment owns one organization. There is no tenant selector supplied
  // by the client. Configuration is read exactly once and never mutated.
  let supplied: unknown = { version: 1, organizationId: "echelon", independentApprovalFromCents: null, agents: [] };
  if (raw !== undefined) {
    try { supplied = JSON.parse(raw); }
    catch { return null; }
  }
  const parsed = policySchema.safeParse(supplied);
  if (!parsed.success) return null;
  const bindings = new Map(parsed.data.agents.map(row =>
    [row.actorId, Object.freeze({ ...row, scopes: Object.freeze([...row.scopes]) })] as const));
  return Object.freeze({
    organizationId: parsed.data.organizationId,
    independentApprovalFromCents: parsed.data.independentApprovalFromCents,
    version: fingerprint(parsed.data),
    bindingFor: (id: string) => bindings.get(id),
  });
}

export type DeploymentPolicy = NonNullable<ReturnType<typeof parseDeploymentPolicy>>;

export function resolveIdentity(policy: DeploymentPolicy, id: string): WorkspaceIdentity {
  if (!identity.safeParse(id).success) {
    throw new WorkspaceAuthorityError(401, "WORKSPACE_AUTHENTICATION_REQUIRED", "Sign in to continue.");
  }
  const binding = policy.bindingFor(id);
  if (isAgentAccount(id) && !binding?.enabled) throw permissionDenied();
  return Object.freeze({
    actorType: binding ? "agent" : "user",
    actorId: id,
    principalId: binding?.principalId ?? id,
    delegationId: binding?.delegationId ?? null,
    organizationId: policy.organizationId,
    policyVersion: policy.version,
  });
}

export function assertIndependentApprover(
  policy: DeploymentPolicy,
  actor: WorkspaceIdentity,
  input: WorkspaceApprovalInput,
): boolean {
  if (!cents.safeParse(input.totalCents).success) throw permissionDenied();
  const threshold = policy.independentApprovalFromCents;
  if (threshold === null || input.totalCents < threshold) return false;
  const creator = input.createdBy;
  // Self-approval through the owner's other agent is still self-approval.
  // Disabled bindings retain attribution. Missing creator evidence cannot prove independence.
  const creatorPrincipal = creator && isAgentAccount(creator) ? policy.bindingFor(creator)?.principalId : creator;
  if (!identity.safeParse(creatorPrincipal).success || creatorPrincipal === actor.principalId) {
    throw new WorkspaceAuthorityError(403, "WORKSPACE_INDEPENDENT_APPROVER_REQUIRED", "A separate approver is required for this order.");
  }
  return true;
}
