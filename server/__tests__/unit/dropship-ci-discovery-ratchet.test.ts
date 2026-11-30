import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DROPSHIP_BROWSER_FEATURES } from "../../../scripts/ci/dropship-browser-features.mjs";
import { CI_GUARD_TEST_FILES } from "../../../scripts/ci/guard-test-manifest.mjs";
import { POSTGRES_TEST_FILES } from "../../../scripts/ci/postgres-test-manifest";

const REPO_ROOT = process.cwd();

function walkAllTestFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".git", "dist", "build", "test-results", "playwright-report"].includes(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkAllTestFiles(full, out);
    } else if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
      out.push(path.relative(REPO_ROOT, full).replace(/\\/g, "/"));
    }
  }
  return out.sort();
}

function extractCiContractsVitestFiles(ciWorkflowText: string): string[] {
  const lines = ciWorkflowText.split(/\r?\n/);
  const discovered: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] === "        run: >-" && lines[i + 1] === "          npx vitest run") {
      let j = i + 2;
      while (j < lines.length && /^ {10}\S/.test(lines[j])) {
        discovered.push(lines[j].trim());
        j += 1;
      }
    }
  }
  return discovered;
}

export function isDropshipOwnedTestPath(relPath: string): boolean {
  if (relPath.startsWith("server/modules/dropship/")) return true;
  if (relPath.startsWith("shared/dropship/")) return true;
  if (/^shared\/__tests__\/.*dropship/i.test(relPath)) return true;
  if (/^scripts\/__tests__\/.*dropship/i.test(relPath)) return true;
  if (relPath.startsWith("client/") && /(?:dropship|VendorPortal|StoreOAuth|store-oauth)/.test(relPath)) return true;
  if (/^test\/browser\/dropship-.*\.spec\.ts$/.test(relPath)) return true;
  return false;
}

export function findOrphanedDropshipTests(input: {
  allTestFiles: readonly string[];
  guardFiles: ReadonlySet<string>;
  contractsFiles: ReadonlySet<string>;
  postgresFiles: ReadonlySet<string>;
  browserSpecFiles: ReadonlySet<string>;
}): string[] {
  return input.allTestFiles.filter((file) => {
    if (!isDropshipOwnedTestPath(file)) return false;
    const autoUnit = /(?:^|\/)__tests__\/.*\.test\.ts$/.test(file) && file.toLowerCase().includes("unit");
    if (autoUnit) return false;
    if (input.guardFiles.has(file)) return false;
    if (input.contractsFiles.has(file)) return false;
    if (input.postgresFiles.has(file)) return false;
    if (input.browserSpecFiles.has(file)) return false;
    return true;
  });
}

describe("DRP-R17 — Zero-Orphan Dropship CI Discovery & LF Normalization Ratchet", () => {
  const ciWorkflow = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
  const contractsList = extractCiContractsVitestFiles(ciWorkflow);
  const contractsSet = new Set(contractsList);
  const guardSet = new Set<string>(CI_GUARD_TEST_FILES);
  const postgresSet = new Set<string>(POSTGRES_TEST_FILES);
  const browserSet = new Set<string>(
    Object.values(DROPSHIP_BROWSER_FEATURES).flatMap((group: { tests: readonly string[] }) => [...group.tests]),
  );

  it("enforces LF line endings in .gitattributes so cross-OS golden and SQL text assertions never diverge", () => {
    const gitattributesPath = path.join(REPO_ROOT, ".gitattributes");
    expect(existsSync(gitattributesPath)).toBe(true);
    const content = readFileSync(gitattributesPath, "utf8");
    expect(content).toMatch(/^\*\s+text=auto\s+eol=lf$/m);
  });

  it("type-checks 100% of Dropship browser specs, stubs, and harnesses via tsconfig.tests.browser.json in CI", () => {
    const browserTsconfigPath = path.join(REPO_ROOT, "tsconfig.tests.browser.json");
    expect(existsSync(browserTsconfigPath)).toBe(true);
    const raw = readFileSync(browserTsconfigPath, "utf8");
    const parsed = JSON.parse(raw.slice(raw.indexOf("{"))) as {
      extends?: string;
      exclude?: string[];
      include?: string[];
    };
    expect(parsed.extends).toBe("./tsconfig.tests.json");
    expect(parsed.exclude).toBeUndefined();
    expect(parsed.include).toEqual(
      expect.arrayContaining([
        "test/browser/dropship-*.ts",
        "test/browser/fixtures/dropship-*.tsx",
        "shared/**/*",
      ]),
    );
    expect(ciWorkflow).toContain("run: npx tsc -p tsconfig.tests.browser.json");
  });

  it("proves prohibited unscheduled Dropship test paths fail and permitted scheduled paths pass", () => {
    const base = {
      guardFiles: guardSet,
      contractsFiles: contractsSet,
      postgresFiles: postgresSet,
      browserSpecFiles: browserSet,
    };
    // Prohibited examples: missing 'unit' in path and absent from contracts/postgres/browser manifests.
    expect(
      findOrphanedDropshipTests({
        ...base,
        allTestFiles: [
          "shared/dropship/__tests__/unscheduled-fee.test.ts",
          "server/modules/dropship/__tests__/integration/unscheduled-wallet.integration.test.ts",
          "client/src/pages/dropship/__tests__/DropshipUnscheduled.test.ts",
        ],
      }),
    ).toEqual([
      "shared/dropship/__tests__/unscheduled-fee.test.ts",
      "server/modules/dropship/__tests__/integration/unscheduled-wallet.integration.test.ts",
      "client/src/pages/dropship/__tests__/DropshipUnscheduled.test.ts",
    ]);

    // Permitted examples: auto-discovered unit path, registered PG integration path, and registered contract path.
    expect(
      findOrphanedDropshipTests({
        ...base,
        allTestFiles: [
          "server/modules/dropship/__tests__/unit/new-pure-domain.test.ts",
          "server/modules/dropship/__tests__/integration/dropship-schema.integration.test.ts",
          "shared/dropship/__tests__/wallet-funding-fee.test.ts",
        ],
      }),
    ).toEqual([]);
  });

  it("enforces zero CI-orphaned Dropship test or spec files across the entire repository", () => {
    const allTestFiles = walkAllTestFiles(REPO_ROOT);
    const orphaned = findOrphanedDropshipTests({
      allTestFiles,
      guardFiles: guardSet,
      contractsFiles: contractsSet,
      postgresFiles: postgresSet,
      browserSpecFiles: browserSet,
    });
    expect(
      orphaned,
      `Dropship test/spec file(s) discovered on disk that execute in NO CI workflow! ` +
        `Place pure unit tests under __tests__/unit/*.test.ts, register PostgreSQL suites in ` +
        `scripts/ci/postgres-test-manifest.ts, register UI/shared contracts in .github/workflows/ci.yml, ` +
        `or register browser specs in scripts/ci/dropship-browser-features.mjs:\n` +
        orphaned.join("\n"),
    ).toEqual([]);
  });

  it("keeps every file in ci.yml contracts steps real on disk and free of duplicates", () => {
    expect(contractsList.length).toBeGreaterThan(0);
    expect(new Set(contractsList).size).toBe(contractsList.length);
    for (const rel of contractsList) {
      expect(existsSync(path.join(REPO_ROOT, rel)), `Missing CI contract test file: ${rel}`).toBe(true);
    }
  });
});
