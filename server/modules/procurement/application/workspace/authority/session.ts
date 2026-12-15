import type { Request, RequestHandler } from "express";
import { isAgentAccount, permissionDenied, WorkspaceAuthorityError } from "./policy";

const orderPath = /^\/api\/v1\/procurement\/orders\/[1-9][0-9]*$/;
const approvePath = /^\/api\/v1\/procurement\/orders\/[1-9][0-9]*\/approve$/;
const commandPath = /^\/api\/v1\/procurement\/commands\/([^/?#]+)$/;
const commandKey = /^[A-Za-z0-9][A-Za-z0-9._:/-]{7,199}$/;

function allowedAgentRequest(method: string, path: string): boolean {
  if (method === "POST") return approvePath.test(path);
  if (method !== "GET") return false;
  if (orderPath.test(path)) return true;
  const command = commandPath.exec(path);
  if (!command) return false;
  try { return commandKey.test(decodeURIComponent(command[1])); }
  catch { return false; }
}

/** Mount immediately after the verified staff session gate, before any application
 * routes. Login establishes a session. A machine session cannot use staff routes,
 * even after removal of its delegation. The owner still checks live authorization. */
export const restrictProcurementAgents: RequestHandler = (req, res, next) => {
  const id = req.session?.user?.id ?? req.session?.staffCredentialCompletion?.user.id;
  if (!id || !isAgentAccount(id)) return next();
  // The active URL is the target Express will dispatch. An earlier rewrite
  // must never authorize a different handler via a permitted original URL.
  if (req.url === req.originalUrl) {
    if (req.method === "POST" && req.url === "/api/auth/logout") return next();
    if (req.session.user && allowedAgentRequest(req.method, req.url)) return next();
  }
  const denied = permissionDenied();
  res.status(denied.statusCode).json({ code: denied.code, error: denied.message });
};

// No request data is an identity source. Reject common impersonation attempts
// explicitly, in addition to strict per-route query and body contracts.
const identityClaims = ["actorId", "actorType", "principalId", "delegationId", "organizationId", "userId", "agentId"] as const;
const identityHeaders = ["x-actor-id", "x-actor-type", "x-principal-id", "x-delegation-id", "x-organization-id", "x-user-id", "x-agent-id"] as const;

export function staffPrincipalId(req: Request): string {
  const id = req.session?.user?.id;
  if (!id || req.session.staffCredentialCompletion) {
    throw new WorkspaceAuthorityError(401, "WORKSPACE_AUTHENTICATION_REQUIRED", "Sign in to continue.");
  }
  if (identityHeaders.some(header => req.headers[header] !== undefined)
      || identityClaims.some(key => Object.hasOwn(req.body ?? {}, key) || Object.hasOwn(req.query ?? {}, key))) {
    throw new WorkspaceAuthorityError(403, "WORKSPACE_DISALLOWED_IDENTITY", "Identity is determined by your authenticated session.");
  }
  return id;
}
