import { execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { readFileSync } from "node:fs";

// /proc/net/dev includes interfaces without assigned addresses. Checking only
// os.networkInterfaces() could miss a second, unconfigured network adapter.
export function requireIsolation({ uid, status, devices }) {
  if (!Number.isSafeInteger(uid) || uid <= 0 || !/^NoNewPrivs:\s*1$/m.test(status)
      || !/^CapEff:\s*0+$/m.test(status) || !/^CapBnd:\s*0+$/m.test(status)) {
    throw new Error("STAGE0_UNSAFE_PRIVILEGES");
  }
  const [header, columns, link, ...others] = devices.trimEnd().split("\n");
  if (!header.startsWith("Inter-") || !columns?.includes("bytes") || others.length
      || !/^\s*lo:(?:\s+\d+){16}$/.test(link)) {
    throw new Error("STAGE0_EXPECTED_LOOPBACK_ONLY");
  }
}

// UDP connect asks the kernel to select a route without sending any payload.
// Use numeric documentation addresses so no resolver or provider is involved.
export async function selectRoute(type, address) {
  const socket = createSocket(type);
  try {
    socket.connect(443, address);
    await once(socket, "connect");
  } finally {
    socket.close();
  }
}

export async function verifyRoutes(route) {
  await route("udp4", "127.0.0.1");
  const denials = {};
  for (const [type, address] of [["udp4", "192.0.2.1"], ["udp6", "2001:db8::1"]]) {
    try {
      await route(type, address);
    } catch (error) {
      if (error.code !== "ENETUNREACH" && !(type === "udp6" && error.code === "EAFNOSUPPORT")) {
        throw error;
      }
      denials[type] = error.code;
      continue;
    }
    throw new Error("STAGE0_UNEXPECTED_ROUTE " + type);
  }
  return denials;
}

// Execute in a fresh process outside Vitest and its JS transport hooks.
if (typeof import.meta.main !== "boolean") throw new Error("STAGE0_EXPECTED_NODE_24_WITH_MAIN");
if (import.meta.main) {
  if (process.platform !== "linux" || !process.versions.node.startsWith("24.") || globalThis.stage0Guard) {
    throw new Error("STAGE0_EXPECTED_UNGUARDED_LINUX_NODE_24");
  }
  const uid = process.getuid();
  requireIsolation({
    uid,
    status: readFileSync("/proc/self/status", "utf8"),
    devices: readFileSync("/proc/net/dev", "utf8"),
  });
  const postgres = execFileSync("/usr/lib/postgresql/17/bin/postgres", ["--version"], {
    encoding: "utf8",
  }).trim();
  if (!/^postgres \(PostgreSQL\) 17\./.test(postgres)) throw new Error("STAGE0_EXPECTED_POSTGRES_17");
  const denials = await verifyRoutes(selectRoute);
  console.log(JSON.stringify({
    code: "STAGE0_NETWORK", node: process.version, postgres, uid, interfaces: ["lo"], denials,
  }));
}
