import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { verifyMeasurements } from "../../scripts/dropship-stage0/sustained-receipts.mjs";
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

function measurements() {
  const memory = { heapUsed: 100, maxRSSKiB: 250_000 };
  const checkpoint = phase => ({ measurement: "w6_sustained_retained", phase, flags: webMemoryFlags(), memory });
  const edits = Array.from({ length: 14 }, (_, index) => ({
    measurement: "w6_sustained_edit", iteration: index + 1, phase: index < 2 ? "warmup" : "workload",
    requestId: 100 + index, products: 10_000, textBytes: 30_000_000,
    elapsedMs: 900, statements: 28, busyRejected: index === 2, peak: memory,
  }));
  return [checkpoint("baseline"), ...edits.slice(0, 2), checkpoint("warmup"), ...edits.slice(2), checkpoint("cooldown")];
}

test("a passing title cannot conceal shortened work or lost memory and contention checks", () => {
  const rows = measurements();
  const output = records => ["Vitest", ...records.map(value => JSON.stringify(value)), "done"].join("\r\n");
  assert.deepEqual(verifyMeasurements(output(rows)), {
    warmups: 2, measured: 12, maxRSSKiB: 250_000, retainedDeltaBytes: 0,
  });
  for (const short of [[], [...rows.slice(0, 4), rows.at(-1)], rows.slice(1), rows.slice(0, -1), [...rows, rows[0]]]) {
    assert.throws(() => verifyMeasurements(output(short)), /sustained W6/i);
  }
  for (const [index, patch] of [
    [0, { flags: [] }], [1, { products: 9999 }], [2, { textBytes: 0 }], [4, { busyRejected: false }],
    [5, { requestId: rows[4].requestId }], [6, { iteration: 8 }], [7, { peak: null }],
    [8, { peak: { heapUsed: 1, maxRSSKiB: 512 * 1024 + 1 } }],
    [rows.length - 1, { memory: { heapUsed: 129 * 1024 * 1024, maxRSSKiB: 250_000 } }],
  ]) {
    const invalid = rows.map((row, i) => i === index ? { ...row, ...patch } : row);
    assert.throws(() => verifyMeasurements(output(invalid)), /sustained W6/i);
  }
});
