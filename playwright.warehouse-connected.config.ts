import procurementConfig from "./playwright.procurement-connected.config";
import { defineConfig } from "@playwright/test";

// Keep this focused gate separate from the procurement matrix. It reuses the
// disposable database, login, and browser setup, not a mocked warehouse API.
export default defineConfig({
  ...procurementConfig,
  testMatch: "warehouse-picker.spec.ts",
  testDir: "./test/connected/warehouse",
  outputDir: "test-results/warehouse-connected",
});
