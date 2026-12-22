import { dropshipSandboxOrigin } from "../../domain/dropship-sandbox";
import { DropshipError } from "../../domain/errors";
import { normalizeDropshipOAuthReturnTo } from "../../domain/store-connection";
import { DEFAULT_DROPSHIP_PORTAL_ORIGIN } from "../../domain/shopify-oauth-config";

export function resolveDropshipOAuthPortal(): { portalUrl: string; sandbox: boolean } {
  const sandbox = dropshipSandboxOrigin();
  if (sandbox) return { portalUrl: sandbox, sandbox: true };
  const portal = new URL(process.env.DROPSHIP_PORTAL_URL || DEFAULT_DROPSHIP_PORTAL_ORIGIN);
  if (portal.protocol !== "https:" && portal.protocol !== "http:") {
    throw new DropshipError("DROPSHIP_PORTAL_URL_INVALID", "Configure a valid portal URL.");
  }
  return { portalUrl: portal.origin, sandbox: false };
}

export function buildDropshipPortalOAuthRedirect(input: {
  portalUrl: string;
  sandbox?: boolean;
  status: "connected" | "error";
  returnTo: string | null;
  errorCode?: string;
}): string {
  const returnTo = input.returnTo === null
    ? null
    : normalizeDropshipOAuthReturnTo(input.returnTo);
  // URL parsing strips embedded tabs and newlines, which can turn a path into a network URL.
  const path = returnTo || "/settings";
  if (!URL.canParse(path, input.portalUrl) || /[\t\n\r]/.test(path)) {
    throw new DropshipError("DROPSHIP_INVALID_OAUTH_RETURN_TO", "Invalid OAuth return path.");
  }
  const url = new URL(path, input.portalUrl);
  if (url.origin !== new URL(input.portalUrl).origin) {
    throw new DropshipError("DROPSHIP_INVALID_OAUTH_RETURN_TO", "OAuth return must stay on the portal.");
  }
  // On isolated hosts App.tsx mounts the vendor portal under /dropship-portal.
  // Validate the parsed path so dot segments cannot redirect into a staff route.
  if (input.sandbox) {
    const page = url.pathname.replace(/^\/dropship-portal\//, "/");
    if (page !== "/settings" && page !== "/onboarding") {
      throw new DropshipError("DROPSHIP_INVALID_OAUTH_RETURN_TO", "OAuth must return to a store connection page.");
    }
    url.pathname = `/dropship-portal${page}`;
  }
  url.searchParams.set("storeConnection", input.status);
  if (input.errorCode) {
    url.searchParams.set("error", input.errorCode);
  }
  return url.toString();
}
