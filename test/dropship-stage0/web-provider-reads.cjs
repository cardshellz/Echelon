// Loaded only in the compiled web test, AFTER the outbound guard. Never delegate
// to a socket, even if the request is malformed or carries a different key.
const { isDeepStrictEqual } = require("node:util");
const { Readable, Writable } = require("node:stream");
const https = require("node:https");
const { syncBuiltinESMExports } = require("node:module");

const guard = globalThis.stage0Guard;
if (!guard || process.env.STAGE0_WEB_BUNDLE !== "1" || process.env.DROPSHIP_REQUIRE_SANDBOX !== "true"
    || process.env.STRIPE_SECRET_KEY !== "sk_test_G02Fixture") {
  throw new Error("G02 web fixtures require an isolated child");
}

function refuse(route, method) {
  guard.receipt(route, method, "unexpected");
  throw new Error("Unexpected G02 provider request");
}

const shops = new Map([
  ["vendor-a.myshopify.com", { vendor: "a", shop: "10", order: "101" }],
  ["vendor-b.myshopify.com", { vendor: "b", shop: "20", order: "202" }],
]);
const orderQuery = "query DropshipSandboxOrderOwner($id: ID!) { shop { id myshopifyDomain plan { partnerDevelopment } } order(id: $id) { id } }";
const identityQuery = "query DropshipShopIdentity { shop { id myshopifyDomain plan { partnerDevelopment } } }";
const topicsQuery = "query DropshipShopifyWebhookSubscriptions( $first: Int! $after: String $topics: [WebhookSubscriptionTopic!] ) "
  + "{ webhookSubscriptions(first: $first, after: $after, topics: $topics) { nodes { id topic uri } pageInfo { hasNextPage endCursor } } }";
const paths = { APP_UNINSTALLED: "app/uninstalled", ORDERS_CREATE: "orders/create", ORDERS_PAID: "orders/paid" };

function subscriptions() {
  const nodes = Object.entries(paths).map(([topic, path], index) => ({
    id: "gid://shopify/WebhookSubscription/" + (index + 1), topic,
    uri: "https://echelon.fixture.test/api/dropship/webhooks/shopify/" + path,
  }));
  return Response.json({ data: { webhookSubscriptions: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } });
}

globalThis.fetch = async (input, init) => {
  const fail = () => refuse("shopify-read", "POST");
  let request, body;
  try {
    request = new Request(input, init);
    body = await request.json();
  } catch {
    return fail();
  }
  const domain = new URL(request.url).hostname;
  const fixture = shops.get(domain);
  if (!fixture || request.method !== "POST" || request.redirect !== "error"
      || request.headers.get("content-type") !== "application/json") return fail();
  if (fixture.vendor === "b" && request.url === "https://" + domain + "/admin/oauth/access_token") {
    if (!isDeepStrictEqual(body, { client_id: "g02-client", client_secret: process.env.DROPSHIP_SHOPIFY_API_SECRET,
      code: "g02-code", expiring: 1 })) return fail();
    guard.receipt("shopify-token", "POST", "captured");
    return Response.json({
      access_token: "fixture-g02-shopify-b",
      refresh_token: "fixture-refresh-token", expires_in: 3600, refresh_token_expires_in: 7776000,
      scope: "write_orders,write_products,read_publications,write_inventory,read_locations,write_merchant_managed_fulfillment_orders,read_returns",
    });
  }
  if (request.url !== "https://" + domain + "/admin/api/2026-04/graphql.json"
      || request.headers.get("x-shopify-access-token") !== "fixture-g02-shopify-" + fixture.vendor
      || typeof body?.query !== "string") return fail();

  const shop = { id: "gid://shopify/Shop/" + fixture.shop, myshopifyDomain: domain, plan: { partnerDevelopment: true } };
  const query = body.query.trim().replace(/\s+/g, " ");
  const matches = variables => isDeepStrictEqual(body, { query: body.query, variables });
  if (fixture.vendor === "b" && query === identityQuery && matches({})) {
    guard.receipt("shopify-identity", "POST", "captured");
    return Response.json({ data: { shop } });
  }
  if (fixture.vendor === "b" && query === topicsQuery && matches({ first: 100, after: null, topics: null })) {
    guard.receipt("shopify-topics", "POST", "captured");
    return subscriptions();
  }
  const id = body.variables?.id;
  if (query !== orderQuery || !matches({ id })
      || !["gid://shopify/Order/101", "gid://shopify/Order/202"].includes(id)) return fail();

  const owned = id === "gid://shopify/Order/" + fixture.order;
  guard.receipt("shopify-" + fixture.vendor, "POST", owned ? "captured" : "wrong_identity");
  return Response.json({ data: { shop, order: owned ? { id } : null } });
};

let accountReads = 0;
function stripeRead(options) {
  const headers = new Headers(options?.headers);
  if (options?.host !== "api.stripe.com" || Number(options.port) !== 443 || options.method !== "GET"
      || options.hostname || options.socketPath || headers.has("stripe-account") || headers.has("stripe-context")
      || headers.get("authorization") !== "Bearer sk_test_G02Fixture") return refuse("stripe-read", "GET");
  if (options.path === "/v1/account") {
    // A failed verification must allow a retry without unlocking hydration.
    const mismatch = ++accountReads === 1;
    guard.receipt("stripe-account", "GET", mismatch ? "wrong_identity" : "captured");
    return { id: mismatch ? "acct_OtherFixture" : "acct_G02Fixture", object: "account" };
  }
  if (options.path !== "/v1/payment_methods/pm_G02Fixture") return refuse("stripe-read", "GET");
  guard.receipt("stripe-method", "GET", "captured");
  return { id: "pm_G02Fixture", object: "payment_method", customer: "cus_G02Fixture", livemode: false,
    type: "card", card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2035 } };
}

// Stripe's NodeHttpClient writes the request only on the socket event. Supply
// the stream interface in memory so the SDK still authenticates and parses the response.
https.request = options => {
  const payload = stripeRead(options);
  const req = new Writable({
    write(chunk, _encoding, done) {
      if (chunk.length) {
        guard.receipt("stripe-body", "GET", "unexpected");
        done(new Error("Unexpected G02 request body"));
      } else done();
    },
    final(done) {
      const response = Readable.from([JSON.stringify(payload)]);
      response.statusCode = 200;
      response.headers = { "content-type": "application/json" };
      this.emit("response", response);
      done();
    },
  });
  req.setTimeout = () => req;
  process.nextTick(() => req.emit("socket", { connecting: false }));
  return req;
};
syncBuiltinESMExports();
