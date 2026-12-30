import { requireSelectedSuccess } from "./require-selected-success.mjs";
import { selectedPostgresShards, validatePostgresSelection } from "./postgres-test-impact";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

export function requirePostgresSuccess(needs: any): void {
  requireSelectedSuccess(needs, "postgres-hardening-shard");
  const { run, files: raw, matrix } = needs.preflight.outputs;
  const files = JSON.parse(raw);
  if (run === "false") {
    if (!Array.isArray(files) || files.length !== 0) throw new Error("Skipped PostgreSQL plan must have no files.");
    return;
  }
  const selected = validatePostgresSelection(raw);
  const plan = selectedPostgresShards(selected);
  const expected = plan.shards.map((_, i) => ({ shard: i + 1, count: plan.shards.length }));
  const actual = JSON.parse(matrix).include;
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("PostgreSQL matrix omitted, duplicated or changed a required shard.");
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { requirePostgresSuccess(JSON.parse(process.env.CI_NEEDS ?? "null")); }
  catch (error) { console.error("::error::" + (error instanceof Error ? error.message : String(error))); process.exitCode = 1; }
}
