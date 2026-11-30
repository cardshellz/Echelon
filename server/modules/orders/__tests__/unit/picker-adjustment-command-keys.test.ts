import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { pickerAdjustmentKey } from "../../application/picking.use-cases";

// Regression (2026-11-30, order #66075): answering "No" to "Did you break a
// case?" returned a 500 every time:
//   InventoryQuantityError: This inventory operation requires a stable command
//   key supplied by its owner
// The quantity ledger refuses any standalone stock adjustment without a
// command key, but `commandKey` is optional in adjustInventory's type, so six
// picker adjustments compiled cleanly and failed at runtime: case-break "No"
// and found-on-shelf "Yes" in both pick paths, the bin count, and the
// short-pick phantom-stock cleanup.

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
    expect(calls.length).toBeGreaterThanOrEqual(6);
    const keyless = calls.filter((call) => !/commandKey\s*:/.test(call.args)).map((call) => call.line);
    expect(keyless).toEqual([]);
  });

  it("uses the picker command's own key, suffixed per operation", () => {
    const commandKey = "3f1c2a9e-1b2c-4d5e-8f90-123456789abc";
    expect(pickerAdjustmentKey("case-break-skipped-adjustment", commandKey, {})).toBe(`${commandKey}:case-break-skipped-adjustment`);
    expect(pickerAdjustmentKey("found-on-shelf-adjustment", commandKey, {})).toBe(`${commandKey}:found-on-shelf-adjustment`);
    // Never the pick's own key, so the adjustment cannot collide with the pick's receipt.
    expect(pickerAdjustmentKey("case-break-skipped-adjustment", commandKey, {})).not.toBe(commandKey);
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
      pickerAdjustmentKey("case-break-skipped-adjustment", "  padded-key  ", {}),
      pickerAdjustmentKey("found-on-shelf-adjustment", "x".repeat(400), { orderItemId: 1 }),
      pickerAdjustmentKey("short-pick-phantom-adjustment", "   ", { orderItemId: 1 }),
      pickerAdjustmentKey("bin-count-adjustment", undefined, {}),
    ];
    for (const key of keys) {
      expect(key.trim()).toBe(key);
      expect(key.length).toBeGreaterThan(0);
      expect(key.length).toBeLessThanOrEqual(200);
    }
    expect(keys[0]).toBe("padded-key:case-break-skipped-adjustment");
  });
});
