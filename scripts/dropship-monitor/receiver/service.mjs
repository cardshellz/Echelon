import { once } from "node:events";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { configuration } from "./config.mjs";
import { receiver } from "./http.mjs";
import { emailSender } from "./email.mjs";
import { deliverOne, openQueue, readSummary, summary } from "./outbox.mjs";

const log = message => console.log(JSON.stringify(message));

async function main(args, env, clock) {
  const [command] = args;
  if (args.length !== 1 || !["init", "status", "run"].includes(command)) throw new Error("INVALID_COMMAND");
  const path = env.PAGE_DB;
  if (!path || !isAbsolute(path) || (command !== "init" && !existsSync(path))) throw new Error("INVALID_STATE");
  if (command === "status") return log({ pages: readSummary(path) });
  const config = configuration(env);
  const db = openQueue(path, config, command === "init");
  let server;
  try {
    if (command !== "run") return log({ source: config.source, pages: summary(db) });
    const send = emailSender(config, fetch);
    server = receiver(config, db, clock, log);
    server.listen(config.port, "127.0.0.1");
    await once(server, "listening");
    server.on("error", () => server.close());
    log({ source: config.source, action: "LISTENING" });
    while (server.listening) {
      const result = await deliverOne(db, send, clock);
      if (result) log(result);
      await sleep(1_000);
    }
    throw new Error("LISTENER_STOPPED");
  } finally {
    server?.close();
    server?.closeAllConnections();
    db.close();
  }
}

process.umask(0o077);
main(process.argv.slice(2), process.env, Date.now).catch(error => {
  const code = /^[A-Z_]+$/.test(error.message) ? error.message : "RECEIVER_FAILURE";
  console.error(JSON.stringify({ code }));
  process.exitCode = 1;
});
