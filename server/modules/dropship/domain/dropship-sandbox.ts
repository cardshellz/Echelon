import { DropshipError } from "./errors";

/** Existing deployments have no flag. A configured value must never fall back
 * to live behavior because it is empty, misspelled, or loosely truthy. */
export function requireDropshipSandbox(environment: NodeJS.ProcessEnv = process.env): boolean {
  const value = environment.DROPSHIP_REQUIRE_SANDBOX;
  if (value === "true") return true;
  const hasSandboxSettings = environment.DROPSHIP_SANDBOX_ORIGIN !== undefined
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

/** The rehearsal uses one isolated HTTPS origin for browser returns and
 * callbacks. Never infer it from an incoming Host or the production portal. */
export function dropshipSandboxOrigin(environment: NodeJS.ProcessEnv = process.env): string | null {
  if (!requireDropshipSandbox(environment)) return null;
  const value = environment.DROPSHIP_SANDBOX_ORIGIN;
  if (value && URL.canParse(value)) {
    const url = new URL(value);
    if (url.protocol === "https:" && value === url.origin && !url.hostname.endsWith(".")
      && !/^(?:www\.)?cardshellz\.(?:io|com)$/.test(url.hostname)) return url.origin;
  }
  throw new DropshipError("DROPSHIP_SANDBOX_ORIGIN_INVALID",
    "Configure the isolated HTTPS origin before using sandbox callbacks.", { retryable: false });
}
