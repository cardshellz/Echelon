import { describe, expect, it, vi } from "vitest";
import type { NonOverlappingSchedulerOptions } from "../../../../infrastructure/non-overlapping-scheduler";
import { startCompletionPilot } from "../../application/completion.worker";

const pilot = { operatorId: "operator-private", purchaseOrderIds: [2147483647] };
const configured = { PROCUREMENT_COMPLETION_PILOT: JSON.stringify(pilot), DYNO: "web.1" };
const checkpoint = { checkpointId: "970000000000000001", state: "open" as const, version: "3a".repeat(32) };

function fixture(env: NodeJS.ProcessEnv = configured) {
  const stop = vi.fn();
  const schedule = vi.fn((_options: NonOverlappingSchedulerOptions) => ({ stop }));
  const reconcile = vi.fn<Parameters<typeof startCompletionPilot>[0]["purchasing"]["reconcileCompletion"]>();
  const log = { info: vi.fn(), error: vi.fn() };
  const worker = startCompletionPilot({ purchasing: { reconcileCompletion: reconcile }, schedule, log }, env);
  const run = () => schedule.mock.calls[0][0].run();
  return { worker, schedule, reconcile, run, stop, log };
}

describe("single-order completion pilot", () => {
  it("remains off without explicit opt-in, on non-primary dynos or when schedulers are disabled", () => {
    for (const env of [{}, { ...configured, DYNO: "web.2" }, { ...configured, DYNO: "run.467" },
      { ...configured, DISABLE_SCHEDULERS: "true" }, { ...configured, PROCUREMENT_COMPLETION_PILOT_DISABLED: "true" }]) {
      const { worker, schedule, reconcile } = fixture(env);
      expect(worker).toBeNull();
      expect(schedule).not.toHaveBeenCalled();
      expect(reconcile).not.toHaveBeenCalled();
    }
  });

  it("fails closed on invalid, ambiguous, oversized or non-singleton JSON without logging the configuration", () => {
    for (const raw of [
      "", "{", "true", "null", " ".repeat(1100) + JSON.stringify(pilot),
      '{"operatorId":"a","operatorId":"b","purchaseOrderIds":[1]}',
      '{"operatorId":"a","purchaseOrderIds":[1.00000000000000001]}',
      ...["", " ", "a\tbad", "x".repeat(101), "agent:buy", "AGENT:buy"].map(operatorId => JSON.stringify({ ...pilot, operatorId })),
      JSON.stringify({ ...pilot, all: true }),
      ...[[], [1, 2], [1, 1], [0], [-1], ["1"], [1.5], [2147483648]].map(purchaseOrderIds =>
        JSON.stringify({ ...pilot, purchaseOrderIds })),
    ]) {
      const { worker, schedule, log } = fixture({ PROCUREMENT_COMPLETION_PILOT: raw });
      expect(worker).toBeNull();
      expect(schedule).not.toHaveBeenCalled();
      expect(log.error.mock.calls).toEqual([["procurement.completion_pilot", { code: "PO_COMPLETION_PILOT_INVALID_CONFIG" }]]);
    }
  });

  it("honors the owner's setting gate each pass, then records only authorized checkpoint evidence", async () => {
    const { schedule, run, reconcile, log } = fixture({ PROCUREMENT_COMPLETION_PILOT: JSON.stringify(pilot, null, 2) });
    expect(schedule).toHaveBeenCalledOnce();
    expect(reconcile).not.toHaveBeenCalled();
    reconcile.mockResolvedValueOnce(null).mockResolvedValueOnce(checkpoint)
      .mockResolvedValueOnce({ ...checkpoint, state: "closed" }).mockResolvedValueOnce({ ...checkpoint, state: "cancelled" });
    for (let tick = 0; tick < 4; tick++) await run();
    expect(reconcile.mock.calls).toEqual(Array(4).fill([2147483647, pilot.operatorId]));
    expect(log.info.mock.calls[0][1]).toEqual({ code: "PO_COMPLETION_SETTING_DISABLED", purchaseOrderId: 2147483647 });
    expect(log.info.mock.calls[1][1]).toEqual({ code: "PO_COMPLETION_CHECKPOINT", purchaseOrderId: 2147483647, ...checkpoint });
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(pilot.operatorId);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("does not overlap, waits for active work on shutdown and ignores queued callbacks", async () => {
    const { worker, run, stop, reconcile } = fixture();
    let finish!: (value: typeof checkpoint) => void;
    reconcile.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const active = run();
    await run();
    expect(reconcile).toHaveBeenCalledOnce();
    const drained = vi.fn();
    const stopping = worker!.stop().then(drained);
    await Promise.resolve();
    expect(drained).not.toHaveBeenCalled();
    finish(checkpoint);
    await Promise.all([active, stopping]);
    await worker!.stop();
    await run();
    expect(reconcile).toHaveBeenCalledOnce();
    expect(drained).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("stops on review-required and exposes only checkpoint evidence for the operator", async () => {
    const { run, reconcile, stop, log } = fixture();
    const review = { ...checkpoint, state: "review_required" as const };
    reconcile.mockResolvedValueOnce(review);
    await run();
    await run();
    expect(stop).toHaveBeenCalledOnce();
    expect(reconcile).toHaveBeenCalledOnce();
    expect(log.error.mock.calls[0][1]).toEqual({ code: "PO_COMPLETION_PILOT_REVIEW_REQUIRED", purchaseOrderId: 2147483647, ...review });
  });

  it("pauses on an ambiguous failure or malformed result without logging the original error or retrying", async () => {
    for (const outcome of [null, { ...checkpoint, version: "untrusted" }, { ...checkpoint, checkpointId: "bad" }]) {
      const { run, reconcile, stop, log } = fixture();
      if (outcome) reconcile.mockResolvedValueOnce(outcome);
      else reconcile.mockRejectedValueOnce(new Error("sensitive database error"));
      await run();
      await run();
      expect(stop).toHaveBeenCalledOnce();
      expect(reconcile).toHaveBeenCalledOnce();
      expect(log.error.mock.calls).toEqual([["procurement.completion_pilot",
        { code: "PO_COMPLETION_PILOT_FAILED", purchaseOrderId: 2147483647 }]]);
    }
  });
});
