// Local-only runtime verification. Test builds use an ephemeral loopback server,
// a fictitious credential, no telemetry and no inherited provider configuration.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { bundles } from "./bundle.mjs";

const run = promisify(execFile);
const fixture = createHash("sha256").update("synthetic heartbeat only").digest("hex");
const paths = { portal: "/api/health", archon: "/api/internal/dropship-monitor/heartbeat" };
const targets = { portal: "https://portal.invalid", archon: "https://archon.invalid" };
const code = await bundles(targets.portal + paths.portal, targets.archon + paths.archon);
const directory = await mkdtemp(join(tmpdir(), "g06-k6-"));
const requests = [];
let scenario;
const server = createServer((req, res) => {
  requests.push({ method: req.method, path: req.url, auth: req.headers.authorization });
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (scenario === "redirect") {
    res.writeHead(302, { Location: "/unexpected" });
  } else if (scenario === "unavailable") {
    res.statusCode = 503;
  }
  const completedAtMs = Date.now() - (scenario === "stale" ? 121_000 : 0);
  res.end(req.url === paths.portal
    ? JSON.stringify({ ok: scenario !== "bad-body" })
    : JSON.stringify({ version: 1, sequence: 7, completedAtMs }));
});

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  for (const mode of ["portal", "archon"]) {
    const script = code[mode].replace(targets[mode], origin);
    assert.ok(script.includes(origin + paths[mode]) && !script.includes("https://"));
    const file = mode + ".js";
    // A threshold makes a failed assertion visible as a nonzero local k6 exit.
    await writeFile(join(directory, file), script +
      '\nexport const options = { thresholds: { checks: ["rate==1"] } };\n');
    for (const name of ["healthy", "redirect", "unavailable", mode === "portal" ? "bad-body" : "stale"]) {
      scenario = name;
      requests.length = 0;
      const args = ["run", "--no-usage-report", "--quiet", "--include-system-env-vars=false"];
      if (mode === "archon") args.push("--secret-source=mock=g06-heartbeat=" + fixture);
      const result = await run("k6", [...args, file], {
        cwd: directory, timeout: 15_000, windowsHide: true,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: directory, APPDATA: directory },
      }).then(r => ({ ...r, code: 0 }), error => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
      const logs = result.stdout + result.stderr;
      assert.ok(!logs.includes(fixture), "credential leaked");
      assert.equal(result.code, name === "healthy" ? 0 : 99, logs);
      if (name !== "healthy") assert.match(logs, /G06_PROBE_FAILED/);
      assert.deepEqual(requests, [{ method: "GET", path: paths[mode],
        auth: mode === "archon" ? "Bearer " + fixture : undefined }]);
      console.log("PASS", mode, name);
    }
  }
} finally {
  server.close();
  await rm(directory, { recursive: true, force: true });
}
