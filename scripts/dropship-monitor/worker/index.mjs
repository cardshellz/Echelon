import { DurableObject } from "cloudflare:workers";
import { CHECK_INTERVAL_MS } from "../rehearsal.mjs";
import { ESCALATION_MS } from "../policy.mjs";
import { settings } from "./config.mjs";
import { command, deliver, probe } from "./http.mjs";
import { MODES, Store } from "./store.mjs";

const OPERATOR_PATH = "/api/internal/dropship-monitor/operator";
const object = env => env.STATE.getByName("g06-monitor-pair");
const log = entry => console.log(JSON.stringify(entry));
const reply = (status, body = {}) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function timestamp(at, floor = 1) {
  if (!Number.isSafeInteger(at) || at < floor || at > Number.MAX_SAFE_INTEGER - ESCALATION_MS) {
    throw new Error("INVALID_CLOCK");
  }
  return at;
}

async function run(store, storage, config, slot, clock) {
  const before = store.status(config.binding);
  const { slot: prior, sampled } = before.portal;
  const start = timestamp(clock(), timestamp(slot));
  if (prior !== null && slot < prior + CHECK_INTERVAL_MS) return { slot, action: "DUPLICATE_OR_OLD" };
  // Delayed scheduler retries must never impersonate missed checks.
  if (start - slot >= CHECK_INTERVAL_MS || (sampled !== null && start < sampled)) throw new Error("INVALID_SCHEDULE");
  const results = await Promise.all(MODES.map(mode => probe(config[mode], before[mode].heartbeat,
    () => timestamp(clock(), start))));
  const claimedAt = timestamp(clock(), start);
  const jobs = storage.transactionSync(() => {
    MODES.forEach((mode, i) => store.observe(before[mode], config[mode], results[i], slot, start));
    const after = store.status(config.binding);
    return store.claim(after, claimedAt);
  });
  const deliveries = [];
  let batch = jobs;
  let last = claimedAt;
  while (batch.length) {
    // Commit before each round. Only paired pages have a fallback, and that
    // fallback cannot recurse. A failed primary never delays a due backup.
    await storage.sync();
    const actions = await Promise.all(batch.map(({ page, mode }) => deliver(config[mode][page.route], page)));
    last = timestamp(clock(), last);
    const completed = storage.transactionSync(() => {
      const results = batch.map((job, i) => store.finish(job, actions[i], last));
      const retries = batch.flatMap((job, i) => job.fallback && actions[i] !== "RECEIVED"
        ? [store.claimPage(job.fallback, last)] : []);
      return { results, retries };
    });
    deliveries.push(...completed.results);
    batch = completed.retries;
  }
  return { slot, start, prior, portal: results[0].action, archon: results[1].action, deliveries };
}

export class Watchdog extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.clock = Date.now;
    this.store = new Store(ctx.storage.sql);
  }

  async cycle(slot) {
    // Serialize even across await points. At most three HTTP rounds are bounded
    // to five seconds each. Storage errors fail the callback, preserving retries.
    return this.ctx.blockConcurrencyWhile(async () => {
      let config;
      try {
        config = settings(this.env);
      } catch {
        log({ slot, code: "CONFIGURATION_INVALID" });
        throw new Error("CONFIGURATION_INVALID");
      }
      try {
        return await run(this.store, this.ctx.storage, config, slot, this.clock);
      } catch (error) {
        const known = ["INVALID_CLOCK", "INVALID_SCHEDULE", "INCOMPLETE_OUTBOX",
          "INCONSISTENT_PAIR", "STALE_RECEIPT", "BINDING_MISMATCH"];
        const code = known.includes(error?.message) ? error.message : "STORAGE_OR_RUNTIME_FAILURE";
        log({ slot, code });
        throw new Error(code);
      }
    });
  }

  async operate(input) {
    const config = settings(this.env);
    const now = timestamp(this.clock());
    return this.ctx.storage.transactionSync(() => {
      if (input.command === "status") return this.store.status(config.binding);
      if (input.command === "init") return this.store.initialize(config, now);
      return this.store.respond(config, input, now);
    });
  }
}

function authorized(request, token) {
  const encoder = new TextEncoder();
  const actual = encoder.encode(request.headers.get("authorization") ?? "");
  const expected = encoder.encode("Bearer " + token);
  return actual.length === expected.length && crypto.subtle.timingSafeEqual(actual, expected);
}

export default {
  async scheduled(event, env) {
    if (env.G06_ENABLED !== "true") return log({ code: "DISABLED" });
    try {
      log(await object(env).cycle(event.scheduledTime));
    } catch {
      // RPC and storage errors can contain internal details. Report a failed
      // scheduled invocation without exposing request or response contents.
      throw new Error("MONITOR_CYCLE_FAILED");
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (env.G06_ENABLED !== "true" || url.protocol !== "https:" || url.pathname !== OPERATOR_PATH ||
        url.search || !["GET", "POST"].includes(request.method)) return reply(404);
    try {
      const { actor } = settings(env);
      if (!authorized(request, env.G06_OPERATOR_TOKEN)) return reply(401);
      let input = { command: "status" };
      if (request.method === "POST") {
        try {
          input = await command(request);
        } catch {
          return reply(400, { code: "INVALID_COMMAND" });
        }
      }
      const result = await object(env).operate(input);
      log({ actor, command: input.command, code: result.code ?? "OK" });
      return reply(result.code ? 409 : 200, result);
    } catch {
      log({ code: "OPERATOR_UNAVAILABLE" });
      return reply(503, { code: "OPERATOR_UNAVAILABLE" });
    }
  },
};
