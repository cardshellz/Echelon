import { createHash } from "node:crypto";
import { vi } from "vitest";

const registration = "fixture-sandbox-registration";
export const sandboxClientId = "fixture-SBX-client-id";
const origin = "https://isolated.example.test";

export const ebaySandboxMetadata = {
  environment: "sandbox",
  provider: "ebay",
  identityAccountId: "seller",
  sandboxAppFingerprint: createHash("sha256").update(JSON.stringify([sandboxClientId, registration, origin])).digest("hex"),
};

export function configureEbaySandbox(): void {
  vi.stubEnv("DROPSHIP_REQUIRE_SANDBOX", "true");
  vi.stubEnv("EBAY_ENVIRONMENT", "sandbox");
  vi.stubEnv("DROPSHIP_SANDBOX_ORIGIN", origin);
  vi.stubEnv("DROPSHIP_EBAY_CLIENT_ID", sandboxClientId);
  vi.stubEnv("DROPSHIP_EBAY_CLIENT_SECRET", "client-secret");
  vi.stubEnv("EBAY_VENDOR_RUNAME", registration);
  vi.stubEnv("DROPSHIP_EBAY_SANDBOX_SELLER_ID", ebaySandboxMetadata.identityAccountId);
}
