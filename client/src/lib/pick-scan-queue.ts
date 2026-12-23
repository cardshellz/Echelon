/**
 * Per-line save queue for list-view scan picks on the gun.
 *
 * Each scan adds one unit to a line. The server takes the line's ABSOLUTE
 * picked quantity, and only one save per line may be in flight: two
 * overlapping saves could land out of order. Repeat scans of a line used to be
 * rejected ("DUPLICATE IGNORED ... is already updating") until the previous
 * save came back, so on a multi-unit line the picker could only scan as fast
 * as the server answered.
 *
 * Now a repeat scan is counted on screen immediately and saved in one
 * follow-up request as soon as the in-flight save finishes. A repeat within
 * DOUBLE_READ_WINDOW_MS is treated as the scanner reading the same barcode
 * twice and is not counted.
 *
 * The in-flight set is the page's shared pick lock, so pick paths that do not
 * go through this queue (focus mode, manual picks) keep their locking as is.
 */
export const DOUBLE_READ_WINDOW_MS = 300;

export type PickScanLine = { id: number; picked: number; qty: number };
export type PickSave = { pickedQuantity: number; complete: boolean; replenSourceLocationId?: number };
export type PickScanDecision =
  | { kind: "rejected"; reason: "line_complete" | "double_read" | "replen_source_changed" }
  /** Start this save now. */
  | { kind: "save"; save: PickSave }
  /** Counted now; saved when the line's in-flight save finishes. */
  | { kind: "queued"; save: PickSave };

export type PickScanQueue = {
  scan(line: PickScanLine, now: number, replenSourceLocationId?: number): PickScanDecision;
  /**
   * The line's in-flight save succeeded. Returns the follow-up save to send
   * now (the lock stays held for it), or null when nothing is waiting (the
   * lock is released).
   */
  saved(lineId: number): PickSave | null;
  /** The line's save failed or was not recorded: drop what was counted on top of it and release the lock. */
  failed(lineId: number): void;
  hasQueued(lineId: number): boolean;
  hasAnyQueued(): boolean;
};

export function createPickScanQueue(
  inFlight: Set<number>,
  doubleReadWindowMs: number = DOUBLE_READ_WINDOW_MS,
): PickScanQueue {
  // Latest count per line including scans not yet saved. Screen state can lag
  // a render behind a fast scan; this does not.
  const counted = new Map<number, number>();
  const queued = new Map<number, PickSave>();
  const lastScanAt = new Map<number, number>();
  const inFlightSource = new Map<number, number | undefined>();

  return {
    scan(line, now, replenSourceLocationId) {
      const last = lastScanAt.get(line.id);
      if (last !== undefined && now - last < doubleReadWindowMs) {
        return { kind: "rejected", reason: "double_read" };
      }
      const current = Math.max(line.picked, counted.get(line.id) ?? 0);
      if (current >= line.qty) return { kind: "rejected", reason: "line_complete" };
      // A count-only burst can share an absolute-quantity command only if its
      // physical source context matches. Do not count an incompatible scan.
      if (inFlight.has(line.id) && inFlightSource.get(line.id) !== replenSourceLocationId) {
        return { kind: "rejected", reason: "replen_source_changed" };
      }

      lastScanAt.set(line.id, now);
      const pickedQuantity = current + 1;
      const save: PickSave = { pickedQuantity, complete: pickedQuantity >= line.qty,
        ...(replenSourceLocationId != null ? {replenSourceLocationId} : {}) };
      counted.set(line.id, pickedQuantity);
      if (inFlight.has(line.id)) {
        // Later scans replace earlier queued ones: the save carries the total.
        queued.set(line.id, save);
        return { kind: "queued", save };
      }
      inFlight.add(line.id);
      inFlightSource.set(line.id, replenSourceLocationId);
      return { kind: "save", save };
    },

    saved(lineId) {
      const next = queued.get(lineId);
      if (next) {
        queued.delete(lineId);
        inFlightSource.set(lineId,next.replenSourceLocationId);
        return next;
      }
      inFlight.delete(lineId);
      inFlightSource.delete(lineId);
      counted.delete(lineId);
      return null;
    },

    failed(lineId) {
      queued.delete(lineId);
      counted.delete(lineId);
      inFlight.delete(lineId);
      inFlightSource.delete(lineId);
    },

    hasQueued(lineId) {
      return queued.has(lineId);
    },

    hasAnyQueued() {
      return queued.size > 0;
    },
  };
}
