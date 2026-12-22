import { createHmac } from "crypto";
import { describe, expect, it } from "vitest";
import {
  resolveShopifyDropshipWebhookSecrets,
  verifyShopifyDropshipWebhookHmac,
} from "../../infrastructure/dropship-shopify-webhook-security";

describe("Shopify dropship webhook security", () => {
  const shared = { SHOPIFY_API_KEY: "shared", SHOPIFY_API_SECRET: "shared-secret", SHOPIFY_WEBHOOK_SECRET: "staff-signing" };
  const vendor = { DROPSHIP_SHOPIFY_API_KEY: "vendor", DROPSHIP_SHOPIFY_API_SECRET: " vendor-secret " };

  it.each([
    {}, { DROPSHIP_SHOPIFY_API_SECRET: "only-secret" }, { DROPSHIP_SHOPIFY_API_KEY: "only-key" },
    { DROPSHIP_SHOPIFY_WEBHOOK_SECRET: "standalone" },
    { ...vendor, DROPSHIP_SHOPIFY_API_KEY: "shared" },
    { ...vendor, DROPSHIP_SHOPIFY_API_SECRET: "shared-secret" },
    { ...vendor, DROPSHIP_SHOPIFY_API_SECRET: "staff-signing" },
    { ...vendor, DROPSHIP_SHOPIFY_WEBHOOK_SECRET: "other" },
  ])("refuses missing, mixed or shared vendor app credentials (%#)", settings => {
    expect(resolveShopifyDropshipWebhookSecrets({ ...shared, ...settings, DROPSHIP_SHOPIFY_ENABLED: "true" })).toEqual([]);
  });

  it.each(["true", "false"])("verifies only the installed vendor app when new connections are enabled=%s", enabled => {
    const rawBody = Buffer.from(JSON.stringify({ id: 123, shop_domain: "vendor.myshopify.com" }));
    const secrets = resolveShopifyDropshipWebhookSecrets({
      ...shared, ...vendor, DROPSHIP_SHOPIFY_ENABLED: enabled, DROPSHIP_SHOPIFY_WEBHOOK_SECRET: "vendor-secret",
    });
    expect(secrets).toEqual(["vendor-secret"]);
    for (const secret of ["vendor-secret", shared.SHOPIFY_API_SECRET, shared.SHOPIFY_WEBHOOK_SECRET]) {
      const hmacHeader = createHmac("sha256", secret).update(rawBody).digest("base64");
      expect(verifyShopifyDropshipWebhookHmac({ rawBody, hmacHeader, secrets })).toBe(secret === "vendor-secret");
    }
  });
});
