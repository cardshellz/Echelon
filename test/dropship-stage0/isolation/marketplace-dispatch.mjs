import { describe, expect, it, vi } from "vitest";
import * as locks from "../../../server/infrastructure/scheduler-lock";
import { createAdmittedEbayQuantityTestOwner } from "../../../server/modules/channels/__tests__/fixtures/quantity-publication-admission";
import { DropshipListingPushWorkerService } from "../../../server/modules/dropship/application/dropship-listing-push-worker-service";
import { DropshipWorkerOpsService } from "../../../server/modules/dropship/application/dropship-worker-ops-service";
import { EbayDropshipListingPushProvider } from "../../../server/modules/dropship/infrastructure/dropship-ebay-listing-push.provider";
import { runAdminListingPushSweep, runDropshipListingPushSweep } from "../../../server/modules/dropship/infrastructure/dropship-listing-push-job-runner";
import { DropshipMarketplaceListingPushProviderRouter } from "../../../server/modules/dropship/infrastructure/dropship-marketplace-listing-push.providers";
import { ShopifyDropshipListingPushProvider } from "../../../server/modules/dropship/infrastructure/dropship-shopify-listing-push.provider";
import { startDropshipWorkerSchedule } from "../../../server/modules/dropship/infrastructure/dropship-worker-schedule";
import { trackedSink } from "./scripted-sink.mjs";

if (!globalThis.stage0Guard || process.env.DISABLE_SCHEDULERS !== "true") throw new Error("STAGE0_GUARD_REQUIRED");

const now = new Date("2026-10-01T00:00:00Z");
const clock = { now: () => now };
const stores = {
  shopify: { platform: "shopify", vendorId: 1, storeConnectionId: 101 },
  ebay: { platform: "ebay", vendorId: 2, storeConnectionId: 202 },
};
const shopDomain = "stage0-fixture.myshopify.com";
const ebayConfig = {
  marketplaceId: "EBAY_US", merchantLocationKey: "stage0-warehouse",
  businessPolicies: { fulfillmentPolicyId: "ship", paymentPolicyId: "payment", returnPolicyId: "return" },
};

function shopifyRequests() {
  return [{
    url: "https://stage0-fixture.myshopify.com/admin/api/2026-04/graphql.json", method: "POST",
    headers: { "x-shopify-access-token": "fixture-shop" },
    async reply(request) {
      const body = await request.json();
      expect(body.query).toContain("productSet");
      expect(body.variables.productSet).toMatchObject({
        status: "DRAFT", variants: [{ sku: "STAGE0", price: "1.25" }],
        metafields: [
          { key: "listing_id", value: "50" },
          { key: "idempotency_key", value: "dropship-listing-push:job:30:40" },
        ],
      });
      return Response.json({ data: { productSet: { userErrors: [], product: {
        id: "gid://shopify/Product/900",
        variants: { nodes: [{ id: "gid://shopify/ProductVariant/901", sku: "STAGE0" }] },
      } } } });
    },
  }];
}

function ebayRequests() {
  const step = (method, path, reply) => ({
    method, url: "https://api.sandbox.ebay.com/sell/inventory/v1/" + path, reply,
    headers: { authorization: "Bearer fixture-seller", "x-ebay-c-marketplace-id": "EBAY_US" },
  });
  const offers = step("GET", "offer?sku=STAGE0&marketplace_id=EBAY_US", () => Response.json({ offers: [] }));
  const item = "inventory_item/STAGE0";
  const absent = step("GET", item, () => Response.json({ errors: [{ errorId: 25710 }] }, { status: 404 }));
  const offer = {
    sku: "STAGE0", marketplaceId: "EBAY_US", merchantLocationKey: "stage0-warehouse",
    pricingSummary: { price: { value: "1.25", currency: "USD" } },
  };
  let inventory;
  return [
    // Discovery and package preparation, then fresh checks before the first write.
    offers, absent, absent, offers,
    step("PUT", item, async request => {
      inventory = await request.json();
      expect(inventory).toMatchObject({
        product: { title: "Fixture" }, availability: { shipToLocationAvailability: { quantity: 1 } },
      });
      return new Response(null, { status: 204 });
    }),
    step("POST", "offer", async request => {
      expect(await request.json()).toMatchObject(offer);
      return Response.json({ offerId: "stage0-offer" });
    }),
    step("PUT", "offer/stage0-offer", async request => {
      expect(await request.json()).toMatchObject(offer);
      return new Response(null, { status: 204 });
    }),
    step("GET", item, () => Response.json({ ...inventory, sku: "STAGE0" })),
  ];
}

function providerFixture(store, overrides, sink) {
  const shopify = store.platform === "shopify";
  const loadForStoreConnection = vi.fn(async () => ({
    ...store, status: "connected", shopDomain: shopify ? shopDomain : null,
    externalAccountId: shopify ? shopDomain : "fixture-seller",
    providerEnvironment: shopify ? null : "sandbox", config: shopify ? { apiVersion: "2026-04" } : {},
    accessToken: shopify ? "fixture-shop" : "fixture-seller", accessTokenRef: "fixture-ref",
    accessTokenExpiresAt: new Date("2026-10-02T00:00:00Z"), ...overrides,
  }));
  const credentials = { loadForStoreConnection };
  // These ports have their own external effects in production. Keep them local and
  // check that a rejected owner reached none of them, including location setup.
  const begin = vi.fn(async () => ({ authority: "legacy", mustLink: false }));
  const evaluateWithAccessToken = vi.fn(async () => ({
    compatible: true, fulfillmentPolicyId: "ship", originWarehouseId: 1, issues: [],
  }));
  const ensureWithAccessToken = vi.fn(async () => ({ merchantLocationKey: "stage0-warehouse" }));
  const admission = createAdmittedEbayQuantityTestOwner();
  const marketplacePush = new DropshipMarketplaceListingPushProviderRouter({
    shopify: new ShopifyDropshipListingPushProvider(credentials, sink.fetch, clock),
    ebay: new EbayDropshipListingPushProvider(
      credentials, sink.fetch, clock, { evaluateWithAccessToken }, { ensureWithAccessToken },
      () => admission, undefined, { stockReadiness: { begin } },
    ),
  });
  return { marketplacePush, loadForStoreConnection, begin, evaluateWithAccessToken, ensureWithAccessToken, admission };
}

function jobFixture(store) {
  const job = { ...store, jobId: 30, runId: 10, status: "processing" };
  const listingIntent = {
    platform: store.platform, productVariantId: 60, inventoryMode: "managed_quantity_sync", priceMode: "vendor_defined",
    sku: "STAGE0", title: "Fixture", listingMode: "draft_first", priceCents: 125, quantity: 1,
    imageUrls: ["https://stage0.invalid/fixture.jpg"], weightGrams: 100, condition: "new",
    category: null, description: null, storeCategoryNames: [], brand: "Fixture", gtin: null, mpn: "STAGE0",
    marketplaceCategoryId: store.platform === "ebay" ? "183438" : null,
    marketplaceConfig: store.platform === "ebay" ? ebayConfig : {},
  };
  const item = {
    jobId: 30, itemId: 40, listingId: 50, productVariantId: 60, status: "queued", previewHash: "fixture",
    listing: { listingId: 50, lastPreviewHash: "fixture", externalListingId: null, externalOfferId: null },
    result: { listingIntent },
  };
  const claim = {
    job, items: [item], claimed: true,
    config: { platform: store.platform, isActive: true, listingMode: "draft_first" },
    eligibility: { vendorStatus: "active", entitlementStatus: "active", storeLaunchReady: true },
  };
  let finalized;
  const completeItem = vi.fn();
  const failItem = vi.fn();
  return {
    claimJob: vi.fn(async () => finalized ? { ...claim, ...finalized, claimed: false } : claim),
    markItemProcessing: vi.fn(async () => "started"),
    completeItem, failItem,
    pauseItem: vi.fn(async () => ({
      outcome: "paused", consecutivePauseCount: 1, nextAttemptAt: new Date("2026-10-01T00:01:00Z"),
    })),
    finalizeJob: vi.fn(async () => {
      const completed = completeItem.mock.calls.length;
      const failed = failItem.mock.calls.length;
      const status = completed ? "completed" : "failed";
      finalized = {
        job: { ...job, status }, items: [{ ...item, status }],
        summary: { total: 1, completed, failed, skipped: 0, blocked: 0 },
      };
      return finalized;
    }),
  };
}

async function dispatch(path, repository, marketplacePush) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const worker = new DropshipListingPushWorkerService({ clock, logger, marketplacePush, repository });
  const sweep = {
    now, batchSize: 1, staleProcessingMinutes: 30,
    runs: {
      reconcileAndFinish: async () => ({ changed: 0, finished: 0 }),
      expandRuns: async () => ({ attempted: 0, queued: 0 }),
    },
    repository: { listClaimableJobIds: async () => [30] },
    processJob: input => worker.processJob(input),
  };
  // A processed job may have a failed or paused item. Verify item outcomes separately.
  const metrics = { processed: 1, failed: 0 };
  if (path === "staff") {
    const recordWorkerSweep = vi.fn();
    const service = new DropshipWorkerOpsService({
      clock, logger, repository: { recordWorkerSweep },
      runners: { listing_push: { run: input => runAdminListingPushSweep({ ...sweep, ...input }) } },
    });
    const lock = vi.spyOn(locks, "withAdvisoryLock").mockImplementation(async (_id, run) => run());
    try {
      const result = await service.runSweep({
        worker: "listing_push", batchSize: 1, actor: { actorType: "admin", actorId: "stage0" },
        idempotencyKey: "stage0:staff:listing",
      });
      expect(result.metrics).toEqual(metrics);
      expect(recordWorkerSweep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        workerId: "dropship-admin-listing_push:stage0", status: "completed", metrics,
      }));
    } finally {
      lock.mockRestore();
    }
  } else {
    vi.useFakeTimers();
    const run = vi.fn(() => runDropshipListingPushSweep({ ...sweep, workerId: "stage0-scheduled" }));
    const { handle, initialDelayMs } = startDropshipWorkerSchedule({
      name: "listingPush", intervalMs: 10_000, environment: {}, run,
    });
    try {
      await vi.advanceTimersByTimeAsync(initialDelayMs);
      expect(run).toHaveBeenCalledTimes(1);
      await expect(run.mock.results[0].value).resolves.toEqual(metrics);
    } finally {
      handle.stop();
      vi.useRealTimers();
    }
  }
}

describe.each(["staff", "scheduled"])("%s listing sweep", path => {
  describe.each(["shopify", "ebay"])("%s", platform => {
    const store = stores[platform];
    const requests = platform === "shopify" ? shopifyRequests : ebayRequests;

    it("captures one draft and does not resend when a fresh worker loses the claim", async () => {
      const steps = requests();
      const sink = trackedSink(path + "-" + platform, ...steps);
      const provider = providerFixture(store, {}, sink);
      const repository = jobFixture(store);
      await dispatch(path, repository, provider.marketplacePush);
      expect(repository.failItem).not.toHaveBeenCalled();
      expect(repository.completeItem).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        job: expect.objectContaining(store),
        workerId: path === "staff" ? "dropship-admin-listing_push:stage0" : "stage0-scheduled",
        pushResult: expect.objectContaining(platform === "shopify"
          ? { status: "created", externalListingId: "gid://shopify/Product/900", externalOfferId: "gid://shopify/ProductVariant/901" }
          : { status: "created", externalOfferId: "stage0-offer", rawResult: expect.objectContaining({ published: false }) }),
      }));
      // One Shopify mutation or five eBay reads and three writes. A missing
      // verification read is a failure even if the worker reported success.
      const expectedReceipts = Array(platform === "shopify" ? 1 : 8).fill("captured");
      sink.verify(...expectedReceipts);
      // Re-list the same candidate. The fixture returns the completed job with claimed=false.
      await dispatch(path, repository, provider.marketplacePush);
      expect(repository.claimJob).toHaveBeenCalledTimes(2);
      expect(repository.markItemProcessing).toHaveBeenCalledTimes(1);
      expect(repository.finalizeJob).toHaveBeenCalledTimes(1);
      expect(provider.loadForStoreConnection).toHaveBeenCalledExactlyOnceWith(store);
      if (platform === "ebay") {
        const seller = { storeConnectionId: 202, accessToken: "fixture-seller", environment: "sandbox" };
        expect(provider.evaluateWithAccessToken).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          ...seller, marketplaceId: "EBAY_US", fulfillmentPolicyId: "ship",
        }));
        expect(provider.ensureWithAccessToken).toHaveBeenCalledExactlyOnceWith({ ...seller, originWarehouseId: 1 });
        expect(provider.admission.item.mock.calls.map(([sku]) => sku)).toEqual(["STAGE0", "STAGE0", "STAGE0"]);
      } else {
        expect(provider.begin).not.toHaveBeenCalled();
      }
      sink.verify(...expectedReceipts);
    });

    it.each(["vendorId", "storeConnectionId"])("refuses a different credential %s before dispatch", async field => {
      const reason = field === "vendorId" ? "vendor" : "store";
      const sink = trackedSink(path + "-" + platform + "-" + reason);
      const other = platform === "shopify" ? stores.ebay : stores.shopify;
      const provider = providerFixture(store, { [field]: other[field] }, sink);
      const repository = jobFixture(store);
      await dispatch(path, repository, provider.marketplacePush);
      expect(provider.loadForStoreConnection).toHaveBeenCalledExactlyOnceWith(store);
      expect(repository.failItem).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        code: "DROPSHIP_" + platform.toUpperCase() + "_CREDENTIAL_OWNER_MISMATCH", retryable: false,
      }));
      expect(repository.completeItem).not.toHaveBeenCalled();
      expect(provider.begin).not.toHaveBeenCalled();
      expect(provider.evaluateWithAccessToken).not.toHaveBeenCalled();
      expect(provider.ensureWithAccessToken).not.toHaveBeenCalled();
      expect(provider.admission.item).not.toHaveBeenCalled();
      sink.verify();
    });

    it("refuses the wrong destination at the injected transport without accepting any request", async () => {
      const sink = trackedSink(path + "-" + platform, requests()[0]);
      const provider = providerFixture(store, platform === "shopify"
        ? { shopDomain: "other-fixture.myshopify.com" } : { providerEnvironment: "production" }, sink);
      const repository = jobFixture(store);
      await dispatch(path, repository, provider.marketplacePush);
      expect(provider.loadForStoreConnection).toHaveBeenCalledExactlyOnceWith(store);
      expect(repository.completeItem).not.toHaveBeenCalled();
      expect(provider.admission.item).not.toHaveBeenCalled();
      if (platform === "ebay") {
        expect(repository.pauseItem).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          code: "DROPSHIP_EBAY_LISTING_PUSH_NETWORK_ERROR", reason: "read_unanswered",
        }));
      } else {
        expect(repository.failItem).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          code: "DROPSHIP_LISTING_PUSH_FAILED", message: "STAGE0_WRONG_TARGET",
        }));
      }
      sink.verify("wrong_target");
    });
  });
});
