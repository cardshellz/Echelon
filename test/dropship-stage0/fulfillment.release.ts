import { expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { EbayOrder } from "../../server/modules/channels/adapters/ebay/ebay-types";
import { EbayDropshipOrderIntakeProvider } from "../../server/modules/dropship/infrastructure/dropship-ebay-order-intake.provider";
import { recordDropshipOrderIntakeInputSchema } from "../../server/modules/dropship/application/dropship-order-intake-service";
import { PgDropshipReturnIntakeRepository } from "../../server/modules/dropship/infrastructure/dropship-return-intake.repository";
import { buildEbayReturnIntakeDraft } from "../../server/modules/dropship/infrastructure/dropship-ebay-return-intake.mapper";
import { mapDraftItemsToOrder } from "../../server/modules/dropship/application/dropship-return-intake-service";
import { DropshipOrderAcceptanceWorkflowService } from "../../server/modules/dropship/application/dropship-order-acceptance-workflow-service";
import { PgDropshipOrderAcceptanceWorkflowRepository } from "../../server/modules/dropship/infrastructure/dropship-order-acceptance-workflow.repository";
import { EbayDropshipOrderCancellationProvider } from "../../server/modules/dropship/infrastructure/dropship-ebay-order-cancellation.provider";
import { PgDropshipOrderProcessingRepository } from "../../server/modules/dropship/infrastructure/dropship-order-processing.repository";

vi.mock("../../server/db", () => ({ pool: {} }));

// Synthetic eBay responses and local repository rows only.
const clock = { now: () => new Date("2026-05-03T15:00:00Z") };
const connection = {
  vendorId: 10, storeConnectionId: 22, platform: "ebay" as const,
  lastOrderSyncAt: new Date("2026-05-03T14:00:00Z"),
  dropshipListingIds: ["listing-1"],
  itemNumbers: [{ listingId: 1, externalListingId: "listing-1" }],
  listingSkus: [{ listingId: 1, sku: "SKU-101" }],
};
const credentials = {
  async loadForStoreConnection() {
    return { vendorId: 10, storeConnectionId: 22, platform: "ebay" as const, status: "connected" as const,
      providerEnvironment: "sandbox" as const, externalAccountIdentityScheme: "provider_user_id" as const,
      externalAccountVerifiedAt: clock.now(), shopDomain: null, externalAccountId: "seller-1",
      externalDisplayName: "seller-1", config: { marketplaceId: "EBAY_US" },
      accessToken: "synthetic", accessTokenRef: "offline", accessTokenExpiresAt: new Date("2026-05-03T16:00:00Z"),
      refreshToken: "synthetic", refreshTokenRef: "offline-refresh", refreshTokenExpiresAt: null };
  },
  async replaceTokens(): Promise<never> { throw new Error("unexpected refresh"); },
};
function money(value: string) { return { value, currency: "USD" }; }
function sale(): EbayOrder {
  return {
    orderId: "11-11111-11111", creationDate: "2026-05-03T14:30:00Z", lastModifiedDate: "2026-05-03T14:35:00Z",
    orderFulfillmentStatus: "NOT_STARTED", orderPaymentStatus: "PAID", sellerId: "seller-1",
    buyer: { username: "buyer-1" }, pricingSummary: { priceSubtotal: money("10.00"), deliveryCost: money("2.00"), total: money("12.00") },
    fulfillmentStartInstructions: [{ fulfillmentInstructionsType: "SHIP_TO", shippingStep: {
      shippingServiceCode: "USPS_FIRST_CLASS", shipTo: { fullName: "Buyer", contactAddress: {
        addressLine1: "1 Main St", city: "New York", stateOrProvince: "NY", postalCode: "10001", countryCode: "US" } },
    }}],
    lineItems: [{ lineItemId: "line-1", legacyItemId: "listing-1", sku: "SKU-101", title: "A",
      quantity: 2, lineItemCost: money("10.00"), total: money("10.00"), lineItemFulfillmentStatus: "NOT_STARTED" }],
  };
}
async function fetchOrders(orders: EbayOrder[]) {
  const fetchImpl: typeof fetch = async () => {
    return Response.json({ orders, total: orders.length, limit: 50, offset: 0 });
  };
  const provider = new EbayDropshipOrderIntakeProvider(credentials, fetchImpl, clock);
  return provider.fetchOrders({ connection, since: connection.lastOrderSyncAt, until: clock.now() });
}

it("O02.shipped excludes a completed partner line when only seller-owned items remain", async () => {
  const order = sale();
  order.orderFulfillmentStatus = "IN_PROGRESS";
  order.lineItems = [
    { ...order.lineItems[0], lineItemFulfillmentStatus: "FULFILLED" },
    { ...order.lineItems[0], lineItemId: "line-own", legacyItemId: "own", sku: "OWN", title: "Other" },
  ];
  order.pricingSummary = { priceSubtotal: money("20.00"), deliveryCost: money("2.00"), total: money("22.00") };
  expect((await fetchOrders([order])).orders).toHaveLength(0);
});

it("O02.partial withholds an in-progress line with unknown remaining quantity", async () => {
  const order = sale();
  order.orderFulfillmentStatus = "IN_PROGRESS";
  order.lineItems[0].lineItemFulfillmentStatus = "IN_PROGRESS";
  expect((await fetchOrders([order])).orders).toHaveLength(0);
});

it("O02.control imports untouched demand and excludes a completed order", async () => {
  const order = sale();
  const open = await fetchOrders([order]);
  expect(open.orders).toHaveLength(1);
  expect(open.orders[0].input.normalizedPayload.lines).toMatchObject([{ externalLineItemId: "line-1", quantity: 2 }]);
  order.orderFulfillmentStatus = "FULFILLED";
  order.lineItems[0].lineItemFulfillmentStatus = "FULFILLED";
  expect((await fetchOrders([order])).orders).toHaveLength(0);
});

it("O05.malformed keeps a valid sale and cancellation when another sale has invalid retail precision", async () => {
  const valid = sale();
  const cancelled = { ...sale(), orderId: "22-22222-22222", cancelStatus: { cancelState: "CANCELED" } };
  const malformed = { ...sale(), orderId: "33-33333-33333" };
  malformed.pricingSummary.total = money("10.009");
  const batch = await fetchOrders([valid, cancelled, malformed]);
  expect(batch.orders.filter(row => row.externalOrderId === valid.orderId)).toHaveLength(1);
  expect(batch.cancelledOrders).toContainEqual({ externalOrderId: cancelled.orderId });
  expect(batch.orders.map(row => row.externalOrderId)).not.toContain(cancelled.orderId);
});

it("O03.accept quotes the same vendor-owned variant as the worker before staging", async () => {
  const result = await fetchOrders([sale()]);
  const intake = recordDropshipOrderIntakeInputSchema.parse(result.orders[0].input);
  const stored = { id: 12, vendor_id: 10, store_connection_id: 22, normalized_payload: intake.normalizedPayload,
    config: { orderProcessing: { defaultWarehouseId: 8 } }, staged_shipping_quote_snapshot_id: null };
  const pool = {
    async query(sql: string, params: unknown[]) {
      if (sql.includes("FROM dropship.dropship_order_intake")) return { rows: [stored] };
      if (sql.includes("FROM dropship.dropship_vendor_listings")) {
        expect(params.slice(0, 2)).toEqual([10, 22]);
        return { rows: [{
          listing_id: 1, product_id: 7, product_variant_id: 777, product_line_ids: [],
          category: "supplies", listing_status: "active", external_listing_id: "listing-1",
          external_offer_id: "offer-1", product_sku: "PRODUCT-101", variant_sku: "SKU-101",
          product_is_active: true, variant_is_active: true, sales_eligibility: "sellable",
        }] };
      }
      if (sql.includes("FROM dropship.dropship_catalog_rules")) {
        return { rows: [{
          id: 1, revision_id: 1, scope_type: "catalog", action: "include", product_line_id: null,
          product_id: null, product_variant_id: null, category: null, priority: 0, is_active: true,
          starts_at: null, ends_at: null, notes: null, metadata: null, created_at: clock.now(), updated_at: clock.now(),
        }] };
      }
      throw new Error("Unexpected acceptance query");
    },
  } as unknown as Pool;
  const worker = new PgDropshipOrderProcessingRepository(pool);
  const mapped = await worker.resolveQuoteItems({
    intake: {
      intakeId: 12, vendorId: 10, storeConnectionId: 22, platform: "ebay", externalOrderId: intake.externalOrderId,
      status: "processing", paymentHoldExpiresAt: null, processingAttemptCount: 0, normalizedPayload: intake.normalizedPayload,
    },
    now: clock.now(),
  });
  expect(mapped).toMatchObject([{ productVariantId: 777, quantity: 2 }]);
  const repository = new PgDropshipOrderAcceptanceWorkflowRepository(pool);
  const quote = vi.fn(async () => ({ quoteSnapshotId: 91 }));
  const acceptOrder = vi.fn(async () => ({ outcome: "accepted", idempotentReplay: false }));
  const deps = {
    repository,
    vendorProvisioning: { provisionForMember: async () => ({ vendor: { vendorId: 10 } }) },
    shippingQuoteService: { quote, replayQuoteSnapshot: vi.fn() },
    acceptanceService: { acceptOrder },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const service = new DropshipOrderAcceptanceWorkflowService(
    deps as unknown as ConstructorParameters<typeof DropshipOrderAcceptanceWorkflowService>[0],
  );
  await service.acceptOrderForMember("member-1", { intakeId: 12, idempotencyKey: "offline-accept-12" });
  expect(quote).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    vendorId: 10, storeConnectionId: 22, items: [{ productVariantId: 777, quantity: 2 }],
  }));
  expect(acceptOrder).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    vendorId: 10, storeConnectionId: 22, intakeId: 12, shippingQuoteSnapshotId: 91,
  }));
});

it("C05.pending an empty HTTP 202 is not a final cancellation", async () => {
  const transport = vi.fn(async () => new Response(null, { status: 202 }));
  const provider = new EbayDropshipOrderCancellationProvider(credentials, transport, clock);
  const confirmClaim = vi.fn(async () => undefined);
  const result = await provider.cancelOrder({
    intakeId: 12, vendorId: 10, storeConnectionId: 22, platform: "ebay", externalOrderId: sale().orderId,
    externalOrderNumber: null, sourceOrderId: null, orderedAt: sale().creationDate, reason: "payment_hold_expired",
    idempotencyKey: "offline-cancel-12",
  }, confirmClaim);
  expect(confirmClaim).toHaveBeenCalledTimes(1);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(confirmClaim.mock.invocationCallOrder[0]).toBeLessThan(transport.mock.invocationCallOrder[0]);
  expect(["pending", "unconfirmed", "unknown"]).toContain(result.status);
});

it("O08.variant uses the exact accepted line before a shared SKU on returns", async () => {
  const result = await fetchOrders([sale()]);
  const intake = recordDropshipOrderIntakeInputSchema.parse(result.orders[0].input);
  const line = intake.normalizedPayload.lines[0];
  const stored = {
    id: 12, vendor_id: 10, store_connection_id: 22, oms_order_id: 24,
    normalized_payload: {
      ...intake.normalizedPayload,
      lines: [
        { ...line, productVariantId: 777, unitRetailPriceCents: 500 },
        { ...line, externalLineItemId: "line-2", productVariantId: 888, unitRetailPriceCents: 700 },
      ],
    },
  };
  const lookup = new PgDropshipReturnIntakeRepository({ query: async () => ({ rows: [stored] }) } as unknown as Pool);
  const order = await lookup.findIntakeOrderByExternalId({ storeConnectionId: 22, externalOrderId: intake.externalOrderId });
  if (!order) throw new Error("Missing fixture order");
  const draft = buildEbayReturnIntakeDraft({ returnCase: {
    orderId: intake.externalOrderId, returnId: "ret-001",
    lineItems: [{ lineItemId: "line-2", sku: "SKU-101", returnQuantity: 1 }],
  } });
  expect(mapDraftItemsToOrder({ draft, order })).toMatchObject([{ productVariantId: 888, quantity: 1 }]);
});
