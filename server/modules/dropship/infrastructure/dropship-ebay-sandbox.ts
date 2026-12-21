import { createHash } from "node:crypto";
import { dropshipSandboxOrigin } from "../domain/dropship-sandbox";
import { DropshipError } from "../domain/errors";
import type { DropshipMarketplaceStoreCredentials } from "./dropship-marketplace-credentials";

interface EbayClient {
  clientId: string | null;
  clientSecret: string | null;
  ruName?: string;
}

interface EbaySandboxTarget {
  sellerId: string;
  appFingerprint: string;
}

/** Check the actual client as well as the settings. OAuth providers and workers
 * may have been constructed before a configuration change. */
export function ebaySandboxTarget(client?: EbayClient): EbaySandboxTarget | null {
  const origin = dropshipSandboxOrigin();
  if (!origin) return null;
  const {
    EBAY_ENVIRONMENT, DROPSHIP_EBAY_CLIENT_ID: clientId, DROPSHIP_EBAY_CLIENT_SECRET: clientSecret,
    EBAY_VENDOR_RUNAME: ruName, DROPSHIP_EBAY_SANDBOX_SELLER_ID: sellerId,
  } = process.env;
  // Apply the same app ID check used by scripts/ebay-sandbox-listing-membership.ts.
  if (EBAY_ENVIRONMENT !== "sandbox" || !clientId?.includes("-SBX-") || clientId.includes("-PRD-")
    || !clientSecret || !ruName || !sellerId
    || [clientId, clientSecret, ruName, sellerId].some(value => /[\s\x00-\x1f\x7f-\x9f]/.test(value))
    || (client && (client.clientId !== clientId || client.clientSecret !== clientSecret
      || ("ruName" in client && client.ruName !== ruName)))) {
    throw new DropshipError("DROPSHIP_EBAY_SANDBOX_REQUIRED",
      "Configure the dedicated eBay sandbox client, callback registration and stable seller ID.",
      { retryable: false });
  }
  // eBay resolves the RuName remotely. The actual URLs still need independent
  // review. Changing the locally approved origin invalidates existing grants.
  const appFingerprint = createHash("sha256").update(JSON.stringify([clientId, ruName, origin])).digest("hex");
  return { sellerId, appFingerprint };
}

type SavedGrant = Pick<DropshipMarketplaceStoreCredentials, "providerEnvironment" | "externalAccountId"
  | "externalAccountIdentityScheme" | "externalAccountVerifiedAt" | "config">;

export function assertSandboxEbayGrant(grant: SavedGrant): void {
  const target = ebaySandboxTarget();
  if (!target) return;
  const metadata = grant.config.tokenMetadata;
  if (grant.providerEnvironment !== "sandbox" || grant.externalAccountId !== target.sellerId
    || grant.externalAccountIdentityScheme !== "provider_user_id"
    || !(grant.externalAccountVerifiedAt instanceof Date) || !Number.isFinite(grant.externalAccountVerifiedAt.getTime())
    || !isMetadata(metadata) || metadata.provider !== "ebay" || metadata.environment !== "sandbox"
    || metadata.identityAccountId !== target.sellerId || metadata.sandboxAppFingerprint !== target.appFingerprint) {
    throw new DropshipError("DROPSHIP_EBAY_SANDBOX_GRANT_INVALID",
      "Reconnect the approved eBay sandbox seller using the dedicated sandbox application.",
      { retryable: false });
  }
}

function isMetadata(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
