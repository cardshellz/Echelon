import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const suite = "server/modules/dropship/__tests__/integration/dropship-listing-setting-writes.integration.test.ts";
export const title = "sustains W6 combined edits on one worker and store";

export function webMemoryFlags(script = readFileSync(new URL("../start-web.sh", import.meta.url), "utf8")) {
  const launches = script.split(/\r?\n/).filter(line => /^exec\b/.test(line));
  const matches = launches[0]?.match(/^exec node (--max-old-space-size=\d+) (--max-semi-space-size=\d+) dist\/index\.cjs$/);
  if (launches.length !== 1 || !matches) throw new Error("Cannot verify web memory flags for sustained W6");
  return matches.slice(1);
}

// This second, filtered run has one case. It must never replace the unfiltered suite in CI.
export function verifySustained(report, events, root) {
  const [result] = report.testResults;
  const installed = events.filter(event => event.decision === "installed").length;
  const localConnections = events.filter(event => event.decision === "local" && event.transport === "postgres").length;
  const passed = result?.assertionResults.filter(test => test.status === "passed") ?? [];
  if (!report.success || report.testResults.length !== 1 || result.status !== "passed"
      || resolve(result.name) !== resolve(root, suite) || passed.length !== 1 || passed[0].title !== title
      || installed !== 1 || localConnections === 0 || events.length !== installed + localConnections) {
    throw new Error("Sustained W6 did not pass in an isolated PostgreSQL worker");
  }
  return { code: "STAGE0_SUSTAINED", passed: passed.length, guards: installed, localConnections };
}
