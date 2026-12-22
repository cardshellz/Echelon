// Loaded by Node before the Vitest fork or the isolated web bundle imports an adapter.
const { AsyncLocalStorage } = require("node:async_hooks");
const { appendFileSync } = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const net = require("node:net");
const dns = require("node:dns");

const host = "127.0.0.1";
const web = process.env.STAGE0_WEB_BUNDLE === "1";
const role = web ? "echelon" : "stage0";
const database = new URL(web ? process.env.DATABASE_URL : process.env.ECHELON_TEST_DATABASE_URL);
const audit = process.env.STAGE0_AUDIT;
if (database.hostname !== host || !database.port || database.protocol !== "postgresql:"
    || database.username !== role || database.pathname !== "/" + role || database.search
    || (web && (process.env.DROPSHIP_REQUIRE_SANDBOX !== "true" || process.env.DISABLE_SCHEDULERS !== "true"))
    || database.hash || !audit || process.env.ECHELON_TEST_DATABASE_DISPOSABLE !== "true") {
  throw new Error("STAGE0_INVALID_DATABASE");
}
const databasePort = Number(database.port);
// Only the compiled-host test parent binds a second receiver. Pin it before
// importing the bundle so later configuration changes cannot redirect mail.
const mailboxPort = web ? Number(process.env.DROPSHIP_SANDBOX_SMTP_PORT) : null;
if (web && (!Number.isInteger(mailboxPort) || mailboxPort < 1024 || mailboxPort > 65535
    || mailboxPort === databasePort)) throw new Error("STAGE0_INVALID_MAILBOX");
const listeners = new Set();
const probes = new AsyncLocalStorage();
const record = event => appendFileSync(audit, JSON.stringify(event) + "\n");
function deny(transport) {
  const probe = probes.getStore();
  record({ decision: "denied", transport, probe: probe?.name ?? null });
  probe?.attempts.push(transport);
  throw Object.assign(new Error("STAGE0_EGRESS_DENIED " + transport), { code: "STAGE0_EGRESS_DENIED" });
}
function block(target, keys, transport) {
  for (const key of keys) {
    if (typeof target[key] === "function") target[key] = function blocked() { return deny(transport); };
  }
}

// Only the test listeners and the runner's database are reachable.
// Do not delegate the original mutable options, DNS lookup override or socket path.
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (port, address, callback) {
  if (web && port?.port === 0 && port.host === host && typeof address === "function") {
    // The web entry uses listen(options, callback). Discard every other
    // option, including a possible path or file descriptor.
    callback = address;
    port = 0;
    address = host;
  }
  if (port !== 0 || address !== host) return deny("listen");
  this.prependOnceListener("listening", () => {
    const assignedPort = this.address().port;
    listeners.add(assignedPort);
    if (web) record({ decision: "listening", port: assignedPort });
    this.once("close", () => listeners.delete(assignedPort));
  });
  return listen.call(this, 0, host, callback);
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [options, second, third] = Array.isArray(args[0]) ? args[0] : args;
  const object = typeof options === "object" && options !== null;
  const port = Number(object ? options.port : options);
  const address = object ? options.host : second;
  const callback = object ? second : third;
  if (address !== host || options?.path || (port !== databasePort && port !== mailboxPort && !listeners.has(port))) return deny("tcp");
  const transport = port === databasePort ? "postgres" : port === mailboxPort ? "mailbox" : "fixture";
  record({ decision: "local", transport });
  return connect.call(this, port, host, callback);
};
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.protocol !== "http:" || url.hostname !== host || !listeners.has(Number(url.port))) return deny("fetch");
  return originalFetch(request, { redirect: "error" });
};

for (const module of ["http", "https"]) block(require("node:" + module), ["get", "request"], module);
block(require("node:http2"), ["connect"], "http2");
block(require("node:tls"), ["connect"], "tls");
block(require("node:dgram").Socket.prototype, ["send", "sendto", "connect"], "udp");
for (const resolver of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  block(resolver, Object.getOwnPropertyNames(resolver).filter(key => /^(resolve|reverse|lookupService)/.test(key)), "dns");
}
const lookup = dns.lookup;
dns.lookup = (name, ...args) => name === host ? lookup(name, ...args) : deny("dns");
block(dns.promises, ["lookup"], "dns");
const subprocess = require("node:child_process");
block(subprocess, ["exec", "execFile", "spawn", "execSync", "execFileSync", "spawnSync", "fork"], "child");
if (web) {
  // Stripe's NodePlatformFunctions.getUname asks once for User-Agent metadata.
  // Refuse even that exact invocation and distinguish it in the parent audit.
  subprocess.exec = (...args) => deny(args.length === 2 && args[0] === "uname -a"
    && typeof args[1] === "function" ? "child-uname" : "child");
}
block(require("node:worker_threads"), ["Worker"], "worker");
block(globalThis, ["WebSocket", "EventSource"], "websocket");
syncBuiltinESMExports();
Object.defineProperty(globalThis, "stage0Guard", {
  value: Object.freeze({
    probe: (name, attempts, run) => probes.run({ name, attempts }, run),
    noDispatch(route) {
      if (typeof route !== "string" || !/^[a-z-]{1,32}$/.test(route)) throw new Error("STAGE0_INVALID_ROUTE");
      record({ decision: "no_dispatch", route });
    },
    receipt(route, method, outcome) {
      if (typeof route !== "string" || !/^[a-z-]{1,32}$/.test(route) || !["GET", "POST", "PUT", "DELETE", "SMTP"].includes(method)
          || !["captured", "wrong_target", "wrong_identity", "unexpected"].includes(outcome)) {
        throw new Error("STAGE0_INVALID_RECEIPT");
      }
      record({ decision: "receipt", route, method, outcome });
    },
  }),
});
record({ decision: "installed" });
