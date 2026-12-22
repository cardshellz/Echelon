import { isIPv4 } from "node:net";
import { DropshipError } from "./errors";

/** Existing deployments have no flag. A configured value must never fall back
 * to live behavior because it is empty, misspelled, or loosely truthy. */
export function requireDropshipSandbox(environment: NodeJS.ProcessEnv = process.env): boolean {
  const value = environment.DROPSHIP_REQUIRE_SANDBOX;
  if (value === "true") return true;
  const hasSandboxSettings = environment.DROPSHIP_SANDBOX_ORIGIN !== undefined
    || Object.keys(environment).some(key => /^DROPSHIP_SANDBOX_(?:SMTP|MAIL|EMAIL)(?:_|$)/i.test(key))
    || environment.DROPSHIP_EBAY_SANDBOX_SELLER_ID !== undefined
    || environment.DROPSHIP_SHOPIFY_SANDBOX_SHOPS !== undefined
    || environment.DROPSHIP_STRIPE_SANDBOX_ACCOUNT_ID !== undefined;
  if (!hasSandboxSettings && (value === undefined || value === "false")) return false;
  throw new DropshipError(
    "DROPSHIP_SANDBOX_MODE_INVALID",
    "Set Dropship sandbox mode to true for isolated settings, or remove all sandbox settings.",
    { retryable: false },
  );
}

// Exclude the storefront, portals, and provider destinations (including
// staging shops). On shared hosting, exclude only the documented apps.
const excludedCallbackDomains = [
  "localhost",
  "cardshellz.com", "cardshellz.io", "cardshellz.ai",
  "myshopify.com", "shopify.com", "ebay.com", "stripe.com",
  "cardshellz-echelon-f21ea7da3008.herokuapp.com",
  "shellz-club-app-c299723495c9.herokuapp.com",
  "archon-os-20aa790cd70d.herokuapp.com",
] as const;

// Canonical ASCII DNS names allow 253 characters, with 1–63 per label.
// Checking every label also rejects trailing dots and bracketed IPv6 hosts.
const maxDnsNameLength = 253;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isSandboxCallbackHost(hostname: string): boolean {
  if (hostname.length > maxDnsNameLength || !hostname.includes(".") || isIPv4(hostname)) return false;
  if (!hostname.split(".").every(label => dnsLabel.test(label))) return false;
  return !excludedCallbackDomains.some(domain => hostname === domain || hostname.endsWith("." + domain));
}

/** Never infer callback origins from request headers or the production portal.
 * Host checks cannot verify DNS aliases, routing, or deployment ownership. */
export function dropshipSandboxOrigin(environment: NodeJS.ProcessEnv = process.env): string | null {
  if (!requireDropshipSandbox(environment)) return null;
  const value = environment.DROPSHIP_SANDBOX_ORIGIN;
  if (value && URL.canParse(value)) {
    const url = new URL(value);
    if (url.protocol === "https:" && value === url.origin && url.port !== "0"
      && isSandboxCallbackHost(url.hostname)) return url.origin;
  }
  throw new DropshipError("DROPSHIP_SANDBOX_ORIGIN_INVALID",
    "Configure the isolated HTTPS origin before using sandbox callbacks.", { retryable: false });
}
