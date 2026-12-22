import { dropshipSandboxOrigin } from "./dropship-sandbox";
import { DropshipError } from "./errors";

// Match only the dedicated Echelon role created by withHostDatabases. Do not
// accept driver options, alternate protocols, Unix sockets or URL overrides.
const localDatabase = /^postgresql:\/\/echelon:[a-f0-9]{64}@127\.0\.0\.1:([1-9]\d{0,4})\/echelon$/;
const maxTcpPort = 65535;
const firstUnprivilegedPort = 1024;
const defaultWebPort = "5000"; // server/index.ts
const capturePortSetting = "DROPSHIP_SANDBOX_SMTP_PORT";
const mailSetting = /^(?:DROPSHIP_(?:SANDBOX_)?)?(?:SMTP|MAIL|EMAIL|NODEMAILER)(?:_|$)/;
const callbackSettings = new Set([
  "APP_BASE_URL", "PUBLIC_APP_URL", "VENDOR_PORTAL_URL", "DROPSHIP_PORTAL_URL",
  "DROPSHIP_SHOPIFY_WEBHOOK_BASE_URL", "DROPSHIP_PUBLIC_BASE_URL", "DROPSHIP_API_BASE_URL",
]);
const prohibitedSetting = /^(?:PG|REDIS_|SHIPSTATION_|KLAVIYO_|SHOPIFY_|EBAY_|DROPSHIP_EBAY_|DROPSHIP_USDC_)/;

function refuse(reason: string): never {
  throw new DropshipError("DROPSHIP_SANDBOX_HOST_INVALID", reason, { retryable: false });
}

/** Evaluate before importing the application or opening the migration pool.
 * A local URL alone cannot establish who owns a database. The launcher must
 * create the cluster and isolate outbound traffic outside the application. */
export function assertDropshipSandboxHost(env: NodeJS.ProcessEnv): void {
  const origin = dropshipSandboxOrigin(env);
  if (origin === null) return;
  const match = localDatabase.exec(env.DATABASE_URL ?? "");
  if (!match || Number(match[1]) > maxTcpPort || env.EXTERNAL_DATABASE_URL !== undefined
      || env.RUN_DRIZZLE_PUSH_ON_RELEASE === "true") {
    refuse("Use only the disposable local Echelon database and disable schema push.");
  }
  if (env.SERVER_HOST !== "127.0.0.1" || env.DISABLE_SCHEDULERS !== "true") {
    refuse("Bind the isolated web process to loopback with schedulers disabled.");
  }
  // The owner chose synthetic eBay traffic only. Never let a shared provider
  // setting or a second database override leak into this rehearsal.
  for (const [name, value] of Object.entries(env)) {
    const key = name.toUpperCase();
    if (name === "DATABASE_URL" || (name === "EBAY_ENVIRONMENT" && value === "sandbox")) continue;
    if (name === capturePortSetting) {
      const webPort = env.PORT ?? defaultWebPort;
      const port = Number(value);
      if (!value || !/^[1-9]\d{3,4}$/.test(value) || port < firstUnprivilegedPort || port > maxTcpPort
        || !/^(?:0|[1-9]\d{0,4})$/.test(webPort) || Number(webPort) > maxTcpPort
        || port === Number(webPort) || port === Number(match[1]) || port === Number(new URL(origin).port)) {
        refuse("Use a separate unprivileged port for the local SMTP capture service.");
      }
      continue;
    }
    if (callbackSettings.has(key) && value !== origin) {
      refuse("Use the isolated origin for all portal and callback settings.");
    }
    if (key.endsWith("DATABASE_URL") || key.endsWith("WEBHOOK_URL")
        || key === "STRIPE_WEBHOOK_SECRET" || mailSetting.test(key) || prohibitedSetting.test(key)) {
      refuse("Remove inherited database, queue, delivery and marketplace settings.");
    }
  }
  if (env.STRIPE_SECRET_KEY !== undefined && !/^(?:sk|rk)_test_[A-Za-z0-9]+$/.test(env.STRIPE_SECRET_KEY)) {
    refuse("An isolated host accepts only a Stripe test key.");
  }
}
