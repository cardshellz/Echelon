import { describe, expect, it } from "vitest";
import { answerToSave, createPickScanQueue, DOUBLE_READ_WINDOW_MS } from "../pick-scan-queue";

// Regression (2026-12-01): when a save came back with "Did you break a case?"
// (or "Found it on the shelf?"), the gun treated the question as a failed
// pick: it dropped the units scanned while that save was in flight, rolled the
// screen back to the server's count, and the answer saved only the first
// save's quantity. The picker's scanned units vanished.

const GAP = DOUBLE_READ_WINDOW_MS + 1;
const line = (picked: number, qty: number) => ({ id: 7, picked, qty });

describe("a question keeps what was scanned", () => {
  it("hands the answer the line's full scanned count, including scans made while saving", () => {
    const inFlight = new Set<number>();
    const queue = createPickScanQueue(inFlight);
    queue.scan(line(0, 5), 0); // save of 1 in flight
    queue.scan(line(0, 5), GAP); // 2, queued
    queue.scan(line(0, 5), 2 * GAP); // 3, queued

    // The save of 1 comes back asking "Did you break a case?"
    expect(queue.awaitingAnswer(7, 1)).toBe(3);
    // No save is in flight while the question is open, and nothing is left queued
    // (the answer carries the total).
    expect(inFlight.has(7)).toBe(false);
    expect(queue.hasQueued(7)).toBe(false);
  });

  it("keeps counting from the scanned total after the answer", () => {
    const queue = createPickScanQueue(new Set());
    queue.scan(line(0, 5), 0);
    queue.scan(line(0, 5), GAP);
    queue.awaitingAnswer(7, 1);
    // Screen state may still lag at 1; the next scan is unit 3, not unit 2.
    expect(queue.scan(line(1, 5), 2 * GAP)).toEqual({ kind: "save", save: { pickedQuantity: 3, complete: false } });
  });

  it("uses the saved quantity when nothing else was scanned", () => {
    const queue = createPickScanQueue(new Set());
    queue.scan(line(0, 5), 0);
    expect(queue.awaitingAnswer(7, 1)).toBe(1);
  });
});

describe("answerToSave", () => {
  it("saves the scanned total and completes the line when it reaches the quantity", () => {
    expect(answerToSave(3, { status: "in_progress", pickedQuantity: 1 }, { qty: 3 }))
      .toEqual({ status: "completed", pickedQuantity: 3 });
    expect(answerToSave(2, { status: "in_progress", pickedQuantity: 1 }, { qty: 3 }))
      .toEqual({ status: "in_progress", pickedQuantity: 2 });
  });

  it("falls back to the request when there is no scanned total", () => {
    expect(answerToSave(null, { status: "completed", pickedQuantity: 2 }, { qty: 2 }))
      .toEqual({ status: "completed", pickedQuantity: 2 });
    expect(answerToSave(null, { status: "in_progress", pickedQuantity: 1 }, undefined))
      .toEqual({ status: "in_progress", pickedQuantity: 1 });
  });
});
