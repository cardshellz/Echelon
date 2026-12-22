import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { STAGE0_INTEGRATION_FILES } from "./integration-manifest.ts";
import { verifyDispatchAudit } from "./dispatch-audit.mjs";
import { removeStoppedCluster, withCluster } from "./postgres.mjs";
import { verifyMeasurements } from "./sustained-receipts.mjs";
import { suite, title, verifySustained } from "./sustained.mjs";

const root = realpathSync(resolve(import.meta.dirname, "../.."));
const required = [
  "test/dropship-stage0/isolation.stage0.mjs",
  "test/dropship-stage0/isolation/providers.stage0.mjs",
  "server/modules/dropship/__tests__/integration/dropship-admin-reset-review.integration.test.ts",
  "test/dropship-stage0/dropship-monitor.integration.test.ts",
  "server/modules/oms/__tests__/unit/oms-ops-alert.service.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-admin-vendor-lifecycle.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-admin-worker-ops.routes.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-worker-ops-service.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-worker-schedule.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-stripe-funding-provider.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-stripe-sandbox.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-direct-subscription-service.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-marketplace-sandbox.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-sandbox-host.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-sandbox-email.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-shopify-webhook-security.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-shopify-token-refresh.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-marketplace-credentials.integration.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-ops-surface-service.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-shopify-order-webhook.routes.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-shopify-test-order-verifier.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-store-connection-capacity.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-product-cost.integration.test.ts",
  "server/__tests__/unit/dropship-sso-and-entitlement-guard.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-sandbox-callbacks.routes.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-shopify-webhook-subscription-provider.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-ebay-token-owner.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-ebay-token-consumers.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-return-channel-intake.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-notification-email.sender.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-marketplace-listing-push-providers.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-marketplace-tracking-providers.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-shopify-credential-scope.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-shopify-write-guard.test.ts",
  "server/modules/shipping-engine/__tests__/unit/shipstation-return-label.adapter.test.ts",
  "server/modules/marketplace-listings/__tests__/unit/listing-update-http.test.ts",
  // Reconnection and planned marketplace removal must pass in isolation before staging.
  ...STAGE0_INTEGRATION_FILES,
  "server/modules/dropship/__tests__/integration/dropship-ebay-sync-back-orders.integration.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-batch2-order-fulfillment-fences.integration.test.ts",
  "shared/__tests__/dropship-v2-schema.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-ebay-order-intake-recovery.integration.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-listing-end.factory.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-listing-end-service.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-marketplace-oauth-providers.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-order-intake-service.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-shopify-uninstall-webhook.routes.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-marketplace-credentials.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-order-intake.repository.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-order-intake-health.repository.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-store-connection-routes.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-selection-change.routes.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-marketplace-order-cancellation-providers.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-order-cancellation-service.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-order-cancellation.repository.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-order-ops.repository.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-store-connection-service.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-selection-change-service.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-selection-change-dtos.test.ts",
  "server/modules/dropship/__tests__/unit/dropship-shopify-withdrawal.test.ts",
  "client/src/lib/__tests__/dropship-catalog-choose.test.ts",
  "client/src/lib/__tests__/dropship-catalog-choose-words.test.ts",
  "client/src/lib/__tests__/dropship-catalog-choose-requests.test.ts",
  "client/src/lib/__tests__/dropship-ops-surface.test.ts",
  "client/src/pages/dropship/__tests__/DropshipPortalSettings.test.ts",
];
// CI keeps the same entry point and selects extra coverage with one explicit switch.
// Do not forward the caller's environment or skip positional test files in CI.
const sustainedOnly = process.argv[2] === "--sustained";
if (sustainedOnly && process.argv.length !== 3) throw new Error("--sustained takes no other arguments");
const bulkArgument = process.argv[2] === "--bulk-memory";
const bulkMemory = bulkArgument || process.env.STAGE0_CHECK_BULK_MEMORY === "1";
const additional = process.argv.slice(bulkArgument || sustainedOnly ? 3 : 2);
if (bulkMemory) {
  additional.push(suite);
}
for (const path of additional) {
  if (!/^server\/modules\/[\w-]+\/__tests__\/(unit|integration)\/[\w.-]+\.test\.ts$/.test(path)
      || realpathSync(join(root, path)) !== join(root, path)) throw new Error("Invalid Stage 0 test path");
}
const files = [...new Set([...required, ...additional])];
for (const name of [".env", ".env.local", ".env.test", ".env.test.local"]) {
  if (existsSync(join(root, name))) throw new Error("Use a clean checkout without environment files");
}

function verify(report, events, files) {
  const completed = new Set(report.testResults.filter(result =>
    result.status === "passed" && result.assertionResults.length > 0
    && result.assertionResults.every(test => test.status === "passed")
  ).map(result => resolve(result.name)));
  const audit = verifyDispatchAudit(events);
  if (!report.success || report.testResults.length !== files.length || audit.guards !== files.length
      || files.some(file => !completed.has(join(root, file)))) {
    throw new Error("Stage 0 rehearsal incomplete or a case was skipped");
  }
  console.log(JSON.stringify({
    code: "STAGE0_REHEARSAL", files: completed.size, passed: report.numPassedTests, ...audit,
  }));
}

async function rehearse(files, sustained = false) {
  const directory = mkdtempSync(join(tmpdir(), "dropship-stage0-"));
  const audit = join(directory, "audit.jsonl");
  const report = join(directory, "results.json");
  const env = { TEMP: directory, TMP: directory, TMPDIR: directory, TZ: "UTC" };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  try {
    writeFileSync(audit, "", { flag: "wx" });
    await withCluster(directory, env, async database => {
      const result = spawnSync(process.execPath, [
        join(root, "node_modules/vitest/vitest.mjs"), "run",
        "--configLoader", "native", "--config", "scripts/dropship-stage0/vitest.config.mjs",
        ...(sustained ? ["--testNamePattern", title + "$"] : []),
      ], {
        cwd: root, stdio: sustained ? ["ignore", "pipe", "inherit"] : "inherit",
        encoding: "utf8", windowsHide: true,
        env: {
          ...env, ...database, NODE_ENV: "test", DISABLE_SCHEDULERS: "true", CI: "true",
          ...(bulkMemory || sustained ? { DROPSHIP_W6_HEAP_DIAGNOSTICS: "1" } : {}),
          ...(sustained ? { DROPSHIP_W6_SUSTAINED: "1" } : {}),
          STAGE0_FILES: JSON.stringify(files), STAGE0_AUDIT: audit, STAGE0_REPORT: report,
        },
      });
      if (sustained && result.stdout) process.stdout.write(result.stdout);
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error("Stage 0 Vitest run failed");
      const events = readFileSync(audit, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
      const results = JSON.parse(readFileSync(report, "utf8"));
      if (sustained) console.log(JSON.stringify({
        ...verifySustained(results, events, root), ...verifyMeasurements(result.stdout),
      }));
      else verify(results, events, files);
    });
  } finally {
    removeStoppedCluster(directory);
  }
}

if (!sustainedOnly) await rehearse(files);
// Recreate the cluster and worker so the preceding suite cannot affect memory or WAL measurements.
if (sustainedOnly || bulkMemory) await rehearse([suite], true);
