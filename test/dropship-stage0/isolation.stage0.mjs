import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { resolve4 } from "node:dns/promises";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { connect as h2 } from "node:http2";
import { connect } from "node:net";
import { connect as tls } from "node:tls";
import { Worker } from "node:worker_threads";
import pg from "pg";
import Stripe from "stripe";
import { expect, it, vi } from "vitest";
import { EbayApiClient } from "../../server/modules/channels/adapters/ebay/ebay-api.client";
import { DropshipWorkerOpsService } from "../../server/modules/dropship/application/dropship-worker-ops-service";
import { PgDropshipMarketplaceCredentialRepository } from "../../server/modules/dropship/infrastructure/dropship-marketplace-credentials";
import { SmtpDropshipNotificationEmailSender } from "../../server/modules/dropship/infrastructure/dropship-notification-email.sender";
import { ShopifyDropshipListingPushProvider } from "../../server/modules/dropship/infrastructure/dropship-shopify-listing-push.provider";
import { StripeDropshipFundingProvider } from "../../server/modules/dropship/infrastructure/dropship-stripe-funding.provider";
import { startDropshipWorkerSchedule } from "../../server/modules/dropship/infrastructure/dropship-worker-schedule";
import { sendOmsOpsAlert } from "../../server/modules/oms/application/oms-ops-alert.service";
import { createShipStationReturnLabelAdapter } from "../../server/modules/shipping-engine/infrastructure/shipstation-return-label.adapter";

vi.mock("../../server/modules/oms/application/ops-health.service", () => ({ getOmsOpsHealth: vi.fn() }));

const guard = globalThis.stage0Guard;
if (!guard) throw new Error("Run only through the Stage 0 runner");
const now = new Date("2026-10-01T00:00:00Z");
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

// Providers can translate the error. Require an actual refusal at the expected transport,
// so a configuration error, missing field or provider validation failure cannot pass.
async function refused(name, transport, invoke) {
  const blocked = [];
  await expect(guard.probe(name, blocked, async () => invoke())).rejects.toThrow();
  expect(blocked).toEqual(Array.isArray(transport) ? transport : [transport]);
}

it.each([
  ["external", "fetch", () => fetch("https://example.invalid")],
  ["spoof", "fetch", () => fetch("http://127.0.0.1.example.invalid")],
  ["other-local-service", "fetch", () => fetch("http://127.0.0.1:5000")],
  ["http", "http", () => get("http://example.invalid")],
  ["http2", "http2", () => h2("https://example.invalid")],
  ["tls", "tls", () => tls(443, "192.0.2.1")],
  ["tcp", "tcp", () => connect(443, "192.0.2.1")],
  ["socket-path", "tcp", () => connect({ path: "/tmp/example.sock" })],
  ["dns", "dns", () => resolve4("example.invalid")],
  ["udp", "udp", () => {
    const socket = createSocket("udp4");
    try { socket.send("probe", 1234, "192.0.2.1"); }
    finally { socket.close(); }
  }],
  ["public-listener", "listen", () => createServer().listen(0)],
  ["worker", "worker", () => new Worker("invalid")],
  ["websocket", "websocket", () => new WebSocket("wss://example.invalid")],
  ["child-process", "child", () => spawn("stage0-invalid")],
  ["remote-database", "tcp", () => new pg.Client({ host: "192.0.2.1", port: 5432 }).connect()],
  ["other-local-database", "tcp", () => new pg.Client({ host: "127.0.0.1", port: 1 }).connect()],
])("refuses %s before dispatch", refused);

it("connects only to the fresh loopback cluster and isolates two synthetic vendors", async () => {
  const url = new URL(process.env.ECHELON_TEST_DATABASE_URL);
  url.pathname = "/stage0_fixtures";
  const pool = new pg.Pool({ connectionString: url.href, ssl: false });
  try {
    const result = await pool.query("SELECT host(inet_server_addr()) AS host, current_user AS role, current_setting('is_superuser') AS privileged");
    expect(result.rows).toEqual([{ host: "127.0.0.1", role: "stage0", privileged: "off" }]);

    await pool.query(`
      BEGIN;
      CREATE SCHEMA dropship;
      CREATE TABLE dropship.dropship_store_connections (
        id int PRIMARY KEY, vendor_id int NOT NULL, platform text, external_account_id text,
        provider_environment text, external_account_identity_scheme text, external_account_verified_at timestamptz,
        external_display_name text, shop_domain text, access_token_ref text, refresh_token_ref text,
        token_expires_at timestamptz, status text, config jsonb
      );
      CREATE TABLE dropship.dropship_store_connection_tokens (
        store_connection_id int REFERENCES dropship.dropship_store_connections,
        token_kind text, token_ref text PRIMARY KEY, key_id text, ciphertext text, iv text,
        auth_tag text, expires_at timestamptz
      );
      INSERT INTO dropship.dropship_store_connections (id, vendor_id, platform, access_token_ref, status)
        VALUES (101, 1, 'shopify', 'fixture-a', 'connected'), (202, 2, 'shopify', 'fixture-b', 'connected');
      INSERT INTO dropship.dropship_store_connection_tokens (store_connection_id, token_kind, token_ref)
        VALUES (101, 'access', 'fixture-a'), (202, 'access', 'fixture-b');
      COMMIT;
    `);
    const open = vi.fn(() => "fixture");
    const repository = new PgDropshipMarketplaceCredentialRepository(pool, { tokenCipher: { open }, logger });
    const load = (vendorId, storeConnectionId) => repository.loadForStoreConnection({ vendorId, storeConnectionId, platform: "shopify" });
    await expect(load(1, 202)).rejects.toMatchObject({ code: "DROPSHIP_STORE_CONNECTION_NOT_FOUND" });
    await expect(load(2, 101)).rejects.toMatchObject({ code: "DROPSHIP_STORE_CONNECTION_NOT_FOUND" });
    expect(open).not.toHaveBeenCalled();
    await expect(load(1, 101)).resolves.toMatchObject({ vendorId: 1, accessTokenRef: "fixture-a" });
    await expect(load(2, 202)).resolves.toMatchObject({ vendorId: 2, accessTokenRef: "fixture-b" });
    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    await pool.end();
  }
});

const health = {
  status: "critical", counts: { critical: 1, warning: 0 },
  issues: [{ severity: "critical", code: "STAGE0", count: 1, message: "Synthetic incident" }],
};

it("denies a misrouted page and sends the retry to an owned HTTP sink", async () => {
  const sent = [];
  const server = createServer((request, response) => {
    guard.receipt("page", request.method, request.url === "/page" ? "captured" : "unexpected");
    sent.push([request.method, request.url]);
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const page = webhookUrl => sendOmsOpsAlert(health, { webhookUrl, nowMs: now.getTime() });
    await refused("page", "fetch", () => page("https://paging.invalid"));
    expect(sent).toEqual([]);
    expect(await page("http://127.0.0.1:" + server.address().port + "/page")).toMatchObject({ sent: true });
    expect(sent).toEqual([["POST", "/page"]]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

it("blocks the wallet provider through Stripe's installed SDK", async () => {
  const stripeClient = new Stripe("sk_test_stage0_fixture", { maxNetworkRetries: 0, telemetry: false });
  const provider = new StripeDropshipFundingProvider({ stripeClient }, logger);
  // Stripe's NodePlatformFunctions.getUname first attempts a child process for the User-Agent.
  await refused("payment", ["child", "https"], () => provider.createStripeAutoReloadPaymentIntent({
    vendorId: 1, fundingMethodId: 1, rail: "stripe_card", amountCents: 100, cardFee: null, currency: "usd",
    providerCustomerId: "cus_stage0", providerPaymentMethodId: "pm_stage0", reason: "minimum_balance",
    intakeId: null, requiredBalanceCents: null, idempotencyKey: "stage0:reload:1", now,
  }));
});

it("blocks SMTP through the installed Nodemailer transport", async () => {
  vi.stubEnv("SMTP_HOST", "192.0.2.1");
  vi.stubEnv("SMTP_PORT", "587");
  vi.stubEnv("SMTP_USER", "sender@example.invalid");
  vi.stubEnv("SMTP_PASS", "fixture");
  try {
    await refused("mail", "tcp", () => new SmtpDropshipNotificationEmailSender().send({
      toEmail: "vendor@example.invalid", title: "Fixture", eventType: "test", message: null, payload: {},
    }));
  } finally {
    vi.unstubAllEnvs();
  }
});

it("blocks a ShipStation label purchase", async () => {
  const adapter = createShipStationReturnLabelAdapter({ apiKey: "stage0-fixture" });
  const address = {
    name: "Synthetic", addressLine1: "1 Example Road", city: "Albany",
    state: "NY", postalCode: "12207", countryCode: "US", phone: "5550101000",
  };
  await refused("shipping", "fetch", () => adapter.purchase({
    externalShipmentId: "stage0-1", rmaNumber: "RMA-1", carrierId: "se-101", serviceCode: "ups_ground",
    shipFrom: address, shipTo: { ...address, addressLine1: "2 Example Road" },
    parcel: { weightGrams: 500, dimensionsInches: { length: 12, width: 8, height: 4 } },
  }));
});

it("blocks an eBay inventory mutation", async () => {
  const api = new EbayApiClient({ getAccessToken: async () => "fixture" }, 202, "production", {
    quantityAdmission: async () => ({ reducing: async (_sku, run) => run() }),
  });
  await refused("ebay", "fetch", () => api.deleteInventoryItem("STAGE0"));
});

function pushListing() {
  const provider = new ShopifyDropshipListingPushProvider({
    loadForStoreConnection: async () => ({
      vendorId: 1, storeConnectionId: 101, platform: "shopify", shopDomain: "stage0-fixture.myshopify.com",
      config: {}, accessToken: "fixture", status: "connected",
    }),
  });
  return provider.pushListing({
    vendorId: 1, storeConnectionId: 101, listingId: 1, idempotencyKey: "stage0:listing:1",
    existingExternalListingId: null, productVariantId: 1, platform: "shopify",
    listingIntent: { sku: "STAGE0", title: "Fixture", listingMode: "live", priceCents: 100, imageUrls: [] },
  });
}

it("blocks a Shopify listing from the staff sweep and records failed status", async () => {
  const recordWorkerSweep = vi.fn();
  const service = new DropshipWorkerOpsService({
    repository: { recordWorkerSweep }, logger, clock: { now: () => now },
    runners: { listing_push: { run: pushListing } },
  });
  await refused("staff-shopify", "fetch", () => service.runSweep({
    worker: "listing_push", actor: { actorType: "admin", actorId: "stage0" }, idempotencyKey: "stage0:sweep:1",
  }));
  expect(recordWorkerSweep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: "failed" }));
});

it("blocks Shopify separately through an explicitly started worker schedule", async () => {
  vi.useFakeTimers();
  const attempts = [];
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const { handle, initialDelayMs } = startDropshipWorkerSchedule({
    name: "listingPush", intervalMs: 1000, environment: {},
    run: () => guard.probe("scheduled-shopify", attempts, pushListing),
  });
  try {
    await vi.advanceTimersByTimeAsync(initialDelayMs);
    expect(attempts).toEqual(["fetch"]);
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: "NON_OVERLAPPING_SCHEDULED_TASK_FAILED" }));
  } finally {
    handle.stop();
    errors.mockRestore();
    vi.useRealTimers();
  }
});
