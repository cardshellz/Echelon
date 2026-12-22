import { describe, expect, it } from "vitest";
import {
  OrderEditShipmentPlanError,
  planOrderEditShipmentItems,
  type OrderEditShipmentPlanInput,
} from "../../domain/order-edit-shipment-plan";

const orderItem = {
  id: 20, order_id: 10, quantity: 5, sku: "BOX", status: "pending",
  on_hold: false, requires_shipping: 1, picked_quantity: 0, fulfilled_quantity: 0,
};
const shipment = { id: 30, order_id: 10, status: "queued", held: false };
const held = { ...shipment, id: 31, status: "planned", held: true };
const row = {
  id: 40, shipment_id: shipment.id, order_item_id: orderItem.id,
  qty: 5, commercial_requested_qty: null, provider_membership_state: "authoritative",
} as const;
const base = {
  orderItems: [orderItem], shipments: [shipment], shipmentItems: [row],
} satisfies OrderEditShipmentPlanInput;

function expectBlocked(input: unknown, code: OrderEditShipmentPlanError["code"]): void {
  expect(() => planOrderEditShipmentItems(input))
    .toThrowError(expect.objectContaining({ name: "OrderEditShipmentPlanError", code }));
}

describe("planOrderEditShipmentItems", () => {
  it("reconciles the entire edited order on stable item keys, including removal and growth", () => {
    const before = [5, 5, 8, 2, 20, 5];
    const after = [7, 6, 8, 6, 0, 5];
    const input = {
      orderItems: after.map((quantity, i) => ({
        ...orderItem, id: orderItem.id + i, quantity,
        status: quantity ? "pending" : "cancelled", sku: `SKU-${i}`,
      })),
      shipments: [shipment],
      shipmentItems: before.map((qty, i) => ({
        ...row, id: row.id + i, order_item_id: orderItem.id + i, qty,
      })).reverse(),
    };
    const original = structuredClone(input);
    const plan = planOrderEditShipmentItems(input);
    expect(plan.map(item => item.quantity)).toEqual(after);
    expect(plan.map(item => item.currentQuantity)).toEqual(before);
    expect(plan.filter(item => item.requiresUpdate).map(item => item.shipmentItemId)).toEqual([40, 41, 43, 44]);
    expect(plan.filter(item => item.quantity).map(item => [item.lineItemKey, item.sku])).toEqual([
      ["wms-item-40", "SKU-0"], ["wms-item-41", "SKU-1"], ["wms-item-42", "SKU-2"],
      ["wms-item-43", "SKU-3"], ["wms-item-45", "SKU-5"],
    ]);
    expect(planOrderEditShipmentItems(input)).toEqual(plan);
    expect(input).toEqual(original);
  });

  it.each([
    { cap: null, demand: 3, current: 5, requiresUpdate: true },
    { cap: 3, demand: 3, current: 3, requiresUpdate: true },
    { cap: 3, demand: 5, current: 3, requiresUpdate: true },
    { cap: 0, demand: 6, current: 0, requiresUpdate: true },
    { cap: 0, demand: 0, current: 0, requiresUpdate: true },
    { cap: 5, demand: 5, current: 5, requiresUpdate: false },
    { cap: null, demand: 2_147_483_647, current: 5, requiresUpdate: true },
  ])("compares paid demand $demand with physical quantity 5 and commercial cap $cap", ({
    demand, cap, current, requiresUpdate,
  }) => {
    const orderItems = [{ ...orderItem, quantity: demand }];
    const [target] = planOrderEditShipmentItems({
      ...base, orderItems, shipmentItems: [{ ...row, commercial_requested_qty: cap }],
    });
    expect(target).toMatchObject({
      physicalQuantity: 5, currentQuantity: current, commercialRequestedQuantity: cap,
      quantity: demand, requiresUpdate,
    });
    const replay = planOrderEditShipmentItems({
      ...base, orderItems,
      shipmentItems: demand > 0 ? [{ ...row, qty: demand }] : [],
    });
    expect(replay.map(item => item.requiresUpdate)).toEqual(demand > 0 ? [false] : []);
  });

  it("requires verified provider membership for a positive pending append, including an unchanged quantity", () => {
    const shipmentItems = [{ ...row, provider_membership_state: "pending_append" as const }];
    expect(planOrderEditShipmentItems({ ...base, shipmentItems })).toMatchObject([
      { quantity: 5, providerMembershipState: "pending_append", requiresUpdate: true },
    ]);
    expect(planOrderEditShipmentItems(base)).toMatchObject([
      { quantity: 5, providerMembershipState: "authoritative", requiresUpdate: false },
    ]);
  });

  it("keeps identical SKUs on their separate held and released order items", () => {
    const input = {
      shipments: [held, shipment],
      orderItems: [{ ...orderItem, on_hold: true, quantity: 7 }, { ...orderItem, id: 21, quantity: 1 }],
      shipmentItems: [
        { ...row, shipment_id: held.id },
        { ...row, id: 41, order_item_id: 21 },
      ],
    };
    expect(planOrderEditShipmentItems(input)).toMatchObject([
      { shipmentId: 30, orderItemId: 21, lineItemKey: "wms-item-41", quantity: 1 },
      { shipmentId: 31, orderItemId: 20, lineItemKey: "wms-item-40", quantity: 7 },
    ]);
    expectBlocked({ ...input, shipments: [shipment, { ...held, held: false }] }, "ORDER_EDIT_HELD_PARTITION_UNVERIFIED");
  });

  it("permits newly added demand in an intentionally held whole shipment", () => {
    expect(planOrderEditShipmentItems({ ...base, shipments: [{ ...shipment, held: true }] }))
      .toMatchObject([{ shipmentId: 30, quantity: 5 }]);
  });

  const split = {
    ...base,
    shipments: [shipment, held],
    shipmentItems: [
      { ...row, commercial_requested_qty: 2 },
      { ...row, id: 41, shipment_id: held.id, qty: 3 },
    ],
  };
  it("uses each split's existing commercial allocation exactly once", () => {
    expect(planOrderEditShipmentItems(split)).toMatchObject([
      { shipmentId: 30, quantity: 2, requiresUpdate: true },
      { shipmentId: 31, quantity: 3, requiresUpdate: false },
    ]);
    const input = {
      ...split, orderItems: [{ ...orderItem, on_hold: true, quantity: 3 }],
      shipmentItems: [{ ...row, commercial_requested_qty: 0 }, split.shipmentItems[1]],
    };
    expect(planOrderEditShipmentItems(input)).toMatchObject([
      { shipmentId: 30, quantity: 0, requiresUpdate: true },
      { shipmentId: 31, quantity: 3, requiresUpdate: false },
    ]);
  });

  it.each([1, 6])("rejects split changes to %i units without explicit allocation", quantity => {
    expectBlocked({ ...split, orderItems: [{ ...orderItem, quantity }] }, "ORDER_EDIT_SHIPMENT_SPLIT_AMBIGUOUS");
  });

  it("retires every cancelled placement even if historical order quantity is positive", () => {
    const orderItems = [{ ...orderItem, status: "cancelled", sku: null }];
    expect(planOrderEditShipmentItems({ ...split, orderItems })).toMatchObject([
      { shipmentItemId: 40, quantity: 0, physicalQuantity: 5, requiresUpdate: true },
      { shipmentItemId: 41, quantity: 0, physicalQuantity: 3, requiresUpdate: true },
    ]);
    expect(planOrderEditShipmentItems({ ...base, orderItems, shipmentItems: [] })).toEqual([]);
  });

  it("skips non-shipping items whether or not they have shipment rows", () => {
    const orderItems = [{ ...orderItem, status: "completed", requires_shipping: 0 }];
    expect(planOrderEditShipmentItems({ ...base, orderItems })).toEqual([]);
    expect(planOrderEditShipmentItems({ ...base, orderItems, shipmentItems: [] })).toEqual([]);
  });

  it("requires a placement per shippable WMS item even if a sibling has the same SKU", () => {
    expectBlocked({ ...base, orderItems: [orderItem, { ...orderItem, id: 21 }] }, "ORDER_EDIT_SHIPMENT_COVERAGE_MISSING");
    expectBlocked({ ...base, shipments: [], shipmentItems: [] }, "ORDER_EDIT_SHIPMENT_COVERAGE_MISSING");
  });

  it.each([
    { orderItems: [orderItem, orderItem] },
    { shipments: [shipment, shipment] },
    { shipmentItems: [row, { ...row, id: 41 }] },
    { shipments: [shipment, held], shipmentItems: [row, { ...row, shipment_id: held.id }] },
  ])("rejects duplicate identities or placements %#", change => {
    expectBlocked({ ...base, ...change }, "ORDER_EDIT_SHIPMENT_DUPLICATE");
  });

  it.each([{ shipment_id: 999 }, { order_item_id: 999 }])("rejects orphan references %#", change => {
    expectBlocked({ ...base, shipmentItems: [{ ...row, ...change }] }, "ORDER_EDIT_SHIPMENT_MEMBERSHIP_UNVERIFIED");
  });

  it("rejects rows owned by a different WMS partition", () => {
    expectBlocked({ ...base, shipments: [{ ...shipment, order_id: 11 }] }, "ORDER_EDIT_SHIPMENT_MEMBERSHIP_UNVERIFIED");
  });

  it.each([{ status: "completed" }, { picked_quantity: 1 }, { fulfilled_quantity: 1 }])(
    "rejects evidence of work after the edit cutoff %#", change => {
      expectBlocked({ ...base, orderItems: [{ ...orderItem, ...change }] }, "ORDER_EDIT_PICKING_CUTOFF");
    },
  );

  it.each([
    { id: 0 }, { qty: 0 }, { qty: -1 }, { qty: 3.5 }, { qty: 2_147_483_648 },
    { commercial_requested_qty: -1 }, { commercial_requested_qty: 6 }, { commercial_requested_qty: undefined },
    { order_item_id: null }, { provider_membership_state: "unverified" },
    { split_root_shipment_item_id: 17 }, { shipment_item_purpose: "replacement" },
    { replacement_for_order_item_id: 2 }, { correction_for_shipment_item_id: 7 },
  ])("rejects invalid or non-customer shipment evidence %#", change => {
    expectBlocked({ ...base, shipmentItems: [{ ...row, ...change }] }, "ORDER_EDIT_SHIPMENT_EVIDENCE_INVALID");
  });

  it.each([
    { sku: null }, { sku: " " }, { quantity: -1 }, { quantity: "5" }, { quantity: 2_147_483_648 },
    { quantity: NaN }, { requires_shipping: 2 }, { on_hold: null },
  ])("rejects invalid WMS demand evidence %#", change => {
    expectBlocked({ ...base, orderItems: [{ ...orderItem, ...change }] }, "ORDER_EDIT_SHIPMENT_EVIDENCE_INVALID");
  });

  it.each([
    { status: "labeled" }, { status: "cancelled" }, { status: "shipped" }, { status: "voided" },
    { shipment_purpose: "replacement" }, { replaces_shipment_id: 2 }, { tracking_number: "TRACK" },
    { shipped_at: new Date("2026-01-10T00:00:00Z") },
  ])("rejects ineligible shipments %#", change => {
    expectBlocked({ ...base, shipments: [{ ...shipment, ...change }] }, "ORDER_EDIT_SHIPMENT_EVIDENCE_INVALID");
  });
});
