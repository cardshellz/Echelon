import { pool } from "../server/db";
import {
  queueHistoricalArchonOrders,
  requeueArchonOrdersRequiringReview,
} from "../server/modules/oms/application/archon-order-replay";
const args = process.argv.slice(2);
const value = (name: string) => args[args.indexOf(name) + 1];
const USAGE =
  "Use --from YYYY-MM-DD --to YYYY-MM-DD [--apply] (end date is exclusive), or --requires-review [--code ERROR_CODE] [--apply] to requeue deliveries parked for review. Default is dry run.";
async function main() {
  if (
    args.some(
      (a) =>
        a.startsWith("--") &&
        !["--from", "--to", "--apply", "--requires-review", "--code"].includes(a),
    )
  )
    throw new Error(USAGE);
  if (args.includes("--requires-review")) {
    if (args.includes("--from") || args.includes("--to")) throw new Error(USAGE);
    console.log(
      JSON.stringify(
        await requeueArchonOrdersRequiringReview(pool, {
          apply: args.includes("--apply"),
          ...(args.includes("--code") ? { code: value("--code") } : {}),
        }),
      ),
    );
    return;
  }
  if (!args.includes("--from") || !args.includes("--to") || args.includes("--code"))
    throw new Error(USAGE);
  console.log(
    JSON.stringify(
      await queueHistoricalArchonOrders(pool, {
        from: value("--from"),
        to: value("--to"),
        apply: args.includes("--apply"),
      }),
    ),
  );
}
main()
  .catch((error) => {
    console.error(
      JSON.stringify({
        code: "ARCHON_REPLAY_FAILED",
        message: error instanceof Error ? error.message : "Unknown error",
      }),
    );
    process.exitCode = 1;
  })
  .finally(() => pool.end());
