import { describe, expect, it } from "vitest";
import { DropshipError } from "../../domain/errors";
import {
  DropshipOrderCancellationService,
  NON_DROPSHIP_LINES_CANCELLATION_CODE,
  assertCancellationCoversOnlyDropshipLines,
  buildCancellationRequest,
  deriveOrderCancellationIdempotencyKey,
  type DropshipLogEvent,
  type DropshipMarketplaceOrderCancellationProvider,
  type DropshipMarketplaceOrderCancellationRequest,
  type DropshipMarketplaceOrderCancellationResult,
  type DropshipOrderCancellationCandidate,
  type DropshipOrderCancellationRepository,
} from "../../application";

const now = new Date("2026-05-02T18:00:00.000Z");

describe("DropshipOrderCancellationService", () => {
  it("cancels claimed marketplace orders with deterministic idempotency", async () => {
    const candidate = makeCandidate();
    const repository = new FakeOrderCancellationRepository([candidate]);
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider({
      status: "cancelled",
      externalCancellationId: "cancel-1",
      rawResult: { provider: "shopify" },
    });
    const logs: DropshipLogEvent[] = [];
    const service = new DropshipOrderCancellationService({
      repository,
      marketplaceCancellation,
      clock: { now: () => now },
      logger: captureLogger(logs),
    });

    const result = await service.processPendingCancellations({
      workerId: "worker-1",
      limit: 25,
    });

    expect(result).toEqual({
      claimed: 1,
      attempted: 1,
      succeeded: 1,
      retrying: 0,
      failed: 0,
    });
    expect(repository.lastClaimInput).toEqual({ now, limit: 25, workerId: "worker-1" });
    expect(marketplaceCancellation.lastInput).toMatchObject({
      intakeId: 1,
      vendorId: 10,
      storeConnectionId: 22,
      platform: "shopify",
      externalOrderId: "1234567890",
      reason: "payment_hold_expired",
      idempotencyKey: deriveOrderCancellationIdempotencyKey(candidate),
    });
    expect(repository.successes[0]).toMatchObject({
      candidate,
      workerId: "worker-1",
      result: { externalCancellationId: "cancel-1" },
    });
    expect(logs[0]).toMatchObject({
      code: "DROPSHIP_MARKETPLACE_ORDER_CANCELLATION_SUCCEEDED",
      context: {
        intakeId: 1,
        externalCancellationId: "cancel-1",
      },
    });
  });

  it("refuses an invalidated claim before invoking the provider", async () => {
    const repository = new FakeOrderCancellationRepository([makeCandidate()]);
    repository.isDispatchAuthorized = async () => false;
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider(new Error("unexpected dispatch"));
    const service = new DropshipOrderCancellationService({ repository, marketplaceCancellation, clock: { now: () => now }, logger: noopLogger });
    expect(await service.processPendingCancellations({ workerId: "worker-1" })).toMatchObject({ failed: 1, retrying: 0 });
    expect(marketplaceCancellation.lastInput).toBeNull();
    expect(repository.failures[0]).toMatchObject({ errorCode: "DROPSHIP_ORDER_CANCELLATION_AUTHORIZATION_REQUIRED", retryable: false });
  });

  it.each(["success", "failure"])("reports a lost claim without retrying a late %s outcome", async mode => {
    const repository = new FakeOrderCancellationRepository([makeCandidate()]);
    repository.recordMarketplaceCancellationSuccess = async () => false;
    repository.recordMarketplaceCancellationFailure = async () => false;
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider(mode === "success"
      ? { status: "cancelled", externalCancellationId: "late", rawResult: {} }
      : new DropshipError("DROPSHIP_EBAY_ORDER_CANCELLATION_HTTP_ERROR", "Busy", { status: 429, retryable: true }));
    const logs: DropshipLogEvent[] = [];
    const service = new DropshipOrderCancellationService({ repository, marketplaceCancellation, clock: { now: () => now }, logger: captureLogger(logs) });
    expect(await service.processPendingCancellations({ workerId: "worker-1" })).toMatchObject({ failed: 1, succeeded: 0, retrying: 0 });
    expect(logs).toEqual([expect.objectContaining({ code: "DROPSHIP_MARKETPLACE_CANCELLATION_CLAIM_LOST" })]);
  });

  it.each(["shopify", "ebay"] as const)("does not submit %s without conclusive line ownership", async platform => {
    const repository = new FakeOrderCancellationRepository([makeCandidate({ platform, onlyDropshipLines: null })]);
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider(new Error("unexpected dispatch"));
    const service = new DropshipOrderCancellationService({ repository, marketplaceCancellation, clock: { now: () => now }, logger: noopLogger });
    expect(await service.processPendingCancellations({ workerId: "worker-1" })).toMatchObject({ succeeded: 0, failed: 1 });
    expect(marketplaceCancellation.lastInput).toBeNull();
    expect(repository.failures[0]).toMatchObject({ errorCode: NON_DROPSHIP_LINES_CANCELLATION_CODE, retryable: false });
  });

  it.each(["receipt", "stale", "lost"] as const)("holds an ambiguous cancellation for review (%s)", async mode => {
    const repository = new FakeOrderCancellationRepository([makeCandidate({
      cancellationStatus: mode === "stale" ? "marketplace_cancellation_processing" : "payment_hold_expired",
    })]);
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider(mode === "lost"
      ? new Error("lost reply") : { status: "unconfirmed", externalCancellationId: "request-1", rawResult: {} });
    const service = new DropshipOrderCancellationService({ repository, marketplaceCancellation, clock: { now: () => now }, logger: noopLogger });
    expect(await service.processPendingCancellations({ workerId: "worker-1" })).toMatchObject({ succeeded: 0, failed: 1, retrying: 0 });
    expect(marketplaceCancellation.lastInput === null).toBe(mode === "stale");
    expect(repository.successes).toHaveLength(0);
    expect(repository.failures[0]).toMatchObject({
      errorCode: "DROPSHIP_MARKETPLACE_CANCELLATION_UNCONFIRMED",
      externalCancellationId: mode === "receipt" ? "request-1" : null,
      retryable: false,
    });
  });

  it.each([
    ["DROPSHIP_EBAY_ORDER_CANCELLATION_NETWORK_ERROR", undefined],
    ["DROPSHIP_EBAY_ORDER_CANCELLATION_HTTP_ERROR", 503],
    ["DROPSHIP_SHOPIFY_ORDER_CANCELLATION_HTTP_ERROR", 500],
    ["DROPSHIP_SHOPIFY_ORDER_CANCELLATION_INVALID_RESPONSE", undefined],
  ] as const)("blocks resubmission after %s", async (code, status) => {
    const repository = new FakeOrderCancellationRepository([makeCandidate()]);
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider(
      new DropshipError(code, "provider failure", { status, retryable: true }),
    );
    const service = new DropshipOrderCancellationService({ repository, marketplaceCancellation, clock: { now: () => now }, logger: noopLogger });
    expect(await service.processPendingCancellations({ workerId: "worker-1" })).toMatchObject({ failed: 1, retrying: 0 });
    expect(repository.failures[0]).toMatchObject({ errorCode: "DROPSHIP_MARKETPLACE_CANCELLATION_UNCONFIRMED" });
  });

  it.each([
    ["DROPSHIP_EBAY_ORDER_CANCELLATION_HTTP_ERROR", 401],
    ["DROPSHIP_UNKNOWN_TRANSIENT", undefined],
  ] as const)("requires review after an ambiguous or access-related failure (%s)", async (code, status) => {
    const repository = new FakeOrderCancellationRepository([makeCandidate({ platform: "ebay" })]);
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider(new DropshipError(code, "failed", { retryable: true, status }));
    const service = new DropshipOrderCancellationService({ repository, marketplaceCancellation, clock: { now: () => now }, logger: noopLogger });
    expect(await service.processPendingCancellations({ workerId: "worker-1" })).toMatchObject({ failed: 1, retrying: 0 });
    expect(repository.failures[0]).toMatchObject({ errorCode: code, retryable: false });
  });

  it("records retryable provider failures without marking ops exception", async () => {
    const repository = new FakeOrderCancellationRepository([makeCandidate()]);
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider(new DropshipError(
      "DROPSHIP_SHOPIFY_ORDER_CANCELLATION_HTTP_ERROR",
      "Shopify order cancellation failed with HTTP 429.",
      { status: 429, retryable: true },
    ));
    const service = new DropshipOrderCancellationService({
      repository,
      marketplaceCancellation,
      clock: { now: () => now },
      logger: noopLogger,
    });

    const result = await service.processPendingCancellations({ workerId: "worker-1" });

    expect(result).toMatchObject({ attempted: 1, succeeded: 0, retrying: 1, failed: 0 });
    expect(repository.failures[0]).toMatchObject({
      errorCode: "DROPSHIP_SHOPIFY_ORDER_CANCELLATION_HTTP_ERROR",
      retryable: true,
    });
  });

  it.each([
    ["order_intake_rejected", "Store connection status needs_reauth does not allow new dropship order intake."],
    ["order_intake_rejected", "Store connection is not launch-ready for dropship order intake."],
    ["marketplace_cancellation_retrying", "Store connection status disconnected does not allow new dropship order intake."],
    ["marketplace_cancellation_retrying", "Marketplace cancellation failed: config missing"],
    ["marketplace_cancellation_retrying", "Order intake was rejected before marketplace cancellation completed."],
    ["marketplace_cancellation_retrying", null],
    ["payment_hold_expired", "Payment hold expired before wallet funds were available."],
  ] as const)("requires positive authorization for %s even on fully owned orders (%s)", async (cancellationStatus, rejectionReason) => {
    const candidate = makeCandidate({ cancellationStatus, rejectionReason, authorization: null });
    const repository = new FakeOrderCancellationRepository([candidate]);
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider(new Error("unexpected dispatch"));
    const service = new DropshipOrderCancellationService({ repository, marketplaceCancellation, clock: { now: () => now }, logger: noopLogger });
    expect(await service.processPendingCancellations({ workerId: "worker-1" })).toMatchObject({ succeeded: 0, failed: 1, retrying: 0 });
    expect(marketplaceCancellation.lastInput).toBeNull();
    expect(repository.failures[0]).toMatchObject({ errorCode: "DROPSHIP_ORDER_CANCELLATION_AUTHORIZATION_REQUIRED", retryable: false });
  });

  it("cancels audited vendor rejection with the rejected-intake reason", async () => {
    const candidate = makeCandidate({
      cancellationStatus: "order_intake_rejected",
      rejectionReason: "Vendor declined",
      authorization: { reason: "order_intake_rejected", rejectionReason: "Vendor declined" },
    });
    const repository = new FakeOrderCancellationRepository([candidate]);
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider({
      status: "cancelled",
      externalCancellationId: "cancel-2",
      rawResult: { provider: "ebay" },
    });
    const service = new DropshipOrderCancellationService({
      repository,
      marketplaceCancellation,
      clock: { now: () => now },
      logger: noopLogger,
    });

    const result = await service.processPendingCancellations({ workerId: "worker-1" });

    expect(result).toMatchObject({ attempted: 1, succeeded: 1 });
    expect(marketplaceCancellation.lastInput).toMatchObject({
      reason: "order_intake_rejected",
      idempotencyKey: deriveOrderCancellationIdempotencyKey(candidate),
    });
    expect(repository.successes[0]).toMatchObject({ candidate });
  });

  it("records non-retryable provider failures for ops exception handling", async () => {
    const repository = new FakeOrderCancellationRepository([makeCandidate({ platform: "ebay" })]);
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider(new DropshipError(
      "DROPSHIP_EBAY_ORDER_CANCELLATION_CONFIG_REQUIRED",
      "eBay order cancellation configuration is incomplete.",
      { retryable: false },
    ));
    const service = new DropshipOrderCancellationService({
      repository,
      marketplaceCancellation,
      clock: { now: () => now },
      logger: noopLogger,
    });

    const result = await service.processPendingCancellations({ workerId: "worker-1" });

    expect(result).toMatchObject({ attempted: 1, succeeded: 0, retrying: 0, failed: 1 });
    expect(repository.failures[0]).toMatchObject({
      errorCode: "DROPSHIP_EBAY_ORDER_CANCELLATION_CONFIG_REQUIRED",
      retryable: false,
    });
  });

  it("never asks eBay to cancel an order that also sells the vendor's own items", async () => {
    const candidate = makeCandidate({
      platform: "ebay",
      cancellationStatus: "order_intake_rejected",
      rejectionReason: "Store connection is not launch-ready for dropship order intake.",
      onlyDropshipLines: false,
    });
    const repository = new FakeOrderCancellationRepository([candidate]);
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider({
      status: "cancelled",
      externalCancellationId: "cancel-should-not-happen",
      rawResult: {},
    });
    const logs: DropshipLogEvent[] = [];
    const service = new DropshipOrderCancellationService({
      repository,
      marketplaceCancellation,
      clock: { now: () => now },
      logger: captureLogger(logs),
    });

    const result = await service.processPendingCancellations({ workerId: "worker-1" });

    expect(marketplaceCancellation.lastInput).toBeNull();
    expect(result).toMatchObject({ claimed: 1, succeeded: 0, retrying: 0, failed: 1 });
    expect(repository.successes).toHaveLength(0);
    // Permanent: left for review, never retried.
    expect(repository.failures).toEqual([expect.objectContaining({
      candidate,
      errorCode: NON_DROPSHIP_LINES_CANCELLATION_CODE,
      retryable: false,
    })]);
    expect(logs).toEqual([expect.objectContaining({
      code: "DROPSHIP_MARKETPLACE_ORDER_CANCELLATION_FAILED",
      context: expect.objectContaining({ errorCode: NON_DROPSHIP_LINES_CANCELLATION_CODE, retryable: false }),
    })]);
  });

  it("still cancels an eBay order whose every line is a dropship listing", async () => {
    const candidate = makeCandidate({ platform: "ebay", onlyDropshipLines: true });
    const repository = new FakeOrderCancellationRepository([candidate]);
    const marketplaceCancellation = new FakeMarketplaceCancellationProvider({
      status: "cancelled",
      externalCancellationId: "cancel-3",
      rawResult: { provider: "ebay" },
    });
    const service = new DropshipOrderCancellationService({
      repository,
      marketplaceCancellation,
      clock: { now: () => now },
      logger: noopLogger,
    });

    const result = await service.processPendingCancellations({ workerId: "worker-1" });

    expect(result).toMatchObject({ succeeded: 1, failed: 0 });
    expect(marketplaceCancellation.lastInput).toMatchObject({ intakeId: 1, platform: "ebay" });
  });

  it("rejects invalid input before repository calls", async () => {
    const repository = new FakeOrderCancellationRepository([]);
    const service = new DropshipOrderCancellationService({
      repository,
      marketplaceCancellation: new FakeMarketplaceCancellationProvider({
        status: "cancelled",
        externalCancellationId: null,
        rawResult: {},
      }),
      clock: { now: () => now },
      logger: noopLogger,
    });

    await expect(service.processPendingCancellations({
      workerId: "",
      limit: 10,
    })).rejects.toMatchObject({ code: "DROPSHIP_ORDER_CANCELLATION_INVALID_INPUT" });
    expect(repository.lastClaimInput).toBeNull();
  });
});

describe("dropship order cancellation helpers", () => {
  it("requires positive proof that the order contains only dropship lines", () => {
    expect(() => assertCancellationCoversOnlyDropshipLines(makeCandidate({ onlyDropshipLines: true }))).not.toThrow();
    expect(() => assertCancellationCoversOnlyDropshipLines(makeCandidate({ onlyDropshipLines: null }))).toThrow();
    expect(() => assertCancellationCoversOnlyDropshipLines(makeCandidate({
      platform: "ebay",
      externalOrderId: "05-12345-67890",
      onlyDropshipLines: false,
    }))).toThrowError(expect.objectContaining({
      code: NON_DROPSHIP_LINES_CANCELLATION_CODE,
      context: { intakeId: 1, storeConnectionId: 22, externalOrderId: "05-12345-67890", retryable: false },
    }));
  });

  it("builds marketplace cancellation requests from claimed candidates", () => {
    expect(buildCancellationRequest(makeCandidate())).toMatchObject({
      intakeId: 1,
      reason: "payment_hold_expired",
      idempotencyKey: deriveOrderCancellationIdempotencyKey(makeCandidate()),
    });
  });

  it("keeps retry cancellation reasons tied to the original intake reason", () => {
    expect(buildCancellationRequest(makeCandidate({
      cancellationStatus: "marketplace_cancellation_retrying",
      rejectionReason: "Payment hold expired before wallet funds were available.",
    }))).toMatchObject({ reason: "payment_hold_expired", idempotencyKey: deriveOrderCancellationIdempotencyKey(makeCandidate()) });
    expect(buildCancellationRequest(makeCandidate({
      cancellationStatus: "marketplace_cancellation_retrying",
      rejectionReason: "Vendor declined",
      authorization: { reason: "order_intake_rejected", rejectionReason: "Vendor declined" },
    }))).toMatchObject({ reason: "order_intake_rejected" });
  });
});

class FakeOrderCancellationRepository implements DropshipOrderCancellationRepository {
  lastClaimInput: Parameters<DropshipOrderCancellationRepository["claimPendingCancellations"]>[0] | null = null;
  successes: Array<Parameters<DropshipOrderCancellationRepository["recordMarketplaceCancellationSuccess"]>[0]> = [];
  failures: Array<Parameters<DropshipOrderCancellationRepository["recordMarketplaceCancellationFailure"]>[0]> = [];

  constructor(private readonly candidates: DropshipOrderCancellationCandidate[]) {}

  async claimPendingCancellations(
    input: Parameters<DropshipOrderCancellationRepository["claimPendingCancellations"]>[0],
  ): Promise<DropshipOrderCancellationCandidate[]> {
    this.lastClaimInput = input;
    return this.candidates;
  }

  async isDispatchAuthorized(): Promise<boolean> { return true; }

  async recordMarketplaceCancellationSuccess(
    input: Parameters<DropshipOrderCancellationRepository["recordMarketplaceCancellationSuccess"]>[0],
  ): Promise<boolean> {
    this.successes.push(input);
    return true;
  }

  async recordMarketplaceCancellationFailure(
    input: Parameters<DropshipOrderCancellationRepository["recordMarketplaceCancellationFailure"]>[0],
  ): Promise<boolean> {
    this.failures.push(input);
    return true;
  }
}

class FakeMarketplaceCancellationProvider implements DropshipMarketplaceOrderCancellationProvider {
  lastInput: DropshipMarketplaceOrderCancellationRequest | null = null;

  constructor(private readonly result: DropshipMarketplaceOrderCancellationResult | Error) {}

  async cancelOrder(
    input: DropshipMarketplaceOrderCancellationRequest,
  ): Promise<DropshipMarketplaceOrderCancellationResult> {
    this.lastInput = input;
    if (this.result instanceof Error) {
      throw this.result;
    }
    return this.result;
  }
}

function makeCandidate(
  overrides: Partial<DropshipOrderCancellationCandidate> = {},
): DropshipOrderCancellationCandidate {
  return {
    intakeId: 1,
    attemptCount: 1,
    vendorId: 10,
    storeConnectionId: 22,
    platform: "shopify",
    externalOrderId: "1234567890",
    externalOrderNumber: "1001",
    sourceOrderId: null,
    orderedAt: "2026-05-02T17:55:00.000Z",
    rejectionReason: "Payment hold expired before wallet funds were available.",
    cancellationStatus: "payment_hold_expired",
    authorization: { reason: "payment_hold_expired", rejectionReason: "Payment hold expired before wallet funds were available." },
    onlyDropshipLines: true,
    ...overrides,
  };
}

function captureLogger(logs: DropshipLogEvent[]) {
  return {
    info: (event: DropshipLogEvent) => logs.push(event),
    warn: (event: DropshipLogEvent) => logs.push(event),
    error: (event: DropshipLogEvent) => logs.push(event),
  };
}

const noopLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
