import { afterEach, describe, expect, it, vi } from "vitest";

import { startCarrierTrackingReconciliationScheduler } from "../../application/carrier-tracking-reconciliation.scheduler";

const emptyResult = {
  hydrationsClaimed: 0,
  hydrationsCompleted: 0,
  hydrationsRetryScheduled: 0,
  hydrationsReviewRequired: 0,
  hydrationClientConfigured: false,
  subscriptionsPrepared: 0,
  subscriptionLabelLinksPrepared: 0,
  subscriptionsClaimed: 0,
  subscriptionsActivated: 0,
  subscriptionsRetryScheduled: 0,
  subscriptionsReviewRequired: 0,
  subscriptionClientConfigured: false,
  labelPollsPrepared: 0,
  labelPollsCompletedFromExistingEvidence: 0,
  labelPollsRetired: 0,
  labelPollsClaimed: 0,
  labelPollsConfirmed: 0,
  labelPollsWaiting: 0,
  labelPollsRetryScheduled: 0,
  labelPollsReviewRequired: 0,
  labelPollClientConfigured: false,
  labelsScanned: 0,
  labelsLinked: 0,
  scanned: 0,
  matched: 0,
  unresolved: 0,
  attemptsAppended: 0,
  errors: 0,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("carrier tracking reconciliation scheduler", () => {
  it("runs the configured batch after the initial delay", async () => {
    vi.useFakeTimers();
    const reconcileUnresolved = vi.fn().mockResolvedValue(emptyResult);
    const handle = startCarrierTrackingReconciliationScheduler(
      { reconcileUnresolved },
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      { initialDelayMs: 100, intervalMs: 1_000, batchLimit: 25 },
    );

    await vi.advanceTimersByTimeAsync(100);

    expect(reconcileUnresolved).toHaveBeenCalledOnce();
    expect(reconcileUnresolved).toHaveBeenCalledWith(25);
    handle.stop();
  });

  it("logs exact-label polling work even when no other reconciliation work occurs", async () => {
    vi.useFakeTimers();
    const info = vi.fn();
    const reconcileUnresolved = vi.fn().mockResolvedValue({
      ...emptyResult,
      labelPollsPrepared: 1,
      labelPollsClaimed: 1,
      labelPollsConfirmed: 1,
      labelPollClientConfigured: true,
    });
    const handle = startCarrierTrackingReconciliationScheduler(
      { reconcileUnresolved },
      { info, warn: vi.fn(), error: vi.fn() },
      { initialDelayMs: 100, intervalMs: 1_000, batchLimit: 25 },
    );

    await vi.advanceTimersByTimeAsync(100);

    expect(info).toHaveBeenCalledWith(expect.objectContaining({
      code: "CARRIER_TRACKING_RECONCILIATION_COMPLETED",
      context: expect.objectContaining({
        labelPollsPrepared: 1,
        labelPollsClaimed: 1,
        labelPollsConfirmed: 1,
        labelPollClientConfigured: true,
      }),
    }));
    handle.stop();
  });

  it("logs saved-label history waits without reporting them as carrier dispatch attempts",async()=>{
    vi.useFakeTimers();const info=vi.fn();
    const capture={claimed:0,completed:0,errors:0,historyReviewWaiting:109,historyReviewDue:56};
    const handle=startCarrierTrackingReconciliationScheduler({reconcileUnresolved:vi.fn().mockResolvedValue({...emptyResult,dispatchCommandsClaimed:0,savedLabelCapture:capture})},
      {info,warn:vi.fn(),error:vi.fn()},{initialDelayMs:100,intervalMs:1000});
    await vi.advanceTimersByTimeAsync(100);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({code:"CARRIER_TRACKING_RECONCILIATION_COMPLETED",context:expect.objectContaining({savedLabelCapture:capture,dispatchCommandsClaimed:0,errors:0})}));
    handle.stop();
  });
  it("does not overlap sweeps and stops future work", async () => {
    vi.useFakeTimers();
    const first = deferred<typeof emptyResult>();
    const reconcileUnresolved = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(emptyResult);
    const handle = startCarrierTrackingReconciliationScheduler(
      { reconcileUnresolved },
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      { initialDelayMs: 100, intervalMs: 1_000, batchLimit: 25 },
    );

    await vi.advanceTimersByTimeAsync(1_100);
    expect(reconcileUnresolved).toHaveBeenCalledOnce();

    first.resolve(emptyResult);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reconcileUnresolved).toHaveBeenCalledTimes(2);

    handle.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reconcileUnresolved).toHaveBeenCalledTimes(2);
  });
});
