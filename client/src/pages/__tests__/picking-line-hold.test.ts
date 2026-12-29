import { findMatchingScannableItemIndex } from "@/lib/picking-scan";
import { describe, it, expect } from "vitest";
import {
  findNextPendingItemIndex,
  groupMappedPickerOrders,
  mapPickerOrder,
  mergePickerSingleQueue,
  type OrderWithItems,
  hasHeldLine,
  isPickerOrderBlocked,
  type PickItem,
  type SingleOrder,
} from "../picking/picking-types-and-helpers";

const line: PickItem = {
  id: 4,
  sku: "SKU",
  name: "Boxes",
  location: "A",
  qty: 2,
  picked: 0,
  status: "pending",
  orderId: "#DISPLAY",
  wmsOrderId: 22,
  onHold: true,
  image: "",
};
const order: SingleOrder = {
  id: "22",
  orderNumber: "#DISPLAY",
  customer: "Test",
  items: [line],
  priority: 10,
  age: "1m",
  status: "ready",
  assignee: null,
  combinedGroupId: 1,
  combinedRole: "parent",
};

describe("pick-floor holds", () => {
  it("leaves unrelated work pickable and keeps a partially held order visible for review", () => {
    const available = { ...line, id: 5, onHold: false };
    const mixed = { items: [line, available] };
    expect(hasHeldLine(mixed)).toBe(true);
    expect(findMatchingScannableItemIndex(mixed.items, "SKU")).toBe(1);
    expect(findMatchingScannableItemIndex([line], "SKU")).toBe(-1);
    expect(findNextPendingItemIndex(mixed.items, 1)).toBe(-1);
    expect(isPickerOrderBlocked(mixed)).toBe(false);
    expect(isPickerOrderBlocked({ ...mixed, orderEditLocked: true })).toBe(true);
    expect(isPickerOrderBlocked({ ...mixed, onHold: true })).toBe(true);
    expect(isPickerOrderBlocked({ items: [line] })).toBe(true);
    expect(isPickerOrderBlocked({ items: [line, { ...available, picked: 2 }] })).toBe(true);
    expect(isPickerOrderBlocked({ items: [line, { ...available, status: "short" }] })).toBe(true);
  });
  it("returns a released line to the queue when the other lines were already picked", () => {
    const raw = {
      id: 22,
      orderNumber: "#DISPLAY",
      warehouseStatus: "ready_to_ship",
      items: [
        {
          id: 4,
          sku: "SKU",
          location: "A",
          quantity: 2,
          pickedQuantity: 0,
          fulfilledQuantity: 0,
          status: "pending",
          onHold: false,
        },
      ],
    } as OrderWithItems;
    const released = mapPickerOrder(raw);
    expect(released.status).toBe("ready");
    expect(mergePickerSingleQueue("single", [released], [{ ...order, status: "completed" }])[0]).toEqual(released);
    expect(mapPickerOrder({ ...raw, warehouseStatus: "shipped" }).status).toBe("completed");
  });
  it("respects a child order's hold and retains the numeric owner of each line in a combined pick", () => {
    const child = {
      ...order,
      id: "23",
      orderNumber: "#OTHER",
      combinedRole: "child",
      onHold: true,
      items: [{ ...line, id: 6, wmsOrderId: 23, orderId: "#OTHER", onHold: false }],
    };
    const grouped = groupMappedPickerOrders([order, child]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0].items.map((i) => i.wmsOrderId).sort()).toEqual([22, 23]);
    expect(isPickerOrderBlocked(grouped[0])).toBe(true);
    expect(isPickerOrderBlocked(groupMappedPickerOrders([order, { ...child, onHold: false }])[0])).toBe(false);
  });
});
