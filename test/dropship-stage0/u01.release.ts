import { expect, test, type BrowserContext, type Page } from "@playwright/test";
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
  await exerciseVendorSwitch(context, page);
});

test("U01 | a second tab shields the previous vendor through logout, cookie rotation and a late wallet read", async ({ context, page }) => {
  await exerciseVendorSwitch(context, page, await context.newPage());
});

function watchPrivateData(page: Page, privateText: string[]) {
  // Record even brief exposures that a retrying negative assertion could miss.
  return page.evaluateHandle(markers => {
    const seen = new Set<string>();
    const check = () => {
      const text = document.body.textContent ?? "";
      for (const marker of markers) if (text.includes(marker)) seen.add(marker);
    };
    new MutationObserver(check).observe(document.body, { subtree: true, childList: true, characterData: true });
    check();
    return seen;
  }, privateText);
}

async function exerciseVendorSwitch(context: BrowserContext, page: Page, other?: Page) {
  // The real ops entry runs in memory. No listener, .env, server, or network passthrough.
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../../client/src/ops-main.tsx", import.meta.url))],
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": JSON.stringify("production") },
  });
  const first = dashboard(1, 98765);
  const second = dashboard(2, 1234);
  const cookieName = "synthetic_u01";
  await context.addCookies([{ name: cookieName, value: "first", url: origin, httpOnly: true, sameSite: "Lax" }]);
  let signedOut = false;
  const logoutResponse = Promise.withResolvers<void>();
  const walletResponse = Promise.withResolvers<void>();
  const walletUrl = origin + "/api/dropship/wallet?limit=5";
  const pending = new Set<string>();
  const errors: string[] = [];
  const home = Promise.withResolvers<void>();
  const details = Promise.withResolvers<void>();

  page.on("pageerror", error => errors.push(error.message));
  other?.on("pageerror", error => errors.push(error.message));
  await page.clock.setFixedTime(new Date(timestamp));
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname + url.search;
    const key = request.method() + " " + path;
    if (url.origin === origin) {
      if (key === "GET /dropship-portal/dashboard" || key === "GET /dropship-portal/home") {
        return route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><div id="root"></div><script src="/ops.js"></script>',
        });
      }
      if (key === "GET /ops.js") return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
      // Use Chrome's cookie jar, not the page that made the request, to resolve the vendor.
      const headers = await request.allHeaders();
      const cookie = headers.cookie;
      const session = cookie === cookieName + "=second" ? second
        : cookie === cookieName + "=first" && !signedOut ? first : null;
      if (session && (session.responses.has(path) || key === "POST /api/dropship/auth/logout") &&
          headers["x-dropship-member-id"] !== session.principal.memberId) {
        errors.push("Unexpected member precondition on " + key);
      }
      if (key === "GET /api/dropship/auth/me") return route.fulfill({ json: { principal: session?.principal ?? null, sensitiveProofs: {} } });
      if (session === first && key === "POST /api/dropship/auth/logout") {
        if (other) await logoutResponse.promise;
        signedOut = true;
        return route.fulfill({ json: { success: true } });
      }
      if (!session && key === "POST /api/dropship/auth/email/status" && request.postDataJSON()?.email === second.email) {
        return route.fulfill({ json: { eligible: true, status: "eligible_returning", hasPassword: true, hasPasskey: false } });
      }
      if (!session && key === "POST /api/dropship/auth/login/password") {
        expect(request.postDataJSON()).toEqual({ email: second.email, password });
        return route.fulfill({
          headers: { "Set-Cookie": cookieName + "=second; HttpOnly; SameSite=Lax; Path=/" },
          json: { principal: second.principal },
        });
      }
      if (request.method() === "GET" && session?.responses.has(path)) {
        const json = session.responses.get(path);
        if (other && request.frame().page() === other && session === first && request.url() === walletUrl) {
          await walletResponse.promise;
        }
        if (session === second && request.frame().page() === page) {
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
  const otherWallet = other?.waitForRequest(walletUrl);
  if (other) {
    await other.goto(origin + "/dropship-portal/dashboard");
    await otherWallet;
    for (const marker of privateText) await expect(other.getByText(marker).first()).toBeVisible();
    // The overview already shows A's balance. The independent wallet request has yet to complete.
    await expect(other.getByText("Available not loaded")).toBeVisible();
    await page.bringToFront();
  }
  const logoutStarted = page.waitForRequest(origin + "/api/dropship/auth/logout");
  await page.getByRole("button", { name: "Sign out" }).click();
  await logoutStarted;
  if (other) {
    try {
      await expect.soft.poll(async () => {
        const text = await other.locator("body").innerText();
        return privateText.filter(marker => text.includes(marker));
      }, { message: "Private data visible in other tab during sign-out" }).toEqual([]);
    } finally {
      logoutResponse.resolve();
    }
  }
  const otherExposed = other && await watchPrivateData(other, privateText);
  await page.locator("#dropship-email").fill(second.email);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Continue with password" }).click();
  await page.locator("#dropship-password").fill(password);

  const exposed = await watchPrivateData(page, privateText);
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
  if (other && otherExposed && otherWallet) {
    expect((await context.cookies(origin)).find(cookie => cookie.name === cookieName)?.value).toBe("second");
    walletResponse.resolve();
    // A cancelled read has no response. Wait for a delivered read to finish before checking the DOM.
    const response = await (await otherWallet).response();
    await response?.finished();
    await other.bringToFront();
    const reopen = other.getByRole("button", { name: "Reopen .ops" });
    await expect(other.locator("#dropship-email").or(other.getByText(second.email).last()).or(reopen)).toBeVisible();
    await other.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    expect(await otherExposed.evaluate(seen => [...seen]), "Previous vendor data in other tab").toEqual([]);
    if (await reopen.isVisible()) {
      await reopen.click();
      await expect(other.getByText(second.email).last()).toBeVisible();
      await expect(other.getByText("Available $12.34")).toBeVisible();
      for (const marker of privateText) await expect(other.getByText(marker)).toHaveCount(0);
    }
  }
  expect(errors).toEqual([]);
}
