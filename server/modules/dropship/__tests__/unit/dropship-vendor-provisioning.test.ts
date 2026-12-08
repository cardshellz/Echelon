import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type {
  DropshipEntitlementPort,
  DropshipEntitlementSnapshot,
  DropshipLogEvent,
  DropshipNotificationSenderInput,
} from "../../application/dropship-ports";
import {
  DropshipVendorProvisioningService,
  type DropshipActivateVendorRepositoryInput,
  type DropshipCatalogSetupSummary,
  type DropshipProvisionVendorRepositoryInput,
  type DropshipProvisionVendorRepositoryResult,
  type DropshipProvisionedVendorProfile,
  type DropshipStoreConnectionSummary,
  type DropshipVendorProvisioningRepository,
  type DropshipWalletSetupSummary,
} from "../../application/dropship-vendor-provisioning-service";
import { resolveDropshipVendorProvisioningStatus } from "../../domain/vendor-provisioning";
import { PgDropshipVendorProvisioningRepository } from "../../infrastructure/dropship-vendor-provisioning.repository";

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgres://test:test@localhost:5432/test";
});

const now = new Date("2026-05-01T12:00:00.000Z");

describe("dropship vendor provisioning status policy", () => {
  it("keeps active and onboarding vendors active/onboarding while entitlement is valid", () => {
    expect(resolveDropshipVendorProvisioningStatus({
      currentStatus: null,
      entitlementStatus: "active",
    })).toBe("onboarding");
    expect(resolveDropshipVendorProvisioningStatus({
      currentStatus: "active",
      entitlementStatus: "grace",
    })).toBe("active");
  });

  it("moves entitlement failures into explicit lapsed or suspended states", () => {
    expect(resolveDropshipVendorProvisioningStatus({
      currentStatus: "active",
      entitlementStatus: "lapsed",
    })).toBe("lapsed");
    expect(resolveDropshipVendorProvisioningStatus({
      currentStatus: "active",
      entitlementStatus: "not_entitled",
    })).toBe("lapsed");
    expect(resolveDropshipVendorProvisioningStatus({
      currentStatus: "active",
      entitlementStatus: "suspended",
    })).toBe("suspended");
  });

  it("preserves manual closed, paused, and suspended states", () => {
    expect(resolveDropshipVendorProvisioningStatus({
      currentStatus: "closed",
      entitlementStatus: "active",
    })).toBe("closed");
    expect(resolveDropshipVendorProvisioningStatus({
      currentStatus: "paused",
      entitlementStatus: "active",
    })).toBe("paused");
    expect(resolveDropshipVendorProvisioningStatus({
      currentStatus: "suspended",
      entitlementStatus: "active",
    })).toBe("suspended");
  });
});

describe("PgDropshipVendorProvisioningRepository", () => {
  it("maps launch-ready store connection credential counts", async () => {
    const release = vi.fn();
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({
      rows: [{
        active_count: "2",
        connected_count: "2",
        launch_ready_connected_count: "1",
        credential_attention_count: "1",
        needs_attention_count: "0",
        total_count: "2",
      }],
    }));
    const connect = vi.fn(async () => ({ query, release }));
    const repository = new PgDropshipVendorProvisioningRepository({ connect } as unknown as Pool);

    const result = await repository.getStoreConnectionSummary(10);

    expect(String(query.mock.calls[0]?.[0])).toContain("launch_ready_connected_count");
    expect(String(query.mock.calls[0]?.[0])).toContain("setup_status = 'ready'");
    expect(String(query.mock.calls[0]?.[0])).toContain("access_token_ref");
    expect(String(query.mock.calls[0]?.[0])).toContain("refresh_token_ref");
    expect(query.mock.calls[0]?.[1]).toEqual([10]);
    expect(result).toMatchObject({
      activeCount: 2,
      connectedCount: 2,
      launchReadyConnectedCount: 1,
      credentialAttentionCount: 1,
      needsAttentionCount: 0,
      totalCount: 2,
    });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("maps Stripe-ready wallet funding and auto-reload readiness", async () => {
    const release = vi.fn();
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({
      rows: [{
        available_balance_cents: "0",
        pending_balance_cents: "2500",
        active_funding_method_count: "2",
        active_stripe_funding_method_count: "1",
        active_stripe_card_funding_method_count: "1",
        active_usdc_base_funding_method_count: "1",
        auto_reload_enabled: true,
        auto_reload_funding_method_id: 8,
        auto_reload_funding_method_active: true,
        auto_reload_funding_method_ready: true,
        auto_reload_funding_method_is_card: true,
      }],
    }));
    const connect = vi.fn(async () => ({ query, release }));
    const repository = new PgDropshipVendorProvisioningRepository({ connect } as unknown as Pool);

    const result = await repository.getWalletSetupSummary(10);

    expect(String(query.mock.calls[0]?.[0])).toContain("active_stripe_funding_method_count");
    expect(String(query.mock.calls[0]?.[0])).toContain("active_usdc_base_funding_method_count");
    expect(String(query.mock.calls[0]?.[0])).toContain("auto_reload_funding_method_ready");
    // The launch gate reads card-only columns: ACH must not be able to satisfy it.
    expect(String(query.mock.calls[0]?.[0])).toContain("active_stripe_card_funding_method_count");
    expect(String(query.mock.calls[0]?.[0])).toContain("auto_reload_funding_method_is_card");
    expect(query.mock.calls[0]?.[1]).toEqual([10]);
    expect(result).toMatchObject({
      availableBalanceCents: 0,
      pendingBalanceCents: 2500,
      activeFundingMethodCount: 2,
      activeStripeFundingMethodCount: 1,
      activeStripeCardFundingMethodCount: 1,
      activeUsdcBaseFundingMethodCount: 1,
      autoReloadEnabled: true,
      autoReloadFundingMethodId: 8,
      autoReloadFundingMethodActive: true,
      autoReloadFundingMethodReady: true,
      autoReloadFundingMethodIsCard: true,
    });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("counts only currently active include catalog rules and the vendor's picks for onboarding gates", async () => {
    const release = vi.fn();
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({
      rows: [{
        admin_exposure_rule_count: "1",
        vendor_selected_item_count: "3",
      }],
    }));
    const connect = vi.fn(async () => ({ query, release }));
    const repository = new PgDropshipVendorProvisioningRepository({ connect } as unknown as Pool);

    const result = await repository.getCatalogSetupSummary(10);

    const sql = String(query.mock.calls[0]?.[0]);
    expect(sql).toContain("FROM dropship.dropship_catalog_rules");
    expect(sql).toContain("action = 'include'");
    expect(sql).toContain("(starts_at IS NULL OR starts_at <= now())");
    expect(sql).toContain("(ends_at IS NULL OR ends_at > now())");
    // One-time picks (PLAN-B v4.1 §9 row 7): the frozen rules are no longer the vendor's selection.
    expect(sql).toContain("FROM dropship.dropship_vendor_selected_variants");
    expect(sql).not.toContain("dropship.dropship_vendor_selection_rules");
    expect(query.mock.calls[0]?.[1]).toEqual([10]);
    expect(result).toEqual({
      adminExposureRuleCount: 1,
      vendorSelectedItemCount: 3,
      // Kept one release with the same value (V17).
      vendorSelectionRuleCount: 3,
    });
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("DropshipVendorProvisioningService", () => {
  let repository: FakeVendorProvisioningRepository;
  let entitlement: FakeEntitlementPort;
  let notificationSender: FakeNotificationSender;
  let logs: Record<"info" | "warn" | "error", DropshipLogEvent[]>;
  let service: DropshipVendorProvisioningService;

  beforeEach(() => {
    repository = new FakeVendorProvisioningRepository();
    entitlement = new FakeEntitlementPort();
    notificationSender = new FakeNotificationSender();
    logs = { info: [], warn: [], error: [] };
    service = new DropshipVendorProvisioningService({
      entitlement,
      repository,
      notificationSender,
      clock: { now: () => now },
      logger: {
        info: (event) => logs.info.push(event),
        warn: (event) => logs.warn.push(event),
        error: (event) => logs.error.push(event),
      },
    });
  });

  it("provisions a new entitled member into onboarding state", async () => {
    const result = await service.provisionForMember("member-1");

    expect(result.created).toBe(true);
    expect(result.vendor).toMatchObject({
      memberId: "member-1",
      currentSubscriptionId: "sub-1",
      currentPlanId: "ops-plan",
      email: "vendor@cardshellz.test",
      status: "onboarding",
      entitlementStatus: "active",
    });
    expect(repository.lastProvisionInput?.checkedAt).toEqual(now);
    expect(logs.info[0]).toMatchObject({
      code: "DROPSHIP_VENDOR_PROVISIONED",
    });
  });

  it("syncs an existing profile without downgrading an active operational status", async () => {
    repository.vendor = makeVendorProfile({
      status: "active",
      currentPlanId: "old-plan",
      email: "old@cardshellz.test",
    });

    const result = await service.provisionForMember("member-1");

    expect(result.created).toBe(false);
    expect(result.vendor.status).toBe("active");
    expect(result.vendor.currentPlanId).toBe("ops-plan");
    expect(result.vendor.email).toBe("vendor@cardshellz.test");
    expect(result.changedFields).toEqual(["currentPlanId", "email"]);
    expect(logs.info[0]).toMatchObject({
      code: "DROPSHIP_VENDOR_PROFILE_SYNCED",
    });
    expect(notificationSender.sent).toHaveLength(0);
  });

  it("notifies an existing vendor when membership entitlement lapses", async () => {
    repository.vendor = makeVendorProfile({
      status: "active",
      entitlementStatus: "active",
    });
    entitlement.entitlement = {
      ...entitlement.entitlement,
      status: "lapsed",
      reasonCode: "SUBSCRIPTION_NOT_ACTIVE",
    };

    const result = await service.provisionForMember("member-1");

    expect(result.vendor).toMatchObject({
      status: "lapsed",
      entitlementStatus: "lapsed",
    });
    expect(notificationSender.sent[0]).toMatchObject({
      vendorId: 1,
      eventType: "dropship_entitlement_blocked",
      critical: true,
      channels: ["email", "in_app"],
      title: "Your .ops membership has lapsed",
      idempotencyKey: "entitlement-blocked:1:lapsed:sub-1",
      payload: {
        vendorId: 1,
        memberId: "member-1",
        planId: "ops-plan",
        planName: ".ops",
        subscriptionId: "sub-1",
        entitlementStatus: "lapsed",
        reasonCode: "SUBSCRIPTION_NOT_ACTIVE",
        vendorStatus: "lapsed",
        changedFields: ["status", "entitlementStatus"],
        membershipGraceEndsAt: null,
      },
    });
  });

  it("keeps entitlement sync successful when the blocked entitlement notification fails", async () => {
    repository.vendor = makeVendorProfile({
      status: "active",
      entitlementStatus: "active",
    });
    entitlement.entitlement = {
      ...entitlement.entitlement,
      status: "suspended",
      reasonCode: "SUBSCRIPTION_PAUSED",
    };
    notificationSender.error = new Error("email unavailable");

    const result = await service.provisionForMember("member-1");

    expect(result.vendor).toMatchObject({
      status: "suspended",
      entitlementStatus: "suspended",
    });
    expect(notificationSender.sent).toHaveLength(1);
    expect(logs.warn).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "DROPSHIP_ENTITLEMENT_BLOCKED_NOTIFICATION_FAILED",
        context: expect.objectContaining({
          vendorId: 1,
          memberId: "member-1",
          entitlementStatus: "suspended",
          vendorStatus: "suspended",
          error: "email unavailable",
        }),
      }),
    ]));
  });

  it("returns onboarding state with store and catalog setup gates", async () => {
    repository.vendor = makeVendorProfile({
      status: "active",
      includedStoreConnections: 1,
    });
    repository.storeConnectionSummary = {
      activeCount: 0,
      connectedCount: 0,
      launchReadyConnectedCount: 0,
      credentialAttentionCount: 0,
      needsAttentionCount: 0,
      totalCount: 0,
    };
    repository.catalogSetupSummary = {
      adminExposureRuleCount: 2,
      vendorSelectedItemCount: 0,
      vendorSelectionRuleCount: 0,
    };
    repository.walletSetupSummary = {
      availableBalanceCents: 0,
      pendingBalanceCents: 2500,
      activeFundingMethodCount: 1,
      activeStripeFundingMethodCount: 0,
      activeStripeCardFundingMethodCount: 0,
      activeUsdcBaseFundingMethodCount: 0,
      autoReloadEnabled: true,
      autoReloadFundingMethodId: 8,
      autoReloadFundingMethodActive: true,
      autoReloadFundingMethodReady: false,
      autoReloadFundingMethodIsCard: false,
    };

    const state = await service.getOnboardingState("member-1");

    expect(state.storeConnections.canConnectStore).toBe(true);
    expect(state.catalog.adminCatalogAvailable).toBe(true);
    expect(state.catalog.hasVendorSelection).toBe(false);
    expect(state.wallet).toMatchObject({
      activeFundingMethodCount: 1,
      activeStripeFundingMethodCount: 0,
      activeStripeCardFundingMethodCount: 0,
      activeUsdcBaseFundingMethodCount: 0,
      hasUsdcBaseFundingMethod: false,
      hasStripeReadyFundingMethod: false,
      autoReloadConfigured: false,
      hasSpendableBalance: false,
      walletReady: false,
    });
    expect(state.steps).toMatchObject([
      { key: "vendor_profile", status: "complete" },
      { key: "store_connection", status: "incomplete" },
      { key: "catalog_available", status: "complete" },
      { key: "catalog_selection", status: "incomplete" },
      { key: "wallet_payment", status: "incomplete" },
    ]);
  });

  it("completes the wallet gate with ACH auto-reload as long as a card is on file", async () => {
    repository.vendor = makeVendorProfile({ status: "onboarding" });
    repository.walletSetupSummary = {
      availableBalanceCents: 0,
      pendingBalanceCents: 0,
      activeFundingMethodCount: 2,
      // Auto-reload runs on ACH (routine top-up); a separate card is on file
      // to cover an order the balance cannot.
      activeStripeFundingMethodCount: 2,
      activeStripeCardFundingMethodCount: 1,
      activeUsdcBaseFundingMethodCount: 0,
      autoReloadEnabled: true,
      autoReloadFundingMethodId: 8,
      autoReloadFundingMethodActive: true,
      autoReloadFundingMethodReady: true,
      autoReloadFundingMethodIsCard: false,
    };

    const state = await service.getOnboardingState("member-1");

    expect(state.wallet).toMatchObject({
      hasCardBackstop: true,
      autoReloadConfigured: true,
      walletReady: true,
    });
    expect(state.steps.find((step) => step.key === "wallet_payment")).toMatchObject({ status: "complete" });
  });

  it("keeps the wallet gate incomplete when auto-reload is set up but no card is on file", async () => {
    repository.vendor = makeVendorProfile({ status: "onboarding" });
    repository.walletSetupSummary = {
      availableBalanceCents: 50_000,
      pendingBalanceCents: 0,
      activeFundingMethodCount: 1,
      // ACH only: auto-reload is configured, but nothing can cover a held order.
      activeStripeFundingMethodCount: 1,
      activeStripeCardFundingMethodCount: 0,
      activeUsdcBaseFundingMethodCount: 0,
      autoReloadEnabled: true,
      autoReloadFundingMethodId: 8,
      autoReloadFundingMethodActive: true,
      autoReloadFundingMethodReady: true,
      autoReloadFundingMethodIsCard: false,
    };

    const state = await service.getOnboardingState("member-1");

    // A funded balance does not substitute for the card: it runs out, and ACH
    // cannot settle fast enough to cover the order that follows.
    expect(state.wallet).toMatchObject({
      hasSpendableBalance: true,
      hasCardBackstop: false,
      autoReloadConfigured: true,
      walletReady: false,
    });
    expect(state.steps.find((step) => step.key === "wallet_payment")).toMatchObject({ status: "incomplete" });
  });

  it("marks wallet onboarding complete with Stripe-ready auto-reload and no USDC funding method", async () => {
    repository.vendor = makeVendorProfile({
      status: "active",
    });
    repository.walletSetupSummary = {
      availableBalanceCents: 0,
      pendingBalanceCents: 0,
      activeFundingMethodCount: 1,
      activeStripeFundingMethodCount: 1,
      activeStripeCardFundingMethodCount: 1,
      activeUsdcBaseFundingMethodCount: 0,
      autoReloadEnabled: true,
      autoReloadFundingMethodId: 8,
      autoReloadFundingMethodActive: true,
      autoReloadFundingMethodReady: true,
      autoReloadFundingMethodIsCard: true,
    };

    const state = await service.getOnboardingState("member-1");

    expect(state.wallet).toMatchObject({
      hasSpendableBalance: false,
      hasStripeReadyFundingMethod: true,
      hasUsdcBaseFundingMethod: false,
      autoReloadConfigured: true,
      walletReady: true,
    });
    expect(state.wallet.walletReady).toBe(true);
    expect(state.steps.find((step) => step.key === "wallet_payment")).toMatchObject({
      status: "complete",
    });
  });

  it("keeps wallet onboarding incomplete when only non-Stripe funding is active", async () => {
    repository.vendor = makeVendorProfile({
      status: "active",
    });
    repository.walletSetupSummary = {
      availableBalanceCents: 0,
      pendingBalanceCents: 0,
      activeFundingMethodCount: 1,
      activeStripeFundingMethodCount: 0,
      activeStripeCardFundingMethodCount: 0,
      activeUsdcBaseFundingMethodCount: 1,
      autoReloadEnabled: true,
      autoReloadFundingMethodId: 8,
      autoReloadFundingMethodActive: true,
      autoReloadFundingMethodReady: false,
      autoReloadFundingMethodIsCard: false,
    };

    const state = await service.getOnboardingState("member-1");

    expect(state.wallet).toMatchObject({
      hasActiveFundingMethod: true,
      hasStripeReadyFundingMethod: false,
      hasUsdcBaseFundingMethod: true,
      autoReloadConfigured: false,
      walletReady: false,
    });
    expect(state.steps.find((step) => step.key === "wallet_payment")).toMatchObject({
      status: "incomplete",
    });
  });

  it("keeps wallet onboarding incomplete when auto-reload is missing even with spendable balance", async () => {
    repository.vendor = makeVendorProfile({
      status: "active",
    });
    repository.walletSetupSummary = {
      availableBalanceCents: 10000,
      pendingBalanceCents: 0,
      activeFundingMethodCount: 1,
      activeStripeFundingMethodCount: 1,
      activeStripeCardFundingMethodCount: 1,
      activeUsdcBaseFundingMethodCount: 0,
      autoReloadEnabled: false,
      autoReloadFundingMethodId: null,
      autoReloadFundingMethodActive: false,
      autoReloadFundingMethodReady: false,
      autoReloadFundingMethodIsCard: false,
    };

    const state = await service.getOnboardingState("member-1");

    expect(state.wallet).toMatchObject({
      hasSpendableBalance: true,
      hasStripeReadyFundingMethod: true,
      hasUsdcBaseFundingMethod: false,
      autoReloadConfigured: false,
      walletReady: false,
    });
    expect(state.steps.find((step) => step.key === "wallet_payment")).toMatchObject({
      status: "incomplete",
    });
  });

  it("keeps store onboarding incomplete when a store exists but is not connected", async () => {
    repository.vendor = makeVendorProfile({
      status: "onboarding",
    });
    repository.storeConnectionSummary = {
      activeCount: 1,
      connectedCount: 0,
      launchReadyConnectedCount: 0,
      credentialAttentionCount: 0,
      needsAttentionCount: 1,
      totalCount: 1,
    };

    const state = await service.getOnboardingState("member-1");

    expect(state.storeConnections.canConnectStore).toBe(false);
    expect(state.steps.find((step) => step.key === "store_connection")).toMatchObject({
      status: "incomplete",
    });
  });

  it("keeps store onboarding incomplete when a connected store is missing launch credentials", async () => {
    repository.vendor = makeVendorProfile({
      status: "onboarding",
    });
    repository.storeConnectionSummary = {
      activeCount: 1,
      connectedCount: 1,
      launchReadyConnectedCount: 0,
      credentialAttentionCount: 1,
      needsAttentionCount: 0,
      totalCount: 1,
    };
    repository.catalogSetupSummary = {
      adminExposureRuleCount: 2,
      vendorSelectedItemCount: 1,
      vendorSelectionRuleCount: 1,
    };
    repository.walletSetupSummary = {
      availableBalanceCents: 10000,
      pendingBalanceCents: 0,
      activeFundingMethodCount: 1,
      activeStripeFundingMethodCount: 1,
      activeStripeCardFundingMethodCount: 1,
      activeUsdcBaseFundingMethodCount: 1,
      autoReloadEnabled: true,
      autoReloadFundingMethodId: 8,
      autoReloadFundingMethodActive: true,
      autoReloadFundingMethodReady: true,
      autoReloadFundingMethodIsCard: true,
    };

    const state = await service.getOnboardingState("member-1");

    expect(state.storeConnections).toMatchObject({
      connectedCount: 1,
      launchReadyConnectedCount: 0,
      credentialAttentionCount: 1,
    });
    expect(state.steps.find((step) => step.key === "store_connection")).toMatchObject({
      status: "incomplete",
    });
    await expect(service.activateOnboardingForMember("member-1")).rejects.toMatchObject({
      code: "DROPSHIP_ONBOARDING_INCOMPLETE",
      context: {
        incompleteRequiredSteps: ["store_connection"],
      },
    });
    expect(repository.lastActivationInput).toBeNull();
  });

  it("activates an onboarding vendor when every required launch gate is complete", async () => {
    repository.vendor = makeVendorProfile({
      status: "onboarding",
    });
    repository.storeConnectionSummary = {
      activeCount: 1,
      connectedCount: 1,
      launchReadyConnectedCount: 1,
      credentialAttentionCount: 0,
      needsAttentionCount: 0,
      totalCount: 1,
    };
    repository.catalogSetupSummary = {
      adminExposureRuleCount: 2,
      vendorSelectedItemCount: 1,
      vendorSelectionRuleCount: 1,
    };
    repository.walletSetupSummary = {
      availableBalanceCents: 10000,
      pendingBalanceCents: 0,
      activeFundingMethodCount: 1,
      activeStripeFundingMethodCount: 1,
      activeStripeCardFundingMethodCount: 1,
      activeUsdcBaseFundingMethodCount: 1,
      autoReloadEnabled: true,
      autoReloadFundingMethodId: 8,
      autoReloadFundingMethodActive: true,
      autoReloadFundingMethodReady: true,
      autoReloadFundingMethodIsCard: true,
    };

    const state = await service.activateOnboardingForMember("member-1");

    expect(state.vendor.status).toBe("active");
    expect(repository.lastActivationInput).toMatchObject({
      vendorId: 1,
      activatedAt: now,
    });
    expect(logs.info[logs.info.length - 1]).toMatchObject({
      code: "DROPSHIP_VENDOR_ONBOARDING_ACTIVATED",
      context: { vendorId: 1, memberId: "member-1" },
    });
  });

  it("completes the selection gate from the vendor's picks alone: picks with no rules activate (PLAN-B v4.1 §9 row 7, TESTS-7)", async () => {
    repository.vendor = makeVendorProfile({ status: "onboarding" });
    repository.storeConnectionSummary = {
      activeCount: 1, connectedCount: 1, launchReadyConnectedCount: 1, credentialAttentionCount: 0, needsAttentionCount: 0, totalCount: 1,
    };
    repository.walletSetupSummary = {
      availableBalanceCents: 10000, pendingBalanceCents: 0, activeFundingMethodCount: 1, activeStripeFundingMethodCount: 1,
      activeStripeCardFundingMethodCount: 1, activeUsdcBaseFundingMethodCount: 1, autoReloadEnabled: true, autoReloadFundingMethodId: 8,
      autoReloadFundingMethodActive: true, autoReloadFundingMethodReady: true, autoReloadFundingMethodIsCard: true,
    };
    // Picks > 0, frozen rules 0 (an older field value that disagrees can only come from a fake: the repository sends one value).
    repository.catalogSetupSummary = { adminExposureRuleCount: 2, vendorSelectedItemCount: 4, vendorSelectionRuleCount: 0 };

    const picked = await service.getOnboardingState("member-1");
    expect(picked.catalog.hasVendorSelection).toBe(true);
    expect(picked.steps.find((step) => step.key === "catalog_selection")).toMatchObject({ status: "complete" });
    await expect(service.activateOnboardingForMember("member-1")).resolves.toMatchObject({ vendor: { status: "active" } });

    // No picks while frozen rules remain: the gate is incomplete and activation is refused.
    repository.vendor = makeVendorProfile({ status: "onboarding" });
    repository.lastActivationInput = null;
    repository.catalogSetupSummary = { adminExposureRuleCount: 2, vendorSelectedItemCount: 0, vendorSelectionRuleCount: 3 };
    const unpicked = await service.getOnboardingState("member-1");
    expect(unpicked.catalog.hasVendorSelection).toBe(false);
    expect(unpicked.steps.find((step) => step.key === "catalog_selection")).toMatchObject({ status: "incomplete" });
    await expect(service.activateOnboardingForMember("member-1")).rejects.toMatchObject({
      code: "DROPSHIP_ONBOARDING_INCOMPLETE", context: { incompleteRequiredSteps: ["catalog_selection"] },
    });
    expect(repository.lastActivationInput).toBeNull();
  });

  it("rejects onboarding activation when required launch gates are incomplete", async () => {
    repository.vendor = makeVendorProfile({
      status: "onboarding",
    });

    await expect(service.activateOnboardingForMember("member-1")).rejects.toMatchObject({
      code: "DROPSHIP_ONBOARDING_INCOMPLETE",
      context: {
        incompleteRequiredSteps: [
          "store_connection",
          "catalog_available",
          "catalog_selection",
          "wallet_payment",
        ],
      },
    });
    expect(repository.lastActivationInput).toBeNull();
  });
});

class FakeNotificationSender {
  sent: DropshipNotificationSenderInput[] = [];
  error: Error | null = null;

  async send(input: DropshipNotificationSenderInput): Promise<void> {
    this.sent.push(input);
    if (this.error) {
      throw this.error;
    }
  }
}

class FakeEntitlementPort implements DropshipEntitlementPort {
  entitlement: DropshipEntitlementSnapshot = {
    memberId: "member-1",
    cardShellzEmail: "vendor@cardshellz.test",
    planId: "ops-plan",
    planName: ".ops",
    subscriptionId: "sub-1",
    includesDropship: true,
    status: "active",
    reasonCode: "ENTITLED",
  };

  async getEntitlementByMemberId(memberId: string): Promise<DropshipEntitlementSnapshot | null> {
    return memberId === this.entitlement.memberId ? this.entitlement : null;
  }
}

class FakeVendorProvisioningRepository implements DropshipVendorProvisioningRepository {
  vendor: DropshipProvisionedVendorProfile | null = null;
  storeConnectionSummary: DropshipStoreConnectionSummary = {
    activeCount: 0,
    connectedCount: 0,
    launchReadyConnectedCount: 0,
    credentialAttentionCount: 0,
    needsAttentionCount: 0,
    totalCount: 0,
  };
  catalogSetupSummary: DropshipCatalogSetupSummary = {
    adminExposureRuleCount: 0,
    vendorSelectedItemCount: 0,
    vendorSelectionRuleCount: 0,
  };
  walletSetupSummary: DropshipWalletSetupSummary = {
    availableBalanceCents: 0,
    pendingBalanceCents: 0,
    activeFundingMethodCount: 0,
    activeStripeFundingMethodCount: 0,
    activeStripeCardFundingMethodCount: 0,
    activeUsdcBaseFundingMethodCount: 0,
    autoReloadEnabled: true,
    autoReloadFundingMethodId: null,
    autoReloadFundingMethodActive: false,
    autoReloadFundingMethodReady: false,
    autoReloadFundingMethodIsCard: false,
  };
  lastProvisionInput: DropshipProvisionVendorRepositoryInput | null = null;
  lastActivationInput: DropshipActivateVendorRepositoryInput | null = null;

  async provisionVendor(
    input: DropshipProvisionVendorRepositoryInput,
  ): Promise<DropshipProvisionVendorRepositoryResult> {
    this.lastProvisionInput = input;
    const existing = this.vendor;
    const status = input.resolveStatus(existing?.status ?? null);
    const nextVendor = makeVendorProfile({
      vendorId: existing?.vendorId ?? 1,
      memberId: input.entitlement.memberId,
      currentSubscriptionId: input.entitlement.subscriptionId,
      currentPlanId: input.entitlement.planId,
      email: input.entitlement.cardShellzEmail,
      status,
      entitlementStatus: input.entitlement.status,
      entitlementCheckedAt: input.checkedAt,
      createdAt: existing?.createdAt ?? input.checkedAt,
      updatedAt: input.checkedAt,
    });
    const changedFields = existing
      ? changedVendorFields(existing, nextVendor)
      : ["memberId", "currentSubscriptionId", "currentPlanId", "email", "status", "entitlementStatus"];
    this.vendor = nextVendor;
    return {
      vendor: nextVendor,
      created: !existing,
      changedFields,
    };
  }

  async getStoreConnectionSummary(): Promise<DropshipStoreConnectionSummary> {
    return this.storeConnectionSummary;
  }

  async getCatalogSetupSummary(): Promise<DropshipCatalogSetupSummary> {
    return this.catalogSetupSummary;
  }

  async getWalletSetupSummary(): Promise<DropshipWalletSetupSummary> {
    return this.walletSetupSummary;
  }

  async activateVendor(
    input: DropshipActivateVendorRepositoryInput,
  ): Promise<DropshipProvisionedVendorProfile> {
    this.lastActivationInput = input;
    if (!this.vendor) {
      throw new Error("Missing fake vendor.");
    }
    this.vendor = makeVendorProfile({
      ...this.vendor,
      status: "active",
      updatedAt: input.activatedAt,
    });
    return this.vendor;
  }
}

function makeVendorProfile(
  overrides: Partial<DropshipProvisionedVendorProfile> = {},
): DropshipProvisionedVendorProfile {
  return {
    vendorId: 1,
    memberId: "member-1",
    currentSubscriptionId: "sub-1",
    currentPlanId: "ops-plan",
    businessName: null,
    contactName: null,
    email: "vendor@cardshellz.test",
    phone: null,
    status: "onboarding",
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

function changedVendorFields(
  before: DropshipProvisionedVendorProfile,
  after: DropshipProvisionedVendorProfile,
): string[] {
  return ([
    "currentSubscriptionId",
    "currentPlanId",
    "email",
    "status",
    "entitlementStatus",
  ] as const).filter((field) => before[field] !== after[field]);
}
