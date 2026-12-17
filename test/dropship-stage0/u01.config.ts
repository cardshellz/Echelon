import { defineConfig } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Opt in with node node_modules/@playwright/test/cli.js test -c test/dropship-stage0/u01.config.ts
export default defineConfig({
  testDir: ".",
  testMatch: "u01.release.ts",
  outputDir: mkdtempSync(join(tmpdir(), "dropship-u01-")),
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
