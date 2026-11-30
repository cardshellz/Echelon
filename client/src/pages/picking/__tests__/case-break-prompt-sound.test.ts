import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// "Did you break a case?" is a question the picker answers, not a failure.
// Pickers reported (2026-11-30) that it played the error buzz before the
// prompt opened, signalling that something had gone wrong when nothing had.

const PAGE_SRC = readFileSync(resolve(__dirname, "../../Picking.tsx"), "utf8").replace(/\r\n/g, "\n");

describe("case-break prompt sound", () => {
  it("plays the neutral scan beep, not the error sound, when asking about a case break", () => {
    const start = PAGE_SRC.indexOf('errCode === "case_break_confirmation_required"');
    expect(start).toBeGreaterThan(-1);
    const branch = PAGE_SRC.slice(start, PAGE_SRC.indexOf("return;", start));
    expect(branch).toMatch(/setCaseBreakPrompt\(/);
    expect(branch).toMatch(/playSound\("scan"\)/);
    expect(branch).not.toMatch(/playSound\("error"\)/);
  });
});
