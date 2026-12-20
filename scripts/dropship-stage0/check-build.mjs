import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../../", import.meta.url));
const required = ["fresh-reset", "invalidated-cancellation", "mixed-cancellation", "expired-withdrawal", "lost-withdrawal"];
const timeoutMs = 30_000;
const offlinePorts = new Set([
  "server/db",
  "server/modules/dropship/application/dropship-platform-logger",
  "server/modules/dropship/infrastructure/dropship-marketplace-credentials",
  "server/modules/dropship/infrastructure/dropship-payment-hold-expiration.repository",
  "server/modules/dropship/infrastructure/dropship-stripe-funding.provider",
  "server/modules/dropship/infrastructure/dropship-wallet.repository",
].map(path => resolve(root, path)));

async function compileContract() {
  // Link only the production paths under test. Do not load the web entry point,
  // Vite, dotenv, application test setup, a real pool or any provider factories.
  const result = await build({
    absWorkingDir: root, entryPoints: ["test/dropship-stage0/rollback-build.contract.ts"],
    bundle: true, platform: "node", format: "esm", target: "node20", packages: "external",
    write: false, metafile: true, logLevel: "silent",
    plugins: [{
      name: "offline-ports",
      setup(builder) {
        builder.onResolve({ filter: /^\./ }, ({ resolveDir, path }) => {
          if (offlinePorts.has(resolve(resolveDir, path))) {
            return { path: resolve(root, "test/dropship-stage0/rollback-build.offline.ts") };
          }
        });
      },
    }],
  });
  const allowed = new Set(["node:assert/strict", "node:util", "crypto", "node:crypto", "zod"]);
  const outputs = Object.values(result.metafile.outputs);
  if (outputs.length !== 1 || result.warnings.length ||
      outputs[0].imports.some(entry => entry.kind !== "import-statement" || !allowed.has(entry.path))) {
    throw new Error("Unexpected build contract dependencies");
  }
  return result.outputFiles[0].contents;
}

async function checkBuild() {
  const input = await compileContract();
  // No inherited credentials, NODE_OPTIONS, shell or caller-controlled test selection.
  const env = { NODE_ENV: "production", DISABLE_SCHEDULERS: "true" };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  const child = spawnSync(process.execPath, ["--input-type=module"], {
    input, cwd: root, env, timeout: timeoutMs, windowsHide: true, encoding: "utf8",
  });
  const receipts = child.stdout?.split(/\r?\n/) ?? [];
  const missing = required.find((name, index) => receipts[index] !== name);
  // An early successful exit, skipped case, duplicate, or unrelated stdout is not a pass.
  if (child.error || child.status !== 0 || missing || receipts.length !== required.length + 1 || receipts.at(-1) !== "") {
    console.error(JSON.stringify({ code: "DROPSHIP_BUILD_CONTRACT_FAILED", check: missing ?? "worker" }));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({ code: "DROPSHIP_BUILD_CONTRACT_PASSED", checks: required }));
}

try {
  await checkBuild();
} catch {
  // Do not forward worker output, source excerpts or environment details to build logs.
  console.error(JSON.stringify({ code: "DROPSHIP_BUILD_CONTRACT_UNAVAILABLE" }));
  process.exitCode = 1;
}
