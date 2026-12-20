import { resolve } from "node:path";
import { webMemoryFlags } from "./sustained.mjs";

export default {
  envDir: false, cacheDir: resolve(process.env.TMPDIR, "vite"),
  resolve: { alias: { "@shared": resolve("shared"), "@": resolve("client/src") } },
  test: {
    globals: true, environment: "node", pool: "forks", isolate: true, fileParallelism: false,
    include: JSON.parse(process.env.STAGE0_FILES),
    execArgv: ["--require", resolve("scripts/dropship-stage0/guard.cjs"),
      ...(process.env.DROPSHIP_W6_SUSTAINED === "1" ? webMemoryFlags() : [])],
    setupFiles: ["scripts/dropship-stage0/require-guard.mjs"],
    reporters: ["default", "json"], outputFile: { json: process.env.STAGE0_REPORT },
    testTimeout: 30_000, hookTimeout: 300_000,
    allowOnly: false, passWithNoTests: false,
  },
};
