import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
import { describe, expect, it, vi } from "vitest";
import type { DropshipStoreConnectionProfileResponse } from "@/lib/dropship-ops-surface";

function makeConnection(
  status: DropshipStoreConnectionProfileResponse["status"],
): DropshipStoreConnectionProfileResponse {
  return {
    storeConnectionId: 1,
    vendorId: 10,
    platform: "ebay",
    externalAccountId: "provider-account-1",
    externalDisplayName: "marz_cards",
    shopDomain: null,
    status,
    setupStatus: "attention_required",
    disconnectReason: "Vendor portal disconnect request for marz_cards.",
    disconnectedAt: "2026-08-24T23:21:00.000Z",
    graceEndsAt: "2026-08-27T23:21:00.000Z",
    tokenExpiresAt: null,
    hasAccessToken: false,
    hasRefreshToken: false,
    launchReady: false,
    lastSyncAt: null,
    lastOrderSyncAt: null,
    lastInventorySyncAt: null,
    orderProcessingConfig: { defaultWarehouseId: 1 },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-24T23:21:00.000Z",
  };
}

describe("DropshipPortalSettings store lifecycle actions", () => {
  it.each([
    ["disconnected", "active", true],
    ["disconnected", "lapsed", false],
    ["grace_period", "active", false],
    ["connected", "active", false],
  ] as const)("offers the platform selector with %s history and %s vendor status", async (status, vendorStatus, show) => {
    vi.stubGlobal("React", React);
    const { StoreConnectionsPanel } = await import("../DropshipPortalSettings");
    const panel = React.createElement(StoreConnectionsPanel, {
      result: {
        vendor: {
          vendorId: 10, memberId: "ten", status: vendorStatus, entitlementStatus: vendorStatus,
          businessName: null, email: null, phone: null, contactName: null,
          includedStoreConnections: 1, membershipGraceEndsAt: null,
        },
        connections: [makeConnection(status)], setupChecksByConnectionId: {},
      },
      disconnectTargetId: null, emailChallengeAction: null, isLoading: false,
      pendingStoreAction: null, onDisconnect: vi.fn(), onReauthorize: vi.fn(),
      reauthorizeIntent: "refresh_connection", reauthorizeTargetId: null,
    });
    const markup = renderToStaticMarkup(React.createElement(Router, { ssrPath: "/settings", children: panel }));
    expect(markup.includes("Connect a store")).toBe(show);
    expect(markup).toContain("marz_cards");
  });

  it("offers both same-store reconnect and different-store authorization during the disconnect grace period", async () => {
    vi.stubGlobal("React", React);
    const {
      canChangeStoreConnection,
      canRefreshStoreConnection,
      storeOAuthActionTitle,
    } = await import("../DropshipPortalSettings");
    const connection = makeConnection("grace_period");

    expect(canRefreshStoreConnection(connection)).toBe(true);
    expect(canChangeStoreConnection(connection)).toBe(true);
    expect(storeOAuthActionTitle("refresh_connection", "ebay", connection.status)).toBe("Reconnect eBay store");
    expect(storeOAuthActionTitle("change_store", "ebay", connection.status)).toBe("Connect a different eBay store");
  });

  it.each([
    [["ebay", "shopify"], false, true],
    [["ebay"], false, false],
    [["ebay", "shopify"], true, false],
  ] as const)("offers another store only with an enabled free platform (%j) outside withdrawal (%s)", async (enabledPlatforms, withdrawing, show) => {
    vi.stubGlobal("React", React);
    const { StoreConnectionsPanel } = await import("../DropshipPortalSettings");
    const connection = makeConnection("connected");
    const panel = React.createElement(StoreConnectionsPanel, {
      enabledPlatforms,
      result: {
        vendor: {
          vendorId: 10, memberId: "ten", status: "active", entitlementStatus: "active",
          businessName: null, email: null, phone: null, contactName: null,
          includedStoreConnections: 2, membershipGraceEndsAt: null,
        },
        connections: [{ ...connection, withdrawal: withdrawing ? {
          state: "pending", scope: "disconnect", requestId: 42, total: 1, confirmed: 0, review: 0,
        } : null }], setupChecksByConnectionId: {},
      },
      disconnectTargetId: null, emailChallengeAction: null, isLoading: false,
      pendingStoreAction: null, onDisconnect: vi.fn(), onReauthorize: vi.fn(),
      reauthorizeIntent: "refresh_connection", reauthorizeTargetId: null,
    });
    const markup = renderToStaticMarkup(React.createElement(Router, { ssrPath: "/settings", children: panel }));
    expect(markup.includes("Connect another store")).toBe(show);
  });

  it.each([
    ["ebay", 2, true, "Shopify"],
    ["shopify", 2, true, "eBay"],
    ["ebay", 1, true, null],
    ["shopify", 2, false, null],
  ] as const)("names only the available second platform for %s, limit %i, can connect %s", async (platform, includedLimit, canConnectStore, other) => {
    vi.stubGlobal("React", React);
    const { StoreConnectionsPanel } = await import("../DropshipPortalSettings");
    const panel = React.createElement(StoreConnectionsPanel, {
      enabledPlatforms: ["ebay", "shopify"], includedLimit, canConnectStore,
      result: {
        vendor: {
          vendorId: 10, memberId: "ten", status: "active", entitlementStatus: "active",
          businessName: null, email: null, phone: null, contactName: null,
          includedStoreConnections: 2, membershipGraceEndsAt: null,
        },
        connections: [{ ...makeConnection("connected"), platform }], setupChecksByConnectionId: {},
      },
      disconnectTargetId: null, emailChallengeAction: null, isLoading: false,
      pendingStoreAction: null, onDisconnect: vi.fn(), onReauthorize: vi.fn(),
      reauthorizeIntent: "refresh_connection", reauthorizeTargetId: null,
    });
    const markup = renderToStaticMarkup(React.createElement(Router, { ssrPath: "/settings", children: panel }));
    expect(markup.includes("Connect another store")).toBe(other !== null);
    if (other) expect(markup).toContain(`Your plan also includes one ${other} store.`);
    else expect(markup).not.toContain("Your plan also includes");
  });

  it("allows both launch-ready platforms to refresh newly requested OAuth permissions", async () => {
    vi.stubGlobal("React", React);
    const { canRefreshStoreConnection } = await import("../DropshipPortalSettings");
    const ebayConnection = {
      ...makeConnection("connected"),
      launchReady: true,
      setupStatus: "ready" as const,
      hasAccessToken: true,
      hasRefreshToken: true,
    };
    const shopifyConnection = {
      ...ebayConnection,
      platform: "shopify" as const,
    };

    expect(canRefreshStoreConnection(ebayConnection)).toBe(true);
    expect(canRefreshStoreConnection(shopifyConnection)).toBe(true);
  });

  it("binds the email verification code to one explicit store action", async () => {
    vi.stubGlobal("React", React);
    const {
      SensitiveActionVerificationPanel,
      storeVerificationActionContent,
    } = await import("../DropshipPortalSettings");
    const connection = makeConnection("grace_period");

    expect(storeVerificationActionContent({
      connection,
      emailChallengeAction: "connect_store",
      intent: "change_store",
    })).toEqual({
      actionLabel: "Connect a different eBay store: marz_cards",
      confirmLabel: "Verify and connect a different eBay store",
    });

    const markup = renderToStaticMarkup(React.createElement(SensitiveActionVerificationPanel, {
      connection,
      emailChallengeAction: "connect_store",
      intent: "change_store",
      onCancel: () => undefined,
      onConfirm: () => undefined,
      onVerificationCodeChange: () => undefined,
      pendingStoreAction: null,
      verificationCode: "813606",
    }));

    expect(markup).toContain("verification code sent to your email");
    expect(markup).toMatch(/<label[^>]*for="store-action-code"/);
    expect(markup).toMatch(/<input[^>]*id="store-action-code"/);
    // The shared Button defaults to nowrap. The complete action must fit on a phone.
    expect(markup).toMatch(/<button[^>]*whitespace-normal[^>]*>Verify and connect a different eBay store/);
    expect(markup).toContain("Selected action:");
    expect(markup).toContain("Connect a different eBay store: marz_cards");
    expect(markup).toContain("Verify and connect a different eBay store");
    expect(markup).not.toContain("Verify and reconnect");
  });

  it.each([
    ["pending", "disconnect"], ["review", "disconnect"], ["pending", "selection"], ["review", "selection"],
  ] as const)("protects the active connection during %s for %s in both views", async (state, scope) => {
    vi.stubGlobal("React", React);
    const { canChangeStoreConnection, StoreConnectionCard } = await import("../DropshipPortalSettings");
    const { StoreConnectionsTable } = await import("../../dropship-admin/StoreConnectionOpsTab");
    const { storeWithdrawalRefreshInterval } = await import("@/lib/dropship-ops-surface");
    const connection = {
      ...makeConnection("connected"),
      withdrawal: { state, scope, requestId: 42, total: 5, confirmed: 3, review: state === "review" ? 2 : 0 },
    };
    expect(canChangeStoreConnection(connection)).toBe(false);
    expect(storeWithdrawalRefreshInterval([connection])).toBe(state === "pending" ? 15_000 : false);
    expect(storeWithdrawalRefreshInterval([makeConnection("connected")])).toBe(false);
    const vendor = renderToStaticMarkup(React.createElement(StoreConnectionCard, {
      connection, disconnectTargetId: null, emailChallengeAction: null, pendingStoreAction: null,
      onDisconnect: vi.fn(), onReauthorize: vi.fn(), reauthorizeIntent: "refresh_connection",
      reauthorizeTargetId: null, setupChecks: [],
    }));
    expect(vendor).not.toContain("Change eBay store");
    const admin = renderToStaticMarkup(React.createElement(StoreConnectionsTable, {
      connections: [{
        ...connection,
        vendor: { vendorId: 10, memberId: "ten", businessName: null, email: null, status: "active", entitlementStatus: "active" },
        listingConfig: { isConfigured: false, isActive: false, listingMode: null, inventoryMode: null, priceMode: null,
          requiredConfigKeys: [], requiredProductFields: [], updatedAt: null },
        setupCheckSummary: { openCount: 0, errorCount: 0, warningCount: 0 },
      }],
      disablingConnectionId: null, isLoading: false, onDisableStoreConnection: vi.fn(), onOpenWarehouseConfig: vi.fn(),
      onOpenListingModeConfig: vi.fn(), onRepairShopifyWebhooks: vi.fn(), repairingWebhookConnectionId: null,
      savingWarehouseConnectionId: null, savingListingModeConnectionId: null, total: 1,
    }));
    for (const view of [admin, vendor]) {
      expect(view).toContain("3 of 5 listings confirmed off sale. 2 remaining.");
      if (scope === "selection") {
        expect(view).toContain("This removal keeps the store connected.");
        expect(view).not.toContain("Recheck disconnect");
        expect(view).not.toContain("Disable store");
        expect(view).not.toContain("Disconnect in progress");
      } else {
        expect(view).toContain("The store stays connected for order checks.");
      }
      const action = scope === "selection"
        ? state === "pending" ? "Removal in progress" : "Recheck removal #42"
        : state === "pending" ? "Disconnect in progress" : "Recheck disconnect";
      const button = view.split("<button").slice(1).map(part => part.split("</button>")[0]).find(body => body.includes(action));
      expect(button).toBeDefined();
      if (state === "pending") {
        expect(button).toContain(' disabled=""');
        expect(view).not.toContain("Recheck disconnect");
      } else {
        expect(view).toContain("Awaiting review: 2.");
        expect(button).not.toContain(' disabled=""');
      }
    }
  });

  it("rejects consent after an account change or a concurrent disconnect", async () => {
    const { matchesWithdrawalConsent } = await import("@/lib/dropship-ops-surface");
    const confirmed = makeConnection("connected");
    expect(matchesWithdrawalConsent({ ...confirmed }, confirmed)).toBe(true);
    expect(matchesWithdrawalConsent(undefined, confirmed)).toBe(false);
    expect(matchesWithdrawalConsent({ ...confirmed, externalAccountId: "swapped" }, confirmed)).toBe(false);
    expect(matchesWithdrawalConsent({ ...confirmed, withdrawal: {
      state: "pending", total: 2, confirmed: 1, review: 0,
    } }, confirmed)).toBe(false);
  });

  it("keeps final order checks separate from listing confirmation", async () => {
    const { storeWithdrawalProgress } = await import("@/lib/dropship-ops-surface");
    const detail = storeWithdrawalProgress({ state: "review", total: 4, confirmed: 4, review: 0 });
    expect(detail).toContain("Disconnect needs review.");
    expect(detail).toContain("All 4 listings are confirmed off sale");
    expect(detail).toContain("final order and store checks");
  });

  it("binds the confirmation and verification text to the specific removal", async () => {
    const { matchesWithdrawalConsent, SELECTION_RECHECK_CONSENT } = await import("@/lib/dropship-ops-surface");
    const { storeVerificationActionContent } = await import("../DropshipPortalSettings");
    const withdrawal = { state: "review", scope: "selection", requestId: 42, total: 1, confirmed: 0, review: 1 } as const;
    const confirmed = { ...makeConnection("connected"), withdrawal };
    expect(matchesWithdrawalConsent({ ...confirmed }, confirmed)).toBe(true);
    expect(matchesWithdrawalConsent({ ...confirmed, withdrawal: { ...withdrawal, requestId: 43 } }, confirmed)).toBe(false);
    expect(matchesWithdrawalConsent({ ...confirmed, withdrawal: { ...withdrawal, scope: "disconnect" } }, confirmed)).toBe(false);
    expect(matchesWithdrawalConsent({ ...confirmed, withdrawal: null }, confirmed)).toBe(false);
    expect(matchesWithdrawalConsent({ ...confirmed, withdrawal: { ...withdrawal, state: "pending" } }, confirmed)).toBe(false);
    expect(SELECTION_RECHECK_CONSENT).toContain("cannot disconnect");
    expect(storeVerificationActionContent({
      connection: confirmed, emailChallengeAction: "disconnect_store", intent: "refresh_connection",
    })).toEqual({
      actionLabel: "Recheck removal #42 for marz_cards. The store stays connected.",
      confirmLabel: "Verify and recheck removal #42",
    });
  });

  it("locks every ordinary store action while one verification challenge is active", async () => {
    vi.stubGlobal("React", React);
    const { storeActionButtonsLocked } = await import("../DropshipPortalSettings");

    expect(storeActionButtonsLocked("connect_store", null)).toBe(true);
    expect(storeActionButtonsLocked("disconnect_store", null)).toBe(true);
    expect(storeActionButtonsLocked(null, "reauth-send-code")).toBe(true);
    expect(storeActionButtonsLocked(null, null)).toBe(false);
  });

  it("uses action-specific confirmation copy for reconnect and disconnect", async () => {
    vi.stubGlobal("React", React);
    const { storeVerificationActionContent } = await import("../DropshipPortalSettings");
    const connection = makeConnection("grace_period");

    expect(storeVerificationActionContent({
      connection,
      emailChallengeAction: "connect_store",
      intent: "refresh_connection",
    })).toEqual({
      actionLabel: "Reconnect eBay store: marz_cards",
      confirmLabel: "Verify and reconnect the eBay store",
    });
    expect(storeVerificationActionContent({
      connection,
      emailChallengeAction: "disconnect_store",
      intent: "refresh_connection",
    })).toEqual({
      actionLabel: "Take managed listings off sale and disconnect marz_cards",
      confirmLabel: "Verify and continue disconnecting marz_cards",
    });
  });
});
