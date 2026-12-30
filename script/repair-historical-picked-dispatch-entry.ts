/** One-off release executable; no web application or scheduler startup. */
import { runHistoricalPickedDispatchCli } from "../scripts/repair-historical-picked-dispatch-cli";

void runHistoricalPickedDispatchCli(process.argv.slice(2), "node dist/repair-historical-picked-dispatch.cjs");
