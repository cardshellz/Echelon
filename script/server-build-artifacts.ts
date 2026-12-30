import { readFile } from "node:fs/promises";
import { build as esbuild } from "esbuild";
import type { BuildOptions } from "esbuild";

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


export async function serverBuildExternals(): Promise<string[]> {
  const pkg = JSON.parse(await readFile("package.json", "utf-8"));
  return [...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})]
    .filter((dep) => !allowlist.includes(dep));
}

/** The maintenance entry is explicit and does not start the web app or a worker. */
export async function buildHistoricalPickedDispatchBundle(options: {
  outfile?: string;
  define: Record<string, string>;
  external?: string[];
  logLevel?: BuildOptions["logLevel"];
}): Promise<void> {
  await esbuild({
    entryPoints: ["script/repair-historical-picked-dispatch-entry.ts"],
    platform: "node", bundle: true, format: "cjs",
    outfile: options.outfile ?? "dist/repair-historical-picked-dispatch.cjs",
    define: options.define,
    minify: true,
    external: options.external ?? await serverBuildExternals(),
    logLevel: options.logLevel ?? "info",
  });
}
