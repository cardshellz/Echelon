import { describe, expect, it } from "vitest";
import { createPickScanQueue, DOUBLE_READ_WINDOW_MS } from "../pick-scan-queue";

// Regression (2026-11-29): on the gun's list view, a repeat scan of a line
// while its previous save was in flight was rejected with
// "GLOBAL DUPLICATE IGNORED: <sku> is already updating". With saves taking
// 0.4-2.9s, pickers on multi-unit lines could only scan as fast as the server
// answered. Repeat scans are now counted and saved in one follow-up request.

const line = (picked: number, qty: number, id = 7) => ({ id, picked, qty });
const GAP = DOUBLE_READ_WINDOW_MS + 1;

describe("pick scan queue", () => {
  it("counts repeat scans while a save is in flight and sends one follow-up with the total", () => {
    const inFlight = new Set<number>();
    const queue = createPickScanQueue(inFlight);

    expect(queue.scan(line(0, 5), 0)).toEqual({ kind: "save", save: { pickedQuantity: 1, complete: false } });
    // Screen state may still say 0 picked; the queue keeps the real count.
    expect(queue.scan(line(0, 5), GAP)).toEqual({ kind: "queued", save: { pickedQuantity: 2, complete: false } });
    expect(queue.scan(line(1, 5), 2 * GAP)).toEqual({ kind: "queued", save: { pickedQuantity: 3, complete: false } });
    expect(inFlight.has(7)).toBe(true);

    // First save returns: one follow-up carries the latest total, and the lock stays held for it.
    expect(queue.saved(7)).toEqual({ pickedQuantity: 3, complete: false });
    expect(inFlight.has(7)).toBe(true);
    // Follow-up returns with nothing new: the lock is released.
    expect(queue.saved(7)).toBeNull();
    expect(inFlight.has(7)).toBe(false);
  });

  it("coalesces the same designated source and refuses a changed source without increasing the count", () => {
    const queue=createPickScanQueue(new Set());
    expect(queue.scan(line(0,5),0,300)).toMatchObject({kind:"save",save:{pickedQuantity:1,replenSourceLocationId:300}});
    expect(queue.scan(line(1,5),GAP,300)).toMatchObject({kind:"queued",save:{pickedQuantity:2,replenSourceLocationId:300}});
    expect(queue.scan(line(2,5),2*GAP,400)).toEqual({kind:"rejected",reason:"replen_source_changed"});
    expect(queue.saved(7)).toEqual({pickedQuantity:2,complete:false,replenSourceLocationId:300});
    expect(queue.scan(line(2,5),3*GAP,undefined)).toEqual({kind:"rejected",reason:"replen_source_changed"});
    expect(queue.saved(7)).toBeNull();
    expect(queue.scan(line(2,5),4*GAP,400)).toMatchObject({kind:"save",save:{pickedQuantity:3,replenSourceLocationId:400}});
  });
  it("refuses absent-to-present source changes and keeps the original count/replay identity", () => {
    const queue=createPickScanQueue(new Set());
    queue.scan(line(0,4),0);
    expect(queue.scan(line(1,4),GAP,300)).toEqual({kind:"rejected",reason:"replen_source_changed"});
    expect(queue.saved(7)).toBeNull();
    expect(queue.scan(line(1,4),2*GAP,300)).toMatchObject({kind:"save",save:{pickedQuantity:2,replenSourceLocationId:300}});
  });
  it("never sends a second save for a line while one is in flight", () => {
    const inFlight = new Set<number>();
    const queue = createPickScanQueue(inFlight);
    const kinds = [0, 1, 2, 3].map((i) => queue.scan(line(0, 10), i * GAP).kind);
    expect(kinds).toEqual(["save", "queued", "queued", "queued"]);
  });

  it("does not count the scanner reading the same barcode twice", () => {
    const queue = createPickScanQueue(new Set());
    expect(queue.scan(line(0, 5), 1000).kind).toBe("save");
    expect(queue.scan(line(0, 5), 1000 + DOUBLE_READ_WINDOW_MS - 1)).toEqual({ kind: "rejected", reason: "double_read" });
    expect(queue.scan(line(0, 5), 1000 + GAP)).toMatchObject({ kind: "queued", save: { pickedQuantity: 2 } });
  });

  it("refuses scans past the line quantity even when screen state lags", () => {
    const queue = createPickScanQueue(new Set());
    expect(queue.scan(line(0, 2), 0)).toMatchObject({ save: { pickedQuantity: 1, complete: false } });
    expect(queue.scan(line(0, 2), GAP)).toMatchObject({ kind: "queued", save: { pickedQuantity: 2, complete: true } });
    expect(queue.scan(line(0, 2), 2 * GAP)).toEqual({ kind: "rejected", reason: "line_complete" });
    expect(queue.scan(line(2, 2), 3 * GAP)).toEqual({ kind: "rejected", reason: "line_complete" });
  });

  it("drops queued units and releases the lock when a save fails, then restarts from the server count", () => {
    const inFlight = new Set<number>();
    const queue = createPickScanQueue(inFlight);
    queue.scan(line(0, 5), 0);
    queue.scan(line(0, 5), GAP);

    queue.failed(7);

    expect(inFlight.has(7)).toBe(false);
    expect(queue.hasQueued(7)).toBe(false);
    // Screen rolled back to the server's count (0): the next scan saves 1, not 3.
    expect(queue.scan(line(0, 5), 2 * GAP)).toEqual({ kind: "save", save: { pickedQuantity: 1, complete: false } });
  });

  it("shares the page's pick lock with paths that do not use the queue", () => {
    const inFlight = new Set<number>([7]); // e.g. a focus-mode pick of this line is saving
    const queue = createPickScanQueue(inFlight);

    expect(queue.scan(line(0, 5), 0).kind).toBe("queued");
    expect(queue.saved(7)).toEqual({ pickedQuantity: 1, complete: false });

    // A save with nothing queued releases the lock exactly as before.
    const other = new Set<number>([9]);
    expect(createPickScanQueue(other).saved(9)).toBeNull();
    expect(other.has(9)).toBe(false);
  });

  it("keeps lines independent and reports whether anything is still waiting", () => {
    const queue = createPickScanQueue(new Set());
    expect(queue.scan(line(0, 5, 1), 0).kind).toBe("save");
    expect(queue.scan(line(0, 5, 2), 0).kind).toBe("save");
    expect(queue.hasAnyQueued()).toBe(false);
    queue.scan(line(0, 5, 1), GAP);
    expect(queue.hasQueued(1)).toBe(true);
    expect(queue.hasQueued(2)).toBe(false);
    expect(queue.hasAnyQueued()).toBe(true);
    queue.saved(1);
    expect(queue.hasAnyQueued()).toBe(false);
  });
});
