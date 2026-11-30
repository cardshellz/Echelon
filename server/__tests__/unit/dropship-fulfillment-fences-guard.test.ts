import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  RETAIL_SHIPSTATION_STORE_ID,
  resolveShipStationIds,
} from "../../modules/oms/shipstation/shipstation-contracts";
import {
  ChannelPackagingService,
  type ChannelPackagingStore,
} from "../../modules/shipping-engine/application/channel-packaging.service";
import { SharedShippingConfigurationRepository } from "../../modules/shipping-engine/infrastructure/shared-configuration.repository";
import {
  DROPSHIP_SHOPIFY_ENABLED_ENV,
  enabledDropshipStorePlatforms,
  isDropshipShopifyLaunchEnabled,
} from "../../modules/dropship/domain/store-connection";
import { DropshipStoreConnectionService } from "../../modules/dropship/application/dropship-store-connection-service";
import { DropshipOmsChannelConfigService } from "../../modules/dropship/application/dropship-oms-channel-config-service";

const REPO_ROOT = resolve(process.cwd());
const DROPSHIP_MODULE_DIR = join(REPO_ROOT, "server", "modules", "dropship");

function collectProductionTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      results.push(...collectProductionTsFiles(fullPath));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
}

function findDirectInventoryLevelsReferences(source: string): boolean {
  const stripped = stripComments(source);
  return /\binventory\.inventory_levels\b/i.test(stripped);
}

describe("Dropship Batch 2 Fulfillment, White-Label & Channel Launch Fences", () => {
  it("DRP-R07: forbids direct inventory.inventory_levels reads/locks across server/modules/dropship/**", () => {
    // Negative proving check: detector catches direct SQL reference
    expect(
      findDirectInventoryLevelsReferences("SELECT id FROM inventory.inventory_levels WHERE product_variant_id = $1 FOR UPDATE"),
    ).toBe(true);
    // Positive proving check: comments mentioning historical behavior pass
    expect(
      findDirectInventoryLevelsReferences("// Historical note: inventory.inventory_levels is owned by modules/inventory\nconst ok = true;"),
    ).toBe(false);

    const violations: string[] = [];
    for (const file of collectProductionTsFiles(DROPSHIP_MODULE_DIR)) {
      const content = readFileSync(file, "utf8");
      if (findDirectInventoryLevelsReferences(content)) {
        violations.push(relative(REPO_ROOT, file).replace(/\\/g, "/"));
      }
    }
    expect(violations).toEqual([]);
  });

  it("DRP-R14: ships through default Echelon ShipStation store by default and supports optional ShipStation storeId override in setup", async () => {
    const makeDb = (channelRow: Record<string, unknown>, warehouseRow: Record<string, unknown> = { shipping_config: { shipstation: { warehouseId: 900001 } } }) => {
      let call = 0;
      return {
        execute: vi.fn(async () => {
          call += 1;
          return { rows: [call === 1 ? channelRow : warehouseRow] };
        }),
      };
    };

    // Default: Dropship OMS with no override uses standard Echelon ShipStation store (319989)
    await expect(
      resolveShipStationIds(makeDb({ name: "Dropship OMS", shipping_config: null }), {
        channelId: 50,
        warehouseId: 1,
      }),
    ).resolves.toEqual({ storeId: RETAIL_SHIPSTATION_STORE_ID, warehouseId: 900001 });

    // Configured override: Dropship OMS configured with dedicated ShipStation storeId routes to it
    await expect(
      resolveShipStationIds(
        makeDb({ name: "Dropship OMS", shipping_config: { shipstation: { storeId: 555777 } } }),
        { channelId: 50, warehouseId: 1 },
      ),
    ).resolves.toEqual({ storeId: 555777, warehouseId: 900001 });

    // Setup command service accepts both setting and clearing (null) shipstationStoreId
    const configureMock = vi.fn(async (input: any) => ({
      config: {
        currentChannelId: input.channelId,
        currentChannelCount: 1,
        channels: [],
        generatedAt: new Date("2026-11-29T00:00:00Z"),
      },
      selectedChannel: {
        channelId: input.channelId,
        name: "Dropship OMS",
        type: "internal",
        provider: "manual",
        status: "active",
        shipstationStoreId: input.shipstationStoreId ?? null,
        isInternalDropshipChannel: true,
        isDropshipOmsChannel: true,
        markerSources: ["channels.channels.dropship_oms"],
        updatedAt: new Date("2026-11-29T00:00:00Z"),
      },
      idempotentReplay: false,
    }));
    const omsConfigService = new DropshipOmsChannelConfigService({
      repository: {
        getOverview: vi.fn(),
        ensureDefault: vi.fn(),
        configure: configureMock,
      },
      clock: { now: () => new Date("2026-11-29T00:00:00Z") },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const saved = await omsConfigService.configure({
      channelId: 50,
      shipstationStoreId: 555777,
      idempotencyKey: "oms-shipstation-override-1",
      actor: { actorType: "admin", actorId: "owner-1" },
    });
    expect(saved.selectedChannel.shipstationStoreId).toBe(555777);

    const cleared = await omsConfigService.configure({
      channelId: 50,
      shipstationStoreId: null,
      idempotencyKey: "oms-shipstation-override-2",
      actor: { actorType: "admin", actorId: "owner-1" },
    });
    expect(cleared.selectedChannel.shipstationStoreId).toBeNull();
  });

  it("DRP-R14: ships with standard Echelon boxes by default while allowing custom Dropship box suites in setup", async () => {
    const store = {
      savePolicy: vi.fn(async (input: unknown) => input),
    } as unknown as ChannelPackagingStore;
    const service = new ChannelPackagingService(store, () => new Date("2026-11-29T00:00:00Z"), async () => 50);

    // Prohibited: Dropship setup endpoint cannot mutate another channel's box suite
    await expect(
      service.saveDropshipPolicy(
        {
          commandId: randomUUID(),
          channelId: 99,
          expectedRevision: 0,
          defaultSuiteId: 1,
          requirement: "any",
          overrides: [],
        },
        "admin-1",
      ),
    ).rejects.toMatchObject({
      code: "SHIPPING_CHANNEL_FORBIDDEN",
    });

    // Permitted: saving standard ('any') or 'unbranded' box suite on Dropship OMS channel
    await expect(
      service.saveDropshipPolicy(
        {
          commandId: randomUUID(),
          channelId: 50,
          expectedRevision: 0,
          defaultSuiteId: 2,
          requirement: "any",
          overrides: [],
        },
        "admin-1",
      ),
    ).resolves.toMatchObject({ channelId: 50, defaultSuiteId: 2, requirement: "any" });

    await expect(
      service.saveDropshipPolicy(
        {
          commandId: randomUUID(),
          channelId: 50,
          expectedRevision: 1,
          defaultSuiteId: 3,
          requirement: "unbranded",
          overrides: [],
        },
        "admin-1",
      ),
    ).resolves.toMatchObject({ channelId: 50, defaultSuiteId: 3, requirement: "unbranded" });

    // Runtime load: canonical policy on dropship channel with requirement = 'any' resolves cleanly
    const fakeClient = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM shipping.channel_packaging_policies")) {
          return {
            rows: [{
              channelId: 50,
              revision: 1,
              defaultSuiteId: 2,
              requirement: "any",
              overrides: [],
            }],
          };
        }
        if (sql.includes("FROM shipping.box_suites")) {
          return { rows: [{ current_revision: 1, archived: false }] };
        }
        if (sql.includes("FROM shipping.box_catalog")) {
          return {
            rows: [{
              id: 10,
              code: "STD-BOX",
              name: "Standard Box",
              kind: "box",
              lengthMm: 200,
              widthMm: 150,
              heightMm: 100,
              outerLengthMm: null,
              outerWidthMm: null,
              outerHeightMm: null,
              tareWeightGrams: 80,
              maxWeightGrams: 5000,
              costCents: 40,
              fillFactorBps: 8500,
              isActive: true,
              branding: "unclassified",
              availabilityReviewed: true,
              warehouseIds: [1],
              configurationRevision: 1,
            }],
          };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const repo = new SharedShippingConfigurationRepository({
      connect: async () => fakeClient,
      query: vi.fn(),
    } as unknown as Pool);

    await expect(repo.loadPackaging("dropship", 1, 50)).resolves.toMatchObject({
      suiteId: 2,
      requirement: "any",
    });
  });

  it("DRP-R11: gates Shopify store OAuth cleanly off by default while keeping eBay enabled", async () => {
    expect(isDropshipShopifyLaunchEnabled({})).toBe(false);
    expect(enabledDropshipStorePlatforms({})).toEqual(["ebay"]);
    expect(isDropshipShopifyLaunchEnabled({ [DROPSHIP_SHOPIFY_ENABLED_ENV]: "true" })).toBe(true);
    expect(enabledDropshipStorePlatforms({ [DROPSHIP_SHOPIFY_ENABLED_ENV]: "true" })).toEqual(["ebay", "shopify"]);

    const service = new DropshipStoreConnectionService({
      vendorProvisioning: {
        provisionForMember: vi.fn(),
      } as any,
      repository: {} as any,
      dropshipOmsWarehouses: { listEnabledWarehouseIds: async () => [1] },
      oauthProviders: {
        ebay: {
          platform: "ebay",
          createAuthorizationUrl: () => ({
            platform: "ebay",
            authorizationUrl: "https://auth.ebay.test/authorize",
            expiresAt: new Date("2026-11-29T01:00:00Z"),
            shopDomain: null,
            scopes: [],
            environment: "production",
          }),
          exchangeCode: vi.fn(),
        },
        shopify: {
          platform: "shopify",
          createAuthorizationUrl: vi.fn(),
          exchangeCode: vi.fn(),
        },
      },
      stateSigner: {
        sign: () => "signed-state",
        verify: () => ({
          version: 1,
          vendorId: 10,
          memberId: "member-1",
          platform: "shopify",
          shopDomain: "test.myshopify.com",
          intent: "connect",
          nonce: "nonce-1",
          issuedAt: "2026-11-29T00:00:00.000Z",
          expiresAt: "2026-11-29T00:15:00.000Z",
          returnTo: null,
          targetStoreConnectionId: null,
          targetConnectionFingerprint: null,
          targetConnectionUpdatedAt: null,
        }),
      },
      tokenCipher: { seal: vi.fn() },
      clock: { now: () => new Date("2026-11-29T00:05:00.000Z") },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      enabledPlatforms: new Set(enabledDropshipStorePlatforms({})),
    });

    await expect(
      service.startOAuth("member-1", {
        platform: "shopify",
        shopDomain: "test.myshopify.com",
      }),
    ).rejects.toMatchObject({
      code: "DROPSHIP_PLATFORM_NOT_ENABLED_FOR_LAUNCH",
      context: { platform: "shopify", retryable: false },
    });

    await expect(
      service.completeOAuthCallback({
        state: "signed-state",
        code: "oauth-code",
      }),
    ).rejects.toMatchObject({
      code: "DROPSHIP_PLATFORM_NOT_ENABLED_FOR_LAUNCH",
    });
  });
});
