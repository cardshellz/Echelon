import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { pickerAdjustmentKey } from "../../application/picking.use-cases";

// The quantity ledger rejects unkeyed stock adjustments at runtime, even
// though the inventory port accepts an optional command key. Keep checking
// every call site, including the remaining paths after retiring case-break No.

const PICKING_SRC = readFileSync(resolve(__dirname, "../../application/picking.use-cases.ts"), "utf8");

describe("picker adjustment command keys", () => {
  it("gives every stock adjustment in the picking module a command key", () => {
    const calls: Array<{ line: number; args: string }> = [];
    for (const match of PICKING_SRC.matchAll(/adjustOrReconcileStock\(|\.adjustInventory\(/g)) {
      let i = match.index! + match[0].length;
      let depth = 1;
      while (i < PICKING_SRC.length && depth > 0) {
        if (PICKING_SRC[i] === "(") depth += 1;
        if (PICKING_SRC[i] === ")") depth -= 1;
        i += 1;
      }
      calls.push({ line: PICKING_SRC.slice(0, match.index).split("\n").length, args: PICKING_SRC.slice(match.index, i) });
    }
    const operations = calls.map((call) => /pickerAdjustmentKey\("([^"]+)"/.exec(call.args)?.[1]).sort();
    expect(operations).toEqual([
      "bin-count-adjustment",
      "found-on-shelf-adjustment",
      "found-on-shelf-adjustment",
    ]);
    const keyless = calls.filter((call) => !/commandKey\s*:/.test(call.args)).map((call) => call.line);
    expect(keyless).toEqual([]);
  });

  it("does not allow a line-only Short Pick to reintroduce a quantity or claim writer", () => {
    const start=PICKING_SRC.indexOf("private async recordShortPickDiscrepancyAndHold(");
    const end=PICKING_SRC.indexOf("async getReplenGuidance(",start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const shortFollowup=PICKING_SRC.slice(start,end);
    expect(shortFollowup).toContain("queueDraftDiscrepancyCycleCount(");
    expect(shortFollowup).not.toMatch(/adjustOrReconcileStock\(|\.adjustInventory\(|reconcileCycleCountInventory\(|releaseOrderItemReservation\(/);
    expect(PICKING_SRC).not.toContain("short-pick-phantom-adjustment");
  });

  it("uses the picker command's own key, suffixed per operation", () => {
    const commandKey = "3f1c2a9e-1b2c-4d5e-8f90-123456789abc";
    expect(pickerAdjustmentKey("found-on-shelf-adjustment", commandKey, {})).toBe(`${commandKey}:found-on-shelf-adjustment`);
    // Never the pick's own key, so the adjustment cannot collide with the pick's receipt.
    expect(pickerAdjustmentKey("found-on-shelf-adjustment", commandKey, {})).not.toBe(commandKey);
  });

  it("derives a stable key from the operation's evidence when the request has no command key", () => {
    const evidence = { orderItemId: 329408, warehouseLocationId: 1224, qtyDelta: 1, systemQtyBefore: 0 };
    const key = pickerAdjustmentKey("bin-count-adjustment", undefined, evidence);
    expect(key).toMatch(/^inventory-picker-runtime:bin-count-adjustment:[0-9a-f]{64}$/);
    // A retry of the same adjustment replays the same receipt...
    expect(pickerAdjustmentKey("bin-count-adjustment", undefined, { ...evidence })).toBe(key);
    // ...while a different adjustment or operation gets its own key.
    expect(pickerAdjustmentKey("bin-count-adjustment", undefined, { ...evidence, qtyDelta: 2 })).not.toBe(key);
    expect(pickerAdjustmentKey("found-on-shelf-adjustment", undefined, evidence)).not.toBe(key);
  });

  it("always satisfies the ledger's key rules: non-empty, trimmed, at most 200 characters", () => {
    const keys = [
      pickerAdjustmentKey("found-on-shelf-adjustment", "  padded-key  ", {}),
      pickerAdjustmentKey("found-on-shelf-adjustment", "x".repeat(400), { orderItemId: 1 }),
      pickerAdjustmentKey("bin-count-adjustment", "   ", { orderItemId: 1 }),
      pickerAdjustmentKey("bin-count-adjustment", undefined, {}),
    ];
    for (const key of keys) {
      expect(key.trim()).toBe(key);
      expect(key.length).toBeGreaterThan(0);
      expect(key.length).toBeLessThanOrEqual(200);
    }
    expect(keys[0]).toBe("padded-key:found-on-shelf-adjustment");
  });
});
