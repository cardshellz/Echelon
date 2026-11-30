import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function readSource(relativePath: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativePath, import.meta.url)),
    "utf8",
  );
}

function sourceBlock(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  expect(start, `missing source marker: ${startMarker}`).toBeGreaterThanOrEqual(0);

  const end = source.indexOf(endMarker, start + startMarker.length);
  expect(end, `missing source marker: ${endMarker}`).toBeGreaterThan(start);

  return source.slice(start, end);
}

const ACCEPTANCE_REPOSITORY_SRC = readSource(
  "../../infrastructure/dropship-order-acceptance.repository.ts",
);
const OMS_DROPSHIP_ORDER_COMMAND_SRC = readSource(
  "../../../oms/application/dropship-order-command.ts",
);

describe("PgDropshipOrderAcceptanceRepository", () => {
  it("delegates OMS order, line, event, and stage-promotion writes to the OMS dropship-order-authority API (COM-01 / OR-F01)", () => {
    expect(ACCEPTANCE_REPOSITORY_SRC).toContain("../../oms/dropship-order-authority.api");
    expect(ACCEPTANCE_REPOSITORY_SRC).toContain("createDropshipOrderInTransaction");
    expect(ACCEPTANCE_REPOSITORY_SRC).toContain("confirmStagedDropshipOrderPaidInTransaction");
    expect(ACCEPTANCE_REPOSITORY_SRC).not.toContain("INSERT INTO oms.oms_orders");
    expect(ACCEPTANCE_REPOSITORY_SRC).not.toContain("INSERT INTO oms.oms_order_lines");
    expect(ACCEPTANCE_REPOSITORY_SRC).not.toContain("INSERT INTO oms.oms_order_events");
    expect(ACCEPTANCE_REPOSITORY_SRC).not.toContain("UPDATE oms.oms_orders");

    const insertBlock = sourceBlock(
      OMS_DROPSHIP_ORDER_COMMAND_SRC,
      "INSERT INTO oms.oms_order_lines",
      "RETURNING id, product_variant_id, quantity",
    );

    expect(insertBlock).toContain("fulfillment_provider");
    expect(insertBlock).toContain("'dropship', 'unfulfilled'");
  });

  it("accepts only what the dropship catalog lets vendors list, with no separate dropship switch", () => {
    const candidateQuery = sourceBlock(
      ACCEPTANCE_REPOSITORY_SRC,
      "async function resolveAcceptanceLinesWithClient",
      "function mapListingCandidateRow",
    );
    const candidateValidation = sourceBlock(
      ACCEPTANCE_REPOSITORY_SRC,
      "function assertListingCandidateCanAccept",
      "function buildWalletLedgerIdempotencyKey",
    );

    expect(candidateQuery).toContain("pv.sales_eligibility");
    expect(candidateQuery).toContain("listActiveDropshipCatalogRules(client)");
    expect(candidateQuery).not.toContain("dropship_eligible");
    expect(candidateValidation).toContain("decideDropshipCatalogOrderAvailability");
    expect(candidateValidation).toContain("customerSellable: candidate.customerSellable");
    expect(candidateValidation).toContain("DROPSHIP_ORDER_CATALOG_VARIANT_NOT_ELIGIBLE");
    expect(ACCEPTANCE_REPOSITORY_SRC).not.toContain("dropship_eligible");
    expect(ACCEPTANCE_REPOSITORY_SRC).not.toContain("inventory.inventory_levels");
  });
});
