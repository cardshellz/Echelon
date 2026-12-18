if (!globalThis.stage0Guard || process.env.DISABLE_SCHEDULERS !== "true"
    || process.env.DATABASE_URL || process.env.EXTERNAL_DATABASE_URL) {
  throw new Error("Stage 0 isolation missing. Use node scripts/dropship-stage0/run.mjs");
}
