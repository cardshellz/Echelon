import { defineConfig } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Run with the installed Chrome and Playwright. Every network response is simulated.
// node node_modules/@playwright/test/cli.js test -c test/dropship-stage0/portal/portal.config.ts
export default defineConfig({
  testDir: ".",
  testMatch: ["orders.release.ts", "returns.release.ts", "statement.release.ts"],
  outputDir: mkdtempSync(join(tmpdir(), "dropship-stage0-portal-")),
  forbidOnly: true,
  workers: 1,
  reporter: "line",
  use: {
    channel: "chrome",
    offline: true,
    serviceWorkers: "block",
    locale: "en-US",
    timezoneId: "UTC",
    launchOptions: { args: ["--host-resolver-rules=MAP * ~NOTFOUND"] },
  },
});
