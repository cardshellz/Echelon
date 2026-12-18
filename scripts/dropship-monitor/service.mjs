import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CHECK_INTERVAL_MS } from "./rehearsal.mjs";
import { openStore, respond, status, tick } from "./monitor.mjs";
import { configuration, healthTarget, transport } from "./transport.mjs";

const log = entry => console.log(JSON.stringify(entry));

async function main([command, ...args], env, clock) {
  const operator = command === "ack" || command === "reconcile";
  if ((!operator && !["init", "status", "run"].includes(command)) || args.length !== (operator ? 2 : 0)) {
    throw new Error("INVALID_COMMAND");
  }
  const path = env.G06_DB;
  if (!path || !isAbsolute(path)) throw new Error("ABSOLUTE_DB_PATH_REQUIRED");
  if (command !== "init" && !existsSync(path)) throw new Error("MISSING_STATE");
  const config = command === "init" || command === "run" ? configuration(env) : null;
  const db = openStore(path, healthTarget(env).href, { initialize: command === "init", routes: config });
  try {
    if (operator) return log(await respond(db, command, args[0], userInfo().username, args[1], clock()));
    if (command !== "run") return log(status(db));
    const adapters = transport(config);
    while (true) {
      const result = await tick(db, adapters, clock(), clock);
      log(result);
      await sleep(Math.max(0, result.sampled + CHECK_INTERVAL_MS - clock()));
    }
  } finally {
    db.close();
  }
}

process.umask(0o077);
main(process.argv.slice(2), process.env, Date.now).catch(error => {
  const code = /^[A-Z_]+$/.test(error.message) ? error.message : error.code ?? "MONITOR_FAILURE";
  console.error(JSON.stringify({ code }));
  process.exitCode = 1;
});
