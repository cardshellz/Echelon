import { describe, expect, it } from "vitest";
import { placeHoldSchema, reviewHoldSchema, canReviewHolds } from "@shared/types/warehouse-holds";
import { blockedReason, placeHold, reviewHold, summarizeHold } from "../../domain/warehouse-holds";

const target = { version: "a".repeat(64), commandId: "8d5b35ef-5820-46bc-a12b-fc040d574c3b" };
const now = new Date("2026-01-01T12:00:00.000Z");
const later = "2026-01-02T10:00:00.000Z";

describe("warehouse hold policy", () => {
  it.each([
    {},
    target,
    { ...target, reason: "other", note: "   " },
    { ...target, reason: "customer" },
    { ...target, reason: "missing", reviewAt: later },
    { ...target, reason: "missing", team: "service" },
    { ...target, reason: "other", note: "x".repeat(501) },
    { ...target, reason: "other", note: "ok", commandId: "bad" },
  ])("refuses incomplete, oversized or spoofed placement %#", (payload) => {
    expect(placeHoldSchema.safeParse(payload).success).toBe(false);
  });

  it.each(["missing", "damaged", "preorder", "restock", "other"] as const)(
    "assigns %s to the lead and escalates at the deadline",
    (reason) => {
      const state = placeHold({ ...target, reason, note: "Check" }, true, "Picker", now);
      expect(state).toMatchObject({ owner: "warehouse", reviewAt: "2026-01-01T12:30:00.000Z" });
      expect(summarizeHold(state, new Date("2026-01-01T12:29:59Z")).overdue).toBe(false);
      expect(summarizeHold(state, new Date(state.reviewAt!))).toMatchObject({
        overdue: true,
        owner: "warehouse",
        reason: state.reason,
      });
    },
  );

  it("restricts address problems to the order and routes customer requests to the selected future date", () => {
    const address = { ...target, reason: "address" as const };
    expect(() => placeHold(address, true, "Staff", now)).toThrow(/whole-order/);
    expect(placeHold(address, false, "Staff", now)).toMatchObject({
      owner: "service",
      reviewAt: "2026-01-01T14:00:00.000Z",
    });
    expect(placeHold({ ...target, reason: "customer", reviewAt: later }, false, "Staff", now)).toMatchObject({
      owner: "service",
      reviewAt: later,
    });
    expect(() =>
      placeHold({ ...target, reason: "customer", reviewAt: now.toISOString() }, false, "Staff", now),
    ).toThrow(/future/);
  });

  it("requires a documented decision and prevents shortening the existing review time", () => {
    expect(canReviewHolds(["orders:hold"])).toBe(false);
    expect(canReviewHolds(["orders:resolve_exception"])).toBe(false);
    for (const action of ["override", "release", "assign", "extend"]) {
      expect(reviewHoldSchema.safeParse({ ...target, action, note: "  " }).success).toBe(false);
    }
    const state = placeHold({ ...target, reason: "missing" }, false, "Picker", now);
    expect(() =>
      reviewHold(state, { ...target, action: "extend", note: "Check", reviewAt: state.reviewAt! }, "Lead", now),
    ).toThrow(/later/);
    expect(() =>
      reviewHold(state, { ...target, action: "assign", note: "Check", team: "warehouse" }, "Lead", now),
    ).toThrow(/another team/);
  });

  it("protects historical states, edit locks and combined provider packages", () => {
    const open = { status: "ready", edit: null, cancelled: false, sharedPackage: false };
    expect(blockedReason(open)).toBeNull();
    for (const facts of [
      { status: "shipped" },
      { status: "cancelled" },
      { status: "on_hold" },
      { cancelled: true },
      { edit: "6" },
      { sharedPackage: true },
    ]) {
      expect(blockedReason({ ...open, ...facts })).toBeTruthy();
    }
  });
});
