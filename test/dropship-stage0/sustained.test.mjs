import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { suite, title, verifySustained, webMemoryFlags } from "../../scripts/dropship-stage0/sustained.mjs";

const root = resolve(import.meta.dirname, "../..");
const result = {
  name: resolve(root, suite), status: "passed",
  assertionResults: [{ title, status: "passed" }, { title: "unselected", status: "pending" }],
};
const audit = [{ decision: "installed" }, { decision: "local", transport: "postgres" }];
const report = { success: true, testResults: [result] };

test("the sustained worker inherits the two web heap limits or fails closed", () => {
  assert.deepEqual(webMemoryFlags(), ["--max-old-space-size=384", "--max-semi-space-size=16"]);
  const launch = "exec node --max-old-space-size=10 --max-semi-space-size=4 dist/index.cjs";
  assert.deepEqual(webMemoryFlags(launch), ["--max-old-space-size=10", "--max-semi-space-size=4"]);
  for (const script of ["", "exec node dist/index.cjs", launch + "\n" + launch, launch + " --debug"]) {
    assert.throws(() => webMemoryFlags(script), /Cannot verify/);
  }
});

test("require exactly the sustained case in a new, PostgreSQL-only worker", () => {
  assert.deepEqual(verifySustained(report, audit, root), {
    code: "STAGE0_SUSTAINED", passed: 1, guards: 1, localConnections: 1,
  });
  for (const events of [[], audit.slice(1), audit.slice(0, 1), [...audit, ...audit],
    [...audit, { decision: "denied" }], [...audit, { decision: "local", transport: "fixture" }]]) {
    assert.throws(() => verifySustained(report, events, root), /did not pass/);
  }
  for (const testResults of [[], [result, result], [{ ...result, name: "other" }], [{ ...result, status: "failed" }],
    ...[[], [{ title, status: "pending" }], [{ title: "other", status: "passed" }],
      [...result.assertionResults, { title, status: "passed" }]].map(assertionResults => [{ ...result, assertionResults }])]) {
    assert.throws(() => verifySustained({ ...report, testResults }, audit, root), /did not pass/);
  }
  assert.throws(() => verifySustained({ ...report, success: false }, audit, root), /did not pass/);
});
