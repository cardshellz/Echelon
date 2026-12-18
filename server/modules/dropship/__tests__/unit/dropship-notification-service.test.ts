import { describe, expect, it } from "vitest";
import type { DropshipLogEvent } from "../../application/dropship-ports";
import {
  DROPSHIP_LAUNCH_NOTIFICATION_PREFERENCES,
  DropshipNotificationService,
  type DropshipNotificationEventRecord,
  type DropshipNotificationListResult,
  type DropshipNotificationEmailSender,
  type DropshipNotificationPreferenceRecord,
  type DropshipNotificationRepository,
  type DropshipNotificationSendResult,
  type DropshipNotificationVendorContact,
  type RecordDropshipNotificationEventsRepositoryInput,
  type UpsertDropshipNotificationPreferenceRepositoryInput,
} from "../../application/dropship-notification-service";
import {
  DROPSHIP_NOTIFICATION_EVENTS,
  DROPSHIP_NOTIFICATION_EVENT_TYPES,
} from "../../application/dropship-notification-events";
import type {
  DropshipProvisionVendorRepositoryResult,
  DropshipProvisionedVendorProfile,
  DropshipVendorProvisioningService,
} from "../../application/dropship-vendor-provisioning-service";

const now = new Date("2026-05-02T18:00:00.000Z");

describe("DropshipNotificationService", () => {
  it("keeps launch notification preferences aligned with the event registry", () => {
    const preferenceEventTypes = DROPSHIP_LAUNCH_NOTIFICATION_PREFERENCES.map((preference) => preference.eventType);

    expect(new Set(DROPSHIP_NOTIFICATION_EVENT_TYPES).size).toBe(DROPSHIP_NOTIFICATION_EVENT_TYPES.length);
    expect(new Set(preferenceEventTypes).size).toBe(preferenceEventTypes.length);
    expect([...preferenceEventTypes].sort()).toEqual([...DROPSHIP_NOTIFICATION_EVENT_TYPES].sort());
  });

  it("lists launch notification preferences before any notification events exist", async () => {
    const repository = new FakeNotificationRepository();
    const service = makeService(repository, new FakeEmailSender(), []);

    const preferences = await service.listPreferencesForMember("member-1");

    expect(preferences).toHaveLength(DROPSHIP_LAUNCH_NOTIFICATION_PREFERENCES.length);
    expect(preferences.map((preference) => preference.eventType)).toContain(DROPSHIP_NOTIFICATION_EVENTS.ENTITLEMENT_BLOCKED);
    expect(preferences.map((preference) => preference.eventType)).toContain(DROPSHIP_NOTIFICATION_EVENTS.ORDER_RECEIVED);
    expect(preferences.map((preference) => preference.eventType)).toContain(DROPSHIP_NOTIFICATION_EVENTS.STORE_NEEDS_REAUTH);
    expect(preferences.map((preference) => preference.eventType)).toContain(DROPSHIP_NOTIFICATION_EVENTS.TRACKING_PUSH_FAILED);
    expect(preferences.find((preference) => preference.eventType === DROPSHIP_NOTIFICATION_EVENTS.ORDER_REJECTED)).toMatchObject({
      vendorId: 10,
      critical: true,
      emailEnabled: true,
      inAppEnabled: true,
      smsEnabled: false,
      webhookEnabled: false,
    });
    expect(preferences.find(
      (preference) => preference.eventType === DROPSHIP_NOTIFICATION_EVENTS.ORDER_REJECTED,
    )?.notificationPreferenceId).toBeLessThan(0);
    expect(preferences.find((preference) => preference.eventType === DROPSHIP_NOTIFICATION_EVENTS.STORE_NEEDS_REAUTH)).toMatchObject({
      critical: true,
      emailEnabled: true,
      inAppEnabled: true,
    });
    expect(preferences.find((preference) => preference.eventType === DROPSHIP_NOTIFICATION_EVENTS.TRACKING_PUSH_FAILED)).toMatchObject({
      critical: false,
      emailEnabled: true,
      inAppEnabled: true,
    });
  });

  it("merges saved notification preferences with launch defaults", async () => {
    const repository = new FakeNotificationRepository();
    repository.preferences = [
      makePreference({
        notificationPreferenceId: 25,
        eventType: "dropship_order_received",
        critical: false,
        emailEnabled: false,
        inAppEnabled: true,
      }),
      makePreference({
        notificationPreferenceId: 26,
        eventType: "custom_price_warning",
        critical: false,
        emailEnabled: false,
        inAppEnabled: true,
      }),
    ];
    const service = makeService(repository, new FakeEmailSender(), []);

    const preferences = await service.listPreferencesForMember("member-1");

    expect(preferences.find((preference) => preference.eventType === "dropship_order_received")).toMatchObject({
      notificationPreferenceId: 25,
      emailEnabled: false,
    });
    expect(preferences.find((preference) => preference.eventType === "custom_price_warning")).toMatchObject({
      notificationPreferenceId: 26,
      emailEnabled: false,
    });
  });

  it("keeps an outage status in-app and never resubmits pending email on replay", async () => {
    const repository = new FakeNotificationRepository();
    const emailSender = new FakeEmailSender();
    const service = makeService(repository, emailSender, []);
    await service.send({
      vendorId: 10, eventType: DROPSHIP_NOTIFICATION_EVENTS.ORDER_INTAKE_DEGRADED, channels: ["in_app"],
      title: "Delayed", critical: true, idempotencyKey: "order-intake-health:22:1000:in_app:delayed",
    });
    expect(repository.lastSend?.channels).toEqual(["in_app"]);
    expect(repository.lastSend?.critical).toBe(true);
    repository.send = async () => ({
      events: [makeEvent({ channel: "email", status: "pending" })], idempotentReplay: true,
    });
    await service.send({
      vendorId: 10, eventType: DROPSHIP_NOTIFICATION_EVENTS.ORDER_INTAKE_STOPPED, channels: ["email"],
      title: "Delayed", critical: true, idempotencyKey: "order-intake-health:22:1000:email:delayed",
    });
    expect(emailSender.sent).toHaveLength(0);
  });

  it("keeps critical notifications on email and in-app channels", async () => {
    const repository = new FakeNotificationRepository();
    const emailSender = new FakeEmailSender();
    const logs: DropshipLogEvent[] = [];
    const service = makeService(repository, emailSender, logs);

    const result = await service.send({
      vendorId: 10,
      eventType: "return_credited",
      channels: ["email"],
      critical: true,
      title: "Return credited",
      message: "RMA-1 was credited.",
      payload: { rmaId: 1 },
      idempotencyKey: "notification-return-credited-1",
    });

    expect(repository.lastSend?.channels).toEqual(["email", "in_app"]);
    expect(result.events.map((event) => event.channel)).toEqual(["email", "in_app"]);
    expect(result.events.find((event) => event.channel === "email")?.status).toBe("delivered");
    expect(emailSender.sent).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      code: "DROPSHIP_NOTIFICATION_RECORDED",
      context: { critical: true, eventType: "return_credited" },
    });
  });

  it("forces launch-critical event types to critical delivery", async () => {
    const repository = new FakeNotificationRepository();
    const service = makeService(repository, new FakeEmailSender(), []);

    await service.send({
      vendorId: 10,
      eventType: "dropship_store_needs_reauth",
      channels: ["email"],
      critical: false,
      title: "Store needs reauthorization",
      message: "Reconnect the store.",
      payload: { storeConnectionId: 22 },
      idempotencyKey: "notification-store-needs-reauth-22",
    });

    expect(repository.lastSend).toMatchObject({
      eventType: "dropship_store_needs_reauth",
      critical: true,
      channels: ["email", "in_app"],
    });
  });

  it("keeps retryable tracking push failures configurable while allowing explicit critical escalation", async () => {
    const repository = new FakeNotificationRepository();
    const service = makeService(repository, new FakeEmailSender(), []);

    await service.send({
      vendorId: 10,
      eventType: "dropship_tracking_push_failed",
      channels: ["email"],
      critical: false,
      title: "Tracking push retrying",
      message: "Tracking push will retry.",
      payload: { pushId: 44, retryable: true },
      idempotencyKey: "notification-tracking-push-failed-retryable-44",
    });

    expect(repository.lastSend).toMatchObject({
      eventType: "dropship_tracking_push_failed",
      critical: false,
      channels: ["email"],
    });

    await service.send({
      vendorId: 10,
      eventType: "dropship_tracking_push_failed",
      channels: ["email"],
      critical: true,
      title: "Tracking push failed",
      message: "Tracking push cannot continue.",
      payload: { pushId: 45, retryable: false },
      idempotencyKey: "notification-tracking-push-failed-terminal-45",
    });

    expect(repository.lastSend).toMatchObject({
      eventType: "dropship_tracking_push_failed",
      critical: true,
      channels: ["email", "in_app"],
    });
  });

  it("rejects Phase 2 notification channels in preferences", async () => {
    const service = makeService(new FakeNotificationRepository(), new FakeEmailSender(), []);

    await expect(service.updatePreference({
      vendorId: 10,
      eventType: "order_failed",
      smsEnabled: true,
    })).rejects.toMatchObject({ code: "DROPSHIP_NOTIFICATION_CHANNEL_UNSUPPORTED" });
  });

  it("rejects muting email or in-app for critical notification preferences", async () => {
    const service = makeService(new FakeNotificationRepository(), new FakeEmailSender(), []);

    await expect(service.updatePreference({
      vendorId: 10,
      eventType: "return_credited",
      critical: true,
      emailEnabled: false,
      inAppEnabled: true,
    })).rejects.toMatchObject({ code: "DROPSHIP_NOTIFICATION_CRITICAL_MUTE_REJECTED" });
  });

  it("registers the listing end failure as a critical event that cannot be muted (PLAN-C v4.1 §5.7)", async () => {
    expect(DROPSHIP_NOTIFICATION_EVENTS.LISTING_END_FAILED).toBe("dropship_listing_end_failed");
    expect(DROPSHIP_LAUNCH_NOTIFICATION_PREFERENCES.filter((preference) => preference.eventType === DROPSHIP_NOTIFICATION_EVENTS.LISTING_END_FAILED))
      .toEqual([{ eventType: "dropship_listing_end_failed", critical: true }]);
    const service = makeService(new FakeNotificationRepository(), new FakeEmailSender(), []);
    await expect(service.updatePreference({
      vendorId: 10, eventType: DROPSHIP_NOTIFICATION_EVENTS.LISTING_END_FAILED, emailEnabled: false, inAppEnabled: false,
    })).rejects.toMatchObject({ code: "DROPSHIP_NOTIFICATION_CRITICAL_MUTE_REJECTED" });
  });

  it("registers the new-items and conversion notices as mutable, non-critical events (PLAN-B v4.1 §11.3, V41)", async () => {
    expect(DROPSHIP_NOTIFICATION_EVENTS.CATALOG_NEW_ITEMS).toBe("dropship_catalog_new_items");
    expect(DROPSHIP_NOTIFICATION_EVENTS.SELECTION_RULES_CONVERTED).toBe("dropship_selection_rules_converted");
    for (const eventType of [DROPSHIP_NOTIFICATION_EVENTS.CATALOG_NEW_ITEMS, DROPSHIP_NOTIFICATION_EVENTS.SELECTION_RULES_CONVERTED]) {
      expect(DROPSHIP_LAUNCH_NOTIFICATION_PREFERENCES.filter((preference) => preference.eventType === eventType))
        .toEqual([{ eventType, critical: false }]);
    }
    const repository = new FakeNotificationRepository();
    const service = makeService(repository, new FakeEmailSender(), []);
    // A vendor may mute the new-items email (not critical, so the mute is accepted).
    await expect(service.updatePreference({
      vendorId: 10, eventType: DROPSHIP_NOTIFICATION_EVENTS.CATALOG_NEW_ITEMS, emailEnabled: false, inAppEnabled: false,
    })).resolves.toMatchObject({ critical: false, emailEnabled: false, inAppEnabled: false });
    await service.send({
      vendorId: 10, eventType: DROPSHIP_NOTIFICATION_EVENTS.SELECTION_RULES_CONVERTED, critical: false,
      title: "Your automatic choices were turned into items", message: "m", payload: {}, idempotencyKey: "selection-rules-converted:10",
    });
    expect(repository.lastSend).toMatchObject({ critical: false, channels: ["email", "in_app"] });
  });

  it("looks the events of one key up without sending, and validates the lookup (§11.3, FIDELITY-2)", async () => {
    const repository = new FakeNotificationRepository();
    const stored = makeEvent({ idempotencyKey: "catalog-new-items:10:2026-05-02", payload: { throughArrivalId: 7 } });
    repository.storedByKey.set("10 catalog-new-items:10:2026-05-02", [stored]);
    const emailSender = new FakeEmailSender();
    const service = makeService(repository, emailSender, []);

    await expect(service.listEventsByKey({ vendorId: 10, idempotencyKey: "catalog-new-items:10:2026-05-02" })).resolves.toEqual([stored]);
    await expect(service.listEventsByKey({ vendorId: 10, idempotencyKey: "catalog-new-items:10:2026-05-03" })).resolves.toEqual([]);
    expect(repository.lookups).toEqual([
      { vendorId: 10, idempotencyKey: "catalog-new-items:10:2026-05-02" },
      { vendorId: 10, idempotencyKey: "catalog-new-items:10:2026-05-03" },
    ]);
    expect(repository.lastSend).toBeNull();
    expect(emailSender.sent).toEqual([]);
    for (const invalid of [{ vendorId: 0, idempotencyKey: "catalog-new-items:10:x" }, { vendorId: 10, idempotencyKey: "short" },
      { vendorId: 10, idempotencyKey: "catalog-new-items:10:x", extra: true }]) {
      await expect(service.listEventsByKey(invalid)).rejects.toMatchObject({ code: "DROPSHIP_NOTIFICATION_INVALID_LOOKUP" });
    }
    expect(repository.lookups).toHaveLength(2);
  });

  it("rejects muting catalog-critical preferences even when critical is omitted", async () => {
    const service = makeService(new FakeNotificationRepository(), new FakeEmailSender(), []);

    await expect(service.updatePreference({
      vendorId: 10,
      eventType: "dropship_order_rejected",
      emailEnabled: false,
      inAppEnabled: true,
    })).rejects.toMatchObject({ code: "DROPSHIP_NOTIFICATION_CRITICAL_MUTE_REJECTED" });
  });
});

class FakeNotificationRepository implements DropshipNotificationRepository {
  lastSend: RecordDropshipNotificationEventsRepositoryInput | null = null;
  storedByKey = new Map<string, DropshipNotificationEventRecord[]>();
  lookups: Array<{ vendorId: number; idempotencyKey: string }> = [];
  preferences: DropshipNotificationPreferenceRecord[] = [];
  contact: DropshipNotificationVendorContact = { vendorId: 10, email: "vendor@cardshellz.test" };

  async send(input: RecordDropshipNotificationEventsRepositoryInput): Promise<DropshipNotificationSendResult> {
    this.lastSend = input;
    return {
      events: input.channels.map((channel, index) => makeEvent({
        notificationEventId: index + 1,
        channel,
        eventType: input.eventType,
        critical: input.critical,
        title: input.title,
        message: input.message ?? null,
        payload: input.payload,
        status: channel === "email" ? "pending" : "delivered",
        deliveredAt: channel === "in_app" ? input.now : null,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
      })),
      idempotentReplay: false,
    };
  }

  async listEvents(): Promise<DropshipNotificationListResult> {
    return { items: [], total: 0, page: 1, limit: 50, unreadOnly: false };
  }

  async listEventsByKey(input: { vendorId: number; idempotencyKey: string }): Promise<DropshipNotificationEventRecord[]> {
    this.lookups.push(input);
    return this.storedByKey.get(`${input.vendorId} ${input.idempotencyKey}`) ?? [];
  }

  async getVendorContact(): Promise<DropshipNotificationVendorContact> {
    return this.contact;
  }

  async updateEmailDelivery(input: Parameters<DropshipNotificationRepository["updateEmailDelivery"]>[0]): Promise<DropshipNotificationEventRecord> {
    return makeEvent({
      notificationEventId: input.notificationEventId,
      vendorId: input.vendorId,
      channel: "email",
      status: input.status,
      deliveredAt: input.deliveredAt,
    });
  }

  async markRead(): Promise<DropshipNotificationEventRecord> {
    return makeEvent();
  }

  async listPreferences(): Promise<DropshipNotificationPreferenceRecord[]> {
    return this.preferences;
  }

  async upsertPreference(
    input: UpsertDropshipNotificationPreferenceRepositoryInput,
  ): Promise<DropshipNotificationPreferenceRecord> {
    const preference = makePreference({
      eventType: input.eventType,
      critical: input.critical ?? false,
      emailEnabled: input.critical ? true : input.emailEnabled ?? true,
      inAppEnabled: input.critical ? true : input.inAppEnabled ?? true,
      smsEnabled: input.smsEnabled ?? false,
      webhookEnabled: input.webhookEnabled ?? false,
      updatedAt: input.now,
    });
    this.preferences = [preference];
    return preference;
  }
}

class FakeVendorProvisioningService {
  async provisionForMember(memberId: string): Promise<DropshipProvisionVendorRepositoryResult> {
    return {
      vendor: makeVendor({ memberId }),
      created: false,
      changedFields: [],
    };
  }
}

class FakeEmailSender implements DropshipNotificationEmailSender {
  sent: Array<Parameters<DropshipNotificationEmailSender["send"]>[0]> = [];

  async send(input: Parameters<DropshipNotificationEmailSender["send"]>[0]): Promise<void> {
    this.sent.push(input);
  }
}

function makeService(
  repository: DropshipNotificationRepository,
  emailSender: DropshipNotificationEmailSender,
  logs: DropshipLogEvent[],
): DropshipNotificationService {
  return new DropshipNotificationService({
    vendorProvisioning: new FakeVendorProvisioningService() as unknown as DropshipVendorProvisioningService,
    repository,
    emailSender,
    clock: { now: () => now },
    logger: {
      info: (event) => logs.push(event),
      warn: (event) => logs.push(event),
      error: (event) => logs.push(event),
    },
  });
}

function makeEvent(overrides: Partial<DropshipNotificationEventRecord> = {}): DropshipNotificationEventRecord {
  return {
    notificationEventId: 1,
    vendorId: 10,
    eventType: "return_credited",
    channel: "in_app",
    critical: false,
    title: "Return credited",
    message: null,
    payload: {},
    status: "delivered",
    deliveredAt: now,
    readAt: null,
    idempotencyKey: null,
    requestHash: null,
    createdAt: now,
    ...overrides,
  };
}

function makePreference(overrides: Partial<DropshipNotificationPreferenceRecord> = {}): DropshipNotificationPreferenceRecord {
  return {
    notificationPreferenceId: 1,
    vendorId: 10,
    eventType: "return_credited",
    critical: false,
    emailEnabled: true,
    inAppEnabled: true,
    smsEnabled: false,
    webhookEnabled: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeVendor(overrides: Partial<DropshipProvisionedVendorProfile> = {}): DropshipProvisionedVendorProfile {
  return {
    vendorId: 10,
    memberId: "member-1",
    currentSubscriptionId: "sub-1",
    currentPlanId: "ops",
    businessName: null,
    contactName: null,
    email: "vendor@cardshellz.test",
    phone: null,
    status: "active",
    entitlementStatus: "active",
    entitlementCheckedAt: now,
    membershipGraceEndsAt: null,
    includedStoreConnections: 1,
    standingReason: null,
    pausedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}
