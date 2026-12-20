import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EbayApiClient } from "../../../channels/ebay-connector.api";
import type { EbayRegistrationReadRequest } from "../../../marketplace-listings/ebay-registration.api";
import type { WithdrawalTarget } from "../../application/dropship-withdrawal-provider";
import { LISTING_END_CODES as codes } from "../../domain/listing-end-errors";
import { EbayWithdrawalProvider } from "../../infrastructure/dropship-ebay-withdrawal.provider";
import { PgDropshipListingEndRepository } from "../../infrastructure/dropship-listing-end.repository";
import {
  createDropshipMarketplaceCredentialRepositoryFromEnv, type DropshipMarketplaceStoreCredentials,
} from "../../infrastructure/dropship-marketplace-credentials";
import pg from "pg";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));

const target: WithdrawalTarget = {
  vendorId: 10, storeConnectionId: 110, listingId: 1, productId: 1001, productVariantId: 2001,
  platform: "ebay", accountId: "seller", environment: "production", shopDomain: null, marketplaceId: "EBAY_US",
  externalListingId: "1100002001", externalOfferId: "OFFER", sku: "SIZE-1", verifyOnly: false,
};

const now = () => new Date("2026-10-26T09:00:00Z");
const credential: DropshipMarketplaceStoreCredentials = {
  vendorId: 10, storeConnectionId: 110, platform: "ebay", status: "connected", shopDomain: null,
  externalAccountId: "seller", providerEnvironment: "production", externalAccountIdentityScheme: "provider_user_id",
  externalAccountVerifiedAt: now(), externalDisplayName: null, config: {}, accessToken: "test-only",
  accessTokenRef: "test-ref", accessTokenExpiresAt: null, refreshToken: null, refreshTokenRef: null, refreshTokenExpiresAt: null,
};

function fixture(database: pg.Pool, overrides: Partial<DropshipMarketplaceStoreCredentials> = {}, dryRun = false) {
  const events: string[] = [];
  const state = {
    published: true, group: false, seller: "seller", offer: "OFFER", finalSku: "SIZE-1", listing: "1100002001",
    registrationToken: "test-only", inventoryBusy: false, outstanding: false, unresolved: [] as string[],
    missing: false, duplicated: false, stale: false, claim: true, lostResponse: false, rejected: false,
  };
  const get = vi.fn(async (request: EbayRegistrationReadRequest) => {
    const url = new URL(request.path, "https://example.invalid");
    if (url.pathname === "/commerce/identity/v1/user/") {
      events.push("inspect");
      return { status: 200, body: { userId: state.seller } };
    }
    if (url.pathname.includes("/inventory_item_group/")) {
      return { status: 200, body: { inventoryItemGroupKey: "GROUP", variantSKUs: ["SIZE-1", "SIZE-2"] } };
    }
    if (url.pathname.includes("/inventory_item/")) {
      return { status: 200, body: { sku: "SIZE-1", groupIds: state.group ? ["GROUP"] : [] } };
    }
    const offer = {
      status: state.published ? "PUBLISHED" : "UNPUBLISHED", offerId: state.offer, sku: "SIZE-1", marketplaceId: "EBAY_US",
      ...(state.published ? { listing: { listingId: state.listing, listingStatus: "ACTIVE" } } : {}),
    };
    const offers = state.missing ? [] : state.duplicated ? [offer, { ...offer, offerId: "OTHER" }] : [offer];
    return { status: 200, body: { total: offers.length, offers } };
  });
  const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    events.push(`${init?.method ?? "GET"} ${path}`);
    if (init?.method !== "POST") return Response.json({ offerId: "OFFER", sku: state.finalSku, status: "PUBLISHED" });
    if (state.rejected) return Response.json({ errors: [{ errorId: 25002, category: "REQUEST" }] }, { status: 400 });
    if (!state.stale) state.published = false;
    if (state.lostResponse) throw new TypeError("simulated sensitive transport detail");
    return new Response(null, { status: 204 });
  });
  const authorize = vi.fn(async () => { events.push("authorize"); return state.claim; });
  const reconcile = vi.fn(async () => {
    events.push("reconcile");
    return { resolved: [], unresolved: state.unresolved, busy: state.inventoryBusy };
  });
  const repository = new PgDropshipListingEndRepository(database);
  const shared = vi.spyOn(repository, "readSharedWith").mockResolvedValue(null);
  const provider = new EbayWithdrawalProvider({
    repository, now, dryRun,
    credentials: { loadFreshForStoreConnection: async () => ({ ...credential, ...overrides }) },
    credentialRepository: createDropshipMarketplaceCredentialRepositoryFromEnv(),
    registration: { loadFreshCredential: async () => ({ accessToken: state.registrationToken, environment: "production" }) },
    transport: { get }, recovery: { reconcile, hasOutstanding: async () => state.outstanding },
    createAdmission: () => ({
      item: async () => { throw new Error("unexpected item write"); },
      group: async () => { throw new Error("unexpected group write"); },
      reducing: async (sku, work) => { events.push(`admit ${sku}`); return work(); },
    }),
    createClient: input => new EbayApiClient({ getAccessToken: async () => input.accessToken },
      input.storeConnectionId, input.environment, { quantityAdmission: async () => input.admission, request }),
  });
  return { provider, state, events, authorize, get, reconcile, request, shared };
}

describe.skipIf(!process.env.ECHELON_TEST_DATABASE_URL || process.env.ECHELON_TEST_DATABASE_DISPOSABLE !== "true")
  .sequential("planned eBay disconnect with PostgreSQL locking and stubbed eBay", () => {
    let database: pg.Pool;
    beforeAll(() => {
      const url = process.env.ECHELON_TEST_DATABASE_URL;
      if (!url || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(url)) {
        throw new Error("Requires a separate disposable PostgreSQL database.");
      }
      // Only exercise the transaction-scoped advisory lock. Existing listing-end integration
      // tests cover the shared listing query with the full schema and migrations.
      database = new pg.Pool({ connectionString: url, max: 3 });
    });
    afterAll(async () => { await database?.end(); });

    it("holds retirement's lock through the admitted write and confirms the exact offer by a second inspection", async () => {
      const f = fixture(database);
      const rival = fixture(database);
      let collision;
      const result = await f.provider.withdraw(target, async () => {
        collision = await rival.provider.withdraw(target, rival.authorize);
        return f.authorize();
      });
      expect(collision).toEqual({ kind: "retry", code: codes.remoteBusy });
      expect(rival.events).toEqual([]);
      expect(result).toEqual({ kind: "confirmed", code: "EBAY_UNPUBLISHED" });
      expect(f.events).toEqual(["inspect", "reconcile", "authorize", "GET /sell/inventory/v1/offer/OFFER", "admit SIZE-1",
        "POST /sell/inventory/v1/offer/OFFER/withdraw", "inspect"]);
      expect(f.reconcile).toHaveBeenCalledWith([{
        destinationKind: "dropship_store_connection", connectionId: 110, providerKey: "ebay", providerScopeType: "account",
        externalScopeId: "seller", externalInventoryItemId: "SIZE-1", productId: null, productVariantId: null,
      }]);
    });

    it.each([{ listingId: 0 }, { productVariantId: 2_147_483_648 }, { marketplaceId: null }, { verifyOnly: undefined },
      { platform: "shopify" as const }, { sku: " SIZE-1" }, { externalOfferId: "" }])("rejects malformed snapshots %o", async change => {
      const f = fixture(database);
      const result = await f.provider.withdraw({ ...target, ...change } as WithdrawalTarget, f.authorize);
      expect(result.kind).toBe("review");
      expect(f.events).toEqual([]);
    });

    it("refuses dry runs before credential or marketplace reads", async () => {
      const f = fixture(database, {}, true);
      expect((await f.provider.withdraw(target, f.authorize)).kind).toBe("review");
      expect(f.events).toEqual([]);
    });

    it.each([{ externalAccountId: "another" }, { vendorId: 11 }, { storeConnectionId: 111 }, { status: "refresh_failed" },
      { providerEnvironment: "sandbox" }, { externalAccountVerifiedAt: null }, { externalAccountIdentityScheme: null }])
      ("refuses a mismatched or unusable credential %o", async change => {
        const f = fixture(database, change);
        expect((await f.provider.withdraw(target, f.authorize)).kind).toBe("review");
        expect(f.events).toEqual([]);
      });

    it.each([{ seller: "another" }, { registrationToken: "rotated" }, { offer: "OTHER" }, { listing: "OTHER" },
      { group: true }, { group: true, published: false }, { missing: true }, { duplicated: true },
      { inventoryBusy: true }, { outstanding: true }, { unresolved: ["unsettled"] }])
      ("never authorizes a shared, mismatched, missing or unsettled target %o", async change => {
        const f = fixture(database);
        Object.assign(f.state, change);
        expect((await f.provider.withdraw(target, f.authorize)).kind).not.toBe("confirmed");
        expect(f.authorize).not.toHaveBeenCalled();
        expect(f.request).not.toHaveBeenCalled();
      });

    it.each(["card_shellz_channel", "dropship_listing"] as const)("refuses a shared %s", async shared => {
      const f = fixture(database);
      f.shared.mockResolvedValue(shared);
      expect(await f.provider.withdraw(target, f.authorize)).toEqual({ kind: "review", code: codes.sharedListing });
      expect(f.shared).toHaveBeenCalledWith({ row: { listingId: 1 }, identity: expect.objectContaining({
        externalVariantId: "OFFER", externalSku: "SIZE-1", externalProductId: "1100002001", accountId: "seller",
      }) });
      expect(f.authorize).not.toHaveBeenCalled();
    });

    it("requires the persisted claim before the marketplace write", async () => {
      const f = fixture(database);
      f.state.claim = false;
      expect((await f.provider.withdraw(target, f.authorize)).kind).toBe("review");
      expect(f.events).toEqual(["inspect", "reconcile", "authorize"]);
    });

    it("stops before the POST if the last offer read changed its SKU", async () => {
      const f = fixture(database);
      f.state.finalSku = "OTHER";
      expect(await f.provider.withdraw(target, f.authorize)).toEqual({ kind: "review", code: codes.identityMismatch });
      expect(f.events).toEqual(["inspect", "reconcile", "authorize", "GET /sell/inventory/v1/offer/OFFER"]);
    });

    it("requires review after a lost response even when the subsequent read shows unpublished", async () => {
      const f = fixture(database);
      f.state.lostResponse = true;
      expect(await f.provider.withdraw(target, f.authorize)).toEqual({ kind: "review", code: codes.withdrawUncertain });
      expect(f.events.slice(-2)).toEqual(["inspect", "reconcile"]);
      expect(f.request).toHaveBeenCalledTimes(2);
    });

    it("does not clear a rejected withdrawal with a still published offer", async () => {
      const f = fixture(database);
      f.state.rejected = true;
      expect(await f.provider.withdraw(target, f.authorize)).toEqual({ kind: "review", code: codes.rejected });
      expect(f.events.at(-1)).toBe("inspect");
    });

    it("verifies without resending when the readback lags and waits for inventory recovery", async () => {
      const f = fixture(database);
      f.state.stale = true;
      const resume = { ...target, verifyOnly: true };
      expect(await f.provider.withdraw(target, f.authorize)).toEqual({ kind: "retry", code: codes.readbackPending });
      expect(await f.provider.withdraw(resume, f.authorize)).toEqual({ kind: "retry", code: codes.readbackPending });
      f.state.published = false;
      f.state.outstanding = true;
      expect(await f.provider.withdraw(resume, f.authorize)).toEqual({ kind: "retry", code: codes.priorQuantityUnresolved });
      f.state.outstanding = false;
      expect((await f.provider.withdraw(resume, f.authorize)).kind).toBe("confirmed");
      expect((await f.provider.withdraw(target, f.authorize)).kind).toBe("confirmed");
      expect(f.authorize).toHaveBeenCalledTimes(1);
      expect(f.request).toHaveBeenCalledTimes(2);
    });
  });
