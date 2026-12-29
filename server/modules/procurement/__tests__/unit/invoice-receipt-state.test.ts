import { describe, expect, it } from "vitest";
import { hasOpenReceiptCommitment, invoiceReceiptState } from "../../domain/invoice-receipt-state";

describe("AP display of aggregate receipt coverage", () => {
  const partial = {
    billedPieces: 100, unmatchedPieces: 40, receivedPieces: 60, openPieces: 40,
    orderedPieces: 100, cancelledPieces: 0,
  };
  it.each([
    ["approved", "draft", true], ["placed", "placed", true], ["sent", "in_transit", true],
    ["partially_received", "receiving", true], ["received", "draft", false],
    ["approved", "cancelled", false], ["approved", "short_closed", false],
    ["sent", "received", false], ["draft", "draft", false], ["unknown", "sent", false],
    ["approved", "unknown", false], ["cancelled", "shipped", false],
  ] as const)("checks both commitment and physical status for %s / %s", (status, physicalStatus, expected) => {
    expect(hasOpenReceiptCommitment(status, physicalStatus)).toBe(expected);
  });
  it.each([
    [{}, "waiting"],
    [{ billedPieces: 70, unmatchedPieces: 10, cancelledPieces: 30, openPieces: 10 }, "waiting"],
    [{ billedPieces: 50, unmatchedPieces: 0 }, "matched"],
    [{ billedPieces: 0, receivedPieces: 0, unmatchedPieces: 0, openPieces: 0 }, "matched"],
    [{ receivedPieces: 101, unmatchedPieces: 0, openPieces: 0 }, "matched"],
    [{ receivedPieces: 0, unmatchedPieces: 100, openPieces: 100 }, "waiting"],
    [{ billedPieces: Number.MAX_SAFE_INTEGER, orderedPieces: Number.MAX_SAFE_INTEGER,
      receivedPieces: Number.MAX_SAFE_INTEGER - 40 }, "waiting"],
    [{ billedPieces: 101, unmatchedPieces: 41, openPieces: 41 }, "review"],
    [{ cancelledPieces: 1 }, "review"],
    [{ cancelledPieces: 101 }, "review"],
    [{ openPieces: 39 }, "review"],
    [{ openPieces: 0 }, "review"],
    [{ unmatchedPieces: 39 }, "review"],
    [{ unmatchedPieces: 0 }, "review"],
    [{ unmatchedPieces: null }, "review"],
    [{ receivedPieces: -1 }, "review"],
    [{ openPieces: null }, "review"],
    [{ cancelledPieces: null }, "review"],
    [{ orderedPieces: Number.MAX_SAFE_INTEGER + 1 }, "review"],
    [{ billedPieces: 99.5 }, "review"],
  ] as const)("classifies %j as %s", (changes, state) => {
    expect(invoiceReceiptState({ ...partial, ...changes })).toBe(state);
  });
});
