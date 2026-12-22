import { describe, expect, it } from "vitest";
import { assertDropshipSandboxHost } from "../../domain/dropship-sandbox-host";

const localUrl = "postgresql://echelon:" + "a".repeat(64) + "@127.0.0.1:41234/echelon";
const isolated = {
  DROPSHIP_REQUIRE_SANDBOX: "true",
  DROPSHIP_SANDBOX_ORIGIN: "https://rehearsal.example.test",
  DATABASE_URL: localUrl, SERVER_HOST: "127.0.0.1", DISABLE_SCHEDULERS: "true",
};

describe("sandbox host startup", () => {
  it("leaves existing deployments alone unless sandbox settings are present", () => {
    for (const mode of [undefined, "false"]) {
      const env = { DROPSHIP_REQUIRE_SANDBOX: mode, DATABASE_URL: "legacy", SMTP_HOST: "unrelated" };
      expect(() => assertDropshipSandboxHost(env)).not.toThrow();
      expect(() => assertDropshipSandboxHost({ ...isolated, ...env })).toThrow(
        expect.objectContaining({ code: "DROPSHIP_SANDBOX_MODE_INVALID" }),
      );
    }
  });

  it("accepts the dedicated loopback role with optional test settings", () => {
    assertDropshipSandboxHost(isolated);
    assertDropshipSandboxHost({ ...isolated, STRIPE_SECRET_KEY: "rk_test_fixture", EBAY_ENVIRONMENT: "sandbox" });
  });

  it("keeps the SMTP capture port separate from the database, web listener and TLS proxy", () => {
    const host = { ...isolated, PORT: "4090", DROPSHIP_SANDBOX_ORIGIN: "https://rehearsal.example.test:8443" };
    for (const port of ["1024", "65535"]) {
      assertDropshipSandboxHost({ ...host, DROPSHIP_SANDBOX_SMTP_PORT: port });
    }
    for (const port of ["", "0", "1023", "65536", "4090", "41234", "8443", " 1234", "1234 ", "01234", "1e4", "1024.0"]) {
      expect(() => assertDropshipSandboxHost({ ...host, DROPSHIP_SANDBOX_SMTP_PORT: port })).toThrow(
        expect.objectContaining({ code: "DROPSHIP_SANDBOX_HOST_INVALID" }),
      );
    }
    expect(() => assertDropshipSandboxHost({ ...isolated, DROPSHIP_SANDBOX_SMTP_PORT: "5000" })).toThrow();
  });

  it.each([
    ["missing", undefined], ["remote", localUrl.replace("127.0.0.1", "database.example.test")],
    ["wrong role", localUrl.replace("//echelon", "//club")], ["bad credentials", localUrl.replace("aaaa", "")],
    ["wrong database", localUrl + "_other"], ["bad port", localUrl.replace("41234", "65536")],
    ["driver override", localUrl + "?host=elsewhere.test"], ["missing port", localUrl.replace(":41234", "")],
  ])("refuses a %s database configuration without disclosing the URL", (_, url) => {
    expect(() => assertDropshipSandboxHost({ ...isolated, DATABASE_URL: url })).toThrow(
      expect.objectContaining({ code: "DROPSHIP_SANDBOX_HOST_INVALID", message: expect.not.stringContaining("aaaa") }),
    );
  });

  it.each([
    ["SERVER_HOST", "0.0.0.0"], ["SERVER_HOST", undefined], ["DISABLE_SCHEDULERS", "1"],
    ["DISABLE_SCHEDULERS", undefined], ["EXTERNAL_DATABASE_URL", localUrl], ["OTHER_DATABASE_URL", localUrl],
    ["RUN_DRIZZLE_PUSH_ON_RELEASE", "true"], ["REDIS_URL", "queue"], ["PGHOST", "database"],
    ["SMTP_USER", "mail"], ["SHIPSTATION_API_KEY", "shipping"], ["KLAVIYO_API_KEY", "marketing"],
    ["SHOPIFY_API_SECRET", "shared"], ["EBAY_ENVIRONMENT", "production"], ["EBAY_CLIENT_ID", "shared"],
    ["DISCORD_WEBHOOK_URL", "page"], ["OMS_OPS_ALERT_WEBHOOK_URL", "page"], ["MC_WEBHOOK_URL", "sync"],
    ["DROPSHIP_USDC_BASE_RPC_URL", "chain"], ["STRIPE_WEBHOOK_SECRET", "shared"],
    ["DROPSHIP_PORTAL_URL", "https://cardshellz.io"], ["PUBLIC_APP_URL", "https://wrong.example.test"],
    ["DROPSHIP_EBAY_CLIENT_SECRET", "provider"], ["STRIPE_SECRET_KEY", "sk_live_fixture"],
  ] as const)("refuses unsafe %s settings", (key, value) => {
    expect(() => assertDropshipSandboxHost({ ...isolated, [key]: value })).toThrow(
      expect.objectContaining({ code: "DROPSHIP_SANDBOX_HOST_INVALID" }),
    );
  });
});
