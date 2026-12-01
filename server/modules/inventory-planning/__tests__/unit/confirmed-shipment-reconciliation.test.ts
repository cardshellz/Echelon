import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const pickReconciliationSource = readFileSync(
  resolve(
    process.cwd(),
    "server/modules/inventory-planning/infrastructure/claim-repository/claim-pick-reconciliation.ts",
  ),
  "utf8",
);
const canonicalInventoryRepoSource = readFileSync(
  resolve(
    process.cwd(),
    "server/modules/inventory/infrastructure/canonical-claim-inventory.repository.ts",
  ),
  "utf8",
);
const displacementSource = readFileSync(
  resolve(
    process.cwd(),
    "server/modules/inventory-planning/infrastructure/claim-repository/claim-displacement-operations.ts",
  ),
  "utf8",
);
const operationCommandsSource = readFileSync(
  resolve(
    process.cwd(),
    "server/modules/inventory-planning/infrastructure/claim-repository/claim-operation-commands.ts",
  ),
  "utf8",
);
const pickingUseCasesSource = readFileSync(
  resolve(process.cwd(), "server/modules/orders/application/picking.use-cases.ts"),
  "utf8",
);
const replenishmentUseCasesSource = readFileSync(
  resolve(process.cwd(), "server/modules/inventory/application/replenishment.use-cases.ts"),
  "utf8",
);

describe("confirmed-shipment zombie claim reconciliation safeguards", () => {
  it("allows picker-observation reconciliation (#65347) to relocate claim-owned stock from an active satellite promise warehouse, preferring local stock first", () => {
    expect(pickReconciliationSource).toContain("to_jsonb(warehouses)->>'hub_warehouse_id' = $1::text");
    expect(pickReconciliationSource).toContain("{ primaryWarehouseId: targetWarehouseId, allowedWarehouseIds }");

    expect(canonicalInventoryRepoSource).toContain("level?.hub_warehouse_id != null ? Number(level.hub_warehouse_id) : null");
    expect(canonicalInventoryRepoSource).toContain("sourceHubWarehouseId !== targetWarehouseId");
  });

  it("allows confirmed shipments (13-15489-64408) with untouched remote conversions to displace unstarted local pick-face claims on target stock shortfall", () => {
    expect(displacementSource).toContain("replacesRemoteConversion: true");
    expect(displacementSource).toContain('beforeRejection.code === "CLAIM_SUPPLY_REFRESH_NOT_SHORT"');
    expect(displacementSource).toContain('planRejection.code === "CLAIM_SUPPLY_REFRESH_NO_IMPROVEMENT"');
    expect(displacementSource).toContain("directLocalPlanned < quantity");

    expect(pickingUseCasesSource).toContain('structuredErrorCode(recordedError) === "CLAIM_PICK_TARGET_STOCK_SHORTFALL" && recordsConfirmedShipment(input)');
  });

  it("permits queued package-conversion execution for shipped orders only while an unresolved wms.pick_corrections row is open", () => {
    expect(operationCommandsSource).toContain('order.warehouseStatus === "shipped"');
    expect(operationCommandsSource).toContain("FROM wms.pick_corrections");
    expect(operationCommandsSource).toContain("state <> 'resolved'");

    expect(replenishmentUseCasesSource).toContain("FROM wms.pick_corrections pc");
    expect(replenishmentUseCasesSource).toContain("pc.state <> 'resolved'");
  });
});
