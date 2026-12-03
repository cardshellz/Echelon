import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import {
  DropshipStoreConnectionService,
  type DropshipMarketplaceOAuthProvider,
  type DropshipOAuthStatePayload,
  type DropshipStoreConnectionPostConnectProvider,
  type DropshipStoreConnectionProfile,
  type DropshipStoreConnectionRepository,
  type DropshipStoreTokenCipher,
} from "../../application/dropship-store-connection-service";
import { DropshipSelectionAtpService } from "../../application/dropship-selection-atp-service";
import { DropshipCatalogExposureService } from "../../application/dropship-catalog-exposure-service";
import { PgDropshipOpsSurfaceRepository } from "../../infrastructure/dropship-ops-surface.repository";
import { createPgCatalogPackageReadinessReader } from "../../infrastructure/dropship-catalog-package-readiness.reader";

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgres://test:test@localhost:5432/test";
});

const NOW = new Date("2026-12-02T15:00:00.000Z");

describe("dropship self-serve store warehouse & catalog package readiness", () => {
  it("auto-assigns the lowest active Dropship OMS warehouse before post-connect setup on new store OAuth", async () => {
    const callOrder: string[] = [];
    let storedWarehouseId: number | null = null;

    const makeProfile = (): DropshipStoreConnectionProfile => ({
      storeConnectionId: 77,
      vendorId: 12,
      platform: "ebay",
      externalAccountId: "ebay-user-77",
      providerEnvironment: "production",
      externalAccountIdentityScheme: "provider_user_id",
      externalAccountVerifiedAt: NOW,
      externalDisplayName: "cardshellz_test_seller",
      shopDomain: null,
      status: "connected",
      setupStatus: "pending",
      disconnectReason: null,
      disconnectedAt: null,
      graceEndsAt: null,
      tokenExpiresAt: new Date(NOW.getTime() + 3_600_000),
      hasAccessToken: true,
      hasRefreshToken: true,
      launchReady: false,
      lastSyncAt: null,
      lastOrderSyncAt: null,
      lastInventorySyncAt: null,
      orderProcessingConfig: { defaultWarehouseId: storedWarehouseId },
      createdAt: NOW,
      updatedAt: NOW,
    });

    const repository = {
      countActiveByVendorId: vi.fn(async () => 0),
      listByVendorId: vi.fn(async () => []),
      connectStore: vi.fn(async () => {
        callOrder.push("connectStore");
        return makeProfile();
      }),
      updateOrderProcessingConfig: vi.fn(async (input) => {
        callOrder.push(`updateWarehouse:${input.defaultWarehouseId}`);
        storedWarehouseId = input.defaultWarehouseId;
        return makeProfile();
      }),
      recordPostConnectSetupSucceeded: vi.fn(async () => ({
        ...makeProfile(),
        setupStatus: "ready" as const,
        launchReady: true,
      })),
    } as unknown as DropshipStoreConnectionRepository;

    const postConnectProvider: DropshipStoreConnectionPostConnectProvider = {
      afterStoreConnected: vi.fn(async () => {
        callOrder.push(`postConnect:warehouse=${storedWarehouseId}`);
      }),
    };

    const ebayOAuth: DropshipMarketplaceOAuthProvider = {
      platform: "ebay",
      createAuthorizationUrl: vi.fn(),
      exchangeCode: vi.fn(async () => ({
        accessToken: "access-token",
        refreshToken: "refresh-token",
        accessTokenExpiresAt: new Date(NOW.getTime() + 3_600_000),
        externalAccountId: "ebay-user-77",
        providerEnvironment: "production",
        externalAccountIdentityScheme: "provider_user_id",
        externalDisplayName: "cardshellz_test_seller",
      })),
    };
    const shopifyOAuth: DropshipMarketplaceOAuthProvider = {
      ...ebayOAuth,
      platform: "shopify",
    };

    const tokenCipher: DropshipStoreTokenCipher = {
      seal: (input) => ({
        tokenKind: input.tokenKind,
        tokenRef: `${input.platform}-${input.tokenKind}-ref`,
        keyId: "k1",
        ciphertext: "ct",
        iv: "iv",
        authTag: "tag",
        expiresAt: input.expiresAt,
      }),
    };

    const statePayload: DropshipOAuthStatePayload = {
      version: 1,
      nonce: "nonce-12345678",
      vendorId: 12,
      memberId: "member-12",
      platform: "ebay",
      intent: "connect",
      shopDomain: null,
      returnTo: "/onboarding",
      targetStoreConnectionId: null,
      targetConnectionFingerprint: null,
      targetConnectionUpdatedAt: null,
      issuedAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
    };

    const service = new DropshipStoreConnectionService({
      vendorProvisioning: {
        provisionForMember: vi.fn(async () => ({
          created: false,
          vendor: {
            vendorId: 12,
            memberId: "member-12",
            currentSubscriptionId: "sub-12",
            currentPlanId: "plan-ops",
            businessName: "Test Seller",
            contactName: null,
            email: "seller@example.test",
            phone: null,
            status: "active",
            entitlementStatus: "active",
            entitlementCheckedAt: NOW,
            membershipGraceEndsAt: null,
            includedStoreConnections: 1,
            standingReason: null,
            pausedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        })),
      } as any,
      repository,
      dropshipOmsWarehouses: {
        listEnabledWarehouseIds: vi.fn(async () => [3, 1]),
      },
      oauthProviders: { ebay: ebayOAuth, shopify: shopifyOAuth },
      stateSigner: {
        sign: () => "signed-state",
        verify: () => statePayload,
      },
      tokenCipher,
      postConnectProvider,
      clock: { now: () => NOW },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    const result = await service.completeOAuthCallback({
      platform: "ebay",
      code: "oauth-code",
      state: "signed-state",
    });

    expect(callOrder).toEqual([
      "connectStore",
      "updateWarehouse:1",
      "postConnect:warehouse=1",
    ]);
    expect(result.connection.orderProcessingConfig.defaultWarehouseId).toBe(1);
    expect(result.connection.launchReady).toBe(true);
  });

  it("hides unpicked variants missing weight/dimensions from seller catalog while keeping already-picked variants unpickable", async () => {
    const query = vi.fn(async (_sql: string, params: unknown[]) => {
      expect(params).toEqual([[101, 102]]);
      return { rows: [{ id: 101 }] };
    });
    const packageReadiness = createPgCatalogPackageReadinessReader({ query } as unknown as Pool);

    const candidates = [
      {
        productId: 1,
        productSku: "P-1",
        productName: "Complete Toploader",
        category: "Toploaders",
        categoryId: 10,
        categoryName: "Toploaders",
        productIsActive: true,
        productVariantId: 101,
        variantSku: "TL-101",
        variantName: "Pack of 25",
        unitsPerVariant: 25,
        variantUomType: "pack" as const,
        variantIsActive: true,
        productLineIds: [],
        productLineNames: [],
        picked: false,
      },
      {
        productId: 2,
        productSku: "P-2",
        productName: "Incomplete Sleeve (Unpicked)",
        category: "Sleeves",
        categoryId: 20,
        categoryName: "Sleeves",
        productIsActive: true,
        productVariantId: 102,
        variantSku: "SL-102",
        variantName: "Pack of 100",
        unitsPerVariant: 100,
        variantUomType: "pack" as const,
        variantIsActive: true,
        productLineIds: [],
        productLineNames: [],
        picked: false,
      },
      {
        productId: 3,
        productSku: "P-3",
        productName: "Legacy Picked Incomplete Item",
        category: "Binders",
        categoryId: 30,
        categoryName: "Binders",
        productIsActive: true,
        productVariantId: 103,
        variantSku: "BN-103",
        variantName: "Single",
        unitsPerVariant: 1,
        variantUomType: "pack" as const,
        variantIsActive: true,
        productLineIds: [],
        productLineNames: [],
        picked: true,
      },
    ];

    const service = new DropshipSelectionAtpService({
      clock: { now: () => NOW },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      repository: {
        findVendorByMemberId: vi.fn(),
        listCatalogExposureRules: vi.fn(async () => [{ id: 1, scopeType: "catalog" as const, action: "include" as const }]),
        listSelectionRules: vi.fn(async () => []),
        listVendorCatalogCandidates: vi.fn(async () => candidates),
        readSelectionCounts: vi.fn(),
        listVariantOverrides: vi.fn(async () => []),
      },
      atp: {
        getVariantAtp: vi.fn(async () => ({
          authority: "canonical" as const,
          quantities: new Map([[101, 50], [103, 10]]),
        })),
      },
      listingTiers: {
        resolveForVendor: vi.fn(async () => ({
          eligibility: {
            pack: {
              tier: "pack" as const,
              eligible: true,
              reason: null,
              policyMinimumCents: 10_000,
              minimumCents: 10_000,
              alreadyOn: true,
              reserveShortfallCents: 0,
              balanceShortfallCents: 0,
              upcoming: null,
            },
            case: {
              tier: "case" as const,
              eligible: true,
              reason: null,
              policyMinimumCents: 50_000,
              minimumCents: 50_000,
              alreadyOn: true,
              reserveShortfallCents: 0,
              balanceShortfallCents: 0,
              upcoming: null,
            },
          },
        })),
      },
      newItems: { listNewVariantIds: vi.fn(async () => []) },
      packageReadiness,
    });

    const page = await service.previewCatalog({
      vendorId: 12,
      includeFacets: true,
      page: 1,
      limit: 50,
    });
    expect(page.rows.map((r) => r.productVariantId)).toEqual([101, 103]);
    expect(page.facets?.categories.map((c) => c.category)).toEqual(["Binders", "Toploaders"]);

    const ids = await service.listCatalogIds({ vendorId: 12, purpose: "add" });
    expect(ids.notSelectedIds).toEqual([101]);
    expect(ids.selectedIds).toEqual([103]);

    const categories = await service.listCatalogCategories({ vendorId: 12 });
    expect(categories.categories.map((c) => [c.name, c.rowCount])).toEqual([
      ["Binders", 1],
      ["Toploaders", 1],
    ]);
  });

  it("reports readyForVendorsCount, missingPackageDataCount, and filters missing_package_data in admin exposure preview", async () => {
    const service = new DropshipCatalogExposureService({
      clock: { now: () => NOW },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      repository: {
        listRules: vi.fn(async () => [{
          id: 1,
          revisionId: 1,
          scopeType: "catalog" as const,
          action: "include" as const,
          priority: 0,
          isActive: true,
          notes: null,
          metadata: null,
          createdAt: NOW,
          updatedAt: NOW,
        }]),
        replaceRules: vi.fn(),
        listPreviewCandidates: vi.fn(async () => [
          {
            productId: 1,
            productSku: "P-1",
            productName: "Ready SKU",
            productVariantId: 101,
            variantSku: "V-101",
            variantName: "Pack",
            category: "Sleeves",
            productLineIds: [],
            productLineNames: [],
            productIsActive: true,
            variantIsActive: true,
            variantUomType: "pack" as const,
            hasCatalogPackageData: true,
          },
          {
            productId: 2,
            productSku: "P-2",
            productName: "Missing Dims SKU",
            productVariantId: 102,
            variantSku: "V-102",
            variantName: "Pack",
            category: "Sleeves",
            productLineIds: [],
            productLineNames: [],
            productIsActive: true,
            variantIsActive: true,
            variantUomType: "pack" as const,
            hasCatalogPackageData: false,
          },
        ]),
      },
    });

    const missingOnly = await service.preview({ visibility: "missing_package_data" });
    expect(missingOnly.readyForVendorsCount).toBe(1);
    expect(missingOnly.missingPackageDataCount).toBe(1);
    expect(missingOnly.rows.map((r) => r.productVariantId)).toEqual([102]);

    const visibleOnly = await service.preview({ visibility: "visible" });
    expect(visibleOnly.rows.map((r) => r.productVariantId)).toEqual([101]);
  });

  it("marks catalog_package_data ready on readiness when a vendor has zero incomplete picked variants and >= 1 complete SKU exists", async () => {
    const query = vi.fn(async () => ({
      rows: [{
        vendor_id: 20,
        member_id: "member-20",
        business_name: "New Self-Serve Seller",
        email: "new@cardshellz.test",
        vendor_status: "active",
        entitlement_status: "active",
        store_connection_id: 30,
        platform: "ebay",
        store_status: "connected",
        setup_status: "ready",
        external_display_name: "new_ebay_store",
        shop_domain: null,
        access_token_ref: "acc",
        refresh_token_ref: "ref",
        token_expires_at: NOW,
        updated_at: NOW,
        dropship_oms_channel_id_text: "7",
        dropship_oms_channel_count: "1",
        default_warehouse_id_text: "1",
        listing_config_id: 40,
        listing_config_platform: "ebay",
        listing_config_active: true,
        admin_catalog_include_rule_count: "1",
        vendor_selected_item_count: "5",
        active_shipping_box_count: "3",
        active_shipping_zone_rule_count: "8",
        active_shipping_rate_table_count: "1",
        active_shipping_rate_row_count: "12",
        selected_variant_count: "62",
        selected_package_profile_count: "9",
        selected_variant_missing_package_profile_count: "53",
        vendor_picked_missing_package_profile_count: "0",
        active_shipping_markup_policy_count: "1",
        active_shipping_insurance_policy_count: "1",
        active_return_policy_count: "1",
        setup_open_blocker_count: "0",
        setup_check_open_blocker_count: "0",
        wallet_status: "active",
        available_balance_cents: "10000",
        active_funding_method_count: "1",
        active_stripe_funding_method_count: "1",
        active_usdc_base_funding_method_count: "0",
        auto_reload_enabled: true,
        auto_reload_funding_method_ready: true,
        notification_preference_count: "1",
        total_count: "1",
      }],
    }));

    const repo = new PgDropshipOpsSurfaceRepository({ query } as unknown as Pool);
    const result = await repo.listDogfoodReadiness({ generatedAt: NOW, page: 1, limit: 50 });

    expect(result.items[0]?.readinessStatus).toBe("ready");
    expect(result.items[0]?.checks.find((c) => c.key === "catalog_package_data")).toEqual({
      key: "catalog_package_data",
      label: "Catalog package data",
      status: "ready",
      message: "9 exposed variant(s) ready for sellers (53 auto-hidden until catalog weight & dimensions are added).",
    });
  });
});
