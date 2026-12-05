import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("automatic case replenishment on the gun", () => {
  it("does not stop scanning to ask whether the picker broke a case", () => {
    const page = readFileSync(resolve(__dirname, "../../Picking.tsx"), "utf8");
    const dialogs = readFileSync(resolve(__dirname, "../PickingDialogs.tsx"), "utf8");
    const scanner = readFileSync(resolve(__dirname, "../usePickingScanner.ts"), "utf8");
    expect(page).not.toMatch(/case_break_confirmation_required|confirmCaseBreak/);
    expect(dialogs).not.toContain("dialog-case-break-confirm");
    expect(scanner).not.toContain("caseBreakOpen");
  });
});
