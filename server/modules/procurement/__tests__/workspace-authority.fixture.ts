export const delegation = {
  actorId: "agent:buy",
  principalId: "owner",
  delegationId: "purchase-agent-1",
  enabled: true,
  scopes: ["purchasing:view", "purchasing:approve"],
  approvalLimitCents: 5000,
  validFrom: "2026-01-01T00:00:00.000Z",
  expiresAt: "2027-01-01T00:00:00.000Z",
};

export const approvedTerms = {
  totalCents: 5000,
  createdBy: "creator",
  effectiveAt: new Date(delegation.validFrom),
};

export function configuration(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    version: 1,
    organizationId: "example",
    agents: [delegation],
    independentApprovalFromCents: null,
    ...overrides,
  });
}
