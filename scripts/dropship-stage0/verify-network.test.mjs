import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";
import { requireIsolation, selectRoute, verifyRoutes } from "./verify-network.mjs";

const fixture = {
  uid: 999,
  status: "CapEff:\t0000000000000000\nCapBnd:\t0000000000000000\nNoNewPrivs:\t1\n",
  devices: "Inter-| Receive | Transmit\n face |bytes ...\n    lo:" + " 0".repeat(16) + "\n",
};

test("requires a non-root identity with zero capabilities and only loopback", () => {
  assert.doesNotThrow(() => requireIsolation(fixture));
  for (const overrides of [
    { uid: 0 }, { uid: undefined }, { status: "" },
    { status: fixture.status.replace("Privs:\t1", "Privs:\t0") },
    { status: fixture.status.replace("CapEff:\t0", "CapEff:\t1") },
    { status: fixture.status.replace("CapBnd:\t0", "CapBnd:\t1") },
    { devices: "" }, { devices: fixture.devices.replace("lo:", "eth0:") },
    { devices: fixture.devices + " eth0:" + " 0".repeat(16) + "\n" },
  ]) {
    assert.throws(() => requireIsolation({ ...fixture, ...overrides }), /STAGE0_/);
  }
});

test("positive control selects an actual loopback route without sending data", async () => {
  await selectRoute("udp4", "127.0.0.1");
});

function routes(outcomes) {
  return async (_type, address) => {
    const code = outcomes[address];
    if (code) throw Object.assign(new Error(code), { code });
  };
}

test("requires both documentation networks to be unreachable or IPv6 unavailable", async () => {
  for (const udp6 of ["ENETUNREACH", "EAFNOSUPPORT"]) {
    const route = routes({ "192.0.2.1": "ENETUNREACH", "2001:db8::1": udp6 });
    assert.deepEqual(await verifyRoutes(route), { udp4: "ENETUNREACH", udp6 });
  }
});

test("a route, arbitrary error, JS guard refusal or broken positive control cannot count as isolation", async () => {
  for (const [address, code] of [
    ["127.0.0.1", "ENETUNREACH"], ["192.0.2.1", null], ["2001:db8::1", null],
    ["192.0.2.1", "EAFNOSUPPORT"], ["2001:db8::1", "ETIMEDOUT"],
    ["192.0.2.1", "STAGE0_EGRESS_DENIED"],
  ]) {
    const route = routes({ "192.0.2.1": "ENETUNREACH", "2001:db8::1": "ENETUNREACH", [address]: code });
    await assert.rejects(verifyRoutes(route), new RegExp(code ?? "STAGE0_UNEXPECTED_ROUTE"));
  }
});

test("PR rehearsal retains the repository's pinned PostgreSQL image and both checks", () => {
  const workflow = name => readFileSync(new URL("../../.github/workflows/" + name + ".yml", import.meta.url), "utf8");
  const image = workflow("ci").match(/image: (mirror\.gcr\.io\/library\/postgres:17@sha256:[a-f0-9]{64})/)[1];
  const job = workflow("dropship-stage0");
  assert.ok(job.includes("POSTGRES_IMAGE: " + image));
  assert.ok(job.includes('check_bulk=1'));
  assert.ok(job.includes('--env STAGE0_CHECK_BULK_MEMORY="$check_bulk"'));
  assert.ok(job.includes('server/modules/dropship/*/*listing*setting*'));
  assert.match(job, /docker run --rm --network=none --user=postgres --cap-drop=ALL/);
  assert.match(job, /--security-opt=no-new-privileges --read-only/);
  assert.match(job, /--entrypoint \/bin\/sh "\$POSTGRES_IMAGE" -ec/);
  assert.deepEqual([...job.matchAll(/^ +node scripts\/dropship-stage0\/(.+)$/gm)].map(match => match[1]),
    ["verify-network.mjs", "run.mjs", "verify-network.mjs"]);
  assert.match(job, /verify-network\.mjs\s+node --test .*test\/dropship-stage0\/\*\.test\.mjs\s+node scripts\/dropship-stage0\/run\.mjs/);
  assert.match(job, /run: npm run build[\s\S]+docker run --rm --network=none/);
});
