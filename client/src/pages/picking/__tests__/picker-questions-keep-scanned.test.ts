import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Regression (2026-12-01): "Did you break a case?" reset the line's picked
// quantity instead of keeping what was scanned. The counting rules are
// unit-tested in lib/pick-scan-questions; these guards pin how the page uses
// them, since the client test environment cannot render the page.

const PAGE_SRC = readFileSync(resolve(__dirname, "../../Picking.tsx"), "utf8").replace(/\r\n/g, "\n");

function between(src: string, start: string, end: string): string {
  const from = src.indexOf(start);
  expect(from).toBeGreaterThan(-1);
  const to = src.indexOf(end, from + start.length);
  expect(to).toBeGreaterThan(from);
  return src.slice(from, to);
}

describe("picker questions keep the scanned quantity", () => {
  const onError = between(PAGE_SRC, "onError: (error: Error, variables) => {", "onSettled:");

  it("does not treat a question as a failed pick", () => {
    expect(onError).toMatch(/pickScanQueue\.awaitingAnswer\(variables\.itemId/);
    // The roll-back and drop happen only for real failures.
    expect(onError).toMatch(/if \(!asksPicker\) pickScanQueue\.failed\(variables\.itemId\);/);
    expect(onError).toMatch(/if \(!asksPicker\) discardOptimisticLocalOrderForItem\(variables\.itemId\);/);
    expect(onError).not.toMatch(/\n\s*discardOptimisticLocalOrderForItem\(variables\.itemId\);/);
  });

  it("has both questions save the full scanned count", () => {
    expect(onError.match(/\.\.\.answerToSave\(scannedTotal, variables, matchedItem\)/g)).toHaveLength(2);
    expect(onError).not.toMatch(/pickedQuantity: Number\(variables\.pickedQuantity/);
  });

  it("holds the line's lock while an answer is saving", () => {
    const answers = [
      between(PAGE_SRC, "onConfirmFoundOnShelf={() => {", "onShortFromFoundOnShelf="),
      between(PAGE_SRC, "onConfirmCaseBreakYes={() => {", "onConfirmCaseBreakNo="),
      between(PAGE_SRC, "onConfirmCaseBreakNo={() => {", "onShortFromCaseBreak="),
    ];
    for (const answer of answers) {
      expect(answer).toMatch(/scanPickInFlightRef\.current\.add\(prompt\.itemId\);\n\s*updateItemMutation\.mutate\(/);
    }
  });

  it("rolls back to the server's count when a question is closed without an answer", () => {
    for (const [prop, state] of [["setCaseBreakPrompt", "caseBreakPrompt"], ["setFoundOnShelfPrompt", "foundOnShelfPrompt"]]) {
      const wrapper = between(PAGE_SRC, `${prop}={(next) => {`, `${prop}(next);`);
      expect(wrapper).toMatch(new RegExp(`if \\(next === null && ${state}\\)`));
      expect(wrapper).toMatch(new RegExp(`pickScanQueue\\.failed\\(${state}\\.itemId\\)`));
      expect(wrapper).toMatch(new RegExp(`discardOptimisticLocalOrderForItem\\(${state}\\.itemId\\)`));
    }
  });
});
