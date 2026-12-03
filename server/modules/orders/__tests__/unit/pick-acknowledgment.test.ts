import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForPickFollowup } from "../../application/pick-acknowledgment";

describe("acknowledging durable picks", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps inline replenishment feedback when it completes in time", async () => {
    await expect(waitForPickFollowup(Promise.resolve({ replenished: true }))).resolves.toEqual({ replenished: true });
  });

  it("returns the pending acknowledgment without stopping the delivery", async () => {
    vi.useFakeTimers();
    let finish!: (value: string) => void;
    const delivery = new Promise<string>(resolve => { finish = resolve; });
    const acknowledgment = waitForPickFollowup(delivery);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(acknowledgment).resolves.toBeNull();
    finish("delivered");
    await expect(delivery).resolves.toBe("delivered");
  });
});
