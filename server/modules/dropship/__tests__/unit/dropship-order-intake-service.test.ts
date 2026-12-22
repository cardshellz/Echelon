import { beforeEach, describe, expect, it } from "vitest";
import { DropshipError } from "../../domain/errors";
import type {
  DropshipLogEvent,
  DropshipNotificationSenderInput,
} from "../../application/dropship-ports";
import {
  cancellationStatusForOrderIntakeEligibility,
  DropshipOrderIntakeService,
  evaluateDropshipOrderIntakeEligibility,
  hashDropshipOrderIntakePayload,
  protectRecoveredOrder,
  revalidateOrderIntakeEligibility,
  type DropshipOrderIntakeRecord,
  type DropshipOrderIntakeRepository,
  type DropshipOrderIntakeRepositoryInput,
  type DropshipOrderIntakeRepositoryResult,
  type DropshipOrderIntakeStoreContext,
  type RecordDropshipOrderIntakeInput,
} from "../../application/dropship-order-intake-service";

const now = new Date("2026-05-01T22:30:00.000Z");
const shopifyGrant = {
  shopDomain: "vendor.myshopify.com",
  externalAccountId: "123",
  accessTokenRef: "private-grant-reference",
  partnerDevelopment: false,
};

describe("DropshipOrderIntakeService", () => {
  let repository: FakeOrderIntakeRepository;
  let notificationSender: FakeNotificationSender;
  let logs: DropshipLogEvent[];
  let service: DropshipOrderIntakeService;

  beforeEach(() => {
    repository = new FakeOrderIntakeRepository();
    notificationSender = new FakeNotificationSender();
    logs = [];
    service = new DropshipOrderIntakeService({
      repository,
      notificationSender,
      clock: { now: () => now },
      logger: {
        info: (event) => logs.push(event),
        warn: (event) => logs.push(event),
        error: (event) => logs.push(event),
      },
    });
  });

  it("records a connected marketplace order into received intake", async () => {
    const result = await service.recordMarketplaceOrder(makeInput(), shopifyGrant);

    expect(result.action).toBe("created");
    expect(result.intake).toMatchObject({
      vendorId: 10,
      storeConnectionId: 22,
      platform: "shopify",
      externalOrderId: "gid://shopify/Order/1001",
      status: "received",
      rejectionReason: null,
    });
    expect(repository.lastRecordInput?.payloadHash).toHaveLength(64);
    expect(repository.lastRecordInput?.shopifyGrant).toEqual(shopifyGrant);
    expect(JSON.stringify([logs, notificationSender.sent, result])).not.toContain(shopifyGrant.accessTokenRef);
    expect(notificationSender.sent[0]).toMatchObject({
      vendorId: 10,
      eventType: "dropship_order_received",
      critical: false,
      idempotencyKey: "order-intake:1:received",
    });
    expect(logs[0]).toMatchObject({
      code: "DROPSHIP_ORDER_INTAKE_RECORDED",
      context: { action: "created", status: "received" },
    });
  });

  it("refuses Shopify intake without separate grant evidence even if the payload contains it", async () => {
    await expect(service.recordMarketplaceOrder(makeInput({ rawPayload: { shopifyGrant } })))
      .rejects.toMatchObject({ code: "DROPSHIP_SHOPIFY_INTAKE_GRANT_CHANGED" });
    expect(repository.lastRecordInput).toBeNull();
  });

  it("keeps payload hashing stable regardless of raw object key order", () => {
    const left = hashDropshipOrderIntakePayload({
      rawPayload: { b: 2, a: { z: true, y: false } },
      normalizedPayload: makeInput().normalizedPayload,
    });
    const right = hashDropshipOrderIntakePayload({
      rawPayload: { a: { y: false, z: true }, b: 2 },
      normalizedPayload: makeInput().normalizedPayload,
    });

    expect(left).toBe(right);
  });

  it("receives an order for a vendor paused for funding, so it can wait under the payment hold", async () => {
    repository.context = { ...repository.context, vendorStatus: "paused", vendorStandingReason: "card_declined" };

    const result = await service.recordMarketplaceOrder(makeInput(), shopifyGrant);

    expect(result.intake.status).toBe("received");
    expect(repository.lastRecordInput).toMatchObject({ status: "received", cancellationStatus: null, rejectionReason: null });
    expect(notificationSender.sent.map((sent) => sent.eventType)).not.toContain("dropship_order_intake_rejected");
  });

  it("still rejects an operator pause or lapsed vendor at intake", () => {
    expect(evaluateDropshipOrderIntakeEligibility(makeContext({ vendorStatus: "paused", vendorStandingReason: "funding_returned" })))
      .toEqual({ status: "received", rejectionReason: null, rejectionBasis: null });
    for (const context of [
      { vendorStatus: "paused", vendorStandingReason: "operator" },
      { vendorStatus: "paused", vendorStandingReason: null },
      { vendorStatus: "lapsed", vendorStandingReason: null },
    ]) {
      expect(evaluateDropshipOrderIntakeEligibility(makeContext(context))).toEqual({
        status: "rejected",
        rejectionBasis: "vendor_status",
        rejectionReason: `Vendor status ${context.vendorStatus} does not allow new dropship order intake.`,
      });
    }
  });

  it.each(["needs_reauth", "disconnected", "refresh_failed", "grace_period", "paused", "unknown"] as const)("holds %s store orders for review without queuing cancellation", async (storeStatus) => {
    repository.context = {
      ...repository.context,
      storeStatus,
    };

    const result = await service.recordMarketplaceOrder(makeInput(), shopifyGrant);

    expect(result.intake.status).toBe("rejected");
    expect(result.intake.rejectionReason).toContain(storeStatus);
    expect(result.intake.cancellationStatus).toBe("store_recovery_review");
    expect(repository.lastRecordInput).toMatchObject({
      status: "rejected",
      cancellationStatus: "store_recovery_review",
      rejectionBasis: "store_unavailable",
    });
    expect(notificationSender.sent[0]).toMatchObject({
      eventType: "dropship_order_intake_rejected",
      critical: true,
      idempotencyKey: "order-intake:1:rejected",
    });
  });

  it("persists and notifies an onboarding sale for review without authorizing cancellation", async () => {
    repository.context = makeContext({ vendorStatus: "onboarding" });
    const result = await service.recordMarketplaceOrder(makeInput(), shopifyGrant);
    expect(result.intake).toMatchObject({ status: "rejected", cancellationStatus: "store_recovery_review" });
    expect(repository.lastRecordInput?.rejectionBasis).toBe("order_recovery");
    expect(notificationSender.sent[0]).toMatchObject({ eventType: "dropship_order_intake_rejected", critical: true });
  });

  it.each([
    [undefined, true], ["2026-05-01T19:00:00.000Z", true], ["2026-05-01T20:00:00.000Z", true],
    ["2026-05-01T20:00:00.001Z", false], ["2026-05-01T23:00:00.000Z", true],
  ] as const)("checks the sale time %s against the latest recovery before a vendor rejection", (orderedAt, hold) => {
    const input: DropshipOrderIntakeRepositoryInput = {
      ...makeInput(), normalizedPayload: { ...makeInput().normalizedPayload, orderedAt },
      status: "rejected", rejectionBasis: "vendor_status", cancellationStatus: "order_intake_rejected",
      payloadHash: "fixture", receivedAt: now, rejectionReason: "Suspended",
    };
    const decision = protectRecoveredOrder(input, "suspended", new Date("2026-05-01T20:00:00.000Z"));
    if (hold) expect(decision).toMatchObject({ rejectionBasis: "order_recovery", cancellationStatus: "store_recovery_review" });
    else expect(decision).toBe(input);
  });

  it("records connected but non-launch-ready store orders as rejected intake", async () => {
    repository.context = {
      ...repository.context,
      storeLaunchReady: false,
    };

    const result = await service.recordMarketplaceOrder(makeInput(), shopifyGrant);

    expect(result.intake.status).toBe("rejected");
    expect(result.intake.rejectionReason).toBe("Store connection is not launch-ready for dropship order intake.");
    expect(result.intake.cancellationStatus).toBe("store_recovery_review");
    expect(notificationSender.sent[0]).toMatchObject({
      eventType: "dropship_order_intake_rejected",
      critical: true,
    });
  });

  it("rejects platform mismatches before writing intake", async () => {
    repository.context = {
      ...repository.context,
      platform: "ebay",
    };

    await expect(service.recordMarketplaceOrder(makeInput(), shopifyGrant)).rejects.toMatchObject({
      code: "DROPSHIP_ORDER_STORE_PLATFORM_MISMATCH",
    });
    expect(repository.records).toHaveLength(0);
  });

  it("replays duplicate marketplace deliveries when payload hash matches", async () => {
    const first = await service.recordMarketplaceOrder(makeInput(), shopifyGrant);
    const replay = await service.recordMarketplaceOrder(makeInput(), shopifyGrant);

    expect(first.action).toBe("created");
    expect(replay.action).toBe("replayed");
    expect(replay.intake.intakeId).toBe(first.intake.intakeId);
    expect(repository.records).toHaveLength(1);
    expect(notificationSender.sent).toHaveLength(1);
  });

  it("blocks payload changes after intake is accepted", async () => {
    const first = await service.recordMarketplaceOrder(makeInput(), shopifyGrant);
    repository.records[0] = {
      ...first.intake,
      status: "accepted",
      acceptedAt: now,
    };

    await expect(service.recordMarketplaceOrder(makeInput({
      rawPayload: { order: { id: "1001", updated: true } },
    }), shopifyGrant)).rejects.toMatchObject({
      code: "DROPSHIP_ORDER_INTAKE_IMMUTABLE_PAYLOAD_CHANGE",
    });
  });
});

describe("dropship order intake eligibility", () => {
  it.each([
    { ...shopifyGrant, partnerDevelopment: true },
    { shopDomain: shopifyGrant.shopDomain, externalAccountId: null, accessTokenRef: null },
  ])("retains unchanged sandbox and legacy grant decisions", grant => {
    const admission: DropshipOrderIntakeRepositoryInput = {
      ...makeInput(), shopifyGrant: grant, status: "received", rejectionReason: null,
      cancellationStatus: null, payloadHash: "fixture", receivedAt: now,
    };
    expect(revalidateOrderIntakeEligibility(admission, makeContext({ shopifyGrant: { ...grant } }))).toBe(admission);
  });

  it("allows only active vendors, active entitlements, and launch-ready stores", () => {
    expect(evaluateDropshipOrderIntakeEligibility(makeContext())).toEqual({
      rejectionBasis: null,
      status: "received",
      rejectionReason: null,
    });
    expect(evaluateDropshipOrderIntakeEligibility({
      ...makeContext(),
      entitlementStatus: "lapsed",
    })).toMatchObject({ status: "rejected" });
    expect(evaluateDropshipOrderIntakeEligibility({
      ...makeContext(),
      storeStatus: "grace_period",
    })).toMatchObject({ status: "rejected" });
    expect(evaluateDropshipOrderIntakeEligibility({
      ...makeContext(),
      storeLaunchReady: false,
    })).toMatchObject({ status: "rejected" });
  });

  it("holds stale admission decisions in both directions without authorizing cancellation", () => {
    const received: DropshipOrderIntakeRepositoryInput = {
      ...makeInput(), shopifyGrant, status: "received", rejectionReason: null, rejectionBasis: null,
      cancellationStatus: null, payloadHash: "fixture", receivedAt: now,
    };
    const held = { status: "rejected", rejectionBasis: "eligibility_changed", cancellationStatus: "store_recovery_review" };
    expect(revalidateOrderIntakeEligibility(received, makeContext())).toEqual(received);
    for (const change of [{ storeStatus: "grace_period" }, { storeLaunchReady: false },
      { vendorStatus: "suspended" }, { entitlementStatus: "lapsed" }]) {
      const current = makeContext(change);
      expect(revalidateOrderIntakeEligibility(received, current)).toMatchObject(held);
      const rejected = evaluateDropshipOrderIntakeEligibility(current);
      const previous = { ...received, ...rejected,
        cancellationStatus: cancellationStatusForOrderIntakeEligibility(rejected.status, rejected.rejectionBasis) };
      expect(revalidateOrderIntakeEligibility(previous, current)).toEqual(previous);
      expect(revalidateOrderIntakeEligibility(previous, makeContext())).toMatchObject(held);
    }
    expect(revalidateOrderIntakeEligibility({ ...received, cancellationStatus: "order_intake_rejected" }, makeContext()))
      .toMatchObject(held);
  });

  it("refuses missing or mismatched store identity before persisting intake", () => {
    const admission: DropshipOrderIntakeRepositoryInput = {
      ...makeInput(), status: "received", rejectionReason: null, cancellationStatus: null, payloadHash: "fixture", receivedAt: now,
    };
    for (const context of [null, makeContext({ vendorId: 11 }), makeContext({ storeConnectionId: 23 }), makeContext({ platform: "ebay" })]) {
      expect(() => revalidateOrderIntakeEligibility(admission, context))
        .toThrowError(expect.objectContaining({ code: "DROPSHIP_ORDER_INTAKE_STORE_CHANGED" }));
    }
  });

  it("requires a non-connection admission decision before queuing cancellation", () => {
    for (const basis of ["vendor_status", "entitlement"] as const) {
      expect(cancellationStatusForOrderIntakeEligibility("rejected", basis)).toBe("order_intake_rejected");
    }
    expect(evaluateDropshipOrderIntakeEligibility(makeContext({ vendorStatus: "paused", storeStatus: "disconnected" })))
      .toMatchObject({ rejectionBasis: "store_unavailable" });
    expect(cancellationStatusForOrderIntakeEligibility("received")).toBeNull();
    expect(cancellationStatusForOrderIntakeEligibility("rejected")).toBe("store_recovery_review");
  });
});

class FakeOrderIntakeRepository implements DropshipOrderIntakeRepository {
  context: DropshipOrderIntakeStoreContext = makeContext();
  records: DropshipOrderIntakeRecord[] = [];
  lastRecordInput: DropshipOrderIntakeRepositoryInput | null = null;

  async loadStoreContext(): Promise<DropshipOrderIntakeStoreContext | null> {
    return this.context;
  }

  async recordMarketplaceIntake(
    input: DropshipOrderIntakeRepositoryInput,
  ): Promise<DropshipOrderIntakeRepositoryResult> {
    this.lastRecordInput = input;
    const existingIndex = this.records.findIndex((record) => {
      return record.storeConnectionId === input.storeConnectionId
        && record.externalOrderId === input.externalOrderId;
    });
    if (existingIndex >= 0) {
      const existing = this.records[existingIndex];
      if (existing.payloadHash === input.payloadHash) {
        return { intake: existing, action: "replayed" };
      }
      if (["accepted", "cancelled", "rejected"].includes(existing.status)) {
        throw new DropshipError(
          "DROPSHIP_ORDER_INTAKE_IMMUTABLE_PAYLOAD_CHANGE",
          "Payload changed after immutable status.",
        );
      }
      const updated = makeRecord(input, existing.intakeId);
      this.records[existingIndex] = updated;
      return { intake: updated, action: "updated" };
    }
    const record = makeRecord(input, this.records.length + 1);
    this.records.push(record);
    return { intake: record, action: "created" };
  }
}

class FakeNotificationSender {
  sent: DropshipNotificationSenderInput[] = [];

  async send(input: DropshipNotificationSenderInput): Promise<void> {
    this.sent.push(input);
  }
}

function makeInput(
  overrides: Partial<RecordDropshipOrderIntakeInput> = {},
): RecordDropshipOrderIntakeInput {
  return {
    vendorId: 10,
    storeConnectionId: 22,
    platform: "shopify",
    externalOrderId: "gid://shopify/Order/1001",
    externalOrderNumber: "1001",
    rawPayload: { order: { id: "1001" } },
    normalizedPayload: {
      lines: [
        {
          externalLineItemId: "line-1",
          sku: "SKU-101",
          productVariantId: 101,
          quantity: 2,
          unitRetailPriceCents: 1299,
          title: "Toploader",
        },
      ],
      shipTo: {
        name: "Card Buyer",
        address1: "1 Main St",
        city: "New York",
        region: "NY",
        postalCode: "10001",
        country: "US",
      },
      totals: {
        retailSubtotalCents: 2598,
        shippingPaidCents: 500,
        taxCents: 0,
        discountCents: 0,
        grandTotalCents: 3098,
        currency: "USD",
      },
      orderedAt: "2026-05-01T20:00:00.000Z",
      marketplaceStatus: "paid",
    },
    idempotencyKey: "intake-shopify-1001",
    ...overrides,
  };
}

function makeContext(overrides: Partial<DropshipOrderIntakeStoreContext> = {}): DropshipOrderIntakeStoreContext {
  return {
    vendorId: 10,
    vendorStatus: "active",
    vendorStandingReason: null,
    entitlementStatus: "active",
    storeConnectionId: 22,
    storeStatus: "connected",
    storeLaunchReady: true,
    platform: "shopify",
    shopifyGrant,
    ...overrides,
  };
}

function makeRecord(
  input: DropshipOrderIntakeRepositoryInput,
  intakeId: number,
): DropshipOrderIntakeRecord {
  return {
    intakeId,
    channelId: 7,
    vendorId: input.vendorId,
    storeConnectionId: input.storeConnectionId,
    platform: input.platform,
    externalOrderId: input.externalOrderId,
    externalOrderNumber: input.externalOrderNumber ?? null,
    sourceOrderId: input.sourceOrderId ?? null,
    status: input.status,
    paymentHoldExpiresAt: null,
    rejectionReason: input.rejectionReason,
    cancellationStatus: input.cancellationStatus,
    rawPayload: input.rawPayload,
    normalizedPayload: input.normalizedPayload,
    payloadHash: input.payloadHash,
    omsOrderId: null,
    receivedAt: input.receivedAt,
    acceptedAt: null,
    updatedAt: input.receivedAt,
  };
}
