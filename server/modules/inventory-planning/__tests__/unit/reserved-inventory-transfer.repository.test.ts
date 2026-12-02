import { describe, expect, it, vi } from "vitest";

import { createReservedInventoryTransferOwner } from "../../infrastructure/reserved-inventory-transfer.repository";

function makeResourceRow(overrides: Record<string, unknown> = {}) {
  return {
    resource_id: "501",
    claim_id: "101",
    claim_line_id: "201",
    order_id: 65001,
    order_item_id: 30001,
    inventory_level_id: 9001,
    warehouse_id: 2,
    order_warehouse_id: 1,
    open_qty: "1",
    picked_qty: "0",
    line_picked: "0",
    line_consumed: "0",
    item_picked: 0,
    item_status: "pending",
    order_status: "ready",
    edit_operation: null,
    consumer_operation_key: null,
    producer_operation_key: null,
    operation_type: null,
    operation_status: null,
    operation_executed: null,
    operation_released: null,
    has_build_handoff: false,
    target_variant_id: 174,
    ...overrides,
  };
}

function makeAllocationRow(overrides: Record<string, unknown> = {}) {
  return {
    allocation_id: "701",
    resource_id: "501",
    inventory_lot_id: 801,
    open_qty: "1",
    unit_cost_mills: "50000",
    po_unit_cost_mills: "50000",
    packaging_unit_cost_mills: "0",
    landed_unit_cost_mills: "0",
    ...overrides,
  };
}

describe("createReservedInventoryTransferOwner", () => {
  it("allows satellite-to-hub transfers for both direct reservations and untouched break_pack inputs while only repointing direct pick lines", async () => {
    const owner = createReservedInventoryTransferOwner();
    const query = vi.fn()
      // Target warehouse 1 (LEON, hub_warehouse_id = null)
      .mockResolvedValueOnce({ rows: [{ id: 1, hub_warehouse_id: null }] })
      // Two resources in RTE-19 (warehouse 2) for orders routed to LEON (order_warehouse_id = 1):
      // 1) Direct C2000 reservation (order_item_id 30001, target_variant_id 174)
      // 2) Untouched break_pack C2000 -> B200 input reservation (order_item_id 30002, target_variant_id 173)
      .mockResolvedValueOnce({
        rows: [
          makeResourceRow({
            resource_id: "501",
            claim_id: "101",
            claim_line_id: "201",
            order_id: 65001,
            order_item_id: 30001,
            open_qty: "2",
            target_variant_id: 174,
          }),
          makeResourceRow({
            resource_id: "502",
            claim_id: "102",
            claim_line_id: "202",
            order_id: 65002,
            order_item_id: 30002,
            open_qty: "1",
            target_variant_id: 173,
            consumer_operation_key: "order-item:30002:warehouse:2:path:418:operation:1",
            operation_type: "break_pack",
            operation_status: "pending",
            operation_executed: "0",
            operation_released: "0",
            has_build_handoff: false,
          }),
        ],
      })
      // No spanning resources elsewhere
      .mockResolvedValueOnce({ rows: [] })
      // Lot allocations
      .mockResolvedValueOnce({
        rows: [
          makeAllocationRow({ allocation_id: "701", resource_id: "501", inventory_lot_id: 801, open_qty: "2" }),
          makeAllocationRow({ allocation_id: "702", resource_id: "502", inventory_lot_id: 801, open_qty: "1" }),
        ],
      });

    const plan = await owner.plan({ query } as never, {
      productVariantId: 174,
      fromLocationId: 201,
      toLocationId: 900,
      sourceLevelId: 9001,
      warehouseId: 2,
      targetWarehouseId: 1,
      quantity: 3,
      onHand: 3,
      reserved: 3,
    });

    expect(plan.reservedQuantity).toBe(3);
    // Only the direct C2000 order line (30001) should be repointed in wms.order_items;
    // the B200 order line (30002) keeps its B200 pick bin and executes its conversion from the relocated C2000 resource!
    expect(plan.orderItemIds).toEqual([30001]);
    expect(plan.allocations).toEqual([
      expect.objectContaining({ resourceId: "501", consumerOperationKey: null, quantity: 2 }),
      expect.objectContaining({
        resourceId: "502",
        consumerOperationKey: "order-item:30002:warehouse:2:path:418:operation:1",
        quantity: 1,
      }),
    ]);
  });

  it("allows returning reserved stock from transit back to an active satellite promise warehouse (hub_warehouse_id = order_warehouse_id)", async () => {
    const owner = createReservedInventoryTransferOwner();
    const query = vi.fn()
      // Target warehouse 2 (RTE-19, hub_warehouse_id = 1)
      .mockResolvedValueOnce({ rows: [{ id: 2, hub_warehouse_id: "1" }] })
      .mockResolvedValueOnce({
        rows: [
          makeResourceRow({
            warehouse_id: 99,
            order_warehouse_id: 1,
            inventory_level_id: 9999,
            open_qty: "1",
          }),
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [makeAllocationRow({ open_qty: "1" })] });

    const plan = await owner.plan({ query } as never, {
      productVariantId: 174,
      fromLocationId: 900,
      toLocationId: 201,
      sourceLevelId: 9999,
      warehouseId: 99,
      targetWarehouseId: 2,
      allowTransitCustody: true,
      quantity: 1,
      onHand: 1,
      reserved: 1,
    });

    expect(plan.reservedQuantity).toBe(1);
  });

  it("rejects moving reserved stock to an unrelated warehouse that is neither the order warehouse nor its satellite", async () => {
    const owner = createReservedInventoryTransferOwner();
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: 3, hub_warehouse_id: null }] })
      .mockResolvedValueOnce({
        rows: [makeResourceRow({ order_warehouse_id: 1, open_qty: "1" })],
      });

    await expect(
      owner.plan({ query } as never, {
        productVariantId: 174,
        fromLocationId: 201,
        toLocationId: 301,
        sourceLevelId: 9001,
        warehouseId: 2,
        targetWarehouseId: 3,
        quantity: 1,
        onHand: 1,
        reserved: 1,
      }),
    ).rejects.toMatchObject({ code: "TRANSFER_RESERVED_WAREHOUSE_MISMATCH" });
  });

  it("preserves consumer_operation_key when relocating untouched package-conversion input resources", async () => {
    const owner = createReservedInventoryTransferOwner();
    const query = vi.fn()
      // release source resource
      .mockResolvedValueOnce({ rows: [{ id: "502" }] })
      // check existing destination resource
      .mockResolvedValueOnce({ rows: [] })
      // insert destination resource
      .mockResolvedValueOnce({ rows: [{ id: "602" }] })
      // release source lot allocation
      .mockResolvedValueOnce({ rows: [{ id: "702" }] })
      // insert destination lot allocation
      .mockResolvedValueOnce({ rows: [{ id: "752" }] })
      // insert event
      .mockResolvedValueOnce({ rows: [] });

    await owner.relocate({ query } as never, {
      plan: {
        productVariantId: 174,
        fromLocationId: 201,
        toLocationId: 103,
        reservedQuantity: 1,
        orderItemIds: [],
        allocations: [
          {
            allocationId: "702",
            resourceId: "502",
            claimId: "102",
            claimLineId: "202",
            consumerOperationKey: "order-item:30002:warehouse:2:path:418:operation:1",
            orderId: 65002,
            orderItemId: 30002,
            sourceLotId: 801,
            quantity: 1,
            unitCostMills: "50000",
            poUnitCostMills: "50000",
            packagingUnitCostMills: "0",
            landedUnitCostMills: "0",
          },
        ],
      },
      lots: [{ sourceLotId: 801, destinationLotId: 802, quantity: 1, reservedQuantity: 1 }],
      destinationLevelId: 9103,
      warehouseId: 1,
      commandKey: "cmd:relocate:502",
      actor: "operator",
      occurredAt: new Date("2026-12-01T15:00:00.000Z"),
    });

    const insertCall = query.mock.calls.find(([sql]) =>
      String(sql).includes("INSERT INTO inventory.availability_claim_resources"),
    );
    expect(insertCall).toBeDefined();
    expect(insertCall![1]).toEqual([
      "102",
      "202",
      "order-item:30002:warehouse:2:path:418:operation:1",
      1,
      103,
      9103,
      174,
      1,
      new Date("2026-12-01T15:00:00.000Z"),
    ]);
  });

  it("allows moving unpicked stock from a non-pickable reserve bin even when a shipped order awaits pick_correction or spans another bin", async () => {
    const owner = createReservedInventoryTransferOwner();
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: 1, hub_warehouse_id: null }] })
      .mockResolvedValueOnce({
        rows: [
          // #65347 shape: shipped order awaiting pick_correction with 0 picked at FLOOR-01 reserve
          makeResourceRow({
            resource_id: "28145",
            claim_id: "1870",
            claim_line_id: "4693",
            order_id: 210889,
            order_item_id: 327166,
            order_status: "shipped",
            open_qty: "1",
            picked_qty: "0",
            target_variant_id: 174,
          }),
          // Normal ready order at FLOOR-01 reserve
          makeResourceRow({
            resource_id: "34563",
            claim_id: "2750",
            claim_line_id: "7175",
            order_id: 211823,
            order_item_id: 329741,
            order_status: "ready",
            open_qty: "2",
            picked_qty: "0",
            target_variant_id: 174,
          }),
        ],
      })
      // Note: sourceIsPickable: false skips the spanning-line elsewhere query!
      .mockResolvedValueOnce({
        rows: [
          makeAllocationRow({ allocation_id: "901", resource_id: "28145", inventory_lot_id: 801, open_qty: "1" }),
          makeAllocationRow({ allocation_id: "902", resource_id: "34563", inventory_lot_id: 801, open_qty: "2" }),
        ],
      });

    const plan = await owner.plan({ query } as never, {
      productVariantId: 174,
      fromLocationId: 1423,
      toLocationId: 900,
      sourceLevelId: 9001,
      warehouseId: 2,
      targetWarehouseId: 1,
      sourceIsPickable: false,
      quantity: 3,
      onHand: 3,
      reserved: 3,
    });

    expect(plan.reservedQuantity).toBe(3);
    // Only the ready order item is repointed; the shipped order item keeps its existing pick bin
    expect(plan.orderItemIds).toEqual([329741]);
  });
});
