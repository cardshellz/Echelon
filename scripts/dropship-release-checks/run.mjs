import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { withCluster } from "../dropship-stage0/postgres.mjs";

const root = realpathSync(resolve(import.meta.dirname, "../.."));
const checks = {
  "financial": ["F03.response", "F03.write", "F03.restored", "O01.resolved", "O01.ebay-no-variant", "C02.ebay", "C02.shopify", "C05.shopify"],
  "fulfillment": ["O02.shipped", "O02.partial", "O02.control", "O05.malformed", "O03.accept", "C05.pending", "O08.variant"],
  "alerts": ["N02.control", "N02.counts", "N02.recurrence", "N03.control", "N03.isolation", "N04.retry", "N06.thresholds", "N06.flapping", "N06.recovery"],
  "legacy": ["B01.list", "B01.checkout", "B03.cancel", "B03.invoice", "B03.suspension", "B05.lock"],
};
const files = Object.keys(checks).map(name => `test/dropship-stage0/${name}.release.ts`);
const results = new Map(Object.values(checks).flat().map(id => [id, "MISSING"]));

function verify(report, events, exit) {
  const seen = new Set();
  for (const file of report.testResults) {
    const index = files.findIndex(name => join(root, name) === resolve(file.name));
    if (index < 0) throw new Error("Unexpected release suite");
    for (const test of file.assertionResults) {
      const id = test.title.split(" ")[0];
      if (!Object.values(checks)[index].includes(id) || seen.has(id)) throw new Error("Unexpected release case");
      seen.add(id);
      results.set(id, test.status.toUpperCase());
    }
  }
  if (events.some(event => !["installed", "local"].includes(event.decision))
      || events.filter(event => event.decision === "installed").length !== files.length
      || !events.some(event => event.transport === "postgres")) throw new Error("Isolation verification failed");
  if (exit !== 0 || !report.success || report.numPassedTests !== results.size
      || [...results.values()].some(status => status !== "PASSED")) {
    throw new Error("Missing, skipped or failed release checks");
  }
}

async function run() {
  if (process.argv.length !== 2 || [".env", ".env.local", ".env.test", ".env.test.local"]
    .some(name => existsSync(join(root, name)))) throw new Error("No arguments or environment files allowed");
  const directory = mkdtempSync(join(tmpdir(), "dropship-g03-"));
  const audit = join(directory, "audit.jsonl");
  const report = join(directory, "results.json");
  const env = { TEMP: directory, TMP: directory, TMPDIR: directory, TZ: "UTC" };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  try {
    writeFileSync(audit, "", { flag: "wx" });
    await withCluster(directory, env, async database => {
      const child = spawnSync(process.execPath, [
        join(root, "node_modules/vitest/vitest.mjs"), "run",
        "--configLoader", "native", "--config", "scripts/dropship-stage0/vitest.config.mjs",
      ], {
        cwd: root, stdio: "inherit", windowsHide: true,
        env: {
          ...env, ...database, NODE_ENV: "test", DISABLE_SCHEDULERS: "true", CI: "true",
          STAGE0_FILES: JSON.stringify(files), STAGE0_AUDIT: audit, STAGE0_REPORT: report,
        },
      });
      if (child.error) throw child.error;
      const events = readFileSync(audit, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
      verify(JSON.parse(readFileSync(report, "utf8")), events, child.status);
    });
  } finally {
    if (existsSync(join(directory, "data/postmaster.pid"))) throw new Error("Check cluster at " + directory);
    rmSync(directory, { recursive: true, maxRetries: 3 });
  }
}

try {
  await run();
} catch (error) {
  process.exitCode = 1;
  console.error(error instanceof Error ? error.message : "Release checks failed");
} finally {
  console.log(JSON.stringify({ gate: "G03", passed: !process.exitCode, checks: Object.fromEntries(results) }));
}
