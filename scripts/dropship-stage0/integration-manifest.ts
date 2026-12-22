// These suites rely on the isolated rehearsal's database and network guard.
// Keep this list separate from suites also scheduled on the PostgreSQL shards.
export const STAGE0_INTEGRATION_FILES = Object.freeze([
  "server/modules/dropship/__tests__/integration/dropship-direct-subscription.integration.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-ebay-store-destination.integration.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-shopify-test-order.integration.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-store-capacity.integration.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-wallet-deposit.integration.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-wallet-orders.integration.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-withdrawal.integration.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-shopify-selection.integration.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-ebay-withdrawal.integration.test.ts",
  "server/modules/dropship/__tests__/integration/dropship-retired-reset-auth.integration.test.ts",
]);
