// Build only. No provider credentials, API clients, uploads or remote execution.
import { build } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { healthTarget } from "../transport.mjs";

function publicHost(url) {
  const labels = url.hostname.split(".");
  if (url.port || url.hostname.length > 253 || labels.length < 2 ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !/^[a-z]{2,63}$/.test(labels.at(-1))) throw Error("INVALID_PROBE_HOST");
  return url.hostname;
}

export async function bundles(portalUrl, archonUrl) {
  const portal = healthTarget({ G06_HEALTH_URL: portalUrl });
  const archon = healthTarget({ G06_MODE: "archon", G06_HEARTBEAT_URL: archonUrl });
  if (publicHost(portal) === publicHost(archon)) throw Error("SEPARATE_PROBE_HOSTS_REQUIRED");

  const output = {};
  for (const [mode, target] of Object.entries({ portal, archon })) {
    const result = await build({
      entryPoints: [fileURLToPath(new URL("./" + mode + ".mjs", import.meta.url))],
      bundle: true, format: "esm", platform: "neutral", target: "es2020", write: false,
      external: ["k6", "k6/*"], define: { __G06_TARGET__: JSON.stringify(target.href) },
    });
    output[mode] = result.outputFiles[0].text;
  }
  return output;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 5) throw Error("EXPECTED_PORTAL_URL_ARCHON_URL_AND_NEW_DIRECTORY");
  const [, , portalUrl, archonUrl, folder] = process.argv;
  const checks = await bundles(portalUrl, archonUrl);
  await mkdir(folder, { mode: 0o700 });
  for (const [mode, code] of Object.entries(checks)) {
    await writeFile(join(folder, "g06-" + mode + ".js"), code, { flag: "wx", mode: 0o600 });
  }
}
