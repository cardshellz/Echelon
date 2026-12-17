import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const origin = "http://127.0.0.1";
const timestamp = "2026-09-16T10:00:00.000Z";
const password = "LocalFixtureOnly";
const onboardingPath = "/api/dropship/onboarding/state";

function dashboard(id: 1 | 2, availableBalanceCents: number) {
  const memberId = `member-${id}`;
  const email = `vendor${id}@example.invalid`;
  const businessName = `Example Business ${id}`;
  const externalOrderNumber = `VENDOR-${id}-ORDER`;
  const principal = {
    authIdentityId: id, memberId, cardShellzEmail: email, hasPasskey: false,
    authMethod: "password", entitlementStatus: "active", authenticatedAt: timestamp,
  };
  const vendor = {
    vendorId: id, memberId, businessName, email, status: "active", entitlementStatus: "active",
    contactName: null, phone: null, membershipGraceEndsAt: null, includedStoreConnections: 1,
    standingReason: null, pausedAt: null,
  };
  const store = {
    storeConnectionId: id, platform: "ebay", status: "connected", setupStatus: "ready",
    launchReady: true, externalDisplayName: `Example eBay ${id}`, shopDomain: null, updatedAt: timestamp,
  };
  const wallet = {
    availableBalanceCents, pendingBalanceCents: 0, activeFundingMethodCount: 1,
    activeStripeFundingMethodCount: 1, activeStripeCardFundingMethodCount: 1, activeUsdcBaseFundingMethodCount: 0,
    autoReloadEnabled: true, autoReloadFundingMethodId: id, autoReloadFundingMethodActive: true,
    autoReloadFundingMethodReady: true, autoReloadFundingMethodIsCard: true, walletReady: true,
    hasCardBackstop: true, autoReloadConfigured: true,
  };
  const order = {
    intakeId: id, vendor, platform: "ebay", externalOrderId: `EXT-${id}`, externalOrderNumber,
    status: "accepted", paymentHold: null, paymentHoldExpiresAt: null, rejectionReason: null,
    cancellationStatus: null, omsOrderId: id, receivedAt: timestamp, acceptedAt: timestamp,
    updatedAt: timestamp, lineCount: 1, totalQuantity: 1, storeConnection: store,
    shipTo: { name: "Buyer", city: "Austin", region: "TX", postalCode: "78701", country: "US" },
  };
  const onboarding = {
    vendor, wallet,
    entitlement: {
      memberId, cardShellzEmail: email, status: "active", planId: "ops", planName: "Ops",
      subscriptionId: `sub-${id}`, includesDropship: true, reasonCode: "active",
    },
    storeConnections: {
      activeCount: 1, connectedCount: 1, launchReadyConnectedCount: 1, credentialAttentionCount: 0,
      needsAttentionCount: 0, totalCount: 1, includedLimit: 1, canConnectStore: false,
    },
    catalog: {
      adminExposureRuleCount: 1, vendorSelectionRuleCount: 1, vendorSelectedItemCount: 1,
      adminCatalogAvailable: true, hasVendorSelection: true,
    },
    steps: ["vendor_profile", "store_connection", "catalog_available", "catalog_selection", "wallet_payment"]
      .map(key => ({ key, label: key.replaceAll("_", " "), status: "complete", required: true })),
  };
  const responses = new Map<string, unknown>([
    [onboardingPath, onboarding],
    ["/api/dropship/settings", { settings: { vendor, wallet, storeConnections: [store] } }],
    ["/api/dropship/wallet?limit=5", { wallet: { account: { availableBalanceCents }, recentLedger: [] } }],
    ["/api/dropship/orders/payment-hold-summary", {
      summary: { heldCount: 0, totalDebitCents: 0, availableBalanceCents, shortfallCents: 0, earliestExpiresAt: null, currency: "USD" },
    }],
    ["/api/dropship/orders?page=1&limit=5", { items: [order], total: 1, page: 1, limit: 5, summary: [] }],
  ]);
  return { principal, email, businessName, externalOrderNumber, storeName: store.externalDisplayName, responses };
}

test("U01 | same-tab sign-in never renders the previous vendor's dashboard", async ({ context, page }) => {
  // The real ops entry runs in memory. No listener, .env, server, or network passthrough.
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../../client/src/ops-main.tsx", import.meta.url))],
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": JSON.stringify("production") },
  });
  const first = dashboard(1, 98765);
  const second = dashboard(2, 1234);
  let session: typeof first | null = first;
  const pending = new Set<string>();
  const errors: string[] = [];
  const home = Promise.withResolvers<void>();
  const details = Promise.withResolvers<void>();

  page.on("pageerror", error => errors.push(error.message));
  await page.clock.setFixedTime(new Date(timestamp));
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname + url.search;
    const key = request.method() + " " + path;
    if (url.origin === origin) {
      if (key === "GET /dropship-portal/dashboard") {
        return route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><div id="root"></div><script src="/ops.js"></script>',
        });
      }
      if (key === "GET /ops.js") return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
      if (key === "GET /api/dropship/auth/me") return route.fulfill({ json: { principal: session?.principal ?? null, sensitiveProofs: {} } });
      if (session === first && key === "POST /api/dropship/auth/logout") {
        session = null;
        return route.fulfill({ json: { success: true } });
      }
      if (!session && key === "POST /api/dropship/auth/email/status" && request.postDataJSON()?.email === second.email) {
        return route.fulfill({ json: { eligible: true, status: "eligible_returning", hasPassword: true, hasPasskey: false } });
      }
      if (!session && key === "POST /api/dropship/auth/login/password") {
        expect(request.postDataJSON()).toEqual({ email: second.email, password });
        session = second;
        return route.fulfill({ json: { principal: second.principal } });
      }
      if (request.method() === "GET" && session?.responses.has(path)) {
        const json = session.responses.get(path);
        if (session === second) {
          pending.add(path);
          await (path === onboardingPath ? home.promise : details.promise);
        }
        return route.fulfill({ json });
      }
    }
    errors.push(`Unexpected request: ${request.method()} ${url.origin}${url.pathname}`);
    return route.abort();
  });

  await page.goto(origin + "/dropship-portal/dashboard");
  const privateText = [first.email, first.businessName, first.externalOrderNumber, first.storeName, "$987.65"];
  for (const marker of privateText) await expect(page.getByText(marker).first()).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.locator("#dropship-email").fill(second.email);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Continue with password" }).click();
  await page.locator("#dropship-password").fill(password);

  // Record even brief exposures that a retrying negative assertion could miss.
  const exposed = await page.evaluateHandle(markers => {
    const seen = new Set<string>();
    const check = () => {
      const text = document.body.textContent ?? "";
      for (const marker of markers) if (text.includes(marker)) seen.add(marker);
    };
    new MutationObserver(check).observe(document.body, { subtree: true, childList: true, characterData: true });
    check();
    return seen;
  }, privateText);
  try {
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect.poll(() => pending.has(onboardingPath)).toBe(true);
    // A clean cache may wait at /home for onboarding before mounting the dashboard.
    await expect(page.getByTestId("portal-home-loading").or(page.getByText(second.email).last())).toBeVisible();
    home.resolve();
    await expect.poll(() => [...pending].sort()).toEqual([...second.responses.keys()].sort());
    await expect(page.getByText(second.email).last()).toBeVisible();
    expect.soft(await exposed.evaluate(seen => [...seen]), "Previous vendor data during sign-in").toEqual([]);
  } finally {
    home.resolve();
    details.resolve();
  }
  for (const marker of [second.businessName, second.externalOrderNumber, second.storeName, "Available $12.34"]) {
    await expect(page.getByText(marker).first()).toBeVisible();
  }
  expect(await exposed.evaluate(seen => [...seen]), "Previous vendor data through refresh").toEqual([]);
  expect(errors).toEqual([]);
});
