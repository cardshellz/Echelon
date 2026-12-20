import { unexpectedIo } from "./rollback-build.offline";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { DropshipAdminVendorLifecycleService } from "../../server/modules/dropship/application/dropship-admin-vendor-lifecycle-service";
import {
  DropshipOrderCancellationService,
  type DropshipOrderCancellationCandidate,
} from "../../server/modules/dropship/application/dropship-order-cancellation-service";
import { PgWithdrawalRepository } from "../../server/modules/dropship/infrastructure/dropship-withdrawal.repository";
import type { WithdrawalClaim } from "../../server/modules/dropship/application/dropship-withdrawal-service";
import type { WithdrawalTarget } from "../../server/modules/dropship/application/dropship-withdrawal-provider";
import { PgDropshipAdminVendorLifecycleRepository } from "../../server/modules/dropship/infrastructure/dropship-admin-vendor-lifecycle.repository";
import { ShopifyWithdrawalProvider } from "../../server/modules/dropship/infrastructure/dropship-shopify-withdrawal.provider";

const clock = { now: () => new Date("2026-10-15T00:00:00Z") };
const logger = { info: unexpectedIo, warn: () => undefined, error: unexpectedIo };

async function refuseFreshReset(): Promise<void> {
  const key = "offline-build-reset";
  const queries: unknown[] = [];
  const pool = {
    connect: unexpectedIo,
    query: async (sql: string, params: unknown[]) => {
      // The only allowed interaction is reading the replay ledger. No previous key exists.
      queries.push(params);
      assert.match(sql.trim(), /^SELECT\s+[\w,\s]+\s+FROM\s+dropship\.dropship_admin_config_commands\s+WHERE\s+idempotency_key\s*=\s*\$1;?$/i);
      return { rows: [] };
    },
  };
  const repository = new PgDropshipAdminVendorLifecycleRepository(pool as unknown as Pool, { refundStripePaymentIntent: unexpectedIo });
  const service = new DropshipAdminVendorLifecycleService({ repository, clock, logger });
  await assert.rejects(service.resetTestVendor({
    vendorId: 1, confirmation: "RESET", cancelOpenTestOrdersAndRmas: true, wipeTestWalletBalance: true,
    reason: "Offline build contract", idempotencyKey: key, actor: { actorType: "admin", actorId: "fixture" },
  }), { code: "DROPSHIP_VENDOR_TEST_RESET_DISABLED", context: { vendorId: 1, incompleteCommand: false, retryable: false } });
  assert.deepEqual(queries, [[key]]);
  console.log("fresh-reset");
}

async function refuseCancellation(kind: "invalidated" | "mixed"): Promise<void> {
  const reason = "Payment hold expired before wallet funds were available.";
  const candidate: DropshipOrderCancellationCandidate = {
    intakeId: 1, attemptCount: 1, vendorId: 2, storeConnectionId: 4,
    platform: kind === "mixed" ? "ebay" : "shopify", externalOrderId: "1234567890", externalOrderNumber: null,
    sourceOrderId: null, orderedAt: null, rejectionReason: reason, cancellationStatus: "payment_hold_expired",
    authorization: { reason: "payment_hold_expired", rejectionReason: reason }, onlyDropshipLines: kind !== "mixed",
  };
  const effects: string[] = [];
  const service = new DropshipOrderCancellationService({
    clock, logger, marketplaceCancellation: { cancelOrder: unexpectedIo },
    repository: {
      claimPendingCancellations: async () => [candidate],
      isDispatchAuthorized: async () => {
        effects.push("recheck");
        return kind !== "invalidated";
      },
      recordMarketplaceCancellationSuccess: unexpectedIo,
      recordMarketplaceCancellationFailure: async ({ errorCode, retryable }) => {
        assert.equal(retryable, false);
        effects.push(errorCode);
        return true;
      },
    },
  });
  const result = await service.processPendingCancellations({ workerId: "fixture" });
  assert.deepEqual(result, { claimed: 1, attempted: 1, succeeded: 0, retrying: 0, failed: 1 });
  assert.deepEqual(effects, kind === "mixed"
    ? ["DROPSHIP_ORDER_CANCELLATION_HAS_NON_DROPSHIP_LINES"]
    : ["recheck", "DROPSHIP_ORDER_CANCELLATION_AUTHORIZATION_REQUIRED"]);
  console.log(`${kind}-cancellation`);
}

function shopifyTarget(): WithdrawalTarget {
  const target = {
    platform: "shopify", environment: "production", vendorId: 2, storeConnectionId: 4, productId: 5,
    productVariantId: 6, listingId: 8, lastPushJobId: 9, lastPushJobItemId: 10, shopDomain: "fixture.myshopify.com",
    accountId: "1234", sku: "CARD-1", marketplaceId: null, verifyOnly: false,
    externalListingId: "gid://shopify/Product/20", externalOfferId: "gid://shopify/ProductVariant/21",
  } satisfies WithdrawalTarget;
  return target;
}

// The disposable PostgreSQL suite exercises actual lock waits and commit timing.
// Here verify the repository still binds the strict deadline on BOTH paths and
// cannot record a send or a late outcome when the lease lookup returns no row.
async function refuseExpiredWithdrawal(): Promise<void> {
  const target = shopifyTarget();
  const claim: WithdrawalClaim = {
    id: 11, version: 7, storeId: target.storeConnectionId, vendorId: target.vendorId,
    startedAt: new Date("2026-10-14T23:58:00Z"), attempts: 0, action: { kind: "item", target },
  };
  const events: string[] = [];
  const client = {
    release: () => events.push("release"),
    query: async (sql: string, params?: unknown[]) => {
      const command = sql.trim().replace(/\s+/g, " ");
      if (command === "BEGIN" || command === "COMMIT" || command === "SET LOCAL lock_timeout='2s'") {
        events.push(command);
        return { rows: [], rowCount: 0 };
      }
      if (/^SELECT .* FROM dropship\.dropship_store_connections WHERE id=\$1 FOR UPDATE$/.test(command)) {
        assert.deepEqual(params, [claim.storeId]);
        events.push("store");
        return { rowCount: 1, rows: [{
          id: claim.storeId, vendor_id: claim.vendorId, status: "connected", platform: target.platform,
          external_account_id: target.accountId, external_account_identity_scheme: "provider_user_id",
          external_account_verified_at: clock.now(), provider_environment: target.environment,
          shop_domain: target.shopDomain, last_order_sync_at: null, setup_status: "ready",
        }] };
      }
      assert.match(command, /^SELECT \* FROM dropship\.dropship_store_withdrawals WHERE .* AND next_at\s*>\s*\$5 FOR UPDATE$/);
      assert.deepEqual(params, [claim.id, claim.version, claim.storeId, claim.vendorId, clock.now()]);
      events.push("expired");
      return { rows: [], rowCount: 0 };
    },
  };
  const repository = new PgWithdrawalRepository({ connect: async () => client } as unknown as Pool, clock);
  assert.equal(await repository.authorizeSend(claim, clock.now()), false);
  await repository.settle(claim, { kind: "confirmed", code: "EXPIRED" }, clock.now(), clock.now());
  const denied = ["BEGIN", "SET LOCAL lock_timeout='2s'", "store", "expired", "COMMIT", "release"];
  assert.deepEqual(events, [...denied, ...denied]);
  console.log("expired-withdrawal");
}

async function refuseLostWithdrawal(): Promise<void> {
  const target = shopifyTarget();
  const effects: string[] = [];
  const published = { count: 1, precision: "EXACT" };
  const provider = new ShopifyWithdrawalProvider({
    now: clock.now, env: {},
    credentials: { loadForStoreConnection: async () => ({
      platform: target.platform, vendorId: target.vendorId, storeConnectionId: target.storeConnectionId,
      providerEnvironment: target.environment, status: "connected", shopDomain: target.shopDomain,
      externalAccountId: target.accountId, externalAccountIdentityScheme: "provider_user_id",
      externalAccountVerifiedAt: clock.now(), externalDisplayName: null, config: {},
      accessToken: "fixture", accessTokenRef: "fixture", accessTokenExpiresAt: null,
      refreshToken: null, refreshTokenRef: null, refreshTokenExpiresAt: null,
    }) },
    fetchImpl: async (_, init) => {
      const { query } = JSON.parse(String(init?.body));
      if (typeof query !== "string" || !/^\s*query\s/.test(query) || /\bmutation\b/i.test(query)) unexpectedIo();
      effects.push("inspect");
      return Response.json({ data: {
        shop: { id: `gid://shopify/Shop/${target.accountId}`, myshopifyDomain: target.shopDomain },
        product: {
          id: target.externalListingId, status: "ACTIVE", published, includingFuture: published,
          listing: { type: "single_line_text_field", value: "8" },
          push: { type: "single_line_text_field", value: "dropship-listing-push:job:9:10" },
          variants: { nodes: [{ id: target.externalOfferId, sku: target.sku }], pageInfo: { hasNextPage: false } },
        },
      } });
    },
  });
  const result = await provider.withdraw(target, async () => {
    effects.push("lost");
    return false;
  });
  assert.deepEqual(result, { kind: "review", code: "SHOPIFY_SEND_NOT_AUTHORIZED" });
  assert.deepEqual(effects, ["inspect", "lost"]);
  console.log("lost-withdrawal");
}

// Each case emits its own receipt only after all side-effect assertions finish.
async function run(): Promise<void> {
  await refuseFreshReset();
  await refuseCancellation("invalidated");
  await refuseCancellation("mixed");
  await refuseExpiredWithdrawal();
  await refuseLostWithdrawal();
}

run().catch(() => {
  // The supervising process reports the first missing receipt without exposing request data.
  process.exitCode = 1;
});
