import { execFileSync } from "node:child_process";

// Run from a trusted checkout, separately from the candidate. Never execute candidate
// code or fetch missing objects. Tree IDs include modes, names and all child entries.
const common = ["Procfile", "package.json", "package-lock.json", "server/index.ts", "migrations",
  "script/build.ts", ".github/workflows/ci.yml"];
const scope = new Map([
  ["echelon", [...common, "scripts/release.sh", "scripts/start-web.sh", "scripts/migrations",
    "scripts/dropship-stage0/check-build.mjs", "test/dropship-stage0/rollback-build.contract.ts", "test/dropship-stage0/rollback-build.offline.ts",
    "server/modules/dropship",
    "shared/dropship", "client/src/pages/dropship"]],
  ["club", [...common, "server/application/member-account-lifecycle.ts", "server/routes/members.ts",
    "scripts/dropship-stage0/verify-reset.mjs", "scripts/dropship-stage0/reset-contract.test.ts",
    "scripts/dropship-stage0/reset.vitest.config.mjs", "server/migrate.ts", "server/routes.ts", "shared"]],
]);
// Earliest merges with withdrawal lease protection (#2239) and retired Club resets (#305).
// Ancestors alone do not detect a later revert. Compare the protected sources as well.
const requiredMerge = new Map([
  ["echelon", "82f0947a1ff6156a274009d3863821f6a583c89c"],
  ["club", "484e6ce38f23ce939e147dcd16f57d1ac2fb8629"],
]);
const commitId = /^[0-9a-f]{40}$/;

function git(...args) {
  return execFileSync("git", ["--no-replace-objects", "--no-lazy-fetch", ...args], {
    windowsHide: true, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
  });
}

function snapshot(commit, paths, floor) {
  if (git("cat-file", "-t", commit).trim() !== "commit") throw new Error("Expected a commit");
  const records = git("ls-tree", "-z", "--full-tree", commit, "--", ...paths).split("\0").filter(Boolean);
  const includesMerge = git("merge-base", floor, commit).trim() === floor;
  const entries = new Map(records.map(record => {
    const [identity, path] = record.split("\t");
    if (!/^(?:100(?:644|755) blob|040000 tree) [a-f0-9]{40}$/.test(identity)) throw new Error("Invalid Git entry");
    return [path, identity];
  }));
  return { entries, includesMerge };
}

export function compareRollback(args, read = snapshot) {
  const [app, tested, candidate] = args;
  const paths = scope.get(app);
  if (args.length !== 3 || !paths || !commitId.test(tested) || !commitId.test(candidate)) {
    throw new Error("Expected echelon|club and two full commit IDs");
  }
  const floor = requiredMerge.get(app);
  const { entries: reference, includesMerge: testedIncludesMerge } = read(tested, paths, floor);
  const { entries: target, includesMerge: candidateIncludesMerge } = read(candidate, paths, floor);
  const missing = paths.filter(path => !reference.get(path) || !target.get(path));
  const changed = paths.filter(path => !missing.includes(path) && reference.get(path) !== target.get(path));
  const matches = testedIncludesMerge && candidateIncludesMerge && !missing.length && !changed.length;
  return {
    app, tested, candidate, floor, testedIncludesMerge, candidateIncludesMerge,
    code: matches ? "PROTECTED_SOURCE_MATCH" : "REHEARSAL_REQUIRED",
    missing, changed, deploymentAuthorized: false,
  };
}

// Older runtimes can otherwise silently skip the CLI and return a successful exit.
if (typeof import.meta.main !== "boolean") throw new Error("Use Node 24.2+ for rollback checks");
if (import.meta.main) {
  try {
    const result = compareRollback(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if (result.code !== "PROTECTED_SOURCE_MATCH") process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ code: "ROLLBACK_SOURCE_UNVERIFIED", deploymentAuthorized: false,
      reason: error?.code === "ENOENT" ? "Git unavailable" : "Check app, local repository and full commit IDs" }));
    process.exitCode = 2;
  }
}
