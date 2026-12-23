import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";
import { rm, readFile } from "fs/promises";
import { execFileSync } from "node:child_process";

// server deps to bundle to reduce openat(2) syscalls
// which helps cold start times
const allowlist = [
  "@google/generative-ai",
  "axios",
  // v4.1.0's CommonJS export is .js under type:module and crashes when externalized.
  "binpackingjs",
  "connect-pg-simple",
  "cors",
  "date-fns",
  "drizzle-orm",
  "drizzle-zod",
  "express",
  "express-rate-limit",
  "express-session",
  "jsonwebtoken",
  "memorystore",
  "multer",
  "nanoid",
  "nodemailer",
  "openai",
  "passport",
  "passport-local",
  "pg",
  "stripe",
  "uuid",
  "ws",
  "xlsx",
  "zod",
  "zod-validation-error",
];

async function buildAll() {
  // Block a build that re-enables retired dropship writes before touching existing artifacts.
  const env: NodeJS.ProcessEnv = { NODE_ENV: "production" };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  execFileSync(process.execPath, ["scripts/dropship-stage0/check-build.mjs"], { env, stdio: "inherit", windowsHide: true });
  await rm("dist", { recursive: true, force: true });

  console.log("building client...");
  await viteBuild();

  execFileSync(process.execPath, ["scripts/observability/generate-audit-catalog.mjs", "--write"], { stdio: "inherit", windowsHide: true });

  const catalog = JSON.parse(await readFile("dist/technical-audit-catalog.json", "utf-8")) as {sourceCommit: string};
  const buildDefinitions = {
    "process.env.NODE_ENV": '"production"',
    __ECHELON_PACKAGED_SOURCE_COMMIT__: JSON.stringify(catalog.sourceCommit),
  };
  console.log("building server...");
  const pkg = JSON.parse(await readFile("package.json", "utf-8"));
  const allDeps = [
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
  ];
  const externals = allDeps.filter((dep) => !allowlist.includes(dep));

  await esbuild({
    entryPoints: ["server/index.ts"],
    platform: "node",
    bundle: true,
    format: "cjs",
    outfile: "dist/index.cjs",
    define: buildDefinitions,
    minify: true,
    external: externals,
    logLevel: "info",
  });
  await esbuild({
    entryPoints: ["server/jobs/run-inventory-opening-capture.ts"],
    platform: "node", bundle: true, format: "cjs",
    outfile: "dist/inventory-opening-capture.cjs",
    define: buildDefinitions,
    minify: true, external: externals, logLevel: "info",
  });
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
