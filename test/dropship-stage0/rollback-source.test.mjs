import assert from "node:assert/strict";
import test from "node:test";
import { compareRollback } from "../../scripts/dropship-stage0/check-rollback.mjs";

const tested = "a".repeat(40);
const candidate = "b".repeat(40);
const same = (_, paths) => ({ entries: new Map(paths.map(path => [path, "same"])), includesMerge: true });

for (const [app, critical] of [["echelon", "server/modules/dropship"], ["club", "server/application/member-account-lifecycle.ts"]]) {
  test(app + " rejects changed handlers and missing migration history on either side", () => {
    for (const side of [tested, candidate]) {
      const result = compareRollback([app, tested, candidate], (commit, paths) => {
        const files = same(commit, paths);
        if (commit === side) {
          files.entries.delete("migrations");
          files.entries.set(critical, "different");
        }
        return files;
      });
      assert.equal(result.code, "REHEARSAL_REQUIRED");
      assert.deepEqual(result.changed, [critical]);
      assert.deepEqual(result.missing, ["migrations"]);
      assert.equal(result.deploymentAuthorized, false);
    }
  });
  test(app + " rejects even identical sources missing the mandatory build checks", () => {
    const hook = app === "echelon" ? "scripts/dropship-stage0/check-build.mjs" : "scripts/dropship-stage0/verify-reset.mjs";
    for (const path of ["script/build.ts", ".github/workflows/ci.yml", hook]) {
      const result = compareRollback([app, tested, candidate], (commit, paths) => {
        const files = same(commit, paths);
        files.entries.delete(path);
        return files;
      });
      assert.equal(result.code, "REHEARSAL_REQUIRED");
      assert.deepEqual(result.missing, [path]);
    }
  });
  test(app + " never accepts two equally old revisions", () => {
    const result = compareRollback([app, tested, candidate], (...args) => ({ ...same(...args), includesMerge: false }));
    assert.equal(result.code, "REHEARSAL_REQUIRED");
  });
  test(app + " source equality cannot authorize deployment", () => {
    const result = compareRollback([app, tested, candidate], same);
    assert.equal(result.code, "PROTECTED_SOURCE_MATCH");
    assert.equal(result.deploymentAuthorized, false);
  });
}

test("rejects invalid apps, abbreviated revisions, Git expressions and missing objects", () => {
  for (const args of [["other", tested, candidate], ["club", "abcdef12", candidate],
    ["echelon", tested, "--help"], ["club", tested, candidate + "^"], ["club", tested, candidate, "extra"]]) {
    assert.throws(() => compareRollback(args, same), /full commit IDs/);
  }
  assert.throws(() => compareRollback(["club", tested, candidate], () => { throw new Error("unknown revision"); }),
    /unknown revision/);
});
