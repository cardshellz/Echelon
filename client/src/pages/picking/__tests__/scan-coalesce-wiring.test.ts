import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Regression (2026-11-29): list-view repeat scans of a line were rejected with
// "GLOBAL DUPLICATE IGNORED: <sku> is already updating" while its previous
// save was in flight, so pickers on multi-unit lines could only scan as fast
// as the server answered. The counting rules live in lib/pick-scan-queue
// (unit-tested); these guards pin how the page and the scanner hook use them.

const HOOK_SRC = readFileSync(resolve(__dirname, "../usePickingScanner.ts"), "utf8").replace(/\r\n/g, "\n");
const PAGE_SRC = readFileSync(resolve(__dirname, "../../Picking.tsx"), "utf8").replace(/\r\n/g, "\n");

function between(src: string, start: string, end: string): string {
  const from = src.indexOf(start);
  expect(from).toBeGreaterThan(-1);
  const to = src.indexOf(end, from + start.length);
  expect(to).toBeGreaterThan(from);
  return src.slice(from, to);
}

describe("list-view scan wiring", () => {
  it("lets the page decide whether a scan counts, instead of rejecting while a save is in flight", () => {
    expect(HOOK_SRC).not.toMatch(/DUPLICATE IGNORED/);
    // Both list paths call the page first and only give success feedback for a counted scan.
    const counted = HOOK_SRC.match(/if \(!handleListItemPickOne\(matchingIndex\)\) \{/g) ?? [];
    expect(counted).toHaveLength(2);
    expect(HOOK_SRC).not.toMatch(/\n\s*handleListItemPickOne\(matchingIndex\);\n/);
  });

  it("routes list-view scans through the scan queue and sends a save only when none is in flight", () => {
    const pickOne = between(PAGE_SRC, "const handleListItemPickOne = (idx: number): boolean => {", "\n  };\n");
    expect(pickOne).toMatch(/pickScanQueue\.scan\(/);
    expect(pickOne).toMatch(/if \(decision\.kind === "save"\) \{\n\s*updateItemMutation\.mutate\(/);
    expect(pickOne).not.toMatch(/scanPickInFlightRef\.current\.has\(item\.id\)/);
  });

  it("sends the follow-up when a save finishes, and drops it when the save fails", () => {
    const mutation = between(PAGE_SRC, "const updateItemMutation = useMutation({", "const unpickItemMutation = useMutation({");
    expect(between(mutation, "onSettled:", "\n  });")).toMatch(/pickScanQueue\.saved\(variables\.itemId\)[\s\S]*resendPickRef\.current\(/);
    expect(between(mutation, "onError:", "onSettled:")).toMatch(/pickScanQueue\.failed\(variables\.itemId\)/);
  });

  it("keeps queued scans when the prior physical pick is recorded but operational work is pending", () => {
    const onSuccess = between(PAGE_SRC, "onSuccess: (data: PickResponse) => {", "onError: (error: Error, variables) => {");
    expect(onSuccess).toMatch(/if \(notRecorded\) pickScanQueue\.failed/);
    expect(onSuccess).toMatch(/if \(data\.followupPending\) \{\s*if \(pickScanQueue\.hasQueued\(updatedItem\.id\)\) return;/);
  });

  it("does not refetch the whole queue after an ordinary scan, only after an unclean save or a finished order", () => {
    const onSuccess = between(PAGE_SRC, "onSuccess: (data: PickResponse) => {", "onError: (error: Error, variables) => {");
    const head = onSuccess.slice(0, onSuccess.indexOf("if (data.followupPending) {"));
    expect(head).not.toMatch(/invalidateQueries/);
    expect(onSuccess.match(/invalidateQueries\(\{ queryKey: \["picking-queue"\] \}\)/g)).toHaveLength(3);
    expect(onSuccess).toMatch(/!pickScanQueue\.hasAnyQueued\(\)/);
  });
});
