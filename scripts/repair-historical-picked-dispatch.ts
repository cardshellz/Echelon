/** Source-only development entry. The production bundle uses its own CJS-safe entry. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHistoricalPickedDispatchCli } from "./repair-historical-picked-dispatch-cli";

export { createHistoricalDispatchTool, parseFlags, type Flags } from "./repair-historical-picked-dispatch-cli";

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  void runHistoricalPickedDispatchCli(process.argv.slice(2), "npx tsx scripts/repair-historical-picked-dispatch.ts");
}
