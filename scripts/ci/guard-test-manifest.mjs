/** These guards run once in CI preflight. Local test:unit still includes them. */
export const CI_GUARD_TEST_FILES = Object.freeze([
  "server/__tests__/unit/money-read-boundaries.test.ts",
  "server/__tests__/unit/postgres-ci-shards.test.ts",
  "server/__tests__/unit/migration-prefix-collision.test.ts",
  "server/__tests__/unit/migration-allocation.test.ts",
  "server/__tests__/unit/migration-inherited-provenance.test.ts",
  "server/__tests__/unit/browser-ci-selection.test.ts",
  "server/__tests__/unit/dropship-browser-features.test.ts",
  "server/__tests__/unit/writer-ratchet.test.ts",
  "server/__tests__/unit/test-typecheck-ratchet.test.ts",
  "server/__tests__/unit/ci-fast-feedback.test.ts",
  "server/__tests__/unit/returns-workflow-ci.test.ts",
  "server/__tests__/unit/test-impact.test.ts",
  "server/__tests__/unit/dropship-ci-discovery-ratchet.test.ts",
  "server/__tests__/unit/dropship-fulfillment-fences-guard.test.ts",
  "server/__tests__/unit/dropship-sso-and-entitlement-guard.test.ts",
  "server/__tests__/unit/dropship-batch4-isolation-and-ledger-guard.test.ts",
]);
