import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { validPage } from "./config.mjs";
import { enqueue } from "./outbox.mjs";

const BODY_LIMIT = 1024;
const PATH = "/api/internal/dropship-monitor/page";

function authorized(req, token) {
  const supplied = req.headersDistinct.authorization;
  if (supplied?.length !== 1) return false;
  const actual = Buffer.from(supplied[0]);
  const expected = Buffer.from("Bearer " + token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readPage(req) {
  if (req.headersDistinct["content-type"]?.length !== 1 || req.headers["content-type"] !== "application/json" ||
      req.headers["content-encoding"] || Number(req.headers["content-length"]) > BODY_LIMIT) return null;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > BODY_LIMIT) return null;
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)));
}

export function receiver(config, db, clock, log) {
  const server = createServer({
    maxHeaderSize: 4096, requestTimeout: 5_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000,
  }, async (req, res) => {
    const reply = (status, body = {}) => {
      res.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST" || req.url !== PATH) return reply(404);
    if (!authorized(req, config.token)) return reply(401);
    let id;
    try {
      const keys = req.headersDistinct["idempotency-key"];
      if (keys?.length !== 1 || !validPage(config, keys[0], await readPage(req))) return reply(400);
      id = keys[0];
    } catch {
      return reply(400);
    }
    try {
      const at = clock();
      const action = enqueue(db, id, at);
      log({ id, at, action });
    } catch {
      log({ code: "QUEUE_UNAVAILABLE" });
      return reply(503);
    }
    return reply(200, { received: id });
  });
  server.maxConnections = 32;
  return server;
}
