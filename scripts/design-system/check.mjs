import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isGuardedPath, newViolations } from "./policy.mjs";

const MAX_GIT_OUTPUT = 64 * 1024 * 1024;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const ROOT = "client/src";

function git(args, input) {
  try {
    return execFileSync("git", args, {
      input, maxBuffer: MAX_GIT_OUTPUT, stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    throw new Error(`Cannot read Git evidence (git ${args[0]}). Run from the checkout with the base commit fetched.`);
  }
}

function getBase(args) {
  if (args.length && (args.length !== 2 || args[0] !== "--base" || !SHA.test(args[1]))) {
    throw new Error("Usage: node scripts/design-system/check.mjs [--base <full commit SHA>]");
  }
  const base = args[1]?.toLowerCase() ?? "HEAD";
  const commit = git(["rev-parse", "--verify", `${base}^{commit}`]).toString().trim();
  if (!SHA.test(commit) || (args.length && commit !== base)) {
    throw new Error("Expected the full SHA of a commit, not a tag or tree.");
  }
  return commit;
}

// Read the actual worktree, including staged and unstaged edits, with or without --base.
// A recognized rename keeps its own prior findings. Copies get no allowance.
function changedFiles(base) {
  const files = new Map();
  const raw = git(["diff", "--raw", "-z", "--no-abbrev", "--no-ext-diff", "--find-renames=80%", base, "--", ROOT]);
  const fields = raw.toString().split("\0");
  for (let i = 0; i < fields.length - 1;) {
    const [, , oldBlob, , status] = fields[i++].split(" ");
    const from = fields[i++];
    const path = status.startsWith("R") ? fields[i++] : from;
    if (status === "D" || !isGuardedPath(path)) continue;
    if (!/^(?:[AMT]|R\d+)$/.test(status) || !SHA.test(oldBlob)) {
      throw new Error(`Resolve unmerged or unsupported change: ${path}`);
    }
    const prior = isGuardedPath(from) && status !== "A" ? oldBlob : null;
    files.set(path, { path, from, prior });
  }
  const others = git(["ls-files", "--others", "--exclude-standard", "-z", "--", ROOT]);
  for (const path of others.toString().split("\0")) {
    if (isGuardedPath(path)) files.set(path, { path, from: path, prior: null });
  }
  return [...files.values()];
}

// Request blobs in one subprocess. Git reports byte lengths, not character counts.
function readOriginals(files) {
  const ids = [...new Set(files.map(file => file.prior).filter(Boolean))];
  const originals = new Map();
  if (ids.length === 0) return originals;
  const output = git(["cat-file", "--batch"], ids.join("\n") + "\n");
  let cursor = 0;
  for (const id of ids) {
    const newline = output.indexOf(10, cursor);
    const [oid, type, size] = output.toString("ascii", cursor, newline).split(" ");
    const end = newline + 1 + Number(size);
    if (newline < 0 || oid !== id || type !== "blob" || !Number.isSafeInteger(end) || output[end] !== 10) {
      throw new Error(`Could not verify Git base blob ${id}.`);
    }
    originals.set(id, output.toString("utf8", newline + 1, end));
    cursor = end + 1;
  }
  return originals;
}

function main() {
  process.chdir(git(["rev-parse", "--show-toplevel"]).toString().trim());
  const base = getBase(process.argv.slice(2));
  const files = changedFiles(base);
  const originals = readOriginals(files);
  let count = 0;
  for (const { path, from, prior } of files) {
    if (!lstatSync(path).isFile() || realpathSync(path) !== resolve(path)) {
      throw new Error(`Expected a regular source file: ${path}`);
    }
    const before = prior ? originals.get(prior) : null;
    const after = readFileSync(path, "utf8");
    for (const { line, column, rule, message } of newViolations(path, before, after, from)) {
      console.error(`${path}:${line}:${column} [${rule}] ${message}`);
      count++;
    }
  }
  console.log(`UI guard: ${files.length} changed source files, ${count} new violations against ${base.slice(0, 12)}.`);
  if (count) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error("UI guard failed:", error.message);
  process.exitCode = 2;
}
