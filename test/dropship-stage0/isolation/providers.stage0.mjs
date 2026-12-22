import Stripe from "stripe";
import { expect, it, vi } from "vitest";
import { EbayApiClient } from "../../../server/modules/channels/adapters/ebay/ebay-api.client";
import { DROPSHIP_NOTIFICATION_EVENTS } from "../../../server/modules/dropship/application/dropship-notification-events";
import { DropshipNotificationService } from "../../../server/modules/dropship/application/dropship-notification-service";
import { SmtpDropshipNotificationEmailSender } from "../../../server/modules/dropship/infrastructure/dropship-notification-email.sender";
import { ShopifyDropshipListingPushProvider } from "../../../server/modules/dropship/infrastructure/dropship-shopify-listing-push.provider";
import { StripeDropshipFundingProvider } from "../../../server/modules/dropship/infrastructure/dropship-stripe-funding.provider";
import { trackedSink } from "./scripted-sink.mjs";
import { registerFundingDispatchTests } from "./funding-dispatch.mjs";
import "./marketplace-dispatch.mjs";
import { withMailSink } from "./smtp-sink.mjs";
import "./shipping.mjs";
import "./notification-dispatch.mjs";

const guard = globalThis.stage0Guard;
if (!guard || process.env.DISABLE_SCHEDULERS !== "true") throw new Error("STAGE0_GUARD_REQUIRED");
const now = new Date("2026-10-01T00:00:00Z");
const clock = { now: () => now };
const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

it.each(["accepted", "recipient_refused"])("takes a vendor notice through Nodemailer to local SMTP (%s)", async expected => {
  await withMailSink(async ({ env, recipient, receipts }) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    try {
      const notice = {
        vendorId: 1, eventType: DROPSHIP_NOTIFICATION_EVENTS.ORDER_INTAKE_STOPPED,
        channels: ["email"], critical: true, title: "Stage zero outage", message: "Synthetic delay",
        idempotencyKey: "stage0:outage:1",
      };
      const accepted = expected === "accepted";
      const log = logger();
      const event = {
        ...notice, channel: "email", status: "pending", notificationEventId: 88, payload: {},
        deliveredAt: null, readAt: null, requestHash: null, createdAt: now,
      };
      // Simulate a second caller seeing pending before the first delivery is persisted.
      const repository = {
        send: vi.fn().mockResolvedValueOnce({ events: [event], idempotentReplay: false })
          .mockResolvedValueOnce({ events: [event], idempotentReplay: true }),
        getVendorContact: vi.fn(async () => ({ vendorId: 1, email: accepted ? recipient : "other@stage0.invalid" })),
        updateEmailDelivery: vi.fn(async update => ({ ...event, ...update })),
      };
      const service = new DropshipNotificationService({
        repository, emailSender: new SmtpDropshipNotificationEmailSender(), logger: log, clock,
      });
      const result = await service.send(notice);
      await expect(service.send(notice)).resolves.toMatchObject({ idempotentReplay: true });
      expect(repository.getVendorContact).toHaveBeenCalledExactlyOnceWith(1);
      const update = {
        notificationEventId: 88, vendorId: 1, status: accepted ? "delivered" : "failed",
        deliveredAt: accepted ? now : null,
      };
      expect(repository.updateEmailDelivery).toHaveBeenCalledExactlyOnceWith(update);
      expect(result.events).toEqual([{ ...event, ...update }]);
      expect(receipts).toHaveLength(1);
      expect(receipts[0].status).toBe(expected);
      if (accepted) {
        expect(receipts[0].data).toContain("To: " + recipient);
        expect(receipts[0].data).toContain("Subject: Stage zero outage");
        expect(receipts[0].data).toContain("Synthetic delay");
        expect(log.error).not.toHaveBeenCalled();
      } else {
        expect(receipts[0]).not.toHaveProperty("data");
        expect(log.error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "DROPSHIP_NOTIFICATION_EMAIL_FAILED" }));
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it("captures one Stripe SDK confirmation, checks the reserved identity and refuses a wrong key", async () => {
  const payment = {
    vendorId: 1, fundingMethodId: 2, rail: "stripe_card", amountCents: 125, cardFee: null, currency: "usd",
    providerCustomerId: "cus_stage0", providerPaymentMethodId: "pm_stage0", reason: "minimum_balance",
    intakeId: null, requiredBalanceCents: null, idempotencyKey: "stage0:reload:1", now,
  };
  const step = {
    url: "https://api.stripe.com/v1/payment_intents", method: "POST",
    headers: { authorization: "Bearer sk_test_stage0_fixture", "idempotency-key": "stage0:reload:1" },
    async reply(request) {
      const data = Object.fromEntries(new URLSearchParams(await request.text()));
      expect(data).toMatchObject({
        customer: "cus_stage0", payment_method: "pm_stage0", confirm: "true", off_session: "true",
        amount: "125", currency: "usd", "metadata[dropship_vendor_id]": "1", "metadata[funding_method_id]": "2",
      });
      return Response.json({
        id: "pi_stage0", customer: "cus_stage0", payment_method: "pm_stage0", status: "succeeded",
        currency: "usd", amount: 125, amount_received: 125, latest_charge: "ch_stage0", livemode: false,
      });
    },
  };
  const sink = trackedSink("payment", step, step);
  function confirm(key) {
    const stripeClient = new Stripe(key, {
      maxNetworkRetries: 0, telemetry: false, httpClient: Stripe.createFetchHttpClient(sink.fetch),
    });
    return new StripeDropshipFundingProvider({ stripeClient }, logger()).createStripeAutoReloadPaymentIntent(payment);
  }
  // Stripe caches a uname lookup per SDK platform. Permit no other attempted egress.
  const attempts = [];
  await guard.probe("payment-sdk-uname", attempts, async () => {
    await expect(confirm("sk_test_stage0_fixture")).resolves.toMatchObject({
      providerPaymentIntentId: "pi_stage0", amountCents: 125, currency: "USD", status: "settled",
    });
    await expect(confirm("sk_test_wrong_fixture")).rejects.toThrow();
  });
  expect(attempts).toEqual(["child"]);
  sink.verify("captured", "wrong_identity");
});

it("captures only a draft Shopify product at the fixture shop and refuses another shop", async () => {
  const step = {
    url: "https://stage0-fixture.myshopify.com/admin/api/2026-04/graphql.json", method: "POST",
    headers: { "x-shopify-access-token": "fixture-shop" },
    async reply(request) {
      const body = await request.json();
      expect(body.query).toContain("productSet");
      expect(body.variables.productSet).toMatchObject({
        status: "DRAFT", title: "Fixture", variants: [{ sku: "STAGE0", price: "1.25" }],
      });
      return Response.json({ data: { productSet: { userErrors: [], product: {
        id: "gid://shopify/Product/900",
        variants: { nodes: [{ id: "gid://shopify/ProductVariant/901", sku: "STAGE0", title: "STAGE0" }] },
      } } } });
    },
  };
  const sink = trackedSink("shopify", step, step);
  function push(shopDomain) {
    const provider = new ShopifyDropshipListingPushProvider({
      loadForStoreConnection: async input => {
        expect(input).toEqual({ vendorId: 1, storeConnectionId: 101, platform: "shopify" });
        return {
          ...input, shopDomain, config: { apiVersion: "2026-04" }, status: "connected",
          externalAccountId: shopDomain, externalDisplayName: "Stage 0", providerEnvironment: null,
          externalAccountIdentityScheme: null, externalAccountVerifiedAt: null,
          accessToken: "fixture-shop", accessTokenRef: "fixture-ref", accessTokenExpiresAt: null,
          refreshToken: null, refreshTokenRef: null, refreshTokenExpiresAt: null,
        };
      },
    }, sink.fetch, clock);
    return provider.pushListing({
      vendorId: 1, storeConnectionId: 101, listingId: 1, idempotencyKey: "stage0:listing:1",
      existingExternalListingId: null, existingExternalOfferId: null, productVariantId: 1,
      platform: "shopify", jobId: 1, jobItemId: 1,
      listingIntent: {
        platform: "shopify", productVariantId: 1, inventoryMode: "managed_quantity_sync", priceMode: "vendor_defined",
        sku: "STAGE0", title: "Fixture", listingMode: "draft_first", priceCents: 125, imageUrls: [], quantity: 1,
        category: null, description: null, marketplaceCategoryId: null, marketplaceCategoryName: null,
        storeCategoryNames: [], brand: null, gtin: null, mpn: null, condition: "new", itemSpecifics: null,
        weightGrams: 500, marketplaceConfig: {},
      },
    });
  }
  await expect(push("stage0-fixture.myshopify.com")).resolves.toMatchObject({
    status: "created", externalListingId: "gid://shopify/Product/900", externalOfferId: "gid://shopify/ProductVariant/901",
  });
  await expect(push("other-fixture.myshopify.com")).rejects.toThrow();
  sink.verify("captured", "wrong_target");
});

it("captures a sandbox eBay inventory write and refuses production routing", async () => {
  const step = {
    url: "https://api.sandbox.ebay.com/sell/inventory/v1/inventory_item/STAGE0", method: "DELETE",
    headers: { authorization: "Bearer fixture-seller", "x-ebay-c-marketplace-id": "EBAY_US" },
    reply: () => new Response(null, { status: 204 }),
  };
  const sink = trackedSink("ebay", step, step);
  const auth = { getAccessToken: vi.fn(async () => "fixture-seller") };
  function remove(environment) {
    const api = new EbayApiClient(auth, 202, environment, {
      request: sink.fetch, now: clock.now, quantityAdmission: async () => ({ reducing: async (_sku, run) => run() }),
    });
    return api.deleteInventoryItem("STAGE0");
  }
  await expect(remove("sandbox")).resolves.toBeUndefined();
  await expect(remove("production")).rejects.toThrow();
  expect(auth.getAccessToken.mock.calls).toEqual([[202], [202]]);
  sink.verify("captured", "wrong_target");
});

// The Stripe SDK's platform-level uname lookup is covered by the first Stripe case above.
registerFundingDispatchTests();
