import { describe, expect, it } from "vitest";
import { decideAutoReloadRecovery } from "../../domain/auto-reload-recovery";

describe("auto-reload recovery", () => {
  const createdAt = new Date("2026-10-05T11:00:00Z");
  const original = {
    createdAt, lastClaimAt: createdAt, now: new Date("2026-10-05T12:00:00Z"),
    sameRequest: true, knownIntent: false, hasReceipt: false,
  };

  it.each([
    ["10:59:59", "review"],
    ["11:14:59", "busy"],
    ["11:15:00", "replay"],
    ["16:59:59", "replay"],
    ["17:00:00", "review"],
  ])("applies the original request and worker lease limits at %s", (time, expected) => {
    expect(decideAutoReloadRecovery({ ...original, now: new Date(`2026-10-05T${time}Z`) })).toBe(expected);
  });

  it("never replaces a stale payment with a different request", () => {
    expect(decideAutoReloadRecovery({ ...original, sameRequest: false })).toBe("review");
    expect(decideAutoReloadRecovery({ ...original, lastClaimAt: original.now })).toBe("busy");
    expect(decideAutoReloadRecovery({ ...original, now: new Date(NaN) })).toBe("review");
  });

  it("never reconfirms an identified payment, even when the receipt is lost", () => {
    expect(decideAutoReloadRecovery({ ...original, knownIntent: true })).toBe("review");
    expect(decideAutoReloadRecovery({ ...original, hasReceipt: true })).toBe("review");
    expect(decideAutoReloadRecovery({ ...original, knownIntent: true, hasReceipt: true })).toBe("post");
  });
});
