import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import {
  closeTestDb,
  describeWithDisposableDb,
  getTestDb,
  runMigrations,
} from "../../../../../test/setup-integration";
import {
  refreshShortClaims,
  type FlowReconciliationReservation,
} from "../../application/oms-flow-reconciliation.service";

describeWithDisposableDb("refreshShortClaims candidate selection", () => {
  beforeAll(async () => {
    await runMigrations();
    // Keep the shared warehouse schema (including integer is_active). Add only
    // the order and claim fields missing from the named-schema fixture.
    await getTestDb().execute(sql`
      ALTER TABLE wms.orders
        ADD COLUMN on_hold integer NOT NULL DEFAULT 0,
        ADD COLUMN created_at timestamp NOT NULL DEFAULT now();
      CREATE TABLE inventory.availability_claims (
        id bigint PRIMARY KEY, order_id integer NOT NULL REFERENCES wms.orders,
        status text NOT NULL, plan_status text NOT NULL
      );
      CREATE TABLE inventory.availability_claim_lines (
        claim_id bigint NOT NULL REFERENCES inventory.availability_claims,
        target_variant_id integer NOT NULL REFERENCES catalog.product_variants,
        shortfall_qty bigint NOT NULL
      );
      INSERT INTO warehouse.warehouses (code, name) VALUES ('A', 'Main'), ('B', 'Other');
      INSERT INTO warehouse.warehouse_locations (warehouse_id, code) VALUES (1, 'PICK');
      INSERT INTO catalog.products (name) VALUES ('Packs'), ('Other product');
      INSERT INTO catalog.product_variants (product_id, name)
        VALUES (1, 'Target pack'), (1, 'Source case'), (2, 'Unrelated pack');
      INSERT INTO inventory.inventory_levels (warehouse_location_id, product_variant_id, variant_qty, reserved_qty)
        VALUES (1, 2, 2, 1);
      INSERT INTO wms.orders (warehouse_id, warehouse_status, on_hold, created_at) VALUES
        (1, 'ready', 0, '2026-01-02'), (1, 'in_progress', 0, '2026-01-01'),
        (1, 'ready', 1, '2026-01-01'), (2, 'ready', 0, '2026-01-01'),
        (1, 'shipped', 0, '2026-01-01');
      INSERT INTO inventory.availability_claims
        SELECT id, id, 'active', 'partial' FROM wms.orders;
      INSERT INTO inventory.availability_claim_lines
        SELECT id, 1, 3 FROM inventory.availability_claims;
    `);
  });
  afterAll(closeTestDb);

  it.each([
    ["one free unit of the same product", sql`UPDATE warehouse.warehouse_locations SET is_active = 1`, [2, 1]],
    ["inactive bin", sql`UPDATE warehouse.warehouse_locations SET is_active = 0`, []],
    ["frozen bin", sql`UPDATE warehouse.warehouse_locations SET cycle_count_freeze_id = 7`, []],
    ["quarantined stock", sql`UPDATE warehouse.warehouse_locations SET location_type = 'quarantine'`, []],
    ["fully reserved stock", sql`UPDATE inventory.inventory_levels SET reserved_qty = variant_qty`, []],
    ["unrelated product", sql`UPDATE inventory.inventory_levels SET product_variant_id = 3`, []],
    ["no remaining shortage", sql`UPDATE inventory.availability_claim_lines SET shortfall_qty = 0`, []],
    ["released claim", sql`UPDATE inventory.availability_claims SET status = 'released'`, []],
  ] as const)("selects eligible orders oldest first with %s", async (_, change, expectedIds) => {
    const refresh = vi.fn<NonNullable<FlowReconciliationReservation["refreshShortClaimSupply"]>>()
      .mockResolvedValue({ outcome: "refreshed", claimId: "10", idempotentReplay: false });
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SAVEPOINT stock_case`);
      await tx.execute(change);
      const totals = await refreshShortClaims(tx, {
        reservation: { reserveOrder: vi.fn(), releaseOrderReservation: vi.fn(), refreshShortClaimSupply: refresh },
        fulfillmentAuthority: {
          ensureLegacyShipment: vi.fn(),
          recordPhysicalPackage: vi.fn(),
          materializeAndActivatePackageAllocationCommercialFulfillment: vi.fn(),
          projectPhysicalPackage: vi.fn(),
          runDueBatch: vi.fn(),
        },
      });
      expect(refresh.mock.calls.map(([id]) => id)).toEqual(expectedIds);
      expect(totals).toEqual({ refreshed: expectedIds.length, declined: 0, failed: 0 });
      await tx.execute(sql`ROLLBACK TO SAVEPOINT stock_case`);
    });
  });
});
