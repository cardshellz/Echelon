import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { createWorkspaceAuthority, restrictProcurementAgents } from "../../application/workspace/authority";
import { createStaffSessionGate } from "../../../identity/staff-session.api";
import { approvedTerms, configuration, delegation } from "../workspace-authority.fixture";

// Exercise the real staff gate without opening an application database.
vi.mock("../../../../db", () => ({ db: {} }));

const policy = createWorkspaceAuthority(configuration());
function request(id: string | null, fields: Partial<Request> = {}): Request {
  return {
    session: { user: id === null ? null : { id, role: "admin" } },
    headers: {}, query: {}, ...fields,
  } as Request;
}

describe("workspace deployment and origin of identity", () => {
  it("retains single-human self-approval and reserves the machine namespace when policy is absent", () => {
    const human = createWorkspaceAuthority(undefined);
    expect(human.authorizeLegacyApproval("owner", { ...approvedTerms, createdBy: "owner" }))
      .toMatchObject({ actorId: "owner", actorType: "user", principalId: "owner", delegationId: null, independentApprovalRequired: false });
    expect(() => human.workspaceSession(request(delegation.actorId))).toThrowError(expect.objectContaining({ statusCode: 403 }));
  });

  it.each([
    "", "{", "null", "[]", configuration({ version: 0 }), configuration({ extra: true }),
    configuration({ agents: [delegation, delegation] }),
    configuration({ agents: [delegation, { ...delegation, actorId: "agent:other" }] }),
    configuration({ independentApprovalFromCents: -1 }),
    ...[
      { actorId: "agent:" + "a".repeat(95) }, { principalId: "p".repeat(201) },
      { actorId: "ordinary-user" }, { principalId: "agent:other" }, { enabled: "false" },
      { scopes: ["*"] }, { scopes: ["purchasing:approve"] },
      { scopes: ["purchasing:view", "purchasing:view"] },
      { scopes: ["purchasing:view", "purchasing:override"] },
      { approvalLimitCents: null }, { approvalLimitCents: Number.MAX_SAFE_INTEGER + 1 },
      { approvalLimitCents: 1.5 }, { approvalLimitCents: -1 },
      { expiresAt: "not-a-date" }, { validFrom: delegation.expiresAt },
    ].map(change => configuration({ agents: [{ ...delegation, ...change }] })),
  ])("invalid or ambiguous policy #%# never grants staff defaults", raw => {
    const broken = createWorkspaceAuthority(raw);
    expect(() => broken.workspaceSession(request("owner"))).toThrowError(expect.objectContaining({ statusCode: 503 }));
    expect(() => broken.authorizeLegacyApproval("owner", approvedTerms)).toThrowError(expect.objectContaining({ statusCode: 503 }));
  });

  it("binds approval to IDs that fit both the archive and command ledger without losing read-only access", () => {
    const maxActor = "agent:" + "b".repeat(94);
    const maxPrincipal = "p".repeat(200);
    const agent = { ...delegation, actorId: maxActor, principalId: maxPrincipal };
    const valid = createWorkspaceAuthority(configuration({ agents: [agent] }));
    expect(valid.workspaceIdentity(maxActor)).toMatchObject({ actorId: maxActor, principalId: maxPrincipal });
    const readOnly = { ...agent, actorId: maxActor + "a", principalId: maxPrincipal + "p", scopes: ["purchasing:view"], approvalLimitCents: null };
    expect(createWorkspaceAuthority(configuration({ agents: [readOnly] })).workspaceIdentity(readOnly.actorId))
      .toMatchObject({ actorType: "agent", principalId: readOnly.principalId });
    const human = "h".repeat(100);
    expect(valid.authorizeLegacyApproval(human, approvedTerms).actorId).toBe(human);
    expect(valid.workspaceIdentity(human + "h").actorType).toBe("user");
    expect(() => valid.authorizeLegacyApproval(human + "h", approvedTerms))
      .toThrowError(expect.objectContaining({ statusCode: 403 }));
  });

  it("identifies a delegation from the authenticated account only", () => {
    const actor = policy.workspaceSession(request(delegation.actorId));
    expect(Object.isFrozen(actor)).toBe(true);
    expect(actor).toMatchObject({ actorType: "agent", actorId: delegation.actorId, principalId: "owner",
      delegationId: delegation.delegationId, organizationId: "example" });
    expect(() => policy.authorizeLegacyApproval(actor.actorId, approvedTerms))
      .toThrowError(expect.objectContaining({ statusCode: 403 }));
    expect(() => policy.workspaceSession(request(null))).toThrowError(expect.objectContaining({ statusCode: 401 }));
    const disabled = createWorkspaceAuthority(configuration({ agents: [{ ...delegation, enabled: false }] }));
    expect(() => disabled.workspaceSession(request(delegation.actorId))).toThrowError(expect.objectContaining({ statusCode: 403 }));
  });

  it.each(["staff", delegation.actorId])("forbids acting as another identity from %s", actor => {
    for (const fields of [
      { headers: { "x-principal-id": "owner" } }, { body: { actorType: "user" } },
      { body: { delegationId: "borrowed" } }, { body: { principalId: "owner" } },
      { query: { actorId: "owner" } }, { query: { organizationId: "borrowed" } },
    ]) {
      expect(() => policy.workspaceSession(request(actor, fields)))
        .toThrowError(expect.objectContaining({ code: "WORKSPACE_DISALLOWED_IDENTITY" }));
    }
  });

  it("denies independence at the threshold for human creators and their other agents, including retired ones", () => {
    const rules = createWorkspaceAuthority(configuration({ independentApprovalFromCents: 5000,
      agents: [delegation, { ...delegation, actorId: "agent:former", delegationId: "former", enabled: false }] }));
    for (const createdBy of ["owner", "agent:buy", "agent:former", "agent:unknown", null, ""]) {
      expect(() => rules.authorizeLegacyApproval("owner", { ...approvedTerms, createdBy }))
        .toThrowError(expect.objectContaining({ code: "WORKSPACE_INDEPENDENT_APPROVER_REQUIRED" }));
    }
    expect(rules.authorizeLegacyApproval("owner", { ...approvedTerms, createdBy: "owner", totalCents: 4999 }).independentApprovalRequired).toBe(false);
    expect(rules.authorizeLegacyApproval("other", { ...approvedTerms, createdBy: "owner" })).toMatchObject({
      actorId: "other", independentApprovalRequired: true,
    });
  });
});

describe("machine session transport restriction", () => {
  const prefix = "/api/v1/procurement";
  function route(method: string, originalUrl: string, actorId: string | null = delegation.actorId) {
    const next = vi.fn();
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    restrictProcurementAgents(request(actorId, { method, originalUrl, url: originalUrl }), res as unknown as Response, next);
    return { next, res };
  }

  it.each([
    ["GET", prefix + "/orders/42"], ["POST", prefix + "/orders/42/approve"],
    ["GET", prefix + "/commands/intent%3Apo%2F123"], ["POST", "/api/auth/logout"],
  ])("passes only canonical %s %s to the owner", (method, path) => {
    expect(route(method, path).next).toHaveBeenCalledOnce();
  });

  it.each([
    ["GET", "/api/auth/me"], ["GET", "/api/purchase-orders/42"], ["POST", "/api/purchase-orders/42/approve"],
    ["HEAD", prefix + "/orders/42"], ["POST", prefix + "/orders/42"], ["GET", prefix + "/orders/42/approve"],
    ["POST", prefix + "/orders/42/approve/"], ["GET", prefix + "/orders/1?actorId=owner"],
    ["GET", prefix + "/orders/0"], ["GET", prefix + "/orders/002"], ["GET", prefix + "/orders/2%2f.."],
    ["GET", prefix + "/commands/short"], ["GET", prefix + "/commands/long-key/12345"],
    ["GET", prefix + "/commands/long-key%"], ["GET", prefix + "/commands/long-key%252F"],
    ["GET", prefix + "/commands/long-key%00"], ["DELETE", "/api/auth/logout"],
  ])("denies %s %s before owner routing", (method, path) => {
    const { next, res } = route(method, path);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it("preserves non-agent staff requests and login for users without a session", () => {
    expect(route("POST", "/api/auth/login", null).next).toHaveBeenCalledOnce();
    expect(route("POST", "/api/purchase-orders/42/approve", "human").next).toHaveBeenCalledOnce();
  });
});

describe("credential gate and agent route restriction together", () => {
  const current = "8f88445c-4d95-41fb-9b48-7359a34f5faf";
  const path = "/api/v1/procurement/orders/42";
  async function gate(id: string, originalUrl: string, options: {
    proof?: string; mustChangePassword?: boolean; method?: string; rewrittenUrl?: string;
  } = {}) {
    const req = request(id, {
      method: options.method ?? "GET", path: originalUrl, originalUrl, url: options.rewrittenUrl ?? originalUrl,
    });
    req.session.staffCredentialVersion = options.proof ?? current;
    const read = vi.fn(async (userId: string) => ({
      userId, credentialVersion: current, mustChangePassword: options.mustChangePassword ?? false, lastOperationId: null,
    }));
    const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    const res = response as unknown as Response;
    const route = vi.fn();
    await createStaffSessionGate(read)(req, res, () => restrictProcurementAgents(req, res, route));
    return { req, read, response, route };
  }

  it("requires the original, current credential before using the authenticated agent", async () => {
    const accepted = await gate(delegation.actorId, path);
    expect(accepted.route).toHaveBeenCalledOnce();
    expect(accepted.read).toHaveBeenCalledWith(delegation.actorId);
    expect(policy.workspaceSession(accepted.req)).toMatchObject({ actorId: delegation.actorId, actorType: "agent" });
    const stale = await gate(delegation.actorId, path, { proof: "616a78d6-bd3a-430f-86a1-676f4ae896b4" });
    expect(stale.req.session.user).toBeUndefined();
    expect(() => policy.workspaceSession(stale.req)).toThrowError(expect.objectContaining({ statusCode: 401 }));
    const incomplete = await gate(delegation.actorId, path, { mustChangePassword: true });
    expect(incomplete.route).not.toHaveBeenCalled();
    expect(() => policy.workspaceSession(incomplete.req)).toThrowError(expect.objectContaining({ statusCode: 401 }));
  });

  it("never turns an unbound machine into staff, including case variants", async () => {
    for (const actorId of ["agent:withdrawn", "AGENT:buy"]) {
      expect((await gate(actorId, "/api/auth/me")).route).not.toHaveBeenCalled();
      const session = await gate(actorId, path);
      expect(() => policy.workspaceSession(session.req)).toThrowError(expect.objectContaining({ statusCode: 403 }));
    }
  });

  it("only trusts the staff account ID, never username, role, credentials in body or alias headers", async () => {
    const { req } = await gate("human", path);
    req.session.user!.username = delegation.actorId;
    req.body = { user: { id: delegation.actorId }, role: "agent" };
    req.headers["x-forwarded-user"] = delegation.actorId;
    expect(policy.workspaceSession(req)).toMatchObject({ actorType: "user", actorId: "human", principalId: "human" });
  });

  it.each([
    "/api/purchase-orders/42/send-pdf", "/api/purchase-orders/42/send-to-vendor",
    "/api/purchase-orders/42/submit", "/api/purchase-orders/42/approve",
    "/API/V1/procurement/orders/42/approve", path + "/approve/", path + "/approve?override=true",
    path + "/%61pprove", path + "/approve%2F..", path + "//approve",
  ])("keeps authenticated agents out of aliases such as %s", async target => {
    const blocked = await gate(delegation.actorId, target, { method: "POST" });
    expect(blocked.route).not.toHaveBeenCalled();
    expect(blocked.response.status).toHaveBeenCalledWith(403);
  });

  it("rejects a workspace URL rewritten to a staff route", async () => {
    const result = await gate(delegation.actorId, path, { rewrittenUrl: "/api/auth/me" });
    expect(result.route).not.toHaveBeenCalled();
  });
});
